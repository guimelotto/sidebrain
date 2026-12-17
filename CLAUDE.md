# CLAUDE.md — operating guide for this repo

> Read this first in any new session. It is the entry point. Deeper detail lives in `docs/`.

> **Setting Sidebrain up on a new machine, or for a different person?** Follow
> [`docs/INSTALL.md`](docs/INSTALL.md) step by step; it asks the person what it needs and checks
> every step. All personal values go in `config.local.json` / `dictionary.json` / `.env` (all
> gitignored) — never in `config.json` or the code. Every setting is described in
> [`docs/PERSONALIZE.md`](docs/PERSONALIZE.md). Where this file says "the owner", read "whoever
> runs this copy".

## Working in this repo (for agents)

**Personal files — never commit them, never print secrets from them:**

| Path | Holds |
|---|---|
| `config.local.json` | the person's settings (name, mic, languages, voice prompt, paths, logins) |
| `dictionary.json` | names and words they say |
| `.env` | `ANTHROPIC_API_KEY` |
| `data/` | dictations, meetings (audio of other people!), transcripts, logs, cost ledger |
| `models/` | downloaded models and the person's own voice sample |

All are in `.gitignore`. Before any commit, run `git status` and make sure none of them shows up.
Don't read meeting transcripts or dictation logs unless the person asks you to; they are private.

**How to work:**
- Setup or settings question → `docs/INSTALL.md` / `docs/PERSONALIZE.md`. Change settings in
  `config.local.json`, not in `config.json` or the code.
- Code change → keep the rules below; add or extend a test (see Conventions); `npm test` must pass.
  Record a meaningful design choice as a new entry at the end of `docs/DECISIONS.md` (`D<n>`).
- After a code change the installed app still runs the old code: `npm run build:app`, copy it to
  `/Applications`, and the person re-grants Accessibility.
- Don't kill processes by name (`pkill -f`, `killall`): find the exact PID and kill only what you
  started.
- Things only the person can do: macOS permission clicks, logging in to Claude Code, pasting the
  API key, talking into the mic. Ask and wait.

## What this is

**Sidebrain** is a macOS voice-to-text tool for one person. Hold **Right ⌥**, talk, release — the words
are transcribed locally by whisper.cpp and pasted at the cursor in whatever app is focused.
Optionally the transcript first goes through Claude, which rewrites it in the owner's writing voice
(grammar, filler, phrasing) without changing the meaning.

It also takes **meeting notes** (D35): tray "📞 Start meeting" records the mic and the Mac's sound
as two tracks, whisper transcribes them locally, and Claude writes a summary (decisions, action
items) — through the owner's Claude subscription (`claude -p`), not the API key.

That is the whole product. It used to be a "second brain" (notes, labeling, summaries, Q&A,
reminders); all of that was cut in v1.0.0 because the owner only ever used dictation — see D24.

## Rules

1. **Audio stays local.** Transcription is always whisper.cpp on-device. Never route audio to a
   cloud STT service. Read aloud is the same the other way: Kokoro on-device, never a cloud TTS (D57).
2. **Only transcript text may leave, only to Claude, only for tone, meeting summaries,
   learning (D47) and the English review (D61).** The refine pass (API), the meeting summary (local `claude -p` on the
   subscription, or the API) and the `brain learn` review are the only calls out. Don't add
   others. (The warm whisper-server is localhost-only, D28.)
3. **No local LLM, no database.** Ollama and SQLite were removed on purpose. If a feature seems to
   need them, that's a strong signal the feature is out of scope.
4. **Keep the logic in the CLI.** The Electron tray spawns `bin/brain.js`; it must stay a thin shell
   (D15) so the tested path and the used path are the same one.
5. **Nothing personal in committed files.** Paths, names, mics, logins, voice prompts and keys go
   in `config.local.json` (deep-merged over `config.json`), `dictionary.json` or `.env` — all
   gitignored (D41). `tests/config.test.mjs` fails if `config.json` gets a `/Users/` path.

## Current status

- **v1.0.0 — dictation only.** Right ⌥ hold → transcribe → paste. Live toggles: **Right ⌥ + Page Up**
  cycles language (pt↔en, pins whisper `-l` to stop code-switch flips), **Right ⌥ + Page Down**
  cycles the refine pass. Tray title shows state `🧠 <flag> <refine>`;
  only the 🧠 slot ever changes (⌨️ held, ⏳ processing, ✅ pasted, ⚠️ error), so all three always show.
  Drawn as monochrome SF Symbols (brain, PT/EN or globe, sparkles…), template images tinted by
  macOS (D60, `npm run build:trayicons`); emoji only as fallback. `app.trayIcons` overrides symbols.
