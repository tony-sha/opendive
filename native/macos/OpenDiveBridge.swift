// OpenDiveBridge.swift — Native macOS Persistent ScreenCaptureKit + AXUIElement + CGEvent Daemon
// Compiles on macOS 14+ with Xcode Command Line Tools:
//   swiftc -O -parse-as-library OpenDiveBridge.swift -framework AppKit -framework CoreGraphics -framework CoreImage -framework CoreMedia -framework CoreVideo -framework ApplicationServices -framework Carbon -framework ScreenCaptureKit -o build/opendive-mac-bridge
//
// Supports TWO modes:
//   1. Persistent NDJSON RPC Daemon (`opendive-mac-bridge daemon`):
//      - Runs ScreenCaptureKit (SCStream) continuously at 20 FPS with pixel change-gating
//      - Tracks the active/main display accurately across multi-monitor Retina setups
//      - Excludes OpenDive windows so screenshots are 100% unobstructed
//      - Composites OpenDive cursor arrow into outbound JPEG frames
//   2. Single-shot CLI (`opendive-mac-bridge <snapshot|frontmost|move|click|...>`)

import Foundation
import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import CoreText
import CoreVideo
import ApplicationServices
import Carbon.HIToolbox
import ScreenCaptureKit

let overlayBundleID = "oss.opendive.app"

let protectedBundleIDs: Set<String> = [
    "com.apple.keychainaccess",
    "com.bitwarden.desktop",
    "com.dashlane.dashlanephonefinal",
    "com.nordsec.nordpass",
    "me.proton.pass.catalyst",
    "me.proton.pass.electron",
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "org.keepassxc.keepassxc"
]

struct AxNodeInfo: Codable {
    let id: String
    let somId: Int?
    let role: String
    let label: String
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let secure: Bool
}

struct FrontmostInfo: Codable {
    let id: String
    let app: String
    let bundleId: String
    let title: String
    let pid: Int32
    let privacyBlocked: Bool
    let hasSecureInput: Bool
    let x: Int?
    let y: Int?
    let width: Int?
    let height: Int?
}

struct CropRegionInfo: Codable {
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let imageWidth: Int
    let imageHeight: Int
}

struct SnapshotPayload: Codable {
    let width: Int
    let height: Int
    let scaleFactor: Double
    let displayId: UInt32
    let displayOriginX: Int
    let displayOriginY: Int
    let cursorX: Int
    let cursorY: Int
    let frontmost: FrontmostInfo?
    let elements: [AxNodeInfo]
    let frameDataUrl: String?
    let cursorComposited: Bool
    let cropRegion: CropRegionInfo?
    let captureSource: String
    let fps: Int
    let framesCaptured: Int
    let framesSkippedChangeGate: Int
}

// MARK: - Display & Coordinate Space Helpers

func cgDisplayID(for screen: NSScreen) -> CGDirectDisplayID {
    (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID) ?? CGMainDisplayID()
}

func focusedWindowBounds(pid: Int32) -> CGRect? {
    let axApp = AXUIElementCreateApplication(pid)
    var winRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &winRef) != .success {
        AXUIElementCopyAttributeValue(axApp, kAXMainWindowAttribute as CFString, &winRef)
    }
    guard let win = winRef else { return nil }
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(win as! AXUIElement, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(win as! AXUIElement, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let pVal = posRef, let sVal = sizeRef else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    AXValueGetValue(pVal as! AXValue, .cgPoint, &pt)
    AXValueGetValue(sVal as! AXValue, .cgSize, &sz)
    guard sz.width > 10 && sz.height > 10 else { return nil }
    return CGRect(origin: pt, size: sz)
}

func targetDisplayForSnapshot(frontmost: FrontmostInfo?) -> (displayID: CGDirectDisplayID, bounds: CGRect, scaleFactor: Double) {
    let mainID = CGMainDisplayID()
    var targetID = mainID

    if let fm = frontmost, let winRect = focusedWindowBounds(pid: fm.pid) {
        let center = CGPoint(x: winRect.midX, y: winRect.midY)
        for screen in NSScreen.screens {
            let did = cgDisplayID(for: screen)
            let b = CGDisplayBounds(did)
            if b.contains(center) {
                targetID = did
                break
            }
        }
    }

    let bounds = CGDisplayBounds(targetID)
    let matchedScreen = NSScreen.screens.first { cgDisplayID(for: $0) == targetID }
        ?? NSScreen.screens.first { cgDisplayID(for: $0) == mainID }
        ?? NSScreen.screens.first
    let scale = Double(matchedScreen?.backingScaleFactor ?? 2.0)
    return (targetID, bounds, scale)
}

func currentGlobalCursorPoint() -> CGPoint {
    if let ev = CGEvent(source: nil) {
        return ev.location
    }
    let loc = NSEvent.mouseLocation
    let primaryHeight = NSScreen.screens.first?.frame.height ?? CGDisplayBounds(CGMainDisplayID()).height
    return CGPoint(x: loc.x, y: primaryHeight - loc.y)
}

// MARK: - Persistent ScreenCaptureKit Frame Cache (15-30 FPS, Change-Gated)

@available(macOS 14.0, *)
final class ScreenStreamCache: NSObject, SCStreamOutput, SCStreamDelegate {
    private let lock = NSLock()
    private var stream: SCStream?
    private var activeDisplayID: CGDirectDisplayID = 0
    private var desiredDisplayID: CGDirectDisplayID = CGMainDisplayID()
    private var latestCGImage: CGImage?
    private var latestDisplayID: CGDirectDisplayID = 0
    private var lastSampleHash: UInt64 = 0
    private var capturedCount = 0
    private var skippedCount = 0
    private var targetFps = 20
    private var running = false
    private var switching = false
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private let sampleQueue = DispatchQueue(label: "oss.opendive.scstream", qos: .userInteractive)

    func start(fps: Int = 20, displayID: CGDirectDisplayID = CGMainDisplayID()) {
        setDesiredState(fps: max(5, min(30, fps)), displayID: displayID)
        startCaptureLoop(displayID: displayID)
    }

    func ensureDisplay(_ displayID: CGDirectDisplayID) {
        let shouldSwitch = checkNeedsSwitch(to: displayID)
        if shouldSwitch {
            startCaptureLoop(displayID: displayID)
        }
    }

    private func setDesiredState(fps: Int, displayID: CGDirectDisplayID) {
        lock.lock()
        targetFps = fps
        desiredDisplayID = displayID
        lock.unlock()
    }

    private func checkNeedsSwitch(to displayID: CGDirectDisplayID) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if desiredDisplayID == displayID && (activeDisplayID == displayID || switching) {
            return false
        }
        desiredDisplayID = displayID
        if activeDisplayID != displayID && !switching {
            switching = true
            return true
        }
        return false
    }

    private func takeCurrentStream() -> (SCStream?, Int) {
        lock.lock()
        defer { lock.unlock() }
        let old = stream
        stream = nil
        running = false
        switching = true
        return (old, targetFps)
    }

    private func finishStart(scStream: SCStream, displayID: CGDirectDisplayID) {
        lock.lock()
        stream = scStream
        activeDisplayID = displayID
        running = true
        switching = false
        latestCGImage = nil
        lastSampleHash = 0
        lock.unlock()
    }

    private func finishStartFailure() {
        lock.lock()
        switching = false
        running = false
        lock.unlock()
    }

    private func startCaptureLoop(displayID: CGDirectDisplayID) {
        let (oldStream, fps) = takeCurrentStream()
        Task {
            if let old = oldStream {
                try? await old.stopCapture()
            }
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard let display = content.displays.first(where: { $0.displayID == displayID })
                    ?? content.displays.first(where: { $0.displayID == CGMainDisplayID() })
                    ?? content.displays.first else {
                    self.finishStartFailure()
                    return
                }
                let excluded = content.windows.filter {
                    $0.owningApplication?.bundleIdentifier == overlayBundleID
                }
                let filter = SCContentFilter(display: display, excludingWindows: excluded)
                let cfg = SCStreamConfiguration()
                cfg.width = Int(display.width)
                cfg.height = Int(display.height)
                cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
                cfg.queueDepth = 3
                cfg.showsCursor = false
                cfg.pixelFormat = kCVPixelFormatType_32BGRA

                let scStream = SCStream(filter: filter, configuration: cfg, delegate: self)
                try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.sampleQueue)
                try await scStream.startCapture()
                self.finishStart(scStream: scStream, displayID: display.displayID)
            } catch {
                self.finishStartFailure()
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        var h: UInt64 = 1469598103934665603
        if let base = CVPixelBufferGetBaseAddress(pixelBuffer) {
            let bytes = CVPixelBufferGetDataSize(pixelBuffer)
            let strideStep = max(64, bytes / 512)
            let ptr = base.assumingMemoryBound(to: UInt8.self)
            var i = 0
            while i < bytes {
                h ^= UInt64(ptr[i])
                h = h &* 1099511628211
                i += strideStep
            }
        }
        CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly)

        lock.lock()
        let curDisplay = activeDisplayID
        if h == lastSampleHash && latestCGImage != nil && latestDisplayID == curDisplay {
            skippedCount += 1
            lock.unlock()
            return
        }
        lastSampleHash = h
        lock.unlock()

        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        let rect = CGRect(x: 0, y: 0, width: CVPixelBufferGetWidth(pixelBuffer), height: CVPixelBufferGetHeight(pixelBuffer))
        if let cg = ciContext.createCGImage(ciImage, from: rect) {
            lock.lock()
            latestCGImage = cg
            latestDisplayID = curDisplay
            capturedCount += 1
            lock.unlock()
        }
    }

    func latestFrame(for displayID: CGDirectDisplayID) -> (image: CGImage?, captured: Int, skipped: Int, fps: Int, active: Bool) {
        lock.lock()
        defer { lock.unlock() }
        let matched = (latestDisplayID == displayID) ? latestCGImage : nil
        return (matched, capturedCount, skippedCount, targetFps, running)
    }
}

