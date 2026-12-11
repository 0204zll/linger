import AVFoundation
import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import Foundation
import QuartzCore

// macOS floating Picture-in-Picture (PiP) preview HUD for active Linger
// Computer Use sessions. Compiled alongside linger-window-share.swift.

@available(macOS 14.0, *)
struct WatchedWindowMeta {
    let windowID: UInt32
    let token: UUID
    var pid: Int
    var appName: String
    var bundleID: String
    var aspectRatio: CGFloat
}

@available(macOS 14.0, *)
final class FloatingPIPPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@available(macOS 14.0, *)
final class PIPPreviewCanvasView: NSView {
    let displayLayer = AVSampleBufferDisplayLayer()
    private let rippleLayer = CAShapeLayer()
    private let dotLayer = CAShapeLayer()
    var onClickCanvas: (() -> Void)?
    var videoAspectRatio: CGFloat = 16.0 / 10.0

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedWhite: 0.08, alpha: 0.92).cgColor
        layer?.cornerRadius = 8
        layer?.masksToBounds = true

        displayLayer.videoGravity = .resizeAspect
        displayLayer.backgroundColor = NSColor.clear.cgColor
        layer?.addSublayer(displayLayer)

        rippleLayer.fillColor = NSColor.clear.cgColor
        rippleLayer.strokeColor = NSColor.systemPurple.withAlphaComponent(0.95).cgColor
        rippleLayer.lineWidth = 2.5
        rippleLayer.opacity = 0
        layer?.addSublayer(rippleLayer)

        dotLayer.fillColor = NSColor.systemPurple.cgColor
        dotLayer.strokeColor = NSColor.white.cgColor
        dotLayer.lineWidth = 1.5
        dotLayer.opacity = 0
        layer?.addSublayer(dotLayer)
    }

    required init?(coder: NSCoder) {
        nil
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        displayLayer.frame = bounds
        CATransaction.commit()
    }

    override func mouseDown(with event: NSEvent) {
        onClickCanvas?()
    }

    func showRipple(nx: CGFloat, ny: CGFloat) {
        let clampedX = max(0.0, min(1.0, nx))
        let clampedY = max(0.0, min(1.0, ny))
        let rect = fittedVideoRect()
        // Normalized input coordinates are top-left origin; CoreAnimation layer is bottom-left.
        let px = rect.origin.x + clampedX * rect.width
        let py = rect.origin.y + (1.0 - clampedY) * rect.height

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dotLayer.path = CGPath(ellipseIn: CGRect(x: px - 4, y: py - 4, width: 8, height: 8), transform: nil)
        dotLayer.opacity = 1
        rippleLayer.position = CGPoint(x: px, y: py)
        rippleLayer.bounds = CGRect(x: -18, y: -18, width: 36, height: 36)
        rippleLayer.path = CGPath(ellipseIn: CGRect(x: -16, y: -16, width: 32, height: 32), transform: nil)
        rippleLayer.opacity = 1
        CATransaction.commit()

        let scale = CABasicAnimation(keyPath: "transform.scale")
        scale.fromValue = 0.25
        scale.toValue = 1.35
        scale.duration = 0.45

        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.95
        fade.toValue = 0.0
        fade.duration = 0.45

        let group = CAAnimationGroup()
        group.animations = [scale, fade]
        group.duration = 0.45
        group.isRemovedOnCompletion = true
        rippleLayer.removeAllAnimations()
        rippleLayer.add(group, forKey: "pipRipple")
        rippleLayer.opacity = 0

        let dotFade = CABasicAnimation(keyPath: "opacity")
        dotFade.fromValue = 1.0
        dotFade.toValue = 0.0
        dotFade.beginTime = CACurrentMediaTime() + 0.55
        dotFade.duration = 0.35
        dotFade.fillMode = .forwards
        dotFade.isRemovedOnCompletion = false
        dotLayer.removeAllAnimations()
        dotLayer.add(dotFade, forKey: "pipDotFade")
    }

    private func fittedVideoRect() -> CGRect {
        let b = bounds
        guard b.width > 1, b.height > 1 else { return b }
        let ratio = videoAspectRatio > 0.1 ? videoAspectRatio : (16.0 / 10.0)
        let viewRatio = b.width / b.height
        if viewRatio > ratio {
            let h = b.height
            let w = h * ratio
            return CGRect(x: (b.width - w) * 0.5, y: 0, width: w, height: h)
        }
        let w = b.width
        let h = w / ratio
        return CGRect(x: 0, y: (b.height - h) * 0.5, width: w, height: h)
    }
}

@available(macOS 14.0, *)
final class FloatingPIPController: NSObject {
    private let expandedSize = NSSize(width: 320, height: 210)
    private let collapsedSize = NSSize(width: 224, height: 38)
    private let edgeMargin: CGFloat = 18

