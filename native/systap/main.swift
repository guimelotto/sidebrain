// systap — stream live audio to stdout as raw interleaved float32 PCM, straight from Core Audio.
//
//   systap                  the Mac's system audio (everything playing out of the speakers or
//                           headphones), via a Core Audio process tap (macOS 14.2+) — no virtual
//                           driver (BlackHole) needed
//   systap --mic "<name>"   one input device (a mic), by its Core Audio name
//   systap --mic-users      print which processes are capturing audio input right now, as
//                           JSON [{"pid":123,"bundle":"com.google.Chrome.helper","path":"/Applications/…"}], and exit
//                           (meeting auto-start, D39)
//
// Why a mic mode: ffmpeg's avfoundation input keeps only the latest audio buffer, so any read
// that runs late overwrites one — measured ~10% of a mic's audio lost in 10.7 ms holes (D36).
// An IOProc here copies every buffer into a queue, so nothing is dropped.
//
// stdout: raw f32le PCM, interleaved
// stderr: first line is JSON {"rate":48000,"channels":2,"format":"f32le"}, then errors
//
// Stops cleanly on SIGINT/SIGTERM or when stdout closes. The parent (brain) pipes stdout into
// ffmpeg, which resamples to 16 kHz mono for whisper.
//
// Build: npm run build:systap

import AudioToolbox
import CoreAudio
import Foundation

func fail(_ msg: String, _ status: OSStatus = 0) -> Never {
  FileHandle.standardError.write("systap: \(msg)\(status != 0 ? " (OSStatus \(status))" : "")\n".data(using: .utf8)!)
  exit(1)
}

func propAddress(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal)
  -> AudioObjectPropertyAddress
{
  AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

// Plain-value properties only (IDs, stream formats); CF objects go through Unmanaged below.
func getProp<T>(
  _ obj: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T,
  scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
) -> T {
  var addr = propAddress(selector, scope)
  var value = initial
  var size = UInt32(MemoryLayout<T>.size)
  let st = withUnsafeMutableBytes(of: &value) {
    AudioObjectGetPropertyData(obj, &addr, 0, nil, &size, $0.baseAddress!)
  }
  if st != noErr { fail("read property \(selector)", st) }
  return value
}

func getString(_ obj: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
  var addr = propAddress(selector)
  var str: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  let st = AudioObjectGetPropertyData(obj, &addr, 0, nil, &size, &str)
  guard st == noErr, let str else { return nil }
  return str.takeRetainedValue() as String
}

func allDevices() -> [AudioObjectID] {
  var addr = propAddress(kAudioHardwarePropertyDevices)
  var size: UInt32 = 0
  let sys = AudioObjectID(kAudioObjectSystemObject)
  guard AudioObjectGetPropertyDataSize(sys, &addr, 0, nil, &size) == noErr else { return [] }
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(sys, &addr, 0, nil, &size, &ids) == noErr else { return [] }
  return ids
}

/// Channels per input buffer (one entry per stream), e.g. [1] or [2] or [1, 1].
func inputChannels(_ dev: AudioObjectID) -> [Int] {
  var addr = propAddress(kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeInput)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(dev, &addr, 0, nil, &size) == noErr, size > 0 else { return [] }
  let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: 16)
  defer { raw.deallocate() }
  guard AudioObjectGetPropertyData(dev, &addr, 0, nil, &size, raw) == noErr else { return [] }
  let abl = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
  return abl.map { Int($0.mNumberChannels) }
}

func checkFloat32(_ f: AudioStreamBasicDescription, _ what: String) {
  if f.mFormatID != kAudioFormatLinearPCM || f.mFormatFlags & kAudioFormatFlagIsFloat == 0 || f.mBitsPerChannel != 32 {
    fail("unexpected \(what) format \(f)")
  }
}

// --- 0. --mic-users: a one-shot listing, no audio
let args = CommandLine.arguments
if args.contains("--mic-users") {
  var addr = propAddress(kAudioHardwarePropertyProcessObjectList)
  var size: UInt32 = 0
  let sys = AudioObjectID(kAudioObjectSystemObject)
  var ids: [AudioObjectID] = []
  if AudioObjectGetPropertyDataSize(sys, &addr, 0, nil, &size) == noErr {
    ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    if AudioObjectGetPropertyData(sys, &addr, 0, nil, &size, &ids) != noErr { ids = [] }
  }
  var users: [[String: Any]] = []
  for id in ids {
    var running: UInt32 = 0
    var a = propAddress(kAudioProcessPropertyIsRunningInput)
    var sz = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectGetPropertyData(id, &a, 0, nil, &sz, &running) == noErr, running != 0 else { continue }
    var pid: pid_t = 0
    var pa = propAddress(kAudioProcessPropertyPID)
    var psz = UInt32(MemoryLayout<pid_t>.size)
    _ = AudioObjectGetPropertyData(id, &pa, 0, nil, &psz, &pid)
    // The executable path too: a helper process may report no bundle ID.
    var path = [CChar](repeating: 0, count: 4096)
    let plen = proc_pidpath(pid, &path, UInt32(path.count))
    users.append([
      "pid": Int(pid),
      "bundle": getString(id, kAudioProcessPropertyBundleID) ?? "",
      "path": plen > 0 ? String(cString: path) : "",
    ])
  }
  FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: users))
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
  exit(0)
}