// MARK: - App Name / Alias Resolution & Activation

struct AppAliasRule {
    let aliases: [String]
    let bundleIDs: [String]
    let names: [String]
}

let appAliasRules: [AppAliasRule] = [
    AppAliasRule(aliases: ["飞书", "feishu", "lark"], bundleIDs: ["com.electron.lark", "com.bytedance.feishu", "com.larksuite.lark"], names: ["Lark", "Feishu", "飞书"]),
    AppAliasRule(aliases: ["微信", "wechat", "weixin"], bundleIDs: ["com.tencent.xinWeChat"], names: ["WeChat", "微信"]),
    AppAliasRule(aliases: ["企业微信", "wecom", "wxwork"], bundleIDs: ["com.tencent.WeWorkMac"], names: ["企业微信", "WeCom"]),
    AppAliasRule(aliases: ["钉钉", "dingtalk"], bundleIDs: ["com.alibaba.DingTalkMac"], names: ["DingTalk", "钉钉"]),
    AppAliasRule(aliases: ["终端", "terminal"], bundleIDs: ["com.apple.Terminal"], names: ["Terminal", "终端"]),
    AppAliasRule(aliases: ["iterm", "iterm2"], bundleIDs: ["com.googlecode.iterm2"], names: ["iTerm", "iTerm2"]),
    AppAliasRule(aliases: ["谷歌浏览器", "谷歌", "chrome", "google chrome"], bundleIDs: ["com.google.Chrome"], names: ["Google Chrome"]),
    AppAliasRule(aliases: ["safari", "浏览器"], bundleIDs: ["com.apple.Safari"], names: ["Safari"]),
    AppAliasRule(aliases: ["访达", "finder"], bundleIDs: ["com.apple.finder"], names: ["Finder", "访达"]),
    AppAliasRule(aliases: ["备忘录", "notes"], bundleIDs: ["com.apple.Notes"], names: ["Notes", "备忘录"]),
    AppAliasRule(aliases: ["系统设置", "系统偏好设置", "设置", "system settings", "system preferences", "settings"], bundleIDs: ["com.apple.systempreferences"], names: ["System Settings", "System Preferences", "系统设置"]),
    AppAliasRule(aliases: ["日历", "calendar"], bundleIDs: ["com.apple.iCal"], names: ["Calendar", "日历"]),
    AppAliasRule(aliases: ["邮件", "mail"], bundleIDs: ["com.apple.mail"], names: ["Mail", "邮件"]),
    AppAliasRule(aliases: ["提醒事项", "reminders"], bundleIDs: ["com.apple.reminders"], names: ["Reminders", "提醒事项"]),
    AppAliasRule(aliases: ["音乐", "music", "apple music"], bundleIDs: ["com.apple.Music"], names: ["Music", "音乐"]),
    AppAliasRule(aliases: ["计算器", "calculator"], bundleIDs: ["com.apple.calculator"], names: ["Calculator", "计算器"]),
    AppAliasRule(aliases: ["预览", "preview"], bundleIDs: ["com.apple.Preview"], names: ["Preview", "预览"]),
    AppAliasRule(aliases: ["活动监视器", "activity monitor"], bundleIDs: ["com.apple.ActivityMonitor"], names: ["Activity Monitor", "活动监视器"]),
    AppAliasRule(aliases: ["chatgpt"], bundleIDs: ["com.openai.chat"], names: ["ChatGPT"]),
    AppAliasRule(aliases: ["vscode", "vs code", "visual studio code"], bundleIDs: ["com.microsoft.VSCode"], names: ["Visual Studio Code"]),
    AppAliasRule(aliases: ["orca"], bundleIDs: ["com.stablyai.orca"], names: ["Orca"])
]

struct DiscoveredBundle {
    let url: URL
    let bundleId: String
    let names: [String]
}

