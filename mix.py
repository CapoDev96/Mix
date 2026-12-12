"""mix: import your songs, chain them with ready-made transitions, watch the sound, read the lyrics.

All the audio runs inside the page (Web Audio, ui/app.js).
This file opens the window and runs a small local server (127.0.0.1) that serves:
  - the page, its scripts, fonts and translations,
  - the songs of the library (only the files that were imported),
  - the API: library, settings, background jobs (video -> mp3, lyrics), saving the recorded mix.
"""

import ctypes
import glob
import hashlib
import json
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# bundled files (ui/): next to the script, or inside the app once built
RESOURCES = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
UI = os.path.join(RESOURCES, "ui")
APP = os.path.dirname(sys.executable if getattr(sys, "frozen", False) else os.path.abspath(__file__))
USER_FOLDER = os.path.join(os.path.expanduser("~"), "Music", "Mix")
LIBRARY = os.path.join(USER_FOLDER, "library.json")
SETTINGS = os.path.join(USER_FOLDER, "settings.json")
RECORDINGS = os.path.join(USER_FOLDER, "Recordings")
CONVERTED = os.path.join(USER_FOLDER, "Converted")
LYRICS = os.path.join(USER_FOLDER, "Lyrics")
AUDIO_TYPES = (".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus")
VIDEO_TYPES = (".mp4", ".mov", ".mkv", ".avi", ".webm", ".m4v", ".wmv")
EXTENSIONS = AUDIO_TYPES + VIDEO_TYPES
DEFAULT_UI_LANGUAGE = "en"
# order of the interface languages in the switcher; any other file in ui/i18n comes after
UI_LANGUAGE_ORDER = ("en", "fr", "nl", "de", "es", "it", "pt", "pl", "uk", "nb")
DEFAULT_LYRICS_MODEL = "large-v3-turbo"

# A windowed app (PyInstaller --windowed) has no console: sys.stdout and sys.stderr are None,
# and any library that prints (download progress bars...) would fail. Send them nowhere instead.
for _name in ("stdout", "stderr"):
    if getattr(sys, _name) is None:
        setattr(sys, _name, open(os.devnull, "w", encoding="utf-8"))
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")

TOKEN = secrets.token_urlsafe(18)
lock = threading.Lock()
window = None
# progress of the background jobs, in memory: {id: {"conversion": ..., "lyrics": ..., "pct": 0..1}}
jobs = {}
wake_up = threading.Event()


# ---------------------------------------------------------------- json files
def read_json(path):
    """The JSON object in `path` (UTF-8, BOM tolerated), {} if missing or not an object."""
    for attempt in range(20):
        try:
            with open(path, encoding="utf-8-sig") as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except PermissionError:   # Windows: the file is being replaced right now
            time.sleep(0.02)
        except Exception:
            return {}
    return {}


