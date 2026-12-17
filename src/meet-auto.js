import { execFile } from "node:child_process";

// Meeting auto-record (D39): start a meeting recording when a Google Meet call begins in
// Chrome and stop it when the call ends. Signal = Chrome is capturing the mic (Core Audio's
// per-process "running input", via `systap --mic-users`) AND a Chrome tab is on a Meet
// call URL (meet.google.com/abc-defg-hij, via AppleScript). Either one alone is wrong:
// Chrome uses the mic for other things, and a Meet tab stays open after you leave.
// The tray polls; everything that decides is pure and tested.

/**
 * A Meet call URL (not the Meet home page, not a landing page). The code may sit under a
 * path prefix — Meet now opens calls at meet.google.com/meet/abc-defg-hij (D46).
 */
export function isMeetCallUrl(url) {
  return /^https:\/\/meet\.google\.com\/(?:[\w.-]+\/)*[a-z]{3}-[a-z]{4}-[a-z]{3}(?:[/?#]|$)/.test(String(url || "").trim());
}

/**
 * Chrome (or one of its helper processes, which do the actual capture) in a mic-user list —
 * by bundle ID, or by executable path for a helper that reports none.
 */
export function chromeUsingMic(users) {
  return (users || []).some(
    (u) => /^com\.google\.Chrome(\.|$)/.test(u.bundle || "") || /\/Google Chrome\.app\//.test(u.path || ""),
  );
}

/** `systap --mic-users` stdout → [{ pid, bundle }]; null when unreadable. */
export function parseMicUsers(stdout) {
  try {
    const j = JSON.parse(String(stdout).trim());
    return Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}

/** Processes capturing audio input right now, or null if the helper failed. */
export function listMicUsers({ bin, timeoutMs = 3000 } = {}) {
  return new Promise((resolve) => {
    execFile(bin, ["--mic-users"], { timeout: timeoutMs, killSignal: "SIGKILL" }, (err, stdout) =>
      resolve(err ? null : parseMicUsers(stdout)),
    );
  });
}

// Only asked while Chrome is already capturing the mic — `tell application` would launch
// Chrome if it weren't running. First use asks for Automation permission (brain → Chrome).
// One Apple Event for every URL: a loop over `tabs of w` sends one event per tab, which took
// > 3 s (the timeout) during a call and raced tab changes (-1719), so calls went unseen (D43).
const TABS_SCRIPT = `tell application "Google Chrome" to set u to URL of every tab of every window
set AppleScript's text item delimiters to linefeed
return u as text`;

/**
 * URLs of every open Chrome tab → { urls } or { error } (e.g. "-1743": Automation permission
 * not granted). Never throws.
 */
export function chromeTabUrls({ bin = "osascript", timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    execFile(bin, ["-e", TABS_SCRIPT], { timeout: timeoutMs, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      if (err) return resolve({ error: err.killed ? `timed out after ${timeoutMs} ms` : (stderr || err.message || "").trim() });
      resolve({ urls: String(stdout).split("\n").map((s) => s.trim()).filter(Boolean) });
    });
  });
}

/**
 * "In a call?" from one poll. The tab URLs only veto when we can actually read them: a
 * failed read (-1719, timeout, no Automation permission) or an empty list (Chrome's
 * AppleScript went blind — a long-running Chrome after an update answered "0 windows" for
 * a week, D44) falls back to the mic alone. A non-Meet recording stops by itself; a missed
 * meeting is gone.
 */
export function inCallFrom({ chromeMic, tabs }) {
  if (!chromeMic) return false;
  if (tabs.error || !tabs.urls.length) return true;
  return tabs.urls.some(isMeetCallUrl);
}

/** A Start click this soon after a Stop is a double click on the same menu spot (D42). */
export function tooSoonAfterStop({ lastStopAt, now = Date.now(), guardMs = 5000 }) {
  return lastStopAt != null && now - lastStopAt < guardMs;
}

/**
 * Should the "still recording?" warning fire now? True once no call has been seen for
 * `afterMs` (counted from the later of the recording start and the last call sample), then
 * again every `afterMs` while that holds (D42).
 */
export function idleRecordingWarning({ startedAt, lastCallAt = null, lastWarnAt = null, now = Date.now(), afterMs }) {
  if (!afterMs || startedAt == null) return false;
  const idleSince = Math.max(startedAt, lastCallAt ?? 0, lastWarnAt ?? 0);
  return now - idleSince >= afterMs;
}

/**
 * When to start/stop, from a stream of "in a call?" samples. Pure.
 *   tick({ inCall, now, recording }) → "start" | "stop" | null
 * - start once the call has been seen for `startAfterMs` (a brief blip never records), and
 *   only if nothing is recording;
 * - a recording started by hand while a call is on is adopted (D42): it stops with the
 *   call like an auto one. A hand-started recording with no call is never touched;
 * - stop once the call has been gone for `stopAfterMs` (a short drop — network, device
 *   switch — doesn't split the meeting), and only a recording this started or adopted;
 * - after a manual stop or a failed start, stay out until that call ends — unless the
 *   user starts recording again by hand (manualStart).
 */
export class MeetAuto {
  constructor({ startAfterMs = 6000, stopAfterMs = 30000 } = {}) {
    this.startAfterMs = startAfterMs;
    this.stopAfterMs = stopAfterMs;
    this.seenSince = null; // first sample of the current in-call stretch
    this.lastSeen = null; // last in-call sample
    this.owns = false; // the running recording was started by us
    this.holdOff = false; // manual stop / failed start: wait for this call to end
  }

  tick({ inCall, now = Date.now(), recording = false }) {
    if (inCall) {
      this.lastSeen = now;
      if (this.seenSince == null) this.seenSince = now;
      if (recording && !this.owns && !this.holdOff) this.owns = true; // adopt a manual one (D42)
      if (!this.owns && !this.holdOff && !recording && now - this.seenSince >= this.startAfterMs) {
        this.owns = true;
        return "start";
      }
      return null;
    }
    this.seenSince = null;
    const gone = this.lastSeen == null || now - this.lastSeen >= this.stopAfterMs;
    if (!gone) return null;
    this.holdOff = false; // the call is over: the next one may auto-record again
    if (this.owns) {
      this.owns = false;
      return recording ? "stop" : null;
    }
    return null;
  }

  /** The user started a recording by hand: a manual stop no longer holds us off this call. */
  manualStart() {
    this.holdOff = false;
  }

  /** The user stopped (or the recorder failed to start) a recording we started. */
  release() {
    if (this.owns || this.seenSince != null) this.holdOff = true;
    this.owns = false;
  }
}
