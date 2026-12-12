# Changelog

All notable changes to this project are documented here.
Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioning follows [SemVer](https://semver.org/).

## [1.0.0] - 2026-12-12

### Added
- Two decks with EQ (low, mid, high), filter, volume, tempo sync and a crossfader.
- 10 saved transitions: bass swap, crossfade, filter sweep, long blend, reverb wash, echo out, rise and drop, hard cut, vinyl brake, spinback. Each one has a length from 4 to 64 beats.
- "Best transition" button, on by default: picks the transition that suits the two songs (tempo gap, energy of the ending and of the intro) and says why.
- Auto mix: plays the whole playlist and starts each transition at the right moment near the end of the song.
- Analysis on import: tempo (BPM), beat grid, intro and outro, loudness.
- MP4 (and other video) files are converted to MP3 on import.
- Lyrics written on import, on the computer (faster-whisper), shown karaoke style under the playlist and on the visualizer; saved as .txt and .lrc.
- Visualizer in three modes (spectrum, ring, line), with a full-screen stage.
- Recording of the whole mix as MP3 (320 kbit/s).
- Interface in 10 languages (English by default) with a switcher in the header.
- One-click installer for Windows, macOS and Linux: app language, "install everything" option (ffmpeg, lyrics model, Desktop shortcut), uninstall.

[1.0.0]: https://github.com/CapoDev96/Mix/releases/tag/v1.0.0
