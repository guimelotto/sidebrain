# Sidebrain

Local-first voice & audio toolkit for macOS: dictation, meeting notes, read-aloud and an English tutor, all on-device.

Talk instead of typing, get notes from your calls, have any text read to you, and practise your
English — with the speech work done on your own Mac.

> **Install it with Claude Code.** Clone this repo to a folder where it can stay (the app reads
> its settings and data from there), open [Claude Code](https://claude.com/claude-code) in that
> folder and say:
>
> **"Follow docs/INSTALL.md and set up Sidebrain for me."**
>
> The agent asks you a few questions (your name, languages, which features you want), installs
> what is missing, downloads the models, builds the app and tests each feature with you. It tells
> you when you need to click something, like a macOS permission.

## What it does

| Feature | In one line |
|---|---|
| **Dictation** | Hold Right ⌥, talk, let go: your words are typed where the cursor is, in any app. |
| **Live preview** | While you hold the key, a small bar shows what it hears (or a waveform). |
| **Refine** *(optional)* | Claude cleans up the transcript in your own writing style: grammar, filler words, tone. |
| **Your dictionary** | Names and words the speech model gets wrong are fixed every time. It also learns from your fixes and suggests new entries. |
| **Two languages** | Detects which language you spoke from your own list, so it never flips mid-sentence. |
| **Meeting notes** *(optional)* | Records your mic and the call's sound as two tracks, transcribes them on your Mac, and Claude writes a summary with decisions and action items. Can start by itself on Google Meet calls. |
| **Read aloud** *(optional)* | Reads any text or the clipboard with a natural local voice, with a small player. Portuguese can even use your own voice. |
| **English tutor** *(optional)* | Goes through what *you* said in English in your meetings: corrections with short explanations, what you did well, pronunciation hints, and your progress over time. |

Everything lives in the menu bar. There is also a command line, called `brain` (or `sidebrain`):
`brain dictate`, `brain meeting`, `brain speak`, `brain english`.

## Privacy

- **Audio never leaves your Mac.** Speech-to-text ([whisper.cpp](https://github.com/ggerganov/whisper.cpp))
  and the voices ([Kokoro](https://github.com/thewh1teagle/kokoro-onnx), Qwen3-TTS) run locally.
- **Only text goes out, only to Claude, and only for the features you turn on:** refine, meeting
  summaries, dictionary suggestions and the English review.
- Recordings, transcripts, notes and logs stay in `data/` in this folder. Nothing is committed to git.

## Requirements

- **A Mac with Apple Silicon (M1 or newer).** It does not run on Intel Macs, Windows or Linux:
  the speech model runs on the Apple GPU, and the audio and menu bar helpers use macOS-only APIs.
- **macOS 14.2 or newer** for meeting notes (system audio capture). Dictation works on older versions.
- **Memory:** 16 GB or more is comfortable. 8 GB works with one setting changed.
- **Disk space for the models:**

  | Feature | Download |
  |---|---|
  | Dictation (required) | ~1.6 GB |
  | Live preview | ~190 MB |
  | Read aloud | ~350 MB, plus ~2 GB for your own Portuguese voice |
  | English tutor pronunciation | ~1.3 GB model + ~1–2 GB Python packages |

- **Tools** (the install guide installs them with [Homebrew](https://brew.sh)): Node 22+,
  ffmpeg, whisper.cpp, Xcode Command Line Tools, and `uv` for read aloud and the tutor.
- **Claude, only for the optional features:**
  - an **Anthropic API key** for refine and dictionary suggestions (costs cents per day), and/or
  - a **Claude plan** (Pro, Max, Team) with [Claude Code](https://claude.com/claude-code) for
    meeting summaries and the English tutor (they can use the API key instead).

  With neither, dictation and read aloud still work.

## Quick start

The easy way is the Claude Code prompt at the top. By hand, the short version is:

```bash
git clone https://github.com/guimelotto/sidebrain.git ~/code/sidebrain && cd ~/code/sidebrain
brew install node ffmpeg whisper-cpp uv
npm install && npm test
curl -L --fail -o models/ggml-large-v3-turbo.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin
npm run build:systap && npm run build:trayicons
cp config.local.example.json config.local.json     # your settings — see docs/PERSONALIZE.md
npm run build:app && open dist/mac-arm64/Sidebrain.app
```

…then grant Microphone and Accessibility, and hold Right ⌥ to talk. The full steps, with checks,
permissions and troubleshooting, are in [`docs/INSTALL.md`](docs/INSTALL.md).

## Keys

| Key | Action |
|---|---|
| **Hold Right ⌥** | record → transcribe → paste at the cursor |
| **Double-tap Right ⌥** | hands-free recording; tap to stop, Esc to cancel |
| **Right ⌥ + Page Up** | cycle the language (auto → each language) |
| **Right ⌥ + Page Down** | cycle refine: off → names only → full |
| **Right ⌥ + Home** | fix the last dictation |
| **Right ⌥ + End** | read the clipboard aloud (again = pause) |

On a laptop keyboard, Page Up / Page Down / Home / End are fn + ↑ / ↓ / ← / →. All keys can be
changed.

## Documentation

| File | For |
|---|---|
| [`docs/INSTALL.md`](docs/INSTALL.md) | Installing and setting up, step by step (written for an agent) |
| [`docs/PERSONALIZE.md`](docs/PERSONALIZE.md) | Every personal setting: what it does, its default, how to find your value |
| [`docs/SETUP.md`](docs/SETUP.md) | Everyday use: commands, the menu, updating, logs, uninstalling |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | How the pieces fit together |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | Why it is built this way, decision by decision |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | What is done and ideas for later |
| [`CLAUDE.md`](CLAUDE.md) | How a coding agent should work in this repo |

## Built with

JavaScript on Node 22 (no TypeScript, three dependencies), Electron for the menu bar, Swift for
two small macOS helpers, Python (through `uv`) for the voices and the pronunciation check. No
database and no local chat model. Built and tested on a MacBook M4 Pro with 24 GB.

## License

MIT — see [`LICENSE`](LICENSE).
