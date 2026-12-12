# mix

**Import your MP3s, press one button: mix picks the right transition between each pair of songs and plays the whole playlist for you, with a visualizer and the lyrics on screen.**

A desktop DJ app for Windows (and macOS / Linux from source). Two decks, 10 saved transitions, a "best transition" button, an auto mix, MP4 videos converted to MP3, and lyrics written on your computer when you import a song. The interface is available in 10 languages.

![The mix app](docs/screenshot-main.png)

## What it does

- **Import MP3s** (and WAV, M4A, FLAC, OGG…) with the button or by dropping files or a whole folder on the window.
- **MP4 and other videos** are converted to MP3 on import (into `Music/Mix/Converted`).
- **Analysis on import**: tempo (BPM), beat grid, where the intro ends and where the outro starts, loudness.
- **10 saved transitions**: bass swap, crossfade, filter sweep, long blend, reverb wash, echo out, rise and drop, hard cut, vinyl brake, spinback. Each card draws its curves; the length goes from 4 to 64 beats.
- **"Best transition" button**, on by default: it looks at the tempo gap and the energy of the ending and of the next intro, picks a transition and says why in one sentence (for example: *tempos far apart (87 / 115 bpm): the echo hides the change*).
- **Auto mix**: plays the whole playlist and starts each transition on the bar, at the right moment near the end of the song.
- **Two decks** with EQ (low, mid, high), filter, volume, tempo sync and a crossfader, for when you want to play by hand.
- **Lyrics**: written on your computer when you import a song (Whisper, no online service), shown karaoke style under the playlist and big on the visualizer. Click a line to jump there. They are also saved as `.txt` and `.lrc`. Instrumentals are recognized and stay without lyrics.
- **Visualizer** in three modes (spectrum, ring, line), with embers on the beat and a full-screen stage.
- **Record** the whole mix as an MP3 (320 kbit/s).
- **Interface in 10 languages**: English (default), Français, Nederlands, Deutsch, Español, Italiano, Português, Polski, Українська, Norsk. Switch at any time from the header.

![The visualizer in full screen with the lyrics](docs/screenshot-stage.png)

## Install

### One click (Windows, macOS, Linux)

1. Download the project: green **Code → Download ZIP** button, then unzip it.
2. Run the installer:
   - **Windows**: double-click **`installer.cmd`**;
   - **macOS / Linux**: open a terminal in the folder and type `sh installer.cmd`.
