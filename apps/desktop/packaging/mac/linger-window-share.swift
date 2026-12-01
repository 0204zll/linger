import AppKit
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
