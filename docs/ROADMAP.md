# Roadmap

Status legend: ✅ done · 🚧 in progress · ⬜ not started

## Shipped — v1.0.0, dictation only

- ✅ Hold-to-talk hotkey (**Right ⌥**) → record → whisper → paste at the cursor, in any app
- ✅ Language pinned per dictation, cycled live (**⌥ + Page Up**) — no mid-clip pt↔en flips
- ✅ Refine pass (Claude): grammar, filler removal, and the owner's writing voice, toggled live
      (**⌥ + Page Down**); no API key → the raw transcript is pasted
- ✅ Tray title shows live state (`🧠🇺🇸✨`); feedback is tray-only (D18)
- ✅ Dictation history: last N recordings + transcripts under `data/dictation-raw/`; tray submenu
      re-copies any of them, "Open recordings folder" reveals the WAVs
- ✅ Minimum hold time so an accidental key tap never transcribes
- ✅ Cost ledger in `data/usage.jsonl` + `brain cost`
- ✅ Packaged `Sidebrain.app` (launch at login, unsigned), startup PATH fix (D19)
- ✅ Hermetic `node --test` suite (18 tests) + pre-push gate (D22)
- ✅ **v1.0.0 scope cut** — note capture, labeling, summaries, Q&A, retrieval, reminders, SQLite and
      Ollama all removed (D24)

## Shipped — meeting notes (D35)

- ✅ Tray "📞 Start meeting": mic + system audio as two tracks (Swift Core Audio tap, no driver)
- ✅ `brain meeting record | process`: local whisper per track → transcript by time, "Eu" / "Outros"
- ✅ Summary (decisions, my action items, open questions) through the Claude subscription (`claude -p`)

## Shipped — learning + live preview (D47–D51)

- ✅ "Fix last dictation" window → corrections log + one-click dictionary entries (D47)
- ✅ 90-day text log of every dictation (D47)
- ✅ Live preview overlay while the key is held, small second whisper model (D48)
- ✅ Doubt list: words whisper scored < 50% (D49)
- ✅ "Names only" refine mode, swaps checked in code (D50)
- ✅ `brain learn`: daily suggestions, approved in the tray (D51)

## Ideas (nothing committed)

- Meetings: **auto-record Slack huddles** (plan below)
- Meetings: transcribe in chunks during the call so notes are ready seconds after stop
- Meetings: auto-stop after long silence on both tracks
- Meetings: refine backend "subscription" for dictation, if ~5 s per refine is ever acceptable

- Paste sooner on long dictations: commit stable sentences during a lock, transcribe only the tail on stop
- A "redo last with refine" tray action (re-run the kept WAV through the other setting)
- Per-app profiles (e.g. always refine in Slack, never in the terminal)
- Push-to-talk from a second device / foot pedal
- Revisit Parakeet v3 for latency if whisper turbo ever feels slow (needs a non-Node sidecar — D23)

## Plan — auto-record Slack huddles (not built)

Same shape as Meet (D39): a pure "in a call?" sample per poll → `MeetAuto` debounce → start/stop.

- **Signal:** Slack (`com.tinyspeck.slackmacgap`, or a `/Slack.app/` helper path) is in
  `systap --mic-users`. Slack only opens the mic for huddles and voice/video clips, so no
  AppleScript and no new permission are needed.
- **Clips vs huddles:** a clip also opens the mic. Use a longer `startAfterMs` for Slack
  (`meeting.auto.huddle.startAfterMs`, ~20 s) so a short clip never records.
- **Code:** `chromeUsingMic` → `callSource(users, tabs)` returning `"meet" | "huddle" | null`;
  `pollMeet` passes `inCall = source != null`, and the status line / log say which one.
  Config: `meeting.auto.huddle.enabled` (off in shared config, on in `config.local.json`).
  Tray toggle stays one "Auto-record calls" switch, or a second one if both are wanted apart.
- **To check in a real huddle before building** (log `mic users` while in one):
  1. Does Slack report itself, or only a helper with no bundle id (match by path then)?
  2. Muted in a huddle: does Slack keep the mic open? If it releases it, the call "ends"
     after `stopAfterMs`. Fix then: a longer `stopAfterMs` for huddles, or the window title
     (System Events, `name of every window of process "Slack"` — check whether it says huddle).
  3. Does the meeting summary need "huddle" vs "Meet" in its frontmatter? Probably no.
- **Tests:** `callSource` cases (Slack only, Chrome+Meet, both, neither), and a replay of a
  short clip (no start) and a huddle with a mute gap.