- **Dictation history:** the last N recordings (audio + transcript) are kept in `data/dictation-raw/`
  (gitignored) so a bad transcription is recoverable — tray "Recent dictations" re-copies any of the
  last 10 to the clipboard, "Open recordings folder" reveals the WAVs.
- **Mic picker (D27):** tray "🎙 Microphone" — Automatic (default: `config.app.device` when it's
  plugged in, else the built-in mic, re-checked every 10 s) or pin one mic. Choice saved in
  `data/mic.json`. Away from the desk it just switches to the MacBook mic. If macOS audio wedges
  (device list hangs), the app keeps the current mic and says so — fix: `sudo killall coreaudiod` (D34).
- **Auto language (D29):** default. whisper detects, clamps to `dictate.languages` (pt, en), then
  transcribes pinned. Toggle cycles 🌐 auto → 🇧🇷 → 🇺🇸 to force one.
- **Warm whisper (D28):** the tray keeps `whisper-server` on 127.0.0.1:8178 with the model loaded
  (~0.77 s per dictation vs 1.26 s); the CLI falls back to `whisper-cli`. Silero VAD drops silence.
- **Dictionary (D30):** `dictionary.json` (tray "Edit dictionary…") fixes names whisper gets wrong.
- **Fix + learn (D47):** tray "✏️ Fix last dictation…" (or toggle modifier + Home) edits one of the
  last 10; the fixed text is copied, the pair goes to `data/corrections.jsonl`, and the word
  changes are offered as dictionary entries. Every transcript also goes to
  `data/dictation-log.jsonl` (text only, `dictate.logDays` = 90).
- **Doubt list (D49):** words whisper scored < `dictate.doubtThreshold` (0.5) travel with each
  dictation (`doubts` in the CLI JSON, history and log) and show in the Fix window.
- **`brain learn` (D51):** once a day (≥ 15 new dictations) the tray runs `brain learn`: Claude
  (API, Sonnet 5.5) reads 14 days of the text log and suggests terms / replacements /
  whisper-prompt words. Nothing applies on its own — tray "💡 Review suggestions" approves or rejects;
  rejected ones never return. ~$0.01 a run.
- **Live preview (D48):** while the key is held, a small second whisper-server
  (`models/ggml-small-q5_1.bin`, 127.0.0.1:8179, greedy) shows what it hears in a click-through
  overlay at the bottom of the screen. The paste still comes from turbo. Tray submenu
  "While recording show": live text, waveform (mic level only, D52), pulse (one small
  circle, D53; optional rainbow colors, D54) or nothing. All fade in and out.
- **Read aloud (D57):** tray "🔊 Read aloud…" (text box, prefilled with the clipboard) or toggle
  modifier + End (reads the clipboard; again = pause/resume) speaks the text with Kokoro
  (`models/kokoro-v1.0.onnx`, `native/tts/server.py` on 127.0.0.1:8180 via `uv`, started on
  demand, stopped after 10 min idle). Floating player: ⏮ ⏯ ⏭ by sentence, speed, Now Playing /
  media keys. CLI `brain speak`. Portuguese speaks in the owner's own voice (D58): Qwen3-TTS
  (MLX) cloned from `models/voice-pt.wav` + `.txt`; English stays on Kokoro. Tray submenu
  "🔊 Portuguese voice" switches Kokoro ↔ own voice (D59, `data/tts.json` `ptVoice`).
- **Lock + sounds (D31, D32):** double-tap Right ⌥ = hands-free (🔴), tap stops, Esc cancels.
  Quiet cues on start/lock/stop; tray toggle.
- **Refine model (D33):** Claude Haiku 4.5 (fastest). A refine failure pastes the raw text.
- **Refine modes (D50):** the toggle cycles ✏️ off → 🔤 names → ✨ full. "names" (`--names`,
  `src/names.js`) lets Claude only swap misheard words for dictionary terms; code keeps a swap only
  when it sounds alike or was a doubt, and skips the call when nothing looks like a term.
- **Wrong language?** Tray "↻ Paste last dictation in <other lang>" re-transcribes the last
  retained WAV in that language, pastes it at the cursor, updates its history entry in place, and
  switches dictation to that language.
