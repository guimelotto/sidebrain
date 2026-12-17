// Mic selection (D27): away from the desk the preferred mic (a USB desk mic) isn't plugged
// in and the app recorded nothing. pickDevice must fall back to the built-in mic,
// never to a virtual device, and honor a manual menu choice while it's connected.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { freshHome, cleanup } from "./helpers.mjs";

const home = freshHome();
const { parseAudioDevices, pickDevice, specToName, readMicChoice, writeMicChoice } = await import(
  "../src/mic-devices.js"
);
after(() => cleanup(home));

// Real `ffmpeg -f avfoundation -list_devices true -i ""` stderr (2026-09-28).
const LISTING = `[AVFoundation indev @ 0x970c18140] AVFoundation video devices:
[AVFoundation indev @ 0x970c18140] [0] MacBook Pro Camera
[AVFoundation indev @ 0x970c18140] [2] Capture screen 0
[AVFoundation indev @ 0x970c18140] AVFoundation audio devices:
[AVFoundation indev @ 0x970c18140] [0] USB Desk Mic
[AVFoundation indev @ 0x970c18140] [1] BlackHole 2ch
[AVFoundation indev @ 0x970c18140] [2] MacBook Pro Microphone
[in#0 @ 0x970c18000] Error opening input: Input/output error
Error opening input file .`;

const DESK = ["USB Desk Mic", "BlackHole 2ch", "MacBook Pro Microphone"];
const AWAY = ["BlackHole 2ch", "MacBook Pro Microphone"];
const PREF = "USB Desk Mic";

test("parseAudioDevices keeps only audio inputs, in order", () => {
  assert.deepEqual(parseAudioDevices(LISTING), DESK);
});

test("parseAudioDevices on empty/garbage output is an empty list", () => {
  assert.deepEqual(parseAudioDevices(""), []);
  assert.deepEqual(parseAudioDevices("ffmpeg: command not found"), []);
});

test("specToName strips the avfoundation colon", () => {
  assert.equal(specToName(":USB Desk Mic"), PREF);
  assert.equal(specToName("MacBook Pro Microphone"), "MacBook Pro Microphone");
});

test("auto uses the desk mic when it's connected", () => {
  assert.equal(pickDevice({ available: DESK, choice: "auto", preferred: PREF }), PREF);
});

test("auto falls back to the built-in mic away from the desk, never a virtual one", () => {
  assert.equal(pickDevice({ available: AWAY, choice: "auto", preferred: PREF }), "MacBook Pro Microphone");
});

test("a manual choice wins while it's connected", () => {
  assert.equal(
    pickDevice({ available: DESK, choice: "MacBook Pro Microphone", preferred: PREF }),
    "MacBook Pro Microphone",
  );
  assert.equal(pickDevice({ available: DESK, choice: "BlackHole 2ch", preferred: PREF }), "BlackHole 2ch");
});

test("an unplugged manual choice falls back like auto", () => {
  assert.equal(pickDevice({ available: AWAY, choice: "AirPods Pro", preferred: PREF }), "MacBook Pro Microphone");
});

test("only virtual devices (or none) → null, so the app says 'no microphone'", () => {
  assert.equal(pickDevice({ available: ["BlackHole 2ch"], preferred: PREF }), null);
  assert.equal(pickDevice({ available: [], preferred: PREF }), null);
});

test("no built-in mic → first real device", () => {
  assert.equal(pickDevice({ available: ["BlackHole 2ch", "Yeti"], preferred: PREF }), "Yeti");
});

test("mic choice persists, and defaults to auto", () => {
  assert.equal(readMicChoice(), "auto");
  writeMicChoice("MacBook Pro Microphone");
  assert.equal(readMicChoice(), "MacBook Pro Microphone");
  writeMicChoice("auto");
  assert.equal(readMicChoice(), "auto");
});
