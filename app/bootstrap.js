// Imported first by app/main.js, before any ../src module evaluates, so config.js
// resolves config.json and data/ from the project dir — not from inside the .app bundle.
import { app } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Packaged app: `npm run build:app` stamps the project dir into the bundled
// package.json as brainHome (electron-builder extraMetadata), so no path is
// hard-coded here (D41). Override with the BRAIN_HOME env var if you move the project.
function packagedHome() {
  try {
    const pkg = JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8"));
    if (pkg.brainHome) return pkg.brainHome;
  } catch {
    /* fall through */
  }
  throw new Error("Sidebrain.app doesn't know where the project is. Rebuild with `npm run build:app`, or set BRAIN_HOME.");
}

if (!process.env.BRAIN_HOME) {
  process.env.BRAIN_HOME = app.isPackaged
    ? packagedHome()
    : // Dev (`npm run app`): parent of app/ — the project root.
      fileURLToPath(new URL("..", import.meta.url));
}