- **Cost ledger:** every refine call appends to `data/usage.jsonl`; `brain cost [--since
  today|week|all]` totals it, priced from `config.pricing`. `ANTHROPIC_API_KEY` lives in `.env`
  (auto-loaded). No key = dictation still works, it just pastes the raw whisper text.
- **Packaged app:** `npm run build:app` → `dist/mac-arm64/Sidebrain.app`, bundle id from `app.appId`
  (default `app.sidebrain.local`; keep an older id in `config.local.json` to keep macOS grants, D62). Unsigned, so re-grant
  Accessibility after each update — until then hotkeys and paste are off (the rest runs; the hook
  waits for the grant instead of freezing the app, D40). Logs to `data/app.log`.
- **Paste gate:** a transcript is only pasted once the dictate key is up and nothing is still
  transcribing. A ⌘V sent while Right ⌥ is held arrives as ⌥⌘V and pastes nothing, and a hold
  that splits in two would otherwise paste only its tail — see D25.
- **Live mic (D26):** the tray keeps one ffmpeg open and a 1 s pre-roll in memory, so a press
  records from *before* the key went down — a fresh ffmpeg per press used to cut the first
  0.3–3 s. macOS shows the orange mic dot while Sidebrain runs. `app.liveMic=false` = old behavior.
  The stream comes from `systap --mic` (D38), not ffmpeg's avfoundation, which drops ~10% of the
  audio. It falls back to avfoundation if systap can't run.
