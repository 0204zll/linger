import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import Darwin
import Foundation
import ScreenCaptureKit

// Multi-window macOS 14+ ScreenCaptureKit capture watcher.
//
// Reads JSON-line commands from stdin:
//   {"watch": 12345, "pid": 420, "app_name": "Notes", "bundle_id": "com.apple.Notes"}
//   {"watch": 12345}
//   {"stop": 12345}
//   {"stop_app": {"pid": 420, "bundle_id": "com.apple.Notes"}}
//   {"stop_all": true}
//
// Emits JSON-line notifications to stdout:
//   {"stopped_by_user": 12345, "pid": 420, "bundle_id": "com.apple.Notes"}
//   {"stopped": 12345, "pid": 420, "bundle_id": "com.apple.Notes"}
//
// Holding an SCStream per controlled window displays macOS's native multi-window
// ScreenCaptureKit indicator logo, popover previews, and native "Stop Sharing"
// control (delivering SCStreamError.userStopped / -3817) without drawing any
// custom floating border overlay.

private let userStoppedCode = -3817

private func emitJSON(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          var line = String(data: data, encoding: .utf8) else {
        return
    }
    line.append("\n")
    try? FileHandle.standardOutput.write(contentsOf: Data(line.utf8))
}

@available(macOS 14.0, *)
private final class WindowStreamDelegate: NSObject, SCStreamDelegate, SCStreamOutput {
    let windowID: UInt32
    let token: UUID
    let onStopped: (UInt32, UUID, Bool) -> Void

    init(windowID: UInt32, token: UUID, onStopped: @escaping (UInt32, UUID, Bool) -> Void) {
        self.windowID = windowID
        self.token = token
        self.onStopped = onStopped
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let nsError = error as NSError
        let stoppedByUser = nsError.code == userStoppedCode
        onStopped(windowID, token, stoppedByUser)
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        // No-op consumer prevents ScreenCaptureKit dropped-frame warnings while
        // keeping the native per-window preview and sharing indicator alive.
    }
}

@available(macOS 14.0, *)
private struct ActiveWindow {
    let windowID: UInt32
    let token: UUID
    var pid: Int
    var appName: String
    var bundleID: String
    var stream: SCStream?
    var delegate: WindowStreamDelegate?
}

@available(macOS 14.0, *)
private func makeStreamConfiguration(for window: SCWindow) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.showsCursor = false
    config.shouldBeOpaque = false
    config.ignoreShadowsSingleWindow = true
    config.queueDepth = 5
    config.minimumFrameInterval = CMTime(value: 1, timescale: 15)

    // Scale proportionally to the window's frame clamped to max 1280px,
    // minimum 320x200, and even pixel dimensions for crisp previews.
    let backingScale: CGFloat = 2.0
    let rawWidth = max(window.frame.width, 1.0) * backingScale
    let rawHeight = max(window.frame.height, 1.0) * backingScale
    let maxSide = max(rawWidth, rawHeight)
    let ratio = maxSide > 1280.0 ? (1280.0 / maxSide) : 1.0
    let clampedWidth = max(320, min(1280, Int((rawWidth * ratio).rounded())))
    let clampedHeight = max(200, min(1280, Int((rawHeight * ratio).rounded())))
    config.width = (clampedWidth / 2) * 2
    config.height = (clampedHeight / 2) * 2
    return config
}

