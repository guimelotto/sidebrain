// Live keycode probe. Run it, press any key, and it prints the keycode + the
// matching UiohookKey name (and which modifiers are held). Use it to find the
// codes to put in config.json → app.{captureKeycode,dictateKeycode,
// toggleModifierKeycode,langToggleKeycode,enhanceToggleKeycode}.
//
//   node scripts/keycodes.mjs      (or: npm run keycodes)
//
// macOS will require Input Monitoring / Accessibility for whatever terminal you
// run it from — grant it if prompted, then re-run. Ctrl+C to quit.
import { uIOhook, UiohookKey } from "uiohook-napi";

// Reverse map keycode -> name(s) from UiohookKey (several names can share a code).
const byCode = new Map();
for (const [name, code] of Object.entries(UiohookKey)) {
  if (!byCode.has(code)) byCode.set(code, []);
  byCode.get(code).push(name);
}

console.log("Keycode probe running. Press a key (Ctrl+C to quit).");
console.log("Try: your numpad keys, the calculator key, the screenshot key.\n");

uIOhook.on("keydown", (e) => {
  const names = byCode.get(e.keycode);
  const label = names ? names.join(" / ") : "(no UiohookKey name — special/media key)";
  const mods = [
    e.altKey && "alt",
    e.ctrlKey && "ctrl",
    e.shiftKey && "shift",
    e.metaKey && "meta",
  ]
    .filter(Boolean)
    .join("+");
  console.log(`keycode ${String(e.keycode).padEnd(6)} ${label}${mods ? `   [held: ${mods}]` : ""}`);
});

uIOhook.start();

process.on("SIGINT", () => {
  uIOhook.stop();
  process.exit(0);
});