func readBundleInfo(at appURL: URL) -> DiscoveredBundle? {
    let contentsURL = appURL.appendingPathComponent("Contents")
    let plistURL = contentsURL.appendingPathComponent("Info.plist")
    guard let plist = NSDictionary(contentsOf: plistURL) as? [String: Any] else { return nil }

    let bundleId = (plist["CFBundleIdentifier"] as? String) ?? ""
    var names: [String] = []
    let baseName = appURL.deletingPathExtension().lastPathComponent
    if !baseName.isEmpty { names.append(baseName) }
    if let n = plist["CFBundleDisplayName"] as? String, !n.isEmpty { names.append(n) }
    if let n = plist["CFBundleName"] as? String, !n.isEmpty { names.append(n) }

    let resourcesURL = contentsURL.appendingPathComponent("Resources")
    for lproj in ["zh_CN.lproj", "zh-Hans.lproj", "zh.lproj", "en.lproj"] {
        let stringsURL = resourcesURL.appendingPathComponent(lproj).appendingPathComponent("InfoPlist.strings")
        if let dict = NSDictionary(contentsOf: stringsURL) as? [String: Any] {
            if let dn = dict["CFBundleDisplayName"] as? String, !dn.isEmpty { names.append(dn) }
            if let bn = dict["CFBundleName"] as? String, !bn.isEmpty { names.append(bn) }
        }
    }

    return DiscoveredBundle(url: appURL, bundleId: bundleId, names: Array(Set(names)))
}

func scanInstalledAppBundles() -> [DiscoveredBundle] {
    let fm = FileManager.default
    let home = fm.homeDirectoryForCurrentUser.path
    let roots = [
        "/Applications",
        "/System/Applications",
        "/System/Applications/Utilities",
        "/System/Cryptexes/App/System/Applications",
        "\(home)/Applications"
    ]

    var bundles: [DiscoveredBundle] = []
    for root in roots {
        let rootURL = URL(fileURLWithPath: root)
        guard let entries = try? fm.contentsOfDirectory(at: rootURL, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) else { continue }
        for entry in entries {
            if entry.pathExtension.lowercased() == "app" {
                if let info = readBundleInfo(at: entry) {
                    bundles.append(info)
                }
            } else {
                var isDir: ObjCBool = false
                if fm.fileExists(atPath: entry.path, isDirectory: &isDir), isDir.boolValue {
                    if let sub = try? fm.contentsOfDirectory(at: entry, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) {
                        for child in sub where child.pathExtension.lowercased() == "app" {
                            if let info = readBundleInfo(at: child) {
                                bundles.append(info)
                            }
                        }
                    }
                }
            }
        }
    }
    return bundles
}

func normalizeAppToken(_ s: String) -> String {
    s.trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: ".app", with: "", options: [.caseInsensitive, .anchored, .backwards])
        .lowercased()
}

func candidateQuerySet(for rawQuery: String) -> (queries: [String], bundleIDs: [String]) {
    let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    let norm = normalizeAppToken(trimmed)
    var queries = [norm]
    var bundleIDs: [String] = []
    if norm.contains(".") && !norm.contains(" ") {
        bundleIDs.append(norm)
    }

    for rule in appAliasRules {
        if rule.aliases.contains(where: { $0.lowercased() == norm }) ||
            rule.names.contains(where: { $0.lowercased() == norm }) ||
            rule.bundleIDs.contains(where: { $0.lowercased() == norm }) {
            bundleIDs.append(contentsOf: rule.bundleIDs.map { $0.lowercased() })
            queries.append(contentsOf: rule.names.map { $0.lowercased() })
            queries.append(contentsOf: rule.aliases.map { $0.lowercased() })
        }
    }

    return (Array(Set(queries)), Array(Set(bundleIDs)))
}

func matchRunningApplication(queries: [String], bundleIDs: [String]) -> NSRunningApplication? {
    let running = NSWorkspace.shared.runningApplications.filter {
        !$0.isTerminated && $0.bundleIdentifier != overlayBundleID
    }
    let prioritized = running.sorted { a, b in
        let aReg = a.activationPolicy == .regular ? 0 : 1
        let bReg = b.activationPolicy == .regular ? 0 : 1
        return aReg < bReg
    }

    // 1. Exact bundle ID match
    for bid in bundleIDs {
        if let app = prioritized.first(where: { ($0.bundleIdentifier ?? "").lowercased() == bid }) {
            return app
        }
    }

    // 2. Exact localized name, bundle base name, or localized InfoPlist name
    for app in prioritized {
        if let ln = app.localizedName?.lowercased(), queries.contains(ln) {
            return app
        }
        if let url = app.bundleURL {
            let base = url.deletingPathExtension().lastPathComponent.lowercased()
            if queries.contains(base) { return app }
            if let info = readBundleInfo(at: url),
               info.names.contains(where: { queries.contains($0.lowercased()) }) {
                return app
            }
        }
    }

    // 3. Substring fallback on regular apps only
    for app in prioritized where app.activationPolicy == .regular {
        let ln = (app.localizedName ?? "").lowercased()
        let base = app.bundleURL?.deletingPathExtension().lastPathComponent.lowercased() ?? ""
        for q in queries where q.count >= 2 {
            if ln.contains(q) || base.contains(q) {
                return app
            }
        }
    }

    return nil
}

func unminimizeAndRaiseWindows(pid: Int32) {
    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    var winsRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
       let wins = winsRef as? [AXUIElement] {
        for w in wins {
            var minRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(w, kAXMinimizedAttribute as CFString, &minRef) == .success,
               let isMin = minRef as? Bool, isMin {
                AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            }
            AXUIElementPerformAction(w, kAXRaiseAction as CFString)
        }
    }
}

func runOpenTool(arguments: [String]) -> (exitCode: Int32, stderr: String) {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    proc.arguments = arguments
    let errPipe = Pipe()
    proc.standardError = errPipe
    proc.standardOutput = FileHandle.nullDevice
    do {
        try proc.run()
        proc.waitUntilExit()
        let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
        let errText = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return (proc.terminationStatus, errText)
    } catch {
        return (-1, error.localizedDescription)
    }
}

