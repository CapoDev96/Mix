#!/usr/bin/env bash
# ===========================================================================
# INSTALL "MIX" ON THIS COMPUTER (macOS / Linux)
#
#     sh installer.cmd                      (from the root of the project: the same file as on Windows)
#     sh installer.cmd --all                install every optional component without asking
#     sh installer.cmd --yes                no questions (default answers)
#     sh installer.cmd --language fr        set the app's interface language without asking
#     sh installer.cmd --uninstall          remove the app, its shortcuts and, if you agree, the lyrics model
#                                           (your songs, mixes, lyrics and settings are kept)
#
# Checks every tool and only installs what is missing, installs the app in the
# user's folder, asks for the interface language, offers ffmpeg, the lyrics model
# and a Desktop shortcut.
# Safe to run again. LF line endings. Works with bash 3.2 (Mac).
# Variables to test elsewhere: MIX_FOLDER, MIX_DESKTOP, and (tests only)
# MIX_SETTINGS = the settings file the language is written to.
# ===========================================================================
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"   # the script lives in <project>/tools/
# Interface languages of the app (code + native name); the first one is the default.
LANG_CODES=(en fr nl de es it pt pl uk nb)
LANG_NAMES=(English Français Nederlands Deutsch Español Italiano Português Polski Українська Norsk)
YES=0; UNINSTALL=0; ALL=0; LANGUAGE=""
while (( $# > 0 )); do
  case "$1" in
    --yes|-y) YES=1 ;;
    --all) ALL=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --language) LANGUAGE="${2:-}"; shift ;;
    --language=*) LANGUAGE="${1#--language=}" ;;
    --help|-h)
      echo "Usage: sh installer.cmd [--all] [--yes] [--language <code>] [--uninstall]"
      echo "  Languages: ${LANG_CODES[*]} (default ${LANG_CODES[0]})"
      echo "  Variables: MIX_FOLDER, MIX_DESKTOP, MIX_SETTINGS (tests)"
      exit 0 ;;
  esac
  shift
done
SUMMARY=()

c_green=$'\e[32m'; c_yellow=$'\e[33m'; c_cyan=$'\e[36m'; c_end=$'\e[0m'
step()  { printf '\n%s-- %s%s\n' "$c_cyan" "$1" "$c_end"; }
ok()    { printf '   %sOK%s  %s\n' "$c_green" "$c_end" "$1"; }
info()  { printf '       %s\n' "$1"; }
warn()  { printf '   %s!!  %s%s\n' "$c_yellow" "$1" "$c_end"; SUMMARY+=("$1"); }
confirm() {              # confirm "question" y|n
  local r; if (( YES )); then [[ "$2" == y ]]; return; fi
  read -r -p "   ?   $1 ($( [[ "$2" == y ]] && echo Y/n || echo y/N )) " r </dev/tty
  r="${r:-$2}"; [[ "$r" == [yYoO]* ]]
}

case "$(uname -s)" in
  Darwin) SYS=mac ;;
  Linux)  if command -v apt-get >/dev/null; then SYS=apt
          elif command -v dnf >/dev/null; then SYS=dnf
          elif command -v pacman >/dev/null; then SYS=pacman
          else SYS=linux; fi ;;
  *) SYS=other ;;
esac
SUDO=""; [[ $EUID -ne 0 ]] && command -v sudo >/dev/null && SUDO="sudo"

# === SETTINGS ==============================================================
if [[ "$SYS" == mac ]]; then
  DEST="${MIX_FOLDER:-$HOME/Library/Application Support/mix}"
  APP="$HOME/Applications/mix.app"
else
  DEST="${MIX_FOLDER:-${XDG_DATA_HOME:-$HOME/.local/share}/mix}"
  MENU="${XDG_DATA_HOME:-$HOME/.local/share}/applications/mix.desktop"
fi
DESKTOP="${MIX_DESKTOP:-$( (command -v xdg-user-dir >/dev/null && xdg-user-dir DESKTOP) || echo "$HOME/Desktop")}"
SETTINGS="${MIX_SETTINGS:-$HOME/Music/Mix/settings.json}"   # shared with the app (key "ui_language")
# The lyrics model (faster-whisper), downloaded once into the Hugging Face cache.
LYRICS_MODEL=large-v3-turbo
HF_HUB="${HF_HUB_CACHE:-${HF_HOME:+$HF_HOME/hub}}"; HF_HUB="${HF_HUB:-$HOME/.cache/huggingface/hub}"
MODEL_DIR="$HF_HUB/models--mobiuslabsgmbh--faster-whisper-large-v3-turbo"
FILES=(mix.py requirements.txt)
# === END OF SETTINGS =======================================================