@available(macOS 14.0, *)
private final class WindowShareManager: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.heylinger.window-share")
    private let sampleQueue = DispatchQueue(label: "com.heylinger.window-share.samples", qos: .utility)
    private var streamsByWindowID: [UInt32: ActiveWindow] = [:]

    func watch(windowID: UInt32, pid: Int, appName: String, bundleID: String) {
        guard windowID != 0 else { return }
        queue.async { [weak self] in
            guard let self else { return }
            if var existing = self.streamsByWindowID[windowID] {
                if pid > 0 { existing.pid = pid }
                if !appName.isEmpty { existing.appName = appName }
                if !bundleID.isEmpty { existing.bundleID = bundleID }
                self.streamsByWindowID[windowID] = existing
                return
            }

            let token = UUID()
            let entry = ActiveWindow(
                windowID: windowID,
                token: token,
                pid: pid,
                appName: appName,
                bundleID: bundleID,
                stream: nil,
                delegate: nil
            )
            self.streamsByWindowID[windowID] = entry

            Task { [weak self] in
                guard let self else { return }
                do {
                    let content = try await SCShareableContent.excludingDesktopWindows(
                        false,
                        onScreenWindowsOnly: false
                    )
                    guard let window = content.windows.first(where: { $0.windowID == windowID }) else {
                        self.clearIfMatching(windowID: windowID, token: token)
                        return
                    }
                    let filter = SCContentFilter(desktopIndependentWindow: window)
                    let config = makeStreamConfiguration(for: window)
                    let delegate = WindowStreamDelegate(windowID: windowID, token: token) { [weak self] id, tok, byUser in
                        self?.handleStopped(windowID: id, token: tok, byUser: byUser)
                    }
                    let stream = SCStream(filter: filter, configuration: config, delegate: delegate)
                    try stream.addStreamOutput(delegate, type: .screen, sampleHandlerQueue: self.sampleQueue)

                    let shouldStart: Bool = self.queue.sync {
                        guard var current = self.streamsByWindowID[windowID], current.token == token else {
                            return false
                        }
                        if current.pid == 0, let owningApp = window.owningApplication {
                            current.pid = Int(owningApp.processID)
                        }
                        if current.bundleID.isEmpty, let owningApp = window.owningApplication {
                            current.bundleID = owningApp.bundleIdentifier
                        }
                        if current.appName.isEmpty, let owningApp = window.owningApplication {
                            current.appName = owningApp.applicationName
                        }
                        current.stream = stream
                        current.delegate = delegate
                        self.streamsByWindowID[windowID] = current
                        return true
                    }
                    guard shouldStart else {
                        return
                    }
                    try await stream.startCapture()
                    let stillActive: Bool = self.queue.sync {
                        self.streamsByWindowID[windowID]?.token == token
                    }
                    if !stillActive {
                        try? await stream.stopCapture()
                    }
                } catch {
                    self.clearIfMatching(windowID: windowID, token: token)
                }
            }
        }
    }

    func stop(windowID: UInt32) {
        guard windowID != 0 else { return }
        queue.async { [weak self] in
            guard let self, let removed = self.streamsByWindowID.removeValue(forKey: windowID) else {
                return
            }
            self.teardown(entries: [removed], wait: false)
        }
    }

    func stopApp(pid: Int, bundleID: String) {
        let normalizedBundle = bundleID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard pid > 0 || !normalizedBundle.isEmpty else { return }
        queue.async { [weak self] in
            guard let self else { return }
            var removed: [ActiveWindow] = []
            for (id, entry) in self.streamsByWindowID {
                let pidMatches = pid > 0 && entry.pid == pid
                let bundleMatches = !normalizedBundle.isEmpty && entry.bundleID.lowercased() == normalizedBundle
                if pidMatches || bundleMatches {
                    removed.append(entry)
                    self.streamsByWindowID.removeValue(forKey: id)
                }
            }
            if !removed.isEmpty {
                self.teardown(entries: removed, wait: false)
            }
        }
    }

    func stopAll(wait: Bool) {
        let removed: [ActiveWindow] = queue.sync {
            let entries = Array(streamsByWindowID.values)
            streamsByWindowID.removeAll()
            return entries
        }
        guard !removed.isEmpty else { return }
        teardown(entries: removed, wait: wait)
    }

    private func teardown(entries: [ActiveWindow], wait: Bool) {
        let streams = entries.compactMap(\.stream)
        guard !streams.isEmpty else { return }
        if wait {
            let group = DispatchGroup()
            for stream in streams {
                group.enter()
                Task {
                    try? await stream.stopCapture()
                    group.leave()
                }
            }
            _ = group.wait(timeout: .now() + .seconds(2))
        } else {
            for stream in streams {
                Task {
                    try? await stream.stopCapture()
                }
            }
        }
    }

    private func clearIfMatching(windowID: UInt32, token: UUID) {
        queue.async { [weak self] in
            guard let self,
                  let current = self.streamsByWindowID[windowID],
                  current.token == token else {
                return
            }
            self.streamsByWindowID.removeValue(forKey: windowID)
            emitJSON([
                "stopped": windowID,
                "pid": current.pid,
                "bundle_id": current.bundleID,
            ])
        }
    }

    private func handleStopped(windowID: UInt32, token: UUID, byUser: Bool) {
        queue.async { [weak self] in
            guard let self,
                  let current = self.streamsByWindowID[windowID],
                  current.token == token else {
                return
            }
            let pid = current.pid
            let bundleID = current.bundleID
            self.streamsByWindowID.removeValue(forKey: windowID)
            emitJSON([
                byUser ? "stopped_by_user" : "stopped": windowID,
                "pid": pid,
                "bundle_id": bundleID,
            ])
        }
    }
}