    private var panel: FloatingPIPPanel?
    private var rootEffectView: NSVisualEffectView?
    private var titleLabel: NSTextField?
    private var tabsStack: NSStackView?
    private var pauseButton: NSButton?
    private var collapseButton: NSButton?
    private var stopButton: NSButton?
    private var canvasView: PIPPreviewCanvasView?

    private var windows: [WatchedWindowMeta] = []
    private var cancelledTokens: Set<UUID> = []
    private var selectedWindowID: UInt32 = 0
    private var isPaused = false
    private var manualCollapsed = false
    private var autoCollapsedFrontmost = false
    private var isVisibleOverride = true
    private var cornerIndex = 3 // 0: topLeft, 1: topRight, 2: bottomLeft, 3: bottomRight
    private var workspaceObserver: NSObjectProtocol?

    var onFrameRateChanged: ((Int32) -> Void)?
    var onStopRequested: ((UInt32, Int, String) -> Void)?

    override init() {
        super.init()
        workspaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.refreshFrontmostAutoCollapse()
        }
    }

    deinit {
        if let obs = workspaceObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
        }
    }

    var effectiveCollapsed: Bool {
        manualCollapsed || (autoCollapsedFrontmost && !isPaused)
    }

    func activeSelectedWindowID() -> UInt32 {
        selectedWindowID
    }

    func enqueueSampleBuffer(windowID: UInt32, sampleBuffer: CMSampleBuffer) {
        DispatchQueue.main.async { [weak self] in
            guard let self,
                  self.selectedWindowID == windowID,
                  let canvas = self.canvasView else {
                return
            }
            let renderer = canvas.displayLayer.sampleBufferRenderer
            if renderer.status == .failed {
                renderer.flush()
            }
            renderer.enqueue(sampleBuffer)
        }
    }

    func upsertWindow(_ meta: WatchedWindowMeta) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.cancelledTokens.remove(meta.token) != nil {
                return
            }
            if let idx = self.windows.firstIndex(where: { $0.windowID == meta.windowID }) {
                self.windows[idx] = meta
            } else {
                self.windows.append(meta)
            }
            if self.selectedWindowID == 0 || !self.windows.contains(where: { $0.windowID == self.selectedWindowID }) {
                self.selectedWindowID = meta.windowID
            }
            if let current = self.selectedMeta() {
                self.canvasView?.videoAspectRatio = current.aspectRatio
            }
            self.ensurePanel()
            self.rebuildHeaderAndVisibility()
            self.refreshFrontmostAutoCollapse()
        }
    }

    func removeWindow(windowID: UInt32, token: UUID? = nil) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if let token {
                if self.cancelledTokens.count > 128 {
                    self.cancelledTokens.removeAll()
                }
                self.cancelledTokens.insert(token)
            }
            self.windows.removeAll { $0.windowID == windowID }
            if self.selectedWindowID == windowID {
                self.selectedWindowID = self.windows.last?.windowID ?? 0
                self.canvasView?.displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
            }
            if self.windows.isEmpty {
                self.isPaused = false
                self.hidePanel()
            } else {
                self.rebuildHeaderAndVisibility()
                self.refreshFrontmostAutoCollapse()
            }
        }
    }

    func removeAll(tokens: [UUID] = []) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            for token in tokens {
                if self.cancelledTokens.count > 128 {
                    self.cancelledTokens.removeAll()
                }
                self.cancelledTokens.insert(token)
            }
            self.windows.removeAll()
            self.selectedWindowID = 0
            self.isPaused = false
            self.canvasView?.displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
            self.hidePanel()
        }
    }

    func setExternalPaused(_ paused: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.isPaused = paused
            self.rebuildHeaderAndVisibility()
        }
    }

    func setVisible(_ visible: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.isVisibleOverride = visible
            self.rebuildHeaderAndVisibility()
        }
    }

    func handleActivity(windowID: UInt32, nx: CGFloat, ny: CGFloat, screenPoint: CGPoint?) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.windows.contains(where: { $0.windowID == windowID }), self.selectedWindowID != windowID {
                self.selectedWindowID = windowID
                self.canvasView?.displayLayer.sampleBufferRenderer.flush()
                if let current = self.selectedMeta() {
                    self.canvasView?.videoAspectRatio = current.aspectRatio
                }
                self.rebuildHeaderAndVisibility()
            }
            if let cgPoint = screenPoint {
                self.dodgeIfOccluding(cgScreenPoint: cgPoint)
            }
            if !self.effectiveCollapsed {
                self.canvasView?.showRipple(nx: nx, ny: ny)
            }
        }
    }

    private func selectedMeta() -> WatchedWindowMeta? {
        windows.first(where: { $0.windowID == selectedWindowID }) ?? windows.last
    }

    private func ensurePanel() {
        if panel != nil {
            return
        }
        let initialRect = frameForCorner(cornerIndex, size: expandedSize)
        let p = FloatingPIPPanel(
            contentRect: initialRect,
            styleMask: [.borderless, .nonactivatingPanel, .resizable],
            backing: .buffered,
            defer: false
        )
        p.level = .floating
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.hidesOnDeactivate = false
        p.isMovableByWindowBackground = true
        p.minSize = NSSize(width: 220, height: 150)
        p.maxSize = NSSize(width: 560, height: 420)

        let effect = NSVisualEffectView(frame: NSRect(origin: .zero, size: initialRect.size))
        effect.autoresizingMask = [.width, .height]
        effect.blendingMode = .behindWindow
        effect.material = .hudWindow
        effect.state = .active
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 12
        effect.layer?.masksToBounds = true
        effect.layer?.borderWidth = 1
        effect.layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor

        let header = NSStackView()
        header.orientation = .horizontal
        header.alignment = .centerY
        header.spacing = 6
        header.translatesAutoresizingMaskIntoConstraints = false

        let title = NSTextField(labelWithString: "Linger Live")
        title.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        title.textColor = .labelColor
        title.lineBreakMode = .byTruncatingTail
        title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let tabs = NSStackView()
        tabs.orientation = .horizontal
        tabs.spacing = 4
        tabs.translatesAutoresizingMaskIntoConstraints = false

        let pauseBtn = makeActionButton(title: "Pause", action: #selector(onPauseClicked))
        let collapseBtn = makeActionButton(title: "-", action: #selector(onCollapseClicked))
        let stopBtn = makeActionButton(title: "Stop", action: #selector(onStopClicked))
        stopBtn.contentTintColor = .systemRed

        header.addArrangedSubview(title)
        header.addArrangedSubview(tabs)
        header.addArrangedSubview(NSView())
        header.addArrangedSubview(pauseBtn)
        header.addArrangedSubview(collapseBtn)
        header.addArrangedSubview(stopBtn)

        let canvas = PIPPreviewCanvasView(frame: .zero)
        canvas.translatesAutoresizingMaskIntoConstraints = false
        canvas.onClickCanvas = { [weak self] in
            self?.activateSelectedWindow()
        }

        effect.addSubview(header)
        effect.addSubview(canvas)

        NSLayoutConstraint.activate([
            header.topAnchor.constraint(equalTo: effect.topAnchor, constant: 6),
            header.leadingAnchor.constraint(equalTo: effect.leadingAnchor, constant: 10),
            header.trailingAnchor.constraint(equalTo: effect.trailingAnchor, constant: -8),
            header.heightAnchor.constraint(equalToConstant: 24),

            canvas.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 4),
            canvas.leadingAnchor.constraint(equalTo: effect.leadingAnchor, constant: 6),
            canvas.trailingAnchor.constraint(equalTo: effect.trailingAnchor, constant: -6),
            canvas.bottomAnchor.constraint(equalTo: effect.bottomAnchor, constant: -6),
        ])

        p.contentView = effect
        self.panel = p
        self.rootEffectView = effect
        self.titleLabel = title
        self.tabsStack = tabs
        self.pauseButton = pauseBtn
        self.collapseButton = collapseBtn
        self.stopButton = stopBtn
        self.canvasView = canvas
    }

    private func makeActionButton(title: String, action: Selector) -> NSButton {
        let btn = NSButton(title: title, target: self, action: action)
        btn.bezelStyle = .recessed
        btn.isBordered = false
        btn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        btn.translatesAutoresizingMaskIntoConstraints = false
        return btn
    }

    private func hidePanel() {
        panel?.orderOut(nil)
    }

    private func rebuildHeaderAndVisibility() {
        guard let panel else { return }
        if windows.isEmpty || !isVisibleOverride {
            panel.orderOut(nil)
            return
        }
        let meta = selectedMeta()
        let labelName = meta?.appName.isEmpty == false ? meta!.appName : "Linger Live"
        titleLabel?.stringValue = isPaused ? "\(labelName) (Paused)" : labelName
        pauseButton?.title = isPaused ? "Resume" : "Pause"
        collapseButton?.title = effectiveCollapsed ? "+" : "-"

        if let tabsStack {
            for view in tabsStack.arrangedSubviews {
                tabsStack.removeArrangedSubview(view)
                view.removeFromSuperview()
            }
            if windows.count > 1 && !effectiveCollapsed {
                for (index, item) in windows.prefix(4).enumerated() {
                    let tab = NSButton(title: "\(index + 1)", target: self, action: #selector(onTabClicked(_:)))
                    tab.tag = Int(item.windowID)
                    tab.bezelStyle = .recessed
                    tab.isBordered = false
                    tab.font = NSFont.systemFont(ofSize: 10, weight: item.windowID == selectedWindowID ? .bold : .regular)
                    tabsStack.addArrangedSubview(tab)
                }
            }
        }

        let collapsed = effectiveCollapsed
        canvasView?.isHidden = collapsed
        let targetSize = collapsed ? collapsedSize : expandedSize
        if abs(panel.frame.width - targetSize.width) > 4 || abs(panel.frame.height - targetSize.height) > 4 {
            let nextFrame = frameForCorner(cornerIndex, size: targetSize)
            panel.setFrame(nextFrame, display: true, animate: false)
        }
        onFrameRateChanged?(collapsed ? 5 : 30)
        if !panel.isVisible {
            panel.orderFrontRegardless()
        }
    }

    private func refreshFrontmostAutoCollapse() {
        guard let meta = selectedMeta(), meta.pid > 0 else {
            return
        }
        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
        let shouldAutoCollapse = (Int(frontPID) == meta.pid) && !isPaused
        if shouldAutoCollapse != autoCollapsedFrontmost {
            autoCollapsedFrontmost = shouldAutoCollapse
            rebuildHeaderAndVisibility()
        }
    }

    private func dodgeIfOccluding(cgScreenPoint: CGPoint) {
        guard let panel, panel.isVisible else { return }
        guard let primaryHeight = NSScreen.screens.first?.frame.height, primaryHeight > 0 else { return }
        let appKitPoint = CGPoint(x: cgScreenPoint.x, y: primaryHeight - cgScreenPoint.y)
        let guarded = panel.frame.insetBy(dx: -24, dy: -24)
        guard guarded.contains(appKitPoint) else { return }
        // Move to diagonally opposite corner so the PiP panel never occludes clicks.
        cornerIndex = 3 - cornerIndex
        let nextFrame = frameForCorner(cornerIndex, size: panel.frame.size)
        panel.setFrame(nextFrame, display: true, animate: false)
    }

    private func frameForCorner(_ corner: Int, size: NSSize) -> NSRect {
        let visible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let x: CGFloat
        let y: CGFloat
        switch corner {
        case 0: // top-left
            x = visible.minX + edgeMargin
            y = visible.maxY - size.height - edgeMargin
        case 1: // top-right
            x = visible.maxX - size.width - edgeMargin
            y = visible.maxY - size.height - edgeMargin
        case 2: // bottom-left
            x = visible.minX + edgeMargin
            y = visible.minY + edgeMargin
        default: // bottom-right
            x = visible.maxX - size.width - edgeMargin
            y = visible.minY + edgeMargin
        }
        return NSRect(x: x, y: y, width: size.width, height: size.height)
    }

    private func activateSelectedWindow() {
        guard let meta = selectedMeta(), meta.pid > 0 else { return }
        _ = activateWatchedPID(meta.pid)
        raiseAXWindow(pid: meta.pid, windowID: meta.windowID)
        emitJSON([
            "window_activated_by_user": meta.windowID,
            "pid": meta.pid,
        ])
    }

    private func raiseAXWindow(pid: Int, windowID: UInt32) {
        guard pid > 0, windowID > 0, AXIsProcessTrusted() else { return }
        let app = AXUIElementCreateApplication(pid_t(pid))
        AXUIElementSetMessagingTimeout(app, 0.25)
        var rawWindows: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
              let axWindows = rawWindows as? [AXUIElement] else {
            return
        }
        for axWin in axWindows {
            var wid: CGWindowID = 0
            if getAXWindowID(axWin, &wid) == .success, wid == windowID {
                _ = AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
                break
            }
        }
    }

    @objc private func onTabClicked(_ sender: NSButton) {
        let wid = UInt32(sender.tag)
        guard windows.contains(where: { $0.windowID == wid }) else { return }
        selectedWindowID = wid
        canvasView?.displayLayer.sampleBufferRenderer.flush()
        if let meta = selectedMeta() {
            canvasView?.videoAspectRatio = meta.aspectRatio
        }
        rebuildHeaderAndVisibility()
        refreshFrontmostAutoCollapse()
    }

    @objc private func onCollapseClicked() {
        manualCollapsed.toggle()
        rebuildHeaderAndVisibility()
    }

    @objc private func onPauseClicked() {
        guard let meta = selectedMeta() else { return }
        isPaused.toggle()
        if isPaused {
            _ = activateWatchedPID(meta.pid)
            raiseAXWindow(pid: meta.pid, windowID: meta.windowID)
        }
        emitJSON([
            "pause_toggled": true,
            "paused": isPaused,
            "window_id": meta.windowID,
            "pid": meta.pid,
        ])
        rebuildHeaderAndVisibility()
    }

    @objc private func onStopClicked() {
        guard let meta = selectedMeta() else { return }
        onStopRequested?(meta.windowID, meta.pid, meta.bundleID)
    }
}