- **Meeting notes (D35):** tray 📞 → `data/meetings/<date-time>/` with `me.wav` (mic) + `others.wav`
  (system audio, `native/build/systap` — Swift Core Audio process tap, build with
  `npm run build:systap`; it captures the mic too — ffmpeg's avfoundation drops ~10%, D36).
  Stop → `brain meeting process <dir>` → ≤30 s chunks, language detected per chunk, via the warm
  server → `transcript.md` ("Eu:" / "Outros:" by time) → `summary.md` via `claude -p` on Opus 5.5
  (subscription; `config.models.subscription`). Needs "System Audio Recording" permission; without it macOS
  hangs, so the recorder times out and says so. 📝 Meetings submenu opens past notes.
  Tray "Open notes when ready" (D55) opens `summary.md` when done; off = kept, nothing opens.
  Each summary is also copied to `meeting.exportDir` (`<exportDir>/<id>.md`, with frontmatter;
  `null` = off, set it in `config.local.json`) for other tools — D37. Backfill: `brain meeting export`.
  **Auto-record (D39), off by default (D41):** a Google Meet call in Chrome (Chrome capturing the mic + a
  `meet.google.com/xxx-xxxx-xxx` tab) starts the recording after 6 s and stops it 30 s after the
  call ends. Tray toggle "Auto-record Google Meet". Needs Automation permission (Sidebrain → Chrome).
  A recording started by hand during a call is adopted and stops with it; Start right after Stop
  is ignored (double click); no call for 90 min → "still recording?" notification (D42).
  If Chrome's AppleScript can't list tabs (empty, error, no permission), Chrome on the mic alone
  counts as a call (D44).
- **English tutor (D61):** `brain english review [<id>|--last|--since week|--all]` / tray
  "🗣 Review my English" — his English turns from meetings, re-transcribed literally (whisper,
  disfluent prompt, T=0), reviewed by Claude (`claude -p`, JSON checked in code: quote must be in
  the turn), pronunciation via a local wav2vec2 phoneme model vs espeak (uv, **experimental**,
  flagged only well above a colleagues' baseline), Kokoro clips of each fix, HTML per meeting +
  `data/english/profile.json` / `report.html` (top 3, trends). On demand; `english.autoAfterMeeting`
  off. Caches in `<meeting>/english/`.
- **Config layering (D41):** `config.json` = shared defaults; `config.local.json` (gitignored) =
  this person's settings, deep-merged on top. `dictionary.json` is seeded from
  `dictionary.example.json`. The packaged app finds the project via `brainHome`, stamped in by
  `npm run build:app` — rebuild after moving the folder.
- **Tests:** hermetic tests, `npm test`, run automatically before every push.

## Checkpoints (git tags)

Every milestone gets an **annotated git tag** so any known-good state is one `git checkout` away.
Scheme: `vMAJOR.MINOR.0` tracking `package.json`. List with `git tag -n`. Shared copies of this
repo start from a single clean commit, so older tags (like `v0.6.0`, the last one with the old
second-brain code) exist only in the owner's original repo.

## Architecture in one breath

```
Right ⌥ down → ffmpeg records 16 kHz mono WAV
Right ⌥ up   → whisper.cpp transcribes (-l pinned) → [optional] Claude tone pass
             → clipboard → osascript Cmd+V at the cursor → old clipboard restored
```

Full detail in `docs/ARCHITECTURE.md`.

## Hardware constraint

Built on a **MacBook M4 Pro, 24 GB unified memory** (other Apple Silicon Macs work; on 8 GB set
`whisper.server: false` in `config.local.json`). whisper `ggml-large-v3-turbo` (~1.6 GB)
is the only model loaded locally, and that's deliberate — a previous 17 GB local model OOM-killed
the machine. Tone work belongs in the cloud.

## How to run

```bash
npm install                                       # first time (full setup: docs/INSTALL.md)
cp config.local.example.json config.local.json    # personal settings (gitignored)
brain dictate --lang en                           # record, Enter to stop → prints the text
brain dictate --file memo.m4a --lang pt --enhance # transcribe a file + Claude refine pass
brain devices                                     # find your mic (set config.app.device)
brain cost --since week                           # refine usage + estimated $
brain learn                                       # suggest dictionary/prompt fixes from recent dictations
brain learn apply all                             # (or: list | apply <ids> | reject <ids>)
brain speak "texto"                               # read aloud with the local Kokoro voice (-f file, -o out.wav)
brain english review --since week --open          # English tutor over last week's meetings (D61)
brain english report --open                       # English overview: profile, trends, top 3
npm run build:systap                              # compile the system-audio helper (meetings)
npm run build:trayicons                           # compile the menu bar icon helper (D60)
npm run tray:preview                              # draw every menu bar state → data/tray-preview.png
brain meeting record                              # mic + Mac sound until Enter → transcript + summary
brain meeting process data/meetings/<id>          # redo a meeting's notes (whisper cached)
brain meeting export                              # copy all summaries to meeting.exportDir
npm run app                                       # menubar app (dev)
npm run build:app                                 # package Sidebrain.app
npm run keycodes                                  # print the keycode of any key you press
npm test                                          # hermetic test suite
```

**Tests run automatically before every push** (`.githooks/pre-push` → `npm test`; bypass with
`git push --no-verify`). On a fresh clone, enable hooks once: `git config core.hooksPath .githooks`.

Prereqs (see `docs/INSTALL.md`): `ffmpeg` + `whisper-cli` on PATH and the models in `models/`.
The refine pass needs `ANTHROPIC_API_KEY` in `.env`.

## Conventions

- Node 22, ESM (`"type": "module"`), no TypeScript.
- Tests use the built-in `node --test` runner + `node:assert` — **no test deps**. Keep them
  hermetic: isolated `BRAIN_HOME`, no API key, no network, no mic. Add/extend a test whenever you
  touch `config`, `dictate`, `dictation-history`, `paste-queue`, `mic-buffer`, `mic-devices`, `whisper`, `dictionary`, `hold-lock`, `corrections`, `preview`, `names`, `learn`, `tts`, `tray-icons`, `usage`, `meeting`, `meeting-recorder`, `subscription`, `meet-auto`, `english`, or `LiveMic`.
  Never call `child.kill()` directly — use `killProc` (src/proc.js, D38).
- Dependencies are deliberately few (`@anthropic-ai/sdk`, `commander`, `uiohook-napi`). Adding a
  native module means the packaged app needs electron-rebuild — think twice. OS-level work goes in
  a standalone helper binary instead (`native/systap`, spawned like ffmpeg).
- The refine prompt (`dictate.enhancePrompt`, the person's copy lives in `config.local.json`) is
  owner-authored and encodes their voice.
  Treat it as content, not code: don't "clean it up" without being asked.

## File map

```
bin/brain.js              CLI entry (commander) + .env auto-load — dictate | devices | cost | meeting
config.json               SHARED defaults: whisper, hotkeys/tray, dictation, models, pricing (no personal data)
config.local.json         PERSONAL overrides, deep-merged on top — gitignored (D41)
config.local.example.json template for config.local.json
src/config.js             loads config.json + config.local.json (mergeConfig), resolves paths (BRAIN_HOME aware)
src/capture.js            ffmpeg mic recording + whisper.cpp transcription (language pinned)
src/learn.js              brain learn: input, suggestion filters, data/learn.json, apply/reject (D51)
src/names.js              names-only refine: candidate gate, prompt, acceptNameFixes check (D50)
src/dictate.js            refine pass (transcript → Claude); buildEnhanceSystem is pure/tested
src/dictation-history.js  retain last N recordings + transcripts in data/dictation-raw/
src/whisper.js            pure whisper helpers: CLI/server args, VAD, language clamp, response parsing (D28–29)
src/whisper-server.js     warm whisper-server manager, 127.0.0.1 only, owned by the tray (D28)
src/dictionary.js         personal dictionary: load dictionary.json, applyDictionary, refine hint (D30), addToDictionary (D47)
src/corrections.js        Fix-window corrections: wordChanges (pure), data/corrections.jsonl (D47)
src/hold-lock.js          double-tap lock state machine (D31), pure/tested
dictionary.json           personal names/replacements (D30) — gitignored, seeded from dictionary.example.json
src/mic-devices.js        which mic to use: parse ffmpeg's device list, auto/pinned pick, data/mic.json (D27)
src/mic-buffer.js         pre-roll ring (PcmRing) + pcmToWav for the always-on mic (D26), pure/tested
src/paste-queue.js        paste gate: hold transcripts until the key is up, join split holds (D25)
src/tts.js                read aloud: clean/split/detect/voice (pure), synthesize, TtsServer (D57)
src/preview.js            live preview loop (PreviewLoop), tailPcm, previewText (D48), pcmLevel (D52)
src/tray-icons.js         menu bar title: SF Symbol items, compose masks → template bitmap, emoji fallback (D60)
src/usage.js              cost ledger (JSONL): recordUsage, costOf, costSummary
src/proc.js               killProc: safe child kill (a failed spawn's kill() hits our process group, D38)
src/llm/cloud.js          Claude client (lazy import) → { output, usage, model }
src/llm/subscription.js   `claude -p` headless on the Claude plan, stripped env/tools/settings (D35)
src/meeting-recorder.js   two-track meeting capture: systap + mic → me.wav / others.wav (D35)
src/meeting.js            meeting pipeline: merge tracks, transcript.md, summary prompt, summary.md
src/meet-auto.js          Meet call detection (mic users + Chrome tab URLs) + MeetAuto start/stop machine (D39)
src/english/               English tutor (D61): extract, verbatim, review, pronunciation, profile, report, tutor (pipeline)
native/english/phonemes.py wav2vec2 phoneme recognizer + espeak expected phones (uv script, local) (D61)
native/systap/main.swift  system-audio tap (Core Audio process tap) → f32 PCM on stdout
native/trayicons/main.swift  draws the menu bar SF Symbols as alpha masks (JSON in/out) (D60)
app/main.js               Electron menubar: Right ⌥ hold → dictate → paste; live language/refine toggles
app/fix-window.js         "Fix last dictation" window + IPC (fix.html, fix-preload.cjs) (D47)
app/overlay.js            recording overlay: live text, waveform or pulse (overlay.html, overlay-preload.cjs) (D48, D52, D53)
app/read-aloud.js         read-aloud text box + floating player + session (reader.html, player.html) (D57)
native/tts/server.py      TTS server: Kokoro + Qwen3-TTS voice clone (uv script, 127.0.0.1 only) (D57, D58)
app/learn-window.js       "Review suggestions" window (learn.html, learn-preload.cjs) (D51)
app/bootstrap.js          sets BRAIN_HOME before src/ loads (packaged app: brainHome stamped at build, D41)
scripts/keycodes.mjs      live keycode probe for config.app.*Keycode
scripts/app-id.mjs        prints config app.appId (the bundle id) for npm run build:app (D62)
scripts/tray-preview.mjs  every menu bar state on light + dark bars → PNG, no app needed (D60)
tests/                    node --test suite (hermetic; isolated BRAIN_HOME); helpers.mjs
.githooks/pre-push        runs `npm test` before push (core.hooksPath = .githooks)
docs/                     INSTALL.md (setup, for an agent), PERSONALIZE.md (settings), SETUP.md (everyday use), ARCHITECTURE.md, ROADMAP.md, DECISIONS.md
```

## Where to look next

- **Setting up for a new person/machine** → `docs/INSTALL.md`
- **Every personal setting** → `docs/PERSONALIZE.md`
- **Why** things are the way they are → `docs/DECISIONS.md` (start at D23–D42)
- **What could come next** → `docs/ROADMAP.md`
- **How the pieces fit** → `docs/ARCHITECTURE.md`
- **Everyday use, updating, logs** → `docs/SETUP.md`
