// Warm whisper (D28): the tray keeps one whisper-server running with the model already
// loaded, so a dictation skips the ~0.5 s model load whisper-cli pays on every run.
// transcribe() (src/capture.js) POSTs to it and falls back to whisper-cli when it isn't
// up, so the CLI keeps working standalone. Bound to 127.0.0.1 only (rule 1).
import { execFile, spawn } from "node:child_process";
import { request } from "node:http";
import { basename } from "node:path";
import { killProc } from "./proc.js";
import { DEFAULT_SERVER_PORT, SERVER_HOST, serverArgs } from "./whisper.js";

/** GET / on the server: true when it answers 200 (it only listens once the model is loaded). */
export function probeServer(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const req = request({ host: SERVER_HOST, port, path: "/", method: "GET", agent: false });
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}

/** PID + command name of whatever listens on `port`, or null. */
function portOwner(port) {
  return new Promise((resolve) => {
    execFile("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], { timeout: 3000 }, (_e, out) => {
      const pid = /^p(\d+)/m.exec(out || "");
      const cmd = /^c(.+)$/m.exec(out || "");
      resolve(pid ? { pid: Number(pid[1]), command: cmd ? cmd[1] : "" } : null);
    });
  });
}

export class WhisperServer {
  constructor({
    bin = "whisper-server",
    model,
    port = DEFAULT_SERVER_PORT,
    vad = [], // vadArgs(...) — empty = no VAD
    threads,
    decode,
    env = process.env,
    log = () => {},
    startTimeoutMs = 60000,
  } = {}) {
    this.bin = bin;
    this.port = port;
    this.args = serverArgs({ model, port, vad, threads, ...(decode ? { decode } : {}) });
    this.env = env;
    this.log = log;
    this.startTimeoutMs = startTimeoutMs;
    this.child = null;
    this.healthy = false;
    this.closed = false;
    this.gaveUp = false; // binary missing — stop retrying, whisper-cli covers it
    this.failures = 0;
    this.restartTimer = null;
    this.killOnExit = () => killProc(this.child, "SIGKILL");
  }

  /** Server is running and answered its health check. */
  get ready() {
    return Boolean(this.child) && this.healthy;
  }

  async start() {
    if (this.closed || this.gaveUp || this.child) return;
    await this.reclaimPort();
    if (this.closed || this.child || this.restartTimer) return; // closed, raced, or port still taken

    const child = spawn(this.bin, this.args, { env: this.env, stdio: ["ignore", "ignore", "pipe"] });
    this.child = child;
    this.healthy = false;
    const t0 = Date.now();
    let stderr = "";
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-500)));
    child.on("error", (e) => {
      if (e.code === "ENOENT") {
        this.gaveUp = true;
        this.log(`whisper server: ${this.bin} not found — dictation uses whisper-cli`);
      } else this.log("whisper server: failed to start: " + e.message);
    });
    child.on("close", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.healthy = false;
      if (this.closed || this.gaveUp) return;
      this.log(`whisper server: exited (${code ?? signal})${stderr ? " — " + stderr.trim().split("\n").pop() : ""}`);
      this.scheduleRestart();
    });
    process.removeListener("exit", this.killOnExit);
    process.once("exit", this.killOnExit); // never leave an orphan holding the port

    // It only listens once the model is loaded, so the first 200 means ready.
    while (this.child === child && !this.healthy && Date.now() - t0 < this.startTimeoutMs) {
      if (await probeServer(this.port)) {
        this.healthy = true;
        this.failures = 0;
        this.log(`whisper server: ready on ${SERVER_HOST}:${this.port} (${Date.now() - t0}ms)`);
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (this.child === child && !this.healthy) {
      this.log(`whisper server: not ready after ${this.startTimeoutMs}ms — restarting`);
      killProc(child, "SIGKILL"); // close → scheduleRestart
    }
  }

  // A whisper-server left over from a crashed tray still holds the port (and may run an
  // older config) — kill it so ours can bind. Anything else on the port is left alone.
  async reclaimPort() {
    const owner = await portOwner(this.port);
    if (!owner) return;
    if (basename(owner.command) !== basename(this.bin)) {
      this.log(`whisper server: port ${this.port} is used by ${owner.command} (${owner.pid}) — not starting`);
      this.scheduleRestart();
      return;
    }
    this.log(`whisper server: stopping leftover ${owner.command} (${owner.pid}) on port ${this.port}`);
    try {
      process.kill(owner.pid, "SIGTERM");
    } catch {
      return;
    }
    for (let i = 0; i < 20 && (await portOwner(this.port)); i++) await new Promise((r) => setTimeout(r, 100));
  }

  // Backoff 1 s, 2 s, 4 s … capped at 30 s, so a server that can't start doesn't spin.
  scheduleRestart() {
    if (this.closed || this.gaveUp || this.restartTimer) return;
    const delay = Math.min(30000, 1000 * 2 ** this.failures++);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.start().catch((e) => this.log("whisper server: start failed: " + e.message));
    }, delay);
  }

  stop() {
    this.closed = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    process.removeListener("exit", this.killOnExit);
    const child = this.child;
    this.child = null;
    this.healthy = false;
    killProc(child, "SIGTERM");
  }
}