func openAndActivateApp(_ rawQuery: String) -> (ok: Bool, appName: String?, bundleId: String?, error: String?) {
    let query = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else {
        return (false, nil, nil, "Application name is empty.")
    }

    let (queries, bundleIDs) = candidateQuerySet(for: query)

    // 1. Check already-running applications first
    if let running = matchRunningApplication(queries: queries, bundleIDs: bundleIDs) {
        running.unhide()
        if #available(macOS 14.0, *) {
            running.activate(from: NSWorkspace.shared.frontmostApplication ?? running, options: .activateAllWindows)
            running.activate(options: .activateAllWindows)
        } else {
            running.activate(options: .activateAllWindows)
        }
        unminimizeAndRaiseWindows(pid: running.processIdentifier)

        if let bundleURL = running.bundleURL {
            _ = runOpenTool(arguments: [bundleURL.path])
        } else if let bid = running.bundleIdentifier, !bid.isEmpty {
            _ = runOpenTool(arguments: ["-b", bid])
        }

        // Brief poll for WindowServer focus handoff
        for _ in 0..<10 {
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier {
                break
            }
            usleep(45_000)
        }
        return (true, running.localizedName ?? query, running.bundleIdentifier ?? "", nil)
    }

    // 2. Scan installed .app bundles
    let installed = scanInstalledAppBundles()
    var matchedBundle: DiscoveredBundle?

    for bid in bundleIDs {
        if let found = installed.first(where: { $0.bundleId.lowercased() == bid }) {
            matchedBundle = found
            break
        }
    }
    if matchedBundle == nil {
        matchedBundle = installed.first(where: { b in
            b.names.contains(where: { queries.contains($0.lowercased()) })
        })
    }
    if matchedBundle == nil {
        matchedBundle = installed.first(where: { b in
            b.names.contains(where: { name in
                let lower = name.lowercased()
                return queries.contains(where: { $0.count >= 2 && lower.contains($0) })
            })
        })
    }

    if let target = matchedBundle {
        let res = runOpenTool(arguments: [target.url.path])
        if res.exitCode != 0 {
            return (false, nil, target.bundleId, "Failed to open '\(query)' (\(target.url.lastPathComponent)): \(res.stderr)")
        }
        for _ in 0..<24 {
            if let active = matchRunningApplication(queries: queries, bundleIDs: [target.bundleId.lowercased()]) {
                active.unhide()
                active.activate(options: .activateAllWindows)
                unminimizeAndRaiseWindows(pid: active.processIdentifier)
                return (true, active.localizedName ?? target.names.first ?? query, target.bundleId, nil)
            }
            usleep(60_000)
        }
        return (true, target.names.first ?? query, target.bundleId, nil)
    }

    // 3. Final fallback to `open -a <query>` (in case app lives in a custom path like /opt or Spotlight index)
    let fallbackRes = runOpenTool(arguments: ["-a", query])
    if fallbackRes.exitCode == 0 {
        usleep(250_000)
        return (true, query, nil, nil)
    }

    let errDetail = fallbackRes.stderr.isEmpty ? "Unable to find application named '\(query)'." : fallbackRes.stderr
    return (false, nil, nil, errDetail)
}

// MARK: - macOS Desktop Helpers

func frontmostWindowRectFallback(pid: Int32) -> CGRect? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    for win in list {
        guard let ownerPid = win[kCGWindowOwnerPID as String] as? Int32, ownerPid == pid,
              let layer = win[kCGWindowLayer as String] as? Int, layer == 0,
              let boundsDict = win[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: boundsDict),
              rect.width >= 50 && rect.height >= 50 else {
            continue
        }
        return rect
    }
    return nil
}
func frontmostAppInfo() -> FrontmostInfo? {
    guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
    let bundleId = app.bundleIdentifier ?? ""
    let name = app.localizedName ?? "macOS"
    let secureInput = IsSecureEventInputEnabled()
    let blocked = secureInput || protectedBundleIDs.contains(bundleId.lowercased())

    var windowTitle = name
    var windowRect: CGRect? = nil
    if !blocked {
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        var focusedWin: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedWin) == .success,
           let winRef = focusedWin {
            let winEl = winRef as! AXUIElement
            var titleRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(winEl, kAXTitleAttribute as CFString, &titleRef) == .success,
               let t = titleRef as? String, !t.isEmpty {
                windowTitle = t
            }
            var posRef: CFTypeRef?
            var sizeRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(winEl, kAXPositionAttribute as CFString, &posRef) == .success,
               AXUIElementCopyAttributeValue(winEl, kAXSizeAttribute as CFString, &sizeRef) == .success,
               let pVal = posRef, let sVal = sizeRef {
                var pt = CGPoint.zero
                var sz = CGSize.zero
                AXValueGetValue(pVal as! AXValue, .cgPoint, &pt)
                AXValueGetValue(sVal as! AXValue, .cgSize, &sz)
                if sz.width > 0 && sz.height > 0 {
                    windowRect = CGRect(origin: pt, size: sz)
                }
            }
        }
        if windowRect == nil {
            windowRect = frontmostWindowRectFallback(pid: app.processIdentifier)
        }
    }

    return FrontmostInfo(
        id: "\(app.processIdentifier)",
        app: name,
        bundleId: bundleId,
        title: windowTitle,
        pid: app.processIdentifier,
        privacyBlocked: blocked,
        hasSecureInput: secureInput,
        x: windowRect.map { Int($0.origin.x.rounded()) },
        y: windowRect.map { Int($0.origin.y.rounded()) },
        width: windowRect.map { Int($0.size.width.rounded()) },
        height: windowRect.map { Int($0.size.height.rounded()) }
    )
}

func computeFocusCropRegion(
    frontmost: FrontmostInfo?,
    displayOrigin: CGPoint,
    logicalW: Int,
    logicalH: Int,
    focusWindowCrop: Bool,
    blocked: Bool
) -> CropRegionInfo? {
    guard focusWindowCrop,
          !blocked,
          let fm = frontmost,
          fm.bundleId != overlayBundleID,
          let wx = fm.x, let wy = fm.y, let ww = fm.width, let wh = fm.height,
          logicalW > 0, logicalH > 0 else {
        return nil
    }

    let screenRect = CGRect(x: 0, y: 0, width: logicalW, height: logicalH)
    let winRect = CGRect(
        x: CGFloat(wx) - displayOrigin.x,
        y: CGFloat(wy) - displayOrigin.y,
        width: CGFloat(ww),
        height: CGFloat(wh)
    )
    let clampedWin = winRect.intersection(screenRect)
    guard !clampedWin.isNull,
          clampedWin.width >= 240,
          clampedWin.height >= 180 else {
        return nil
    }

    let winArea = clampedWin.width * clampedWin.height
    let screenArea = screenRect.width * screenRect.height
    guard screenArea > 0, (winArea / screenArea) < 0.88 else {
        return nil
    }

    let pad: CGFloat = 16
    let cx0 = max(0, Int((clampedWin.minX - pad).rounded(.down)))
    let cy0 = max(0, Int((clampedWin.minY - pad).rounded(.down)))
    let cx1 = min(logicalW, Int((clampedWin.maxX + pad).rounded(.up)))
    let cy1 = min(logicalH, Int((clampedWin.maxY + pad).rounded(.up)))
    let cropW = cx1 - cx0
    let cropH = cy1 - cy0
    guard cropW >= 240, cropH >= 180 else {
        return nil
    }

    let targetWidth = 1280
    var outW = targetWidth
    var outH = max(1, Int((CGFloat(cropH) * CGFloat(targetWidth) / CGFloat(cropW)).rounded()))
    if outH > 1600 {
        outH = 1600
        outW = max(1, Int((CGFloat(cropW) * CGFloat(outH) / CGFloat(cropH)).rounded()))
    }

    return CropRegionInfo(
        x: cx0,
        y: cy0,
        width: cropW,
        height: cropH,
        imageWidth: outW,
        imageHeight: outH
    )
}

func elementSupportsPress(_ el: AXUIElement) -> Bool {
    var actionsRef: CFArray?
    guard AXUIElementCopyActionNames(el, &actionsRef) == .success,
          let actions = actionsRef as? [String] else {
        return false
    }
    return actions.contains(kAXPressAction as String)
}

