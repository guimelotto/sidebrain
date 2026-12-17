// trayicons — draws the menu bar glyphs for the brain tray (D60).
//
// Reads one JSON request on stdin:
//   {"pointSize":14,"textSize":12,"height":22,"scale":2,
//    "items":[{"key":"brain","symbol":"brain"},{"key":"pt","text":"PT"}, …]}
// and writes one JSON reply on stdout:
//   {"height":44,"scale":2,"items":{"brain":{"width":38,"alpha":"<base64>"}, …},"missing":["…"]}
// Each item is an alpha mask (one byte per pixel, rows top to bottom) of the full
// bar height, cropped to the glyph's width. The tray composes the masks into one
// template image, so the system tints it for light and dark menu bars.
// SF Symbols come from the running macOS (NSImage systemSymbolName), so nothing of
// Apple's is stored in the repo. An unknown symbol is listed in "missing" and drawn
// from its "fallback" symbol, if given.
import AppKit
import Foundation

struct Item: Decodable {
  let key: String
  let symbol: String?
  let fallback: String?
  let text: String?
}
struct Request: Decodable {
  let pointSize: Double?
  let textSize: Double?
  let height: Double?
  let scale: Double?
  let weight: String?
  let items: [Item]
}

func fail(_ msg: String) -> Never {
  FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
  exit(1)
}

func weightOf(_ s: String?) -> NSFont.Weight {
  switch s {
  case "light": return .light
  case "medium": return .medium
  case "semibold": return .semibold
  case "bold": return .bold
  default: return .regular
  }
}

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let req = try? JSONDecoder().decode(Request.self, from: input) else { fail("trayicons: bad JSON request") }
let pointSize = CGFloat(req.pointSize ?? 14)
let textSize = CGFloat(req.textSize ?? 12)
let heightPt = CGFloat(req.height ?? 22)
let scale = CGFloat(req.scale ?? 2)
let weight = weightOf(req.weight)
let heightPx = Int((heightPt * scale).rounded())

// Draws `draw` (in points, origin bottom-left) into a heightPx-tall alpha mask that is
// `widthPt` wide, and returns the mask bytes (top row first).
func mask(widthPt: CGFloat, _ draw: () -> Void) -> (Int, Data) {
  let widthPx = max(1, Int((widthPt * scale).rounded(.up)))
  // RGBA canvas: NSImage won't draw symbol images into an alpha-only context.
  guard let ctx = CGContext(data: nil, width: widthPx, height: heightPx, bitsPerComponent: 8,
                            bytesPerRow: widthPx * 4, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { fail("trayicons: no context") }
  ctx.scaleBy(x: scale, y: scale)
  let gctx = NSGraphicsContext(cgContext: ctx, flipped: false)
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = gctx
  draw()
  NSGraphicsContext.restoreGraphicsState()
  // Bitmap memory starts with the top row.
  let rgba = ctx.data!.assumingMemoryBound(to: UInt8.self)
  var alpha = [UInt8](repeating: 0, count: widthPx * heightPx)
  for i in 0..<(widthPx * heightPx) { alpha[i] = rgba[i * 4 + 3] }
  return (widthPx, Data(alpha))
}

func symbolImage(_ name: String) -> NSImage? {
  guard let base = NSImage(systemSymbolName: name, accessibilityDescription: nil) else { return nil }
  let conf = NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)
  return base.withSymbolConfiguration(conf)
}

var out: [String: [String: Any]] = [:]
var missing: [String] = []
for item in req.items {
  if let text = item.text {
    let font = NSFont.systemFont(ofSize: textSize, weight: .semibold)
    let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: NSColor.black]
    let str = NSAttributedString(string: text, attributes: attrs)
    let size = str.size()
    // Center the capitals on the bar's middle, like the symbols.
    let baseline = (heightPt - font.capHeight) / 2
    let (w, data) = mask(widthPt: ceil(size.width)) {
      str.draw(at: NSPoint(x: 0, y: baseline + font.descender))
    }
    out[item.key] = ["width": w, "alpha": data.base64EncodedString()]
    continue
  }
  var img: NSImage? = nil
  if let s = item.symbol { img = symbolImage(s) }
  if img == nil {
    missing.append(item.symbol ?? item.key)
    if let f = item.fallback { img = symbolImage(f) }
  }
  guard let image = img else {
    out[item.key] = ["width": 0, "alpha": ""]
    continue
  }
  let size = image.size
  let (w, data) = mask(widthPt: ceil(size.width)) {
    let rect = NSRect(x: (ceil(size.width) - size.width) / 2, y: (heightPt - size.height) / 2,
                      width: size.width, height: size.height)
    image.draw(in: rect)
  }
  out[item.key] = ["width": w, "alpha": data.base64EncodedString()]
}

let reply: [String: Any] = ["height": heightPx, "scale": scale, "items": out, "missing": missing]
let json = try! JSONSerialization.data(withJSONObject: reply)
FileHandle.standardOutput.write(json)
