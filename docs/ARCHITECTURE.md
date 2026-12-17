# Architecture

## Goal

Turn speech into finished text at the cursor, in any app, without a subscription and without
sending audio anywhere. One hotkey, one optional tone pass.

## Pipeline

```
  always-on    ──▶ ffmpeg (avfoundation) ──▶ memory ring (last 1 s, D26)
  Right ⌥ down ──▶ capture starts WITH that 1 s pre-roll
  Right ⌥ up   ──▶ +300 ms tail            ──▶ /tmp/…/rec.wav   16 kHz mono
  Right ⌥ up   ──▶ whisper.cpp  -l <pt|en>        ──▶ raw transcript   (local, free)
                     │
                     ├── refine OFF ──────────────────────────────┐
                     └── refine ON  ──▶ Claude (tone + grammar) ──┤
                                                                  ▼
                        paste gate ──▶ clipboard ──▶ osascript Cmd+V ──▶ text at the cursor
                        (key up &                 └─▶ old clipboard restored ~600 ms later
                         nothing                  └─▶ WAV + transcript kept (last N) in
                         in flight)                   data/dictation-raw/
```

Meeting notes (D35) run beside dictation:

```
  📞 start ──▶ mic ──────────────▶ ffmpeg ──▶ data/meetings/<id>/me.wav       (Eu)
           └─▶ systap (Core Audio ──▶ ffmpeg ──▶ data/meetings/<id>/others.wav   (Outros)
               process tap)
  ■ stop   ──▶ brain meeting process <dir>
                 whisper-cli -oj per track ──▶ segments.json ──▶ transcript.md (merged by time)
                 claude -p (subscription)  ──▶ summary.md (title, decisions, action items…)
```

The English tutor (D61) reads those meeting folders on demand:

```
  segments.json ──▶ his English turns (+ what the others said before)
  me.wav        ──▶ whisper, literal pass (disfluent prompt, T=0)   ──▶ english/verbatim.json
                ──▶ wav2vec2 phonemes vs espeak (uv, local, MPS)     ──▶ english/pronunciation.json
  turns (text)  ──▶ claude -p (JSON, checked in code)                ──▶ english/review.json
  corrections   ──▶ Kokoro                                           ──▶ english/tts/*.m4a
                ──▶ english/result.json + report.html  ──▶ data/english/profile.json + report.html
```

Two processes, one path: the Electron tray owns the hotkey, the mic, and the paste; the CLI owns
transcription and the refine call. The tray reaches the CLI by spawning it (D15), so the menubar
and the terminal run exactly the same code.

## Components

### Recording — `src/capture.js` + `src/mic-buffer.js`
The tray uses `LiveMic`: one ffmpeg stays open and streams raw s16le PCM into a `PcmRing`
(`src/mic-buffer.js`, pure, unit-tested) that keeps the last `app.preRollMs` (1 s). A press starts a
capture already holding that second; release keeps recording `app.tailMs` (300 ms) for audio still
in the pipe, then writes the WAV. A fresh ffmpeg per press lost the first ~0.3–3 s of speech — see
D26. The pre-roll never reaches back past the previous capture, so a split hold (D25) doesn't repeat
words. If ffmpeg exits or sends nothing for 3 s it is restarted (backoff up to 30 s), and on wake
from sleep. While it's down, the press falls back to `startRecording()`. `app.liveMic=false` turns
it off. Audio stays in memory; the cost is macOS's orange mic dot while Sidebrain runs.

**Which mic** — `src/mic-devices.js` (D27). The tray lists connected inputs (`listAudioDevices()`,
async, every `app.devicePollMs` = 10 s, on wake, and whenever the stream dies) and `pickDevice()`
resolves: the pinned menu choice if connected → `config.app.device` if connected → the built-in mic
→ the first non-virtual input → none. A change calls `LiveMic.setDevice()`. The menu choice
(`auto` or a name) lives in `data/mic.json`.

`startRecording()` spawns `ffmpeg -f avfoundation -i <device> -ar 16000 -ac 1` and returns a
controller; `stop()` writes a `q` to ffmpeg's stdin so the WAV header is flushed properly. The CLI
stops on Enter, the tray stops on key release. `listDevices()` shells out to ffmpeg's device list.

### Transcription — `src/capture.js` + `src/whisper.js` + `src/whisper-server.js`
`transcribe()` (async) POSTs the WAV to the tray's warm `whisper-server` on 127.0.0.1:8178 (model
stays loaded, D28) and falls back to spawning `whisper-cli`. Both run Silero VAD and beam 5. With
`language: "auto"` (default, D29) it detects first, clamps to `dictate.languages`, then transcribes
pinned; it returns `{ text, language, via }`. After that the CLI applies the personal dictionary
(`src/dictionary.js`, D30) before and after the refine pass.

CLI fallback: it normalizes the audio to 16 kHz mono (skipped when it already is), runs
`whisper-cli` with `-l <code>` (always pinned in the end — see D23), reads the `.txt` output, and collapses whisper's
per-segment newlines into spaces so a single utterance pastes as one flow. `whisper.prompt` in
config is an optional vocabulary bias (proper nouns, jargon); it cannot change tone.