func collectAxElements(
    pid: Int32,
    displayOrigin: CGPoint,
    screenRect: CGRect,
    viewportRect: CGRect,
    somEnabled: Bool,
    limit: Int = 40
) -> [AxNodeInfo] {
    var results: [AxNodeInfo] = []
    let axApp = AXUIElementCreateApplication(pid)
    // Enable Chromium/Electron accessibility tree (Lark/Feishu, Chrome, VS Code, etc.)
    AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)

    var focusedWin: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedWin) != .success {
        AXUIElementCopyAttributeValue(axApp, kAXMainWindowAttribute as CFString, &focusedWin)
    }
    guard let root = focusedWin else {
        return results
    }

    let interactiveRoles: Set<String> = [
        "AXButton", "AXTextField", "AXTextArea", "AXLink", "AXMenuItem",
        "AXTab", "AXRadioButton", "AXCheckBox", "AXPopUpButton", "AXComboBox",
        "AXSearchField", "AXMenuButton", "AXToolbarButton", "AXDisclosureTriangle"
    ]
    let inputRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"]
    let containerRoles: Set<String> = ["AXWindow", "AXScrollArea", "AXSplitGroup", "AXApplication", "AXSheet", "AXDrawer"]

    var queue: [(AXUIElement, Int)] = [(root as! AXUIElement, 0)]
    var seenRectKeys = Set<String>()
    var seenCenters: [(label: String, cx: Int, cy: Int)] = []
    var idx = 0
    var visited = 0
    let maxVisited = 1500

    while !queue.isEmpty && results.count < limit && visited < maxVisited {
        let (el, depth) = queue.removeFirst()
        visited += 1
        if depth > 18 { continue }

        var hiddenRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, "AXHidden" as CFString, &hiddenRef) == .success,
           let isHidden = hiddenRef as? Bool, isHidden {
            continue
        }

        var roleRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleRef)
        let role = (roleRef as? String) ?? ""
        if role == "AXSecureTextField" { continue }

        var titleRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXTitleAttribute as CFString, &titleRef)
        let elTitle = (titleRef as? String) ?? ""
        if elTitle == "WatermarkWidget" { continue }

        let isStandardInteractive = interactiveRoles.contains(role)
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        var pt = CGPoint.zero
        var sz = CGSize.zero
        var hasFrame = false

        if isStandardInteractive || !containerRoles.contains(role) {
            if AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
               AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
               let pVal = posRef, let sVal = sizeRef {
                AXValueGetValue(pVal as! AXValue, .cgPoint, &pt)
                AXValueGetValue(sVal as! AXValue, .cgSize, &sz)
                hasFrame = true
            }
        }

        let isClickableTitled = !isStandardInteractive
            && hasFrame
            && !containerRoles.contains(role)
            && sz.width >= 8 && sz.height >= 8
            && sz.width <= 600 && sz.height <= 200
            && elementSupportsPress(el)

        if (isStandardInteractive || isClickableTitled) && hasFrame && sz.width >= 8 && sz.height >= 8 {
            let relX = pt.x - displayOrigin.x
            let relY = pt.y - displayOrigin.y
            let elRect = CGRect(x: relX, y: relY, width: sz.width, height: sz.height)
            if elRect.intersects(screenRect) && elRect.intersects(viewportRect) {
                var label = elTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                if label.isEmpty {
                    for attr in [kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXValueAttribute] {
                        var ref: CFTypeRef?
                        if AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success,
                           let s = ref as? String, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            label = String(s.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
                            break
                        }
                    }
                } else {
                    label = String(label.prefix(80))
                }
                if label.isEmpty && inputRoles.contains(role) {
                    label = role.replacingOccurrences(of: "AX", with: "").lowercased()
                }
                if !label.isEmpty {
                    let rx = Int(relX.rounded())
                    let ry = Int(relY.rounded())
                    let rw = Int(sz.width.rounded())
                    let rh = Int(sz.height.rounded())
                    let rectKey = "\(role)|\(label)|\(rx)|\(ry)|\(rw)|\(rh)"
                    let cx = rx + rw / 2
                    let cy = ry + rh / 2
                    let dupCenter = seenCenters.contains {
                        $0.label == label && abs($0.cx - cx) < 6 && abs($0.cy - cy) < 6
                    }
                    if !seenRectKeys.contains(rectKey) && !dupCenter {
                        seenRectKeys.insert(rectKey)
                        seenCenters.append((label: label, cx: cx, cy: cy))
                        idx += 1
                        results.append(AxNodeInfo(
                            id: "ax_\(idx)",
                            somId: somEnabled ? idx : nil,
                            role: role.replacingOccurrences(of: "AX", with: "").lowercased(),
                            label: label,
                            x: rx,
                            y: ry,
                            width: rw,
                            height: rh,
                            secure: false
                        ))
                    }
                }
            }
        }

        var childrenRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
           let children = childrenRef as? [AXUIElement] {
            for child in children.prefix(70) {
                queue.append((child, depth + 1))
            }
        }
    }

    return results
}

func drawSomBadges(
    ctx: CGContext,
    outW: Int,
    outH: Int,
    originX: CGFloat,
    originY: CGFloat,
    scaleX: CGFloat,
    scaleY: CGFloat,
    elements: [AxNodeInfo]
) {
    let font = CTFontCreateWithName("Menlo-Bold" as CFString, 11.0, nil)
    let textColor = CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
    var placedBadges: [CGRect] = []

    for el in elements {
        guard let somId = el.somId else { continue }
        let ex = (CGFloat(el.x) - originX) * scaleX
        let ey = (CGFloat(el.y) - originY) * scaleY
        let ew = CGFloat(el.width) * scaleX
        let eh = CGFloat(el.height) * scaleY

        // Skip elements completely outside the output canvas
        if ex + ew < 0 || ey + eh < 0 || ex > CGFloat(outW) || ey > CGFloat(outH) {
            continue
        }

        // Subtle cyan outline around target element
        ctx.saveGState()
        let cgBoxY = CGFloat(outH) - ey - eh
        ctx.setStrokeColor(red: 0.22, green: 0.74, blue: 0.97, alpha: 0.50)
        ctx.setLineWidth(1.0)
        ctx.stroke(CGRect(x: ex, y: cgBoxY, width: ew, height: eh))
        ctx.restoreGState()

        // Measure "#N"
        let tag = "#\(somId)"
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: textColor
        ]
        let attrStr = NSAttributedString(string: tag, attributes: attrs)
        let line = CTLineCreateWithAttributedString(attrStr)
        let textBounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)

        let bw = max(20.0, ceil(textBounds.width) + 9.0)
        let bh: CGFloat = 15.0
        var bx = min(max(2.0, ex), CGFloat(outW) - bw - 2.0)
        var by = (ey >= bh + 2.0)
            ? (ey - bh - 1.0)
            : min(max(2.0, ey), CGFloat(outH) - bh - 2.0)

        var candidate = CGRect(x: bx, y: by, width: bw, height: bh)
        var attempts = 0
        while placedBadges.contains(where: { $0.intersects(candidate) }) && attempts < 4 {
            attempts += 1
            if bx + bw + 3.0 <= CGFloat(outW) - bw - 2.0 {
                bx += bw + 3.0
            } else {
                by = min(CGFloat(outH) - bh - 2.0, by + bh + 2.0)
            }
            candidate = CGRect(x: bx, y: by, width: bw, height: bh)
        }
        placedBadges.append(candidate)

        let cgBadgeY = CGFloat(outH) - by - bh
        let badgeRect = CGRect(x: bx, y: cgBadgeY, width: bw, height: bh)
        let path = CGPath(roundedRect: badgeRect, cornerWidth: 4.0, cornerHeight: 4.0, transform: nil)

        ctx.saveGState()
        ctx.addPath(path)
        ctx.setFillColor(red: 0.04, green: 0.09, blue: 0.22, alpha: 0.92)
        ctx.fillPath()
        ctx.addPath(path)
        ctx.setStrokeColor(red: 0.22, green: 0.78, blue: 0.98, alpha: 0.98)
        ctx.setLineWidth(1.25)
        ctx.strokePath()

        ctx.textMatrix = .identity
        let textX = bx + (bw - textBounds.width) / 2.0 - textBounds.origin.x
        let textY = cgBadgeY + (bh - textBounds.height) / 2.0 - textBounds.origin.y
        ctx.textPosition = CGPoint(x: textX, y: textY)
        CTLineDraw(line, ctx)
        ctx.restoreGState()
    }
}

