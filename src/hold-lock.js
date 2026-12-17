// Tap / hold / double-tap decisions for the dictate key (Right ⌥).
//
// Hold-to-talk stays the default: key down starts a recording, key up stops it.
// A quick double-tap LOCKS the recording instead — it keeps going with the key up,
// and the next tap stops it (→ transcribe → paste as usual).
//
// The hard part is telling a double-tap from the D25 dropped key, where one long
// hold splits in two: ⌥ held 3 s, up, down again 0.22–0.40 s later. The gap alone
// can't separate them — both are short. The FIRST press can: a deliberate tap is
// short (≤ maxTapMs, ~250 ms), while a dropped key ends a hold that lasted seconds.
// So a lock needs both: a short first press AND a short gap before the second.
//
// Also: a press that fired a toggle combo (⌥ + Page Up/Down) is never a tap, and
// the tap that stops a lock can't be the first half of a new double-tap — so
// "double-tap to stop" just stops, it doesn't lock again.
//
// Pure state machine, no Electron, no timers, injectable clock — same style as
// ./paste-queue.js; tests/hold-lock.test.mjs replays the timelines. app/main.js
// owns the side effects (recording, tray, sounds, the lock max-duration timer).
//
// States:
//   idle       key up, not locked
//   hold       key down, normal hold-to-talk
//   lockPress  key down, this press just locked (its release is ignored)
//   locked     key up, recording locked on
//   stopPress  key down while locked (release stops, unless it was a combo)
//   swallow    key down after a cancel/reset (release does nothing)
export class HoldLock {
  constructor({ now = Date.now, maxTapMs = 250, doubleTapGapMs = 350, enabled = true } = {}) {
    this.now = now;
    this.maxTapMs = maxTapMs;
    this.doubleTapGapMs = doubleTapGapMs;
    this.enabled = enabled;
    this.state = "idle";
    this.pressAt = 0; // when the current press went down
    this.combo = false; // current press fired a toggle combo
    this.lastTap = null; // { ms, upAt } — the last clean short press, a double-tap candidate
  }

  /** Recording is locked on (including the press that locked it). */
  get locked() {
    return this.state === "locked" || this.state === "lockPress" || this.state === "stopPress";
  }

  /** Key is currently down, as far as this machine knows. */
  get pressed() {
    return this.state === "hold" || this.state === "lockPress" || this.state === "stopPress" || this.state === "swallow";
  }

  /**
   * Dictate key pressed. Returns `{ action, tapMs?, gapMs? }`:
   *   "start" — begin a normal hold-to-talk recording
   *   "lock"  — begin a recording and keep it on after release (tapMs/gapMs say why)
   *   "none"  — nothing to do (a press while locked, or a repeat keydown)
   */
  keyDown() {
    const t = this.now();
    switch (this.state) {
      case "idle": {
        const tap = this.lastTap;
        this.lastTap = null;
        this.pressAt = t;
        this.combo = false;
        if (this.enabled && tap && t - tap.upAt <= this.doubleTapGapMs) {
          this.state = "lockPress";
          return { action: "lock", tapMs: tap.ms, gapMs: t - tap.upAt };
        }
        this.state = "hold";
        return { action: "start" };
      }
      case "locked":
        this.state = "stopPress";
        this.pressAt = t;
        this.combo = false;
        return { action: "none" };
      case "hold":
        // Repeat keydown (or a missed keyup). "start" is idempotent in the app —
        // it mirrors the old behavior of calling startCapture on every keydown.
        return { action: this.combo ? "none" : "start" };
      default:
        return { action: "none" }; // lockPress / stopPress / swallow repeats
    }
  }

  /**
   * Dictate key released. Returns `{ action }`:
   *   "stop" — stop the recording and transcribe it
   *   "none" — keep going (the lock press's release, a combo) or nothing to stop
   */
  keyUp() {
    const t = this.now();
    switch (this.state) {
      case "hold": {
        const ms = t - this.pressAt;
        this.lastTap = !this.combo && ms <= this.maxTapMs ? { ms, upAt: t } : null;
        this.state = "idle";
        return { action: "stop" };
      }
      case "lockPress":
        this.state = "locked";
        return { action: "none" };
      case "stopPress":
        if (this.combo) {
          this.state = "locked"; // ⌥ + Page Up while locked: a toggle, not a stop
          return { action: "none" };
        }
        this.state = "idle";
        this.lastTap = null; // the stop tap never starts a new double-tap
        return { action: "stop" };
      case "swallow":
        this.state = "idle";
        return { action: "none" };
      default:
        return { action: "none" }; // idle / locked: a keyup we never saw go down
    }
  }

  /**
   * A toggle combo fired (Page Up/Down with the modifier). Returns `{ action }`:
   *   "abort" — discard the recording this press started (it was a toggle, not speech)
   *   "none"  — leave the recording alone (a locked one keeps going)
   */
  comboPressed() {
    this.lastTap = null;
    switch (this.state) {
      case "hold":
        this.combo = true;
        return { action: "abort" };
      case "lockPress":
        // Double-tap whose second press became a combo: not a lock after all.
        this.state = "hold";
        this.combo = true;
        return { action: "abort" };
      case "stopPress":
        this.combo = true;
        return { action: "none" };
      default:
        return { action: "none" };
    }
  }

  /**
   * Drop out of any lock and forget the double-tap candidate — after a cancel (Esc),
   * the lock's max duration, or a failed recording. If the key is down, its release
   * is swallowed so it can't stop (or start) anything.
   */
  reset() {
    this.lastTap = null;
    this.combo = false;
    this.state = this.pressed ? "swallow" : "idle";
  }
}
