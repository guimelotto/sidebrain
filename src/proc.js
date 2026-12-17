// Safe child-process kill. A ChildProcess whose spawn failed (binary missing) has no pid
// until its "error" event fires, and kill() on it then signals pid 0 — our whole process
// group: the CLI, the shell that ran it, or the tray app itself. Found the hard way:
// a LiveMic test SIGKILLed its own test runner (D38). Every kill goes through here.
export function killProc(child, signal = "SIGTERM") {
  if (!child || !child.pid || child.exitCode != null || child.signalCode != null) return false;
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}