func encodeFrameDataURL(
    sourceImage: CGImage,
    logicalWidth: Int,
    logicalHeight: Int,
    maxEdge: Int,
    quality: Double,
    cropRegion: CropRegionInfo?,
    elements: [AxNodeInfo],
    cursor: CGPoint,
    drawCursor: Bool,
    somEnabled: Bool
) -> String? {
    var drawSource = sourceImage
    let longEdge = max(logicalWidth, logicalHeight)
    let baseScale: CGFloat = (maxEdge > 0 && longEdge > maxEdge) ? (CGFloat(maxEdge) / CGFloat(longEdge)) : 1.0
    var outW = max(1, Int((CGFloat(logicalWidth) * baseScale).rounded()))
    var outH = max(1, Int((CGFloat(logicalHeight) * baseScale).rounded()))
    var originX: CGFloat = 0
    var originY: CGFloat = 0
    var scaleX: CGFloat = baseScale
    var scaleY: CGFloat = baseScale

    if let crop = cropRegion, logicalWidth > 0, logicalHeight > 0 {
        let imgScaleX = CGFloat(sourceImage.width) / CGFloat(logicalWidth)
        let imgScaleY = CGFloat(sourceImage.height) / CGFloat(logicalHeight)
        let pixelCropRect = CGRect(
            x: CGFloat(crop.x) * imgScaleX,
            y: CGFloat(crop.y) * imgScaleY,
            width: CGFloat(crop.width) * imgScaleX,
            height: CGFloat(crop.height) * imgScaleY
        ).integral
        if let cropped = sourceImage.cropping(to: pixelCropRect) {
            drawSource = cropped
            outW = crop.imageWidth
            outH = crop.imageHeight
            originX = CGFloat(crop.x)
            originY = CGFloat(crop.y)
            scaleX = CGFloat(outW) / CGFloat(max(1, crop.width))
            scaleY = CGFloat(outH) / CGFloat(max(1, crop.height))
        }
    }

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: outW,
        height: outH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }

    ctx.interpolationQuality = .high
    ctx.draw(drawSource, in: CGRect(x: 0, y: 0, width: outW, height: outH))

    if somEnabled && !elements.isEmpty {
        drawSomBadges(
            ctx: ctx,
            outW: outW,
            outH: outH,
            originX: originX,
            originY: originY,
            scaleX: scaleX,
            scaleY: scaleY,
            elements: elements
        )
    }

    if drawCursor {
        let cx = (cursor.x - originX) * scaleX
        let cyTop = (cursor.y - originY) * scaleY
        if cx >= -12 && cx <= CGFloat(outW) + 12 && cyTop >= -12 && cyTop <= CGFloat(outH) + 12 {
            let cy = CGFloat(outH) - cyTop
            let arrowScale = max(0.75, min(1.0, (scaleX + scaleY) * 0.5))
            ctx.saveGState()
            ctx.setFillColor(red: 0.22, green: 0.74, blue: 0.97, alpha: 0.95)
            ctx.setStrokeColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
            ctx.setLineWidth(2.0 * arrowScale)
            ctx.beginPath()
            ctx.move(to: CGPoint(x: cx, y: cy))
            ctx.addLine(to: CGPoint(x: cx + 18 * arrowScale, y: cy - 9 * arrowScale))
            ctx.addLine(to: CGPoint(x: cx + 10 * arrowScale, y: cy - 11 * arrowScale))
            ctx.addLine(to: CGPoint(x: cx + 7 * arrowScale, y: cy - 19 * arrowScale))
            ctx.closePath()
            ctx.drawPath(using: .fillStroke)
            ctx.restoreGState()
        }
    }

    guard let outImg = ctx.makeImage() else { return nil }
    let rep = NSBitmapImageRep(cgImage: outImg)
    let clampedQuality = min(0.95, max(0.2, cropRegion != nil ? max(quality, 0.74) : quality))
    guard let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: clampedQuality]) else { return nil }
    return "data:image/jpeg;base64,\(jpeg.base64EncodedString())"
}

func fallbackScreencaptureCGImage(displayBounds: CGRect) -> CGImage? {
    let tmp = "/tmp/opendive_fb_\(ProcessInfo.processInfo.processIdentifier).jpg"
    let rectArg = "\(Int(displayBounds.origin.x.rounded())),\(Int(displayBounds.origin.y.rounded())),\(Int(displayBounds.width.rounded())),\(Int(displayBounds.height.rounded()))"
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-R", rectArg, "-t", "jpg", tmp]
    try? proc.run()
    proc.waitUntilExit()
    defer { try? FileManager.default.removeItem(atPath: tmp) }
    guard let img = NSImage(contentsOfFile: tmp) else { return nil }
    var rect = CGRect(origin: .zero, size: img.size)
    return img.cgImage(forProposedRect: &rect, context: nil, hints: nil)
}

