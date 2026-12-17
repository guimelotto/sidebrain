# Decisions (ADR-lite)

Why the project is the way it is. Newest at the bottom. When you make a meaningful architectural
choice, append an entry so future sessions inherit the reasoning instead of re-litigating it.

> **Note on gaps:** the numbering skips D1, D2, D4, D5, D8, D9, D11, D13, D14, D16, D20 and D21.
> Those covered the note-taking / labeling / summaries / reminders product that D24 removed. They
> were deleted rather than kept as dead weight; the numbers stay put so old commits and tags that
> reference them still line up.

---

## D3 — Transcription stays local
**Decision:** Use `whisper.cpp` locally for speech-to-text.
**Why:** Anthropic has no STT API; OpenAI's would mean paying to ship raw voice audio off-device.
whisper.cpp (`large-v3-turbo`, Metal) is fast and free on Apple Silicon. Audio never leaves the
machine — only the *text* does, and only when the refine pass is on.

## D6 — Model choices bounded by 24 GB unified memory
**Context:** MacBook M4 Pro, 24 GB.
**Decision:** whisper `ggml-large-v3-turbo` (~1.5 GB) locally for STT; `claude-sonnet-4-6` in the
cloud for the refine pass. No local LLM.
**Why:** Dictation must feel instant, and the only heavy thing worth running is whisper. Tone
rewriting is where a frontier model clearly wins, and it's a short call on a short transcript —
cheap enough that running an 8B model locally for it bought nothing but memory pressure.

## D7 — Node 22 + ESM, no TypeScript
**Decision:** Plain JS, ESM, Node 22.
**Why:** Owner's background is JS; keep the toolchain minimal for a personal project.

## D10 — Tag every large step for time-travel
**Decision:** Each completed milestone gets an annotated git tag (`v0.1.0`, `v0.2.0`, …, `v1.0.0`)
whose message names it. Commits land on `main`; tags are the revert points.
**Why:** Roll back to any prior working state easily, without branching overhead.

## D12 — Local cost ledger from response.usage
**Decision:** Capture `usage` (input/output + cache token counts) and `model` from every Claude
response, append a line to `data/usage.jsonl`, and price it from a `config.pricing` table
(USD/1M tokens). `brain cost` reports totals. Recording is best-effort (try/catch) so a ledger
error can never break a dictation.
**Why:** Ongoing visibility into spend. The API returns exact billed token counts — no estimation —
and keeping pricing in config makes a price change a one-line edit.
**Amended by D24:** the ledger used to be a SQLite table. With dictation as the only LLM caller, a
flat JSONL file does the same job and lets the project drop `better-sqlite3` entirely.

## D15 — Menubar app is a thin shell that drives the CLI
**Decision:** The Electron tray app (`app/main.js`) handles only the global hotkey (hold Right ⌥ via
`uiohook-napi`), the tray, mic recording (reusing `startRecording`), and the paste. For the actual
work it spawns the CLI (`node bin/brain.js dictate --file <wav> --json`) instead of importing the
core in-process.
**Why:** All tested logic stays in one place — a menubar dictation is literally a CLI dictation.
Hold-to-talk needs key *release*, which Electron's built-in `globalShortcut` can't detect, so a
low-level listener (uiohook-napi) + macOS Accessibility permission is required.
**Trade-off:** one Node spawn per dictation (negligible for personal use).

## D17 — Packaged menubar app: thin launcher, not self-contained
**Decision:** `npm run build:app` (electron-builder, `--mac dir`) produces `brain.app` (appId
from `app.appId`, default `app.sidebrain.local`, D62; `LSUIElement` tray-only, unsigned). At runtime it reads the project via
`BRAIN_HOME` (set in `app/bootstrap.js`) and does the transcription by spawning the project CLI with
a PATH fixed at startup (D19). It calls `setLoginItemSettings({openAtLogin:true})` when packaged.
**Why:** Keeps code + config + retained recordings in the project (rebuilds never touch them), and a
fixed appId means macOS permissions (Accessibility / Mic) persist across rebuilds.
**Trade-offs:** code changes need `npm run build:app` to reach the installed app; unsigned →
right-click-Open once, and re-grant Accessibility after each update or the paste silently fails.

## D18 — Tray-only feedback (no OS notifications)
**Decision:** No Electron `Notification`. Feedback is the tray: the icon flashes (⌨️ pasted, ✨
pasted-refined, ∅ no speech, ⚠️ error), and a status line in the menu shows the last result.
Details/errors also go to `data/app.log`.
**Why:** Unsigned apps can't reliably register for macOS notifications. The tray needs no
permission/signing and conveys the same info.

## D19 — Packaged app fixes its PATH at startup
**Decision:** `app/main.js` runs a login shell once (`zsh -ilc 'printf %s "$PATH"'`) and applies the
result to `process.env.PATH` (plus brew/usr fallbacks) before spawning anything. The CLI is then
spawned with plain `node` (or `config.app.nodePath`), inheriting that PATH.
**Why:** GUI-launched apps inherit a stripped PATH, so ffmpeg / whisper-cli / node (brew + nvm) were
not found and dictation silently produced nothing.

## D22 — Tests: built-in runner, hermetic, with a pre-push gate
**Decision:** Test with Node's built-in `node --test` + `node:assert` — **no test dependencies**.
Each test file runs in its own process (runner isolation) and builds a throwaway `BRAIN_HOME` with a
test `config.json`; the cloud boundary is isolated by deleting `ANTHROPIC_API_KEY`, so the suite
never hits the network. A committed `.githooks/pre-push` (wired via `core.hooksPath`) runs
`npm test` before every push.
**Why:** Catch regressions before they reach a remote. Zero deps keeps the toolchain minimal and the
suite fast (~0.06 s) so the gate isn't annoying. Bypass intentionally with `git push --no-verify`.
**Coverage focus:** pure logic (prompt building, language names, cost math) and the fs-integration
path most prone to silent breakage (dictation history retention + rotation). The Electron tray and
the ffmpeg/whisper capture paths stay manual.
**Fresh-clone note:** `git config core.hooksPath .githooks` once to enable the hook (not automatic).

