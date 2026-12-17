# Everyday use and upkeep

How to use Sidebrain once it is installed, keep it up to date, and find out what went wrong.
To **install** it, follow [`INSTALL.md`](INSTALL.md). Every setting is in
[`PERSONALIZE.md`](PERSONALIZE.md).

---

## The menu bar

The Sidebrain icon in the menu bar shows the state: the lead icon changes while you hold the key
(waveform), while it works (hourglass) and when the text is pasted (check mark). Next to it are the
language (globe = auto, or `PT` / `EN`…) and the refine mode (pencil = off, `Aa` = names only,
sparkles = full). A phone icon shows while a meeting is recording.

Click it for everything else:

| Menu item | What it does |
|---|---|
| ⌨️ Recent dictations | The last 10 dictations; click one to copy it again. "Open recordings folder" shows the audio. |
| ✏️ Fix last dictation… | Correct a dictation; the word changes are offered for your dictionary. |
| 💡 Review suggestions | Dictionary suggestions from `brain learn` (needs an API key), to approve or reject. |
| ↻ Paste last dictation in … | Redo the last dictation in the other language. |
| 🎙 Microphone | Automatic (your `app.device` when plugged in, else the built-in mic) or pin one. |
| Dictation language / Refine | Same as the hotkeys. |
| While recording show | Live text, waveform, pulse, or nothing. |
| 📞 Start meeting recording / ■ Stop meeting | Meeting notes by hand. |
| Auto-record Google Meet | Start and stop by itself on Meet calls in Chrome (off by default). |
| 📝 Meetings | Open past notes; "↻ Make notes" redoes the newest if its summary failed. |
| Open notes when ready | Open `summary.md` when a meeting's notes are done, or just keep them. |
| 🔊 Read aloud… / Read clipboard | A text box to read, or read what you copied. |
| 🔊 Portuguese voice | Kokoro or your own voice. |
| 🗣 Review my English | English tutor: last meeting, last week, or the overview. |
| Edit dictionary… | Opens `dictionary.json`. |

## Keys

| Key | Action |
|---|---|
| Hold **Right ⌥** | record → transcribe → paste at the cursor |
| Double-tap **Right ⌥** | hands-free; tap to stop, **Esc** to cancel |
| **Right ⌥ + Page Up** | cycle the language |
| **Right ⌥ + Page Down** | cycle refine: off → names only → full |
| **Right ⌥ + Home** | fix the last dictation |
| **Right ⌥ + End** | read the clipboard aloud; again = pause / resume |

Laptops: fn + ↑ / ↓ / ← / → for Page Up / Page Down / Home / End. To change keys, see
PERSONALIZE.md, section 2.6.

## Command line

Run from this folder with `node bin/brain.js …`, or `brain …` after `npm link`.

| Command | What it does |
|---|---|
| `brain dictate [-f file] [-l pt\|en\|auto] [--enhance\|--names]` | Record (Enter stops) or read a file → transcribe → print the text |
| `brain devices` | List microphones (for `app.device`) |
| `brain cost [--since today\|week\|all]` | What the Claude calls cost (from `data/usage.jsonl`) |
| `brain learn` · `brain learn list\|apply <ids\|all>\|reject <ids\|all>` | Dictionary suggestions from your recent dictations |
| `brain meeting record` | Record a meeting until Enter, then transcribe and summarize |
| `brain meeting process data/meetings/<id> [--retranscribe] [--no-summary]` | Redo a meeting's notes |
| `brain meeting export` | Copy every summary to `meeting.exportDir` |
| `brain speak [text] [-f file] [-o out.wav] [-l pt\|en] [--voice own\|kokoro]` | Read text aloud |
| `brain english review [--last\|--since week\|--all] [--open]` | English tutor over your meetings |
| `brain english report --open` | The tutor overview |
| `npm run keycodes` | Show the code of any key you press |
| `npm run tray:preview` | Draw every menu bar state into `data/tray-preview.png` |

## Where your things are

Everything personal stays in this folder and is gitignored:

| Path | What |
|---|---|
| `config.local.json` | your settings |
| `dictionary.json` | your names and fixes |
| `.env` | your API key |
| `data/dictation-raw/` | the last 10 dictations (audio + text) |
| `data/dictation-log.jsonl` | 90 days of dictation text (for `brain learn`) |
| `data/meetings/<date-time>/` | each meeting: `me.wav`, `others.wav`, `transcript.md`, `summary.md`, `english/` |
| `data/english/` | the tutor overview and your progress |
| `data/usage.jsonl` | cost ledger |
| `data/app.log` | the app log |
| `models/` | downloaded models and your voice sample |

Meetings are large (about 2 MB per minute per track). Delete old folders in `data/meetings/` when
you don't need them.

## Updating

```bash
git pull
npm install
npm test
npm run build:systap && npm run build:trayicons
npm run build:app
ditto dist/mac-arm64/Sidebrain.app /Applications/Sidebrain.app
```

Quit Sidebrain from its menu first, then open the new app. **Grant Accessibility again** (remove the
old "Sidebrain" entry, add the new app); check System Audio Recording too. Your local files are never
touched by a pull. Coming from the older `brain.app`? Follow
[`INSTALL.md`, step 12a](INSTALL.md#12a-upgrading-from-the-older-brainapp-only-if-one-is-installed) once. A new setting shows up in `config.json` with a `_note`; override it in
`config.local.json` if you want something else.

## Logs and debugging

- `tail -f data/app.log` — every dictation, meeting and error.
- Startup problems: quit Sidebrain, then run `/Applications/Sidebrain.app/Contents/MacOS/Sidebrain` in a
  terminal to see its output.
- `npm run app` runs the app from the source without building (quit the installed one first,
  they share the hotkey and ports).
- The CLI commands above print their errors directly.

Common problems and fixes: [`INSTALL.md` → Troubleshooting](INSTALL.md#troubleshooting).

## Uninstall

1. Sidebrain menu → Quit Sidebrain. Delete `/Applications/Sidebrain.app`.
2. System Settings → General → Login Items: remove Sidebrain if listed.
3. System Settings → Privacy & Security: remove Sidebrain from Microphone, Accessibility, Screen &
   System Audio Recording and Automation.
4. Delete this folder (your data is inside it: copy `data/meetings/` first if you want to keep notes).
5. Optional caches: `~/.cache/huggingface` (voice and phoneme models) and `~/.cache/uv`.