func buildSnapshot(
    drawCursor: Bool,
    maxEdge: Int = 1280,
    quality: Double = 0.55,
    somEnabled: Bool = true,
    focusWindowCrop: Bool = true,
    streamCache: AnyObject?
) -> SnapshotPayload {
    let fm = frontmostAppInfo()
    let target = targetDisplayForSnapshot(frontmost: fm)
    let logicalW = Int(target.bounds.width.rounded())
    let logicalH = Int(target.bounds.height.rounded())
    let originX = Int(target.bounds.origin.x.rounded())
    let originY = Int(target.bounds.origin.y.rounded())

    let globalCur = currentGlobalCursorPoint()
    let relCursor = CGPoint(x: globalCur.x - target.bounds.origin.x, y: globalCur.y - target.bounds.origin.y)

    let blocked = fm?.privacyBlocked ?? false

    let screenRect = CGRect(x: 0, y: 0, width: logicalW, height: logicalH)
    let cropRegion = computeFocusCropRegion(
        frontmost: fm,
        displayOrigin: target.bounds.origin,
        logicalW: logicalW,
        logicalH: logicalH,
        focusWindowCrop: focusWindowCrop,
        blocked: blocked
    )
    let viewportRect = cropRegion.map {
        CGRect(x: $0.x, y: $0.y, width: $0.width, height: $0.height)
    } ?? screenRect

    let elements = (!blocked && fm != nil)
        ? collectAxElements(
            pid: fm!.pid,
            displayOrigin: target.bounds.origin,
            screenRect: screenRect,
            viewportRect: viewportRect,
            somEnabled: somEnabled
        )
        : []

    var frameImg: CGImage?
    var captureSource = "screencapture"
    var fps = 0
    var captured = 0
    var skipped = 0

    if #available(macOS 14.0, *), let cache = streamCache as? ScreenStreamCache {
        cache.ensureDisplay(target.displayID)
        let info = cache.latestFrame(for: target.displayID)
        if let cachedImg = info.image {
            frameImg = cachedImg
            captureSource = "ScreenCaptureKit"
            fps = info.fps
            captured = info.captured
            skipped = info.skipped
        }
    }

    if frameImg == nil && !blocked {
        frameImg = fallbackScreencaptureCGImage(displayBounds: target.bounds)
    }

    let frameUrl: String? = (!blocked && frameImg != nil)
        ? encodeFrameDataURL(
            sourceImage: frameImg!,
            logicalWidth: logicalW,
            logicalHeight: logicalH,
            maxEdge: maxEdge,
            quality: quality,
            cropRegion: cropRegion,
            elements: elements,
            cursor: relCursor,
            drawCursor: drawCursor,
            somEnabled: somEnabled
        )
        : nil

    return SnapshotPayload(
        width: logicalW,
        height: logicalH,
        scaleFactor: target.scaleFactor,
        displayId: target.displayID,
        displayOriginX: originX,
        displayOriginY: originY,
        cursorX: Int(relCursor.x.rounded()),
        cursorY: Int(relCursor.y.rounded()),
        frontmost: fm,
        elements: elements,
        frameDataUrl: frameUrl,
        cursorComposited: drawCursor,
        cropRegion: cropRegion,
        captureSource: captureSource,
        fps: fps,
        framesCaptured: captured,
        framesSkippedChangeGate: skipped
    )
}

func virtualKeyCode(for name: String) -> CGKeyCode? {
    let map: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
        "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
        "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "return": 36,
        "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
        ".": 47, "tab": 48, "space": 49, "`": 50, "backspace": 51, "delete": 51, "esc": 53, "escape": 53,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100
    ]
    return map[name.lowercased()]
}

func snapshotPasteboardItems(_ pb: NSPasteboard) -> [NSPasteboardItem] {
    guard let items = pb.pasteboardItems else { return [] }
    return items.map { item in
        let copy = NSPasteboardItem()
        for type in item.types {
            if let data = item.data(forType: type) {
                copy.setData(data, forType: type)
            }
        }
        return copy
    }
}

func postTextReliably(_ text: String, delayMs: Int) {
    guard !text.isEmpty else { return }

    let needsClipboardPaste = text.unicodeScalars.contains { !$0.isASCII || $0.value == 10 || $0.value == 13 } || text.count > 16
    if needsClipboardPaste {
        let pb = NSPasteboard.general
        let savedItems = snapshotPasteboardItems(pb)
        pb.clearContents()
        pb.setString(text, forType: .string)
        let pastedChangeCount = pb.changeCount

        usleep(25_000)
        postChord("cmd+v")
        usleep(160_000)

        if pb.changeCount == pastedChangeCount && !savedItems.isEmpty {
            pb.clearContents()
            pb.writeObjects(savedItems)
        }
        return
    }

    for scalar in text.unicodeScalars {
        var units = Array(String(scalar).utf16)
        if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true) {
            down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            down.post(tap: .cghidEventTap)
        }
        if let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
            up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            up.post(tap: .cghidEventTap)
        }
        if delayMs > 0 { usleep(useconds_t(min(delayMs, 40) * 1000)) }
    }
}

func postChord(_ chord: String) {
    let parts = chord.lowercased().split(separator: "+").map(String.init)
    var flags: CGEventFlags = []
    var mainKey: String?
    for p in parts {
        switch p {
        case "cmd", "command", "super", "meta": flags.insert(.maskCommand)
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "opt", "option": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        default: mainKey = p
        }
    }
    guard let key = mainKey, let code = virtualKeyCode(for: key) else { return }
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true) {
        down.flags = flags
        down.post(tap: .cghidEventTap)
    }
    if let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
        up.flags = flags
        up.post(tap: .cghidEventTap)
    }
}

func performClick(x: Double, y: Double, button: String, count: Int) {
    let pt = CGPoint(x: x, y: y)
    let downType: CGEventType = button == "right" ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = button == "right" ? .rightMouseUp : .leftMouseUp
    let cgBtn: CGMouseButton = button == "right" ? .right : .left
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(12_000)
    for c in 1...max(1, count) {
        let d = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgBtn)
        d?.setIntegerValueField(.mouseEventClickState, value: Int64(c))
        d?.post(tap: .cghidEventTap)
        let u = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgBtn)
        u?.setIntegerValueField(.mouseEventClickState, value: Int64(c))
        u?.post(tap: .cghidEventTap)
    }
}

func performDrag(x1: Double, y1: Double, x2: Double, y2: Double) {
    let p1 = CGPoint(x: x1, y: y1)
    let p2 = CGPoint(x: x2, y: y2)
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: p1, mouseButton: .left)?.post(tap: .cghidEventTap)
    for i in 1...12 {
        let t = Double(i) / 12.0
        let pt = CGPoint(x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t)
        CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
        usleep(8000)
    }
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: p2, mouseButton: .left)?.post(tap: .cghidEventTap)
}

func releaseAllInputs() {
    for code: CGKeyCode in [56, 59, 58, 55] {
        CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)?.post(tap: .cghidEventTap)
    }
    let pt = currentGlobalCursorPoint()
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
}