install_packages() {     # install_packages "brew packages" "apt packages" "dnf packages" "pacman packages"
  case "$SYS" in
    mac)
      if ! command -v brew >/dev/null; then
        info "Homebrew is missing: installing it (your session password will be asked)..."
        /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
        eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || /usr/local/bin/brew shellenv)"
      fi
      [[ -n "$1" ]] && brew install $1 ;;
    apt)    [[ -n "$2" ]] && $SUDO apt-get update -qq && $SUDO apt-get install -y $2 ;;
    dnf)    [[ -n "$3" ]] && $SUDO dnf install -y $3 ;;
    pacman) [[ -n "$4" ]] && $SUDO pacman -S --noconfirm --needed $4 ;;
    *) return 1 ;;
  esac
}

find_python() {          # the first Python 3.10+ (on Mac, /usr/bin/python3 is often too old)
  local c
  for c in python3.13 python3.12 python3.11 python3.10 python3 \
           /opt/homebrew/bin/python3.12 /usr/local/bin/python3.12 python; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
      command -v "$c"; return 0
    fi
  done
  return 1
}

display_engine_present() {   # Linux: GTK + WebKit for the window (pywebview)
  "$1" -c 'import gi
try:
    gi.require_version("WebKit2", "4.1")
except ValueError:
    gi.require_version("WebKit2", "4.0")
from gi.repository import WebKit2' 2>/dev/null
}

lyrics_model_present() { # a snapshot holds model.bin (the file faster-whisper loads)
  [[ -n "$(find "$MODEL_DIR/snapshots" -maxdepth 2 -name model.bin 2>/dev/null | head -n 1)" ]]
}

