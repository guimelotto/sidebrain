# Settings reference — make Sidebrain yours

Every personal setting in one place: what it does, its default, and how to find your value.
To **install** Sidebrain, follow [`INSTALL.md`](INSTALL.md); it sends you here when it's time to fill
in your settings.

> **Agent:** personal values go in `config.local.json`, `dictionary.json` or `.env` — never in
> `config.json` or the code. Ask the person for anything you can't find out with a command.

---

## 1. How personal settings work

Sidebrain reads its settings from two files and merges them:

| File | Who owns it | Committed to git? | What goes in it |
|---|---|---|---|
| `config.json` | everyone (shared) | **yes** | safe defaults: timings, models, pricing, notes |
| `config.local.json` | **you** | **no** (gitignored) | your mic, name, languages, voice prompt, paths, logins |
| `config.local.example.json` | everyone | yes | a template for `config.local.json` |
| `dictionary.json` | **you** | **no** (gitignored) | names and words whisper gets wrong for you |
| `dictionary.example.json` | everyone | yes | a template for `dictionary.json` |
| `.env` | **you** | **no** (gitignored) | `ANTHROPIC_API_KEY` (optional) |
| `data/` | **you** | **no** (gitignored) | recordings, meetings, logs, cost ledger, tray choices |
| `models/` | **you** | **no** (gitignored) | model files (downloaded), your voice sample |

