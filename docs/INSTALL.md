# Install guide — written for a coding agent

This is the one guide to set Sidebrain up on a Mac. It is written so a coding agent (Claude Code or
similar) can follow it from start to end, with a check after every step. A person can follow it
too.

> **Person:** open Claude Code in this folder and say:
> *"Follow docs/INSTALL.md and set up Sidebrain for me."*
> The agent will ask you some questions, run the steps, and tell you when it needs you to click
> something.

---

## 0. Before you start

**Where the folder lives.** The app reads its settings, models and data from this folder, so
put it somewhere it can stay (for example `~/Applications/brain` or `~/code/sidebrain`), not in
Downloads or a temporary folder. Moving it later means rebuilding the app (step 12).

```bash
git clone https://github.com/guimelotto/sidebrain.git ~/code/sidebrain   # the person picks the place
cd ~/code/sidebrain
```

## Rules for the agent (read before anything else)

**Do:**
- Follow the steps in order. Run the **Check** after each step. Don't go on while a check fails:
  fix it (see [Troubleshooting](#troubleshooting)) or tell the person what is wrong.
- Skip the steps for features the person doesn't want (step 1 decides which). Each optional step
  says which feature it is for.
- Put every personal value in `config.local.json`, `dictionary.json` or `.env`. These files are
  gitignored. The full list of settings is in [`PERSONALIZE.md`](PERSONALIZE.md).
- Tell the person what you are about to install or download, and how big it is, before you do it.

**Don't:**
- Don't edit `config.json`, `src/`, `app/` or `native/` to set things up. Everything personal is a
  setting. If you think code must change, stop and ask.
- Don't commit or push `config.local.json`, `dictionary.json`, `.env`, `data/` or `models/`.
- Don't print, copy or log the API key. Only `.env` holds it.
- Don't guess personal facts (name, languages, writing style). Ask.
- Don't upgrade or replace tools the person already has (for example a Node from nvm), unless
  the check shows the version is too old. Then ask first.

**What you can't do — ask the person:**
- Click **Allow** in macOS permission pop-ups, and turn things on in **System Settings**.
- Log in to Claude Code (`claude` opens a browser).
- Paste their API key into `.env` (or give it to you to paste — their choice).
- Talk into the microphone for the tests.
- Enter their Mac password (for example if `xcode-select --install` or Homebrew asks).

When you need the person, stop, say exactly what to click or do, and wait for them to say "done".

---

## 1. Ask the person what they want

Ask these questions first, in one message, and write the answers down. Later steps use them.
Offer the default in brackets so they can just say "default".

| # | Question | Used for |
|---|---|---|
| 1 | What is your name (first name is fine)? | meeting notes ("my action items"), writing voice |
| 2 | Which languages do you speak when you dictate? The first one is the fallback. [`pt`, `en`] | `dictate.languages` |
| 3 | Which features do you want? **Dictation** is always on. Optional: **refine** (Claude rewrites your dictation in your writing style), **meeting notes**, **read aloud**, **English tutor** (needs meeting notes). | which steps to run |
| 4 | How will you use Claude? (a) an **Anthropic API key** — needed for refine and `brain learn`; (b) a **Claude plan** (Pro/Max/Team) through Claude Code — used for meeting summaries and the English tutor; (c) both; (d) none — then you only get dictation and read aloud. | steps 3, 10, 11 |
| 5 | (refine) Paste 3–5 messages you wrote (chat, email). Formal or casual? Any style rules (no emoji, lowercase, short sentences)? | `dictate.enhancePrompt` |
| 6 | Which names and words do you say a lot that a speech model may spell wrong (people, products, tools, places)? | `dictionary.json` |
| 7 | (meetings) Which language should the summary be in? [`auto` = whoever spoke most] Should the transcript say "Me/Others" or "Eu/Outros"? Do you want a copy of every summary in a folder (for a notes app)? Do you want **Google Meet calls in Chrome to be recorded on their own**? (It records other people. Check your company's rules first.) [no] | `meeting.*` |
| 8 | (read aloud, Portuguese) Do you want Portuguese read in **your own voice**? It needs a 15–20 s recording of you and ~2 GB more download. [no] | step 7 |
| 9 | (English tutor) What is your native language? In which language do you want the explanations? [your first non-English dictation language] | `english.*` |
| 10 | Is an older copy already installed? Check with `ls -d /Applications/brain.app /Applications/Sidebrain.app 2>/dev/null`. If one is there, its bundle id: `defaults read /Applications/<that app>/Contents/Info.plist CFBundleIdentifier`. [none → use the default] | `app.appId`, and step 12a |

Notes for the agent:
- The English tutor is tuned for **Brazilian Portuguese** speakers (its typical-mistake list and
  pronunciation checks). For other native languages, grammar corrections still work, but say so.
- If the answer to question 4 is "none", skip refine, meetings and the tutor.

---

## 2. Check the Mac

```bash
uname -m                    # must print: arm64
sw_vers -productVersion     # 14.2 or newer for meeting notes; any recent macOS for dictation
sysctl -n hw.memsize        # bytes of memory; 17179869184 = 16 GB
df -h .                     # free disk space here
xcode-select -p             # prints a path if the Command Line Tools are installed
brew --version              # Homebrew
```

**Check:**
- `arm64` — required. **Sidebrain does not run on Intel Macs, Windows or Linux.** Stop here if not.
- macOS **14.2+** for meeting notes. Older: dictation only.
- Memory: 16 GB or more is best. On 8 GB, set `"whisper": { "server": false }` in step 8
  (slower dictation, less memory).
- Disk: see the table in step 5. Plan for ~2 GB for dictation, up to ~7 GB with everything.
- No Command Line Tools: run `xcode-select --install`. **The person must click Install** in the
  pop-up and wait for it to finish. Needed to build the Swift helpers (step 6).
- No Homebrew: send the person to https://brew.sh. It asks for their password, so they run it
  themselves.

---

## 3. Install the tools

Install only what is missing. Check first, then install.

| Tool | Needed for | Check | Install |
|---|---|---|---|
| Node 22 or newer | everything | `node --version` | `brew install node` (skip if nvm/fnm already gives ≥ 22) |
| ffmpeg | audio conversion | `ffmpeg -version` | `brew install ffmpeg` |
| whisper.cpp | transcription | `which whisper-cli whisper-server` (both must print a path) | `brew install whisper-cpp` |
| uv | read aloud, English tutor pronunciation | `uv --version` | `brew install uv` |
| Claude Code | meeting summaries, English tutor (Claude plan) | `claude --version` | see https://claude.com/claude-code |

**Check:** every check command above prints a version or a path. `node --version` is `v22` or higher.

Python: you don't install Python yourself. `uv` downloads the right Python (3.10–3.12) and the
packages the first time read aloud or the tutor runs (step 7). Nothing goes into the system Python.

---

## 4. Get the code ready

```bash
npm install
git config core.hooksPath .githooks   # runs the tests before every git push
npm test
```

**Check:** `npm test` ends with `fail 0`. The tests never use the mic, the network, the API key
or the person's settings, so they only prove the code works.

`npm install` may print `npm warn install-scripts … uiohook-napi`. That is fine: the package
ships ready-made binaries.

To use the `brain` command anywhere, run `npm link`. Otherwise use `node bin/brain.js …` from
this folder. This guide writes `node bin/brain.js`.

---

## 5. Download the models

All models go into `models/` (gitignored). Download only the ones for the features chosen in
step 1.

| File | Feature | Size | SHA-256 |
|---|---|---|---|
| `ggml-large-v3-turbo.bin` | dictation (required) | 1.6 GB | `1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69` |
| `ggml-silero-v6.2.0.bin` | silence detection (strongly advised) | 0.9 MB | `2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987` |
| `ggml-small-q5_1.bin` | live preview while you talk (optional) | 190 MB | `ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb` |
| `kokoro-v1.0.onnx` | read aloud; tutor audio clips | 326 MB | `7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5` |
| `voices-v1.0.bin` | read aloud; tutor audio clips | 28 MB | `bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d` |

The whisper checksums are the ones Hugging Face publishes. The Kokoro release has no published
checksum; the two above come from the files at that URL (checked 2026-12).

```bash
# Dictation (required)
curl -L --fail -o models/ggml-large-v3-turbo.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin
curl -L --fail -o models/ggml-silero-v6.2.0.bin \
  https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin

# Live preview (optional)
curl -L --fail -o models/ggml-small-q5_1.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin

# Read aloud / tutor clips (optional)
curl -L --fail -o models/kokoro-v1.0.onnx \
  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
curl -L --fail -o models/voices-v1.0.bin \
  https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
```

**Check:**

```bash
shasum -a 256 models/*
```

Each line must match the table. A wrong checksum means a broken download: delete the file and
download it again.

Downloaded later, on first use, into your user caches (not `models/`):
- Read aloud in your own voice: Qwen3-TTS, ~2 GB (Hugging Face cache).
- English tutor pronunciation: a phoneme model, ~1.3 GB, plus PyTorch (Hugging Face and uv caches).

Without the silence model Sidebrain still works, but silence can come back as an invented word.
Without the small model there is no live text while you hold the key (the waveform still works).

---

## 6. Build the helpers and the app

```bash
npm run build:systap      # mic + system-audio helper → native/build/systap
npm run build:trayicons   # menu bar icons → native/build/trayicons
```

**Check:**

```bash
ls -l native/build/systap native/build/trayicons
native/build/systap --mic-users    # prints a JSON list (may be empty: [])
```

`systap` is used by dictation too, not only meetings (ffmpeg alone drops ~10% of the audio).
The app itself is built in step 12, after the settings exist.

---

## 7. Python features (read aloud, English tutor) — optional

Skip if the person wants neither.

**Read aloud.** The first run builds its Python environment (a few minutes, a few hundred MB):

```bash
node bin/brain.js speak -o /tmp/brain-tts-test.wav "Hello, this is a test."
afplay /tmp/brain-tts-test.wav
```

**Check:** the WAV exists and the person hears the sentence. (`-o` writes a file, so no
permission is needed.)

**Portuguese in the person's own voice** (only if they said yes in step 1, question 8):
1. Ask them to sit in a quiet room and read 15–20 seconds of text in the tone they want to hear.
   Record it with their mic (the terminal may ask for Microphone permission — they click Allow):
   ```bash
   node bin/brain.js devices           # find the mic name
   ffmpeg -f avfoundation -i ":<mic name>" -ac 1 -ar 24000 -t 20 models/voice-pt.wav
   ```
2. Write exactly what they read into `models/voice-pt.txt` (ask them for the text, or
   transcribe it: `node bin/brain.js dictate -f models/voice-pt.wav --lang pt`, then let them fix it).
3. Test: `node bin/brain.js speak --voice own -o /tmp/own.wav "Olá, essa é a minha voz."` and
   `afplay /tmp/own.wav`. The first run downloads ~2 GB.

**English tutor pronunciation** builds its environment (PyTorch, ~1–2 GB) on the first
`brain english review`. Nothing to do now; step 13 tests it.

---

## 8. Write `config.local.json`

```bash
cp config.local.example.json config.local.json
```

Fill it from the step 1 answers. **List only what differs from the defaults** — anything left
out uses `config.json`. Every setting, its default and how to find its value is in
[`PERSONALIZE.md`](PERSONALIZE.md). The ones you will usually set:

| Answer | Setting |
|---|---|
| Name | `meeting.owner` |
| Languages | `dictate.languages` (first = fallback), `dictate.defaultLanguage` (`"auto"` is best) |
| Mic | `app.device` — run `node bin/brain.js devices`; the mics are the names listed under **"AVFoundation audio devices"** (ignore the video list and any "Error opening input" line at the end). Ask which one they use, write `":<exact name>"`. Leave out (or `null`) to use the built-in mic. Never pick a virtual device (BlackHole, Loopback) |
| Writing voice (refine) | `dictate.enhancePrompt` — start from the one in `config.json`, add their name, style rules and names. Keep `{language}` and the last "Output ONLY…" sentence. See PERSONALIZE.md, section 2.3 |
| Refine on at start | `dictate.defaultEnhance: true` (default off; the hotkey toggles it anyway) |
| Meetings | `meeting.labels`, `meeting.summaryLanguage`, `meeting.exportDir`, `meeting.auto.enabled` |
| Claude Code login | `models.subscription.bin` (full path, see step 11), `models.subscription.configDir` (only if they use a second Claude Code login) |
| Tutor | `english.nativeLanguage`, `english.explainLanguage` |
| Older Sidebrain.app | `app.appId` = the old bundle id (keeps its macOS permissions) |
| 8 GB Mac | `whisper.server: false` |

Example (English and Spanish speaker, meetings on, no auto-record):

```json
{
  "app": { "device": ":USB Desk Mic" },
  "dictate": { "languages": ["en", "es"], "defaultLanguage": "auto" },
  "meeting": {
    "owner": "Sam",
    "labels": { "me": "Me", "others": "Others" },
    "summaryLanguage": "en"
  },
  "models": { "subscription": { "bin": "/opt/homebrew/bin/claude" } }
}
```

**Check** (prints the merged values; fix the file if it throws a JSON error):

```bash
node -e 'import("./src/config.js").then(({config:c})=>console.log(JSON.stringify({appId:c.app.appId,device:c.app.device,languages:c.dictate.languages,owner:c.meeting.owner,labels:c.meeting.labels,auto:c.meeting.auto.enabled,exportDir:c.meeting.exportDir,claude:c.models.subscription.bin,native:c.english.nativeLanguage},null,2)))'
```

---

## 9. Write `dictionary.json`

```bash
cp dictionary.example.json dictionary.json
```

Replace the examples with the names from step 1, question 6:
- `words`: the exact spelling (`"GitHub"`, `"Ana Paula"`). Lowercase-only words are hints for the
  refine pass, never forced.
- `replace`: only for a mistake you have **seen** whisper make (`"git hub": "GitHub"`). Add
  these later, after real use — the tray's "Fix last dictation" offers them for you.

**Check:** `node -e 'JSON.parse(require("fs").readFileSync("dictionary.json","utf8"));console.log("ok")'` prints `ok`.

---

## 10. API key — optional (refine, `brain learn`)

Skip if the person has no API key.

```bash
cp .env.example .env
```

Ask the person to open `.env` and paste their key after `ANTHROPIC_API_KEY=` (keys are made at
https://console.anthropic.com). Or they give it to you and you write it — never echo it back.

**Check** (shows only whether the key is there):

```bash
node -e 'require("fs").readFileSync(".env","utf8").match(/^ANTHROPIC_API_KEY=sk-\S+/m)?console.log("key set"):console.log("NO KEY")'
```

Then a real call, with refine on a short sample (no mic needed):

```bash
say -o /tmp/brain-say.aiff "this is uh a small test of the refine pass"
node bin/brain.js dictate -f /tmp/brain-say.aiff --lang en --enhance
node bin/brain.js cost --since today
```

**Check:** the text comes back cleaned up, and `cost` shows one call.

---

## 11. Claude Code login — optional (meeting summaries, English tutor)

Skip if the person has no Claude plan.

1. If `claude --version` fails, install Claude Code (https://claude.com/claude-code).
2. Ask the person to run `claude` once in a terminal and log in (a browser opens).
3. Find the real program file. The packaged app does not load shell aliases or functions:
   ```bash
   type -a claude
   ls -l ~/.local/bin/claude /opt/homebrew/bin/claude 2>/dev/null
   ```
   If `type` says "function" or "alias", use the real file path in
   `models.subscription.bin`. If they use several Claude Code logins, set
   `models.subscription.configDir` to the one to use (for example `"~/.claude-personal"`).

**Check:** `<bin> -p "say hi"` prints an answer without asking to log in. (Sidebrain removes API key
and gateway variables from this call on purpose, so it always uses the plan.)

---

## 12. Build and open the menu bar app

```bash
npm run build:app
```

**Check:** `dist/mac-arm64/Sidebrain.app` exists, and its bundle id is what step 8 decided:
`defaults read "$PWD/dist/mac-arm64/Sidebrain.app/Contents/Info.plist" CFBundleIdentifier`.

The build writes this folder's path into the app. The app reads the settings, the models and
`data/` from here, so **don't move this folder** later (or rebuild after moving it).

**If `/Applications/brain.app` (the older name) exists, follow step 12a instead of the next block.**

Install and open it (ask the person first — it replaces any Sidebrain.app already there):

```bash
ditto dist/mac-arm64/Sidebrain.app /Applications/Sidebrain.app
open /Applications/Sidebrain.app
```

The app is not signed. If macOS says it can't be opened: **the person** right-clicks
`/Applications/Sidebrain.app` → **Open** → **Open**. The app starts at login on its own from now on.

### Permissions — the person must click these

macOS asks for each one the first time it is needed. The agent cannot click them. Tell the
person what will pop up and where to look if it doesn't (System Settings → **Privacy & Security**):

| Permission | Section in Privacy & Security | Needed for | When |
|---|---|---|---|
| Microphone | Microphone → Sidebrain on | everything | first launch |
| Accessibility | Accessibility → Sidebrain on | hold-to-talk key and paste | first launch. **After every rebuild**, remove the old "Sidebrain" entry (−) and add the new app (+), because the app is unsigned |
| System Audio Recording | Screen & System Audio Recording → *System Audio Recording Only* → Sidebrain on | meeting notes (the other people's audio) | first meeting |
| Automation → Google Chrome | Automation → Sidebrain → Google Chrome on | Meet auto-record only | first Meet call it sees |

Also for the terminal the agent runs in (only if a CLI step needs it): Microphone (step 7 voice
recording, `brain dictate` without `-f`), System Audio Recording (`brain meeting record`).

Until Accessibility is on, the app runs but the hotkeys and paste stay off. They turn on by
themselves within a few seconds after it is granted (no restart).

**Check:** a brain icon (🧠) is in the menu bar, and `tail -n 20 data/app.log` shows
`Sidebrain ready` and no errors.


### 12a. Upgrading from the older brain.app (only if one is installed)

Sidebrain used to be called **brain**, and its app was `brain.app`. If `/Applications/brain.app`
exists, do this **once**, in this order. Nothing in `data/` moves: the new app reads the same
folder.

1. Keep the same bundle id, so macOS keeps the Microphone, System Audio Recording and
   Automation → Chrome permissions (they are tied to it). Read the old id and put it in
   `config.local.json` **before** building:
   ```bash
   defaults read /Applications/brain.app/Contents/Info.plist CFBundleIdentifier
   ```
   ```json
   { "app": { "appId": "<the id it printed>" } }
   ```
   **Check:** `node scripts/app-id.mjs` prints that id.
2. `npm run build:app`, then check the new app has it:
   `defaults read "$PWD/dist/mac-arm64/Sidebrain.app/Contents/Info.plist" CFBundleIdentifier`.
3. **The person** quits the old app (menu bar brain icon → **Quit brain**). Then, with their OK,
   delete it, so two copies never run at once (they would fight over the hotkey and the ports):
   ```bash
   rm -rf /Applications/brain.app
   ```
4. **The person** opens System Settings → General → **Login Items** and removes **brain** if it is
   listed. Sidebrain adds itself on first launch.
5. Install and open the new app (`ditto` + `open`, as above).
6. Permissions, **the person** checks in System Settings → Privacy & Security:
   - **Accessibility:** remove the old **brain** entry (−) and add `/Applications/Sidebrain.app`
     (+). This is needed after every rebuild anyway.
   - **Microphone**, **Screen & System Audio Recording**, **Automation → Google Chrome:** the
     entry may still be called brain or now Sidebrain; make sure it is on. If macOS asks again,
     click Allow.

**Check:** dictation pastes (step 13), a test meeting records both tracks, and
`tail -n 20 data/app.log` shows `Sidebrain ready` with the old history still in the menu
(⌨️ Recent dictations).

---

## 13. Test every feature

Ask the person to do each test and tell you what happened. Check `data/app.log` after each.

| Feature | Person does | Expected |
|---|---|---|
| Dictation | Click into any text box (Notes). Hold **Right ⌥**, say a sentence, release. | Text is pasted at the cursor within ~1–2 s. A small bar at the bottom shows live text while talking. |
| Language | Hold Right ⌥ and press **Page Up** (laptops: **fn + ↑**). | The language in the menu bar cycles: globe (auto) → PT → EN. |
| Refine (if API key) | Hold Right ⌥ + **Page Down** (fn + ↓) until the sparkles icon shows, then dictate. | The text comes back in their style. Toggle back to the pencil to turn it off. |
| Hands-free | Double-tap Right ⌥, talk, tap once. | Records while locked, pastes on the tap. Esc cancels. |
| Fix | Tray → "✏️ Fix last dictation…", change a word, ⌘↩. | Fixed text copied; the word change is offered for the dictionary. |
| Meeting notes (if chosen) | Tray → "📞 Start meeting recording". With headphones on, play any video with speech for ~1 min and say a few sentences. Tray → "■ Stop meeting". | macOS asks for System Audio Recording the first time (Allow, then start again). After stop, `data/meetings/<id>/` has `me.wav`, `others.wav`, `transcript.md`, and `summary.md` (with a Claude plan or `summaryBackend: "api"`). |
| Read aloud (if chosen) | Copy a paragraph. Hold Right ⌥ + **End** (fn + →). | The text is read; a small player appears. Same keys again = pause. |
| English tutor (if chosen) | Record a short meeting where the person speaks **English** for at least ~1 minute (40+ words), then tray → "🗣 Review my English" → "Last meeting". | After 1–3 minutes, a report opens in the browser. The first run also downloads the phoneme model (~1.3 GB) and builds a baseline. |

CLI versions of the same tests (useful to see errors):

```bash
node bin/brain.js dictate --lang auto                 # talk, press Enter (terminal needs Microphone)
node bin/brain.js meeting process data/meetings/<id>  # redo a meeting's notes
node bin/brain.js speak "Olá, tudo bem?"
node bin/brain.js english review --last --open
```

---

## 14. Done checklist

- [ ] `npm test` passes.
- [ ] `config.local.json` loads (step 8 check) and holds only what the person needs.
- [ ] `dictionary.json` parses and has their names.
- [ ] `models/` checksums match for every file downloaded.
- [ ] `native/build/systap` and `native/build/trayicons` exist.
- [ ] Sidebrain.app is in /Applications, Microphone and Accessibility are on, and dictation pastes.
- [ ] Each optional feature they chose passed its test in step 13.
- [ ] `git status` shows **no** `config.local.json`, `dictionary.json`, `.env`, `data/`, `models/`.
- [ ] `git diff config.json` is empty.

Tell the person: the hotkeys (step 13 table), where their data lives (`data/`, never uploaded),
and that the menu bar icon menu has everything else. Day-to-day use and updates:
[`SETUP.md`](SETUP.md).

---

## Troubleshooting

| Problem | Cause | Fix |
|---|---|---|
| Dictation returns "you", ". . ." or nothing | The mic recorded silence: wrong device, muted, or no Microphone permission | `node bin/brain.js devices`, set `app.device` to the right name (not an index like `:0`); check System Settings → Microphone. Tray → 🎙 Microphone can pin one too |
| Tray says pasted, but nothing appears | Accessibility is off (always after a rebuild) | Remove "Sidebrain" from Accessibility, add `/Applications/Sidebrain.app` again |
| Hold-to-talk does nothing | Accessibility off, or the key has another code | Grant Accessibility. Otherwise run `npm run keycodes`, press the key, set `app.dictateKeycode` |
| Laptop has no Page Up / Page Down / Home / End | | Use fn + ↑ / ↓ / ← / →, or set other keys (PERSONALIZE.md, section 2.6) |
| "Whisper model not found" | Model missing or wrong name | Step 5; check `ls models/` |
| "node not found" in the tray | The app can't see nvm/fnm's node | Set `app.nodePath` to the output of `which node`, rebuild |
| "Sidebrain.app doesn't know where the project is" | App built without `npm run build:app`, or the folder moved | `npm run build:app` again, or launch with `BRAIN_HOME=/path/to/folder` |
| App won't start after editing settings | JSON error in `config.local.json` (on purpose, it refuses to run half-configured) | Run the step 8 check; fix the line it names |
| Refine does nothing | No API key, or the call failed (raw text is pasted then) | Step 10 check; see `data/app.log` |
| The same phrase repeats in the transcript | A whisper loop on near-silent audio | Make sure the silence model is in `models/`; keep `whisper.prompt` short or empty. The last 10 recordings are kept: tray → Recent dictations |
| Meeting: "allow System Audio Recording" | Permission missing (macOS hangs instead of failing, so Sidebrain stops after a few seconds) | Grant it (step 12 table), start again. Re-check after each rebuild |
| Meeting summary failed | `claude -p` not logged in, wrong `models.subscription.bin`, or plan limit | Step 11 check. The transcript is kept: tray → 📝 Meetings → ↻ Make notes, or `node bin/brain.js meeting process <dir>` |
| Others' words show up twice in a meeting | Speakers instead of headphones (the mic hears the call) | Use headphones |
| "macOS audio not responding" | Core Audio is stuck (rare) | The person runs `sudo killall coreaudiod` (needs their password; macOS restarts it in ~2 s) |
| Read aloud: "Kokoro model missing" / "uv not found" | Step 5 or step 3 not done | Download the two Kokoro files; `brew install uv` |
| Read aloud is slow the first time | uv is building the Python environment | Wait; later runs start in seconds |
| English tutor: "no meeting with English" | No meeting where the person said 40+ English words | Record one (step 13), or lower `english.minWords` |
| Auto-record never starts in a Meet call | Off by default, or Chrome can't be read | Tray → "Auto-record Google Meet" on; allow Automation → Chrome. If Chrome was updated while open, restart Chrome |

Logs: `tail -f data/app.log` while testing. To see startup errors, run the app binary from a
terminal: `/Applications/Sidebrain.app/Contents/MacOS/Sidebrain` (quit the menu bar copy first).