## D23 — Inline dictation: hold a key, get text at the cursor
**Context:** The owner liked Hex (kitlangton/Hex) for system-wide dictation but wanted their own —
best model, their language, and a refine pass in their voice.
**Decision:** A hold-to-talk hotkey — **Right ⌥** — transcribes and **pastes at the cursor in any
app**. It runs `brain dictate --file <wav> --lang <code> [--enhance] --json` (transcribe → optional
refine → print text), keeping the logic in the tested CLI. The app writes the result to the
clipboard and synthesizes **Cmd+V** (`osascript` System Events), then restores the previous
clipboard ~600 ms later. Two **toggles** (held modifier + key, so they don't hijack the bare keys —
uiohook is a passive listener and can't swallow events): **Left ⌥ + Page Up** cycles the language
(`dictate.languages`), **Left ⌥ + Page Down** toggles the refine pass. Tray title shows live state:
`🧠 <flag> <refine>`.
**Why these choices:**
- **Language is pinned per dictation, toggled live** — `transcribe()` passes `-l <code>` instead of
  `auto`. Auto-detect flips mid-clip on pt↔en code-switching (the owner's exact pain); pinning the
  dominant language and toggling it on demand beats per-clip guessing.
- **Refine = Claude** — tone rewriting is where cloud clearly beats local. `enhancePrompt` is
  owner-authored (blank → a built-in polish prompt; `{language}` is substituted). With no API key
  the raw whisper text is pasted instead, so dictation still works offline.
- **Model unchanged** — `ggml-large-v3-turbo`, the best whisper.cpp model that fits 24 GB. Parakeet
  v3 is faster but needs a Swift/Python sidecar — wrong dependency for a Node/Electron app.
**v1 limits:** the clipboard is briefly used as the paste channel (restored after); the refine pass
adds ~0.5–1 s of latency when on. Toggle keys can still fire their normal OS action.

## D24 — Scope cut to dictation only (removes the second-brain product)
**Context:** The project started as a "second brain": capture notes by voice/text → local LLM labels
them → markdown + SQLite → summaries, Q&A, retrieval, reminders. The owner used exactly one part of
it: hold a key, talk, get polished text at the cursor. Everything else sat unused but still had to
be maintained, packaged, and reasoned about in every session.
**Decision:** Cut the project down to voice→text with an optional tone pass. Deleted: note capture
and storage (`store.js`, `label.js`, `notes.js`), retrieval (`retrieve.js`, `embed.js`), summaries
(`summarize.js`), reminders (`reminders.js`), the SQLite index (`db.js`), the provider router
(`llm/router.js`, `llm/local.js`, `llm/schema.js`), 13 CLI commands, the note hotkey and every
Obsidian/summary/reminder tray item, the `notes/` diary and `data/brain.db`, and the matching docs.
**Models:** Ollama is gone entirely — `qwen3:8b` (labeling + local synthesis), `nomic-embed-text`
(embeddings) and any `gemma3:27b` mention. Two models remain: whisper locally, Claude for tone.
**Deps:** dropped `ollama`, `better-sqlite3`, `sqlite-vec`, `gray-matter`. Left with
`@anthropic-ai/sdk`, `commander`, `uiohook-napi` — and with no native module in the bundle, the
packaged app builds without an electron-rebuild step.
**Why:** A tool you actually use, small enough to hold in your head, beats an ambitious one you
don't. Every deleted file was a file that could break the one path that matters.
**Recovery:** the removed code is in the original repo's history at tag `v0.6.0` (not in shared
copies, which start from one clean commit).

## D25 — Paste gate: hold the transcript until the key is up
**Context:** Two dictations in a row pasted only the *end* of the spoken sentence. The recordings in
`data/dictation-raw/` told the story. Measured constants: ffmpeg needs ~0.29 s to open the mic,
`stop()` ~0.28 s to flush the WAV, the CLI ~1.1 s to transcribe. Working backwards from the log
timestamps:

```
21:53:44.60 ⌥ down → 2.71 s audio          21:53:31.70 ⌥ down → 4.50 s audio
21:53:47.60 ⌥ up   (cut mid-word)          21:53:36.50 ⌥ up
21:53:48.00 ⌥ down  ← 0.40 s later         21:53:36.72 ⌥ down  ← 0.22 s later
21:53:48.98 chunk 1 pastes — key IS DOWN   21:53:37.88 chunk 1 pastes — key IS DOWN
21:53:55.57 ⌥ up                           21:53:40.17 ⌥ up
21:53:56.96 chunk 2 pastes — lands         21:53:41.55 chunk 2 pastes — lands
```

Two defects stacked. **One:** the dictate key (Right ⌥) dropped and re-fired mid-sentence, 0.22 s
and 0.40 s apart — `silencedetect` shows the first WAV cut mid-word ("…que já") and the next one
resuming at "entendeu". One sentence, two recordings. **Two — the visible symptom:** transcription
takes ~1.1 s, so chunk 1's paste fired ~1 s *after* the key was already held again. `osascript ...
keystroke "v" using command down` with Right ⌥ physically down reaches the app as **⌥⌘V**, which
pastes nothing, and 600 ms later the old clipboard is restored — chunk 1's text was gone for good.
Only the tail ever landed.

**Decision:** `src/paste-queue.js` (`PasteQueue`) gates every paste on one rule: **the dictate key
must be up and no transcription still running.** Transcripts queue until then and go out as a single
block, in order.

**Why one rule and not two fixes:** it repairs both defects. The swallowed ⌥⌘V can't happen because
the key is always up when ⌘V is sent. A split hold repairs itself because both chunks overlapped the
same hold, so they're joined — no timing heuristic deciding which chunks "belong together", no new
config knob. Two deliberate dictations seconds apart are unaffected: the first has already pasted by
the time the second starts.

**Also:** both key edges are now logged unconditionally (not behind `BRAIN_KEYLOG`), with the gap
since the last release — under `app.droppedKeyMs` (700 ms) the log says the key likely dropped
mid-sentence. The root cause of defect one is still open (`uiohook-napi` modifier handling is the
suspect); this is the evidence needed to close it, in a log the owner already has.

**Failsafe:** if a keyup is ever missed entirely, queued text would wait forever, so a watchdog
(`app.pendingMaxMs`, 20 s) drains it anyway. Losing paste *position* beats losing the words.

**Tested:** `tests/paste-queue.test.mjs` replays this exact split-hold timeline. Pure state machine,
no Electron, no timers — `app/main.js` keeps the side effects.

## D26 — Always-open mic with a 1 s pre-roll
**Context:** The start of a dictation kept going missing, even with the right key held. Comparing
hold time in `data/app.log` with the WAV lengths in `data/dictation-raw/` (2026-09-28):

```
idle before   held     WAV      lost    transcript starts
26 min        11.06 s  8.15 s   2.9 s   "conexão com o servidor…" (mid-sentence)
28 min         4.52 s  2.76 s   1.8 s   "Agora..."
30 min         8.06 s  7.34 s   0.7 s
25 s          17.41 s 16.06 s   1.3 s
normal         —        —       0.3–0.5 s
```

`silencedetect` found no leading silence: every WAV starts right on speech, so the missing audio
was never recorded. Each press spawned a fresh ffmpeg, and opening avfoundation + the USB mic
costs ~0.3 s normally and up to ~3 s once the mic has been idle for a while.

**Decision:** the tray keeps **one ffmpeg open** (`LiveMic`, `src/capture.js`) streaming raw PCM
into a **ring buffer that holds the last second** (`PcmRing`, `src/mic-buffer.js`). A press starts
a capture seeded with that second; release keeps recording 300 ms (`app.tailMs`) for audio still in
the pipe. The recording now starts *before* the key went down, so both the cold-start loss and the
normal ~0.4 s are gone.

**Details:** the pre-roll never reaches back past where the last capture ended, so a split hold
(D25) joins without repeated words. ffmpeg is restarted if it exits or sends no bytes for 3 s
(backoff 1 s → 30 s) and on wake from sleep; while it's down, a press falls back to the old
spawn-per-press recorder so it still records something.

**Cost / privacy:** macOS shows the orange mic dot the whole time brain runs. The ring is memory
only and ages out every second; nothing is written or sent unless the key is held, so rules 1–2
hold. `app.liveMic=false` restores the old behavior. `app.preRollMs` (1000) is kept short so a press
doesn't pick up much of what was said before it.

**Tested:** `tests/mic-buffer.test.mjs` — pre-roll content, ring cap, split samples, split-hold
join, cancel, restart mid-capture, WAV header.

## D27 — Microphone picker with automatic fallback
**Context:** Away from the desk, with only the MacBook, brain couldn't dictate at all:
`config.app.device` pinned the owner's USB desk mic by name (D-era fix for shifting indexes), and when it
isn't plugged in ffmpeg just fails. Changing mics meant editing `config.json` and restarting.

**Decision:** a tray **🎙 Microphone** submenu. **Automatic** (default) uses `config.app.device`
when it's connected, else the built-in mic, else the first non-virtual input. Or pin one mic by
name. `src/mic-devices.js` holds the pure pick (`pickDevice`) and the listing parser, both tested.
The tray re-lists devices every 10 s, on wake, and the moment the live stream dies (unplug), and
calls `LiveMic.setDevice()` when the pick changes — so leaving and coming back to the desk needs no
clicks.

**Details:** virtual inputs (BlackHole, Loopback, …) are never picked automatically — they carry
no mic signal, which would look like "no speech". They can still be pinned by hand. A pinned mic
that's unplugged falls back like Automatic and shows as "(not connected)" in the menu. The choice
is saved in `data/mic.json`, not `config.json`, because config is committed and hand-edited. No
mic at all → the stream stays closed and a press says "no microphone connected".

## D28 — Warm whisper server + VAD
**Context:** every dictation spawned `whisper-cli`, which loaded the 1.5 GB model each time (~0.5 s
of ~1.26 s). Silence and room noise came back as hallucinated text ("Obrigado.").
**Decision:** the tray owns one `whisper-server` (`WhisperServer`, `src/whisper-server.js`) bound
to **127.0.0.1**:8178 (not configurable) with the model kept loaded; it restarts with 1–30 s backoff
and reclaims a leftover server's port. `transcribe()` POSTs the WAV to `/inference` and falls back
to `whisper-cli` on refusal, a 300 ms connect timeout, or any error — so the CLI still works
standalone and the tray still goes through the CLI (D15). Beam 5 / best-of 5 on the server to match
`whisper-cli`: greedy decoding dropped words (4/242 wrong vs 0/242). Silero VAD v6.2.0 runs in both
paths and is skipped quietly if `models/ggml-silero-v6.2.0.bin` is missing.
**Results:** median end-to-end 1.26 s → 0.77 s, same text as the CLI. VAD lost no words on the 10
retained clips and turns 3 s of room noise into "" (no speech) instead of "Obrigado.".
**Cost / privacy:** ~1.9 GB resident while the tray runs (fine on 24 GB). Audio only goes to
localhost, so rules 1–2 hold. `whisper.server=false` turns it off.

## D29 — Auto language = detect, clamp, pin
**Context:** pinning (D23) meant toggling by hand, and a forgotten flag meant a wrong-language
paste. A free `-l auto` run flips mid-clip on pt↔en code-switching and can't be limited to the
owner's languages.
**Decision:** `--lang auto` (now the default) first **detects only**, clamps the answer to
`dictate.languages` (off-list → most probable allowed, else the first = `pt`), then transcribes
**pinned** to it, so D23 still holds. The CLI's JSON carries `lang` (the language actually used);
the tray uses it for history, the log, and the "↻ Paste last dictation in …" menu (which offers
the other language, and stays in auto). The toggle cycles auto → pt → en.
**Cost:** one extra encoder pass, ~+0.5 s. With the warm server, auto (~1.2 s) is about as fast
as the old pinned path. **Accuracy:** 10/10 real pt clips, synthetic pt/en and pt-with-English-
jargon clips all correct; Spanish clamps to the fallback.

## D30 — Personal dictionary, applied after transcription
**Context:** whisper keeps misspelling names and work terms (DigitalOcean → "digital ocean",
a teammate's name spelled two ways), and the refine pass can't fix a name it has never seen.
**Decision:** a hand-edited `dictionary.json` at the project root (tray "Edit dictionary…").
`words` = exact spellings (case-only mismatches fixed); `replace` = "what whisper writes" → "what
it should be". `applyDictionary` (`src/dictionary.js`) runs in the CLI on the raw text before
refine and again on the final text; the same terms go to the refine prompt as a separate
paragraph — the owner-authored prompt is never edited.
**Why not whisper --prompt:** an initial prompt caused hallucination loops (72c9180). A fix after
transcription is predictable and works with refine off or no API key.
**Details:** whole-word, Unicode-aware (`\p{L}`) matching, longest phrase first, case-insensitive.
All-lowercase words are hint-only, so a sentence-initial capital is never lowercased. A missing or
broken file = empty dictionary; dictation never fails over it. Read on every dictation, no restart.

## D31 — Lock recording (double-tap for hands-free)
**Context:** long dictations mean holding Right ⌥ the whole time — and long holds are when the key
drops (D25).
**Decision:** double-tap Right ⌥ to lock (🔴 in the brain slot); a tap stops it (transcribe →
paste), Esc cancels without pasting, and a forgotten lock stops itself after `app.lockMaxMs`
(5 min). Toggle combos work while locked without stopping it.
**Telling it from D25:** the gap alone can't — a dropped key re-fires 0.22–0.40 s later, just like
a second tap. The first press can: a tap is ≤ `doubleTapMaxPressMs` (250 ms), a dropped key ends a
hold of seconds. So a lock needs a short first press **and** a gap ≤ `doubleTapGapMs` (350 ms). A
combo press never counts as a tap; the tap that stops a lock can't start a new double-tap.
**Paste gate:** the lock stops on the stop tap's *release*, so the transcript is queued with the key
already up — D25's rule is unchanged.
**Tested:** `src/hold-lock.js`, pure state machine; `tests/hold-lock.test.mjs` replays the D25
timeline (3 s hold, up, down 0.22 s later → not a lock) plus combo, reset, and repeat cases.

## D32 — Sound cues
**Context:** a locked recording has no physical feedback, and the menubar is easy to miss.
**Decision:** quiet system sounds via `afplay`, async and never awaited: Tink on start, Morse on
lock, Pop on stop, Basso on Esc cancel, volume 0.25. Tray toggle "Sounds", saved in
`data/sounds.json` (same reason as `data/mic.json`).
**Recorded cues:** the stop cue waits `tailMs` + 50 ms so it lands after the capture closes. Start
and lock cues play at once and do get recorded — accepted: a delayed cue feels like the key didn't
take, the click comes before speech, and whisper/VAD give no text for it. The stop cue only plays
for holds ≥ `minHoldMs`, so accidental taps stay silent.

## D33 — Refine on Claude Haiku 4.5
**Context:** the refine pass ran on `claude-sonnet-4-6` (two generations old). Measured on a short
pt clip: Sonnet 5.5 at low effort 1.3–2.2 s, Haiku 4.5 ~0.9–1.0 s, similar rewrites.
**Decision:** Haiku 4.5 — the pass is latency-bound (it blocks the paste) and the task is a short
rewrite. `models.cloud.effort` (Sonnet/Opus only) and `models.cloud.fallback` (server-side refusal
fallback) are there for switching back. A refine failure (bad key, network) now pastes the raw
transcript instead of losing the dictation. `costOf` also prices dated model ids
(`claude-haiku-4-5-20251001`) by their alias row — the ledger was recording $0.

## D34 — A hung device list means "unknown", not "no mics"
**Context:** 2026-09-30, overnight, macOS Core Audio wedged: `ffmpeg -list_devices` (and even
`system_profiler SPAudioDataType`) never returned. The 10 s mic poll (D27) read the timed-out
listing as an empty list → "mic → none" → it closed the live stream that was still working, and
every press said "no microphone connected". Each poll also left another hung ffmpeg behind (64 by
morning): the 5 s timeout sent SIGTERM, which a process stuck in Core Audio ignores.
**Decision:** `listAudioDevices()` resolves `null` on timeout/spawn failure; the tray keeps the
current mic and stream and shows "macOS audio not responding — run: sudo killall coreaudiod".
Timeouts use SIGKILL, and only one listing runs at a time (concurrent calls share it), so hung
listers can't pile up. **Fix for the owner when it happens:** `sudo killall coreaudiod` (macOS
restarts it in ~2 s). **Tested:** `tests/mic-list.test.mjs` with fake ffmpeg scripts (normal, hang
that ignores SIGTERM, missing binary, concurrent calls).


## D35 — Meeting notes: two local tracks, summary via the Claude subscription
**Context:** 2026-10-06. Most of the owner's meetings are video calls. They want local,
practical notes they can review later (summary, decisions, their action items) without a cloud
recorder. This reopens one thing D24 cut (summaries) — on purpose, for meetings only.
**Capture:** two tracks, not one mix. `me.wav` = the mic (a separate avfoundation ffmpeg, so the
dictation live mic is untouched); `others.wav` = the Mac's system audio via `native/systap`, a
~150-line Swift CLI on a Core Audio **process tap** (macOS 14.2+, `CATapDescription` global
stereo tap, unmuted, private aggregate device). It writes raw f32 PCM to stdout and its format as
one JSON line on stderr; Node pipes it through ffmpeg to 16 kHz mono. Chosen over BlackHole (a
Multi-Output device kills the volume keys and is easy to leave on) and ScreenCaptureKit (asks for
screen recording). It's a standalone binary, not a native Node module, so no electron-rebuild.
Two tracks give "who spoke" for free — **Eu** vs **Outros** — with no diarization model; Claude
infers the others' names from context. The owner uses headphones, so no echo handling.
**Timeline:** each track starts with silence equal to how late its first audio arrived after t0
(fresh avfoundation opens take 0.3–3 s, D26), so both WAVs share one clock and segment times
interleave. WAVs are written as they stream (header patched on stop) — no hour of audio in memory.
**Permission:** Core Audio waits *forever* in `AudioDeviceStart` when "System Audio Recording" isn't
granted. So the recorder needs the format line within `headerTimeoutMs` (20 s in the tray, time to
click Allow) or it kills the tap and says which setting to flip. `NSAudioCaptureUsageDescription` is
in the app's Info.plist.
**Processing (CLI, rule 4):** `brain meeting process <dir>` → whisper-cli per track with `-oj` for
segment timestamps (VAD keeps the original timeline). whisper-cli, not the warm server, so a long
transcription never blocks dictation. Language per track: detect → clamp → pin (D29). Segments are
cached in `segments.json`; a retried summary never re-runs whisper. Dictionary (D30) applied.
**Summary via subscription:** `claude -p` (Claude Code headless) bills the owner's Claude plan
instead of the API key. The child gets `--tools "" --setting-sources "" --strict-mcp-config
--no-session-persistence --system-prompt …`, an empty temp cwd (no project CLAUDE.md), the prompt
on stdin, and an env with `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` removed
— `.env` loads the key, and with it present `claude` would bill the key. Measured: ~560 input
tokens of overhead, no hooks or memory leaking in. `--bare` can't be used: it only accepts an API
key. ~4–5 s of startup, so the live refine pass stays on the SDK (D33).
`meeting.summaryBackend: "api"` switches the summary to the SDK. Ledger rows are `meeting /
subscription` at $0 (tokens still counted).
**Rule 2 changes:** transcript text may leave for the refine pass *and* the meeting summary,
through either the API or the local Claude Code CLI. Audio still never leaves.
**Tray:** "📞 Start meeting recording" / "■ Stop meeting"; 📞 in front of the title while
recording; "📝 Meetings" opens past notes (summary, else transcript) and offers "↻ Make notes" when
the latest has none. `meeting.maxMinutes` (180) stops a forgotten recording. Quitting mid-meeting
finalizes the WAVs first and skips the notes.
**Tested:** `tests/meeting.test.mjs` (merge, transcript format, prompt, pipeline end to end with a
fake `claude`), `tests/meeting-recorder.test.mjs` (fake systap/ffmpeg: both tracks, padding, header
sizes, permission hang, missing binary), `tests/subscription.test.mjs` (args, env stripping,
stdin, empty cwd, errors, timeout). Verified for real: `say` voices through the speakers → both
tracks → whisper → a correct summary from the subscription.

## D36 — First real meeting: mic holes, a 15-minute whisper loop, mixed pt/en
**Context:** 2026-10-06, a 34-minute team call (Meet), half English, half Portuguese. Three
problems, all invisible in the 15-second test:
1. **The mic track lost 10% of its audio.** 1850 s of audio for a 2050 s call, so the owner's lines
   drifted up to ~3 minutes ahead of the replies they answered. Cause: ffmpeg's avfoundation input
   keeps only the *latest* audio buffer, and a read that comes late overwrites it. Measured on
   both mics: 56 holes of 10.7 ms (one 512-frame buffer) in 6 s, ~90.5% delivered. The 15 s test
   already showed it (11.6 s vs 13.2 s) — missed.
2. **The system track looped:** one hallucinated sentence × 576, from 18:31 to the
   end, so 15 minutes were gone.
3. **Mixed language:** each track was pinned to the one language detected at its start (en), so
   the Portuguese half came out as invented English. That's also what started the loop.
**Decision:**
- The mic is captured by `systap --mic "<name>"` (Core Audio IOProc on the input device, every
  buffer queued). Measured 100.0% on both mics. Both tracks now come from the same helper.
- Tracks are transcribed in ≤ 30 s chunks cut at the quietest 50 ms frame (`planChunks`). Each chunk
  is detected → clamped → transcribed pinned (D29), with a fresh context. It goes through the
  warm server: the server runs with `-nt`, but `no_timestamps=false` per request brings back
  segment times in `verbose_json`. A dictation waits one chunk at most. Falls back to whisper-cli
  per chunk. `dropRepeats` keeps at most 2 identical segments in a row.
- `driftScale`: a track shorter than the wall-clock meeting by > 1% gets its times stretched to
  match, unless the recorder logged it dying early (`meta.tracks.<t>.endedEarly`). This rescued the
  2026-10-06 meeting's mic track (×1.108) without re-recording.
- Speaker blocks split every ~60 s, so long turns keep timestamps.
- Summary model: `claude-opus-5-5` (owner's call), still through the subscription.
**Result on that meeting:** the system track went from ~2,300 real words + 576 loop lines to
4,376 words (334 pt / 209 en segments). The owner's lines line up with the replies. The Opus
summary covers the whole call, in Portuguese. Processing went from 2:14 to 5:46 (~140 chunks × 2
requests); accepted, since it runs in the background after the call.
**Still open:** dictation's LiveMic (D26) uses the same avfoundation input, so it loses ~10% too.
Moving it to `systap --mic` is the obvious next step.

## D37 — Meeting summaries are copied out for other tools
**Context:** 2026-10-06. The owner has processes in another repo (a notes repo) that can
use meeting summaries: tasks in flight, next steps. They read from a git-ignored folder there,
so notes never get committed. The path is personal, so it lives in `config.local.json` (D41).
**Decision:** after every summary, `processMeeting` writes a **copy** to `meeting.exportDir` as
`<id>.md`: YAML frontmatter (`type: meeting-notes`, `id`, `date`, `title`, `duration`,
absolute `transcript` path, `source: brain`), then the summary, with its relative transcript link
made absolute. A copy, not a symlink, so it survives meeting cleanup and readers in other
worktrees or sandboxes. Same name every time, so re-summarizing overwrites it instead of adding
a duplicate. An export failure is logged and never fails the notes. `brain meeting export`
backfills every meeting that has a summary. `exportDir: null` turns it off.

## D38 — Dictation's live mic moves to systap; safe child kills
**Context:** D36 found ffmpeg's avfoundation input drops ~10% of a mic's audio in 10.7 ms holes
(it keeps only the latest buffer). Dictation's LiveMic (D26) used that same input, so every
dictation lost ~1 s in 10, as tiny holes: usually guessed right by whisper, sometimes a
swallowed syllable or a missing short word ("não", "o").
**Decision:** LiveMic streams `systap --mic <name>` → ffmpeg (f32 → 16 kHz mono s16) → the same
pre-roll ring. Measured 10 s on both mics: 99.8% (the rest is audio still in the pipe at
stop), up from 90.5%. If systap can't deliver (not built, the device name is unknown to Core
Audio, or no audio within 5 s), LiveMic logs it and falls back to avfoundation for that device. A
device change tries systap again. The per-press fallback recorder (`startRecording`) stays on
avfoundation — it only runs when the live stream is down.
**Found on the way:** `kill()` on a ChildProcess whose spawn failed, before its "error" event,
signals **pid 0 — the caller's whole process group**. A LiveMic test SIGKILLed its own test runner
and the shell around it. In the tray, a missing systap plus a quick restart could have killed
brain itself. All kills now go through `killProc` (src/proc.js), which skips children with no pid
or that already exited. `tests/proc.test.mjs` reproduces the scenario in an isolated process group.
**Tested:** `tests/live-mic.test.mjs` (systap path, three fallback cases, device reset, close).

## D39 — Auto-record Google Meet calls
**Context:** the owner wants meeting recording to start and stop by itself, Meet in Chrome only.
**Signal:** "in a call" = Chrome is capturing the mic **and** a Chrome tab is on a Meet call URL
(`meet.google.com/abc-defg-hij`). Either alone is wrong: Chrome uses the mic for other things,
and a Meet tab keeps its URL after you leave the call. Mic users come from `systap --mic-users`
(Core Audio's per-process `IsRunningInput`, macOS 14+, with bundle ID and executable path, so a
Chrome helper with no bundle ID still matches). Tab URLs come from AppleScript, which is asked
only while Chrome holds the mic, so brain never launches Chrome. The first query asks for
Automation permission (brain → Chrome).
**Decision:** the tray polls every 3 s. `MeetAuto` (pure state machine) starts after the call
holds 6 s, so a blip never records. It stops after the call has been gone for 30 s, so a network
or device drop doesn't split a meeting. It never takes over or stops a manual recording. A manual
■ Stop, the `maxMinutes` failsafe, or a failed start (permission) keeps it off until that call
ends. Tray toggle "Auto-record Google Meet", saved in `data/meeting-auto.json`. Auto-stop runs
the normal notes pipeline, so the summary and its D37 copy follow on their own.
**Known edges:** Meet's pre-join screen ("Ready to join?") already opens the mic, so recording
can start a few seconds before you join (accepted). If Chrome ever released the mic while you
sit muted for 30 s+, the meeting would split in two recordings. Not seen yet; `data/app.log` logs
every detection change with the mic users, to check on the first real calls.
**Tested:** `tests/meet-auto.test.mjs` (URL rule, Chrome match by bundle and by path, helper
failure and hang, AppleScript denied, debounce, short drop, manual recording untouched, manual
stop held until the call ends, failed start not retried).

## D40 — The key hook no longer freezes the app without Accessibility
**Context:** after each reinstall the app stopped right after "brain ready": no live mic, no
whisper server, nothing in the log. A stack sample showed the main thread blocked inside
`uIOhook.start()` (`hook_enable` waiting on its hook thread), which waits as long as
Accessibility isn't granted. Every unsigned rebuild loses that grant. A frozen main thread also
ignores SIGTERM, so `pkill` + `open` only re-activated the frozen instance. This was there
before the meeting work, but with Meet auto-record (D39) a frozen app means calls aren't recorded.
**Decision:** `startKeyHook()` only calls `uIOhook.start()` once
`isTrustedAccessibilityClient(false)` is true. Until then it checks every 5 s; mic, whisper,
meetings and auto-record run meanwhile, and the hotkeys turn on without a restart. The status
line says to grant Accessibility.

## D41 — Personal settings live outside the shared config
**Context:** 2026-10-07. The owner wants to share the repo with other people, who will set it up on
their own Macs (often with a coding agent). `config.json` held personal data: an absolute export
path into another repo, a second Claude Code login dir, the owner's mic, name, and a
refine prompt naming teammates. `app/bootstrap.js` hard-coded the project path for the packaged
app, and `dictionary.json` listed people and companies. Meet auto-record was on by default.
**Decision:**
- `config.json` stays shared and generic (`null` for owner, device, exportDir, configDir;
  `"claude"` for the binary; a neutral refine prompt). **`config.local.json`** (gitignored) is
  deep-merged on top by `src/config.js` (`mergeConfig`: objects merge, arrays and scalars replace,
  `null` wins). A broken local file throws instead of quietly running on someone else's defaults.
  `config.local.example.json` is the template.
- `dictionary.json` is gitignored; `dictionary.example.json` is committed. Tray "Edit
  dictionary…" copies the example on first use (`ensureDictionary`, never overwrites).
- `npm run build:app` stamps the project folder into the bundled `package.json`
  (`-c.extraMetadata.brainHome`). `bootstrap.js` reads it; `BRAIN_HOME` still wins. Moving the
  project = rebuild. The shared `config.json` is no longer copied into the bundle (it was never
  read from there).
- `meeting.auto.enabled` defaults to `false`: it records other people, so each person turns it on
  deliberately. The owner's `config.local.json` keeps it on.
- `docs/PERSONALIZE.md` is the setup guide for a new person, written for an agent to follow.
**Tested:** `tests/config.test.mjs` (merge rules, local over shared, the committed `config.json`
has no personal paths), `tests/dictionary.test.mjs` (`ensureDictionary`, the example parses).

## D42 — Auto-record adopts manual recordings; double-click guard; idle warning
**Context:** 2026-10-14. A Meet call was auto-recorded (D39). At the end the owner clicked
■ Stop, and 3.6 s later a second click on the same menu spot (now "📞 Start") began a new,
*manual* recording. Auto-record never stops a manual recording, so it ran 3 h until
`maxMinutes`, though the log saw the call end 2 h earlier. The log also showed Chrome tab reads
failing now and then (`-1719 Invalid index`, the tab list changing mid-AppleScript), each read as
"call over" for one poll.
**Decision:**
- A recording started by hand while a Meet call is on is **adopted**: it stops with the call,
  like an auto one. `manualStart()` also clears the manual-stop hold-off, so Stop → Start by hand
  in the same call is adopted too. A manual recording with no call is still never stopped.
- A Start click within `meeting.restartGuardMs` (5 s) of a Stop is ignored and logged.
- `meeting.idleWarnMinutes` (90): a recording with no Meet call seen for that long gets a
  notification, tray ⚠️, a sound and a status line, then again every 90 min. `maxMinutes` still
  ends it.
- A failed tab read keeps the previous in-call answer (`inCallFrom`); only a missing Automation
  permission (-1743) means "no call".
**Tested:** `tests/meet-auto.test.mjs` (adoption, the 2026-10-14 replay, no-call manual untouched,
`inCallFrom`, `tooSoonAfterStop`, `idleRecordingWarning`).

## D43 — Chrome tab read: one Apple Event, not one per tab
**Context:** 2026-10-22. Meet calls on 10-21 and 10-22 were never auto-recorded (the owner
started both by hand). The log showed the tab read failing during calls: osascript killed at the
3 s timeout, or `-1719 Invalid index`. The script looped `repeat with t in tabs of w`, one Apple
Event per tab; with a busy Chrome in a call that took > 3 s (4.6 s measured once) and raced tab
changes. A failed read keeps the previous answer (D42), and before the call that answer is "no
call", so the call was never seen. The log only says it once per error kind, so it looked quiet.
**Decision:** read every URL with one event — `URL of every tab of every window`, joined by
linefeed (~0.1 s). Timeout 3 → 5 s; a timeout now says "timed out after N ms" instead of
echoing the script.
**Tested:** `tests/meet-auto.test.mjs` (a hung osascript → `timed out` error).

## D44 — Unreadable Chrome tabs fall back to the mic alone
**Context:** 2026-10-28. No Meet call auto-recorded since 10-21 (calls on 10-26 and 10-28
started by hand). Chrome had run since 10-21 and updated on disk underneath (155 → 156); its
AppleScript then answered "0 windows" while windows were open. An empty tab list read as "no
Meet tab", so every call was vetoed, silently. D43's one-event read was fine; the source was blind.
**Decision:** the tab URLs only veto when they are readable and non-empty. An empty list, a failed
read (-1719, timeout) or a missing Automation permission (-1743) → Chrome on the mic alone means a
call. Trade: a non-Meet mic use in Chrome (another call site, a voice note) may record; it stops
30 s after Chrome lets go of the mic. A missed meeting can't be recovered, an extra recording can
be deleted. The blind case logs once: "Chrome AppleScript sees no tabs (restart Chrome)".
**Tested:** `tests/meet-auto.test.mjs` (`inCallFrom`: empty list, glitch, denied).

## D45 — Live mic: one stream at a time; a systap fallback is per attempt
**Context:** 2026-10-28. Dictation on the MacBook mic came out garbled. Two bugs in `LiveMic`:
1. `start()` only guarded on `this.ff`, which on the systap path exists only after systap's
   header line. Startup calls `setDevice` (→ restart → start) and then `start()` inside that
   gap, so two systap+ffmpeg pairs fed one ring: every recording was ~2× the key hold, two
   copies of the voice interleaved ("ENT2 ENT2 ENT2").
2. 10-27 00:16, near sleep, systap took > 5 s to open once → avfoundation fallback (~10% lost,
   D36) that stuck through every later wake and restart until the app was relaunched, 44 h.
**Decision:** `start()` also returns while `this.src` (systap still opening) exists. `restart()`
(wake, stall) resets `useSystap`, so a fallback lasts one attempt; only systap's own give-up
restarts with `retrySystap: false`.
**Tested:** `tests/live-mic.test.mjs` (double start → one stream; restart after fallback → systap).

## D46 — Meet call URL: the code may sit under a path prefix
**Context:** 2026-10-28. Auto-record still never fired. Chrome was on the mic and its tabs were
readable, but the call tab was `meet.google.com/meet/abc-defg-hij?authuser=…` — Meet now puts
`/meet/` before the code. `isMeetCallUrl` wanted the code right after the host, so the tab list
vetoed every call (D44's fallback only covers unreadable tabs).
**Decision:** accept any path segments before the `xxx-xxxx-xxx` code on `meet.google.com`.
Home, landing and other hosts still don't match.
**Tested:** `tests/meet-auto.test.mjs` (`isMeetCallUrl`: `/meet/<code>`, bare `/meet/`).

## D47 — Learning from mistakes: corrections, a long text log, and a third text-only call
**Context:** 2026-11-25. whisper keeps hearing the same words wrong ("Jira" → "gira", a
name like Karyson → "Harrison"). The dictionary (D30) fixes them, but only once the owner notices
and edits the JSON by hand. brain never sees the text the owner fixes in the target app, and it
keeps only the last 10 dictations, so there was nothing to learn from.
**Decision:**
- **Fix window** — tray "✏️ Fix last dictation…" or toggle modifier + Home (`app.fixKeycode`). Pick
  one of the last 10, type what it should have said, ⌘↩. The fixed text goes to the clipboard;
  the pair goes to `data/corrections.jsonl`; the word changes (`wordChanges`, `src/corrections.js`:
  LCS on words, edge punctuation ignored, runs of ≤ 4 words, inserts/deletes skipped) are offered as
  dictionary entries, each with a checkbox. A case-only change goes to `words`, anything else to
  `replace` (`addToDictionary`). Existing entries are never overwritten.
- **Long text log** — every transcript also goes to `data/dictation-log.jsonl` (text only, no
  audio) for `dictate.logDays` (90). Audio retention stays at `historyLimit` (10). A re-paste or a
  correction appends a record with the same `ts`; readers merge them.
- **Rule 2 widened (owner approved, 2026-11-25):** transcript text may now also leave for (a) the
  `brain learn` review on the Claude subscription, and (b) a "names only" refine mode. Still never
  audio, still only Claude.
**Why a checkbox, not automatic:** a dictionary fix applies everywhere, and some misheard words are
real words ("a roda gira"). Those belong in a context-aware pass, not in `replace`.
**Tested:** `tests/corrections.test.mjs`, `tests/dictation-history.test.mjs` (log merge, prune).

## D48 — Live preview while the key is held
**Context:** 2026-11-25. brain only transcribed after release, so a long dictation gave no sign it
was hearing right (wrong language, a misheard name) until the text was pasted.
**Decision:** a second `whisper-server` (127.0.0.1:8179) runs `ggml-small-q5_1` (181 MB) with
greedy decoding. While the key is held (or locked), `PreviewLoop` (`src/preview.js`) sends the
audio so far (`LiveMic` capture `peek()`, last 25 s at most) every 350 ms, one request at a time,
and a click-through, non-focusable overlay (`app/overlay.js`) at the bottom of the screen shows the
text in a fixed 680 px × 2-line bar (newest words at the bottom). The bar appears at once with "listening…" when the key goes down. On release the line dims until the real transcript is pasted. The paste still comes from
turbo with beam 5 — the preview never changes what lands.
**Why a separate small model:** whisper-server runs one request at a time, so previews on the main
server would queue in front of the final pass. Measured on the owner's clips: small-q5_1 greedy
0.15–0.5 s, near-identical text; turbo greedy 0.6–0.7 s; base-q5_1 fast but garbled
("girajira"). Live loop on a 10 s clip: each update ~0.2–0.3 s behind speech.
**Language:** the pinned one, or in auto the small model detects it every round (verbose_json
`detected_language`, clamped to `dictate.languages`; an off-list guess shows nothing). The first
version used the last dictation's language, and whisper pinned to a language you aren't speaking
*translates* into it — the preview showed English for Portuguese speech. No flag on the overlay
(owner's call): just the pulsing dot — later removed too (D52), so the bar holds only the text or the waveform.
**Cost:** ~250 MB more RAM and some GPU while a key is held. Tray "Live preview" toggle
(`data/preview.json`); missing model → preview off, dictation unchanged. Audio stays local (rule 1).
**Tested:** `tests/preview.test.mjs` (min audio, changed-text only, stale result after stop
dropped, errors keep the loop alive, greedy fields, `PcmRing.peek`).

## D49 — Doubt list: the words whisper wasn't sure of
**Context:** 2026-11-25. To learn from mistakes, brain needs to know where they likely are, not
only where the owner happened to fix one.
**Decision:** the final transcription asks the warm server for `verbose_json`, whose
`segments[].words` are tokens with probabilities. `wordsFromTokens` (`src/whisper.js`) glues
them into words (a space starts a word; a word scores its weakest piece; punctuation and special
tokens never count) and `doubtfulWords` keeps those under `dictate.doubtThreshold` (0.5). The CLI
JSON carries `doubts`; the history entry and the text log keep them; the Fix window shows them
("whisper wasn't sure about: tô (48%)"). whisper-cli fallback → no doubts.
**Limits, measured:** on 6 real clips one word was flagged ("tô", 48%), so the list is quiet. But a
confident mistake is invisible to it: a likely "o D" came back as "o verde" at 99%. Those are left
to corrections (D47) and `brain learn`.
**Tested:** `tests/whisper.test.mjs` (gluing, punctuation, threshold), `tests/dictation-history.test.mjs`.

## D50 — "Names only" refine mode
**Context:** 2026-11-25. Some mistakes are real words ("gira" for Jira), so a blind dictionary
`replace` breaks normal sentences ("a roda gira"), and the full refine rewrites tone, which the
owner doesn't always want.
**Decision:** refine has three modes, cycled by the same toggle: ✏️ off → 🔤 names → ✨ full.
`--names` (`src/names.js`): Haiku gets the transcript, the dictionary terms and the doubt list
(D49) and may only swap a word for a known term when the context means it. The answer is checked
in code (`acceptNameFixes`): a swap survives only if it lands on a known term AND the original
sounds alike (edit distance ≤ 40%) or was a doubt; every other edit is dropped and the owner's
own punctuation is kept. A cheap gate (`nameCandidates`: a sound-alike word or bigram, or any
doubt) skips the call for most dictations, so the mode usually costs no time at all.
**Measured:** "atualizar o Gira antes da reunião" → "Jira"; "A roda gira, gira" untouched.
Without the sound-alike check Haiku turned "Harrison Ford" into "Karyson Ford" — the code now
overrules that.
**Tested:** `tests/names.test.mjs`.

## D51 — `brain learn`: suggestions from the dictation log, approved by hand
**Context:** 2026-11-25. Corrections (D47) and doubts (D49) pile up, but turning them into
dictionary entries was still manual.
**Decision:** `brain learn` (`src/learn.js`) sends the last `learn.days` (14) of the text log —
what whisper heard, what was pasted, corrections, doubts — plus the known terms and the whisper
hint to Claude (API key, `learn.model` = Sonnet 5.5, medium effort). It returns JSON
suggestions of three kinds: `term` (→ dictionary `words`), `replace` (→ dictionary `replace`) and
`prompt` (→ `whisper.prompt` in config.local.json, new words first). Code drops malformed items,
known terms, words already in the hint, and any `replace` whose `from` shows up in one of the
owner's corrected texts (they kept that word on purpose) or is under 3 letters. Suggestions wait
in `data/learn.json`; the tray's "💡 Review suggestions" window applies the checked ones and
rejects the rest — a rejected (or applied) suggestion is never offered again. CLI: `brain learn`,
`brain learn list | apply <ids|all> | reject <ids|all>`.
**When:** the tray checks every hour and runs it when the last run is ≥ `learn.everyHours` (24) old
and ≥ `learn.minNew` (15) dictations arrived; "💡 Learn from my dictations now" runs it at once.
**Why the API and not `claude -p`:** the subscription login may be another account than the API
key's, and dictations can mix work and personal text. The API key is the one the refine pass already uses.
**Cost:** first real run, 40 dictations: $0.0102, 2.6 s.
**Tested:** `tests/learn.test.mjs` (input budget, filters, merge/apply/reject, config.local.json kept).

## D52 — Waveform overlay: "While recording show" text / waveform / nothing

**What:** the live-preview text (D48) keeps changing its mind — it is a smaller model than the
one that pastes. The owner wanted a calmer choice. The tray's "While recording show" submenu
picks one of three: **Live text** (D48 as before), **Waveform** (the same bar, but a scrolling mic
level instead of words — it only shows that audio is coming in), or **Nothing**.
**How:** every 40 ms the app reads the newest 60 ms of the live mic (`PcmRing.tail`, no copy of
the whole capture) and turns it into a 0..1 level (`pcmLevel`: RMS in dBFS, −55 dB → 0, −12 dB →
1). The overlay draws one bar per level, newest on the right, mirrored around the middle; on
release it freezes and dims until the paste, like the text mode. Waveform needs no preview model,
so it also stands in for "Live text" when that model is missing or not ready.
**Dot removed:** the pulsing red/yellow dot is gone in both modes (owner's call); the dimmed
text or frozen wave alone shows the key is up.
**State:** `data/preview.json` now holds `{ mode }`; an older `{ enabled }` file still reads
(true → text, false → nothing).
**Tested:** `tests/mic-buffer.test.mjs` (tail), `tests/preview.test.mjs` (pcmLevel).

## D53 — "Pulse" overlay and fade in/out

**What:** a fourth choice in "While recording show": **Pulse ●** — no bar, just a 44 px dark
circle centered at the bar's height, with a white core and a soft halo that swell with the mic
level (the same 40 ms `pcmLevel` feed as the waveform). On release the core dims and breathes
slowly until the paste. The owner wanted something quieter than the waveform.
**Fade:** every mode now fades in (opacity + a small rise/scale, ~250 ms) and fades out:
`hideOverlay()` sends "hidden" first and hides the window only after 280 ms. A show during the
fade-out cancels the hide and fades straight back in.
**Tuned (owner: "more sensitive, more dynamic"):** the pulse stretches the speech range (level
0.1–0.65, about −50 to −27 dBFS) to the full swell, falls back fast (70% new level each 40 ms),
and its core now scales 0.55–2× with 55 ms transitions, so each syllable shows.

## D54 — Rainbow pulse

**What:** a checkbox "Rainbow pulse 🌈" under "While recording show" colors the pulse (D53): the
core is a radial gradient of hue rings (white center, then red → yellow → green → blue → violet
outward) and the halo a soft colored glow; the whole orb runs `hue-rotate` through 360° every
1.6 s (first 3.2 s; the owner asked for twice the speed), so the colors keep flowing. Off = the white pulse. Saved as `rainbow` in
`data/preview.json` next to `mode`. Pure CSS — no extra timers.
**Soft edge:** the orb's dark disc is now 64 px with a radial mask — solid to ~40 px, then
fading to nothing — so it has no hard rim (the backdrop blur fades with it).
**Released state:** the dimmed core breathes between 0.5× and 1.1× (≈ 8–18 px, every 1.4 s) — more
than the first 0.55–0.7×, so it reads as "working". (A spinner was tried here and dropped: the
owner preferred the breathing dot.)

## D55 — Tray toggle: open meeting notes when ready

**What:** tray "Open notes when ready: on/off". On (default, as before): `summary.md` opens when a
meeting's notes are done. Off: the transcript and summary are still made the same way and kept in
`data/meetings/<id>/` (and copied to `meeting.exportDir`, D37) for other tools — the app only
shows the "📝 notes ready" status and opens nothing. Saved in `data/meeting-open.json`; with no
saved choice, `meeting.openWhenReady` in config decides.
**Why:** the owner isn't reading the notes right now but wants them kept for agents, and may want
them opened again later.

## D57 — Read aloud: Kokoro TTS, local

**What:** the reverse of dictation. Tray "🔊 Read aloud…" opens a text box (prefilled with the
clipboard); "Read ▶" (⌘↩) speaks it. Toggle modifier + End reads the clipboard directly; pressed
again on the same text it pauses/resumes. A floating player (bottom-center, above the dictation
overlay, draggable, never takes the keyboard) has ⏮ sentence back · ⏯ · ⏭ sentence forward,
speed 1/1.25/1.5/2× (pitch kept, saved in `data/tts.json`), progress, the current sentence, and
✕. It's an `<audio>` element with Media Session, so macOS Now Playing, the media keys and
AirPods control it too. CLI: `brain speak [text] [-f file] [-o out.wav] [-l pt|en]`.
**Engine:** Kokoro-82M (`models/kokoro-v1.0.onnx` + `voices-v1.0.bin`, ~340 MB) through
`kokoro-onnx`, served by `native/tts/server.py` on 127.0.0.1:8180 (POST /tts → WAV). `uv run
--script` builds its Python env from the script header (Python 3.12; onnxruntime has no wheel for
newer). Voices: `pf_dora` (pt-BR) and
`af_heart` (en); language detected per text (`detectLang`, common words + accents).
**Why Kokoro:** natural voice, runs 5–7× faster than real time on the M4 CPU, small. The macOS
voices (`say`) were the zero-install option but sound robotic; a remote TTS server would send
text off the Mac and depend on it being up.
**Speed:** text → sentences (`splitForSpeech`: ≤ 260 chars, first ≤ 110 so the voice starts
fast, cut at commas then spaces; markdown, code and URLs cleaned). The session synthesizes 3
sentences ahead of the one playing, so there's no wait between sentences; the first one plays
~1 s after the server is up. A short pause marks paragraphs.
**Memory:** the server starts on the first read and stops after `tts.idleMinutes` (10) unused,
so its ~400 MB only sit in RAM while listening.
**Rules:** text and audio stay on the Mac (rule 1, 2). Kokoro is a speech model, not an LLM —
rule 3 is about not running local LLMs and stands.
**Tested:** `tests/tts.test.mjs` (clean, language, split, voices, WAV join, HTTP client).

## D58 — Read aloud in Portuguese with the owner's own voice (Qwen3-TTS clone)

**What:** Kokoro's Portuguese (`pf_dora`) sounded flat to the owner; English was fine. Portuguese
now uses **Qwen3-TTS 1.7B Base (8-bit, MLX)** cloning the owner's voice from one short recording;
English stays on Kokoro `af_heart`. Same server (`native/tts/server.py`, now both engines:
`kokoro-onnx` + `mlx-audio==0.6.9`), same player, `engine` in each request.
**Picking the voice:** samples compared by ear — Kokoro `pf_dora`; Qwen preset voices
(Serena, Vivian, Ryan — Chinese/English-native, foreign accent in pt); Qwen VoiceDesign (a
described Brazilian narrator — the voice can drift between sentences); and clones of the owner.
A clone of a famous dubbing actor was asked for and declined (no cloning of real people without
their consent). Five 15–19 s references in different styles (narration, work, conversation,
tech terms, numbers) were recorded; the conversational one (`ref3`) won — the clone copies the
reference's pace, and that one was the most natural and quickest.
**Files:** `models/voice-pt.wav` (24 kHz mono, edges trimmed) + `models/voice-pt.txt` (its exact
transcript) — gitignored, never leave the Mac. `tts.clone` in config points at them; missing files
→ Kokoro. A longer (minutes) reference doesn't help this model: it conditions on one short prompt;
using minutes of audio would mean fine-tuning, a separate project.
**Speed / memory:** 1.6–2.0× real time, so the player (3 sentences ahead) still never waits. Qwen
loads in a background thread when the server starts (~2.6 s warm, ~18 s cold after days unused),
and the server now starts when the text box opens, so the load overlaps pasting. ~2 GB of unified
memory while the server runs; it still stops after 10 idle minutes.
**Tested:** `tests/tts.test.mjs` (`voiceFor` engines, `cloneLangs`).

## D59 — Tray switch for the Portuguese read-aloud voice

**What:** the tray has a "🔊 Portuguese voice" submenu: **Kokoro (Dora)** or **My voice** (the D58
clone). The choice is saved as `ptVoice` ("own" | "kokoro") in `data/tts.json`, next to the
speed, and applies from the next text read. `brain speak` follows it; `--voice own|kokoro`
overrides. "My voice" is greyed out when `models/voice-pt.wav` / `.txt` are missing.
**Why:** the owner likes both and wants to pick per moment without editing files.
**Memory:** with Kokoro chosen, the server starts without `--preload-clone`, so the ~2 GB Qwen
model is not loaded; switching back loads it on the first Portuguese sentence (a few seconds).
**Tested:** `tests/tts.test.mjs` (`readTtsPrefs` / `saveTtsPrefs`: defaults, merge, bad values).


## D60 — Menu bar title as monochrome SF Symbols
**What:** the tray title is no longer emoji text. Each slot (📞 meeting, lead, language, refine) is
an SF Symbol drawn as a macOS **template image**, so the system tints it for light and dark bars,
like Apple's own menu bar icons. Lead: `brain` idle, `waveform` held, `lock` locked (no red),
`hourglass` ↔ `hourglass.bottomhalf.filled` processing, `checkmark` pasted,
`exclamationmark.triangle` error, `clipboard` copied, `waveform.slash` nothing heard, `doc.text`
notes ready. Meeting `phone`. Language: `globe` for auto, the code as semibold text when pinned
(`PT`, `EN`, any other code uppercased). Refine: `sparkles` / `pencil` / `textformat`.
**How:** `native/trayicons/main.swift` (`npm run build:trayicons`, part of `build:app`) reads one
JSON request on stdin and returns every glyph as an alpha mask at 2x (14 pt symbols, 12 pt text,
22 pt tall). The tray runs it once at startup; `src/tray-icons.js` composes the masks into one
bitmap per state (cached), so a title change is a Map lookup + `tray.setImage`. Each slot is as
wide as its widest glyph, so the title keeps its width when the lead icon changes. The symbols come
from the running macOS — nothing of Apple's is in the repo, and the SF Symbols license covers use
in an app on Apple platforms.
**Fallback:** no helper, a failed run or a timeout → the old emoji title (logged). An unknown symbol
name → the slot's default symbol.
**Config:** `app.trayEmoji` is gone (no longer read); `app.trayIcons` overrides a slot's SF Symbol
name, or a language's text (`{"pt": "BR"}`). The dropdown menu, status lines and windows keep
their emoji — only the bar title changed.
**Tested:** `tests/tray-icons.test.mjs` (items, slot order, fixed cell widths, compose, cache,
fallback title). `npm run tray:preview` draws every state on a light and a dark bar into
`data/tray-preview.png` without starting the app.

## D61 — English tutor: review what I said in English in my meetings
**What:** `brain english review [<id>…|--last|--since week|--all]` and the tray submenu
"🗣 Review my English" (Last meeting / Last week / Open overview) turn the meetings already on
disk (D35) into English lessons: corrections with explanations, things done well, pronunciation
patterns, filler counts, a per-meeting HTML report and an overview with a progress profile
(`data/english/profile.json` + `report.html`). On demand only; `english.autoAfterMeeting`
(off) runs it after each meeting's notes. Code in `src/english/`, Python in
`native/english/phonemes.py`.

**1. Which turns.** Only the "me" track, only segments whisper labelled English *and* that don't
look Portuguese (a stop-word + accent share, since the language is detected per ≤ 30 s chunk,
D36). Consecutive segments become one turn (pause ≤ 1.5 s, ≤ 45 s, cut when someone else
speaks). Each turn carries what the others said since his previous turn (≤ 320 chars) so the
reviewer knows what he was answering. Turns under 4 words ("Yeah.") are not sent.

**2. A literal re-transcription.** The meeting transcript is whisper's normal output, which
drops "uh", restarts and repeats and quietly fixes slips. Each turn is cut from me.wav (times
divided by the track's `driftScale`, ±250 ms) and transcribed again with a disfluent initial
prompt (`Um, so, uh, I- I think, like, we was gonna...`), temperature 0, no temperature
fallback, beam 5, through the warm server (or whisper-cli). Compared on 15 turns of a real
meeting: the prompt kept hesitations and restarts ("the- the release", "on the- on the
screen") in most turns; greedy decoding looped ("the- the- the- the- the- the-"), so beam
stays, plus a guard that collapses any word repeated more than 3 times. Both passes kept the
real mistakes whisper already let through (a missing -s, "worth to mention"), and
neither pass is strictly more literal: once the prompted pass added an "it" the plain pass
didn't have. So **both texts go to Claude** ("verbatim" and "plain"), with
the rule that a slip showing in either pass was almost surely said. Cached per turn in
`<meeting>/english/verbatim.json` (~13–23 s per meeting the first time, 0 after).

**3. The review.** Text only (rule 2), through the subscription (`claude -p`, the D35 backend,
`english.backend: api` for the key), model `english.model` (Opus 5.5 by default). JSON per
problem: turn, exact quote, minimal correction, more natural version, short explanation (in
the owner's first non-English language, `english.explainLanguage`), category (articles,
prepositions, verb_tense, agreement, word_order, pt_transfer, vocabulary, fillers), severity
and a habit label; plus up to 4 strengths and a 2-sentence summary. The code checks every
item: the quote must be in that turn's transcript, the fix must change something, category
and turn must exist; anything else is dropped. Turns go out in blocks of ≤ 1800 of his words
(one call for a normal meeting); reviews are cached by content + prompt version. The ledger
gets each call (at $0 on the subscription).
**Prompt iteration on 5 real meetings** (120 corrections read one by one):
- v4 → v5: a causative "get" ("I just got it merged") was "corrected" to "I just merged it" —
  natives say that. v5 lists causative "get", "got" for "have" and polite "would/can" as fine, and tells it
  to skip fixes that need guessing what a misheard word was.
- v5 → v6: one correction swapped one of his words for a different word it guessed; a
  reported-speech sentence without backshift was flagged (backshift is optional). v6: the correction must
  keep his words; backshift is fine; fillers only when ≥ 5 times. Habit labels were fragmented
  ("on a meeting instead of in", "on instead of in before places", "take part on instead of
  in"…), so the most common habit never added up: v6 gives a seed list of canonical habits
  (`SEED_PATTERNS`, typical of Brazilian speakers) to pick from, and only labels seen in 2+
  meetings are fed back (a one-off bad label used to copy itself into later reviews).
What stays in: classic transfer errors ("any questions or doubts?", "thanks for the
attention", "worth to mention", "on a meeting", "take part on", "on the US", "history" for
"story", "keep simple everything", "who was it" in an embedded question, "didn't came").

**4. Pronunciation — experimental, on purpose.** Local only (rule 1). `native/english/phonemes.py`
(uv, like the TTS server) runs `facebook/wav2vec2-xlsr-53-espeak-cv-ft` on the Apple GPU (MPS):
it writes the phones it hears with no English dictionary behind it. espeak-ng (bundled by
`espeakng-loader`, the same library Kokoro uses — no brew install) gives the American
phones per word. `src/english/pronunciation.js` aligns the two (Needleman–Wunsch with
phone-class costs) and counts chances and hits for: voiceless th (θ→t/f/s), voiced th,
dropped initial h, initial r said as h/x, extra vowel after a final consonant, -ed as an extra
syllable, long/short i. Only words whisper was ≥ 0.85 sure of and whose phones mostly line up
count. ~1.3 GB download on first use; ~3–6 s per meeting plus ~3 s model load (one load for
all meetings in a run).
**Validation**, because a single heard phone is weak evidence:
- *Positive control* — Kokoro reading sentences respelled with Brazilian slips ("I tink dis
  ting is wort somting", "the ouse has a uge ole", "heally hight now", "workid and talkid"):
  caught th 7/7 (5/7 second voice), h 5/6, r 4/5, -ed 3/4, final vowel 4/5; voiced th only
  4/13 — the model hears ð and d as the same.
- *Clean negative* — Kokoro reading the correct sentences: ~0 false hits. Too easy (its audio
  is made from the same espeak phones), so it is not used as the baseline.
- *Real negative* — colleagues on the same calls (others.wav, run through the same pipeline):
  voiceless th 16–49% depending on the meeting, voiced th 16–29%. Call audio is compressed and
  some colleagues are not native, so this baseline **over-states** native noise.
- His mic, 3 meetings: voiceless th 69–78% every time ("think" 13/13 in one meeting); voiced th
  19–38% (no clear gap); h, r, final vowel ≈ colleagues; -ed 23–36% vs 12% (examples like
  "locked" heard as l-ɑː-k-ɪ-d, "removed" as …v-ɪ-d).
**Rule:** the baseline is pooled once from 3 recent meetings' colleagues
(`data/english/baseline.json`, rebuilt when the detector version changes). A pattern is shown
as standing out only with ≥ 10 chances (≥ 20 in the overview), ≥ 20 baseline chances, his rate
≥ 20 points above the colleagues' and ≥ 1.5× it. Voiced th is never flagged (unreliable).
"used" is skipped for -ed ("used to"). On the 5 meetings this flags only voiceless th (78% vs
31%, "think", "things", "something"); -ed sits just under the line (31% vs 12%) and is shown but
not flagged; everything else stays quiet. The report labels the whole section
"experimental": it's a pointer to listen to (each example has a play button on me.wav), not a
grade. A dedicated pronunciation-assessment model (GOP on a native-trained acoustic model) would
be better; none runs locally on this Mac with a usable license today.

**5. Profile.** `buildProfile` (pure) pools all reviewed meetings: per-meeting corrections per 100
words, per-category totals and trends, habits by label (severity-weighted over the last 8
meetings), pronunciation rates vs baseline, fillers per 100 words (counted locally in the
literal text). A trend compares the recent half of the meetings with the earlier half
(≤ 0.75× improving, ≥ 1.33× getting worse) and says "not enough data" under 4 meetings, under
4 cases, or when a habit only appeared in one meeting. Top 3 to focus on: the two heaviest
habits seen in 2+ meetings plus the clearest flagged pronunciation pattern (else a third habit);
catch-all labels ("wrong preposition (other)", "wrong word choice") only fill in when there
aren't enough specific habits. On the 5 meetings: "on instead of in" (11× in 5 meetings),
"literal translation of a set phrase", and voiceless th.

**6. Reports.** Plain HTML/CSS/JS, no external fonts or scripts, light and dark
(`prefers-color-scheme`), Apple-like cards. "Hear the original" seeks into the meeting's own
me.wav and stops at the segment's end (no audio is copied); "Hear the fix" plays a small AAC
clip Kokoro made for the corrected phrase (`<meeting>/english/tts/*.m4a`, cached).

**7. Tray.** The submenu spawns the CLI (D15); while it runs the item says "working…", and
when done the bar's lead slot flashes `character.book.closed` (new SF Symbol slot `english`,
D60) and the report opens. The menu stays in English like the rest of the app.

**Cost and time (measured, M4 Pro):** a typical meeting (~400–800 English words) takes
~13–23 s of literal whisper, ~4 s phonemes (+3 s model load), 38–61 s for the one Opus call
on the subscription, ~7 s Kokoro: about 1–1.5 min the first time, ~1 s when cached. Five
meetings in one run: 283 s (Claude calls run 3 at a time). Tokens: ~5–10 k in / 2–4 k out per
meeting; $0 on the subscription. The one-time pronunciation baseline adds ~2 min to the first run.
**Tested:** `tests/english.test.mjs` (extraction, literal-pass helpers, JSON parse + checks,
blocks + retry, alignment and patterns, flags, profile + trends + focus, both reports, the
pipeline end to end with a fake `claude` and the cache, second run cached, `--force`).

## D62 — Public copy: neutral bundle id, MIT license
**What:** the repo can be shared as a public copy (one clean commit, no history). For that the
bundle id left `package.json`: `npm run build:app` now takes it from config `app.appId`
(`scripts/app-id.mjs`, `config.local.json` wins), default `app.sidebrain.local`. Examples in docs and
tests use made-up names (Alice, Bob, Karyson, Acme) instead of real people, companies or meeting
quotes. License: MIT.
**Why config and not a fixed new id:** macOS keys Accessibility, Microphone, System Audio
Recording and Automation grants to the bundle id (D17). Someone who already runs a brain.app
built with another id keeps its grants by putting that id in `config.local.json` before the next
build; a new person just uses the default.
**Tested:** `tests/config.test.mjs` (shared default, local override printed by the script).

## D63 — The public name is Sidebrain; the command stays `brain`
**What:** the project is published as **Sidebrain** ("Local-first voice & audio toolkit for
macOS: dictation, meeting notes, read-aloud and an English tutor, all on-device"). It is no
longer only dictation, and "brain" alone was too generic to find. `package.json` `name` is
`sidebrain`, `productName` is `Sidebrain`, so the build makes `Sidebrain.app`; the menu, windows,
notifications and `app.setName` say Sidebrain. The default bundle id is `app.sidebrain.local`.
**Kept as `brain`:** the CLI command (`bin/brain.js`; `sidebrain` is an alias in `bin`), the
`BRAIN_HOME` variable and the `brainHome` build stamp, the `brain` SF Symbol in the menu bar, and
older entries in this file, which keep the old name.
**Existing installs:** nothing in `data/` moves (the app finds the project through `brainHome`).
To keep macOS permissions, set the old bundle id in `config.local.json` (`app.appId`, D62)
before the first Sidebrain build, quit and delete `/Applications/brain.app`, remove "brain" from
Login Items, and re-grant Accessibility (as after any rebuild). Steps: `docs/INSTALL.md`, 12a.