# -- Interface language --------------------------------------------------------
language_code() {        # "fr", "FR" or "Français" -> fr ; nothing if unknown
  local t i
  t="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  [[ -z "$t" ]] && return 1
  for ((i = 0; i < ${#LANG_CODES[@]}; i++)); do
    if [[ "$t" == "${LANG_CODES[$i]}" || "$t" == "$(printf '%s' "${LANG_NAMES[$i]}" | tr '[:upper:]' '[:lower:]')" ]]; then
      echo "${LANG_CODES[$i]}"; return 0
    fi
  done
  return 1
}
language_name() {
  local i
  for ((i = 0; i < ${#LANG_CODES[@]}; i++)); do [[ "$1" == "${LANG_CODES[$i]}" ]] && echo "${LANG_NAMES[$i]}"; done
}
any_python() {           # any working Python 3 (only to read / write the settings file)
  local c
  find_python && return 0
  for c in python3 python; do
    "$c" -c 'import json, sys; sys.exit(0 if sys.version_info >= (3,) else 1)' >/dev/null 2>&1 && { command -v "$c"; return 0; }
  done
  return 0
}
saved_language() {       # ui_language already in the settings file (re-install), or nothing
  [[ -f "$SETTINGS" ]] || return 0
  local py; py="$(any_python)"
  if [[ -n "$py" ]]; then
    "$py" - "$SETTINGS" <<'EOF' 2>/dev/null
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8-sig") as f:
        d = json.load(f)
    v = d.get("ui_language") if isinstance(d, dict) else None
    if isinstance(v, str):
        print(v)
except Exception:
    pass
EOF
  else
    sed -n 's/.*"ui_language"[[:space:]]*:[[:space:]]*"\([A-Za-z]*\)".*/\1/p' "$SETTINGS" | head -n 1
  fi
}
save_language() {        # merge "ui_language" into the settings file, every other key is kept
  local py; py="${PY:-}"; [[ -z "$py" ]] && py="$(any_python)"
  [[ -z "$py" ]] && return 1
  "$py" - "$SETTINGS" "$1" <<'EOF'
import json, os, shutil, sys
path, code = sys.argv[1], sys.argv[2]
data = {}
if os.path.exists(path):
    try:
        with open(path, encoding="utf-8-sig") as f:
            data = json.load(f)
    except Exception:
        data = None
    if not isinstance(data, dict):
        shutil.copyfile(path, path + ".bak")
        print("       The settings file was not valid JSON: a copy was kept as " + path + ".bak")
        data = {}
data["ui_language"] = code
os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False)
os.replace(tmp, path)
EOF
}
ask_language() {         # ask_language default
  local r c i line
  printf '\n  Languages available for the app:\n' >/dev/tty
  for ((i = 0; i < ${#LANG_CODES[@]}; i += 2)); do
    line="$(printf '    %s  %s' "${LANG_CODES[$i]}" "${LANG_NAMES[$i]}")"
    # pad by characters, not bytes (non-ASCII names)
    while (( ${#line} < 26 )); do line="$line "; done
    (( i + 1 < ${#LANG_CODES[@]} )) && line="$line${LANG_CODES[$((i + 1))]}  ${LANG_NAMES[$((i + 1))]}"
    printf '%s\n' "$line" >/dev/tty
  done
  while true; do
    read -r -p "   ?   Language of the app? [$1] " r </dev/tty
    [[ -z "${r// /}" ]] && { echo "$1"; return; }
    if c="$(language_code "$r")"; then echo "$c"; return; fi
    printf '       Unknown language: %s. Type one of the codes above, for example en.\n' "$r" >/dev/tty
  done
}

# -- Uninstall -----------------------------------------------------------------
if (( UNINSTALL )); then
  printf '\n  UNINSTALLING MIX\n'
  if [[ "$SYS" == mac ]]; then
    rm -rf "$APP" && ok "App removed: $APP"
    [[ -L "$DESKTOP/mix.app" ]] && rm -f "$DESKTOP/mix.app" && ok "Desktop shortcut removed."
  else
    rm -f "$MENU" && ok "Applications menu: removed."
    rm -f "$DESKTOP/mix.desktop" && ok "Desktop shortcut removed."
  fi
  rm -rf "$DEST" && ok "Folder removed: $DEST"
  # the lyrics model: downloaded data, not files created by the user
  if [[ -d "$MODEL_DIR" ]]; then
    if confirm "Also remove the lyrics model ($(du -sh "$MODEL_DIR" 2>/dev/null | cut -f1) in $MODEL_DIR)?" y; then
      rm -rf "$MODEL_DIR" && ok "Lyrics model removed: $MODEL_DIR"
    else info "Lyrics model kept: $MODEL_DIR"; fi
  fi
  info "Your playlist, mixes, lyrics and settings (Music/Mix) are kept."
  echo; exit 0
fi

# -- Install -------------------------------------------------------------------
printf '\n  INSTALLING MIX\n  System: %s\n  Folder: %s\n' "$SYS" "$DEST"

# First question: the interface language. Default: the one already saved (re-install), otherwise English.
SAVED_LANG="$(language_code "$(saved_language)" || true)"
DEFAULT_LANG="${SAVED_LANG:-${LANG_CODES[0]}}"
UI_LANG=""
if [[ -n "$LANGUAGE" ]]; then
  UI_LANG="$(language_code "$LANGUAGE" || true)"
  [[ -z "$UI_LANG" ]] && warn "Unknown language '$LANGUAGE' (codes: ${LANG_CODES[*]})."
fi
if [[ -z "$UI_LANG" ]]; then
  if (( YES )); then UI_LANG="$DEFAULT_LANG"; else UI_LANG="$(ask_language "$DEFAULT_LANG")"; fi
fi
LANG_LABEL="$UI_LANG ($(language_name "$UI_LANG"))"

# Offered components (optional and comfort): a single "install everything?" question
if [[ "$SYS" == mac ]]; then ON_DESKTOP="$DESKTOP/mix.app"; else ON_DESKTOP="$DESKTOP/mix.desktop"; fi
OFFERED_KEY=(); OFFERED_NAME=()
offer() { bash -c "$3" >/dev/null 2>&1 && return; OFFERED_KEY+=("$1"); OFFERED_NAME+=("$2"); }
offer ffmpeg "ffmpeg: to convert videos, write lyrics and save your mixes" 'command -v ffmpeg'
lyrics_model_present ||
  offer lyrics "Lyrics model (Whisper): lyrics written on this computer, ~1.6 GB downloaded once" false
offer desktop "Desktop shortcut: start mix with a double-click" "[ -e \"$ON_DESKTOP\" ]"
CHOICE=" "
if (( ${#OFFERED_KEY[@]} > 0 )); then
  take=$ALL
  if (( ! ALL && ! YES )); then
    printf '\n  Offered components:\n'
    for ((i = 0; i < ${#OFFERED_NAME[@]}; i++)); do printf '    - %s\n' "${OFFERED_NAME[$i]}"; done
    confirm "Install everything (recommended)?" y && take=1
  fi
  for ((i = 0; i < ${#OFFERED_KEY[@]}; i++)); do
    if (( take || YES )) || confirm "Install ${OFFERED_NAME[$i]%%:*}?" y; then CHOICE="$CHOICE${OFFERED_KEY[$i]} "; fi
  done
fi
chosen() { [[ "$CHOICE" == *" $1 "* ]]; }

step "1/7  System tools"
PY="$(find_python)"
if [[ -n "$PY" ]]; then ok "Python 3.10+: already installed ($PY), left as is."
else
  info "Python 3.10+ is missing: installing it..."
  install_packages "python@3.12" "python3 python3-venv" "python3" "python"
  hash -r; PY="$(find_python)"
  if [[ -n "$PY" ]]; then ok "Python: installed ($PY)."
  else warn "Python 3.10+ could not be installed: install it by hand (https://www.python.org/downloads/) then run sh installer.cmd again"; fi
fi
if [[ -n "$PY" && "$SYS" != mac ]]; then
  if "$PY" -m venv --help >/dev/null 2>&1 && "$PY" -c 'import ensurepip' 2>/dev/null; then ok "Python environments (venv): already there."
  else info "The venv module is missing: installing it..."; install_packages "" "python3-venv" "" ""
  fi
  if display_engine_present "$PY"; then ok "Display engine (GTK + WebKit): already installed."
  else
    info "Display engine (GTK + WebKit): installing it..."
    install_packages "" "python3-gi python3-gi-cairo gir1.2-gtk-3.0 gir1.2-webkit2-4.1" \
                     "python3-gobject gtk3 webkit2gtk4.1" "python-gobject gtk3 webkit2gtk-4.1"
    if display_engine_present "$PY"; then ok "Display engine: installed."
    else warn "The display engine (GTK + WebKit2) is missing: install the python3-gi and WebKit2GTK packages of your distribution."; fi
  fi
fi

step "2/7  ffmpeg (optional: videos, lyrics, recordings)"
if command -v ffmpeg >/dev/null; then ok "ffmpeg: already installed, left as is."
elif chosen ffmpeg; then
  install_packages "ffmpeg" "ffmpeg" "ffmpeg-free" "ffmpeg"; hash -r
  command -v ffmpeg >/dev/null && ok "ffmpeg: installed." || warn "ffmpeg could not be installed: mixing MP3 files works without it; install it later for videos, lyrics and recordings."
else info "ffmpeg skipped: mixing MP3 files works; videos, lyrics and recordings need it."; fi

step "3/7  The app"
if [[ -z "$PY" ]]; then warn "App not installed: Python is missing."
else
  mkdir -p "$DEST"
  for f in "${FILES[@]}"; do cp "$ROOT/$f" "$DEST/$f"; done
  rm -rf "$DEST/ui"; cp -R "$ROOT/ui" "$DEST/ui"
  ok "Files copied to $DEST"
  if [[ ! -x "$DEST/venv/bin/python" ]]; then
    info "Python environment..."
    # Linux: the window needs the system's gi module, hence --system-site-packages
    if [[ "$SYS" == mac ]]; then "$PY" -m venv "$DEST/venv"; else "$PY" -m venv --system-site-packages "$DEST/venv"; fi
  fi
  if cmp -s "$DEST/requirements.txt" "$DEST/venv/.requirements" 2>/dev/null; then ok "Libraries: up to date."
  else
    info "Libraries (pywebview, faster-whisper, numpy; a few minutes)..."
    if "$DEST/venv/bin/python" -m pip install --quiet --disable-pip-version-check -r "$DEST/requirements.txt"; then
      cp "$DEST/requirements.txt" "$DEST/venv/.requirements"; ok "Libraries installed."
    else warn "The libraries could not be installed (see above)."; fi
  fi
  cat > "$DEST/mix.sh" <<EOF
#!/usr/bin/env bash
exec "$DEST/venv/bin/python" "$DEST/mix.py" "\$@"
EOF
  chmod +x "$DEST/mix.sh"
fi

step "4/7  Interface language"
if [[ -n "$SAVED_LANG" && "$SAVED_LANG" == "$UI_LANG" ]]; then ok "Interface language: $LANG_LABEL, already set."
elif save_language "$UI_LANG"; then ok "Interface language: $LANG_LABEL, saved in $SETTINGS"
else warn "The interface language could not be saved in $SETTINGS: choose it in the app."; fi

step "5/7  Lyrics model (optional: lyrics written on this computer)"
if lyrics_model_present; then ok "Lyrics model ($LYRICS_MODEL) already downloaded, left as is."
elif chosen lyrics; then
  if [[ ! -x "$DEST/venv/bin/python" ]]; then warn "Lyrics model not downloaded: the app is not installed."
  else
    info "Downloading the lyrics model $LYRICS_MODEL (~1.6 GB, a few minutes)..."
    # the app downloads the model, then exits (0 = ready)
    if (cd "$DEST" && "$DEST/venv/bin/python" "$DEST/mix.py" --prepare-lyrics "$LYRICS_MODEL"); then
      ok "Lyrics model ready: $MODEL_DIR"
    else warn "The lyrics model could not be downloaded: the app will download it on its own before the first lyrics."; fi
  fi
else info "Lyrics model skipped: the app downloads it on its own before the first lyrics."; fi

step "6/7  Shortcuts"
if [[ -x "$DEST/mix.sh" ]]; then
  if [[ "$SYS" == mac ]]; then
    # a real application in ~/Applications, with its icon
    mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
    cat > "$APP/Contents/MacOS/mix" <<EOF
#!/usr/bin/env bash
exec "$DEST/mix.sh"
EOF
    chmod +x "$APP/Contents/MacOS/mix"
    cat > "$APP/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>mix</string>
  <key>CFBundleDisplayName</key><string>mix</string>
  <key>CFBundleIdentifier</key><string>local.mix.dj-mixer</string>
  <key>CFBundleExecutable</key><string>mix</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
EOF
    if command -v iconutil >/dev/null && command -v sips >/dev/null; then
      iconset="$(mktemp -d)/icon.iconset"; mkdir -p "$iconset"
      for t in 16 32 128 256; do
        sips -z $t $t "$DEST/ui/icon.png" --out "$iconset/icon_${t}x${t}.png" >/dev/null 2>&1
        sips -z $((t*2)) $((t*2)) "$DEST/ui/icon.png" --out "$iconset/icon_${t}x${t}@2x.png" >/dev/null 2>&1
      done
      iconutil -c icns "$iconset" -o "$APP/Contents/Resources/icon.icns" 2>/dev/null
    fi
    touch "$APP"
    ok "App: $APP (also in Launchpad)"
    if [[ -e "$ON_DESKTOP" ]] || chosen desktop; then
      ln -sfn "$APP" "$DESKTOP/mix.app" && ok "Desktop: $DESKTOP/mix.app"
    fi
  else
    mkdir -p "$(dirname "$MENU")"
    cat > "$MENU" <<EOF
[Desktop Entry]
Type=Application
Name=mix
Comment=DJ mixer: saved transitions, visualizer, lyrics
Exec="$DEST/mix.sh"
Icon=$DEST/ui/icon.png
Terminal=false
Categories=AudioVideo;Audio;Music;
EOF
    chmod +x "$MENU"
    ok "Applications menu: mix."
    if [[ -e "$ON_DESKTOP" ]] || chosen desktop; then
      mkdir -p "$DESKTOP"
      cp "$MENU" "$DESKTOP/mix.desktop"; chmod +x "$DESKTOP/mix.desktop"
      # GNOME: without this mark, the shortcut opens as a text file
      command -v gio >/dev/null && gio set "$DESKTOP/mix.desktop" metadata::trusted true 2>/dev/null
      ok "Desktop: $DESKTOP/mix.desktop"
    fi
  fi
else
  warn "No shortcut: the app is not installed."
fi

step "7/7  Test"
if [[ -x "$DEST/venv/bin/python" ]]; then
  if (cd "$DEST" && "$DEST/venv/bin/python" -c 'import numpy, webview, faster_whisper, mix' 2>/dev/null); then ok "The libraries load."
  else warn "The libraries do not load: run sh installer.cmd again"; fi
fi

echo
if (( ${#SUMMARY[@]} == 0 )); then printf '  %sAll set.%s\n' "$c_green" "$c_end"
else printf '  %sDone, with these points to check:%s\n' "$c_yellow" "$c_end"; for b in "${SUMMARY[@]}"; do printf '   - %s\n' "$b"; done; fi
printf '  Interface language: %s\n' "$LANG_LABEL"
printf '  Uninstall later: sh installer.cmd --uninstall\n'
if [[ -x "$DEST/mix.sh" ]] && (( ! YES )) && confirm "Start mix now?" y; then
  nohup "$DEST/mix.sh" >/dev/null 2>&1 &
fi
echo
