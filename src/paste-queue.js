// Ordering gate for inline dictation: decides WHEN a transcript may be pasted.
//
// Why this exists (bug found 2026-09-11): the dictate key (Right ⌥) can drop and
// re-fire mid-sentence, so one spoken sentence becomes two recordings ~0.3s apart.
// Transcription takes ~1.1s, so chunk 1's paste fired while the user was ALREADY
// holding the key again for chunk 2 — the synthetic ⌘V reached the app as ⌥⌘V and
// pasted nothing, and 600ms later the old clipboard was restored, so chunk 1's text
// was gone for good. Only the tail of the sentence ever landed.
//
// The rule: never paste while the dictate key is down or a transcription is still
// running. Whatever piles up in the meantime is joined and pasted once, in order.
// That fixes the swallowed paste AND re-joins a split hold, with no timers and no
// guesswork about which chunks "belong together" — if they overlapped the hold,
// they belong together.
//
// Pure state machine, no Electron and no I/O, so the app's trickiest ordering logic
// is testable (tests/paste-queue.test.mjs). app/main.js owns the side effects.
export class PasteQueue {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.chunks = []; // transcripts waiting to be pasted, in spoken order
    this.enhanced = false; // any chunk refined → the paste reports as refined
    this.inFlight = 0; // transcriptions started but not finished
    this.keyHeld = false; // dictate key currently down
    this.lastUpAt = null; // when it was last released (ms)
  }

  get size() {
    return this.chunks.length;
  }

  /**
   * Dictate key pressed. Returns `{ repeat, gapMs }` — `repeat` is true for an
   * auto-repeat keydown while already held (ignore it), and `gapMs` is how long
   * ago the key was released. A gap under ~700ms means the key almost certainly
   * dropped on its own mid-sentence rather than being re-pressed on purpose.
   */
  keyDown() {
    if (this.keyHeld) return { repeat: true, gapMs: null };
    this.keyHeld = true;
    return { repeat: false, gapMs: this.lastUpAt == null ? null : this.now() - this.lastUpAt };
  }

  /** Dictate key released. Returns `{ repeat }` — true if it wasn't down. */
  keyUp() {
    if (!this.keyHeld) return { repeat: true };
    this.keyHeld = false;
    this.lastUpAt = this.now();
    return { repeat: false };
  }

  /** A transcription has been handed to the CLI. Must be paired with endInFlight(). */
  beginInFlight() {
    this.inFlight += 1;
  }

  /** That transcription finished — success, failure or dropped alike. */
  endInFlight() {
    if (this.inFlight > 0) this.inFlight -= 1;
  }

  /** Queue a transcript. Blank text is dropped (whisper heard no speech). */
  push(text, enhanced = false) {
    const t = String(text == null ? "" : text).trim();
    if (!t) return false;
    this.chunks.push(t);
    if (enhanced) this.enhanced = true;
    return true;
  }

  /** True when there is text to paste and nothing is still in progress. */
  ready() {
    return this.chunks.length > 0 && !this.keyHeld && this.inFlight === 0;
  }

  /** Drain the queue into one block of text. Safe to call when empty. */
  take() {
    const text = this.chunks.join(" ").replace(/[ \t]+/g, " ").trim();
    const enhanced = this.enhanced;
    this.chunks = [];
    this.enhanced = false;
    return { text, enhanced };
  }
}
