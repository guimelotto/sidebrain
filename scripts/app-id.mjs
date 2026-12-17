// Prints the macOS bundle id for `npm run build:app`: config `app.appId`
// (config.local.json wins over config.json), so a personal id never lives in
// package.json. macOS keys its permission grants to this id (D17, D41).
import { config } from "../src/config.js";

process.stdout.write(String((config.app && config.app.appId) || "app.sidebrain.local").trim());