// --- 1. pick the source: a mic, or a process tap wrapped in a private aggregate device
var micName: String? = nil
if let i = args.firstIndex(of: "--mic") {
  guard i + 1 < args.count else { fail("--mic needs a device name") }
  micName = args[i + 1]
}

var deviceID = AudioObjectID(kAudioObjectUnknown)
var rate = 0
var outChannels = 0
var cleanup: () -> Void = {}

if let micName {
  let inputs = allDevices().filter { !inputChannels($0).isEmpty }
  guard let dev = inputs.first(where: { getString($0, kAudioObjectPropertyName) == micName }) else {
    let names = inputs.compactMap { getString($0, kAudioObjectPropertyName) }
    fail("no input device named \"\(micName)\" (inputs: \(names.joined(separator: ", ")))")
  }
  deviceID = dev
  let f: AudioStreamBasicDescription = getProp(
    dev, kAudioDevicePropertyStreamFormat, AudioStreamBasicDescription(), scope: kAudioObjectPropertyScopeInput)
  checkFloat32(f, "mic")
  rate = Int(f.mSampleRate)
  let chans = inputChannels(dev)
  // One interleaved stream, or several mono streams we interleave ourselves.
  outChannels = chans.count == 1 ? chans[0] : chans.count
} else {
  let tapDesc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
  tapDesc.uuid = UUID()
  tapDesc.muteBehavior = .unmuted
  tapDesc.isPrivate = true
  tapDesc.name = "brain-systap"

  var tapID = AudioObjectID(kAudioObjectUnknown)
  var st = AudioHardwareCreateProcessTap(tapDesc, &tapID)
  if st != noErr { fail("create process tap", st) }

  let f: AudioStreamBasicDescription = getProp(tapID, kAudioTapPropertyFormat, AudioStreamBasicDescription())
  checkFloat32(f, "tap")
  rate = Int(f.mSampleRate)
  outChannels = Int(f.mChannelsPerFrame)

  // Clocked by the current output device.
  let outDev: AudioObjectID = getProp(
    AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0))
  guard let outUID = getString(outDev, kAudioDevicePropertyDeviceUID) else { fail("read output device UID") }
  let aggDesc: [String: Any] = [
    kAudioAggregateDeviceNameKey: "brain-systap",
    kAudioAggregateDeviceUIDKey: UUID().uuidString,
    kAudioAggregateDeviceMainSubDeviceKey: outUID,
    kAudioAggregateDeviceIsPrivateKey: true,
    kAudioAggregateDeviceIsStackedKey: false,
    kAudioAggregateDeviceTapAutoStartKey: true,
    kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outUID]],
    kAudioAggregateDeviceTapListKey: [
      [kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: tapDesc.uuid.uuidString]
    ],
  ]
  st = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &deviceID)
  if st != noErr {
    AudioHardwareDestroyProcessTap(tapID)
    fail("create aggregate device", st)
  }
  let aggID = deviceID
  cleanup = {
    AudioHardwareDestroyAggregateDevice(aggID)
    AudioHardwareDestroyProcessTap(tapID)
  }
}

// --- 2. IO proc: copy each input buffer to stdout (interleaving planar data)
signal(SIGPIPE, SIG_IGN)
let out = FileHandle.standardOutput
let writer = DispatchQueue(label: "systap.writer")
var stdoutClosed = false

var procID: AudioDeviceIOProcID?
var st = AudioDeviceCreateIOProcIDWithBlock(&procID, deviceID, nil) { _, inData, _, _, _ in
  let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
  var data: Data
  if abl.count == 1 {
    guard let b = abl.first, let p = b.mData else { return }
    data = Data(bytes: p, count: Int(b.mDataByteSize))
  } else {
    let frames = Int(abl[0].mDataByteSize) / 4
    var mixed = [Float](repeating: 0, count: frames * abl.count)
    for (c, b) in abl.enumerated() {
      guard let p = b.mData?.assumingMemoryBound(to: Float.self) else { continue }
      for f in 0..<min(frames, Int(b.mDataByteSize) / 4) { mixed[f * abl.count + c] = p[f] }
    }
    data = mixed.withUnsafeBytes { Data($0) }
  }
  writer.async {
    if stdoutClosed { return }
    do { try out.write(contentsOf: data) } catch {
      stdoutClosed = true
      cleanup()
      exit(0)
    }
  }
}
if st != noErr {
  cleanup()
  fail("create IO proc", st)
}

st = AudioDeviceStart(deviceID, procID)
if st != noErr {
  cleanup()
  fail("start device", st)
}

let header = "{\"rate\":\(rate),\"channels\":\(outChannels),\"format\":\"f32le\"}\n"
FileHandle.standardError.write(header.data(using: .utf8)!)

// --- 3. run until told to stop
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGINT, SIGTERM] {
  signal(sig, SIG_IGN)
  let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
  src.setEventHandler {
    AudioDeviceStop(deviceID, procID)
    if let procID { AudioDeviceDestroyIOProcID(deviceID, procID) }
    writer.sync {}
    cleanup()
    exit(0)
  }
  src.resume()
  signalSources.append(src)
}
dispatchMain()