**Merge rules** (`src/config.js`, `mergeConfig`): `config.local.json` is laid on top of
`config.json`. Objects merge key by key, so you only list what you change. Arrays and plain
values **replace** (they don't add). `null` in your local file wins too. A broken
`config.local.json` stops the app with a JSON error on purpose, so it never runs half-configured.

**Why:** you can `git pull` new versions and your settings never conflict, and nobody's paths,
names or keys end up in the shared repo (decision D41 in `docs/DECISIONS.md`).

---

## 2. Settings in `config.local.json`

List only what you change; everything else comes from `config.json`. Start from
`config.local.example.json`. The `_note` fields in `config.json` explain the less common keys.

### 2.1 Microphone — `app.device`

| | |
|---|---|
| What | The mic you prefer when it's plugged in (desk mic, headset). |
| Find it | `node bin/brain.js devices` → copy the name, put `:` in front. Example: `":MacBook Pro Microphone"`, `":USB Desk Mic"`. |
| Default (`null`) | No preferred mic: Sidebrain uses the built-in mic. |
| Notes | Always use the **name**, never an index like `:0` (indexes shift when you plug things in). When the preferred mic is unplugged, Sidebrain falls back to the built-in mic and checks again every 10 s. You can also pin a mic from the tray menu 🎙 Microphone (saved in `data/mic.json`, not in config). |

### 2.2 Languages — `dictate.languages`, `dictate.defaultLanguage`

| | |
|---|---|
| What | The languages you dictate in. whisper detects which one you spoke, then is **forced** to pick from this list, so it never flips to a third language mid-sentence. |
| Values | whisper language codes: `en`, `pt`, `es`, `fr`, `de`, `it`, … The **first** one is the fallback. |
| Default | `["pt", "en"]`, `defaultLanguage: "auto"`. |
| Examples | English only: `"languages": ["en"], "defaultLanguage": "en"`. Spanish + English: `"languages": ["es", "en"]`. |
| Notes | `defaultLanguage` is `"auto"` or one of the list. The tray hotkey cycles 🌐 auto → each language. The menu bar shows a globe for auto and the language code as text (`PT`, `ES`, …) when pinned; change the text with `"app": { "trayIcons": { "es": "SP" } }`. Other `app.trayIcons` keys swap a menu bar SF Symbol — see `_trayIconsNote` in `config.json` (D60). |

### 2.3 Your writing voice — `dictate.enhancePrompt`

| | |
|---|---|
| What | The instructions Claude follows when the **refine pass** is on (it rewrites the raw transcript: grammar, filler words, tone). |
| Default | A neutral prompt in `config.json`: fix grammar, drop filler, keep meaning. |
| How to write yours | Start from the shared prompt. Add: your name ("in Sam's natural writing voice"), style rules (lowercase? contractions? no em-dash?), and names you say often (teammates, products, company) so Claude spells them right. Keep `{language}` — Sidebrain replaces it with "English"/"Portuguese". End with "Output ONLY the rewritten text…" so Claude doesn't add comments. |
| Agent | **Ask the user** how they write. Good questions: "Paste 3–5 messages you wrote in Slack", "Any words or names you want spelled a certain way?", "Formal or casual?". Build the prompt from their answers. Don't invent their style. |
| Also | `dictate.defaultEnhance: true` turns refine on at startup (default off). Needs `ANTHROPIC_API_KEY` (section 4). |

### 2.4 Meetings — `meeting.*`

| Key | What | Default | Set it to |
|---|---|---|---|
| `owner` | Your name, used in the summary ("notes for Sam", "my action items") | `null` → "the user" | your first name |
| `labels` | How each track is labeled in `transcript.md` | `{ "me": "Eu", "others": "Outros" }` (Portuguese) | English speakers: `{ "me": "Me", "others": "Others" }` |
| `summaryLanguage` | Language of `summary.md` | `"auto"` = language whoever spoke most | pin `"en"` or `"pt"` |
| `summaryBackend` | Who writes the summary | `"subscription"` = your Claude plan via `claude -p` | `"api"` to use `ANTHROPIC_API_KEY` instead |
| `summaryModel` | Model for the summary | Opus | any Claude model your plan or key allows |
| `exportDir` | Also copy each summary here as `<id>.md` (for notes apps, other tools) | `null` = off | e.g. `"~/Documents/meeting-notes"` (`~/` works). The folder is created if missing. |
| `auto.enabled` | Start recording when a Google Meet call is detected in Chrome | **`false`** | `true` only if you want it — see the warning below |
| `maxMinutes` | Auto-stop a forgotten recording | `180` | — |
| `summaryPrompt` | Replace the built-in summary prompt | `""` = built-in (in `src/meeting.js`) | leave empty unless you need a different format |

> **⚠️ Recording consent.** Meeting notes record **other people's voices**. Some places and some
> companies require everyone on the call to agree first. Check your company's policy. That's why
> `auto.enabled` is off by default in the shared config. Turn it on for yourself only on purpose.

### 2.5 Claude Code login — `models.subscription.*`

Only needed when `meeting.summaryBackend` is `"subscription"` (the default).

| Key | What | Find it |
|---|---|---|
| `bin` | Path to the `claude` program | `type -a claude`. If it says "shell function" or "alias", look for the real file: `ls ~/.local/bin/claude /opt/homebrew/bin/claude 2>/dev/null`. The packaged app doesn't load your shell aliases, so prefer a full path (`~/` works). Default `"claude"`. |
| `configDir` | Which Claude Code login to use (sets `CLAUDE_CONFIG_DIR`) | Leave `null` for the normal `~/.claude`. Only set it if you run more than one Claude Code account (e.g. `"~/.claude-work"`). |
| `model` | Model alias for `claude -p` | default `"sonnet"` (summaries use `meeting.summaryModel`) |

Check: `claude -p "say hi"` (or `<bin> -p "say hi"`) prints an answer without asking you to log in.
Sidebrain strips API keys and gateway env from this call on purpose, so it always uses the plan login.

### 2.6 Hotkeys — `app.*Keycode`

Defaults: **hold Right ⌥** to dictate. Holding **Right ⌥** (the toggle modifier) plus **Page Up**
cycles the language, **Page Down** cycles refine, **Home** opens "Fix last dictation" and **End**
reads the clipboard aloud. Laptop keyboards: fn + ↑ / ↓ / ← / →. You may want other keys.

| Key | What |
|---|---|
| `dictateKeycode` | Hold-to-talk key. `null` = Right ⌥ |
| `toggleModifierKeycode` | Key held for the toggles. `3640` = Right ⌥; `null` = Left ⌥ |
| `langToggleKeycode` / `enhanceToggleKeycode` | `null` = Page Up / Page Down |
| `fixKeycode` / `readKeycode` | `null` = Home / End |
| `toggleModifierEnabled` | `false` = toggle keys work alone (good for spare keys like F13–F19 or numpad) |

Find any key's code: `npm run keycodes`, press the key, read the number. Avoid keys macOS
takes over (screenshot, Mission Control, calculator).

### 2.7 Node path — `app.nodePath`

The packaged app finds `node` through your login shell. That fails with some nvm/fnm/asdf setups.
If the tray shows **"node not found"**, set `"app": { "nodePath": "<output of: which node>" }`.

### 2.8 Other things you may tweak

| Key | What | Default |
|---|---|---|
| `app.sounds.enabled`, `app.sounds.volume` | Start/stop sound cues | on, 0.25 |
| `app.liveMic` | Always-open mic so the first word isn't cut (shows the orange mic dot all the time) | `true` |
| `app.minHoldMs` | Shorter key holds are ignored as accidents | `1000` |
| `dictate.keepAudio`, `dictate.historyLimit` | Keep the last N dictations (audio + text) in `data/dictation-raw/` | on, 10 |
| `whisper.server` | Keep whisper loaded in memory for faster dictation | `true` |
| `models.cloud.model` | Model for the refine pass | `claude-haiku-4-5` (fastest) |

### 2.9 Read aloud — `tts.*`

| Key | What | Default |
|---|---|---|
| `voices` | Kokoro voice per language. pt-BR: `pf_dora`, `pm_alex`, `pm_santa`; en: `af_heart`, `af_bella`, `am_michael`, `bf_emma`… | `{ "pt": "pf_dora", "en": "af_heart" }` |
| `clone` | Portuguese in your own voice: `audio` (15–20 s WAV of you, 24 kHz mono) and `text` (its exact words). `null` turns it off | `models/voice-pt.wav` + `models/voice-pt.txt`; missing files = Kokoro |
| `idleMinutes` | Stop the voice server after this long unused (frees ~400 MB–2 GB) | `10` |
| `uv` | Path to `uv`, if the app can't find it | `"uv"` |

Which Portuguese voice is used is a tray choice (🔊 Portuguese voice), saved in `data/tts.json`.

### 2.10 English tutor — `english.*`

| Key | What | Default |
|---|---|---|
| `nativeLanguage` | Your first language, told to the reviewer. The habit list and pronunciation checks are tuned for Brazilian Portuguese speakers; other languages get grammar corrections with less fitting habit labels | `"Brazilian Portuguese"` |
| `explainLanguage` | Language of the explanations in the report | `"auto"` = your first non-English `dictate.languages` entry |
| `backend` | `"subscription"` (Claude plan via `claude -p`, like meeting summaries) or `"api"` (API key) | `"subscription"` |
| `minWords` | Skip meetings where you said fewer English words | `40` |
| `pronunciation.enabled` | The local pronunciation check (experimental, ~1.3 GB model on first use) | `true` |
| `autoAfterMeeting` | Review each meeting right after its summary | `false` (on demand from the tray) |

### 2.11 App bundle id — `app.appId`

| | |
|---|---|
| What | The macOS bundle id that `npm run build:app` gives `Sidebrain.app`. macOS ties the Microphone, Accessibility, System Audio Recording and Automation permissions to it. |
| Default | `"app.sidebrain.local"` |
| When to set it | Only if you already have an app built with another id (an older `brain.app` or `Sidebrain.app`) and want to keep its permissions: `defaults read /Applications/<app>/Contents/Info.plist CFBundleIdentifier` shows it. See INSTALL.md, step 12a. Changing it later means granting the permissions again. |

### Example — a finished `config.local.json`

```json
{
  "app": { "device": ":USB Desk Mic" },
  "dictate": {
    "languages": ["en", "es"],
    "defaultLanguage": "auto",
    "enhancePrompt": "Rewrite the user's dictated {language} text in Sam's natural writing voice. ... Output ONLY the rewritten text, with no quotes, labels, greetings, sign-offs, emoji, or commentary."
  },
  "meeting": {
    "owner": "Sam",
    "labels": { "me": "Me", "others": "Others" },
    "summaryLanguage": "en",
    "exportDir": "~/Documents/meeting-notes"
  },
  "models": { "subscription": { "bin": "~/.local/bin/claude" } }
}
```

Check that it loads and merges as you expect with the command in [`INSTALL.md`](INSTALL.md), step 8.

---

## 3. Personal dictionary — `dictionary.json`

Fixes names and words whisper gets wrong (your teammates, products, jargon). It runs on every
transcript, before and after the refine pass, and costs nothing.

```bash
cp dictionary.example.json dictionary.json   # or tray → "Edit dictionary…" does this for you
```

- `words`: the exact spelling you want. A match that only differs in case is fixed
  (`github` → `GitHub`). All-lowercase words (`deploy`) are only hints for the refine pass.
- `replace`: what whisper writes → what it should be (`"digital ocean": "DigitalOcean"`).
  Whole words only. Case doesn't matter on the left.
- A broken file is ignored (no crash), so check it: `node -e 'JSON.parse(require("fs").readFileSync("dictionary.json","utf8"))'`.

**Agent:** ask the user for names they say a lot (teammates, clients, products, tools). Add them
to `words`. Add a `replace` entry only after you've seen whisper get one wrong (look in
`data/dictation-raw/history.json`).

---

## 4. API key (optional) — `.env`

```bash
cp .env.example .env
# then put the key in: ANTHROPIC_API_KEY=sk-ant-...
```

Only needed for the **refine pass**, `brain learn` (dictionary suggestions), and `summaryBackend` / `english.backend` set to `"api"`. Without it,
dictation still works and pastes the raw whisper text. Get a key at console.anthropic.com.
Use your **own** key; usage and cost are logged in `data/usage.jsonl` (`brain cost`).

**Agent:** never print the key, never copy it into another file, never commit `.env`.

---

## Prompt to give your agent

> Follow `docs/INSTALL.md` and set up Sidebrain for me. Put all my personal settings in
> `config.local.json` and `dictionary.json` — don't edit `config.json` or the code. Ask me
> instead of guessing.
