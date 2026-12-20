import CoreGraphics
import Foundation

struct ModeEntry: Codable {
  let width: Int
  let height: Int
  let hiDpi: Bool
}

struct ListResponse: Codable {
  let current: ModeEntry
  let modes: [ModeEntry]
}

func emitJSON<T: Encodable>(_ value: T) {
  let encoder = JSONEncoder()
  if let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8) {
    print(text)
  }
}

let args = CommandLine.arguments
let displayID = CGMainDisplayID()

guard args.count >= 2 else {
  fputs("Usage: mac-display-helper <list | set width height hiDpi(0|1)>\n", stderr)
  exit(2)
}

let options: CFDictionary = [
  kCGDisplayShowDuplicateLowResolutionModes as String: true
] as CFDictionary

guard let allModes = CGDisplayCopyAllDisplayModes(displayID, options) as? [CGDisplayMode] else {
  fputs("Unable to enumerate display modes\n", stderr)
  exit(1)
}

if args[1] == "list" {
  guard let cur = CGDisplayCopyDisplayMode(displayID) else {
    fputs("Unable to read current display mode\n", stderr)
    exit(1)
  }
  let current = ModeEntry(
    width: cur.width,
    height: cur.height,
    hiDpi: cur.pixelWidth > cur.width
  )

  var seen = Set<String>()
  var unique: [ModeEntry] = []

  for mode in allModes {
    guard mode.isUsableForDesktopGUI() else { continue }
    guard mode.width >= 1024 && mode.width <= 6016 else { continue }
    let hiDpi = mode.pixelWidth > mode.width
    let key = "\(mode.width)x\(mode.height)@\(hiDpi ? 2 : 1)"
    if seen.contains(key) { continue }
    seen.insert(key)
    unique.append(ModeEntry(width: mode.width, height: mode.height, hiDpi: hiDpi))
  }

  unique.sort {
    if $0.width != $1.width { return $0.width > $1.width }
    if $0.height != $1.height { return $0.height > $1.height }
    return $0.hiDpi && !$1.hiDpi
  }

  emitJSON(ListResponse(current: current, modes: unique))
  exit(0)
}

if args[1] == "set" {
  guard args.count >= 5,
        let targetW = Int(args[2]),
        let targetH = Int(args[3]),
        let hiDpiFlag = Int(args[4]) else {
    fputs("Invalid arguments for set\n", stderr)
    exit(2)
  }
  let wantHiDpi = hiDpiFlag != 0

  let match = allModes.first {
    $0.isUsableForDesktopGUI() &&
    $0.width == targetW &&
    $0.height == targetH &&
    ($0.pixelWidth > $0.width) == wantHiDpi
  } ?? allModes.first {
    $0.isUsableForDesktopGUI() &&
    $0.width == targetW &&
    $0.height == targetH
  }

  guard let chosen = match else {
    fputs("Requested display mode not found\n", stderr)
    exit(1)
  }

  var configRef: CGDisplayConfigRef?
  guard CGBeginDisplayConfiguration(&configRef) == .success, let cfg = configRef else {
    fputs("Failed to begin display configuration\n", stderr)
    exit(1)
  }

  let status = CGConfigureDisplayWithDisplayMode(cfg, displayID, chosen, nil)
  if status != .success {
    CGCancelDisplayConfiguration(cfg)
    fputs("Failed to configure display mode\n", stderr)
    exit(1)
  }

  let commitStatus = CGCompleteDisplayConfiguration(cfg, .forSession)
  if commitStatus != .success {
    fputs("Failed to commit display configuration\n", stderr)
    exit(1)
  }

  print("{\"ok\":true}")
  exit(0)
}

fputs("Unknown subcommand\n", stderr)
exit(2)