// BEGIN LINGER_MAC_CG_QUERY
private let macCGQueryReadyProtocol = "linger-cg-query-v1"

private func emitMacCGQueryJSON(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          var line = String(data: data, encoding: .utf8) else {
        return
    }
    line.append("\n")
    try? FileHandle.standardOutput.write(contentsOf: Data(line.utf8))
}

private func sanitizeFiniteDouble(_ value: Double, fallback: Double = 0.0) -> Double {
    value.isFinite ? value : fallback
}

@_silgen_name("_AXUIElementGetWindow")
private func lingerCGQueryAXGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

private struct MacAXWindowMeta {
    let title: String
    let subrole: String
}

private func queryAXWindowMetaByID(pid: Int, targetWIDs: Set<CGWindowID>) -> [CGWindowID: MacAXWindowMeta] {
    guard pid > 0, pid <= Int(Int32.max), !targetWIDs.isEmpty, AXIsProcessTrusted() else {
        return [:]
    }
    let totalBudgetNs: UInt64 = 250_000_000
    let deadlineNs = DispatchTime.now().uptimeNanoseconds &+ totalBudgetNs
    func remainingTimeoutSeconds() -> Float? {
        let now = DispatchTime.now().uptimeNanoseconds
        if now >= deadlineNs {
            return nil
        }
        let remSec = Float(Double(deadlineNs - now) / 1_000_000_000.0)
        return remSec > 0 ? min(0.25, remSec) : nil
    }
    guard let appTimeout = remainingTimeoutSeconds() else {
        return [:]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, appTimeout)
    var rawWindows: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
          let axWindows = rawWindows as? [AXUIElement] else {
        return [:]
    }
    var out: [CGWindowID: MacAXWindowMeta] = [:]
    for axWin in axWindows {
        guard let widTimeout = remainingTimeoutSeconds() else {
            break
        }
        AXUIElementSetMessagingTimeout(axWin, widTimeout)
        var wid: CGWindowID = 0
        guard lingerCGQueryAXGetWindow(axWin, &wid) == .success, wid > 0, targetWIDs.contains(wid) else {
            continue
        }
        guard let titleTimeout = remainingTimeoutSeconds() else {
            break
        }
        AXUIElementSetMessagingTimeout(axWin, titleTimeout)
        var rawTitle: CFTypeRef?
        _ = AXUIElementCopyAttributeValue(axWin, kAXTitleAttribute as CFString, &rawTitle)
        let axTitle = ((rawTitle as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var resolvedTitle = axTitle
        var subrole = ""
        if resolvedTitle.isEmpty {
            guard let descTimeout = remainingTimeoutSeconds() else {
                break
            }
            AXUIElementSetMessagingTimeout(axWin, descTimeout)
            var rawDesc: CFTypeRef?
            _ = AXUIElementCopyAttributeValue(axWin, kAXDescriptionAttribute as CFString, &rawDesc)
            resolvedTitle = ((rawDesc as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if resolvedTitle.isEmpty {
            guard let subroleTimeout = remainingTimeoutSeconds() else {
                break
            }
            AXUIElementSetMessagingTimeout(axWin, subroleTimeout)
            var rawSubrole: CFTypeRef?
            _ = AXUIElementCopyAttributeValue(axWin, kAXSubroleAttribute as CFString, &rawSubrole)
            subrole = ((rawSubrole as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        out[wid] = MacAXWindowMeta(title: resolvedTitle, subrole: subrole)
        if out.count >= targetWIDs.count {
            break
        }
    }
    return out
}

private func fallbackAXPanelTitle(_ meta: MacAXWindowMeta?) -> String {
    guard let meta else {
        return ""
    }
    if !meta.title.isEmpty {
        return meta.title
    }
    switch meta.subrole {
    case "AXFloatingWindow", "AXSystemFloatingWindow", "AXDialog", "AXSystemDialog":
        return meta.subrole
    default:
        return ""
    }
}

private func queryWindowDisplayInfo(pid: Int, windowID: Int64) -> [String: Any] {
    guard pid > 0, windowID > 0, windowID <= Int64(UInt32.max) else {
        return ["found": false]
    }
    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowID)) as? [[String: Any]] ?? []
    guard let w = list.first else {
        return ["found": false]
    }
    guard let ownerPID = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue,
          ownerPID == pid else {
        return ["found": false]
    }
    let bounds = w[kCGWindowBounds as String] as? [String: Any]
    let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
    let width = sanitizeFiniteDouble((bounds?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
    let height = sanitizeFiniteDouble((bounds?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
    // Treat omitted kCGWindowIsOnscreen as off-screen to match windowDisplayScript.
    let onScreen = (w[kCGWindowIsOnscreen as String] as? Bool) == true
    let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
    return [
        "found": true,
        "on_screen": onScreen,
        "layer": layer,
        "alpha": alpha,
        "width": width,
        "height": height,
    ]
}

private func queryModalPanels(pid: Int, layers: [Int], allowAXFallback: Bool = false) -> [[String: Any]] {
    guard pid > 0, !layers.isEmpty else {
        return []
    }
    let layerSet = Set(layers)
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    var pendingIndices: [(index: Int, wid: CGWindowID)] = []
    var out: [[String: Any]] = []
    for w in list {
        guard let ownerPID = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue,
              ownerPID == pid,
              let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue,
              layerSet.contains(layer) else {
            continue
        }
        if (w[kCGWindowIsOnscreen as String] as? Bool) == false {
            continue
        }
        let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
        if alpha <= 0.01 {
            continue
        }
        let bounds = w[kCGWindowBounds as String] as? [String: Any]
        let width = sanitizeFiniteDouble((bounds?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
        let height = sanitizeFiniteDouble((bounds?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
        if width <= 40.0 || height <= 40.0 {
            continue
        }
        guard let windowNumber = w[kCGWindowNumber as String] as? NSNumber else {
            continue
        }
        let title = (w[kCGWindowName as String] as? String) ?? ""
        let idx = out.count
        if allowAXFallback && title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            pendingIndices.append((index: idx, wid: windowNumber.uint32Value))
        }
        out.append([
            "window_id": windowNumber,
            "title": title,
            "layer": layer,
            "width": width,
            "height": height,
            "alpha": alpha,
        ])
    }
    if allowAXFallback && !pendingIndices.isEmpty {
        let targetWIDs = Set(pendingIndices.map(\.wid))
        let axByWID = queryAXWindowMetaByID(pid: pid, targetWIDs: targetWIDs)
        for pending in pendingIndices {
            let resolved = fallbackAXPanelTitle(axByWID[pending.wid])
            if !resolved.isEmpty {
                out[pending.index]["title"] = resolved
            }
        }
    }
    return out
}

private func queryAllFloatingPanels(layer: Int) -> [[String: Any]] {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    var out: [[String: Any]] = []
    for w in list {
        guard let winLayer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue,
              winLayer == layer else {
            continue
        }
        if (w[kCGWindowIsOnscreen as String] as? Bool) == false {
            continue
        }
        let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
        if pid <= 0 {
            continue
        }
        let title = (w[kCGWindowName as String] as? String) ?? ""
        if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            continue
        }
        let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
        if alpha <= 0.01 {
            continue
        }
        let bounds = w[kCGWindowBounds as String] as? [String: Any]
        let width = sanitizeFiniteDouble((bounds?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
        let height = sanitizeFiniteDouble((bounds?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
        if width <= 40.0 || height <= 40.0 {
            continue
        }
        guard let windowNumber = w[kCGWindowNumber as String] as? NSNumber else {
            continue
        }
        let appName = (w[kCGWindowOwnerName as String] as? String) ?? ""
        out.append([
            "window_id": windowNumber,
            "pid": pid,
            "app_name": appName,
            "title": title,
            "layer": winLayer,
            "width": width,
            "height": height,
            "alpha": alpha,
        ])
    }
    return out
}

private func dictStringForPlatformKey(_ dict: [String: Any], key: String) -> String? {
    if let value = dict[key + "-macos"] as? String {
        return value
    }
    return dict[key] as? String
}

private func nsDictStringForPlatformKey(_ dict: NSDictionary, key: String) -> String? {
    if let value = dict[key + "-macos"] as? String {
        return value
    }
    return dict[key] as? String
}

private func bundleInfoString(
    _ bundle: Bundle,
    fullPath: String,
    key: String,
    preferredLanguages: [String]
) -> String? {
    let localizations = bundle.localizations
    if !localizations.isEmpty {
        let preferred = Bundle.preferredLocalizations(from: localizations, forPreferences: preferredLanguages)
        let loctable = bundle.url(forResource: "InfoPlist", withExtension: "loctable")
            .flatMap { NSDictionary(contentsOf: $0) }
        for loc in preferred {
            if let table = loctable?[loc] as? [String: Any],
               let value = dictStringForPlatformKey(table, key: key) {
                return value
            }
            if let stringsURL = bundle.url(
                forResource: "InfoPlist",
                withExtension: "strings",
                subdirectory: nil,
                localization: loc
            ),
               let dict = NSDictionary(contentsOf: stringsURL),
               let value = nsDictStringForPlatformKey(dict, key: key) {
                return value
            }
        }
    }
    if let dict = bundle.localizedInfoDictionary,
       let value = dictStringForPlatformKey(dict, key: key) {
        return value
    }
    if let dict = bundle.infoDictionary,
       let value = dictStringForPlatformKey(dict, key: key) {
        return value
    }
    let plistPath = (fullPath as NSString).appendingPathComponent("Contents/Info.plist")
    if let raw = NSDictionary(contentsOfFile: plistPath),
       let value = nsDictStringForPlatformKey(raw, key: key) {
        return value
    }
    return nil
}

private func queryAppPathByName(_ rawName: String, customDirs: [String]? = nil) -> String {
    let want = rawName.lowercased()
    guard !want.isEmpty else {
        return ""
    }
    let fm = FileManager.default
    let home = NSHomeDirectory()
    let preferredLanguages = Locale.preferredLanguages
    let dirs = customDirs ?? [
        "/Applications",
        home + "/Applications",
        "/System/Applications",
        "/Applications/Utilities",
        "/System/Applications/Utilities",
    ]
    for dir in dirs {
        let items = (try? fm.contentsOfDirectory(atPath: dir)) ?? []
        for item in items where item.hasSuffix(".app") {
            let fullPath = dir + "/" + item
            guard let bundle = Bundle(path: fullPath) else {
                continue
            }
            for key in ["CFBundleDisplayName", "CFBundleName"] {
                if let value = bundleInfoString(
                    bundle,
                    fullPath: fullPath,
                    key: key,
                    preferredLanguages: preferredLanguages
                ),
                   value.lowercased() == want {
                    return fullPath
                }
            }
        }
    }
    return ""
}

private func activateProcessPID(_ pid: Int) -> String {
    guard pid > 0, pid <= Int(Int32.max),
          let app = NSRunningApplication(processIdentifier: pid_t(pid)) else {
        return ""
    }
    let ignoreOtherApps = NSApplication.ActivationOptions(rawValue: 1 << 1)
    _ = app.activate(options: ignoreOtherApps)
    return "ok"
}

private func isAXTrustedForWindows(probePID: Int) -> Bool {
    guard AXIsProcessTrusted() else {
        return false
    }
    guard probePID > 0, probePID <= Int(Int32.max) else {
        return true
    }
    let app = AXUIElementCreateApplication(pid_t(probePID))
    AXUIElementSetMessagingTimeout(app, 0.25)
    var rawWindows: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
          let axWindows = rawWindows as? [AXUIElement] else {
        return false
    }
    for axWin in axWindows {
        AXUIElementSetMessagingTimeout(axWin, 0.25)
        var wid: CGWindowID = 0
        if lingerCGQueryAXGetWindow(axWin, &wid) == .success, wid > 0 {
            return true
        }
    }
    return false
}

private func enableElectronAccessibility(pid: Int) -> [String: Any] {
    guard pid > 0, pid <= Int(Int32.max), AXIsProcessTrusted() else {
        return ["applied": false, "reason": "not_trusted_or_invalid_pid"]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, 0.25)
    let manualErr = AXUIElementSetAttributeValue(
        app,
        "AXManualAccessibility" as CFString,
        kCFBooleanTrue
    )
    let enhancedErr = AXUIElementSetAttributeValue(
        app,
        "AXEnhancedUserInterface" as CFString,
        kCFBooleanTrue
    )
    return [
        "applied": manualErr == .success || enhancedErr == .success,
        "manual_err": Int(manualErr.rawValue),
        "enhanced_err": Int(enhancedErr.rawValue),
    ]
}

private func axStringAttr(_ element: AXUIElement, _ attr: CFString) -> String {
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attr, &raw) == .success,
          let str = raw as? String else {
        return ""
    }
    return str
}

private func backgroundAXTypeText(pid: Int, text: String, replaceAll: Bool) -> [String: Any] {
    guard pid > 0, pid <= Int(Int32.max), AXIsProcessTrusted() else {
        return ["status": "ineligible", "reason": "not_trusted_or_invalid_pid"]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, 0.25)
    var rawFocused: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &rawFocused) == .success,
          let rawRef = rawFocused,
          CFGetTypeID(rawRef) == AXUIElementGetTypeID() else {
        return ["status": "ineligible", "reason": "no_focused_element"]
    }
    let focused = unsafeBitCast(rawRef, to: AXUIElement.self)
    AXUIElementSetMessagingTimeout(focused, 0.25)

    // Lock 1: Never target password/secure fields or any web-content area.
    let role = axStringAttr(focused, kAXRoleAttribute as CFString)
    let subrole = axStringAttr(focused, kAXSubroleAttribute as CFString)
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" || subrole == "AXPasswordField" || role == "AXWebArea" {
        return ["status": "ineligible", "reason": "secure_or_web_area", "role": role]
    }
    var ancestor = focused
    for _ in 0..<16 {
        var rawParent: CFTypeRef?
        guard AXUIElementCopyAttributeValue(ancestor, kAXParentAttribute as CFString, &rawParent) == .success,
              let parentRef = rawParent,
              CFGetTypeID(parentRef) == AXUIElementGetTypeID() else {
            break
        }
        let parent = unsafeBitCast(parentRef, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(parent, 0.15)
        let parentRole = axStringAttr(parent, kAXRoleAttribute as CFString)
        let parentSubrole = axStringAttr(parent, kAXSubroleAttribute as CFString)
        if parentRole == "AXWebArea" || parentRole == "AXSecureTextField" || parentSubrole == "AXSecureTextField" || parentSubrole == "AXPasswordField" {
            return ["status": "ineligible", "reason": "secure_or_web_area", "role": parentRole]
        }
        if parentRole == "AXApplication" || parentRole == "AXWindow" {
            break
        }
        ancestor = parent
    }

    // Lock 3: Whole-value write semantics on native editable text controls only.
    let allowedRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
    guard allowedRoles.contains(role) else {
        return ["status": "ineligible", "reason": "unsupported_role", "role": role]
    }
    var settable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(focused, kAXValueAttribute as CFString, &settable) == .success,
          settable.boolValue else {
        return ["status": "ineligible", "reason": "value_not_settable", "role": role]
    }
    let existing = axStringAttr(focused, kAXValueAttribute as CFString)
    if !replaceAll && !existing.isEmpty {
        return ["status": "ineligible", "reason": "non_empty_field", "role": role]
    }

    // Lock 4: Write AXValue once and verify readback; caller must never replay HID on mismatch.
    let setErr = AXUIElementSetAttributeValue(focused, kAXValueAttribute as CFString, text as CFString)
    if setErr != .success {
        return ["status": "write_failed", "ax_error": Int(setErr.rawValue), "role": role]
    }
    let readback = axStringAttr(focused, kAXValueAttribute as CFString)
    if readback == text {
        return ["status": "verified", "role": role]
    }
    return ["status": "readback_mismatch", "written": true, "role": role]
}

private func runMacCGQueryDaemon() {
    emitMacCGQueryJSON(["ready": macCGQueryReadyProtocol])
    while let line = readLine(strippingNewline: true) {
        autoreleasepool {
            guard let data = line.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let reqID = object["id"] as? NSNumber else {
                return
            }
            let op = (object["op"] as? String) ?? ""
            switch op {
            case "window_display_info":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let wid = (object["window_id"] as? NSNumber)?.int64Value ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryWindowDisplayInfo(pid: pid, windowID: wid),
                ])
            case "modal_panels":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let layers = (object["layers"] as? [NSNumber])?.map(\.intValue) ?? [8, 3]
                let allowAX = (object["allow_ax_fallback"] as? Bool) == true
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryModalPanels(pid: pid, layers: layers, allowAXFallback: allowAX),
                ])
            case "all_floating_panels":
                let layer = (object["layer"] as? NSNumber)?.intValue ?? 3
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryAllFloatingPanels(layer: layer),
                ])
            case "app_path_by_name":
                let name = (object["name"] as? String) ?? ""
                let customDirs = object["dirs"] as? [String]
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryAppPathByName(name, customDirs: customDirs),
                ])
            case "activate_pid":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": activateProcessPID(pid),
                ])
            case "ax_trusted":
                let probePID = (object["pid"] as? NSNumber)?.intValue ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": isAXTrustedForWindows(probePID: probePID),
                ])
            case "enable_electron_ax":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": enableElectronAccessibility(pid: pid),
                ])
            case "background_ax_type":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let text = (object["text"] as? String) ?? ""
                let replaceAll = (object["replace_all"] as? Bool) == true
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": backgroundAXTypeText(pid: pid, text: text, replaceAll: replaceAll),
                ])
            default:
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": false,
                    "error": "unsupported_op",
                ])
            }
        }
    }
}
// END LINGER_MAC_CG_QUERY

