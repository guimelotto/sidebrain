// brain — menubar (tray) app. One hold-to-talk hotkey, driven through the tested CLI:
//   • Right ⌥ (hold) → dictation (`brain dictate --file <wav> --json` → paste at the cursor)
//   • Right ⌥ double-tap → locked (hands-free) recording; one tap stops it, Esc cancels (D31)
// Two toggles (held modifier + a key, so they don't hijack bare Page Up/Down):
//   • Left ⌥ + Page Up   → cycle dictation language (config.dictate.languages)
//   • Left ⌥ + Page Down → toggle refine (Claude tone/grammar pass) on/off
// The tray title reflects current settings at a glance: 🧠 <flag> <refine>. The heavy
// lifting stays in the tested CLI; this process does hotkeys, tray, recording, paste, feedback.
// Feedback is tray-only (icon flash + menu) plus quiet start/lock/stop sound cues (D32) —
// no OS notifications.
// Pastes run through ../src/paste-queue.js: a transcript waits until the dictate key is up
// and nothing is still transcribing, so ⌘V can never arrive as ⌥⌘V (which pastes nothing)
// and a hold that split in two pastes as one block instead of only its tail. See D25.
// Meeting notes (D35): tray "📞 Start meeting" records the mic + the Mac's sound as two tracks
// (../src/meeting-recorder.js); stop → `brain meeting process <dir> --json` transcribes them
// and writes the summary; "📝 Meetings" opens past notes. Dictation keeps working meanwhile.
// The tray also keeps the last N dictations (audio + transcript, via ../src/dictation-history.js):
// a "Recent dictations" submenu re-copies any of them to the clipboard, and "Open recordings
// folder" reveals the retained WAVs — so a bad transcription is recoverable, not lost.
import "./bootstrap.js"; // sets BRAIN_HOME before ../src modules evaluate
import { app, Tray, Menu, nativeImage, shell, systemPreferences, clipboard, powerMonitor, Notification } from "electron";
import { uIOhook, UiohookKey } from "uiohook-napi";
import { execFile, execFileSync } from "node:child_process";
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createPreviewServer, createWhisperServer, listAudioDevices, LiveMic, startRecording } from "../src/capture.js";
import { pcmLevel, PreviewLoop, previewText, transcribePreview } from "../src/preview.js";
import { createOverlay, hideOverlay, overlayLevel, showOverlay } from "./overlay.js";
import { initReadAloud, openReader, ownVoiceAvailable, ptVoice, readAloudInstalled, setPtVoice, readingText, readText, stopReadAloudServer, togglePause } from "./read-aloud.js";
import { ensureDictionary } from "../src/dictionary.js";
import { openFixWindow } from "./fix-window.js";
import { openLearnWindow } from "./learn-window.js";
import { newSinceLastRun, pendingSuggestions, readLearnState } from "../src/learn.js";
import { pickDevice, readMicChoice, specToName, writeMicChoice } from "../src/mic-devices.js";
import { config, ROOT } from "../src/config.js";
import {
  dictationWavPath,
  recentDictations,
  recordingsDir,
  saveDictation,
  updateDictation,
} from "../src/dictation-history.js";
import { PasteQueue } from "../src/paste-queue.js";
import { FALLBACK_EMOJI, TRAY_REQUEST, TrayIconCache, emojiTitle, renderTrayGlyphs, slotGroups, trayIconItems, traySlots } from "../src/tray-icons.js";
import { HoldLock } from "../src/hold-lock.js";
import { MeetingRecorder } from "../src/meeting-recorder.js";
import { newMeetingDir, recentMeetings } from "../src/meeting.js";
import { chromeTabUrls, chromeUsingMic, listMicUsers, MeetAuto, inCallFrom, tooSoonAfterStop, idleRecordingWarning } from "../src/meet-auto.js";

app.setName("Sidebrain");

const CLI = join(ROOT, "bin", "brain.js");
const LOG = join(config.paths.data, "app.log");
const appCfg = config.app || {};
const pick = (v, fallback) => (v != null ? v : fallback);
const DICTATE_KEY = pick(appCfg.dictateKeycode, UiohookKey.AltRight); // Right ⌥ → dictate
const TOGGLE_MOD = pick(appCfg.toggleModifierKeycode, UiohookKey.Alt); // Left ⌥ → toggle modifier
const TOGGLE_MOD_ENABLED = appCfg.toggleModifierEnabled !== false; // false → toggle keys fire bare
const LANG_KEY = pick(appCfg.langToggleKeycode, UiohookKey.PageUp);
const ENH_KEY = pick(appCfg.enhanceToggleKeycode, UiohookKey.PageDown);
const FIX_KEY = pick(appCfg.fixKeycode, UiohookKey.Home); // toggle modifier + Home → Fix last dictation (D47)
const READ_KEY = pick(appCfg.readKeycode, UiohookKey.End); // toggle modifier + End → read the clipboard aloud (D57)
const DEVICE = appCfg.device || ":0"; // preferred mic; see ../src/mic-devices.js for fallback
const PREFERRED_MIC = specToName(DEVICE);
// How often to re-check which mics are connected (plug/unplug the desk mic → switch).
const DEVICE_POLL_MS = pick(appCfg.devicePollMs, 10000);
const MIN_HOLD_MS = pick(appCfg.minHoldMs, 400); // shorter holds = accidental tap, ignored
const KEYLOG = process.env.BRAIN_KEYLOG === "1";
// A re-press this soon after a release is the dictate key dropping mid-sentence,
// not a deliberate second dictation. Logged so the cause stays visible in app.log.
const DROPPED_KEY_MS = pick(appCfg.droppedKeyMs, 700);
// Last resort: if a keyup is ever missed, queued text would sit forever. Paste it.
const PENDING_MAX_MS = pick(appCfg.pendingMaxMs, 20000);
// Always-open mic with pre-roll (D26): a fresh ffmpeg per press lost the first
// ~0.3–3 s of speech. false = old spawn-per-press recorder (mic only on while held).
const LIVE_MIC = appCfg.liveMic !== false;
const PRE_ROLL_MS = pick(appCfg.preRollMs, 1000);
const TAIL_MS = pick(appCfg.tailMs, 300);
// Lock recording (D31, ../src/hold-lock.js): double-tap Right ⌥ → recording stays on
// with the key up; one tap stops it. A tap is a press ≤ doubleTapMaxPressMs, and the
// second press must follow within doubleTapGapMs — a D25 dropped key ends a LONG hold,
// so it never qualifies.
const LOCK_ENABLED = appCfg.lockEnabled !== false;
const DOUBLE_TAP_MAX_PRESS_MS = pick(appCfg.doubleTapMaxPressMs, 250);
const DOUBLE_TAP_GAP_MS = pick(appCfg.doubleTapGapMs, 350);
const LOCK_MAX_MS = pick(appCfg.lockMaxMs, 300000); // safety: a forgotten lock stops itself
const ESC_CANCELS = appCfg.escCancels !== false; // Esc drops the recording, nothing pasted
// Sound cues (D32): quiet system sounds via afplay, fire-and-forget.
const soundCfg = appCfg.sounds || {};
const SOUND_VOLUME = pick(soundCfg.volume, 0.25);
const SOUND = {
  start: pick(soundCfg.start, "Tink"),
  lock: pick(soundCfg.lock, "Morse"),
  stop: pick(soundCfg.stop, "Pop"),
  cancel: pick(soundCfg.cancel, "Basso"),
};
const SOUNDS_STATE = join(config.paths.data, "sounds.json"); // tray toggle survives restarts
const meetingCfg = config.meeting || {};
const SYSTAP_BIN = join(ROOT, meetingCfg.systapBin || "native/build/systap");
const MEETING_MAX_MS = pick(meetingCfg.maxMinutes, 180) * 60000; // a forgotten recording stops itself
const autoCfg = meetingCfg.auto || {};
const AUTO_STATE = join(config.paths.data, "meeting-auto.json"); // tray toggle survives restarts
const OPEN_STATE = join(config.paths.data, "meeting-open.json"); // "open notes when ready" toggle (D55)
// Live preview (D48): a small second whisper-server transcribes while the key is held.
const previewCfg = (config.whisper && config.whisper.preview) || {};
const PREVIEW_STATE = join(config.paths.data, "preview.json"); // tray toggle survives restarts

// Menu bar title = monochrome SF Symbols drawn by native/build/trayicons (D60).
// app.trayIcons overrides a slot's symbol (or a language's text); the emoji title
// stays as the fallback when the helper isn't built or fails.
const TRAYICONS_BIN = join(ROOT, "native/build/trayicons");
const TRAY_ICONS = appCfg.trayIcons || {};

const dictateCfg = config.dictate || {};
const LANGS =
  Array.isArray(dictateCfg.languages) && dictateCfg.languages.length ? dictateCfg.languages : ["pt", "en"];
// The language toggle cycles auto → each pinned language. "auto" = whisper detects,
// clamps to LANGS, then transcribes pinned to it (D29).
const LANG_CYCLE = ["auto", ...LANGS];