def write_json(path, data):
    """Write through a temporary file, so that a crash never leaves half a file."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    for attempt in range(20):
        try:
            return os.replace(temporary, path)
        except PermissionError:   # Windows: someone is reading it right now
            time.sleep(0.02)
    os.replace(temporary, path)


# ---------------------------------------------------------------- settings
# ~/Music/Mix/settings.json, shared with the installer (which writes "ui_language").
# Keys written by the app: ui_language, lyrics, lyrics_model, normalize, stage_lyrics, visualizer,
# transition, beats, best. Any other key is kept as it is.
def load_settings():
    return read_json(SETTINGS)


def save_settings(values):
    data = read_json(SETTINGS)        # merge: never drop a key written by someone else
    data.update(values or {})
    write_json(SETTINGS, data)


def ui_languages():
    """{code: translations} for every ui/i18n/<code>.json, in switcher order."""
    found = {}
    for path in glob.glob(os.path.join(UI, "i18n", "*.json")):
        strings = read_json(path)
        if strings:
            found[os.path.splitext(os.path.basename(path))[0]] = strings
    order = [c for c in UI_LANGUAGE_ORDER if c in found] + sorted(c for c in found if c not in UI_LANGUAGE_ORDER)
    return {c: found[c] for c in order}


# ---------------------------------------------------------------- migration from the first version
# The first version (French only) used other names: bibliotheque.json, Convertis/, Paroles/,
# Enregistrements/, and French keys. They are converted once, then left alone.
OLD_STATES = {"attente": "queued", "en cours": "running", "fait": "done", "aucune": "none", "erreur": "error"}


def _old_lyrics(data):
    lines = []
    for l in data.get("lignes") or []:
        lines.append({"s": l.get("d"), "e": l.get("f"), "text": l.get("texte", ""),
                      "words": [{"s": w.get("d"), "e": w.get("f"), "w": w.get("m", "")} for w in l.get("mots") or []]})
    return {"language": data.get("langue"), "confidence": data.get("certitude"), "model": data.get("modele"),
            "lines": lines}


def migrate():
    for old, new in (("Convertis", CONVERTED), ("Paroles", LYRICS), ("Enregistrements", RECORDINGS)):
        old = os.path.join(USER_FOLDER, old)
        if os.path.isdir(old) and not os.path.exists(new):
            try:
                os.rename(old, new)
            except OSError:
                pass
    old_library = os.path.join(USER_FOLDER, "bibliotheque.json")
    if os.path.isfile(old_library) and not os.path.isfile(LIBRARY):
        old = read_json(old_library)
        tracks = []
        for p in old.get("pistes") or []:
            path = p.get("chemin", "")
            if "Convertis" in path:
                path = path.replace(os.sep + "Convertis" + os.sep, os.sep + "Converted" + os.sep)
            tracks.append({"id": p.get("id"), "path": path, "name": p.get("nom", ""), "size": p.get("taille"),
                           "mtime": p.get("mtime"), "source": p.get("source"),
                           "conversion": OLD_STATES.get(p.get("conversion"), p.get("conversion")),
                           "lyrics": OLD_STATES.get(p.get("paroles"), "queued"), "analysis": None})
        write_json(LIBRARY, {"tracks": tracks, "order": old.get("ordre") or []})
        r = old.get("reglages") or {}
        save_settings({k: v for k, v in {
            "lyrics": r.get("paroles"), "lyrics_model": r.get("modele_paroles"), "normalize": r.get("gain"),
            "stage_lyrics": r.get("sceneParoles"), "best": r.get("meilleure")}.items() if v is not None})
        os.replace(old_library, old_library + ".old")
    for path in glob.glob(os.path.join(LYRICS, "*.json")):
        data = read_json(path)
        if "lignes" in data:
            write_json(path, _old_lyrics(data))


# ---------------------------------------------------------------- library
def _empty():
    return {"tracks": [], "order": []}


def read_library():
    data = read_json(LIBRARY)
    for key, value in _empty().items():
        data.setdefault(key, value)
    return data


def track_id(path):
    return hashlib.sha1(os.path.normcase(os.path.abspath(path)).encode("utf-8")).hexdigest()[:12]


def add_paths(paths):
    """Add the audio and video files (or whole folders) to the library; returns the tracks added or already there."""
    result = []
    with lock:
        library = read_library()
        by_id = {t["id"]: t for t in library["tracks"]}
        for path in paths:
            path = os.path.abspath(path)
            if os.path.isdir(path):
                found = sorted(f for f in glob.glob(os.path.join(path, "**", "*"), recursive=True)
                               if f.lower().endswith(EXTENSIONS))
            else:
                found = [path] if path.lower().endswith(EXTENSIONS) else []
            for f in found:
                if not os.path.isfile(f):
                    continue
                tid = track_id(f)
                st = os.stat(f)
                video = f.lower().endswith(VIDEO_TYPES)
                t = by_id.get(tid)
                if t is None:
                    t = {"id": tid, "path": f, "name": os.path.splitext(os.path.basename(f))[0],
                         "size": st.st_size, "mtime": int(st.st_mtime), "analysis": None, "lyrics": "queued"}
                    if video:   # the video becomes an mp3 in Converted/
                        t.update(source=f, path=os.path.join(CONVERTED, f"{t['name']} [{tid[:6]}].mp3"),
                                 conversion="queued")
                    library["tracks"].append(t)
                    by_id[tid] = t
                elif t.get("size") != st.st_size or t.get("mtime") != int(st.st_mtime):
                    t.update(size=st.st_size, mtime=int(st.st_mtime), analysis=None, lyrics="queued")
                    if video:
                        t["conversion"] = "queued"
                if tid not in library["order"]:
                    library["order"].append(tid)
                result.append(t)
        write_json(LIBRARY, library)
    wake_up.set()
    return result


def update_track(tid, **fields):
    with lock:
        library = read_library()
        for t in library["tracks"]:
            if t["id"] == tid:
                t.update(fields)
        write_json(LIBRARY, library)


def path_of(tid):
    for t in read_library()["tracks"]:
        if t["id"] == tid:
            return t["path"]
    return None


def safe_name(name):
    return "".join(c for c in name if c not in '<>:"/\\|?*')[:90].strip() or "track"


# ---------------------------------------------------------------- ffmpeg
def find_ffmpeg():
    candidates = [os.path.join(APP, "ffmpeg.exe"), shutil.which("ffmpeg"),
                  os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe")]
    if sys.platform == "win32":
        candidates += glob.glob(os.path.expandvars(
            r"%LOCALAPPDATA%\Microsoft\WinGet\Packages\*FFmpeg*\**\bin\ffmpeg.exe"), recursive=True)
        candidates += [r"C:\ffmpeg\bin\ffmpeg.exe", r"C:\Program Files\ffmpeg\bin\ffmpeg.exe"]
    else:
        candidates += ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    return None


def ffmpeg_install_command():
    if sys.platform == "win32":
        return "winget install ffmpeg"
    if sys.platform == "darwin":
        return "brew install ffmpeg"
    return "sudo apt install ffmpeg"


def _no_window():
    return getattr(subprocess, "CREATE_NO_WINDOW", 0)


def save_recording(data, extension):
    os.makedirs(RECORDINGS, exist_ok=True)
    name = "mix " + time.strftime("%Y-%m-%d %H-%M")
    base = os.path.join(RECORDINGS, name)
    n = 2
    while os.path.exists(base + ".mp3") or os.path.exists(base + "." + extension):
        base = os.path.join(RECORDINGS, f"{name} ({n})")
        n += 1
    ffmpeg = find_ffmpeg()
    if ffmpeg:
        raw = os.path.join(tempfile.gettempdir(), "mix_raw." + extension)
        with open(raw, "wb") as f:
            f.write(data)
        out = base + ".mp3"
        r = subprocess.run([ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", raw,
                            "-vn", "-c:a", "libmp3lame", "-b:a", "320k", out],
                           capture_output=True, creationflags=_no_window())
        try:
            os.remove(raw)
        except OSError:
            pass
        if r.returncode == 0 and os.path.isfile(out):
            return {"ok": True, "path": out, "name": os.path.basename(out), "mp3": True}
    out = base + "." + extension     # without ffmpeg, the recording is kept as it came (webm)
    with open(out, "wb") as f:
        f.write(data)
    return {"ok": True, "path": out, "name": os.path.basename(out), "mp3": False}


# ---------------------------------------------------------------- background jobs
def convert(t):
    """Video -> mp3 320k, the sound only."""
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        return "error", "ffmpeg is missing: " + ffmpeg_install_command()
    os.makedirs(CONVERTED, exist_ok=True)
    part = t["path"] + ".part.mp3"
    r = subprocess.run([ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", t["source"],
                        "-vn", "-map", "0:a:0", "-c:a", "libmp3lame", "-b:a", "320k", part],
                       capture_output=True, creationflags=_no_window())
    if r.returncode != 0 or not os.path.isfile(part):
        try:
            os.remove(part)
        except OSError:
            pass
        message = r.stderr.decode("utf-8", "replace").strip().splitlines()
        return "error", (message[-1] if message else "conversion failed")[:200]
    os.replace(part, t["path"])
    return "done", None


_model = {"name": None, "object": None}
# lines Whisper tends to invent on music without voice
NOISE = ("sous-titres", "sous-titrage", "amara.org", "merci d'avoir regardé", "thank you for watching",
         "thanks for watching", "abonnez-vous", "subscribe", "ondertiteling", "untertitel")


def _load_model(name):
    if _model["name"] != name:
        from faster_whisper import WhisperModel      # heavy: imported only when lyrics are needed
        _model["object"] = WhisperModel(name, device="cpu", compute_type="int8",
                                        cpu_threads=max(2, (os.cpu_count() or 4) - 2))
        _model["name"] = name
    return _model["object"]


def _lrc_time(s):
    m, s = divmod(max(0.0, s), 60)
    return f"[{int(m):02d}:{s:05.2f}]"


def transcribe(t, model_name):
    """Lyrics with word timings. Writes Lyrics/<id>.json + <name>.txt + <name>.lrc."""
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("ffmpeg is missing: " + ffmpeg_install_command())
    # 16 kHz mono, band-passed to the voice range: Whisper hears singing better.
    # Decoded by ffmpeg and passed as an array (the PyAV decoder of faster-whisper breaks with av 19).
    r = subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-i", t["path"], "-vn",
                        "-ac", "1", "-ar", "16000", "-af", "highpass=f=120,lowpass=f=6500",
                        "-f", "f32le", "pipe:1"], capture_output=True, creationflags=_no_window())
    if r.returncode != 0 or not r.stdout:
        raise RuntimeError("could not read the sound")
    import numpy
    audio = numpy.frombuffer(r.stdout, dtype=numpy.float32)
    model = _load_model(model_name)
    segments, info = model.transcribe(
        audio, vad_filter=True, vad_parameters={"min_silence_duration_ms": 700},
        word_timestamps=True, condition_on_previous_text=False,
        beam_size=1 if "turbo" in model_name else 5,
        no_speech_threshold=0.55, compression_ratio_threshold=2.2)
    # progress estimated from the elapsed time (an instrumental returns no line at all)
    finished = threading.Event()
    start = time.time()
    expected = max(10.0, info.duration * (0.5 if "large" in model_name else 0.2))

    def estimate():
        while not finished.wait(1):
            j = jobs.setdefault(t["id"], {})
            j["pct"] = max(j.get("pct") or 0, min(0.95, (time.time() - start) / expected))

    threading.Thread(target=estimate, daemon=True).start()
    try:
        lines = read_segments(t, segments, info)
    finally:
        finished.set()
    return write_lyrics(t, lines, info, model_name)


def read_segments(t, segments, info):
    lines, previous, repeats = [], None, 0
    for s in segments:
        j = jobs.setdefault(t["id"], {})
        j["pct"] = max(j.get("pct") or 0, min(0.99, s.end / max(info.duration, 1)))
        text = s.text.strip()
        if not text or any(x in text.lower() for x in NOISE):
            continue
        if s.no_speech_prob > 0.7 and s.avg_logprob < -0.9:
            continue
        repeats = repeats + 1 if text == previous else 0
        previous = text
        if repeats >= 3:    # Whisper's usual loop on an instrumental part
            continue
        words = [{"s": round(w.start, 2), "e": round(w.end, 2), "w": w.word} for w in (s.words or [])]
        lines.append({"s": round(s.start, 2), "e": round(s.end, 2), "text": text, "words": words})
    return lines


def write_lyrics(t, lines, info, model_name):
    word_count = sum(len(l["text"].split()) for l in lines)
    data = {"language": info.language, "confidence": round(info.language_probability, 2),
            "model": model_name, "lines": lines if word_count >= 6 else []}
    write_json(os.path.join(LYRICS, t["id"] + ".json"), data)
    if word_count < 6:
        return "none"
    base = os.path.join(LYRICS, safe_name(t["name"]))
    with open(base + ".txt", "w", encoding="utf-8") as f:
        f.write("\n".join(l["text"] for l in lines) + "\n")
    with open(base + ".lrc", "w", encoding="utf-8") as f:
        f.write(f"[ti:{t['name']}]\n" + "\n".join(_lrc_time(l["s"]) + l["text"] for l in lines) + "\n")
    return "done"


def jobs_loop():
    """One worker: conversions first (fast), then lyrics (slow)."""
    while True:
        wake_up.wait(5)
        wake_up.clear()
        while True:
            library = read_library()
            to_convert = [t for t in library["tracks"] if t.get("conversion") in ("queued", "running")]
            if to_convert:
                t = to_convert[0]
                jobs[t["id"]] = {"conversion": "running"}
                state, error = convert(t)
                update_track(t["id"], conversion=state, error=error)
                jobs[t["id"]] = {"conversion": state}
                continue
            settings = load_settings()
            if settings.get("lyrics") is False:
                break
            to_transcribe = [t for t in library["tracks"]
                             if t.get("lyrics") in ("queued", "running", None)
                             and t.get("conversion") in (None, "done") and os.path.isfile(t["path"])]
            if not to_transcribe:
                break
            t = to_transcribe[0]
            jobs[t["id"]] = {"lyrics": "running", "pct": 0}
            try:
                state = transcribe(t, settings.get("lyrics_model") or DEFAULT_LYRICS_MODEL)
            except Exception as e:
                state = "error"
                update_track(t["id"], error=str(e)[:200])
            update_track(t["id"], lyrics=state)
            jobs[t["id"]] = {"lyrics": state, "pct": 1}


# ---------------------------------------------------------------- api
def open_in_file_manager(path, select=False):
    if sys.platform == "win32":
        if select:
            subprocess.Popen(["explorer", "/select,", os.path.normpath(path)])
        else:
            os.startfile(path)
    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", path] if select else ["open", path])
    else:
        subprocess.Popen(["xdg-open", os.path.dirname(path) if select else path])


def api(name, d):
    if name == "library":
        library = read_library()
        for t in library["tracks"]:
            t["missing"] = not os.path.isfile(t["path"]) and t.get("conversion") in (None, "done")
        return library
    if name == "import":
        if window is None:
            return {"tracks": [], "no_window": True}
        import webview
        chosen = window.create_file_dialog(
            webview.FileDialog.OPEN, allow_multiple=True,
            directory=os.path.join(os.path.expanduser("~"), "Music"),
            file_types=("Music and videos (*.mp3;*.wav;*.m4a;*.aac;*.ogg;*.flac;*.opus;*.mp4;*.mov;*.mkv;*.webm)",
                        "All files (*.*)"))
        return {"tracks": add_paths(list(chosen or []))}
    if name == "add":
        return {"tracks": add_paths(d.get("paths") or [])}
    if name == "analysis":
        with lock:
            library = read_library()
            for t in library["tracks"]:
                if t["id"] == d.get("id"):
                    t["analysis"] = d.get("analysis")
            write_json(LIBRARY, library)
        return {"ok": True}
    if name == "order":
        with lock:
            library = read_library()
            known = {t["id"] for t in library["tracks"]}
            library["order"] = [i for i in d.get("ids", []) if i in known]
            write_json(LIBRARY, library)
        return {"ok": True}
    if name == "remove":
        with lock:
            library = read_library()
            library["tracks"] = [t for t in library["tracks"] if t["id"] != d.get("id")]
            library["order"] = [i for i in library["order"] if i != d.get("id")]
            write_json(LIBRARY, library)
        return {"ok": True}
    if name == "settings":
        save_settings(d.get("settings") or {})
        wake_up.set()
        return {"ok": True}
    if name == "jobs":
        library = read_library()
        states = {t["id"]: {"conversion": t.get("conversion"), "lyrics": t.get("lyrics"), "error": t.get("error")}
                  for t in library["tracks"]}
        for tid, j in list(jobs.items()):
            if tid in states:
                states[tid].update(j)
        return states
    if name == "lyrics":
        data = read_json(os.path.join(LYRICS, os.path.basename(d.get("id", "")) + ".json"))
        return data if "lines" in data else {"lines": None}
    if name == "redo_lyrics":
        update_track(d.get("id"), lyrics="queued", error=None)
        jobs.pop(d.get("id"), None)
        wake_up.set()
        return {"ok": True}
    if name == "open_lyrics":
        for t in read_library()["tracks"]:
            if t["id"] == d.get("id"):
                txt = os.path.join(LYRICS, safe_name(t["name"]) + ".txt")
                if os.path.isfile(txt):
                    open_in_file_manager(txt, select=True)
                    return {"ok": True}
        os.makedirs(LYRICS, exist_ok=True)
        open_in_file_manager(LYRICS)
        return {"ok": True}
    if name == "ffmpeg":
        return {"present": bool(find_ffmpeg()), "command": ffmpeg_install_command()}
    if name == "open_folder":
        path = d.get("path")
        if path and os.path.isfile(path):
            open_in_file_manager(path, select=True)
        else:
            os.makedirs(RECORDINGS, exist_ok=True)
            open_in_file_manager(RECORDINGS)
        return {"ok": True}
    if name == "fullscreen":
        if window is not None:
            window.toggle_fullscreen()
        return {"ok": True}
    return {"error": "unknown"}


# ---------------------------------------------------------------- local server
def script_json(value):
    """JSON that can sit inside a <script> element."""
    return json.dumps(value, ensure_ascii=False).replace("</", "<\\/")


def page():
    with open(os.path.join(UI, "index.html"), encoding="utf-8") as f:
        html = f.read()
    i18n = ui_languages()
    settings = load_settings()
    if settings.get("ui_language") not in i18n:
        settings["ui_language"] = DEFAULT_UI_LANGUAGE
    values = {"__TOKEN__": TOKEN, "__I18N__": script_json(i18n), "__SETTINGS__": script_json(settings)}
    # one pass, so that a value never gets its own content replaced
    html = re.sub("|".join(re.escape(k) for k in values), lambda m: values[m.group(0)], html)
    return html.encode("utf-8")


STATIC = {"/app.js": "text/javascript", "/analysis.js": "text/javascript"}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, body, kind="application/json; charset=utf-8", headers=None):
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def _token_ok(self, q):
        return secrets.compare_digest(q.get("t", [""])[0], TOKEN)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        if u.path in ("/", "/index.html"):
            return self._send(200, page(), "text/html; charset=utf-8")
        if u.path == "/favicon.ico":
            with open(os.path.join(UI, "icon.ico"), "rb") as f:
                return self._send(200, f.read(), "image/x-icon", {"Cache-Control": "max-age=86400"})
        if u.path in STATIC:
            with open(os.path.join(UI, u.path[1:]), "rb") as f:
                return self._send(200, f.read(), STATIC[u.path] + "; charset=utf-8")
        if u.path.startswith("/fonts/"):
            path = os.path.join(UI, "fonts", os.path.basename(u.path))
            if os.path.isfile(path):
                with open(path, "rb") as f:
                    return self._send(200, f.read(), "font/woff2", {"Cache-Control": "max-age=86400"})
        if u.path.startswith("/track/") and self._token_ok(q):
            path = path_of(u.path.split("/")[-1])
            if path and os.path.isfile(path):
                with open(path, "rb") as f:
                    data = f.read()
                return self._send(200, data, mimetypes.guess_type(path)[0] or "application/octet-stream")
        self._send(404, b"{}")

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        if not self._token_ok(q):
            return self._send(403, b"{}")
        size = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(size) if size else b""
        try:
            if u.path == "/recording":
                ext = "".join(c for c in q.get("ext", ["webm"])[0] if c.isalnum())[:5] or "webm"
                return self._json(save_recording(body, ext))
            if u.path.startswith("/api/"):
                return self._json(api(u.path[5:], json.loads(body.decode("utf-8") or "{}")))
        except Exception as e:
            return self._json({"ok": False, "error": str(e)}, 500)
        self._send(404, b"{}")


def start_server(port=0):
    try:
        migrate()
    except Exception:
        pass
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    threading.Thread(target=jobs_loop, daemon=True).start()
    wake_up.set()
    return server.server_address[1]


# ---------------------------------------------------------------- window
def dark_title_bar():
    """Black title bar on Windows 11, like the rest of the app. The window is looked up among the
    windows of this process: a folder named "Mix" open in the file explorer has the same title."""
    if sys.platform != "win32":
        return
    try:
        user32, pid = ctypes.windll.user32, os.getpid()
        found = []

        @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
        def each(hwnd, _):
            owner = ctypes.c_ulong()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
            if owner.value == pid and user32.IsWindowVisible(hwnd):
                found.append(hwnd)
            return True

        user32.EnumWindows(each, 0)
        for hwnd in found:
            for attribute, value in ((20, 1), (35, 0x00050505), (36, 0x00D3E0E8)):
                v = ctypes.c_int(value)
                ctypes.windll.dwmapi.DwmSetWindowAttribute(ctypes.c_void_p(hwnd), attribute, ctypes.byref(v), ctypes.sizeof(v))
    except Exception:
        pass


def on_drop(event):
    """Files dropped on the window: pywebview gives their full path."""
    paths = [f.get("pywebviewFullPath") for f in event.get("dataTransfer", {}).get("files", [])]
    paths = [p for p in paths if p]
    if not paths:
        return
    tracks = add_paths(paths)
    try:
        window.evaluate_js(f"receiveTracks({json.dumps(tracks, ensure_ascii=False)})")
    except Exception:
        pass


def main():
    global window
    if "--prepare-lyrics" in sys.argv:   # used by the installer: download the lyrics model, then exit (0 = ready)
        i = sys.argv.index("--prepare-lyrics")
        name = sys.argv[i + 1] if len(sys.argv) > i + 1 else DEFAULT_LYRICS_MODEL
        try:
            _load_model(name)
        except Exception:
            import traceback
            traceback.print_exc()
            with open(os.path.join(tempfile.gettempdir(), "mix-prepare-lyrics.log"), "w", encoding="utf-8") as f:
                traceback.print_exc(file=f)
            sys.exit(1)
        sys.exit(0)
    if "--server" in sys.argv:   # to try the page in a browser: python mix.py --server 8765
        port = start_server(int(sys.argv[sys.argv.index("--server") + 1]))
        print(f"http://127.0.0.1:{port}/", flush=True)
        threading.Event().wait()

    import webview
    from webview.dom import DOMEventHandler

    if sys.platform == "win32":
        try:   # lyrics run in the background: the sound of the mix (WebView2) comes first
            ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x4000)
        except Exception:
            pass
    port = start_server()
    window = webview.create_window("mix", f"http://127.0.0.1:{port}/", width=1440, height=900,
                                   min_size=(980, 640), background_color="#050505")

    def loaded():
        try:
            window.dom.document.events.drop += DOMEventHandler(on_drop, True, True)
        except Exception:
            pass

    window.events.shown += dark_title_bar
    window.events.loaded += loaded
    webview.start()


if __name__ == "__main__":
    main()