if CommandLine.arguments.dropFirst().contains("--query-daemon") {
    signal(SIGPIPE, SIG_IGN)
    _ = CGMainDisplayID()
    runMacCGQueryDaemon()
    exit(0)
}

if #available(macOS 14.0, *) {
    signal(SIGPIPE, SIG_IGN)
    // Initialize the CoreGraphics / AppKit WindowServer connection on the main
    // thread before ScreenCaptureKit touches CGS (prevents CGS_REQUIRE_INIT
    // SIGABRT) while keeping the helper hidden from the Dock and Cmd+Tab.
    _ = CGMainDisplayID()
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)

    let manager = WindowShareManager()
    DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine(strippingNewline: true) {
            guard let data = line.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                continue
            }
            if let raw = object["watch"] as? NSNumber {
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let appName = (object["app_name"] as? String) ?? ""
                let bundleID = (object["bundle_id"] as? String) ?? ""
                manager.watch(
                    windowID: raw.uint32Value,
                    pid: pid,
                    appName: appName,
                    bundleID: bundleID
                )
            } else if let raw = object["stop"] as? NSNumber {
                manager.stop(windowID: raw.uint32Value)
            } else if let stopApp = object["stop_app"] as? [String: Any] {
                let pid = (stopApp["pid"] as? NSNumber)?.intValue ?? 0
                let bundleID = (stopApp["bundle_id"] as? String) ?? ""
                manager.stopApp(pid: pid, bundleID: bundleID)
            } else if (object["stop_all"] as? Bool) == true {
                manager.stopAll(wait: false)
            }
        }
        manager.stopAll(wait: true)
        DispatchQueue.main.async {
            app.terminate(nil)
        }
    }
    app.run()
} else {
    exit(0)
}