let tray;
let rec = null; // active recorder controller
let liveMic = null; // always-open mic stream (D26), null when app.liveMic=false
let whisperServer = null; // warm whisper-server on 127.0.0.1 (D28); the CLI falls back without it
let previewServer = null; // small preview model on 127.0.0.1 (D48), null when off / model missing
// What the overlay shows while recording: "text" (live preview words), "wave" (mic
// level only — no second model, nothing that changes its mind), "pulse" (one small
// circle that swells with the voice) or "off".
const OVERLAY_MODES = ["text", "wave", "pulse", "off"];
const OVERLAY_LABEL = { text: "Live text 👀", wave: "Waveform 〰️", pulse: "Pulse ●", off: "Nothing" };
let overlayMode = previewCfg.enabled === false ? "off" : "text"; // replaced by data/preview.json at startup
let waveTimer = null;
let pulseRainbow = false; // pulse colors: false = white, true = rainbow (D54); in data/preview.json
let previewLoop = null;
let previewShown = ""; // text on the overlay for the current hold ("" = overlay hidden)
let overlayHideTimer = null;
// Which hold owns the preview. A double-tap's first tap finishes (300 ms tail, then
// dropped as too short) AFTER the lock has started; its cleanup must not end the
// lock's preview, so every cleanup names the hold it belongs to.
let previewHold = 0;
let micChoice = "auto"; // tray Microphone submenu: "auto" or a device name (D27)
let micDevices = []; // connected audio inputs, from the last poll
let micName = PREFERRED_MIC; // the device actually in use (null = none connected)
let recDir = null;
let recording = false;
let startedAt = 0;
let status = "Ready";
let recentDict = []; // cached last-N dictations for the "Recent dictations" submenu

// Live dictation settings (flipped by the toggle keys / menu).
let dictateLang = LANG_CYCLE.includes(dictateCfg.defaultLanguage) ? dictateCfg.defaultLanguage : LANG_CYCLE[0];
// Refine mode (D50): off = raw whisper · names = only misheard names/terms fixed · full = tone rewrite.
const REFINE_CYCLE = ["off", "names", "full"];
let refineMode = REFINE_CYCLE.includes(dictateCfg.defaultRefine)
  ? dictateCfg.defaultRefine
  : dictateCfg.defaultEnhance
    ? "full"
    : "off";
const REFINE_KEY = () => ({ off: "refineOff", names: "refineNames", full: "refineOn" })[refineMode];
const REFINE_LABEL = { off: "off ✏️", names: "names only 🔤", full: "full ✨" };
function refineArgs() {
  return refineMode === "full" ? ["--enhance"] : refineMode === "names" ? ["--names"] : [];
}
const heldKeys = new Set(); // keycodes currently down — lets us detect modifier+key combos
// Holds transcripts until the dictate key is up and nothing is still transcribing,
// so a paste can never fire as ⌥⌘V into the app — see ../src/paste-queue.js.
const queue = new PasteQueue();
let pendingTimer = null;
// Tap / hold / double-tap decisions for the dictate key — see ../src/hold-lock.js.
const holdLock = new HoldLock({
  maxTapMs: DOUBLE_TAP_MAX_PRESS_MS,
  doubleTapGapMs: DOUBLE_TAP_GAP_MS,
  enabled: LOCK_ENABLED,
});
let lockTimer = null; // LOCK_MAX_MS failsafe for a locked recording
let soundsOn = soundCfg.enabled !== false; // replaced by data/sounds.json at startup
// Meeting (D35): one recording at a time; processing runs in the CLI afterwards.
let meetingRec = null; // MeetingRecorder while recording
let meetingState = "idle"; // idle | starting | recording | stopping
let meetingsProcessing = 0; // CLI runs in flight (transcribe + summary)
let meetingTimer = null; // MEETING_MAX_MS failsafe
let recentMeets = []; // cached "📝 Meetings" submenu
// Meet auto-record (D39)
let autoOn = autoCfg.enabled !== false; // replaced by data/meeting-auto.json at startup
let autoPolling = false;
const meetAuto = new MeetAuto({
  startAfterMs: pick(autoCfg.startAfterMs, 6000),
  stopAfterMs: pick(autoCfg.stopAfterMs, 30000),
});
// D42: a Start this soon after a Stop is a double click on the same menu spot — ignored.
const RESTART_GUARD_MS = pick(meetingCfg.restartGuardMs, 5000);
// D42: warn when a recording has run this long with no Meet call seen (0 = off).
const IDLE_WARN_MS = pick(meetingCfg.idleWarnMinutes, 90) * 60000;
let lastMeetingStopAt = null;
let lastIdleWarnAt = null;

function log(msg) {
  try {
    appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    /* ignore */
  }
  console.log(msg);
}