3. Answer the questions (Enter = default):
   - **`Language of the app? [en]`**: the interface language. Type one of the codes below (or the language's name), or press Enter for the default: English, or the language already chosen if you run the installer again.
   - **`Install everything (recommended)?`**: installs ffmpeg, the lyrics model and a Desktop shortcut in one go. Answer no to choose each one separately.

| Code | Language |
| --- | --- |
| `en` | English (default) |
| `fr` | Français |
| `nl` | Nederlands |
| `de` | Deutsch |
| `es` | Español |
| `it` | Italiano |
| `pt` | Português |
| `pl` | Polski |
| `uk` | Українська |
| `nb` | Norsk |

The installer checks every tool, **installs only what is missing** and leaves everything else alone. It is safe to run again, for example to update.

| It checks | What for | If missing |
| --- | --- | --- |
| Microsoft Edge WebView2 (Windows) | the app window | installed automatically |
| Python 3.10+ (macOS, Linux; Windows when no prebuilt app is available) | running or building the app | installed automatically |
| GTK + WebKit (Linux) | the app window | installed automatically |
| ffmpeg | converting videos, writing lyrics, saving recordings | **offered**: your choice. Mixing MP3 files works without it |
| Lyrics model (Whisper large-v3-turbo, ~1.6 GB) | writing lyrics on your computer | **offered**: your choice. Otherwise the app downloads it before the first lyrics |
| Homebrew (macOS) | installing the tools above | installed automatically if a tool is missing |

Where the app goes:

| System | App | Shortcuts |
| --- | --- | --- |
| Windows | `%LOCALAPPDATA%\Programs\Mix` | Start menu + Desktop (optional) |
| macOS | `~/Applications/mix.app` | Launchpad + Desktop (optional) |
| Linux | `~/.local/share/mix` | applications menu + Desktop (optional) |

The chosen interface language is saved in `~/Music/Mix/settings.json` (`%USERPROFILE%\Music\Mix\settings.json` on Windows), under the key `ui_language`. You can change it later from the app header.

No administrator rights are needed on Windows, unless a missing tool asks for them. On Linux, installing system packages asks for your password (`sudo`).

Installer options:

| Windows | macOS / Linux | Effect |
| --- | --- | --- |
| `installer.cmd -All` | `sh installer.cmd --all` | install every optional component without asking (the language is still asked, unless given with `-Language` / `--language`) |
| `installer.cmd -Yes` | `sh installer.cmd --yes` | no questions at all: take every default answer |
| `installer.cmd -Language fr` | `sh installer.cmd --language fr` | set the interface language |
| `installer.cmd -Folder <path>` | `MIX_FOLDER=<path> sh installer.cmd` | install somewhere else |
| `installer.cmd -Desktop <path>` | `MIX_DESKTOP=<path> sh installer.cmd` | put the Desktop shortcut somewhere else |
| `installer.cmd -Menu <path>` | | put the Start menu shortcut somewhere else |
| `installer.cmd -Uninstall` | `sh installer.cmd --uninstall` | uninstall |

**Uninstall** removes the app and its shortcuts, and asks whether to remove the lyrics model too (default: yes). Your playlist, mixes, lyrics and settings are kept.

### Just the app (Windows)

Download **`Mix-windows.zip`** from the [Releases](../../releases) page, unzip it and run `Mix\Mix.exe`. No installation needed. For videos, lyrics and recordings, install ffmpeg once: `winget install ffmpeg`.

> Windows may show "Windows protected your PC" because the app is not signed: click **More info → Run anyway**.

### Requirements, if you prefer to install everything yourself

- **Windows 10 or 11** with WebView2 (already there on Windows 11), or **macOS 11+**, or **Linux** with GTK 3 and WebKit2GTK (`python3-gi`, `gir1.2-webkit2-4.1` on Debian/Ubuntu).
- **Python 3.10 or later** to run from source (see below).
- **ffmpeg** for videos, lyrics and recordings.
- **Internet** only once, to download the lyrics model. Everything else works offline.

## Usage

1. **Import** songs: the **import mp3 / mp4** button, `Ctrl + O`, or drop files on the window. The first song goes on deck **a**, the next one waits on deck **b**.
2. Press **play** (or `Space`).
3. Press **start the transition** (`T`) when you want to move to the next song, or turn on **auto mix** (`M`) and let it play the whole playlist.
4. Leave **best transition** on to let mix choose, or click a card to pick one yourself and choose its length in beats.

| Shortcut | Action |
| --- | --- |
| `Space` | play / pause |
| `T` | start the transition |
| `M` | auto mix on / off |
| `B` | best transition on / off |
| `1` … `0` | pick one of the 10 transitions |
| `V` | change the visualizer |
| `F` | full screen (`Esc` to leave) |
| `P` | lyrics on the visualizer |
| `R` | record the mix |
| `Ctrl + O` | import |

In the playlist: double-click a song to load it on a free deck, drag a song to move it or drop it on a deck, **smooth order** sorts the songs so that each one follows a close tempo.

Your files stay where they are. mix keeps its own files in `Music/Mix` in your home folder:

| Folder | Content |
| --- | --- |
| `Music/Mix/Converted` | the MP3 of each imported video |
| `Music/Mix/Lyrics` | the lyrics of each song (`.json`, `.txt`, `.lrc`) |
| `Music/Mix/Recordings` | your recorded mixes |

## Lyrics

Lyrics are written by [faster-whisper](https://github.com/SYSTRAN/faster-whisper) (the Whisper speech recognition model), **on your computer**: no song leaves it.

- **Speed**: about 1 minute per sung minute on a recent processor, in the background, one song at a time. The mix keeps playing meanwhile; the transcription runs at low priority so that the sound stays smooth.
- **Quality**: in the settings, **accurate** uses `large-v3-turbo` (~1.6 GB, default) and **fast** uses `small` (~480 MB, about 3 times quicker, fewer right words). Each model is downloaded once, the first time it is needed.
- **Instrumentals**: songs where no voice is found are marked *instrumental* and get no lyrics.
- **Limits**: like any speech recognition, it gets some words wrong, more often on fast rap or heavy effects. Click **redo** to try again (for example after switching the quality).
- **Turn off**: settings → **lyrics on import** → no.
- From a terminal, the model can be downloaded in advance: `Mix.exe --prepare-lyrics large-v3-turbo` (or `python mix.py --prepare-lyrics large-v3-turbo` from source); the exit code is 0 when the model is ready.

## Run from source

With Python 3.10 or later (3.12 recommended):

```bash
pip install -r requirements.txt
python mix.py
```

To try the interface in a browser instead of the app window: `python mix.py --server 8765`, then open the address it prints.

### Rebuild the app

```bat
pip install -r requirements.txt pyinstaller
tools\build.cmd
```

The app is built in `dist\Mix\` (with `Mix.exe`), and `dist\Mix-windows.zip` is ready to upload to a Release. A folder rather than a single exe: the app starts in a few seconds, where a single exe would unpack itself at every launch.

### Add an interface translation

1. Copy `ui/i18n/en.json` to `ui/i18n/<code>.json` (for example `ui/i18n/sv.json`).
2. Translate the values and keep the keys and the `{placeholders}` as they are. `en.json` is the reference. Plural forms are keys ending in `.one`, `.few`, `.many`, `.other`.
3. The app picks up the new file on its own. To show the language's own name in the switcher, add it to `UI_NAMES` in `ui/app.js`, and to `UI_LANGUAGE_ORDER` in `mix.py` to choose its place.
4. So that the installer can offer it, add it to `$LANGUAGES` in `tools/installer.ps1` and to `LANG_CODES` / `LANG_NAMES` in `tools/install.sh`.

## How it works

| File | Role |
| --- | --- |
| `mix.py` | the window (pywebview), a small local server for the interface and the songs, the library, video conversion and lyrics (in the background) |
| `ui/index.html` | the page and its look |
| `ui/app.js` | everything you hear and see: the two decks (Web Audio), the transitions, the best-transition choice, the auto mix, the visualizer, the karaoke, the recording |
| `ui/analysis.js` | the analysis of a song (tempo, beat grid, intro, outro), in a background thread of the page |
| `ui/i18n/` | interface translations, one JSON file per language (`en.json` is the reference) |
| `installer.cmd` | the installer, the same file for Windows, macOS and Linux |
| `tools/` | installers (`installer.ps1`, `install.sh`) and building the exe (`build.cmd`) |

A few details:

- **Tempo**: the analysis finds the onsets of the sound, then the tempo by autocorrelation, refined with a comb of beats; the first beat of the bar comes from where the bass hits.
- **Transitions** are curves on the sound parameters (volume, EQ, filters, echo, reverb, playback speed), scheduled on the audio clock so that they land on the beat. When two songs have close tempos, the incoming one is synced, then brought back slowly to its own tempo after the transition.
- **Lyrics**: the song is decoded by ffmpeg, band-limited to the voice range, then transcribed by faster-whisper with a voice detector (which keeps it from inventing words on instrumentals). Each word keeps its timing, hence the karaoke.

## Limits

- Tempo sync changes the pitch a little (up to about 8 %) while the two songs play together, then the incoming song goes back slowly to its normal speed.
- The tempo can be found at half or double speed on some songs (very slow or very busy ones); the transitions still land on the beat in most cases.
- Lyrics are a guess by speech recognition: some words are wrong (see [Lyrics](#lyrics)).
- Only songs you have on your computer: no streaming service.
- macOS and Linux run from source (no prebuilt app) and have not been tried on a real Mac or Linux PC.

## Credits

- [pywebview](https://github.com/r0x0r/pywebview): the desktop window (BSD-3-Clause)
- [faster-whisper](https://github.com/SYSTRAN/faster-whisper): lyrics (MIT), with [CTranslate2](https://github.com/OpenNMT/CTranslate2) (MIT), [ONNX Runtime](https://onnxruntime.ai) (MIT), [PyAV](https://github.com/PyAV-Org/PyAV) (BSD-3-Clause, its FFmpeg libraries under LGPL-2.1), [huggingface_hub](https://github.com/huggingface/huggingface_hub) and [tokenizers](https://github.com/huggingface/tokenizers) (Apache-2.0)
- [Whisper](https://github.com/openai/whisper) large-v3-turbo model (MIT), downloaded by the app, not bundled
- [numpy](https://numpy.org) (BSD-3-Clause)
- [FFmpeg](https://ffmpeg.org): video conversion, decoding for the lyrics, MP3 recordings (installed separately, not bundled)
- Fonts **Jacquard 24** (The Soft Type Project) and **Archivo** (Omnibus-Type), under the SIL Open Font License 1.1: licenses in [`ui/fonts/`](ui/fonts/)

## License

The **mix** code is licensed under **[Creative Commons BY-ND 4.0](https://creativecommons.org/licenses/by-nd/4.0/)** by CapoDev96:

- ✅ you may download, use and share the tool **as is**, even commercially, as long as you credit the author;
- ❌ you may not distribute a **modified version**.

The libraries, programs, model and fonts above keep their own licenses. See [LICENSE](LICENSE).

Mix only songs you have the right to use, especially when you share a recording.

## Feedback

This repository does not accept code contributions. To report a problem or suggest an idea, open an [issue](../../issues/new/choose). Security problems: see [SECURITY.md](SECURITY.md). Version history: [CHANGELOG.md](CHANGELOG.md).