func runDaemon(fps: Int) {
    var streamCache: AnyObject? = nil
    if #available(macOS 14.0, *) {
        let cache = ScreenStreamCache()
        cache.start(fps: fps, displayID: CGMainDisplayID())
        streamCache = cache
    }

    let readyLine = "{\"ready\":true,\"capture\":\"ScreenCaptureKit\",\"fps\":\(fps)}\n"
    FileHandle.standardOutput.write(Data(readyLine.utf8))

    while let line = readLine(strippingNewline: true) {
        guard !line.isEmpty,
              let data = line.data(using: .utf8),
              let req = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let op = req["op"] as? String else { continue }
        let reqId = req["id"] as? Int ?? 0

        var responseObj: [String: Any] = ["id": reqId, "ok": true]
        switch op {
        case "snapshot":
            let drawCursor = (req["cursor"] as? Bool) ?? true
            let maxEdge = (req["maxEdge"] as? Int) ?? (req["maxEdge"] as? Double).map { Int($0) } ?? 1280
            let quality = (req["quality"] as? Double) ?? (req["quality"] as? Int).map { Double($0) } ?? 0.55
            let somEnabled = (req["somEnabled"] as? Bool) ?? true
            let focusWindowCrop = (req["focusWindowCrop"] as? Bool) ?? true
            let snap = buildSnapshot(
                drawCursor: drawCursor,
                maxEdge: maxEdge,
                quality: quality,
                somEnabled: somEnabled,
                focusWindowCrop: focusWindowCrop,
                streamCache: streamCache
            )
            if let encoded = try? JSONEncoder().encode(snap),
               let dict = try? JSONSerialization.jsonObject(with: encoded) {
                responseObj["data"] = dict
            }
        case "move":
            let x = (req["x"] as? Double) ?? 0
            let y = (req["y"] as? Double) ?? 0
            CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left)?.post(tap: .cghidEventTap)
        case "click":
            performClick(
                x: (req["x"] as? Double) ?? 0,
                y: (req["y"] as? Double) ?? 0,
                button: (req["button"] as? String) ?? "left",
                count: (req["count"] as? Int) ?? 1
            )
        case "down":
            let x = (req["x"] as? Double) ?? 0
            let y = (req["y"] as? Double) ?? 0
            let right = ((req["button"] as? String) ?? "left") == "right"
            CGEvent(mouseEventSource: nil, mouseType: right ? .rightMouseDown : .leftMouseDown, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: right ? .right : .left)?.post(tap: .cghidEventTap)
        case "up":
            let x = (req["x"] as? Double) ?? 0
            let y = (req["y"] as? Double) ?? 0
            let right = ((req["button"] as? String) ?? "left") == "right"
            CGEvent(mouseEventSource: nil, mouseType: right ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: right ? .right : .left)?.post(tap: .cghidEventTap)
        case "drag":
            performDrag(
                x1: (req["x1"] as? Double) ?? 0,
                y1: (req["y1"] as? Double) ?? 0,
                x2: (req["x2"] as? Double) ?? 0,
                y2: (req["y2"] as? Double) ?? 0
            )
        case "scroll":
            let dy = Int32((req["dy"] as? Int) ?? 0)
            let dx = Int32((req["dx"] as? Int) ?? 0)
            CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)?.post(tap: .cghidEventTap)
        case "type":
            postTextReliably((req["text"] as? String) ?? "", delayMs: (req["delayMs"] as? Int) ?? 8)
        case "press":
            postChord((req["chord"] as? String) ?? "")
        case "release":
            releaseAllInputs()
        case "open":
            let appName = (req["app"] as? String) ?? ""
            let res = openAndActivateApp(appName)
            if res.ok {
                responseObj["data"] = [
                    "app": res.appName ?? appName,
                    "bundleId": res.bundleId ?? ""
                ]
            } else {
                responseObj["ok"] = false
                responseObj["error"] = res.error ?? "Failed to open '\(appName)'"
            }
        default:
            responseObj["ok"] = false
            responseObj["error"] = "Unknown op: \(op)"
        }

        if let outData = try? JSONSerialization.data(withJSONObject: responseObj),
           var outStr = String(data: outData, encoding: .utf8) {
            outStr.append("\n")
            FileHandle.standardOutput.write(Data(outStr.utf8))
        }
    }
}

@main
struct OpenDiveBridge {
    static func main() {
        let args = CommandLine.arguments
        guard args.count >= 2 else {
            fputs("Usage: opendive-mac-bridge <daemon|snapshot|frontmost|move|click|down|up|drag|scroll|type|press|release|open>\n", stderr)
            exit(1)
        }

        switch args[1] {
        case "daemon":
            let fps = args.count >= 3 ? (Int(args[2]) ?? 20) : 20
            runDaemon(fps: fps)
        case "snapshot":
            let snap = buildSnapshot(
                drawCursor: args.contains("--cursor"),
                somEnabled: !args.contains("--no-som"),
                focusWindowCrop: !args.contains("--no-crop"),
                streamCache: nil
            )
            if let data = try? JSONEncoder().encode(snap), let str = String(data: data, encoding: .utf8) {
                print(str)
            }
        case "frontmost":
            if let fm = frontmostAppInfo(),
               let data = try? JSONEncoder().encode(fm),
               let str = String(data: data, encoding: .utf8) {
                print(str)
            }
        case "move":
            guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(2) }
            CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left)?.post(tap: .cghidEventTap)
        case "click":
            guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(2) }
            performClick(x: x, y: y, button: args.count >= 5 ? args[4] : "left", count: args.count >= 6 ? (Int(args[5]) ?? 1) : 1)
        case "down":
            guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(2) }
            let right = args.count >= 5 && args[4] == "right"
            CGEvent(mouseEventSource: nil, mouseType: right ? .rightMouseDown : .leftMouseDown, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: right ? .right : .left)?.post(tap: .cghidEventTap)
        case "up":
            guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(2) }
            let right = args.count >= 5 && args[4] == "right"
            CGEvent(mouseEventSource: nil, mouseType: right ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: right ? .right : .left)?.post(tap: .cghidEventTap)
        case "drag":
            guard args.count >= 6,
                  let x1 = Double(args[2]), let y1 = Double(args[3]),
                  let x2 = Double(args[4]), let y2 = Double(args[5]) else { exit(2) }
            performDrag(x1: x1, y1: y1, x2: x2, y2: y2)
        case "scroll":
            guard args.count >= 3, let dy = Int32(args[2]) else { exit(2) }
            let dx: Int32 = args.count >= 4 ? (Int32(args[3]) ?? 0) : 0
            CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)?.post(tap: .cghidEventTap)
        case "type":
            guard args.count >= 3 else { exit(2) }
            postTextReliably(args[2], delayMs: args.count >= 4 ? (Int(args[3]) ?? 8) : 8)
        case "press":
            guard args.count >= 3 else { exit(2) }
            postChord(args[2])
        case "release":
            releaseAllInputs()
        case "open":
            guard args.count >= 3 else { exit(2) }
            let res = openAndActivateApp(args[2])
            if res.ok {
                let info: [String: String] = ["app": res.appName ?? args[2], "bundleId": res.bundleId ?? ""]
                if let data = try? JSONSerialization.data(withJSONObject: info),
                   let str = String(data: data, encoding: .utf8) {
                    print(str)
                }
            } else {
                fputs("\(res.error ?? "Failed to open app")\n", stderr)
                exit(1)
            }
        default:
            fputs("Unknown command: \(args[1])\n", stderr)
            exit(1)
        }
    }
}