// GUI-launched apps inherit a stripped PATH (no /opt/homebrew/bin, no nvm), so
// ffmpeg / whisper-cli / node aren't found. Pull the real PATH from a login shell
// once at startup and apply it to this process (and thus every child we spawn).
function fixPath() {
  try {
    const shell_ = process.env.SHELL || "/bin/zsh";
    // Markers around $PATH: interactive zsh (iTerm shell integration etc.) prints
    // escape codes to stdout, which would otherwise glue onto the first entry.
    const out = execFileSync(shell_, ["-ilc", 'printf "__BRAIN_PATH__%s__BRAIN_END__" "$PATH"'], {
      encoding: "utf8",
      timeout: 6000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const m = /__BRAIN_PATH__(.*?)__BRAIN_END__/s.exec(out || "");
    if (m && m[1].includes("/")) process.env.PATH = m[1].trim();
  } catch (e) {
    log("fixPath: shell PATH probe failed: " + e.message);
  }
  const parts = (process.env.PATH || "").split(":").filter(Boolean);
  for (const p of ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]) {
    if (!parts.includes(p)) parts.push(p);
  }
  process.env.PATH = parts.join(":");
}

let trayIcons = null; // TrayIconCache once the helper has drawn the glyphs; null = emoji title
const trayImages = new Map(); // slot keys → template nativeImage, built once per state
function setTray(slots) {
  if (!tray) return;
  if (!trayIcons) {
    tray.setTitle(emojiTitle(slots));
    return;
  }
  const id = slots.map((s) => s.key).join("|");
  let image = trayImages.get(id);
  if (!image) {
    const bmp = trayIcons.get(slots);
    image = nativeImage.createFromBitmap(Buffer.from(bmp.data), {
      width: bmp.width,
      height: bmp.height,
      scaleFactor: trayIcons.glyphs.scale,
    });
    image.setTemplateImage(true); // macOS tints it for light / dark menu bars
    trayImages.set(id, image);
  }
  tray.setImage(image);
}
// Draw the tray glyphs once (helper run, ~0.3 s); until then and on failure the title
// stays emoji.
async function loadTrayIcons() {
  try {
    const glyphs = await renderTrayGlyphs(TRAYICONS_BIN, { ...TRAY_REQUEST, items: trayIconItems(TRAY_ICONS, LANGS) });
    if (glyphs.missing.length) log(`tray icons: unknown symbol(s) ${glyphs.missing.join(", ")} — default used`);
    trayIcons = new TrayIconCache(glyphs, slotGroups(LANGS));
    if (tray) {
      tray.setTitle("");
      setTray(settingsGlyph());
    }
  } catch (e) {
    log(`tray icons unavailable (${e.message}) — emoji title (npm run build:trayicons)`);
  }
}
function flagEmoji() {
  return FALLBACK_EMOJI[dictateLang] || FALLBACK_EMOJI.auto;
}
function langFlag(code) {
  return FALLBACK_EMOJI[code] || FALLBACK_EMOJI.auto;
}
// Idle title = brain + current language flag + refine state, so the menubar always
// shows the active dictation settings.
// `lead` swaps only the brain slot (⌨️ recording, ⏳ processing), so the title keeps
// its width and still shows language + refine while you hold the key.
// The default lead follows the recording state, so a "back to idle" redraw that
// lands mid-recording (an earlier chunk finishing) keeps ⌨️ / 🔴 instead of 🧠.
// Slots are keys (src/tray-icons.js): brain, dictate, locked, processing, pasted, …
function restingLead() {
  if (!recording) return "brain";
  return holdLock.locked ? "locked" : "dictate";
}
// A meeting recording adds 📞 in front, so it's visible for the whole call.
function settingsGlyph(lead = restingLead()) {
  return traySlots({ meeting: meetingState === "recording", lead, lang: dictateLang, refine: REFINE_KEY() });
}
// Flashes only the brain slot too (✅ pasted, ⚠️ error, …), so all three emojis stay.
// Cancelled by a new recording/spinner, so it never overwrites their ⌨️ / ⏳; skipped
// while recording, so the ⌨️ / 🔴 recording glyph stays put (the menu status still updates).
let flashTimer = null;
function flashTray(glyph, ms = 2500) {
  clearFlash();
  if (recording) {
    setTray(settingsGlyph());
    return;
  }
  setTray(settingsGlyph(glyph));
  flashTimer = setTimeout(() => {
    flashTimer = null;
    setTray(settingsGlyph());
  }, ms);
}
function clearFlash() {
  if (flashTimer) {
    clearTimeout(flashTimer);
    flashTimer = null;
  }
}
function truncate(s, n = 44) {
  s = String(s);
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

// Processing animation (after key release, while transcribing/refining).
let spinTimer = null;
const SPIN = ["processing", "processingAlt"];
function startSpinner() {
  stopSpinner();
  clearFlash();
  let i = 0;
  setTray(settingsGlyph(SPIN[0]));
  // A new recording (split hold, lock) keeps its ⌨️ / 🔴 while the old chunk transcribes.
  spinTimer = setInterval(() => {
    i += 1;
    if (!recording) setTray(settingsGlyph(SPIN[i % SPIN.length]));
  }, 500);
}
function stopSpinner() {
  if (spinTimer) {
    clearInterval(spinTimer);
    spinTimer = null;
  }
}
function setStatus(s) {
  status = s;
  if (tray) tray.setContextMenu(buildMenu());
}

// --- sound cues (D32) -------------------------------------------------------------
// A name is a macOS system sound (/System/Library/Sounds/<name>.aiff) or a file path.
// afplay runs detached from the hotkey loop — a slow or missing player never delays a press.
function playCue(kind, delayMs = 0) {
  if (!soundsOn || !SOUND[kind]) return;
  const name = SOUND[kind];
  const file = name.includes("/") ? name : `/System/Library/Sounds/${name}.aiff`;
  const play = () =>
    execFile("afplay", ["-v", String(SOUND_VOLUME), file], (err) => {
      if (err) log(`sound cue (${kind}) failed: ${err.message}`);
    });
  if (delayMs > 0) setTimeout(play, delayMs);
  else play();
}
// The stop cue waits out the capture's tail (TAIL_MS keeps recording after release),
// so the "pop" never ends up in the recording it announces.
const STOP_CUE_DELAY_MS = TAIL_MS + 50;

function readSoundsOn() {
  try {
    const s = JSON.parse(readFileSync(SOUNDS_STATE, "utf8"));
    if (typeof s.enabled === "boolean") return s.enabled;
  } catch {
    /* no saved choice yet → config default */
  }
  return soundCfg.enabled !== false;
}

// data/preview.json: { mode }. Older files hold { enabled } from the on/off toggle.
function readOverlayMode() {
  try {
    const s = JSON.parse(readFileSync(PREVIEW_STATE, "utf8"));
    if (OVERLAY_MODES.includes(s.mode)) return s.mode;
    if (typeof s.enabled === "boolean") return s.enabled ? "text" : "off";
  } catch {
    /* no saved choice yet → config default */
  }
  return previewCfg.enabled === false ? "off" : "text";
}
function readPulseRainbow() {
  try {
    return JSON.parse(readFileSync(PREVIEW_STATE, "utf8")).rainbow === true;
  } catch {
    return false;
  }
}
function saveOverlayChoice() {
  try {
    writeFileSync(PREVIEW_STATE, JSON.stringify({ mode: overlayMode, rainbow: pulseRainbow }) + "\n");
    return true;
  } catch (e) {
    log("overlay choice save failed: " + e.message);
    return false;
  }
}
function togglePulseRainbow() {
  pulseRainbow = !pulseRainbow;
  saveOverlayChoice();
  log("pulse colors → " + (pulseRainbow ? "rainbow" : "white"));
  setStatus(`pulse colors: ${pulseRainbow ? "rainbow 🌈" : "white"}`);
  if (tray) tray.setContextMenu(buildMenu());
}
function setOverlayMode(mode) {
  overlayMode = mode;
  saveOverlayChoice();
  log("while recording show → " + mode);
  setStatus(`while recording: ${OVERLAY_LABEL[mode]}`);
  if (tray) tray.setContextMenu(buildMenu());
}
// "text" needs the preview model; without it the waveform stands in.
function effectiveOverlayMode() {
  if (overlayMode === "text" && !(previewLoop && previewServer && previewServer.ready)) return "wave";
  return overlayMode;
}

// Language for the preview: the pinned one, or "auto" = the small model detects it
// every round. Pinning a language you aren't speaking makes whisper translate (D48).
function previewLang() {
  return dictateLang;
}

let holdMode = "off"; // the overlay mode the current hold started with

function startPreview(controller) {
  previewHold++;
  stopWave();
  if (previewLoop) previewLoop.stop();
  holdMode = effectiveOverlayMode();
  if (holdMode === "off") return;
  if (!controller || typeof controller.peek !== "function") return (holdMode = "off"); // fresh-ffmpeg fallback: no live audio
  clearTimeout(overlayHideTimer);
  previewShown = "";
  if (holdMode === "wave" || holdMode === "pulse") {
    showOverlay("", { mode: holdMode, rainbow: pulseRainbow });
    waveTimer = setInterval(() => {
      const pcm = controller.tail(60);
      if (pcm) overlayLevel(pcmLevel(pcm));
    }, 40);
    return;
  }
  showOverlay(""); // at once: the bar says "listening…" before the first words come back
  previewLoop.start(() => controller.peek());
}

function stopWave() {
  clearInterval(waveTimer);
  waveTimer = null;
}

// Key released: stop previewing; keep the last line on screen, dimmed, until the
// real transcript is pasted (endPreview). A safety timer hides it regardless.
function settlePreview(hold = previewHold) {
  if (hold !== previewHold || holdMode === "off") return;
  if (holdMode === "wave" || holdMode === "pulse") {
    stopWave();
    showOverlay("", { state: "final", mode: holdMode, rainbow: pulseRainbow }); // frozen and dimmed until the paste
  } else {
    if (previewLoop) previewLoop.stop();
    if (!previewShown) return hideOverlay(); // released before any words came back
    showOverlay(previewShown, { state: "final" });
  }
  clearTimeout(overlayHideTimer);
  overlayHideTimer = setTimeout(() => endPreview(hold), 15000);
}

function endPreview(hold = previewHold) {
  if (hold !== previewHold) return; // a newer hold owns the preview now
  if (previewLoop) previewLoop.stop();
  stopWave();
  clearTimeout(overlayHideTimer);
  overlayHideTimer = null;
  previewShown = "";
  hideOverlay();
}

function toggleSounds() {
  soundsOn = !soundsOn;
  try {
    writeFileSync(SOUNDS_STATE, JSON.stringify({ enabled: soundsOn }) + "\n");
  } catch (e) {
    log("sounds choice save failed: " + e.message);
  }
  log("sounds → " + (soundsOn ? "on" : "off"));
  setStatus(`🔔 sounds ${soundsOn ? "on" : "off"}`);
  playCue("stop"); // audible confirmation when turning them on
}

function clearLockTimer() {
  if (lockTimer) {
    clearTimeout(lockTimer);
    lockTimer = null;
  }
}

// A locked recording nobody stopped: transcribe what's there instead of recording forever.
function armLockTimer() {
  clearLockTimer();
  lockTimer = setTimeout(() => {
    lockTimer = null;
    if (!recording || !holdLock.locked) return;
    log(`lock max duration (${LOCK_MAX_MS}ms) — stopping`);
    holdLock.reset();
    stopCapture();
    tryFlush();
  }, LOCK_MAX_MS);
}

function cleanup(dir) {
  if (dir) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

// Put text on the clipboard and paste it at the cursor (Cmd+V via System Events).
// Restores the previous clipboard shortly after, so dictation doesn't clobber it.
function pasteText(text) {
  const prev = clipboard.readText();
  clipboard.writeText(text);
  execFile(
    "osascript",
    ["-e", 'tell application "System Events" to keystroke "v" using command down'],
    (err) => {
      if (err) {
        log("paste failed: " + err.message);
        setStatus("⚠️ paste failed — grant Accessibility to Sidebrain");
      }
      setTimeout(() => {
        try {
          clipboard.writeText(prev);
        } catch {
          /* ignore */
        }
      }, 600);
    },
  );
}

// Paste the queued transcript(s) as one block and report it on the tray.
function deliver({ text, enhanced }) {
  if (!text) return;
  pasteText(text);
  log(`pasted (${dictateLang}${enhanced ? "+refine" : ""}): ${truncate(text)}`);
  setStatus(`⌨️ pasted${enhanced ? " ✨" : ""}: ${truncate(text)}`);
  flashTray("pasted");
}

function clearPendingWatchdog() {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
}

// Text is queued but the key is still down (or another chunk is transcribing).
// Normally the next keyup drains it; this only fires if uiohook drops a keyup,
// so a stuck key loses a paste position instead of losing the words entirely.
function armPendingWatchdog() {
  clearPendingWatchdog();
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    if (!queue.size) return;
    log(`pending paste watchdog: draining ${queue.size} chunk(s) after ${PENDING_MAX_MS}ms`);
    deliver(queue.take());
  }, PENDING_MAX_MS);
}

// Paste only when the dictate key is up AND nothing is still transcribing — a ⌘V
// sent while Right ⌥ is held arrives as ⌥⌘V and pastes nothing. Anything that piled
// up in the meantime (a hold that split in two) goes out as one block, in order.
function tryFlush() {
  if (!queue.ready()) {
    if (queue.size) armPendingWatchdog();
    return;
  }
  clearPendingWatchdog();
  deliver(queue.take());
}

// Reload the cached recent-dictation list from disk (cheap JSON read) so the tray
// submenu is current. Called at startup and after every successful dictation.
function refreshRecent() {
  try {
    recentDict = recentDictations();
  } catch (e) {
    log("recent dictations read failed: " + e.message);
    recentDict = [];
  }
}

// Menu click on a past dictation: put its text back on the clipboard (no auto-paste,
// so it's a safe "grab that one again" — the user pastes where they want).
function copyDictation(text) {
  clipboard.writeText(text);
  setStatus("📋 copied: " + truncate(text));
  flashTray("clipboard", 1500);
}

function openRecordingsFolder() {
  const dir = recordingsDir();
  try {
    mkdirSync(dir, { recursive: true }); // may not exist yet if nothing dictated
  } catch {
    /* ignore */
  }
  shell.openPath(dir);
}

function startCapture() {
  if (recording) return;
  recDir = mkdtempSync(join(tmpdir(), "brain-rec-"));
  const wav = join(recDir, "rec.wav");
  try {
    if (!micName) throw new Error("no microphone connected");
    // Live mic when it's streaming; otherwise (disabled, restarting, unplugged)
    // fall back to a fresh ffmpeg so a press still records something.
    if (liveMic && liveMic.ready) {
      rec = liveMic.record(wav);
    } else {
      if (liveMic) log("live mic not ready — recording with a fresh ffmpeg");
      rec = startRecording(wav, { device: ":" + micName });
    }
    rec.done.catch((e) => log("recorder ended early: " + e.message));
    recording = true;
    startedAt = Date.now();
    clearFlash();
    setTray(settingsGlyph()); // ⌨️ holding, 🔴 locked
    if (holdLock.locked) {
      playCue("lock");
      armLockTimer();
      setStatus("🔴 locked — tap Right ⌥ to stop" + (ESC_CANCELS ? ", Esc to cancel" : ""));
    } else playCue("start");
    startPreview(rec);
  } catch (e) {
    cleanup(recDir);
    recDir = null;
    holdLock.reset(); // nothing is recording, so there's no lock to keep
    log("mic error: " + e.message);
    setStatus("⚠️ mic error — see data/app.log");
    flashTray("error");
  }
}

async function stopCapture() {
  if (!recording) return;
  recording = false;
  clearLockTimer();
  const hold = previewHold; // this hold's preview, even if a new hold starts meanwhile
  settlePreview(hold);
  // Claimed synchronously, before the first await: a keyup handler calls tryFlush()
  // right after us and must see that this transcript is still coming.
  queue.beginInFlight();
  startSpinner(); // processing indicator until the transcript comes back
  const heldMs = Date.now() - startedAt;
  if (heldMs >= MIN_HOLD_MS) playCue("stop", STOP_CUE_DELAY_MS); // taps stay silent
  const controller = rec;
  const dir = recDir;
  rec = null;
  recDir = null;

  let wav;
  try {
    wav = await controller.stop();
  } catch (e) {
    stopSpinner();
    endPreview(hold);
    log("recording failed: " + e.message);
    setStatus("⚠️ recording failed — check mic / ffmpeg");
    flashTray("error");
    cleanup(dir);
    queue.endInFlight();
    tryFlush();
    return;
  }

  try {
    log(`recorded ${((statSync(wav).size - 44) / 32000).toFixed(2)}s of audio (held ${heldMs}ms)`);
  } catch {
    /* ignore */
  }

  if (heldMs < MIN_HOLD_MS) {
    endPreview(hold);
    stopSpinner();
    setTray(settingsGlyph());
    cleanup(dir); // accidental tap — too short to be intentional speech
    queue.endInFlight();
    tryFlush();
    return;
  }
  setStatus("… transcribing");
  ingestDictate(wav, dir, hold);
}

// Discard an in-progress recording without transcribing. Used because the dictate
// key doubles as the toggle modifier: its keydown starts a recording, but a toggle
// combo (mod + Page Up/Down) means this press wasn't dictation after all.
// Also Esc (cancel a hold or a lock without pasting).
function abortCapture() {
  if (!recording) return;
  recording = false;
  clearLockTimer();
  endPreview();
  stopSpinner();
  const controller = rec;
  const dir = recDir;
  rec = null;
  recDir = null;
  if (controller && controller.cancel) {
    controller.cancel(); // live mic: just drop the capture, nothing was written
    cleanup(dir);
  } else if (controller) controller.stop().catch(() => {}).finally(() => cleanup(dir));
  else cleanup(dir);
  setTray(settingsGlyph());
}

// Spawn the project CLI with the fixed PATH (so it finds node, ffmpeg, whisper-cli).
// Where's node? A GUI app's PATH often lacks it (nvm only lives in the shell, and
// the shell probe can time out or skip nvm). Order: config.app.nodePath, PATH,
// newest ~/.nvm version, then Electron itself running as node (always there).
let nodeCmd = null;
function resolveNode() {
  if (nodeCmd) return nodeCmd;
  const isExe = (f) => {
    try {
      accessSync(f, constants.X_OK);
      return statSync(f).isFile();
    } catch {
      return false;
    }
  };
  const candidates = [];
  if (appCfg.nodePath) candidates.push(appCfg.nodePath);
  for (const dir of (process.env.PATH || "").split(":").filter(Boolean)) candidates.push(join(dir, "node"));
  try {
    const nvmDir = join(homedir(), ".nvm/versions/node");
    const ver = (v) => v.replace(/^v/, "").split(".").map(Number);
    const newest = readdirSync(nvmDir).sort((a, b) => {
      const [x, y] = [ver(a), ver(b)];
      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    });
    for (const v of newest) candidates.push(join(nvmDir, v, "bin/node"));
  } catch {
    /* no nvm */
  }
  const found = candidates.find(isExe);
  nodeCmd = found
    ? { bin: found, env: {} }
    : { bin: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
  log(`node for CLI: ${nodeCmd.bin}${found ? "" : " (Electron as node)"}`);
  return nodeCmd;
}

function runCli(args, cb) {
  const { bin, env: extra } = resolveNode();
  const env = { ...process.env, ...extra, BRAIN_HOME: ROOT };
  execFile(bin, [CLI, ...args], { cwd: ROOT, env }, (err, stdout, stderr) => {
    if (err && err.code === "ENOENT") nodeCmd = null; // re-resolve next time
    if (stderr && stderr.trim()) log("cli stderr: " + stderr.trim());
    if (err) log("cli error: " + err.message);
    cb(err, stdout || "", stderr || "");
  });
}

// Inline dictation: transcribe (+ optional refine) via the CLI, then paste at the cursor.
function ingestDictate(wav, dir, hold = previewHold) {
  const args = ["dictate", "--file", wav, "--lang", dictateLang, "--json"];
  args.push(...refineArgs());
  runCli(args, (err, stdout, stderr) => {
    stopSpinner();
    endPreview(hold); // the real text is about to land (or failed) — the preview's job is done
    queue.endInFlight();
    if (err) {
      cleanup(dir);
      const blob = `${err.message} ${stderr}`;
      const msg = /ANTHROPIC_API_KEY/i.test(blob)
        ? "⚠️ no API key — refine needs Claude"
        : /ENOENT|not found/i.test(blob)
          ? "⚠️ node not found — set app.nodePath"
          : "⚠️ dictation failed — see data/app.log";
      setStatus(msg);
      flashTray("error");
      tryFlush(); // don't strand text an earlier chunk already queued
      return;
    }
    try {
      const r = JSON.parse(stdout.trim().split("\n").pop());
      if (!r.text) {
        cleanup(dir);
        log("dictate: no speech");
        setStatus("∅ No speech detected");
        flashTray("empty");
        tryFlush();
        return;
      }
      // Retain the raw recording + transcript (last N) BEFORE the temp dir is wiped,
      // so a bad transcription (e.g. a whisper hallucination loop) can be recovered.
      try {
        saveDictation({
          wavPath: wav,
          text: r.text,
          raw: r.raw || "",
          heard: r.heard ?? null,
          doubts: r.doubts || null,
          lang: r.lang || dictateLang, // in auto mode, the language whisper detected
          enhanced: Boolean(r.enhanced),
        });
        refreshRecent();
        if (tray) tray.setContextMenu(buildMenu());
      } catch (e) {
        log("dictation history save failed: " + e.message);
      }
      cleanup(dir);
      log(`dictated (${r.lang || dictateLang}${r.enhanced ? "+refine" : ""}): ${truncate(r.text)}`);
      queue.push(r.text, Boolean(r.enhanced));
      tryFlush();
    } catch (e) {
      cleanup(dir);
      log("dictate parse failure: " + e.message + " | stdout=" + JSON.stringify(stdout));
      setStatus("⚠️ dictation result unparsed — see data/app.log");
      tryFlush();
    }
  });
}

// Forgot to check the flag and dictated in the wrong language: re-transcribe the
// last retained recording in `lang` and paste that at the cursor (the tray menu
// doesn't take focus, so the cursor is still where the wrong text landed). Also
// switches dictation to `lang` — if the last one was wrong, the next one would be too.
function repasteIn(lang) {
  const last = recentDict[0];
  const wav = dictationWavPath(last);
  if (!wav) {
    setStatus("⚠️ last dictation has no audio to re-transcribe");
    flashTray("error");
    return;
  }
  // Pinned to the wrong language → pin the right one for next time. In auto mode,
  // stay in auto: one wrong detection doesn't mean the next one will be.
  if (dictateLang !== "auto" && dictateLang !== lang) {
    dictateLang = lang;
    log("dictate language → " + dictateLang + " (re-paste)");
  }
  log(`re-paste last dictation in ${lang}`);
  queue.beginInFlight();
  startSpinner();
  setStatus(`… re-transcribing in ${lang.toUpperCase()}`);
  const args = ["dictate", "--file", wav, "--lang", lang, "--json"];
  args.push(...refineArgs());
  runCli(args, (err, stdout) => {
    stopSpinner();
    setTray(settingsGlyph());
    queue.endInFlight();
    let r = null;
    try {
      if (!err) r = JSON.parse(stdout.trim().split("\n").pop());
    } catch (e) {
      log("re-paste parse failure: " + e.message + " | stdout=" + JSON.stringify(stdout));
    }
    if (!r || !r.text) {
      setStatus(r ? "∅ No speech detected" : "⚠️ re-paste failed — see data/app.log");
      flashTray(r ? "empty" : "error");
      tryFlush();
      return;
    }
    try {
      updateDictation(last.ts, { text: r.text, raw: r.raw || "", heard: r.heard ?? null, doubts: r.doubts || [], lang, enhanced: Boolean(r.enhanced) });
      refreshRecent();
    } catch (e) {
      log("dictation history update failed: " + e.message);
    }
    log(`re-dictated (${lang}${r.enhanced ? "+refine" : ""}): ${truncate(r.text)}`);
    queue.push(r.text, Boolean(r.enhanced));
    tryFlush();
  });
}

// --- meeting notes (D35) ---------------------------------------------------------
function refreshMeetings() {
  try {
    recentMeets = recentMeetings();
  } catch (e) {
    log("recent meetings read failed: " + e.message);
    recentMeets = [];
  }
}

function clockOf(date) {
  const d = new Date(date);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// → true once recording. `auto` = started by the Meet detector (D39), only changes the status.
async function startMeeting({ auto = false } = {}) {
  if (meetingState !== "idle") return false;
  if (!auto && tooSoonAfterStop({ lastStopAt: lastMeetingStopAt, guardMs: RESTART_GUARD_MS })) {
    log("meeting: Start right after Stop ignored (double click?)");
    setStatus("📞 just stopped — click Start again to record a new meeting");
    return false;
  }
  if (!auto) meetAuto.manualStart(); // adopted if a Meet call is on: it stops with the call (D42)
  if (!micName) {
    setStatus("⚠️ no microphone connected");
    flashTray("error");
    return false;
  }
  meetingState = "starting";
  setStatus("… starting meeting recording");
  const dir = newMeetingDir();
  const rec = new MeetingRecorder({
    dir,
    device: ":" + micName,
    systapBin: SYSTAP_BIN,
    // Long enough to click "Allow" on the first-run System Audio Recording prompt.
    headerTimeoutMs: 20000,
    log,
    // A track died mid-call (mic unplugged, Core Audio hiccup). The other track and
    // everything recorded so far are kept; say so instead of failing silently.
    onTrackEnd: (name) => {
      setStatus(`⚠️ meeting ${name === "me" ? "mic" : "call audio"} track stopped — see data/app.log`);
      flashTray("error");
    },
  });
  try {
    await rec.start();
  } catch (e) {
    meetingState = "idle";
    cleanup(dir); // nothing recorded
    log("meeting start failed: " + e.message);
    setStatus(
      /System Audio Recording/.test(e.message)
        ? "⚠️ allow Sidebrain: Settings › Privacy › System Audio Recording"
        : /build:systap/.test(e.message)
          ? "⚠️ systap missing — run: npm run build:systap"
          : "⚠️ meeting recording failed — see data/app.log",
    );
    flashTray("error");
    return false;
  }
  meetingRec = rec;
  meetingState = "recording";
  meetingTimer = setTimeout(() => {
    log(`meeting max duration (${MEETING_MAX_MS / 60000} min) — stopping`);
    meetAuto.release(); // the call may still be on — don't start a second recording
    stopMeeting();
  }, MEETING_MAX_MS);
  playCue("lock");
  clearFlash();
  setTray(settingsGlyph());
  setStatus(`📞 ${auto ? "auto-recording Meet" : "recording meeting"} since ${clockOf(rec.startedAt)} (${micName})`);
  if (auto) log("meeting auto-started (Google Meet call in Chrome)");
  return true;
}

// D42: a recording with no Meet call for IDLE_WARN_MS (a forgotten or mis-clicked one)
// gets a notification, then again every IDLE_WARN_MS — long before the maxMinutes stop.
function checkIdleRecording() {
  if (meetingState !== "recording" || !meetingRec) return;
  const now = Date.now();
  const warn = idleRecordingWarning({
    startedAt: meetingRec.startedAt.getTime(),
    lastCallAt: meetAuto.lastSeen,
    lastWarnAt: lastIdleWarnAt,
    now,
    afterMs: IDLE_WARN_MS,
  });
  if (!warn) return;
  lastIdleWarnAt = now;
  const mins = Math.round((now - meetingRec.startedAt.getTime()) / 60000);
  log(`meeting: still recording after ${mins} min with no Meet call — warned`);
  setStatus(`📞 still recording (${mins} min, no call) — stop it here if it's over`);
  flashTray("error");
  playCue("cancel");
  try {
    if (Notification.isSupported()) {
      new Notification({ title: "Sidebrain is still recording a meeting", body: `${mins} min, no Meet call. Stop it from the 🧠 menu if it's over.` }).show();
    }
  } catch {
    /* tray status + sound already tell */
  }
}

// --- Google Meet auto-record (D39) -------------------------------------------------
// Every pollMs: is Chrome capturing the mic AND is a tab on a Meet call URL? MeetAuto
// (../src/meet-auto.js) turns those samples into start/stop with debounce. Only polls
// AppleScript while Chrome holds the mic, so Chrome is never launched by us.
let lastInCall = null;
let autoWarned = "";
function autoWarn(key, status, msg) {
  if (autoWarned === key) return;
  autoWarned = key;
  log(msg);
  if (status) setStatus(status);
}

async function pollMeet() {
  if (!autoOn || autoPolling) return;
  autoPolling = true;
  try {
    const users = await listMicUsers({ bin: SYSTAP_BIN });
    if (!users) return autoWarn("users", null, "meet auto: mic-user listing failed (systap --mic-users)");
    const chromeMic = chromeUsingMic(users);
    const tabs = chromeMic ? await chromeTabUrls() : { urls: [] };
    if (tabs.error) {
      const denied = /-1743|not authori[sz]ed/i.test(tabs.error);
      autoWarn(
        denied ? "automation" : "tabs",
        denied ? "⚠️ allow Sidebrain to control Chrome: Settings › Privacy › Automation" : null,
        "meet auto: reading Chrome tabs failed — " + tabs.error,
      );
    } else if (chromeMic && !tabs.urls.length) {
      autoWarn("blind", null, "meet auto: Chrome AppleScript sees no tabs (restart Chrome) — using the mic alone (D44)");
    } else if (chromeMic) {
      autoWarned = "";
    }
    // Unreadable tabs fall back to the mic alone (D44).
    const inCall = inCallFrom({ chromeMic, tabs });
    if (inCall !== lastInCall) {
      log(`meet auto: ${inCall ? "Meet call detected" : "no Meet call"} · mic users: ${users.map((u) => u.bundle || u.pid).join(", ") || "none"}`);
      lastInCall = inCall;
    }
    const action = meetAuto.tick({ inCall, now: Date.now(), recording: meetingState !== "idle" });
    if (action === "start") {
      const ok = await startMeeting({ auto: true });
      if (!ok) meetAuto.release(); // e.g. permission missing — don't retry every poll
    } else if (action === "stop") {
      log("meeting auto-stopped (Meet call ended)");
      stopMeeting();
    }
  } finally {
    autoPolling = false;
  }
}

function readAutoOn() {
  try {
    const s = JSON.parse(readFileSync(AUTO_STATE, "utf8"));
    if (typeof s.enabled === "boolean") return s.enabled;
  } catch {
    /* no saved choice → config default */
  }
  return autoCfg.enabled !== false;
}

// Open summary.md when a meeting's notes are ready (D55). Off = the notes are still made
// and kept in data/meetings/ (and meeting.exportDir) for other tools — nothing opens.
let openNotesOn = meetingCfg.openWhenReady !== false;
function readOpenNotesOn() {
  try {
    const s = JSON.parse(readFileSync(OPEN_STATE, "utf8"));
    if (typeof s.enabled === "boolean") return s.enabled;
  } catch {
    /* no saved choice → config default */
  }
  return meetingCfg.openWhenReady !== false;
}
// Portuguese read-aloud voice (D59): Kokoro's Dora or your own cloned voice (D58).
function choosePtVoice(v) {
  try {
    setPtVoice(v);
  } catch (e) {
    log("portuguese voice save failed: " + e.message);
  }
  setStatus(`🔊 portuguese voice: ${v === "kokoro" ? "Kokoro" : "yours"}`);
  if (tray) tray.setContextMenu(buildMenu());
}

function toggleOpenNotes() {
  openNotesOn = !openNotesOn;
  try {
    writeFileSync(OPEN_STATE, JSON.stringify({ enabled: openNotesOn }) + "\n");
  } catch (e) {
    log("open-notes choice save failed: " + e.message);
  }
  log("open meeting notes when ready → " + (openNotesOn ? "on" : "off"));
  setStatus(`📝 open notes when ready ${openNotesOn ? "on" : "off"}`);
  if (tray) tray.setContextMenu(buildMenu());
}

function toggleAuto() {
  autoOn = !autoOn;
  try {
    writeFileSync(AUTO_STATE, JSON.stringify({ enabled: autoOn }) + "\n");
  } catch (e) {
    log("auto-record choice save failed: " + e.message);
  }
  log("meet auto-record → " + (autoOn ? "on" : "off"));
  setStatus(`📞 auto-record Google Meet ${autoOn ? "on" : "off"}`);
}

// Stop and save; then make the notes in the CLI unless we're quitting.
async function stopMeeting({ makeNotes = true } = {}) {
  if (meetingState !== "recording") return;
  meetingState = "stopping";
  lastMeetingStopAt = Date.now();
  lastIdleWarnAt = null;
  clearTimeout(meetingTimer);
  meetingTimer = null;
  const rec = meetingRec;
  meetingRec = null;
  setStatus("… saving meeting audio");
  try {
    await rec.stop();
  } catch (e) {
    log("meeting stop failed: " + e.message);
  }
  meetingState = "idle";
  playCue("stop");
  setTray(settingsGlyph());
  refreshMeetings();
  if (makeNotes) processMeetingDir(rec.dir);
  else setStatus("📞 meeting saved — make notes from 📝 Meetings");
}

// Transcribe + summarize via the CLI (rule 4). Takes minutes for a long call; dictation
// keeps working meanwhile (whisper-cli here, the warm server for dictation).
function processMeetingDir(dir, { retranscribe = false } = {}) {
  meetingsProcessing += 1;
  setStatus("… making meeting notes (whisper, then Claude)");
  const args = ["meeting", "process", dir, "--json"];
  if (retranscribe) args.push("--retranscribe");
  const t = Date.now();
  runCli(args, (err, stdout, stderr) => {
    meetingsProcessing -= 1;
    refreshMeetings();
    let r = null;
    try {
      if (!err) r = JSON.parse(stdout.trim().split("\n").pop());
    } catch (e) {
      log("meeting result unparsed: " + e.message + " | stdout=" + JSON.stringify(stdout));
    }
    const secs = Math.round((Date.now() - t) / 1000);
    if (!r) {
      const hasTranscript = recentMeets.some((m) => m.dir === dir && m.hasTranscript);
      log(`meeting notes failed after ${secs}s: ${(stderr || (err && err.message) || "").trim().split("\n").pop()}`);
      setStatus(hasTranscript ? "⚠️ summary failed — transcript saved; retry from 📝 Meetings" : "⚠️ meeting notes failed — see data/app.log");
      flashTray("error");
      return;
    }
    if (!r.summaryPath) {
      log(`meeting processed in ${secs}s: no speech`);
      setStatus("∅ meeting had no speech");
      return;
    }
    log(`meeting notes ready in ${secs}s: ${r.title || r.summaryPath}`);
    setStatus(`📝 notes ready: ${truncate(r.title || "meeting", 36)}`);
    flashTray("notes", 4000);
    if (openNotesOn) shell.openPath(r.summaryPath);
    // Off by default (D61): the English review is on demand unless this is turned on.
    if (config.english && config.english.autoAfterMeeting) runEnglishReview([basename(dir)], { open: false });
  });
}

// --- English tutor (D61) ----------------------------------------------------------
// On demand: the CLI does the work (rule 4); the tray only starts it and opens the page.
let englishRunning = false;
const englishOverview = () => join(config.paths.data, "english", "report.html");

function runEnglishReview(args, { open = true } = {}) {
  if (englishRunning) return;
  englishRunning = true;
  setStatus("… reviewing your English (whisper, phonemes, Claude)");
  const t = Date.now();
  runCli(["english", "review", ...args, "--json"], (err, stdout, stderr) => {
    englishRunning = false;
    let r = null;
    try {
      if (!err) r = JSON.parse(stdout.trim().split("\n").pop());
    } catch (e) {
      log("english result unparsed: " + e.message);
    }
    const secs = Math.round((Date.now() - t) / 1000);
    if (!r) {
      log(`english review failed after ${secs}s: ${(stderr || (err && err.message) || "").trim().split("\n").pop()}`);
      setStatus("⚠️ English review failed — see data/app.log");
      flashTray("error");
      return;
    }
    if (!r.meetings.length) {
      setStatus("∅ no meeting with enough English to review");
      return;
    }
    const n = r.meetings.reduce((a, m) => a + m.issues, 0);
    log(`english review in ${secs}s: ${r.meetings.length} meeting(s), ${n} correction(s)`);
    setStatus(`🗣 English review ready: ${n} correction${n === 1 ? "" : "s"}`);
    flashTray("english", 4000);
    if (open) shell.openPath(r.meetings.length === 1 ? r.meetings[0].reportPath : r.overallReport);
  });
}

function englishSubmenu() {
  return [
    { label: "Last meeting", enabled: !englishRunning, click: () => runEnglishReview(["--last"]) },
    { label: "Last week", enabled: !englishRunning, click: () => runEnglishReview(["--since", "week"]) },
    { type: "separator" },
    { label: "Open overview", enabled: existsSync(englishOverview()), click: () => shell.openPath(englishOverview()) },
  ];
}

function meetingLabel(m) {
  const [, mo, d, hm] = /^\d{4}-(\d{2})-(\d{2})-(\d{4})/.exec(m.id) || [];
  const when = mo ? `${d}/${mo} ${hm.slice(0, 2)}:${hm.slice(2)}` : m.id;
  const what = m.title || (m.hasTranscript ? "(no summary)" : "(not processed)");
  return `${when} — ${truncate(what, 36)}`;
}

function meetingMenuItem() {
  if (meetingState === "recording") {
    return {
      label: `■ Stop meeting (since ${clockOf(meetingRec.startedAt)})`,
      // A manual stop wins: the detector won't re-record this call (D39).
      click: () => {
        meetAuto.release();
        stopMeeting();
      },
    };
  }
  if (meetingState !== "idle") return { label: "… meeting recording busy", enabled: false };
  return { label: "📞 Start meeting recording", click: () => startMeeting() };
}

function meetingsSubmenu() {
  const items = recentMeets.length
    ? recentMeets.map((m) => ({
        label: meetingLabel(m),
        // Notes if there are any, else the transcript, else the folder.
        click: () => shell.openPath(join(m.dir, m.hasSummary ? "summary.md" : m.hasTranscript ? "transcript.md" : "")),
      }))
    : [{ label: "No meetings yet", enabled: false }];
  const latest = recentMeets[0];
  if (latest && !latest.hasSummary) {
    items.push(
      { type: "separator" },
      {
        label: `↻ Make notes for ${meetingLabel(latest).split(" — ")[0]}`,
        enabled: meetingsProcessing === 0,
        click: () => processMeetingDir(latest.dir),
      },
    );
  }
  items.push(
    { type: "separator" },
    {
      label: "Open meetings folder",
      click: () => {
        const dir = join(config.paths.data, "meetings");
        mkdirSync(dir, { recursive: true });
        shell.openPath(dir);
      },
    },
  );
  return items;
}

// --- microphone (D27) -----------------------------------------------------------
// Re-list connected mics and switch if the pick changed: the desk mic unplugged →
// built-in mic; plugged back in → desk mic again (in "auto"). Cheap and async.
let audioStuck = false; // macOS Core Audio stopped answering the device list (D34)
async function refreshMic(reason = "") {
  const available = await listAudioDevices();
  if (available === null) {
    // Unknown, not "no mics": keep the current mic and stream as they are.
    if (!audioStuck) {
      audioStuck = true;
      log("mic list timed out — macOS audio not responding; keeping " + (micName || "none"));
      setStatus("⚠️ macOS audio not responding — run: sudo killall coreaudiod");
    }
    return;
  }
  if (audioStuck) {
    audioStuck = false;
    log("mic list answering again");
    setStatus(micName ? `🎙 mic: ${micName}` : "Ready");
  }
  const listChanged = available.join("|") !== micDevices.join("|");
  micDevices = available;
  const next = pickDevice({ available, choice: micChoice, preferred: PREFERRED_MIC });
  if (next !== micName) {
    log(`mic → ${next || "none"}${reason ? ` (${reason})` : ""} · connected: ${available.join(", ") || "none"}`);
    micName = next;
    if (liveMic) liveMic.setDevice(next ? ":" + next : null); // null = stay closed until one appears
    setStatus(next ? `🎙 mic: ${next}` : "⚠️ no microphone connected");
    if (!next) flashTray("error");
  } else if (listChanged && tray) {
    tray.setContextMenu(buildMenu());
  }
}

function chooseMic(choice) {
  micChoice = choice;
  try {
    writeMicChoice(choice);
  } catch (e) {
    log("mic choice save failed: " + e.message);
  }
  log("mic choice → " + choice);
  refreshMic("menu").catch((e) => log("mic refresh failed: " + e.message));
  if (tray) tray.setContextMenu(buildMenu());
}

function micMenu() {
  const items = [
    {
      label: `Automatic — ${PREFERRED_MIC || "desk mic"}, else built-in`,
      type: "radio",
      checked: micChoice === "auto",
      click: () => chooseMic("auto"),
    },
    { type: "separator" },
  ];
  // A chosen mic that's unplugged still shows (checked), so the choice isn't hidden.
  const names = [...micDevices];
  if (micChoice !== "auto" && !names.includes(micChoice)) names.push(micChoice);
  for (const n of names) {
    const connected = micDevices.includes(n);
    items.push({
      label: `${n}${connected ? "" : " (not connected)"}`,
      type: "radio",
      checked: micChoice === n,
      click: () => chooseMic(n),
    });
  }
  items.push(
    { type: "separator" },
    { label: "Refresh list", click: () => refreshMic("refresh").catch(() => {}) },
  );
  return items;
}

// "Fix last dictation" (D47): edit what a dictation should have said; the fix is kept
// (data/corrections.jsonl) and its word changes can go straight into the dictionary.
// Read aloud (D57). The hotkey reads the clipboard; pressed again on the same text it
// pauses / resumes instead of starting over.
function readClipboard() {
  if (!readAloudInstalled()) return setStatus("🔊 read aloud: Kokoro model missing — see docs/INSTALL.md step 5");
  const text = clipboard.readText();
  if (readingText() !== null && readingText() === text) return togglePause();
  if (!readText(text)) setStatus("🔊 clipboard has no text to read");
}
function openReadAloud() {
  if (!readAloudInstalled()) return setStatus("🔊 read aloud: Kokoro model missing — see docs/INSTALL.md step 5");
  openReader(clipboard.readText());
}

function fixLast() {
  openFixWindow({
    log,
    onChange: () => {
      refreshRecent();
      if (tray) tray.setContextMenu(buildMenu());
      setStatus("✏️ fix saved — fixed text copied");
    },
  });
}

// `brain learn` (D51): once a day (enough new dictations), the CLI asks Claude for
// dictionary / whisper-prompt suggestions; they wait for review in the tray.
const learnCfg = config.learn || {};
let learnRunning = false;
let pendingLearn = 0;
function refreshLearn() {
  try {
    pendingLearn = pendingSuggestions().length;
  } catch {
    pendingLearn = 0;
  }
}
function runLearnNow(reason = "manual") {
  if (learnRunning) return;
  learnRunning = true;
  log(`learn: running (${reason})`);
  if (reason === "manual") setStatus("💡 learning from your dictations…");
  if (tray) tray.setContextMenu(buildMenu());
  runCli(["learn", "--json"], (err, stdout) => {
    learnRunning = false;
    let r = null;
    try {
      if (!err) r = JSON.parse(stdout.trim().split("\n").pop());
    } catch {
      /* logged below */
    }
    refreshLearn();
    if (!r) {
      log("learn: failed — see cli error above");
      if (reason === "manual") setStatus("⚠️ learn failed — see data/app.log");
    } else {
      log(`learn: ${r.considered} dictations, ${r.added} new, ${r.pending} pending, $${(r.cost || 0).toFixed(4)}`);
      if (r.pending) setStatus(`💡 ${r.pending} suggestion${r.pending === 1 ? "" : "s"} to review`);
      else if (reason === "manual") setStatus("💡 nothing new to suggest");
    }
    if (tray) tray.setContextMenu(buildMenu());
  });
}
function maybeLearn() {
  if (learnCfg.auto === false || learnRunning) return;
  try {
    const { lastRun } = readLearnState();
    const due = !lastRun || Date.now() - Date.parse(lastRun) >= (learnCfg.everyHours ?? 24) * 3600000;
    if (due && newSinceLastRun() >= (learnCfg.minNew ?? 15)) runLearnNow("daily");
  } catch (e) {
    log("learn: check failed: " + e.message);
  }
}
function reviewLearn() {
  openLearnWindow({
    log,
    onChange: () => {
      refreshLearn();
      if (tray) tray.setContextMenu(buildMenu());
      setStatus("💡 suggestions saved");
    },
  });
}

// --- dictation setting toggles -------------------------------------------------
function cycleLang() {
  const i = LANG_CYCLE.indexOf(dictateLang);
  dictateLang = LANG_CYCLE[(i + 1) % LANG_CYCLE.length];
  log("dictate language → " + dictateLang);
  setStatus(`🌐 dictation language: ${dictateLang.toUpperCase()}`);
  clearFlash();
  setTray(settingsGlyph()); // the flag itself changing is the feedback
}
function toggleEnhance() {
  refineMode = REFINE_CYCLE[(REFINE_CYCLE.indexOf(refineMode) + 1) % REFINE_CYCLE.length];
  log("refine → " + refineMode);
  setStatus(`refine: ${REFINE_LABEL[refineMode]}`);
  clearFlash();
  setTray(settingsGlyph()); // the refine slot itself changing is the feedback
}

function buildMenu() {
  const items = [
    { label: "Sidebrain — hold Right ⌥ to dictate" + (LOCK_ENABLED ? " · double-tap to lock" : ""), enabled: false },
    { label: status, enabled: false },
  ];

  // Recent dictations: click one to copy its text back to the clipboard. toolTip
  // shows the full text on hover (menu labels are truncated).
  const dictationItems = recentDict.length
    ? recentDict.map((d) => ({
        label: `${langFlag(d.lang)}${d.enhanced ? " ✨" : ""} ${truncate(d.text, 40)}`,
        toolTip: d.text,
        click: () => copyDictation(d.text),
      }))
    : [{ label: "No recent dictations", enabled: false }];
  dictationItems.push(
    { type: "separator" },
    { label: "Open recordings folder", click: openRecordingsFolder },
    { label: "Edit dictionary…", click: () => shell.openPath(ensureDictionary()) },
  );

  items.push(
    { type: "separator" },
    { label: `Dictation language: ${dictateLang.toUpperCase()} ${flagEmoji()}`, click: cycleLang },
    { label: `Refine (Claude): ${REFINE_LABEL[refineMode]}`, click: toggleEnhance },
    { label: `Sounds: ${soundsOn ? "on 🔔" : "off 🔕"}`, click: toggleSounds },
    {
      label: `While recording show: ${OVERLAY_LABEL[overlayMode]}`,
      submenu: OVERLAY_MODES.map((m) => ({
        label: OVERLAY_LABEL[m] + (m === "text" && !previewServer ? " (model missing)" : ""),
        type: "radio",
        checked: overlayMode === m,
        enabled: m !== "text" || Boolean(previewServer),
        click: () => setOverlayMode(m),
      })).concat([
        { type: "separator" },
        { label: "Rainbow pulse 🌈", type: "checkbox", checked: pulseRainbow, click: togglePulseRainbow },
      ]),
    },
    { label: "✏️ Fix last dictation…  (⌥ + Home)", enabled: recentDict.length > 0, click: fixLast },
    { label: `🔊 Read aloud…${readAloudInstalled() ? "" : " (model missing)"}`, enabled: readAloudInstalled(), click: openReadAloud },
    { label: "🔊 Read clipboard  (⌥ + End)", enabled: readAloudInstalled(), click: readClipboard },
    {
      label: "🔊 Portuguese voice",
      enabled: readAloudInstalled(),
      submenu: [
        { label: "Kokoro (Dora)", type: "radio", checked: ptVoice() === "kokoro" || !ownVoiceAvailable(), click: () => choosePtVoice("kokoro") },
        {
          label: `My voice${ownVoiceAvailable() ? "" : " (not set up)"}`,
          type: "radio",
          enabled: ownVoiceAvailable(),
          checked: ptVoice() === "own" && ownVoiceAvailable(),
          click: () => choosePtVoice("own"),
        },
      ],
    },
    {
      label: pendingLearn ? `💡 Review ${pendingLearn} suggestion${pendingLearn === 1 ? "" : "s"}…` : "💡 No suggestions to review",
      enabled: pendingLearn > 0,
      click: reviewLearn,
    },
    { label: learnRunning ? "💡 Learning…" : "💡 Learn from my dictations now", enabled: !learnRunning, click: () => runLearnNow() },
    // One item per other language: re-paste the last recording in it (see repasteIn).
    // Offer every language except the one the last dictation actually came out in.
    ...LANGS.filter((l) => l !== ((recentDict[0] && recentDict[0].lang) || dictateLang)).map((l) => ({
      label: `↻ Paste last dictation in ${l.toUpperCase()} ${langFlag(l)}`,
      enabled: Boolean(dictationWavPath(recentDict[0])),
      click: () => repasteIn(l),
    })),
    { type: "separator" },
    meetingMenuItem(),
    { label: `Auto-record Google Meet: ${autoOn ? "on 📞" : "off"}`, click: toggleAuto },
    { label: `Open notes when ready: ${openNotesOn ? "on 📖" : "off"}`, click: toggleOpenNotes },
    {
      label: `📝 Meetings${meetingsProcessing ? " — processing…" : recentMeets.length ? ` — ${recentMeets.length}` : ""}`,
      submenu: meetingsSubmenu(),
    },
    { label: `🗣 Review my English${englishRunning ? " — working…" : ""}`, submenu: englishSubmenu() },
    { type: "separator" },
    { label: `🎙 Microphone: ${micName || "none connected"}`, submenu: micMenu() },
    { type: "separator" },
    { label: `⌨️ Recent dictations${recentDict.length ? ` — ${recentDict.length}` : ""}`, submenu: dictationItems },
    { type: "separator" },
    { label: "Quit Sidebrain", role: "quit" },
  );
  return Menu.buildFromTemplate(items);
}

app.whenReady().then(() => {
  if (app.dock) app.dock.hide(); // tray-only, no dock icon

  try {
    mkdirSync(config.paths.data, { recursive: true });
  } catch {
    /* ignore */
  }
  fixPath();
  // Keep the whisper model loaded (D28). Spawned after fixPath so it finds the binary.
  if (config.whisper?.server ?? true) {
    whisperServer = createWhisperServer({ log });
    whisperServer.start().catch((e) => log("whisper server: " + e.message));
  }
  // Live preview (D48): its own small model + port, so it never delays the real transcript.
  previewServer = createPreviewServer({ log: (m) => log("preview " + m) });
  if (previewServer) {
    previewServer.start().catch((e) => log("preview server: " + e.message));
    const port = previewServer.port;
    const prompt = (config.whisper && config.whisper.prompt) || "";
    previewLoop = new PreviewLoop({
      intervalMs: previewCfg.intervalMs ?? 350,
      minMs: previewCfg.minMs ?? 800,
      maxMs: previewCfg.maxMs ?? 25000,
      transcribe: (pcm) => transcribePreview(pcm, { port, language: previewLang(), allowed: LANGS, prompt }),
      onText: (text) => {
        if (!recording) return;
        previewShown = previewText(text);
        showOverlay(previewShown);
      },
      onError: (e) => log("preview: " + e.message),
    });
  } else log("live preview off (disabled, or models/ggml-small-q5_1.bin missing)");
  createOverlay(); // created hidden now, so the first show (text or waveform) is instant
  initReadAloud({ log })
    .then((ok) => {
      log(ok ? "read aloud: ready (Kokoro starts on first use)" : "read aloud off (models/kokoro-v1.0.onnx missing)");
      if (tray) tray.setContextMenu(buildMenu());
    })
    .catch((e) => log("read aloud: " + e.message));
  log(`brain starting · packaged=${app.isPackaged} · BRAIN_HOME=${ROOT}`);
  log("PATH=" + process.env.PATH);

  if (process.platform === "darwin") {
    try {
      systemPreferences.askForMediaAccess?.("microphone");
    } catch {
      /* ignore */
    }
    const trusted = systemPreferences.isTrustedAccessibilityClient(true);
    if (!trusted) status = "⚠️ Grant Accessibility to Sidebrain — hotkeys start once it's on";
  }

  micChoice = readMicChoice();
  soundsOn = readSoundsOn();
  overlayMode = readOverlayMode();
  pulseRainbow = readPulseRainbow();
  autoOn = readAutoOn();
  openNotesOn = readOpenNotesOn();
  setInterval(() => pollMeet().catch((e) => log("meet auto: " + e.message)), pick(autoCfg.pollMs, 3000));
  setInterval(checkIdleRecording, 60000);
  if (LIVE_MIC) {
    liveMic = new LiveMic({
      device: ":" + micName,
      preRollMs: PRE_ROLL_MS,
      tailMs: TAIL_MS,
      log,
      // The stream died — often the mic was just unplugged. Re-check now rather
      // than waiting for the next poll, so the built-in mic takes over at once.
      onExit: () => refreshMic("mic stream ended").catch(() => {}),
    });
  }
  // Resolve the real mic first (desk mic may be unplugged), then open the stream.
  refreshMic("startup")
    .catch((e) => log("mic refresh failed: " + e.message))
    .finally(() => liveMic && micName && liveMic.start());
  setInterval(() => refreshMic("poll").catch(() => {}), DEVICE_POLL_MS);
  // After sleep the avfoundation stream is often stale, and the mics may have
  // changed (left the desk) — re-check, then reopen.
  powerMonitor.on("resume", () => {
    log("system resumed — re-checking mic");
    refreshMic("resume")
      .catch(() => {})
      .finally(() => liveMic && liveMic.restart());
  });

  tray = new Tray(nativeImage.createEmpty());
  setTray(settingsGlyph()); // emoji title until the icons are drawn
  loadTrayIcons();
  tray.setToolTip("Sidebrain — hold Right ⌥ to dictate");
  refreshRecent(); // populate the Recent dictations submenu from disk
  refreshLearn();
  setTimeout(maybeLearn, 60000); // not during startup
  setInterval(maybeLearn, 3600000);
  refreshMeetings();
  tray.setContextMenu(buildMenu());

  log("Sidebrain ready");

  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({ openAtLogin: true });
    } catch {
      /* ignore */
    }
  }

  uIOhook.on("keydown", (e) => {
    if (KEYLOG) log("keydown keycode: " + e.keycode);
    heldKeys.add(e.keycode);
    // Toggles: modifier held + key, OR bare key when toggleModifierEnabled=false
    // (good for unused numpad keys). Checked first so they never dictate.
    const modOk = !TOGGLE_MOD_ENABLED || heldKeys.has(TOGGLE_MOD);
    if (modOk && (e.keycode === LANG_KEY || e.keycode === ENH_KEY || e.keycode === FIX_KEY || e.keycode === READ_KEY)) {
      // When the toggle modifier IS the dictate key (Right ⌥), its keydown already
      // started a recording — discard it; this press is a toggle, not dictation.
      // A LOCKED recording keeps going: the toggle applies to it (holdLock says which).
      if (holdLock.comboPressed().action === "abort" && recording) abortCapture();
      if (e.keycode === LANG_KEY) cycleLang();
      else if (e.keycode === ENH_KEY) toggleEnhance();
      else if (e.keycode === READ_KEY) readClipboard();
      else fixLast();
      return;
    }
    if (e.keycode === UiohookKey.Escape && ESC_CANCELS && recording) {
      // Cancel the hold or lock: drop the audio, paste nothing. Esc still reaches
      // the focused app too (uiohook is passive).
      log(`dictation cancelled (Esc${holdLock.locked ? ", locked" : ""})`);
      holdLock.reset();
      abortCapture();
      playCue("cancel");
      setStatus("✖ dictation cancelled");
      return;
    }
    if (e.keycode === DICTATE_KEY) {
      const { repeat, gapMs } = queue.keyDown();
      const { action, tapMs } = holdLock.keyDown();
      if (!repeat) {
        // Both edges are logged unconditionally (not behind BRAIN_KEYLOG): a gap
        // under DROPPED_KEY_MS is the key dropping mid-sentence, and that only ever
        // shows up after the fact, in a log the user already has.
        const gap =
          action === "lock"
            ? `${gapMs}ms after a ${tapMs}ms tap — double-tap → lock`
            : gapMs == null
              ? "first press"
              : `${gapMs}ms after last ↑${gapMs < DROPPED_KEY_MS ? " — key likely dropped mid-sentence" : ""}`;
        log(`dictate key ↓ (${gap}${holdLock.state === "stopPress" ? ", locked — release stops" : ""})`);
      }
      if (action === "start" || action === "lock") startCapture();
    }
  });
  uIOhook.on("keyup", (e) => {
    if (KEYLOG) log("keyup keycode: " + e.keycode);
    heldKeys.delete(e.keycode);
    if (e.keycode === DICTATE_KEY) {
      const { repeat } = queue.keyUp();
      const { action } = holdLock.keyUp();
      if (!repeat) {
        const kept = action === "none" && recording && holdLock.locked ? ", locked — still recording" : "";
        log(`dictate key ↑ (held ${recording ? Date.now() - startedAt : 0}ms${kept})`);
      }
      // A lock stops on the stop tap's RELEASE, so its paste (like a hold's) is sent
      // with the key already up — never as ⌥⌘V (D25).
      if (action === "stop" && recording) stopCapture();
      tryFlush(); // key is up: anything queued during the hold can land now
    }
  });
  startKeyHook();
});

// uIOhook.start() BLOCKS the main thread while Accessibility isn't granted — and every
// unsigned rebuild loses that grant. Started blindly, it froze the whole app after each
// update: no live mic, no whisper server, no Meet auto-record (D39). So the hook waits for
// the grant (checked every 5 s, no restart needed) and everything else runs meanwhile.
let hookWaitLogged = false;
function startKeyHook() {
  if (process.platform === "darwin" && !systemPreferences.isTrustedAccessibilityClient(false)) {
    if (!hookWaitLogged) {
      hookWaitLogged = true;
      log("Accessibility not granted — hotkeys wait for it (mic, whisper and meetings keep running)");
    }
    setTimeout(startKeyHook, 5000);
    return;
  }
  uIOhook.start();
  log("hotkeys on");
  if (hookWaitLogged) setStatus("Ready — hotkeys on");
}

app.on("window-all-closed", () => {
  /* tray app — keep running with no windows */
});
// Quitting mid-meeting: stop and finalize the WAVs first (an unfinished WAV header
// reads as empty), skip the notes — they can be made later from 📝 Meetings.
let quitting = false;
app.on("before-quit", (e) => {
  if (meetingState !== "recording" || quitting) return;
  e.preventDefault();
  quitting = true;
  stopMeeting({ makeNotes: false }).finally(() => app.quit());
});
app.on("will-quit", () => {
  if (liveMic) liveMic.close();
  if (whisperServer) whisperServer.stop();
  if (previewServer) previewServer.stop();
  stopReadAloudServer();
  try {
    uIOhook.stop();
  } catch {
    /* ignore */
  }
});