### Refine — `src/dictate.js` → `src/llm/cloud.js`
`buildEnhanceSystem()` (pure, unit-tested) builds the system prompt from
`config.dictate.enhancePrompt`, substituting `{language}`. `enhanceText()` sends the transcript to
Claude and records the call in the cost ledger. No API key → the raw text comes back untouched, so
dictation still works offline.

### Paste gate — `src/paste-queue.js`
`PasteQueue` decides *when* a transcript may be pasted. Two rules, one mechanism: never paste while
the dictate key is down, and never paste while another chunk is still transcribing. Anything that
piles up in between is joined and pasted once, in spoken order. This kills two failure modes at
once — a ⌘V sent while Right ⌥ is physically held reaches the app as ⌥⌘V and pastes nothing, and a
hold that splits in two (the key drops mid-sentence) used to paste only its tail. See D25. Pure
state machine, no Electron and no timers, so `app/main.js`'s trickiest ordering is unit-tested.

### History — `src/dictation-history.js`
Copies the last N WAVs into `data/dictation-raw/` with a `history.json` manifest (newest first),
rotating both. Pure `node:fs`, no deps — the Electron process imports it directly for the "Recent
dictations" submenu.

### Cost ledger — `src/usage.js`
One JSON line per Claude call in `data/usage.jsonl`, priced from `config.pricing` (USD per 1M
tokens). Best-effort: a ledger failure never breaks a dictation. `brain cost` aggregates it.

### Meetings — `src/meeting-recorder.js` + `src/meeting.js` + `native/systap/`
`MeetingRecorder` spawns `native/build/systap` (Swift, Core Audio process tap → f32 PCM on stdout,
format JSON on stderr) and a mic ffmpeg; both become 16 kHz mono WAVs written as they stream, each
padded at the start so they share one timeline. `processMeeting` transcribes each track with
whisper-cli (`transcribeSegments`, timestamps via `-oj`), merges them into speaker blocks, writes
`transcript.md`, then `summary.md` through `src/llm/subscription.js` (`claude -p`, the Claude plan)
or the SDK. See D35.

### English tutor — `src/english/` + `native/english/phonemes.py`
`extract.js` (turns, Portuguese filter, me.wav windows, quote → segment), `verbatim.js` (the
literal whisper pass + cache), `review.js` (prompt, blocks, JSON parse and checks),
`pronunciation.js` (phone alignment, Brazilian-typical patterns, baseline flags, the uv runner),
`profile.js` (aggregation, trends, top 3), `report.js` (HTML), `tutor.js` (selection, stages,
caches, Kokoro clips). Each stage caches in `<meeting>/english/`, so re-runs are free and a
failed stage is redone alone. See D61.

### Tray — `app/main.js`
`uiohook-napi` listens for key down/up (Electron's `globalShortcut` can't see releases). Holds
shorter than `app.minHoldMs` are discarded as accidental taps. The dictate key doubles as the
toggle modifier, so a toggle combo aborts the recording its own keydown started. Feedback is the
tray title + menu status line only (D18); everything else goes to `data/app.log`.
The title is one template image composed from SF Symbol masks (`src/tray-icons.js`, drawn once at
startup by `native/build/trayicons`; emoji text if the helper is missing) — D60.
"↻ Paste last dictation in <lang>" (one item per other language) re-runs the CLI on the newest
retained WAV with that `-l`, pastes through the same gate, rewrites that history entry in place
(`updateDictation`), and switches the live language — the menu never takes focus, so the cursor is
still where the wrong-language text landed.

## Data on disk

| Path | What | Committed? |
|---|---|---|
| `config.json` | shared defaults: hotkeys, languages, models, pricing | yes |
| `config.local.json` | one person's settings, deep-merged over `config.json` (D41) | no |
| `dictionary.json` | personal dictionary, seeded from `dictionary.example.json` (D30, D41) | no |
| `.env` | `ANTHROPIC_API_KEY` | no |
| `models/` | whisper weights (~1.6 GB) | no |
| `data/dictation-raw/` | last N recordings + `history.json` | no |
| `data/usage.jsonl` | cost ledger | no |
| `data/app.log` | tray log | no |
| `data/mic.json` | tray microphone choice (`auto` or a device name) | no |
| `data/meetings/<id>/` | `me.wav`, `others.wav`, `meta.json`, `segments.json`, `transcript.md`, `summary.md` | no |
| `data/meetings/<id>/english/` | tutor caches + `result.json`, `report.html`, `tts/*.m4a` (D61) | no |
| `data/english/` | `profile.json`, `report.html`, `baseline.json` (pronunciation baseline) | no |
| `native/build/systap` | compiled system-audio helper (`npm run build:systap`) | no |

The live mic's 1 s ring is memory only — it is never written to disk unless a key is held.

Nothing else is persisted. There is no database — meetings are plain folders (D35).

## Dependencies

`@anthropic-ai/sdk` (refine) · `commander` (CLI) · `uiohook-napi` (global key events) ·
`electron` + `electron-builder` (dev only). External binaries: `ffmpeg`, `whisper-cli`, `osascript`,
`native/build/systap` (built here with `swiftc`), and `claude` (Claude Code) for meeting summaries.
No native module ships in the app bundle, so packaging needs no electron-rebuild.
