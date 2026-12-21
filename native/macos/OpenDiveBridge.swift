// OpenDiveBridge.swift — Native macOS Persistent ScreenCaptureKit + AXUIElement + CGEvent Daemon
// Compiles on macOS 14+ with Xcode Command Line Tools:
//   Standalone:
//     swiftc -O -parse-as-library OpenDiveBridge.swift -framework AppKit -framework CoreGraphics -framework CoreImage -framework CoreText -framework CoreMedia -framework CoreVideo -framework ApplicationServices -framework Carbon -framework ScreenCaptureKit -o build/opendive-mac-bridge
//   With injected source hash:
//     swiftc -O -parse-as-library -DOPENDIVE_HAS_BUILD_INFO OpenDiveBridge.swift BridgeBuildInfo.swift -framework AppKit -framework CoreGraphics -framework CoreImage -framework CoreText -framework CoreMedia -framework CoreVideo -framework ApplicationServices -framework Carbon -framework ScreenCaptureKit -o build/opendive-mac-bridge
//
// Supports TWO modes:
//   1. Persistent NDJSON RPC Daemon (`opendive-mac-bridge daemon`):
//      - Runs ScreenCaptureKit (SCStream) continuously at 20 FPS with pixel change-gating
//      - Tracks the active/main display accurately across multi-monitor Retina setups
//      - Excludes OpenDive windows so screenshots are 100% unobstructed
//      - Composites OpenDive cursor arrow into outbound JPEG frames
//   2. Single-shot CLI (`opendive-mac-bridge <snapshot|frontmost|move|click|...>`)

import Foundation
import Darwin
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

enum BridgeBuildMeta {
    static let version = "1.2.0"
    static let capabilities: [String] = [
        "permissions",
        "set-guardrails",
        "privacy-shield-input",
        "keydown-keyup",
        "list-windows",
        "window-snapshot",
        "post-key-to-pid",
        "post-text-to-pid",
        "background-ax"
    ]
    static var sourceHash: String {
        #if OPENDIVE_HAS_BUILD_INFO
        return opendiveBridgeSourceHash
        #else
        return "dev-local"
        #endif
    }
}

struct DaemonGuardrails {
    var blockedBundleIds: Set<String>
    var blockedAppNames: Set<String>
    var blockedTitlePatterns: [String]

    static let empty = DaemonGuardrails(
        blockedBundleIds: [],
        blockedAppNames: [],
        blockedTitlePatterns: []
    )

    static func from(
        blockedBundleIds: [String] = [],
        blockedAppNames: [String] = [],
        blockedTitlePatterns: [String] = []
    ) -> DaemonGuardrails {
        let normalizedBundles = Set(
            blockedBundleIds
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
        )
        let normalizedApps = Set(
            blockedAppNames
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
        )
        let normalizedTitles = blockedTitlePatterns
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }
        return DaemonGuardrails(
            blockedBundleIds: normalizedBundles,
            blockedAppNames: normalizedApps,
            blockedTitlePatterns: normalizedTitles
        )
    }

    var isEmpty: Bool {
        blockedBundleIds.isEmpty && blockedAppNames.isEmpty && blockedTitlePatterns.isEmpty
    }

    func matchesExactApp(appName: String, bundleId: String) -> String? {
        let bid = bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !bid.isEmpty && blockedBundleIds.contains(bid) {
            return "Blocked bundle ID '\(bundleId)'"
        }
        let appLower = appName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !appLower.isEmpty && blockedAppNames.contains(appLower) {
            return "Blocked application '\(appName)'"
        }
        return nil
    }

    func matchesWindowTitle(_ windowTitle: String?) -> String? {
        guard let wt = windowTitle?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !wt.isEmpty else {
            return nil
        }
        for pattern in blockedTitlePatterns {
            if wt.contains(pattern) {
                return "Blocked window title pattern '\(pattern)'"
            }
        }
        return nil
    }
}

let protectedBundleIDs: Set<String> = [
    "com.apple.keychainaccess",
    "com.apple.passwords",                  // com.apple.Passwords
    "com.apple.systempreferences",          // System Settings / 系统设置
    "com.apple.securityagent",              // Security / authentication prompt
    "com.apple.localauthentication.uiagent",// Touch ID / biometric auth dialog
    "com.apple.coreservicesuiagent",        // System CoreServices auth dialog
    "com.apple.usernotificationcenter",     // System notification / prompt center
    "com.apple.loginwindow",                // macOS lock / login window
    "com.apple.screensaver.engine",         // Screen saver / lock screen
    "com.bitwarden.desktop",
    "com.dashlane.dashlanephonefinal",
    "com.lastpass.lastpass",                // com.lastpass.LastPass
    "com.nordsec.nordpass",
    "me.proton.pass.catalyst",
    "me.proton.pass.electron",
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "org.keepassxc.keepassxc"
]

private let privateWindowTitlePatterns: [NSRegularExpression] = {
    let rawPatterns = [
        "\\(incognito\\)",
        "\\(inkognito\\)",
        "\\(private\\)",
        "\\binprivate\\b",
        "private\\s+browsing",
        "无痕模式",
        "隐私窗口",
        "隐私浏览",
        "私密浏览",
        "访客模式",
        "\\bguest\\b",
        "(?:^|\\s)[-(]\\s*private\\s*$"
    ]
    return rawPatterns.compactMap {
        try? NSRegularExpression(pattern: $0, options: [.caseInsensitive])
    }
}()

func isPrivateWindowTitle(_ title: String?) -> Bool {
    guard let raw = title?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return false
    }
    let nsRange = NSRange(raw.startIndex..<raw.endIndex, in: raw)
    return privateWindowTitlePatterns.contains { $0.firstMatch(in: raw, options: [], range: nsRange) != nil }
}

typealias AXUIElementGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

private let cachedAXUIElementGetWindow: AXUIElementGetWindowFn? = {
    // RTLD_DEFAULT is ((void *) -2) in <dlfcn.h> and unavailable as a macro in Swift
    guard let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2),
          let sym = dlsym(rtldDefault, "_AXUIElementGetWindow") else {
        return nil
    }
    return unsafeBitCast(sym, to: AXUIElementGetWindowFn.self)
}()

func axWindowId(for axWin: AXUIElement) -> CGWindowID? {
    guard let fn = cachedAXUIElementGetWindow else { return nil }
    var wid: CGWindowID = 0
    let err = fn(axWin, &wid)
    guard err == .success, wid != 0 else { return nil }
    return wid
}

private let configuredAxAppPidsLock = NSLock()
private var configuredAxAppPids = Set<pid_t>()

func makeTimedAxApp(pid: pid_t, timeout: Float = 0.25) -> AXUIElement {
    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, timeout)
    return axApp
}

func ensureAxAccessibilityEnabled(axApp: AXUIElement, pid: pid_t) {
    configuredAxAppPidsLock.lock()
    let alreadySet = configuredAxAppPids.contains(pid)
    if !alreadySet {
        configuredAxAppPids.insert(pid)
    }
    configuredAxAppPidsLock.unlock()
    if !alreadySet {
        AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    }
}

struct BridgeWindowBounds: Codable {
    let x: Int
    let y: Int
    let width: Int
    let height: Int
}

struct BridgeWindowInfo: Codable {
    let windowId: String
    let cgWindowId: UInt32
    let pid: Int32
    let app: String
    let bundleId: String
    let title: String
    let bounds: BridgeWindowBounds?
    let displayId: UInt32?
    let isOnScreen: Bool
    let minimized: Bool
    let isFrontmost: Bool
    let privacyBlocked: Bool
    let hasSecureInput: Bool
    let isPrivateOrIncognito: Bool
}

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
    let windowId: String?

    init(
        id: String,
        somId: Int?,
        role: String,
        label: String,
        x: Int,
        y: Int,
        width: Int,
        height: Int,
        secure: Bool,
        windowId: String? = nil
    ) {
        self.id = id
        self.somId = somId
        self.role = role
        self.label = label
        self.x = x
        self.y = y
        self.width = width
        self.height = height
        self.secure = secure
        self.windowId = windowId
    }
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

struct CropRegionInput {
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let imageWidth: Int?
    let imageHeight: Int?
}

struct DisplayBoundsInfo: Codable {
    let displayId: UInt32
    let index: Int
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let isPrimary: Bool
    let isActiveTarget: Bool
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
    let privacyBlocked: Bool
    let frontmost: FrontmostInfo?
    let elements: [AxNodeInfo]
    let frameDataUrl: String?
    let thumbnailDataUrl: String?
    let frameHash: String?
    let cursorComposited: Bool
    let cropRegion: CropRegionInfo?
    let captureSource: String
    let fps: Int
    let framesCaptured: Int
    let framesSkippedChangeGate: Int
    let displays: [DisplayBoundsInfo]?
    let primaryImageWidth: Int?
    let primaryImageHeight: Int?
    let secondaryCollageHeight: Int?
}

struct FocusedElementState: Codable {
    let role: String
    let subrole: String?
    let title: String?
    let value: String?
    let valueLength: Int?
    let valueTruncated: Bool
    let redacted: Bool
    let isEditable: Bool?
}

struct FocusedStatePayload: Codable {
    let app: String
    let bundleId: String
    let pid: Int32
    let windowTitle: String?
    let privacyBlocked: Bool
    let redacted: Bool
    let role: String?
    let title: String?
    let value: String?
    let valueLength: Int?
    let valueTruncated: Bool
    let focusedElement: FocusedElementState?
    let durationMs: Double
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

func targetDisplayForSnapshot(
    frontmost: FrontmostInfo?,
    displayTarget: String = "active"
) -> (displayID: CGDirectDisplayID, bounds: CGRect, scaleFactor: Double, includeSecondary: Bool, normalizedTarget: String) {
    let mainID = CGMainDisplayID()
    let mode = displayTarget.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    var uniqueIDs: [CGDirectDisplayID] = []
    var seen = Set<CGDirectDisplayID>()
    for screen in NSScreen.screens {
        let did = cgDisplayID(for: screen)
        if !seen.contains(did) {
            seen.insert(did)
            uniqueIDs.append(did)
        }
    }
    if uniqueIDs.isEmpty {
        uniqueIDs = [mainID]
    }

    var activeDisplayID = mainID
    if let fm = frontmost, !fm.privacyBlocked, let winRect = focusedWindowBounds(pid: fm.pid) {
        let center = CGPoint(x: winRect.midX, y: winRect.midY)
        for did in uniqueIDs {
            if CGDisplayBounds(did).contains(center) {
                activeDisplayID = did
                break
            }
        }
    }

    var targetID = activeDisplayID
    var includeSecondary = false
    let normalizedMode: String
    switch mode {
    case "builtin", "built-in", "internal", "laptop":
        normalizedMode = "builtin"
        if let builtinID = uniqueIDs.first(where: { CGDisplayIsBuiltin($0) != 0 }) {
            targetID = builtinID
        }
    case "external":
        normalizedMode = "external"
        if CGDisplayIsBuiltin(activeDisplayID) == 0 {
            targetID = activeDisplayID
        } else if CGDisplayIsBuiltin(mainID) == 0 {
            targetID = mainID
        } else if let extID = uniqueIDs.first(where: { CGDisplayIsBuiltin($0) == 0 }) {
            targetID = extID
        }
    case "all":
        normalizedMode = "all"
        includeSecondary = true
    default:
        normalizedMode = "active"
    }

    let bounds = CGDisplayBounds(targetID)
    let matchedScreen = NSScreen.screens.first { cgDisplayID(for: $0) == targetID }
        ?? NSScreen.screens.first { cgDisplayID(for: $0) == mainID }
        ?? NSScreen.screens.first
    let scale = Double(matchedScreen?.backingScaleFactor ?? 2.0)
    return (targetID, bounds, scale, includeSecondary, normalizedMode)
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
    AppAliasRule(aliases: ["脚本编辑器", "script editor"], bundleIDs: ["com.apple.ScriptEditor2"], names: ["Script Editor", "脚本编辑器"]),
    AppAliasRule(aliases: ["快捷指令", "shortcuts"], bundleIDs: ["com.apple.shortcuts"], names: ["Shortcuts", "快捷指令"]),
    AppAliasRule(aliases: ["自动操作", "automator"], bundleIDs: ["com.apple.Automator"], names: ["Automator", "自动操作"]),
    AppAliasRule(aliases: ["谷歌浏览器", "谷歌", "chrome", "google chrome"], bundleIDs: ["com.google.Chrome"], names: ["Google Chrome"]),
    AppAliasRule(aliases: ["safari", "浏览器"], bundleIDs: ["com.apple.Safari"], names: ["Safari"]),
    AppAliasRule(aliases: ["访达", "finder"], bundleIDs: ["com.apple.finder"], names: ["Finder", "访达"]),
    AppAliasRule(aliases: ["备忘录", "notes"], bundleIDs: ["com.apple.Notes"], names: ["Notes", "备忘录"]),
    AppAliasRule(aliases: ["系统设置", "系统偏好设置", "设置", "system settings", "system preferences", "settings"], bundleIDs: ["com.apple.systempreferences"], names: ["System Settings", "System Preferences", "系统设置"]),
    AppAliasRule(aliases: ["密码", "passwords", "apple passwords"], bundleIDs: ["com.apple.Passwords"], names: ["Passwords", "密码"]),
    AppAliasRule(aliases: ["钥匙串访问", "钥匙串", "keychain", "keychain access"], bundleIDs: ["com.apple.keychainaccess"], names: ["Keychain Access", "钥匙串访问"]),
    AppAliasRule(aliases: ["1password"], bundleIDs: ["com.1password.1password", "com.agilebits.onepassword7"], names: ["1Password"]),
    AppAliasRule(aliases: ["bitwarden"], bundleIDs: ["com.bitwarden.desktop"], names: ["Bitwarden"]),
    AppAliasRule(aliases: ["lastpass"], bundleIDs: ["com.lastpass.LastPass"], names: ["LastPass"]),
    AppAliasRule(aliases: ["keepassxc"], bundleIDs: ["org.keepassxc.keepassxc"], names: ["KeePassXC"]),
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
    var result = s.trimmingCharacters(in: .whitespacesAndNewlines)
        .trimmingCharacters(in: CharacterSet(charactersIn: "\"'“”‘’「」『』。，,!！？?"))
    let cnSuffixes = ["应用", "软件", "客户端", "程序", "桌面版", "窗口"]
    let enSuffixes = [".app", "application", "client", "desktop", "app"]
    while !result.isEmpty {
        var stripped = false
        let trimmed = result.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed != result {
            result = trimmed
            stripped = true
        }
        for suf in cnSuffixes where result.count > suf.count && result.hasSuffix(suf) {
            result = String(result.dropLast(suf.count))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            stripped = true
            break
        }
        if stripped { continue }
        let lower = result.lowercased()
        for suf in enSuffixes {
            if suf == ".app" {
                if lower.count > 4 && lower.hasSuffix(".app") {
                    result = String(result.dropLast(4)).trimmingCharacters(in: .whitespacesAndNewlines)
                    stripped = true
                    break
                }
            } else if lower.hasSuffix(" " + suf) && result.count > suf.count + 1 {
                result = String(result.dropLast(suf.count + 1)).trimmingCharacters(in: .whitespacesAndNewlines)
                stripped = true
                break
            } else if lower.hasSuffix(suf) && result.count > suf.count {
                let prefixChar = result[result.index(result.endIndex, offsetBy: -(suf.count + 1))]
                let isAsciiLetter = prefixChar.isASCII && prefixChar.isLetter
                if !isAsciiLetter {
                    result = String(result.dropLast(suf.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                    stripped = true
                    break
                }
            }
        }
        if !stripped { break }
    }
    return result.lowercased()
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

func checkOpenTargetGuardrail(_ rawQuery: String, guardrails: DaemonGuardrails) -> String? {
    let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let rawLower = trimmed.lowercased()

    if protectedBundleIDs.contains(rawLower) || guardrails.blockedBundleIds.contains(rawLower) {
        return "Blocked target bundle ID '\(trimmed)'"
    }
    if guardrails.blockedAppNames.contains(rawLower) {
        return "Blocked target application '\(trimmed)'"
    }

    if rawLower.hasSuffix(".app") && trimmed.contains("/") {
        let appURL = URL(fileURLWithPath: trimmed)
        if let info = readBundleInfo(at: appURL) {
            let bid = info.bundleId.lowercased()
            if protectedBundleIDs.contains(bid) || guardrails.blockedBundleIds.contains(bid) {
                return "Blocked target bundle '\(info.bundleId)'"
            }
            for n in info.names {
                if guardrails.blockedAppNames.contains(n.lowercased()) {
                    return "Blocked target application '\(n)'"
                }
            }
        }
    }

    let (queries, bundleIDs) = candidateQuerySet(for: trimmed)
    for bid in bundleIDs {
        if protectedBundleIDs.contains(bid) || guardrails.blockedBundleIds.contains(bid) {
            return "Blocked target bundle ID '\(bid)'"
        }
    }
    for q in queries where !q.isEmpty {
        if guardrails.blockedAppNames.contains(q) {
            return "Blocked target application '\(trimmed)'"
        }
    }

    if let running = matchRunningApplication(queries: queries, bundleIDs: bundleIDs) {
        let bid = (running.bundleIdentifier ?? "").lowercased()
        let name = running.localizedName ?? trimmed
        if protectedBundleIDs.contains(bid) {
            return "Blocked protected application '\(name)' (\(running.bundleIdentifier ?? ""))"
        }
        if let reason = guardrails.matchesExactApp(appName: name, bundleId: running.bundleIdentifier ?? "") {
            return reason
        }
    }

    return nil
}

func openAndActivateApp(
    _ rawQuery: String,
    guardrails: DaemonGuardrails = .empty
) -> (ok: Bool, appName: String?, bundleId: String?, privacyBlocked: Bool, error: String?) {
    let query = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else {
        return (false, nil, nil, false, "Application name is empty.")
    }

    if let blockedReason = checkOpenTargetGuardrail(query, guardrails: guardrails) {
        return (false, nil, nil, true, blockedReason)
    }

    let (queries, bundleIDs) = candidateQuerySet(for: query)

    // 1. Check already-running applications first
    if let running = matchRunningApplication(queries: queries, bundleIDs: bundleIDs) {
        let runBid = (running.bundleIdentifier ?? "").lowercased()
        let runName = running.localizedName ?? query
        if protectedBundleIDs.contains(runBid) {
            return (false, nil, running.bundleIdentifier, true, "Blocked protected application '\(runName)' (\(runBid))")
        }
        if let reason = guardrails.matchesExactApp(appName: runName, bundleId: running.bundleIdentifier ?? "") {
            return (false, nil, running.bundleIdentifier, true, reason)
        }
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
        return (true, running.localizedName ?? query, running.bundleIdentifier ?? "", false, nil)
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
        let targetBid = target.bundleId.lowercased()
        if protectedBundleIDs.contains(targetBid) || guardrails.blockedBundleIds.contains(targetBid) {
            return (false, nil, target.bundleId, true, "Blocked protected application '\(target.names.first ?? query)' (\(target.bundleId))")
        }
        if target.names.contains(where: { guardrails.blockedAppNames.contains($0.lowercased()) }) {
            return (false, nil, target.bundleId, true, "Blocked application '\(target.names.first ?? query)'")
        }
        let res = runOpenTool(arguments: [target.url.path])
        if res.exitCode != 0 {
            return (false, nil, target.bundleId, false, "Failed to open '\(query)' (\(target.url.lastPathComponent)): \(res.stderr)")
        }
        for _ in 0..<24 {
            if let active = matchRunningApplication(queries: queries, bundleIDs: [target.bundleId.lowercased()]) {
                active.unhide()
                active.activate(options: .activateAllWindows)
                unminimizeAndRaiseWindows(pid: active.processIdentifier)
                return (true, active.localizedName ?? target.names.first ?? query, target.bundleId, false, nil)
            }
            usleep(60_000)
        }
        return (true, target.names.first ?? query, target.bundleId, false, nil)
    }

    // 3. Final fallback to `open -a <query>` (in case app lives in a custom path like /opt or Spotlight index)
    let fallbackRes = runOpenTool(arguments: ["-a", query])
    if fallbackRes.exitCode == 0 {
        usleep(250_000)
        return (true, query, nil, false, nil)
    }

    let errDetail = fallbackRes.stderr.isEmpty ? "Unable to find application named '\(query)'." : fallbackRes.stderr
    return (false, nil, nil, false, errDetail)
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
func matchesBlockedAppRule(
    _ rule: String,
    appName: String,
    bundleId: String,
    windowTitle: String?
) -> Bool {
    let needle = rule.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !needle.isEmpty else { return false }

    let bid = bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if !bid.isEmpty {
        if bid == needle { return true }
        if needle.contains(".") && bid.contains(needle) { return true }
    }

    let appLower = appName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if !appLower.isEmpty && appLower == needle {
        return true
    }

    // Do NOT perform broad windowTitle substring matching for generic app rules.
    // Explicit window title matching is handled exclusively by DaemonGuardrails.blockedTitlePatterns.
    _ = windowTitle
    return false
}

func frontmostAppInfo(
    blockedApps: [String] = [],
    guardrails: DaemonGuardrails = .empty
) -> FrontmostInfo? {
    guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
    let bundleId = app.bundleIdentifier ?? ""
    let name = app.localizedName ?? "macOS"
    let secureInput = IsSecureEventInputEnabled()
    var blocked = secureInput
        || protectedBundleIDs.contains(bundleId.lowercased())
        || guardrails.matchesExactApp(appName: name, bundleId: bundleId) != nil
        || blockedApps.contains { matchesBlockedAppRule($0, appName: name, bundleId: bundleId, windowTitle: nil) }

    var windowTitle = name
    var windowRect: CGRect? = nil
    var resolvedWindowId: CGWindowID = 0
    if !blocked {
        let axApp = makeTimedAxApp(pid: app.processIdentifier, timeout: 0.25)
        var focusedWin: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedWin) == .success,
           let winRef = focusedWin {
            let winEl = winRef as! AXUIElement
            if let wid = axWindowId(for: winEl) {
                resolvedWindowId = wid
            }
            var titleRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(winEl, kAXTitleAttribute as CFString, &titleRef) == .success,
               let t = titleRef as? String, !t.isEmpty {
                windowTitle = t
            }
            if guardrails.matchesWindowTitle(windowTitle) != nil || isPrivateWindowTitle(windowTitle) {
                blocked = true
                windowTitle = name
            } else {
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
        }
        if !blocked && windowRect == nil {
            windowRect = frontmostWindowRectFallback(pid: app.processIdentifier)
        }
        if resolvedWindowId == 0 {
            resolvedWindowId = uniqueCGWindowIdFallback(
                pid: app.processIdentifier,
                bounds: windowRect,
                title: windowTitle == name ? nil : windowTitle
            )
        }
    }

    return FrontmostInfo(
        id: resolvedWindowId != 0 ? "\(resolvedWindowId)" : "\(app.processIdentifier)",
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

func uniqueCGWindowIdFallback(pid: pid_t, bounds: CGRect?, title: String?) -> CGWindowID {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return 0
    }
    var matches: [CGWindowID] = []
    let expectedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    for win in list {
        guard let ownerPid = (win[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, ownerPid == pid,
              let layer = (win[kCGWindowLayer as String] as? NSNumber)?.intValue, layer == 0,
              let wid = (win[kCGWindowNumber as String] as? NSNumber)?.uint32Value, wid != 0,
              let boundsDict = win[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: boundsDict),
              rect.width >= 50 && rect.height >= 50 else {
            continue
        }
        if let expected = bounds {
            let delta = abs(rect.origin.x - expected.origin.x)
                + abs(rect.origin.y - expected.origin.y)
                + abs(rect.size.width - expected.size.width)
                + abs(rect.size.height - expected.size.height)
            if delta > 8.0 { continue }
        }
        if !expectedTitle.isEmpty {
            let cgTitle = ((win[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !cgTitle.isEmpty && cgTitle != expectedTitle {
                continue
            }
        }
        matches.append(wid)
    }
    return matches.count == 1 ? matches[0] : 0
}

func resolveRequestedCropRegion(
    _ req: CropRegionInput,
    logicalW: Int,
    logicalH: Int,
    maxEdge: Int
) -> CropRegionInfo? {
    guard logicalW > 0, logicalH > 0, req.width > 0, req.height > 0 else { return nil }
    let cx0 = max(0, min(logicalW - 1, req.x))
    let cy0 = max(0, min(logicalH - 1, req.y))
    let cx1 = min(logicalW, max(cx0 + 1, req.x + req.width))
    let cy1 = min(logicalH, max(cy0 + 1, req.y + req.height))
    let cropW = cx1 - cx0
    let cropH = cy1 - cy0
    guard cropW >= 16, cropH >= 16 else { return nil }

    var outW: Int
    var outH: Int
    if let iw = req.imageWidth, let ih = req.imageHeight, iw > 0, ih > 0 {
        outW = iw
        outH = ih
    } else {
        // Default 2x local zoom encoding, capped to keep VLM payload compact.
        outW = cropW * 2
        outH = cropH * 2
    }

    let edgeCap = max(1600, maxEdge > 0 ? maxEdge : 1280)
    let longOut = max(outW, outH)
    if longOut > edgeCap {
        let ratio = CGFloat(edgeCap) / CGFloat(longOut)
        outW = max(1, Int((CGFloat(outW) * ratio).rounded()))
        outH = max(1, Int((CGFloat(outH) * ratio).rounded()))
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

func isWatermarkOverlayElement(_ el: AXUIElement) -> Bool {
    let title = (axStringAttr(el, kAXTitleAttribute) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if title == "WatermarkWidget" || title == "WatermarkContent" { return true }
    let desc = (axStringAttr(el, kAXDescriptionAttribute) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if desc == "WatermarkWidget" || desc == "WatermarkContent" { return true }
    return false
}

func preferredInteractiveWindow(for pid: pid_t, axApp existingAxApp: AXUIElement? = nil) -> AXUIElement? {
    let axApp = existingAxApp ?? makeTimedAxApp(pid: pid, timeout: 0.25)
    var focusedWin: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedWin) == .success,
       let fw = focusedWin {
        let winEl = fw as! AXUIElement
        if !isWatermarkOverlayElement(winEl) {
            return winEl
        }
    }
    var mainWin: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXMainWindowAttribute as CFString, &mainWin) == .success,
       let mw = mainWin {
        let winEl = mw as! AXUIElement
        if !isWatermarkOverlayElement(winEl) {
            return winEl
        }
    }
    var winsRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
       let wins = winsRef as? [AXUIElement] {
        for winEl in wins where !isWatermarkOverlayElement(winEl) {
            var hiddenRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(winEl, "AXHidden" as CFString, &hiddenRef) == .success,
               let isHidden = hiddenRef as? Bool, isHidden {
                continue
            }
            var sizeRef: CFTypeRef?
            var sz = CGSize.zero
            if AXUIElementCopyAttributeValue(winEl, kAXSizeAttribute as CFString, &sizeRef) == .success,
               let sVal = sizeRef {
                AXValueGetValue(sVal as! AXValue, .cgSize, &sz)
                if sz.width >= 50 && sz.height >= 50 {
                    return winEl
                }
            }
        }
    }
    return nil
}

struct AxCandidateRecord {
    let info: AxNodeInfo
    let element: AXUIElement
    let globalRect: CGRect
}

func collectAxInteractiveRecords(
    pid: Int32,
    displayOrigin: CGPoint,
    screenRect: CGRect,
    viewportRect: CGRect,
    somEnabled: Bool,
    limit: Int = 40,
    timeBudgetSec: Double? = nil,
    axAppOverride: AXUIElement? = nil,
    rootOverride: AXUIElement? = nil,
    windowId: String? = nil,
    includeMenuBar: Bool = false
) -> [AxCandidateRecord] {
    var records: [AxCandidateRecord] = []
    let deadline: CFAbsoluteTime? = timeBudgetSec.map { CFAbsoluteTimeGetCurrent() + $0 }
    let axApp = axAppOverride ?? makeTimedAxApp(pid: pid, timeout: 0.25)
    // Enable Chromium/Electron accessibility tree (cached per PID to avoid repeated write side effects)
    ensureAxAccessibilityEnabled(axApp: axApp, pid: pid)

    guard let root = rootOverride ?? preferredInteractiveWindow(for: pid, axApp: axApp) else {
        return records
    }

    let interactiveRoles: Set<String> = [
        "AXButton", "AXTextField", "AXTextArea", "AXLink", "AXMenuItem",
        "AXTab", "AXRadioButton", "AXCheckBox", "AXPopUpButton", "AXComboBox",
        "AXSearchField", "AXMenuButton", "AXToolbarButton", "AXDisclosureTriangle"
    ]
    let inputRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"]
    let containerRoles: Set<String> = ["AXWindow", "AXScrollArea", "AXSplitGroup", "AXApplication", "AXSheet", "AXDrawer"]

    var queue: [(AXUIElement, Int)] = [(root, 0)]
    if includeMenuBar {
        var menuBarRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXMenuBarAttribute as CFString, &menuBarRef) == .success,
           let menuBar = menuBarRef {
            queue.append((menuBar as! AXUIElement, 0))
        }
    }
    var seenRectKeys = Set<String>()
    var seenCenters: [(label: String, cx: Int, cy: Int)] = []
    var idx = 0
    var visited = 0
    let maxVisited = 4000
    let maxDepth = 48

    while !queue.isEmpty && records.count < limit && visited < maxVisited {
        if let limitTime = deadline, visited % 16 == 0, CFAbsoluteTimeGetCurrent() >= limitTime {
            break
        }
        let (el, depth) = queue.removeFirst()
        visited += 1
        if depth > maxDepth { continue }

        var hiddenRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, "AXHidden" as CFString, &hiddenRef) == .success,
           let isHidden = hiddenRef as? Bool, isHidden {
            continue
        }

        var roleRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleRef)
        let role = (roleRef as? String) ?? ""
        if role == "AXSecureTextField" { continue }

        if isWatermarkOverlayElement(el) { continue }

        var titleRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXTitleAttribute as CFString, &titleRef)
        let elTitle = (titleRef as? String) ?? ""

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
                        let nodeInfo = AxNodeInfo(
                            id: "ax_\(idx)",
                            somId: somEnabled ? idx : nil,
                            role: role.replacingOccurrences(of: "AX", with: "").lowercased(),
                            label: label,
                            x: rx,
                            y: ry,
                            width: rw,
                            height: rh,
                            secure: false,
                            windowId: windowId
                        )
                        records.append(AxCandidateRecord(
                            info: nodeInfo,
                            element: el,
                            globalRect: CGRect(x: pt.x, y: pt.y, width: sz.width, height: sz.height)
                        ))
                    }
                }
            }
        }

        var childrenRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
           let children = childrenRef as? [AXUIElement] {
            for child in children.prefix(120) {
                queue.append((child, depth + 1))
            }
        }
    }

    return records
}

func collectAxElements(
    pid: Int32,
    displayOrigin: CGPoint,
    screenRect: CGRect,
    viewportRect: CGRect,
    somEnabled: Bool,
    limit: Int = 40
) -> [AxNodeInfo] {
    return collectAxInteractiveRecords(
        pid: pid,
        displayOrigin: displayOrigin,
        screenRect: screenRect,
        viewportRect: viewportRect,
        somEnabled: somEnabled,
        limit: limit
    ).map { $0.info }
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

func computeStableFrameHash(from image: CGImage, skipTopFraction: CGFloat = 0.0) -> String? {
    var sourceImage = image
    if skipTopFraction > 0 && skipTopFraction < 0.25 && image.height > 80 {
        let skipPx = max(0, min(image.height - 32, Int((CGFloat(image.height) * skipTopFraction).rounded())))
        if skipPx > 0, let cropped = image.cropping(to: CGRect(x: 0, y: skipPx, width: image.width, height: image.height - skipPx)) {
            sourceImage = cropped
        }
    }

    let sampleW = 16
    let sampleH = 8
    let byteCount = sampleW * sampleH
    var pixels = [UInt8](repeating: 0, count: byteCount)
    let graySpace = CGColorSpaceCreateDeviceGray()
    let ok: Bool = pixels.withUnsafeMutableBytes { rawBuf in
        guard let base = rawBuf.baseAddress,
              let ctx = CGContext(
                data: base,
                width: sampleW,
                height: sampleH,
                bitsPerComponent: 8,
                bytesPerRow: sampleW,
                space: graySpace,
                bitmapInfo: CGImageAlphaInfo.none.rawValue
              ) else {
            return false
        }
        ctx.interpolationQuality = .medium
        ctx.draw(sourceImage, in: CGRect(x: 0, y: 0, width: sampleW, height: sampleH))
        return true
    }
    guard ok else { return nil }

    let hexChars: [Character] = Array("0123456789abcdef")
    var out = "pgrid1:"
    out.reserveCapacity(7 + byteCount)
    for px in pixels {
        let nibble = Int(px >> 4) & 0x0F
        out.append(hexChars[nibble])
    }
    return out
}

func encodeThumbnailDataURL(
    from image: CGImage,
    targetWidth: Int = 320,
    initialQuality: Double = 0.55
) -> String? {
    let srcW = max(1, image.width)
    let srcH = max(1, image.height)
    let maxBytes = 24_576 // Strictly < 25 KB data URL payload
    let colorSpace = CGColorSpaceCreateDeviceRGB()

    func renderJPEGDataUrl(width: Int, quality: Double) -> String? {
        let w = max(1, min(width, srcW))
        let h = max(1, Int((CGFloat(srcH) * CGFloat(w) / CGFloat(srcW)).rounded()))
        guard let ctx = CGContext(
            data: nil,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.interpolationQuality = .medium
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        guard let thumbImg = ctx.makeImage() else { return nil }
        let rep = NSBitmapImageRep(cgImage: thumbImg)
        let clampedQ = min(0.75, max(0.2, quality))
        guard let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: clampedQ]) else { return nil }
        return "data:image/jpeg;base64,\(jpeg.base64EncodedString())"
    }

    if let first = renderJPEGDataUrl(width: targetWidth, quality: initialQuality),
       first.utf8.count <= maxBytes {
        return first
    }
    if let second = renderJPEGDataUrl(width: targetWidth, quality: 0.38),
       second.utf8.count <= maxBytes {
        return second
    }
    if let third = renderJPEGDataUrl(width: min(240, targetWidth), quality: 0.34),
       third.utf8.count <= maxBytes {
        return third
    }
    return nil
}

func encodeAdaptiveFrameDataURL(
    from image: CGImage,
    initialQuality: Double,
    maxBase64Chars: Int
) -> String? {
    let clampedInitQ = min(0.95, max(0.2, initialQuality))
    let srcW = max(1, image.width)
    let srcH = max(1, image.height)
    let colorSpace = CGColorSpaceCreateDeviceRGB()

    func encode(img: CGImage, quality: Double) -> (dataUrl: String, b64Count: Int)? {
        let rep = NSBitmapImageRep(cgImage: img)
        guard let jpeg = rep.representation(
            using: .jpeg,
            properties: [.compressionFactor: min(0.95, max(0.18, quality))]
        ) else { return nil }
        let b64 = jpeg.base64EncodedString()
        return ("data:image/jpeg;base64,\(b64)", b64.utf8.count)
    }

    func resizeAndEncode(targetMaxWidth: Int, quality: Double) -> (dataUrl: String, b64Count: Int)? {
        let targetW = min(srcW, max(160, targetMaxWidth))
        if targetW >= srcW {
            return encode(img: image, quality: quality)
        }
        let targetH = max(1, Int((CGFloat(srcH) * CGFloat(targetW) / CGFloat(srcW)).rounded()))
        guard let ctx = CGContext(
            data: nil,
            width: targetW,
            height: targetH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
        guard let resized = ctx.makeImage() else { return nil }
        return encode(img: resized, quality: quality)
    }

    if let first = encode(img: image, quality: clampedInitQ),
       first.b64Count <= maxBase64Chars {
        return first.dataUrl
    }

    let steps: [(width: Int, quality: Double)] = [
        (min(srcW, 1024), min(clampedInitQ, 0.42)),
        (min(srcW, 800), 0.42),
        (min(srcW, 640), 0.35),
        (min(srcW, 512), 0.28),
        (min(srcW, 400), 0.22),
        (min(srcW, 320), 0.20)
    ]
    var smallest: (dataUrl: String, b64Count: Int)? = nil
    for step in steps {
        if let candidate = resizeAndEncode(targetMaxWidth: step.width, quality: step.quality) {
            if candidate.b64Count <= maxBase64Chars {
                return candidate.dataUrl
            }
            if smallest == nil || candidate.b64Count < smallest!.b64Count {
                smallest = candidate
            }
        }
    }
    return smallest?.dataUrl
}

struct SecondaryDisplayCapture {
    let info: DisplayBoundsInfo
    let image: CGImage?
}

func collectSortedDisplayInfos(targetDisplayID: CGDirectDisplayID) -> [DisplayBoundsInfo] {
    let mainID = CGMainDisplayID()
    var rawEntries: [(displayId: CGDirectDisplayID, bounds: CGRect, isPrimary: Bool, isActiveTarget: Bool)] = []
    var seenIDs = Set<CGDirectDisplayID>()
    for screen in NSScreen.screens {
        let did = cgDisplayID(for: screen)
        guard !seenIDs.contains(did) else { continue }
        seenIDs.insert(did)
        let bounds = CGDisplayBounds(did)
        rawEntries.append((
            displayId: did,
            bounds: bounds,
            isPrimary: did == mainID,
            isActiveTarget: did == targetDisplayID
        ))
    }
    rawEntries.sort { a, b in
        if a.isPrimary != b.isPrimary { return a.isPrimary && !b.isPrimary }
        if a.bounds.origin.x != b.bounds.origin.x { return a.bounds.origin.x < b.bounds.origin.x }
        if a.bounds.origin.y != b.bounds.origin.y { return a.bounds.origin.y < b.bounds.origin.y }
        return a.displayId < b.displayId
    }
    return rawEntries.enumerated().map { idx, item in
        DisplayBoundsInfo(
            displayId: item.displayId,
            index: idx + 1,
            x: Int(item.bounds.origin.x.rounded()),
            y: Int(item.bounds.origin.y.rounded()),
            width: max(1, Int(item.bounds.width.rounded())),
            height: max(1, Int(item.bounds.height.rounded())),
            isPrimary: item.isPrimary,
            isActiveTarget: item.isActiveTarget
        )
    }
}

func captureSecondaryDisplays(
    excludingDisplayID: CGDirectDisplayID,
    displayInfos: [DisplayBoundsInfo]
) -> [SecondaryDisplayCapture] {
    let secondaryInfos = Array(displayInfos.filter { $0.displayId != excludingDisplayID }.prefix(4))
    guard !secondaryInfos.isEmpty else { return [] }

    var capturedImages: [CGDirectDisplayID: CGImage] = [:]
    if #available(macOS 14.0, *) {
        final class ImageMapBox: @unchecked Sendable {
            private let lock = NSLock()
            var map: [CGDirectDisplayID: CGImage] = [:]
            func set(_ id: CGDirectDisplayID, _ img: CGImage) {
                lock.lock()
                map[id] = img
                lock.unlock()
            }
            func snapshot() -> [CGDirectDisplayID: CGImage] {
                lock.lock()
                defer { lock.unlock() }
                return map
            }
        }
        let box = ImageMapBox()
        let sem = DispatchSemaphore(value: 0)
        Task.detached(priority: .userInitiated) {
            defer { sem.signal() }
            guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else {
                return
            }
            let excluded = content.windows.filter {
                $0.owningApplication?.bundleIdentifier == overlayBundleID
            }
            for info in secondaryInfos {
                guard let scDisplay = content.displays.first(where: { $0.displayID == info.displayId }) else { continue }
                let filter = SCContentFilter(display: scDisplay, excludingWindows: excluded)
                let cfg = SCStreamConfiguration()
                let maxEdge: CGFloat = 480
                let w = max(1.0, CGFloat(scDisplay.width))
                let h = max(1.0, CGFloat(scDisplay.height))
                let ratio = min(1.0, maxEdge / max(w, h))
                cfg.width = max(64, Int((w * ratio).rounded()))
                cfg.height = max(64, Int((h * ratio).rounded()))
                cfg.showsCursor = false
                cfg.pixelFormat = kCVPixelFormatType_32BGRA
                if let img = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) {
                    box.set(info.displayId, img)
                }
            }
        }
        _ = sem.wait(timeout: .now() + 0.45)
        capturedImages = box.snapshot()
    }

    return secondaryInfos.map { info in
        let img = capturedImages[info.displayId]
            ?? fallbackScreencaptureCGImage(displayBounds: CGDisplayBounds(info.displayId))
        return SecondaryDisplayCapture(info: info, image: img)
    }
}

struct RenderedFrameResult {
    let frameDataUrl: String?
    let thumbnailDataUrl: String?
    let frameHash: String?
    let primaryImageWidth: Int?
    let primaryImageHeight: Int?
    let secondaryCollageHeight: Int?
}

func drawSecondaryDisplayStrip(
    ctx: CGContext,
    canvasWidth: Int,
    stripHeight: Int,
    captures: [SecondaryDisplayCapture]
) {
    guard stripHeight > 0, !captures.isEmpty else { return }
    let w = CGFloat(canvasWidth)
    let h = CGFloat(stripHeight)

    ctx.saveGState()
    ctx.setFillColor(red: 0.05, green: 0.07, blue: 0.11, alpha: 1.0)
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))

    // Crisp divider separating primary HD screen above from secondary strip below
    ctx.setFillColor(red: 0.22, green: 0.74, blue: 0.97, alpha: 0.38)
    ctx.fill(CGRect(x: 0, y: h - 1.5, width: w, height: 1.5))

    let padX: CGFloat = 10
    let padY: CGFloat = 8
    let gap: CGFloat = 10
    let labelBarH: CGFloat = 16
    let count = captures.count
    let maxSlotW = max(90.0, (w - padX * 2 - gap * CGFloat(max(0, count - 1))) / CGFloat(count))
    let maxThumbH = max(48.0, h - padY * 2 - labelBarH - 4)
    let font = CTFontCreateWithName("Menlo-Bold" as CFString, 10.0, nil)
    let labelTextColor = CGColor(red: 0.94, green: 0.97, blue: 1.0, alpha: 0.96)

    for (idx, cap) in captures.enumerated() {
        let slotX = padX + CGFloat(idx) * (maxSlotW + gap)
        let aspect = CGFloat(max(1, cap.info.width)) / CGFloat(max(1, cap.info.height))
        var drawW = maxSlotW
        var drawH = drawW / aspect
        if drawH > maxThumbH {
            drawH = maxThumbH
            drawW = drawH * aspect
        }
        let thumbX = slotX + (maxSlotW - drawW) * 0.5
        let thumbY = padY
        let thumbRect = CGRect(x: thumbX, y: thumbY, width: drawW, height: drawH)

        if let img = cap.image {
            ctx.saveGState()
            ctx.interpolationQuality = .medium
            ctx.draw(img, in: thumbRect)
            ctx.restoreGState()
        } else {
            ctx.setFillColor(red: 0.10, green: 0.13, blue: 0.19, alpha: 1.0)
            ctx.fill(thumbRect)
        }

        ctx.setStrokeColor(
            red: cap.info.isPrimary ? 0.22 : 0.45,
            green: cap.info.isPrimary ? 0.78 : 0.55,
            blue: cap.info.isPrimary ? 0.98 : 0.68,
            alpha: 0.85
        )
        ctx.setLineWidth(1.2)
        ctx.stroke(thumbRect)

        let primaryTag = cap.info.isPrimary ? " [Main]" : ""
        let hwTag = CGDisplayIsBuiltin(cap.info.displayId) != 0 ? " [Built-in]" : " [External]"
        let labelStr = "#\(cap.info.index)\(primaryTag)\(hwTag) \(cap.info.width)x\(cap.info.height) @(\(cap.info.x),\(cap.info.y))"
        let attrStr = NSAttributedString(
            string: labelStr,
            attributes: [.font: font, .foregroundColor: labelTextColor]
        )
        let line = CTLineCreateWithAttributedString(attrStr)
        let bounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
        let pillW = min(maxSlotW, ceil(bounds.width) + 10.0)
        let pillRect = CGRect(
            x: slotX + (maxSlotW - pillW) * 0.5,
            y: thumbY + drawH + 3.0,
            width: pillW,
            height: labelBarH
        )
        let pillPath = CGPath(roundedRect: pillRect, cornerWidth: 4.0, cornerHeight: 4.0, transform: nil)
        ctx.addPath(pillPath)
        ctx.setFillColor(red: 0.08, green: 0.13, blue: 0.22, alpha: 0.92)
        ctx.fillPath()

        ctx.textMatrix = .identity
        let textX = pillRect.minX + max(4.0, (pillRect.width - bounds.width) * 0.5) - bounds.origin.x
        let textY = pillRect.minY + (pillRect.height - bounds.height) * 0.5 - bounds.origin.y
        ctx.textPosition = CGPoint(x: textX, y: textY)
        CTLineDraw(line, ctx)
    }

    ctx.restoreGState()
}

func renderSnapshotFrame(
    sourceImage: CGImage,
    logicalWidth: Int,
    logicalHeight: Int,
    maxEdge: Int,
    quality: Double,
    cropRegion: CropRegionInfo?,
    elements: [AxNodeInfo],
    cursor: CGPoint,
    drawCursor: Bool,
    somEnabled: Bool,
    includeThumbnail: Bool,
    secondaryCaptures: [SecondaryDisplayCapture] = [],
    maxBase64Chars: Int? = nil
) -> RenderedFrameResult {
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

    let skipMenuBarFraction: CGFloat =
        cropRegion == nil && logicalHeight > 0 ? min(0.1, 28.0 / CGFloat(logicalHeight)) : 0.0
    let frameHash = computeStableFrameHash(from: drawSource, skipTopFraction: skipMenuBarFraction)

    let stripH: Int = secondaryCaptures.isEmpty
        ? 0
        : max(112, min(172, Int((Double(outH) * 0.22).rounded())))
    let totalH = outH + stripH

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: outW,
        height: totalH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return RenderedFrameResult(
            frameDataUrl: nil,
            thumbnailDataUrl: nil,
            frameHash: frameHash,
            primaryImageWidth: nil,
            primaryImageHeight: nil,
            secondaryCollageHeight: nil
        )
    }

    // Translate primary canvas upward in CoreGraphics coordinates so top-down JPEG pixels [0..<outW, 0..<outH]
    // remain 100% unshifted and aligned with logical primary display coordinates.
    ctx.saveGState()
    if stripH > 0 {
        ctx.translateBy(x: 0, y: CGFloat(stripH))
    }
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
    ctx.restoreGState()

    if stripH > 0 {
        drawSecondaryDisplayStrip(
            ctx: ctx,
            canvasWidth: outW,
            stripHeight: stripH,
            captures: secondaryCaptures
        )
    }

    guard let outImg = ctx.makeImage() else {
        return RenderedFrameResult(
            frameDataUrl: nil,
            thumbnailDataUrl: nil,
            frameHash: frameHash,
            primaryImageWidth: nil,
            primaryImageHeight: nil,
            secondaryCollageHeight: nil
        )
    }
    let clampedQuality = min(0.95, max(0.2, cropRegion != nil ? max(quality, 0.74) : quality))
    let frameDataUrl: String?
    if let maxChars = maxBase64Chars, maxChars > 0 {
        frameDataUrl = encodeAdaptiveFrameDataURL(
            from: outImg,
            initialQuality: clampedQuality,
            maxBase64Chars: maxChars
        )
    } else {
        let rep = NSBitmapImageRep(cgImage: outImg)
        frameDataUrl = rep
            .representation(using: .jpeg, properties: [.compressionFactor: clampedQuality])
            .map { "data:image/jpeg;base64,\($0.base64EncodedString())" }
    }
    let thumbnailDataUrl = includeThumbnail
        ? encodeThumbnailDataURL(from: outImg, targetWidth: 320, initialQuality: 0.55)
        : nil
    return RenderedFrameResult(
        frameDataUrl: frameDataUrl,
        thumbnailDataUrl: thumbnailDataUrl,
        frameHash: frameHash,
        primaryImageWidth: stripH > 0 ? outW : nil,
        primaryImageHeight: stripH > 0 ? outH : nil,
        secondaryCollageHeight: stripH > 0 ? stripH : nil
    )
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

func captureSingleDisplayCGImage(displayID: CGDirectDisplayID, displayBounds: CGRect) -> CGImage? {
    if #available(macOS 14.0, *) {
        final class ImageBox: @unchecked Sendable {
            private let lock = NSLock()
            private var value: CGImage?
            func set(_ img: CGImage?) {
                lock.lock()
                value = img
                lock.unlock()
            }
            func get() -> CGImage? {
                lock.lock()
                defer { lock.unlock() }
                return value
            }
        }
        let box = ImageBox()
        let sem = DispatchSemaphore(value: 0)
        Task.detached(priority: .userInitiated) {
            defer { sem.signal() }
            guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
                  let scDisplay = content.displays.first(where: { $0.displayID == displayID }) else {
                return
            }
            let excluded = content.windows.filter {
                $0.owningApplication?.bundleIdentifier == overlayBundleID
            }
            let filter = SCContentFilter(display: scDisplay, excludingWindows: excluded)
            let cfg = SCStreamConfiguration()
            let scale = max(1.0, NSScreen.screens.first(where: { cgDisplayID(for: $0) == displayID })?.backingScaleFactor ?? 2.0)
            cfg.width = max(64, Int((CGFloat(scDisplay.width) * min(scale, 2.0)).rounded()))
            cfg.height = max(64, Int((CGFloat(scDisplay.height) * min(scale, 2.0)).rounded()))
            cfg.showsCursor = false
            cfg.pixelFormat = kCVPixelFormatType_32BGRA
            if let img = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) {
                box.set(img)
            }
        }
        _ = sem.wait(timeout: .now() + 0.65)
        if let scImg = box.get() {
            return scImg
        }
    }
    return fallbackScreencaptureCGImage(displayBounds: displayBounds)
}

func buildSnapshot(
    drawCursor: Bool,
    maxEdge: Int = 1280,
    quality: Double = 0.55,
    somEnabled: Bool = true,
    focusWindowCrop: Bool = true,
    requestedCropRegion: CropRegionInput? = nil,
    blockedApps: [String] = [],
    guardrails: DaemonGuardrails = .empty,
    includeThumbnail: Bool = true,
    includeSecondaryDisplays: Bool = false,
    includeAxElements: Bool = true,
    maxBase64Chars: Int? = nil,
    displayTarget: String = "active",
    streamCache: AnyObject?
) -> SnapshotPayload {
    let fm = frontmostAppInfo(blockedApps: blockedApps, guardrails: guardrails)
    let target = targetDisplayForSnapshot(frontmost: fm, displayTarget: displayTarget)
    let effectiveIncludeSecondary = includeSecondaryDisplays || target.includeSecondary
    let effectiveFocusCrop = focusWindowCrop && (target.normalizedTarget == "active")
    let logicalW = Int(target.bounds.width.rounded())
    let logicalH = Int(target.bounds.height.rounded())
    let originX = Int(target.bounds.origin.x.rounded())
    let originY = Int(target.bounds.origin.y.rounded())

    let globalCur = currentGlobalCursorPoint()
    let relCursor = CGPoint(x: globalCur.x - target.bounds.origin.x, y: globalCur.y - target.bounds.origin.y)
    let displayInfos: [DisplayBoundsInfo]? = effectiveIncludeSecondary
        ? collectSortedDisplayInfos(targetDisplayID: target.displayID)
        : nil

    let blocked = fm?.privacyBlocked ?? false
    if blocked {
        return SnapshotPayload(
            width: logicalW,
            height: logicalH,
            scaleFactor: target.scaleFactor,
            displayId: target.displayID,
            displayOriginX: originX,
            displayOriginY: originY,
            cursorX: Int(relCursor.x.rounded()),
            cursorY: Int(relCursor.y.rounded()),
            privacyBlocked: true,
            frontmost: fm,
            elements: [],
            frameDataUrl: nil,
            thumbnailDataUrl: nil,
            frameHash: nil,
            cursorComposited: drawCursor,
            cropRegion: nil,
            captureSource: "privacy-blocked",
            fps: 0,
            framesCaptured: 0,
            framesSkippedChangeGate: 0,
            displays: displayInfos,
            primaryImageWidth: nil,
            primaryImageHeight: nil,
            secondaryCollageHeight: nil
        )
    }

    let screenRect = CGRect(x: 0, y: 0, width: logicalW, height: logicalH)
    let cropRegion = requestedCropRegion.flatMap {
        resolveRequestedCropRegion($0, logicalW: logicalW, logicalH: logicalH, maxEdge: maxEdge)
    } ?? computeFocusCropRegion(
        frontmost: fm,
        displayOrigin: target.bounds.origin,
        logicalW: logicalW,
        logicalH: logicalH,
        focusWindowCrop: effectiveFocusCrop,
        blocked: false
    )
    let viewportRect = cropRegion.map {
        CGRect(x: $0.x, y: $0.y, width: $0.width, height: $0.height)
    } ?? screenRect

    let elements = (includeAxElements && fm != nil)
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
        if target.normalizedTarget == "active" || target.normalizedTarget == "all" {
            cache.ensureDisplay(target.displayID)
        }
        let info = cache.latestFrame(for: target.displayID)
        if let cachedImg = info.image {
            frameImg = cachedImg
            captureSource = "ScreenCaptureKit"
            fps = info.fps
            captured = info.captured
            skipped = info.skipped
        }
    }

    if frameImg == nil {
        frameImg = captureSingleDisplayCGImage(displayID: target.displayID, displayBounds: target.bounds)
        if frameImg != nil {
            captureSource = "ScreenCaptureKit-Single"
        }
    }

    let secondaryCaptures: [SecondaryDisplayCapture] = (effectiveIncludeSecondary && (displayInfos?.count ?? 0) > 1)
        ? captureSecondaryDisplays(excludingDisplayID: target.displayID, displayInfos: displayInfos ?? [])
        : []

    let rendered: RenderedFrameResult = frameImg.map {
        renderSnapshotFrame(
            sourceImage: $0,
            logicalWidth: logicalW,
            logicalHeight: logicalH,
            maxEdge: maxEdge,
            quality: quality,
            cropRegion: cropRegion,
            elements: elements,
            cursor: relCursor,
            drawCursor: drawCursor,
            somEnabled: somEnabled,
            includeThumbnail: includeThumbnail,
            secondaryCaptures: secondaryCaptures,
            maxBase64Chars: maxBase64Chars
        )
    } ?? RenderedFrameResult(
        frameDataUrl: nil,
        thumbnailDataUrl: nil,
        frameHash: nil,
        primaryImageWidth: nil,
        primaryImageHeight: nil,
        secondaryCollageHeight: nil
    )

    return SnapshotPayload(
        width: logicalW,
        height: logicalH,
        scaleFactor: target.scaleFactor,
        displayId: target.displayID,
        displayOriginX: originX,
        displayOriginY: originY,
        cursorX: Int(relCursor.x.rounded()),
        cursorY: Int(relCursor.y.rounded()),
        privacyBlocked: false,
        frontmost: fm,
        elements: elements,
        frameDataUrl: rendered.frameDataUrl,
        thumbnailDataUrl: rendered.thumbnailDataUrl,
        frameHash: rendered.frameHash,
        cursorComposited: drawCursor,
        cropRegion: cropRegion,
        captureSource: captureSource,
        fps: fps,
        framesCaptured: captured,
        framesSkippedChangeGate: skipped,
        displays: displayInfos,
        primaryImageWidth: rendered.primaryImageWidth,
        primaryImageHeight: rendered.primaryImageHeight,
        secondaryCollageHeight: rendered.secondaryCollageHeight
    )
}

func makeIsolatedInputSource() -> CGEventSource? {
    CGEventSource(stateID: .privateState)
}

func virtualKeyCode(for name: String) -> CGKeyCode? {
    let map: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
        "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
        "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "return": 36,
        "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
        ".": 47, "tab": 48, "space": 49, " ": 49, "`": 50, "backspace": 51, "delete": 51, "esc": 53, "escape": 53,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "forwarddelete": 117,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
        "f9": 101, "f10": 109, "f11": 103, "f12": 111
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

        if pb.changeCount == pastedChangeCount {
            pb.clearContents()
            if !savedItems.isEmpty {
                pb.writeObjects(savedItems)
            }
        }
        return
    }

    let src = makeIsolatedInputSource()
    for scalar in text.unicodeScalars {
        let ch = String(scalar)
        let vk: CGKeyCode = (ch == ch.lowercased()) ? (virtualKeyCode(for: ch) ?? 0) : 0
        var units = Array(ch.utf16)
        if let down = CGEvent(keyboardEventSource: src, virtualKey: vk, keyDown: true) {
            down.flags = []
            down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            down.post(tap: .cghidEventTap)
        }
        if let up = CGEvent(keyboardEventSource: src, virtualKey: vk, keyDown: false) {
            up.flags = []
            up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            up.post(tap: .cghidEventTap)
        }
        if delayMs > 0 { usleep(useconds_t(min(delayMs, 40) * 1000)) }
    }
}

func postChord(_ chord: String) {
    let parts = chord.lowercased().split(separator: "+").map(String.init)
    var flags: CGEventFlags = []
    var modifierKeys: [(code: CGKeyCode, flag: CGEventFlags)] = []
    var mainKey: String?
    for p in parts {
        switch p {
        case "cmd", "command", "super", "meta":
            if !flags.contains(.maskCommand) {
                flags.insert(.maskCommand)
                modifierKeys.append((55, .maskCommand))
            }
        case "ctrl", "control":
            if !flags.contains(.maskControl) {
                flags.insert(.maskControl)
                modifierKeys.append((59, .maskControl))
            }
        case "alt", "opt", "option":
            if !flags.contains(.maskAlternate) {
                flags.insert(.maskAlternate)
                modifierKeys.append((58, .maskAlternate))
            }
        case "shift":
            if !flags.contains(.maskShift) {
                flags.insert(.maskShift)
                modifierKeys.append((56, .maskShift))
            }
        default: mainKey = p
        }
    }
    guard let key = mainKey, let code = virtualKeyCode(for: key) else { return }

    let src = makeIsolatedInputSource()

    // Press modifier keys down first in order
    var activeFlags: CGEventFlags = []
    for mod in modifierKeys {
        activeFlags.insert(mod.flag)
        if let modDown = CGEvent(keyboardEventSource: src, virtualKey: mod.code, keyDown: true) {
            modDown.type = .flagsChanged
            modDown.flags = activeFlags
            modDown.post(tap: .cghidEventTap)
        }
    }
    if !modifierKeys.isEmpty {
        usleep(6_000)
    }

    // Main key press & release with exact flags
    if let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true) {
        down.flags = flags
        down.post(tap: .cghidEventTap)
    }
    usleep(8_000)
    if let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) {
        up.flags = flags
        up.post(tap: .cghidEventTap)
    }

    // Release modifier keys in reverse order and ensure flags return to []
    if !modifierKeys.isEmpty {
        usleep(6_000)
        for mod in modifierKeys.reversed() {
            activeFlags.remove(mod.flag)
            if let modUp = CGEvent(keyboardEventSource: src, virtualKey: mod.code, keyDown: false) {
                modUp.type = .flagsChanged
                modUp.flags = activeFlags
                modUp.post(tap: .cghidEventTap)
            }
        }
        usleep(6_000)
    }
}

func performMove(x: Double, y: Double) {
    let src = makeIsolatedInputSource()
    if let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left) {
        ev.flags = []
        ev.post(tap: .cghidEventTap)
    }
}

func performMouseButton(x: Double, y: Double, button: String, down: Bool) {
    let src = makeIsolatedInputSource()
    let right = button == "right"
    let type: CGEventType = down ? (right ? .rightMouseDown : .leftMouseDown) : (right ? .rightMouseUp : .leftMouseUp)
    let cgBtn: CGMouseButton = right ? .right : .left
    if let ev = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: cgBtn) {
        ev.flags = []
        ev.post(tap: .cghidEventTap)
    }
}

func performScroll(dy: Int32, dx: Int32) {
    let src = makeIsolatedInputSource()
    if let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0) {
        ev.flags = []
        ev.post(tap: .cghidEventTap)
    }
}

func performClick(x: Double, y: Double, button: String, count: Int) {
    let src = makeIsolatedInputSource()
    let pt = CGPoint(x: x, y: y)
    let downType: CGEventType = button == "right" ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = button == "right" ? .rightMouseUp : .leftMouseUp
    let cgBtn: CGMouseButton = button == "right" ? .right : .left
    if let moved = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        moved.flags = []
        moved.post(tap: .cghidEventTap)
    }
    usleep(12_000)
    for c in 1...max(1, count) {
        if let d = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgBtn) {
            d.flags = []
            d.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            d.post(tap: .cghidEventTap)
        }
        if let u = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgBtn) {
            u.flags = []
            u.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            u.post(tap: .cghidEventTap)
        }
    }
}

func performDrag(x1: Double, y1: Double, x2: Double, y2: Double) {
    let src = makeIsolatedInputSource()
    let p1 = CGPoint(x: x1, y: y1)
    let p2 = CGPoint(x: x2, y: y2)
    if let d = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: p1, mouseButton: .left) {
        d.flags = []
        d.post(tap: .cghidEventTap)
    }
    for i in 1...12 {
        let t = Double(i) / 12.0
        let pt = CGPoint(x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t)
        if let drag = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: pt, mouseButton: .left) {
            drag.flags = []
            drag.post(tap: .cghidEventTap)
        }
        usleep(8000)
    }
    if let u = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: p2, mouseButton: .left) {
        u.flags = []
        u.post(tap: .cghidEventTap)
    }
}

func releaseAllInputs() {
    let src = makeIsolatedInputSource()
    for code: CGKeyCode in [54, 55, 56, 58, 59, 60, 61, 62] {
        if let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) {
            ev.type = .flagsChanged
            ev.flags = []
            ev.post(tap: .cghidEventTap)
        }
        if let globalEv = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
            globalEv.type = .flagsChanged
            globalEv.flags = []
            globalEv.post(tap: .cghidEventTap)
        }
    }
    let pt = currentGlobalCursorPoint()
    if let mouseUp = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
        mouseUp.flags = []
        mouseUp.post(tap: .cghidEventTap)
    }
}

func performKeyEvent(key: String, down: Bool) -> (ok: Bool, error: String?) {
    let normalized = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !normalized.isEmpty else {
        return (false, "Key name is empty")
    }
    let src = makeIsolatedInputSource()
    let modifierMap: [String: (code: CGKeyCode, flag: CGEventFlags)] = [
        "cmd": (55, .maskCommand),
        "command": (55, .maskCommand),
        "super": (55, .maskCommand),
        "meta": (55, .maskCommand),
        "ctrl": (59, .maskControl),
        "control": (59, .maskControl),
        "alt": (58, .maskAlternate),
        "opt": (58, .maskAlternate),
        "option": (58, .maskAlternate),
        "shift": (56, .maskShift)
    ]
    if let mod = modifierMap[normalized] {
        if let ev = CGEvent(keyboardEventSource: src, virtualKey: mod.code, keyDown: down) {
            ev.type = .flagsChanged
            ev.flags = down ? mod.flag : []
            ev.post(tap: .cghidEventTap)
            return (true, nil)
        }
        return (false, "Failed to create modifier CGEvent for '\(key)'")
    }
    guard let code = virtualKeyCode(for: normalized) else {
        return (false, "Unsupported key for keydown/keyup: \(key)")
    }
    if let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down) {
        ev.flags = []
        ev.post(tap: .cghidEventTap)
        return (true, nil)
    }
    return (false, "Failed to create key CGEvent for '\(key)'")
}

// MARK: - Non-Cursor-Hijacking AX Semantic Actions & URL Launch

struct AxActionOutcome {
    let ok: Bool
    let fallbackNeeded: Bool
    let code: String?
    let requiresForeground: Bool
    let role: String?
    let title: String?
    let error: String?
    let method: String?

    init(
        ok: Bool,
        fallbackNeeded: Bool,
        code: String? = nil,
        requiresForeground: Bool = false,
        role: String?,
        title: String?,
        error: String?,
        method: String? = nil
    ) {
        self.ok = ok
        self.fallbackNeeded = fallbackNeeded
        self.code = code
        self.requiresForeground = requiresForeground
        self.role = role
        self.title = title
        self.error = error
        self.method = method
    }
}

func elementSupportsAction(_ el: AXUIElement, _ action: String) -> Bool {
    var actionsRef: CFArray?
    guard AXUIElementCopyActionNames(el, &actionsRef) == .success,
          let actions = actionsRef as? [String] else {
        return false
    }
    return actions.contains(action)
}

func isPrivacyBlockedPid(
    _ pid: pid_t,
    guardrails: DaemonGuardrails = .empty,
    checkGlobalSecureInput: Bool = true
) -> Bool {
    if checkGlobalSecureInput && IsSecureEventInputEnabled() { return true }
    guard pid > 1 else { return true }
    if pid == getpid() { return true }
    guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
    let bid = (app.bundleIdentifier ?? "").lowercased()
    let name = app.localizedName ?? ""
    if bid == overlayBundleID || protectedBundleIDs.contains(bid) {
        return true
    }
    if guardrails.matchesExactApp(appName: name, bundleId: bid) != nil {
        return true
    }
    return false
}

func checkInputPrivacyShield(
    guardrails: DaemonGuardrails,
    points: [CGPoint] = [],
    checkFocusedSecure: Bool = false
) -> String? {
    if IsSecureEventInputEnabled() {
        return "Blocked by Privacy Shield: Secure Event Input is active"
    }
    if let fm = frontmostAppInfo(guardrails: guardrails), fm.privacyBlocked {
        return "Blocked by Privacy Shield: frontmost app '\(fm.app)' is protected"
    }
    if !points.isEmpty {
        let sysWide = AXUIElementCreateSystemWide()
        for pt in points {
            var hitRef: AXUIElement?
            if AXUIElementCopyElementAtPosition(sysWide, Float(pt.x), Float(pt.y), &hitRef) == .success,
               let hit = hitRef {
                var hitPid: pid_t = 0
                if AXUIElementGetPid(hit, &hitPid) == .success,
                   hitPid > 0,
                   isPrivacyBlockedPid(hitPid, guardrails: guardrails) {
                    let appName = NSRunningApplication(processIdentifier: hitPid)?.localizedName ?? "protected app"
                    return "Blocked by Privacy Shield: target coordinates intersect '\(appName)'"
                }
            }
        }
    }
    if checkFocusedSecure {
        let sysWide = AXUIElementCreateSystemWide()
        var sysFocusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(sysWide, kAXFocusedUIElementAttribute as CFString, &sysFocusedRef) == .success,
           let sf = sysFocusedRef {
            let el = sf as! AXUIElement
            let role = axRoleName(el)
            let subrole = axStringAttr(el, kAXSubroleAttribute)
            if isSecureElement(el, role: role, subrole: subrole, guardrails: guardrails) {
                return "Blocked by Privacy Shield: focused element is a secure password field"
            }
        }
        if let app = NSWorkspace.shared.frontmostApplication {
            let axApp = makeTimedAxApp(pid: app.processIdentifier, timeout: 0.25)
            var focusedRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
               let focused = focusedRef {
                let el = focused as! AXUIElement
                let role = axRoleName(el)
                let subrole = axStringAttr(el, kAXSubroleAttribute)
                if isSecureElement(el, role: role, subrole: subrole, guardrails: guardrails) {
                    return "Blocked by Privacy Shield: focused element is a secure password field"
                }
            }
        }
    }
    return nil
}

// MARK: - Window-Scoped Background Control (v1.2)

struct TargetWindowValidation {
    let ok: Bool
    let code: String?
    let error: String?
    let pid: pid_t
    let windowId: CGWindowID
    let appName: String
    let bundleId: String
    let title: String
    let bounds: CGRect
    let isOnScreen: Bool
    let isPrivateOrIncognito: Bool
    let privacyBlocked: Bool
}

func displayId(for rect: CGRect) -> UInt32 {
    let center = CGPoint(x: rect.midX, y: rect.midY)
    for screen in NSScreen.screens {
        if screen.frame.contains(center) {
            return cgDisplayID(for: screen)
        }
    }
    return CGMainDisplayID()
}

func backingScaleFactor(for rect: CGRect) -> Double {
    let center = CGPoint(x: rect.midX, y: rect.midY)
    for screen in NSScreen.screens {
        if screen.frame.contains(center) {
            return Double(max(1.0, screen.backingScaleFactor))
        }
    }
    return Double(max(1.0, NSScreen.main?.backingScaleFactor ?? 2.0))
}

func axWindowBounds(of axWin: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(axWin, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(axWin, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let pVal = posRef, let sVal = sizeRef else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    AXValueGetValue(pVal as! AXValue, .cgPoint, &pt)
    AXValueGetValue(sVal as! AXValue, .cgSize, &sz)
    guard sz.width > 0 && sz.height > 0 else { return nil }
    return CGRect(origin: pt, size: sz)
}

func axWindowIsMinimized(_ axWin: AXUIElement) -> Bool {
    var minRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axWin, kAXMinimizedAttribute as CFString, &minRef) == .success,
       let isMin = minRef as? Bool {
        return isMin
    }
    return false
}

func resolveTargetAxWindow(
    axApp: AXUIElement,
    pid: pid_t,
    targetWindowId: CGWindowID,
    expectedBounds: CGRect?,
    expectedTitle: String?
) -> (window: AXUIElement?, code: String?, error: String?) {
    var winsRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
          let wins = winsRef as? [AXUIElement], !wins.isEmpty else {
        return (nil, "WINDOW_AMBIGUOUS", "Unable to inspect AX windows for pid \(pid)")
    }

    // 1. Primary path: exact CGWindowID via cached _AXUIElementGetWindow symbol
    for winEl in wins where !isWatermarkOverlayElement(winEl) {
        if let wid = axWindowId(for: winEl), wid == targetWindowId {
            return (winEl, nil, nil)
        }
    }

    // 2. Fallback: only accept a UNIQUE (pid + bounds + title) match
    let normExpectedTitle = (expectedTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    var candidates: [AXUIElement] = []
    for winEl in wins where !isWatermarkOverlayElement(winEl) {
        guard let b = axWindowBounds(of: winEl), let expB = expectedBounds else {
            continue
        }
        let delta = abs(b.origin.x - expB.origin.x)
            + abs(b.origin.y - expB.origin.y)
            + abs(b.size.width - expB.size.width)
            + abs(b.size.height - expB.size.height)
        guard delta <= 4.0 else { continue }
        if !normExpectedTitle.isEmpty {
            let axTitle = (axStringAttr(winEl, kAXTitleAttribute) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if axTitle != normExpectedTitle {
                continue
            }
        }
        candidates.append(winEl)
    }

    if candidates.count == 1 {
        return (candidates[0], nil, nil)
    }
    return (nil, "WINDOW_AMBIGUOUS", "Unable to uniquely resolve AXWindow for CGWindowID \(targetWindowId) (pid \(pid))")
}

func validateTargetWindow(
    pid providedPid: pid_t?,
    windowId providedWindowId: CGWindowID?,
    requireUniqueForWrite: Bool,
    guardrails: DaemonGuardrails = .empty
) -> TargetWindowValidation {
    func fail(_ code: String, _ error: String) -> TargetWindowValidation {
        TargetWindowValidation(
            ok: false,
            code: code,
            error: error,
            pid: providedPid ?? 0,
            windowId: providedWindowId ?? 0,
            appName: "",
            bundleId: "",
            title: "",
            bounds: .zero,
            isOnScreen: false,
            isPrivateOrIncognito: false,
            privacyBlocked: false
        )
    }

    let selfPid = getpid()
    if let p = providedPid {
        if p <= 1 || p == selfPid {
            return fail("INVALID_TARGET_PID", "Invalid target PID \(p)")
        }
        guard let running = NSRunningApplication(processIdentifier: p), !running.isTerminated else {
            return fail("INVALID_TARGET_PID", "Target PID \(p) is not running")
        }
        if (running.bundleIdentifier ?? "").lowercased() == overlayBundleID {
            return fail("INVALID_TARGET_PID", "Cannot target OpenDive overlay process")
        }
    }

    var resolvedPid: pid_t = providedPid ?? 0
    var resolvedWindowId: CGWindowID = providedWindowId ?? 0
    var resolvedBounds: CGRect = .zero
    var resolvedOnScreen = false
    var resolvedTitle = ""

    if let wid = providedWindowId, wid != 0 {
        guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], wid) as? [[String: Any]],
              let entry = list.first(where: { (($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0) == wid }) else {
            return fail("WINDOW_NOT_FOUND", "Window ID \(wid) not found")
        }
        let ownerPid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
        let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
        if ownerPid <= 1 || ownerPid == selfPid {
            return fail("INVALID_TARGET_PID", "Window \(wid) belongs to invalid PID \(ownerPid)")
        }
        if let p = providedPid, ownerPid != p {
            return fail("WINDOW_NOT_FOUND", "Window \(wid) belongs to PID \(ownerPid), not requested PID \(p)")
        }
        if layer != 0 {
            return fail("WINDOW_NOT_FOUND", "Window \(wid) is not a standard layer-0 window (layer=\(layer))")
        }
        resolvedPid = ownerPid
        resolvedWindowId = wid
        if let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
           let rect = CGRect(dictionaryRepresentation: boundsDict) {
            resolvedBounds = rect
        }
        resolvedOnScreen = (entry[kCGWindowIsOnscreen as String] as? Bool) ?? false
        resolvedTitle = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    } else {
        guard resolvedPid > 1 else {
            return fail("INVALID_TARGET_PID", "Either windowId or valid pid is required")
        }
        guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return fail("WINDOW_NOT_FOUND", "Unable to enumerate windows")
        }
        var matches: [(wid: CGWindowID, bounds: CGRect, onScreen: Bool, title: String)] = []
        for entry in list {
            guard let ownerPid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, ownerPid == resolvedPid,
                  let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue, layer == 0,
                  let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value, wid != 0,
                  let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: boundsDict),
                  rect.width >= 50 && rect.height >= 50 else {
                continue
            }
            let onScreen = (entry[kCGWindowIsOnscreen as String] as? Bool) ?? false
            let title = ((entry[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            matches.append((wid: wid, bounds: rect, onScreen: onScreen, title: title))
        }
        if matches.isEmpty {
            return fail("WINDOW_NOT_FOUND", "No layer-0 windows found for PID \(resolvedPid)")
        }
        if requireUniqueForWrite && matches.count > 1 {
            return fail("WINDOW_AMBIGUOUS", "PID \(resolvedPid) owns \(matches.count) windows; explicit windowId is required")
        }
        let chosen = matches[0]
        resolvedWindowId = chosen.wid
        resolvedBounds = chosen.bounds
        resolvedOnScreen = chosen.onScreen
        resolvedTitle = chosen.title
    }

    guard let app = NSRunningApplication(processIdentifier: resolvedPid), !app.isTerminated else {
        return fail("INVALID_TARGET_PID", "Target PID \(resolvedPid) is not running")
    }
    let appName = app.localizedName ?? "macOS"
    let bundleId = app.bundleIdentifier ?? ""
    let bidLower = bundleId.lowercased()
    if bidLower == overlayBundleID {
        return fail("INVALID_TARGET_PID", "Cannot target OpenDive overlay window")
    }

    var blocked = protectedBundleIDs.contains(bidLower)
        || guardrails.matchesExactApp(appName: appName, bundleId: bundleId) != nil

    // If CGWindowName is unavailable (e.g. without Screen Recording), check AX title via timed axApp
    if !blocked && resolvedTitle.isEmpty && AXIsProcessTrusted() {
        let axApp = makeTimedAxApp(pid: resolvedPid, timeout: 0.25)
        let axWinRes = resolveTargetAxWindow(
            axApp: axApp,
            pid: resolvedPid,
            targetWindowId: resolvedWindowId,
            expectedBounds: resolvedBounds.width > 0 ? resolvedBounds : nil,
            expectedTitle: nil
        )
        if let axWin = axWinRes.window,
           let axTitle = axStringAttr(axWin, kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !axTitle.isEmpty {
            resolvedTitle = axTitle
        }
    }

    let isPrivate = isPrivateWindowTitle(resolvedTitle)
    if isPrivate || guardrails.matchesWindowTitle(resolvedTitle) != nil {
        blocked = true
    }

    return TargetWindowValidation(
        ok: true,
        code: nil,
        error: nil,
        pid: resolvedPid,
        windowId: resolvedWindowId,
        appName: appName,
        bundleId: bundleId,
        title: resolvedTitle,
        bounds: resolvedBounds,
        isOnScreen: resolvedOnScreen,
        isPrivateOrIncognito: isPrivate,
        privacyBlocked: blocked
    )
}

func checkTargetPrivacyShield(
    validation: TargetWindowValidation,
    guardrails: DaemonGuardrails,
    targetElement: AXUIElement? = nil,
    checkGlobalSecureInput: Bool,
    checkTargetSecureFocus: Bool
) -> String? {
    if checkGlobalSecureInput && IsSecureEventInputEnabled() {
        return "Blocked by Privacy Shield: Secure Event Input is active"
    }
    if validation.privacyBlocked {
        return "Blocked by Privacy Shield: target window '\(validation.appName)' is protected"
    }
    if isPrivacyBlockedPid(validation.pid, guardrails: guardrails, checkGlobalSecureInput: checkGlobalSecureInput) {
        return "Blocked by Privacy Shield: target app '\(validation.appName)' is protected"
    }
    if let el = targetElement {
        let role = axRoleName(el)
        let subrole = axStringAttr(el, kAXSubroleAttribute)
        if isSecureElement(el, role: role, subrole: subrole, guardrails: guardrails, checkGlobalSecureInput: checkGlobalSecureInput) {
            return "Blocked by Privacy Shield: target element is a secure password field"
        }
    }
    if checkTargetSecureFocus && AXIsProcessTrusted() {
        let axApp = makeTimedAxApp(pid: validation.pid, timeout: 0.25)
        var focusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
           let focused = focusedRef {
            let el = focused as! AXUIElement
            let role = axRoleName(el)
            let subrole = axStringAttr(el, kAXSubroleAttribute)
            if isSecureElement(el, role: role, subrole: subrole, guardrails: guardrails, checkGlobalSecureInput: checkGlobalSecureInput) {
                return "Blocked by Privacy Shield: target app's focused element is a secure password field"
            }
        }
    }
    return nil
}

func isWindowUniqueOrFocusedInApp(axApp: AXUIElement, targetWindowId: CGWindowID, targetPid: pid_t) -> Bool {
    if let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        var count = 0
        for entry in list {
            guard let ownerPid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, ownerPid == targetPid,
                  let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue, layer == 0,
                  let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: boundsDict),
                  rect.width >= 50 && rect.height >= 50 else {
                continue
            }
            count += 1
        }
        if count <= 1 {
            return true
        }
    }
    var focusedRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
       let fw = focusedRef {
        if let wid = axWindowId(for: fw as! AXUIElement), wid == targetWindowId {
            return true
        }
    }
    return false
}

func listWindows(
    appFilter: String? = nil,
    includeMinimized: Bool = true,
    includePrivacyBlocked: Bool = true,
    guardrails: DaemonGuardrails = .empty
) -> [BridgeWindowInfo] {
    guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    let selfPid = getpid()
    let frontmostApp = NSWorkspace.shared.frontmostApplication
    let frontmostPid = frontmostApp?.processIdentifier ?? 0
    let frontmostWid: CGWindowID = {
        guard frontmostPid > 1 else { return 0 }
        let fm = frontmostAppInfo(guardrails: guardrails)
        if let idStr = fm?.id, let wid = UInt32(idStr), wid != 0, idStr != String(frontmostPid) {
            return wid
        }
        return 0
    }()
    let globalSecureInput = IsSecureEventInputEnabled()
    let normalizedFilter = appFilter?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""

    struct RawEntry {
        let wid: CGWindowID
        let pid: pid_t
        let appName: String
        let bundleId: String
        let cgTitle: String
        let bounds: CGRect
        let isOnScreen: Bool
        let zIndex: Int
        let appBlocked: Bool
    }

    var rawEntries: [RawEntry] = []
    var runningCache: [pid_t: NSRunningApplication] = [:]
    for (idx, win) in list.enumerated() {
        guard let ownerPid = (win[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
              ownerPid > 1, ownerPid != selfPid,
              let layer = (win[kCGWindowLayer as String] as? NSNumber)?.intValue, layer == 0,
              let wid = (win[kCGWindowNumber as String] as? NSNumber)?.uint32Value, wid != 0,
              let boundsDict = win[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: boundsDict),
              rect.width >= 50 && rect.height >= 50 else {
            continue
        }
        let app: NSRunningApplication
        if let cached = runningCache[ownerPid] {
            app = cached
        } else if let found = NSRunningApplication(processIdentifier: ownerPid), !found.isTerminated {
            runningCache[ownerPid] = found
            app = found
        } else {
            continue
        }
        let bundleId = app.bundleIdentifier ?? ""
        let bidLower = bundleId.lowercased()
        if bidLower == overlayBundleID { continue }
        let appName = app.localizedName ?? "macOS"
        let cgTitle = ((win[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let isOnScreen = (win[kCGWindowIsOnscreen as String] as? Bool) ?? false
        let appBlocked = protectedBundleIDs.contains(bidLower)
            || guardrails.matchesExactApp(appName: appName, bundleId: bundleId) != nil
        rawEntries.append(RawEntry(
            wid: wid,
            pid: ownerPid,
            appName: appName,
            bundleId: bundleId,
            cgTitle: cgTitle,
            bounds: rect,
            isOnScreen: isOnScreen,
            zIndex: idx,
            appBlocked: appBlocked
        ))
    }

    // Batch AX inspection per PID using a single timed axApp and shared total budget
    let axTrusted = AXIsProcessTrusted()
    let axDeadline = CFAbsoluteTimeGetCurrent() + 1.0
    var axMinimizedByWid: [CGWindowID: Bool] = [:]
    var axTitleByWid: [CGWindowID: String] = [:]
    if axTrusted {
        var pidsSeen = Set<pid_t>()
        for entry in rawEntries where !entry.appBlocked {
            if CFAbsoluteTimeGetCurrent() >= axDeadline { break }
            if pidsSeen.contains(entry.pid) { continue }
            pidsSeen.insert(entry.pid)
            let axApp = makeTimedAxApp(pid: entry.pid, timeout: 0.25)
            var winsRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
               let axWins = winsRef as? [AXUIElement] {
                for axWin in axWins {
                    if CFAbsoluteTimeGetCurrent() >= axDeadline { break }
                    guard let wid = axWindowId(for: axWin) else { continue }
                    axMinimizedByWid[wid] = axWindowIsMinimized(axWin)
                    if let t = axStringAttr(axWin, kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !t.isEmpty {
                        axTitleByWid[wid] = t
                    }
                }
            }
        }
    }

    var results: [(info: BridgeWindowInfo, zIndex: Int)] = []
    for entry in rawEntries {
        let resolvedTitle = !entry.cgTitle.isEmpty ? entry.cgTitle : (axTitleByWid[entry.wid] ?? "")
        let isPrivate = isPrivateWindowTitle(resolvedTitle)
        let titleBlocked = guardrails.matchesWindowTitle(resolvedTitle) != nil
        let privacyBlocked = entry.appBlocked || isPrivate || titleBlocked
        if privacyBlocked && !includePrivacyBlocked { continue }

        let minimized = axMinimizedByWid[entry.wid] ?? false
        if minimized && !includeMinimized { continue }

        if !normalizedFilter.isEmpty {
            let appMatch = entry.appName.lowercased().contains(normalizedFilter)
                || entry.bundleId.lowercased().contains(normalizedFilter)
            let titleMatch = !privacyBlocked && resolvedTitle.lowercased().contains(normalizedFilter)
            if !appMatch && !titleMatch { continue }
        }

        let isFrontmost = (frontmostWid != 0)
            ? (entry.wid == frontmostWid)
            : (entry.pid == frontmostPid && entry.isOnScreen)
        let safeTitle = privacyBlocked ? "" : resolvedTitle
        let safeBounds: BridgeWindowBounds? = privacyBlocked
            ? nil
            : BridgeWindowBounds(
                x: Int(entry.bounds.origin.x.rounded()),
                y: Int(entry.bounds.origin.y.rounded()),
                width: Int(entry.bounds.size.width.rounded()),
                height: Int(entry.bounds.size.height.rounded())
            )
        let winDisplayId: UInt32? = privacyBlocked ? nil : displayId(for: entry.bounds)

        results.append((
            info: BridgeWindowInfo(
                windowId: String(entry.wid),
                cgWindowId: entry.wid,
                pid: entry.pid,
                app: entry.appName,
                bundleId: entry.bundleId,
                title: safeTitle,
                bounds: safeBounds,
                displayId: winDisplayId,
                isOnScreen: entry.isOnScreen,
                minimized: minimized,
                isFrontmost: isFrontmost,
                privacyBlocked: privacyBlocked,
                hasSecureInput: isFrontmost && globalSecureInput,
                isPrivateOrIncognito: isPrivate
            ),
            zIndex: entry.zIndex
        ))
    }

    results.sort { lhs, rhs in
        if lhs.info.isFrontmost != rhs.info.isFrontmost { return lhs.info.isFrontmost }
        if lhs.info.isOnScreen != rhs.info.isOnScreen { return lhs.info.isOnScreen }
        return lhs.zIndex < rhs.zIndex
    }
    return results.map { $0.info }
}

private let windowSnapshotLock = NSLock()
private var windowSnapshotInFlight = false

final class SendableCGImageBox: @unchecked Sendable {
    private let lock = NSLock()
    private var image: CGImage?
    private var frame: CGRect = .zero
    private var code: String?
    private var error: String?

    func setSuccess(image: CGImage, frame: CGRect) {
        lock.lock()
        self.image = image
        self.frame = frame
        lock.unlock()
    }

    func setFailure(code: String, error: String) {
        lock.lock()
        self.code = code
        self.error = error
        lock.unlock()
    }

    func snapshot() -> (image: CGImage?, frame: CGRect, code: String?, error: String?) {
        lock.lock()
        defer { lock.unlock() }
        return (image, frame, code, error)
    }
}

struct WindowSnapshotResult {
    let ok: Bool
    let code: String?
    let error: String?
    let data: [String: Any]?
}

func buildWindowSnapshot(
    windowId providedWindowId: CGWindowID?,
    pid providedPid: pid_t?,
    maxEdge: Int = 1280,
    quality: Double = 0.6,
    somEnabled: Bool = true,
    includeThumbnail: Bool = false,
    includeAxElements: Bool = true,
    includeMenuBar: Bool = false,
    maxBase64Chars: Int = 1_200_000,
    timeoutSec: Double = 1.5,
    guardrails: DaemonGuardrails = .empty
) -> WindowSnapshotResult {
    let validation = validateTargetWindow(
        pid: providedPid,
        windowId: providedWindowId,
        requireUniqueForWrite: false,
        guardrails: guardrails
    )
    if !validation.ok {
        return WindowSnapshotResult(ok: false, code: validation.code ?? "WINDOW_NOT_FOUND", error: validation.error, data: nil)
    }

    let safeTargetDict: [String: Any] = [
        "id": String(validation.windowId),
        "cgWindowId": Int(validation.windowId),
        "pid": Int(validation.pid),
        "app": validation.appName,
        "bundleId": validation.bundleId,
        "title": validation.privacyBlocked ? "" : validation.title,
        "privacyBlocked": validation.privacyBlocked,
        "hasSecureInput": false,
        "isPrivateOrIncognito": validation.isPrivateOrIncognito,
        "x": validation.privacyBlocked ? 0 : Int(validation.bounds.origin.x.rounded()),
        "y": validation.privacyBlocked ? 0 : Int(validation.bounds.origin.y.rounded()),
        "width": validation.privacyBlocked ? 0 : Int(validation.bounds.size.width.rounded()),
        "height": validation.privacyBlocked ? 0 : Int(validation.bounds.size.height.rounded())
    ]

    if let shieldReason = checkTargetPrivacyShield(
        validation: validation,
        guardrails: guardrails,
        checkGlobalSecureInput: false,
        checkTargetSecureFocus: false
    ) {
        return WindowSnapshotResult(
            ok: true,
            code: "PRIVACY_BLOCKED",
            error: shieldReason,
            data: [
                "windowId": String(validation.windowId),
                "captureScope": "window",
                "privacyBlocked": true,
                "targetWindow": safeTargetDict,
                "width": 0,
                "height": 0,
                "scaleFactor": 1.0,
                "displayOriginX": 0,
                "displayOriginY": 0,
                "cursorX": 0,
                "cursorY": 0,
                "cursorComposited": false,
                "elements": [],
                "captureSource": "privacy-blocked"
            ]
        )
    }

    // Create timed axApp ONCE and reuse for minimized check + AX collection
    let axTrusted = AXIsProcessTrusted()
    let axApp: AXUIElement? = axTrusted ? makeTimedAxApp(pid: validation.pid, timeout: 0.25) : nil
    var resolvedAxWin: AXUIElement? = nil
    if let appEl = axApp {
        let winRes = resolveTargetAxWindow(
            axApp: appEl,
            pid: validation.pid,
            targetWindowId: validation.windowId,
            expectedBounds: validation.bounds.width > 0 ? validation.bounds : nil,
            expectedTitle: validation.title.isEmpty ? nil : validation.title
        )
        if let w = winRes.window {
            resolvedAxWin = w
            if axWindowIsMinimized(w) {
                return WindowSnapshotResult(
                    ok: false,
                    code: "WINDOW_MINIMIZED",
                    error: "Target window \(validation.windowId) is minimized",
                    data: nil
                )
            }
        }
    }

    // Pre-flight Screen Recording check BEFORE entering SCShareableContent / semaphore
    let hasScreenRecording = CGPreflightScreenCaptureAccess()
    var capturedImage: CGImage? = nil
    var capturedFrame: CGRect = validation.bounds
    var captureSource = "ax-only-no-screen-recording"

    if hasScreenRecording {
        windowSnapshotLock.lock()
        if windowSnapshotInFlight {
            windowSnapshotLock.unlock()
            return WindowSnapshotResult(
                ok: false,
                code: "WINDOW_CAPTURE_FAILED",
                error: "Another window-snapshot capture is already in flight",
                data: nil
            )
        }
        windowSnapshotInFlight = true
        windowSnapshotLock.unlock()
        defer {
            windowSnapshotLock.lock()
            windowSnapshotInFlight = false
            windowSnapshotLock.unlock()
        }

        if #available(macOS 14.0, *) {
            let box = SendableCGImageBox()
            let sem = DispatchSemaphore(value: 0)
            let clampedTimeout = min(5.0, max(0.2, timeoutSec))
            let targetWid = validation.windowId
            let clampedMaxEdge = max(320, maxEdge)

            let task = Task.detached(priority: .userInitiated) {
                defer { sem.signal() }
                do {
                    if Task.isCancelled { return }
                    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                    if Task.isCancelled { return }
                    guard let scWindow = content.windows.first(where: { $0.windowID == targetWid }) else {
                        box.setFailure(code: "WINDOW_NOT_FOUND", error: "SCWindow \(targetWid) not found")
                        return
                    }
                    let frame = scWindow.frame
                    guard frame.width > 0 && frame.height > 0 else {
                        box.setFailure(code: "WINDOW_CAPTURE_FAILED", error: "SCWindow \(targetWid) has zero bounds")
                        return
                    }
                    let filter = SCContentFilter(desktopIndependentWindow: scWindow)
                    let cfg = SCStreamConfiguration()
                    cfg.ignoreShadowsSingleWindow = true
                    cfg.showsCursor = false
                    cfg.pixelFormat = kCVPixelFormatType_32BGRA

                    let scale = min(2.0, backingScaleFactor(for: frame))
                    var outW = max(1, Int((frame.width * scale).rounded()))
                    var outH = max(1, Int((frame.height * scale).rounded()))
                    let longEdge = max(outW, outH)
                    if longEdge > clampedMaxEdge {
                        let ratio = Double(clampedMaxEdge) / Double(longEdge)
                        outW = max(1, Int((Double(outW) * ratio).rounded()))
                        outH = max(1, Int((Double(outH) * ratio).rounded()))
                    }
                    cfg.width = outW
                    cfg.height = outH

                    if Task.isCancelled { return }
                    let img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                    if Task.isCancelled { return }
                    box.setSuccess(image: img, frame: frame)
                } catch {
                    box.setFailure(code: "WINDOW_CAPTURE_FAILED", error: "ScreenCaptureKit window capture failed: \(error.localizedDescription)")
                }
            }

            let waitResult = sem.wait(timeout: .now() + clampedTimeout)
            if waitResult == .timedOut {
                task.cancel()
                return WindowSnapshotResult(
                    ok: false,
                    code: "WINDOW_CAPTURE_FAILED",
                    error: "Timed out capturing window \(validation.windowId) after \(clampedTimeout)s",
                    data: nil
                )
            }
            let outcome = box.snapshot()
            guard let img = outcome.image else {
                return WindowSnapshotResult(
                    ok: false,
                    code: outcome.code ?? "WINDOW_CAPTURE_FAILED",
                    error: outcome.error ?? "Failed to capture window \(validation.windowId)",
                    data: nil
                )
            }
            capturedImage = img
            capturedFrame = outcome.frame
            captureSource = "ScreenCaptureKit-Window"
        } else {
            return WindowSnapshotResult(
                ok: false,
                code: "WINDOW_CAPTURE_FAILED",
                error: "Single-window ScreenCaptureKit capture requires macOS 14.0+",
                data: nil
            )
        }
    }

    let logicalW = max(1, Int(capturedFrame.width.rounded()))
    let logicalH = max(1, Int(capturedFrame.height.rounded()))
    let originX = Int(capturedFrame.origin.x.rounded())
    let originY = Int(capturedFrame.origin.y.rounded())
    let scaleFactor = backingScaleFactor(for: capturedFrame)

    var elements: [AxNodeInfo] = []
    if includeAxElements, let appEl = axApp, let winEl = resolvedAxWin {
        let localRect = CGRect(x: 0, y: 0, width: logicalW, height: logicalH)
        let records = collectAxInteractiveRecords(
            pid: validation.pid,
            displayOrigin: capturedFrame.origin,
            screenRect: localRect,
            viewportRect: localRect,
            somEnabled: somEnabled,
            limit: 60,
            timeBudgetSec: 0.45,
            axAppOverride: appEl,
            rootOverride: winEl,
            windowId: String(validation.windowId),
            includeMenuBar: includeMenuBar
        )
        elements = records.map { $0.info }
    }

    var frameDataUrl: String? = nil
    var thumbnailDataUrl: String? = nil
    var frameHash: String? = nil
    if let img = capturedImage {
        frameHash = computeStableFrameHash(from: img, skipTopFraction: 0.0)
        var finalImg = img
        if somEnabled && !elements.isEmpty {
            let outW = max(1, img.width)
            let outH = max(1, img.height)
            let colorSpace = CGColorSpaceCreateDeviceRGB()
            if let ctx = CGContext(
                data: nil,
                width: outW,
                height: outH,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: colorSpace,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) {
                ctx.draw(img, in: CGRect(x: 0, y: 0, width: outW, height: outH))
                let scaleX = CGFloat(outW) / CGFloat(max(1, logicalW))
                let scaleY = CGFloat(outH) / CGFloat(max(1, logicalH))
                drawSomBadges(
                    ctx: ctx,
                    outW: outW,
                    outH: outH,
                    originX: 0,
                    originY: 0,
                    scaleX: scaleX,
                    scaleY: scaleY,
                    elements: elements
                )
                if let badged = ctx.makeImage() {
                    finalImg = badged
                }
            }
        }
        frameDataUrl = encodeAdaptiveFrameDataURL(
            from: finalImg,
            initialQuality: quality,
            maxBase64Chars: max(24_000, maxBase64Chars)
        )
        if includeThumbnail {
            thumbnailDataUrl = encodeThumbnailDataURL(from: img)
        }
    }

    var encodedElements: [[String: Any]] = []
    if let data = try? JSONEncoder().encode(elements),
       let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
        encodedElements = arr
    }

    var updatedTarget = safeTargetDict
    updatedTarget["x"] = originX
    updatedTarget["y"] = originY
    updatedTarget["width"] = logicalW
    updatedTarget["height"] = logicalH

    var payload: [String: Any] = [
        "windowId": String(validation.windowId),
        "captureScope": "window",
        "width": logicalW,
        "height": logicalH,
        "scaleFactor": scaleFactor,
        "displayId": Int(displayId(for: capturedFrame)),
        "displayOriginX": originX,
        "displayOriginY": originY,
        "cursorX": 0,
        "cursorY": 0,
        "privacyBlocked": false,
        "screenRecordingGranted": hasScreenRecording,
        "targetWindow": updatedTarget,
        "elements": encodedElements,
        "cursorComposited": false,
        "captureSource": captureSource,
        "fps": 0,
        "framesCaptured": capturedImage == nil ? 0 : 1,
        "framesSkippedChangeGate": 0
    ]
    if let f = frameDataUrl { payload["frameDataUrl"] = f }
    if let t = thumbnailDataUrl { payload["thumbnailDataUrl"] = t }
    if let h = frameHash { payload["frameHash"] = h }

    return WindowSnapshotResult(ok: true, code: nil, error: nil, data: payload)
}

struct PostToPidOutcome {
    let ok: Bool
    let code: String?
    let requiresForeground: Bool
    let privacyBlocked: Bool
    let error: String?
}

func modifierFlags(for modifiers: [String]) -> CGEventFlags {
    var flags: CGEventFlags = []
    for raw in modifiers {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "cmd", "command", "super", "meta":
            flags.insert(.maskCommand)
        case "ctrl", "control":
            flags.insert(.maskControl)
        case "alt", "opt", "option":
            flags.insert(.maskAlternate)
        case "shift":
            flags.insert(.maskShift)
        default:
            break
        }
    }
    return flags
}

func postKeyToPid(
    pid providedPid: pid_t?,
    windowId providedWindowId: CGWindowID?,
    key: String,
    modifiers: [String] = [],
    guardrails: DaemonGuardrails = .empty
) -> PostToPidOutcome {
    guard AXIsProcessTrusted() else {
        return PostToPidOutcome(ok: false, code: "PERMISSION_DENIED", requiresForeground: false, privacyBlocked: false, error: "Accessibility permission is required for post-key-to-pid")
    }
    if IsSecureEventInputEnabled() {
        return PostToPidOutcome(ok: false, code: "PRIVACY_BLOCKED", requiresForeground: false, privacyBlocked: true, error: "Blocked by Privacy Shield: Secure Event Input is active")
    }
    let validation = validateTargetWindow(
        pid: providedPid,
        windowId: providedWindowId,
        requireUniqueForWrite: true,
        guardrails: guardrails
    )
    if !validation.ok {
        return PostToPidOutcome(ok: false, code: validation.code ?? "WINDOW_NOT_FOUND", requiresForeground: false, privacyBlocked: false, error: validation.error)
    }
    if let reason = checkTargetPrivacyShield(
        validation: validation,
        guardrails: guardrails,
        checkGlobalSecureInput: true,
        checkTargetSecureFocus: true
    ) {
        return PostToPidOutcome(ok: false, code: "PRIVACY_BLOCKED", requiresForeground: false, privacyBlocked: true, error: reason)
    }

    let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, let keyCode = virtualKeyCode(for: trimmed) else {
        return PostToPidOutcome(ok: false, code: "REQUIRES_FOREGROUND", requiresForeground: true, privacyBlocked: false, error: "Unsupported key for post-key-to-pid: '\(key)'")
    }

    let flags = modifierFlags(for: modifiers)
    let src = makeIsolatedInputSource()
    guard let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true),
          let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) else {
        return PostToPidOutcome(ok: false, code: "REQUIRES_FOREGROUND", requiresForeground: true, privacyBlocked: false, error: "Failed to construct CGEvent for key '\(key)'")
    }
    down.flags = flags
    up.flags = flags
    down.postToPid(validation.pid)
    usleep(4_000)
    up.postToPid(validation.pid)
    return PostToPidOutcome(ok: true, code: nil, requiresForeground: false, privacyBlocked: false, error: nil)
}

func postTextToPid(
    pid providedPid: pid_t?,
    windowId providedWindowId: CGWindowID?,
    text: String,
    guardrails: DaemonGuardrails = .empty
) -> PostToPidOutcome {
    guard AXIsProcessTrusted() else {
        return PostToPidOutcome(ok: false, code: "PERMISSION_DENIED", requiresForeground: false, privacyBlocked: false, error: "Accessibility permission is required for post-text-to-pid")
    }
    if IsSecureEventInputEnabled() {
        return PostToPidOutcome(ok: false, code: "PRIVACY_BLOCKED", requiresForeground: false, privacyBlocked: true, error: "Blocked by Privacy Shield: Secure Event Input is active")
    }
    let validation = validateTargetWindow(
        pid: providedPid,
        windowId: providedWindowId,
        requireUniqueForWrite: true,
        guardrails: guardrails
    )
    if !validation.ok {
        return PostToPidOutcome(ok: false, code: validation.code ?? "WINDOW_NOT_FOUND", requiresForeground: false, privacyBlocked: false, error: validation.error)
    }
    if let reason = checkTargetPrivacyShield(
        validation: validation,
        guardrails: guardrails,
        checkGlobalSecureInput: true,
        checkTargetSecureFocus: true
    ) {
        return PostToPidOutcome(ok: false, code: "PRIVACY_BLOCKED", requiresForeground: false, privacyBlocked: true, error: reason)
    }

    guard !text.isEmpty else {
        return PostToPidOutcome(ok: true, code: nil, requiresForeground: false, privacyBlocked: false, error: nil)
    }

    let src = makeIsolatedInputSource()
    let targetPid = validation.pid
    var chunk: [UniChar] = []
    chunk.reserveCapacity(20)

    func flushChunk() {
        guard !chunk.isEmpty else { return }
        var units = chunk
        if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) {
            down.flags = []
            down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            down.postToPid(targetPid)
        }
        usleep(2_000)
        if let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
            up.flags = []
            up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            up.postToPid(targetPid)
        }
        usleep(2_000)
        chunk.removeAll(keepingCapacity: true)
    }

    func sendSpecialKey(_ vk: CGKeyCode) {
        if let down = CGEvent(keyboardEventSource: src, virtualKey: vk, keyDown: true) {
            down.flags = []
            down.postToPid(targetPid)
        }
        usleep(2_000)
        if let up = CGEvent(keyboardEventSource: src, virtualKey: vk, keyDown: false) {
            up.flags = []
            up.postToPid(targetPid)
        }
        usleep(2_000)
    }

    // Strictly chunk at <= 20 UTF-16 code units without ever splitting a surrogate pair
    for scalar in text.unicodeScalars {
        if scalar.value == 10 || scalar.value == 13 { // \n or \r -> Return (36)
            flushChunk()
            sendSpecialKey(36)
            continue
        }
        if scalar.value == 9 { // \t -> Tab (48)
            flushChunk()
            sendSpecialKey(48)
            continue
        }
        let scalarUnits = Array(String(scalar).utf16)
        if chunk.count + scalarUnits.count > 20 {
            flushChunk()
        }
        chunk.append(contentsOf: scalarUnits)
    }
    flushChunk()
    return PostToPidOutcome(ok: true, code: nil, requiresForeground: false, privacyBlocked: false, error: nil)
}

func axStringAttr(_ el: AXUIElement, _ attr: String) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return nil }
    return ref as? String
}

func axRoleName(_ el: AXUIElement) -> String {
    axStringAttr(el, kAXRoleAttribute) ?? ""
}

func axShortLabel(_ el: AXUIElement) -> String {
    for attr in [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXValueAttribute] {
        if let s = axStringAttr(el, attr) {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return String(trimmed.prefix(80))
            }
        }
    }
    return ""
}

func axParent(_ el: AXUIElement) -> AXUIElement? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXParentAttribute as CFString, &ref) == .success,
          let parent = ref else { return nil }
    return (parent as! AXUIElement)
}

func axElementInsideWebArea(_ el: AXUIElement) -> Bool {
    var cur: AXUIElement? = el
    for _ in 0..<24 {
        guard let node = cur else { break }
        let role = axRoleName(node)
        if role == "AXWebArea" { return true }
        if role == "AXWindow" || role == "AXApplication" { break }
        cur = axParent(node)
    }
    return false
}

func isElectronOrBrowserAppPid(_ pid: pid_t) -> Bool {
    guard pid > 0, let app = NSRunningApplication(processIdentifier: pid) else {
        return false
    }
    let combined = "\(app.bundleIdentifier ?? "") \(app.localizedName ?? "")".lowercased()
    let needles = [
        "electron", "chromium", "chrome", "arc", "edge", "brave", "firefox", "webkit", "safari",
        "lark", "feishu", "飞书", "slack", "discord", "vscode", "visual studio code", "cursor",
        "wechat", "weixin", "xinwechat", "微信", "wework", "wecom", "企业微信",
        "dingtalk", "钉钉", "obsidian", "notion", "figma", "spotify", "whatsapp", "telegram"
    ]
    return needles.contains { combined.contains($0) }
}

func axTitlesCompatible(_ candidateLabel: String, expectedTitle: String?) -> Bool {
    guard let rawExpected = expectedTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
          !rawExpected.isEmpty else {
        return true
    }
    let genericRolePlaceholders: Set<String> = ["textarea", "textfield", "searchfield", "combobox", "button"]
    let expected = rawExpected.lowercased()
    let candidate = candidateLabel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if candidate.isEmpty {
        return true
    }
    if genericRolePlaceholders.contains(expected) || genericRolePlaceholders.contains(candidate) {
        return true
    }
    return candidate == expected || candidate.contains(expected) || expected.contains(candidate)
}

func axRolesCompatible(_ candidateShortRole: String, expectedRole: String?) -> Bool {
    guard let rawExpected = expectedRole?.trimmingCharacters(in: .whitespacesAndNewlines),
          !rawExpected.isEmpty else {
        return true
    }
    let expected = rawExpected.replacingOccurrences(of: "AX", with: "").lowercased()
    let candidate = candidateShortRole.replacingOccurrences(of: "AX", with: "").lowercased()
    return candidate == expected
}

func axDistance(_ pt: CGPoint, to rect: CGRect) -> CGFloat {
    let dx = max(rect.minX - pt.x, 0, pt.x - rect.maxX)
    let dy = max(rect.minY - pt.y, 0, pt.y - rect.maxY)
    return hypot(dx, dy)
}

func elementSupportsSettableValue(_ el: AXUIElement) -> Bool {
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue
}

let nonAxPressRoles: Set<String> = [
    "textfield", "textarea", "searchfield", "combobox",
    "webarea", "statictext", "group", "genericelement"
]

func isElectronOrBrowserApp(_ fm: FrontmostInfo?) -> Bool {
    guard let fm = fm else { return false }
    let hay = "\(fm.app) \(fm.bundleId)".lowercased()
    let tokens = [
        "electron", "chromium", "chrome", "arc", "edge", "brave", "firefox", "webkit", "safari",
        "lark", "feishu", "slack", "discord", "vscode", "visual studio code", "cursor",
        "wechat", "weixin", "xinwechat", "wework", "wecom", "dingtalk",
        "obsidian", "notion", "figma", "spotify", "whatsapp", "telegram"
    ]
    return tokens.contains { hay.contains($0) }
}

func findAxElementInFrontmostTree(
    pid: pid_t,
    x: Double?,
    y: Double?,
    role: String?,
    title: String?,
    index: Int?,
    forPress: Bool,
    forInput: Bool,
    guardrails: DaemonGuardrails = .empty
) -> AXUIElement? {
    let fm = frontmostAppInfo(guardrails: guardrails)
    if fm?.privacyBlocked == true || isPrivacyBlockedPid(pid, guardrails: guardrails) {
        return nil
    }
    let target = targetDisplayForSnapshot(frontmost: fm)
    let logicalW = Int(target.bounds.width.rounded())
    let logicalH = Int(target.bounds.height.rounded())
    let screenRect = CGRect(x: 0, y: 0, width: logicalW, height: logicalH)
    let records = collectAxInteractiveRecords(
        pid: pid,
        displayOrigin: target.bounds.origin,
        screenRect: screenRect,
        viewportRect: screenRect,
        somEnabled: true,
        limit: 40,
        timeBudgetSec: 0.12
    )

    let targetPt: CGPoint? = (x != nil && y != nil) ? CGPoint(x: x!, y: y!) : nil

    // 1. Coordinate containment match inside real window (bypasses transparent Watermark overlays)
    if let pt = targetPt {
        let hits = records.filter { rec in
            guard rec.globalRect.insetBy(dx: -6, dy: -6).contains(pt) else { return false }
            guard axTitlesCompatible(rec.info.label, expectedTitle: title),
                  axRolesCompatible(rec.info.role, expectedRole: role) else {
                return false
            }
            if forPress { return elementSupportsPress(rec.element) }
            if forInput { return elementSupportsSettableValue(rec.element) }
            return true
        }
        if let smallest = hits.min(by: {
            ($0.globalRect.width * $0.globalRect.height) < ($1.globalRect.width * $1.globalRect.height)
        }) {
            return smallest.element
        }
    }

    // 2. Verified SoM #N match: refuse if label/role or geometry drifted (prevents clicking wrong sidebar tabs)
    if let targetIdx = index {
        if let rec = records.first(where: { $0.info.somId == targetIdx }) {
            let labelOk = axTitlesCompatible(rec.info.label, expectedTitle: title)
            let roleOk = axRolesCompatible(rec.info.role, expectedRole: role)
            let distOk = targetPt.map { axDistance($0, to: rec.globalRect) <= 80.0 } ?? true
            if labelOk && roleOk && distOk {
                return rec.element
            }
        }
        return nil
    }

    // 3. Semantic (role + title) match when no SoM index was provided
    if (role != nil && !role!.isEmpty) || (title != nil && !title!.isEmpty) {
        if let rec = records.first(where: { rec in
            let roleOk = axRolesCompatible(rec.info.role, expectedRole: role)
            let titleOk = axTitlesCompatible(rec.info.label, expectedTitle: title)
            let distOk = targetPt.map { axDistance($0, to: rec.globalRect) <= 80.0 } ?? true
            return roleOk && titleOk && distOk
        }) {
            return rec.element
        }
    }

    return nil
}

func resolveTargetAxElement(
    x: Double?,
    y: Double?,
    role: String?,
    title: String?,
    index: Int?,
    forPress: Bool,
    forInput: Bool,
    guardrails: DaemonGuardrails = .empty
) -> (element: AXUIElement?, privacyBlocked: Bool) {
    if IsSecureEventInputEnabled() {
        return (nil, true)
    }
    if let fm = frontmostAppInfo(guardrails: guardrails), fm.privacyBlocked {
        return (nil, true)
    }

    if let gx = x, let gy = y {
        let sysWide = AXUIElementCreateSystemWide()
        var hitRef: AXUIElement?
        if AXUIElementCopyElementAtPosition(sysWide, Float(gx), Float(gy), &hitRef) == .success,
           let hit = hitRef {
            var hitPid: pid_t = 0
            AXUIElementGetPid(hit, &hitPid)
            if isPrivacyBlockedPid(hitPid, guardrails: guardrails) {
                return (nil, true)
            }
            var cur: AXUIElement? = hit
            var hitWatermark = false
            var matchedNode: AXUIElement? = nil
            for _ in 0..<6 {
                guard let node = cur else { break }
                if isWatermarkOverlayElement(node) {
                    hitWatermark = true
                    break
                }
                let rawRole = axRoleName(node)
                if rawRole == "AXSecureTextField" {
                    return (nil, true)
                }
                if rawRole == "AXWindow" || rawRole == "AXApplication" {
                    break
                }
                if matchedNode == nil {
                    if forPress && elementSupportsPress(node) {
                        matchedNode = node
                    } else if forInput && elementSupportsSettableValue(node) {
                        matchedNode = node
                    }
                }
                cur = axParent(node)
            }
            if !hitWatermark, let node = matchedNode {
                let candidateRole = axRoleName(node)
                let candidateLabel = axShortLabel(node)
                if axTitlesCompatible(candidateLabel, expectedTitle: title)
                    && axRolesCompatible(candidateRole, expectedRole: role) {
                    return (node, false)
                }
            }
        }
    }

    if let app = NSWorkspace.shared.frontmostApplication {
        let pid = app.processIdentifier
        if isPrivacyBlockedPid(pid, guardrails: guardrails) {
            return (nil, true)
        }
        if (x != nil && y != nil) || index != nil || (role != nil && !role!.isEmpty) || (title != nil && !title!.isEmpty) {
            if let matched = findAxElementInFrontmostTree(
                pid: pid,
                x: x,
                y: y,
                role: role,
                title: title,
                index: index,
                forPress: forPress,
                forInput: forInput,
                guardrails: guardrails
            ) {
                return (matched, false)
            }
        }
        if forInput && x == nil && y == nil {
            let axApp = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(axApp, 0.25)
            var focusedRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
               let focused = focusedRef {
                let el = focused as! AXUIElement
                if axRoleName(el) == "AXSecureTextField" {
                    return (nil, true)
                }
                return (el, false)
            }
        }
    }

    return (nil, false)
}

func findAxElementInWindowTree(
    pid: pid_t,
    axApp: AXUIElement,
    axWin: AXUIElement,
    windowBounds: CGRect,
    x: Double?,
    y: Double?,
    role: String?,
    title: String?,
    index: Int?,
    forPress: Bool,
    forInput: Bool,
    windowId: String,
    includeMenuBar: Bool = false
) -> AXUIElement? {
    let localRect = CGRect(
        x: 0,
        y: 0,
        width: max(1, windowBounds.width),
        height: max(1, windowBounds.height)
    )
    let records = collectAxInteractiveRecords(
        pid: pid,
        displayOrigin: windowBounds.origin,
        screenRect: localRect,
        viewportRect: localRect,
        somEnabled: true,
        limit: 60,
        timeBudgetSec: 0.45,
        axAppOverride: axApp,
        rootOverride: axWin,
        windowId: windowId,
        includeMenuBar: includeMenuBar
    )

    let targetPt: CGPoint? = (x != nil && y != nil) ? CGPoint(x: x!, y: y!) : nil

    if let pt = targetPt {
        let hits = records.filter { rec in
            guard rec.globalRect.insetBy(dx: -6, dy: -6).contains(pt) else { return false }
            guard axTitlesCompatible(rec.info.label, expectedTitle: title),
                  axRolesCompatible(rec.info.role, expectedRole: role) else {
                return false
            }
            if forPress { return elementSupportsPress(rec.element) }
            if forInput { return elementSupportsSettableValue(rec.element) }
            return true
        }
        if let smallest = hits.min(by: {
            ($0.globalRect.width * $0.globalRect.height) < ($1.globalRect.width * $1.globalRect.height)
        }) {
            return smallest.element
        }
    }

    if let targetIdx = index {
        if let rec = records.first(where: { $0.info.somId == targetIdx }) {
            let labelOk = axTitlesCompatible(rec.info.label, expectedTitle: title)
            let roleOk = axRolesCompatible(rec.info.role, expectedRole: role)
            let distOk = targetPt.map { axDistance($0, to: rec.globalRect) <= 80.0 } ?? true
            if labelOk && roleOk && distOk {
                return rec.element
            }
        }
        return nil
    }

    if (role != nil && !role!.isEmpty) || (title != nil && !title!.isEmpty) {
        if let rec = records.first(where: { rec in
            let roleOk = axRolesCompatible(rec.info.role, expectedRole: role)
            let titleOk = axTitlesCompatible(rec.info.label, expectedTitle: title)
            let distOk = targetPt.map { axDistance($0, to: rec.globalRect) <= 80.0 } ?? true
            return roleOk && titleOk && distOk
        }) {
            return rec.element
        }
    }

    return nil
}

func performAxPress(
    x: Double?,
    y: Double?,
    role: String?,
    title: String?,
    index: Int?,
    guardrails: DaemonGuardrails = .empty,
    targetPid: pid_t? = nil,
    targetWindowId: CGWindowID? = nil,
    background: Bool = false,
    includeMenuBar: Bool = false
) -> AxActionOutcome {
    let isBackground = background || targetPid != nil || targetWindowId != nil
    if isBackground {
        let validation = validateTargetWindow(
            pid: targetPid,
            windowId: targetWindowId,
            requireUniqueForWrite: true,
            guardrails: guardrails
        )
        if !validation.ok {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: validation.code ?? "WINDOW_NOT_FOUND",
                requiresForeground: false,
                role: nil,
                title: nil,
                error: validation.error
            )
        }
        if let shieldReason = checkTargetPrivacyShield(
            validation: validation,
            guardrails: guardrails,
            checkGlobalSecureInput: false,
            checkTargetSecureFocus: true
        ) {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "PRIVACY_BLOCKED",
                requiresForeground: false,
                role: nil,
                title: nil,
                error: shieldReason
            )
        }
        if isElectronOrBrowserAppPid(validation.pid) {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: role,
                title: title,
                error: "Electron/browser window without CDP requires foreground interaction"
            )
        }
        if let rawRole = role?.replacingOccurrences(of: "AX", with: "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !rawRole.isEmpty,
           nonAxPressRoles.contains(rawRole) {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: rawRole,
                title: title,
                error: "Role '\(rawRole)' requires foreground click"
            )
        }
        let axApp = makeTimedAxApp(pid: validation.pid, timeout: 0.25)
        ensureAxAccessibilityEnabled(axApp: axApp, pid: validation.pid)
        let winRes = resolveTargetAxWindow(
            axApp: axApp,
            pid: validation.pid,
            targetWindowId: validation.windowId,
            expectedBounds: validation.bounds.width > 0 ? validation.bounds : nil,
            expectedTitle: validation.title.isEmpty ? nil : validation.title
        )
        guard let axWin = winRes.window else {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: winRes.code ?? "WINDOW_AMBIGUOUS",
                requiresForeground: false,
                role: nil,
                title: nil,
                error: winRes.error ?? "Unable to resolve target AXWindow"
            )
        }
        let winBounds = axWindowBounds(of: axWin) ?? validation.bounds
        guard let el = findAxElementInWindowTree(
            pid: validation.pid,
            axApp: axApp,
            axWin: axWin,
            windowBounds: winBounds,
            x: x,
            y: y,
            role: role,
            title: title,
            index: index,
            forPress: true,
            forInput: false,
            windowId: String(validation.windowId),
            includeMenuBar: includeMenuBar
        ), !isWatermarkOverlayElement(el) else {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: nil,
                title: nil,
                error: "No pressable AX element found in target window"
            )
        }
        let rawRole = axRoleName(el)
        let subrole = axStringAttr(el, kAXSubroleAttribute)
        if isSecureElement(el, role: rawRole, subrole: subrole, guardrails: guardrails, checkGlobalSecureInput: false) {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "PRIVACY_BLOCKED",
                requiresForeground: false,
                role: "securetextfield",
                title: nil,
                error: "Blocked secure element"
            )
        }
        let elRole = rawRole.replacingOccurrences(of: "AX", with: "").lowercased()
        let elTitle = axShortLabel(el)
        if nonAxPressRoles.contains(elRole) || axElementInsideWebArea(el) {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: elRole,
                title: elTitle,
                error: "WebArea/input element requires foreground interaction"
            )
        }
        if !axTitlesCompatible(elTitle, expectedTitle: title) || !axRolesCompatible(elRole, expectedRole: role) {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: elRole,
                title: elTitle,
                error: "AX target semantic mismatch"
            )
        }
        guard elementSupportsPress(el) else {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: elRole,
                title: elTitle,
                error: "Target element does not support kAXPressAction"
            )
        }
        let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
        if err == .success {
            return AxActionOutcome(ok: true, fallbackNeeded: false, role: elRole, title: elTitle, error: nil, method: "ax-press")
        }
        return AxActionOutcome(
            ok: false,
            fallbackNeeded: false,
            code: "REQUIRES_FOREGROUND",
            requiresForeground: true,
            role: elRole,
            title: elTitle,
            error: "Background AXPress failed (code \(err.rawValue))"
        )
    }

    // Foreground mode (100% backward-compatible)
    if IsSecureEventInputEnabled() {
        return AxActionOutcome(ok: false, fallbackNeeded: false, code: "PRIVACY_BLOCKED", role: nil, title: nil, error: "Blocked by Privacy Shield")
    }
    if let fm = frontmostAppInfo(guardrails: guardrails) {
        if fm.privacyBlocked {
            return AxActionOutcome(ok: false, fallbackNeeded: false, code: "PRIVACY_BLOCKED", role: nil, title: nil, error: "Blocked by Privacy Shield")
        }
        if isElectronOrBrowserApp(fm) {
            return AxActionOutcome(ok: false, fallbackNeeded: true, role: role, title: title, error: "Electron/browser window uses fast CGEvent click")
        }
    }
    if let rawRole = role?.replacingOccurrences(of: "AX", with: "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       !rawRole.isEmpty,
       nonAxPressRoles.contains(rawRole) {
        return AxActionOutcome(ok: false, fallbackNeeded: true, role: rawRole, title: title, error: "Role '\(rawRole)' requires CGEvent click for reliable focus")
    }

    let resolved = resolveTargetAxElement(
        x: x,
        y: y,
        role: role,
        title: title,
        index: index,
        forPress: true,
        forInput: false,
        guardrails: guardrails
    )
    if resolved.privacyBlocked {
        return AxActionOutcome(ok: false, fallbackNeeded: false, code: "PRIVACY_BLOCKED", role: nil, title: nil, error: "Blocked by Privacy Shield")
    }
    guard let el = resolved.element, !isWatermarkOverlayElement(el) else {
        return AxActionOutcome(ok: false, fallbackNeeded: true, role: nil, title: nil, error: "No pressable AX element found at target")
    }
    let elRole = axRoleName(el).replacingOccurrences(of: "AX", with: "").lowercased()
    let elTitle = axShortLabel(el)
    if nonAxPressRoles.contains(elRole) || axElementInsideWebArea(el) {
        return AxActionOutcome(ok: false, fallbackNeeded: true, role: elRole, title: elTitle, error: "WebArea/input element requires CGEvent click")
    }
    if !axTitlesCompatible(elTitle, expectedTitle: title) || !axRolesCompatible(elRole, expectedRole: role) {
        return AxActionOutcome(ok: false, fallbackNeeded: true, role: elRole, title: elTitle, error: "AX target semantic mismatch; fallback needed")
    }
    guard elementSupportsPress(el) else {
        return AxActionOutcome(ok: false, fallbackNeeded: true, role: elRole, title: elTitle, error: "Target element does not support kAXPressAction")
    }
    let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
    if err == .success {
        return AxActionOutcome(ok: true, fallbackNeeded: false, role: elRole, title: elTitle, error: nil, method: "ax-press")
    }
    return AxActionOutcome(ok: false, fallbackNeeded: true, role: elRole, title: elTitle, error: "AXPress failed (code \(err.rawValue))")
}

func performAxSetValue(
    text: String,
    x: Double?,
    y: Double?,
    role: String?,
    title: String?,
    index: Int?,
    focus: Bool,
    submit: Bool,
    guardrails: DaemonGuardrails = .empty,
    targetPid: pid_t? = nil,
    targetWindowId: CGWindowID? = nil,
    background: Bool = false
) -> AxActionOutcome {
    let isBackground = background || targetPid != nil || targetWindowId != nil
    let effectiveFocus = isBackground ? false : focus

    if isBackground {
        let validation = validateTargetWindow(
            pid: targetPid,
            windowId: targetWindowId,
            requireUniqueForWrite: true,
            guardrails: guardrails
        )
        if !validation.ok {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: validation.code ?? "WINDOW_NOT_FOUND",
                requiresForeground: false,
                role: nil,
                title: nil,
                error: validation.error
            )
        }
        if let shieldReason = checkTargetPrivacyShield(
            validation: validation,
            guardrails: guardrails,
            checkGlobalSecureInput: false,
            checkTargetSecureFocus: true
        ) {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "PRIVACY_BLOCKED",
                requiresForeground: false,
                role: nil,
                title: nil,
                error: shieldReason
            )
        }
        if isElectronOrBrowserAppPid(validation.pid) {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: role,
                title: title,
                error: "Electron/browser window without CDP requires foreground interaction"
            )
        }
        let axApp = makeTimedAxApp(pid: validation.pid, timeout: 0.25)
        ensureAxAccessibilityEnabled(axApp: axApp, pid: validation.pid)
        let winRes = resolveTargetAxWindow(
            axApp: axApp,
            pid: validation.pid,
            targetWindowId: validation.windowId,
            expectedBounds: validation.bounds.width > 0 ? validation.bounds : nil,
            expectedTitle: validation.title.isEmpty ? nil : validation.title
        )
        guard let axWin = winRes.window else {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: winRes.code ?? "WINDOW_AMBIGUOUS",
                requiresForeground: false,
                role: nil,
                title: nil,
                error: winRes.error ?? "Unable to resolve target AXWindow"
            )
        }
        let winBounds = axWindowBounds(of: axWin) ?? validation.bounds
        guard let el = findAxElementInWindowTree(
            pid: validation.pid,
            axApp: axApp,
            axWin: axWin,
            windowBounds: winBounds,
            x: x,
            y: y,
            role: role,
            title: title,
            index: index,
            forPress: false,
            forInput: true,
            windowId: String(validation.windowId)
        ) else {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: nil,
                title: nil,
                error: "No AX input element found in target window"
            )
        }
        let rawRole = axRoleName(el)
        let subrole = axStringAttr(el, kAXSubroleAttribute)
        if isSecureElement(el, role: rawRole, subrole: subrole, guardrails: guardrails, checkGlobalSecureInput: false) {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "PRIVACY_BLOCKED",
                requiresForeground: false,
                role: "securetextfield",
                title: nil,
                error: "Blocked secure text field"
            )
        }
        let elRole = rawRole.replacingOccurrences(of: "AX", with: "").lowercased()
        let elTitle = axShortLabel(el)
        if axElementInsideWebArea(el) || isElectronOrBrowserAppPid(validation.pid) {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: elRole,
                title: elTitle,
                error: "Web/Electron input requires CDP or foreground interaction"
            )
        }
        var isSettable = DarwinBoolean(false)
        let settableStatus = AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &isSettable)
        guard settableStatus == .success, isSettable.boolValue else {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: elRole,
                title: elTitle,
                error: "AXValue is not settable on target control"
            )
        }

        // ATOMIC submit pre-check BEFORE mutating kAXValueAttribute (zero partial writes!)
        let supportsConfirm = submit && elementSupportsAction(el, kAXConfirmAction as String)
        if submit && !supportsConfirm {
            let canPostEnter = AXIsProcessTrusted()
                && !IsSecureEventInputEnabled()
                && isWindowUniqueOrFocusedInApp(axApp: axApp, targetWindowId: validation.windowId, targetPid: validation.pid)
            if !canPostEnter {
                return AxActionOutcome(
                    ok: false,
                    fallbackNeeded: false,
                    code: "REQUIRES_FOREGROUND",
                    requiresForeground: true,
                    role: elRole,
                    title: elTitle,
                    error: "Background submit requires kAXConfirmAction or non-secure unique/focused target window"
                )
            }
        }

        let beforeValue = axRawValueString(el)
        let setErr = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFTypeRef)
        guard setErr == .success else {
            return AxActionOutcome(
                ok: false,
                fallbackNeeded: false,
                code: "REQUIRES_FOREGROUND",
                requiresForeground: true,
                role: elRole,
                title: elTitle,
                error: "Background AXSetValue failed (code \(setErr.rawValue))"
            )
        }

        let afterValue = axRawValueString(el)
        if afterValue == text || (afterValue != nil && afterValue != beforeValue) {
            if submit {
                if supportsConfirm && AXUIElementPerformAction(el, kAXConfirmAction as CFString) == .success {
                    return AxActionOutcome(ok: true, fallbackNeeded: false, role: elRole, title: elTitle, error: nil, method: "ax-set-value+confirm")
                }
                let canPostEnter = AXIsProcessTrusted()
                    && !IsSecureEventInputEnabled()
                    && isWindowUniqueOrFocusedInApp(axApp: axApp, targetWindowId: validation.windowId, targetPid: validation.pid)
                guard canPostEnter else {
                    return AxActionOutcome(
                        ok: false,
                        fallbackNeeded: false,
                        code: "REQUIRES_FOREGROUND",
                        requiresForeground: true,
                        role: elRole,
                        title: elTitle,
                        error: "Background submit fallback requires a non-secure unique or focused target window"
                    )
                }
                let enterRes = postKeyToPid(
                    pid: validation.pid,
                    windowId: validation.windowId,
                    key: "enter",
                    modifiers: [],
                    guardrails: guardrails
                )
                if !enterRes.ok {
                    return AxActionOutcome(
                        ok: false,
                        fallbackNeeded: false,
                        code: enterRes.code ?? "REQUIRES_FOREGROUND",
                        requiresForeground: enterRes.requiresForeground,
                        role: elRole,
                        title: elTitle,
                        error: enterRes.error ?? "Background submit failed"
                    )
                }
                return AxActionOutcome(ok: true, fallbackNeeded: false, role: elRole, title: elTitle, error: nil, method: "ax-set-value+post-to-pid")
            }
            return AxActionOutcome(ok: true, fallbackNeeded: false, role: elRole, title: elTitle, error: nil, method: "ax-set-value")
        }

        return AxActionOutcome(
            ok: false,
            fallbackNeeded: false,
            code: "REQUIRES_FOREGROUND",
            requiresForeground: true,
            role: elRole,
            title: elTitle,
            error: "Background AXValue verification unchanged"
        )
    }

    // Foreground mode (100% backward-compatible)
    if let blockedReason = checkInputPrivacyShield(guardrails: guardrails, checkFocusedSecure: true) {
        return AxActionOutcome(ok: false, fallbackNeeded: false, code: "PRIVACY_BLOCKED", role: nil, title: nil, error: blockedReason)
    }
    let resolved = resolveTargetAxElement(
        x: x,
        y: y,
        role: role,
        title: title,
        index: index,
        forPress: false,
        forInput: true,
        guardrails: guardrails
    )
    if resolved.privacyBlocked {
        return AxActionOutcome(ok: false, fallbackNeeded: false, code: "PRIVACY_BLOCKED", role: nil, title: nil, error: "Blocked by Privacy Shield")
    }
    guard let el = resolved.element else {
        return AxActionOutcome(ok: false, fallbackNeeded: true, role: nil, title: nil, error: "No AX input element found")
    }

    let rawRole = axRoleName(el)
    if rawRole == "AXSecureTextField" {
        return AxActionOutcome(ok: false, fallbackNeeded: false, code: "PRIVACY_BLOCKED", role: "securetextfield", title: nil, error: "Blocked secure text field")
    }
    let elRole = rawRole.replacingOccurrences(of: "AX", with: "").lowercased()
    let elTitle = axShortLabel(el)

    var elPid: pid_t = 0
    _ = AXUIElementGetPid(el, &elPid)

    // Web/Electron DOM inputs (Feishu/ProseMirror, Chrome contenteditable, Slack, etc.)
    // must bypass kAXValueAttribute writes cleanly so partial AX insertion + fallback paste
    // never duplicates emojis or text (`😊😊`).
    if axElementInsideWebArea(el) || isElectronOrBrowserAppPid(elPid) {
        return AxActionOutcome(ok: false, fallbackNeeded: true, role: elRole, title: elTitle, error: "Web/Electron input requires single paste")
    }

    var isSettable = DarwinBoolean(false)
    let settableStatus = AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &isSettable)
    guard settableStatus == .success, isSettable.boolValue else {
        return AxActionOutcome(ok: false, fallbackNeeded: true, role: elRole, title: elTitle, error: "AXValue is not settable on target control")
    }

    if effectiveFocus {
        _ = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    }

    let beforeValue = axRawValueString(el)
    let setErr = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFTypeRef)
    guard setErr == .success else {
        return AxActionOutcome(ok: false, fallbackNeeded: true, role: elRole, title: elTitle, error: "AXSetValue failed (code \(setErr.rawValue))")
    }

    // Read-back verification: ONLY allow fallback paste when value remained unchanged (true no-op).
    // If value already mutated (even with formatting/newline difference), never paste a duplicate!
    let afterValue = axRawValueString(el)
    if afterValue == text || (afterValue != nil && afterValue != beforeValue) {
        if submit {
            postChord("enter")
        }
        return AxActionOutcome(ok: true, fallbackNeeded: false, role: elRole, title: elTitle, error: nil, method: "ax-set-value")
    }

    return AxActionOutcome(ok: false, fallbackNeeded: true, role: elRole, title: elTitle, error: "AXValue verification unchanged; fallback needed")
}

func axRawValueString(_ el: AXUIElement) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &ref) == .success,
          let val = ref else {
        return nil
    }
    if let s = val as? String {
        return s
    }
    if let attrStr = val as? NSAttributedString {
        return attrStr.string
    }
    if let num = val as? NSNumber {
        return num.stringValue
    }
    return nil
}

func isSecureElement(
    _ el: AXUIElement,
    role: String,
    subrole: String?,
    guardrails: DaemonGuardrails = .empty,
    checkGlobalSecureInput: Bool = true
) -> Bool {
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
        return true
    }
    if let sub = subrole?.lowercased(), sub.contains("secure") || sub.contains("password") {
        return true
    }
    var pid: pid_t = 0
    if AXUIElementGetPid(el, &pid) == .success,
       isPrivacyBlockedPid(pid, guardrails: guardrails, checkGlobalSecureInput: checkGlobalSecureInput) {
        return true
    }
    return false
}

func queryFocusedState(
    blockedApps: [String] = [],
    guardrails: DaemonGuardrails = .empty
) -> FocusedStatePayload {
    let startTime = CFAbsoluteTimeGetCurrent()
    let elapsedMs: () -> Double = {
        ((CFAbsoluteTimeGetCurrent() - startTime) * 1000.0 * 100.0).rounded() / 100.0
    }

    guard let app = NSWorkspace.shared.frontmostApplication else {
        return FocusedStatePayload(
            app: "",
            bundleId: "",
            pid: 0,
            windowTitle: nil,
            privacyBlocked: false,
            redacted: false,
            role: nil,
            title: nil,
            value: nil,
            valueLength: nil,
            valueTruncated: false,
            focusedElement: nil,
            durationMs: elapsedMs()
        )
    }

    let appName = app.localizedName ?? "macOS"
    let bundleId = app.bundleIdentifier ?? ""
    let pid = app.processIdentifier
    let secureInput = IsSecureEventInputEnabled()
    let blockedEarly = secureInput
        || protectedBundleIDs.contains(bundleId.lowercased())
        || guardrails.matchesExactApp(appName: appName, bundleId: bundleId) != nil
        || blockedApps.contains { matchesBlockedAppRule($0, appName: appName, bundleId: bundleId, windowTitle: nil) }

    if blockedEarly {
        return FocusedStatePayload(
            app: appName,
            bundleId: bundleId,
            pid: pid,
            windowTitle: nil,
            privacyBlocked: true,
            redacted: true,
            role: nil,
            title: nil,
            value: nil,
            valueLength: nil,
            valueTruncated: false,
            focusedElement: nil,
            durationMs: elapsedMs()
        )
    }

    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 0.25)
    var windowTitle: String? = nil
    var winRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &winRef) != .success {
        AXUIElementCopyAttributeValue(axApp, kAXMainWindowAttribute as CFString, &winRef)
    }
    if let win = winRef {
        if let t = axStringAttr(win as! AXUIElement, kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !t.isEmpty {
            windowTitle = t
        }
    }

    if guardrails.matchesWindowTitle(windowTitle) != nil {
        return FocusedStatePayload(
            app: appName,
            bundleId: bundleId,
            pid: pid,
            windowTitle: nil,
            privacyBlocked: true,
            redacted: true,
            role: nil,
            title: nil,
            value: nil,
            valueLength: nil,
            valueTruncated: false,
            focusedElement: nil,
            durationMs: elapsedMs()
        )
    }

    var focusedRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focusedRef) != .success {
        let sysWide = AXUIElementCreateSystemWide()
        var sysFocused: CFTypeRef?
        if AXUIElementCopyAttributeValue(sysWide, kAXFocusedUIElementAttribute as CFString, &sysFocused) == .success,
           let sf = sysFocused {
            var focusPid: pid_t = 0
            if AXUIElementGetPid(sf as! AXUIElement, &focusPid) == .success, focusPid == pid {
                focusedRef = sf
            }
        }
    }

    guard let rawEl = focusedRef else {
        return FocusedStatePayload(
            app: appName,
            bundleId: bundleId,
            pid: pid,
            windowTitle: windowTitle,
            privacyBlocked: false,
            redacted: false,
            role: nil,
            title: nil,
            value: nil,
            valueLength: nil,
            valueTruncated: false,
            focusedElement: nil,
            durationMs: elapsedMs()
        )
    }

    let focusedEl = rawEl as! AXUIElement
    let role = axRoleName(focusedEl)
    let subrole = axStringAttr(focusedEl, kAXSubroleAttribute)
    if isSecureElement(focusedEl, role: role, subrole: subrole, guardrails: guardrails) {
        let elem = FocusedElementState(
            role: role,
            subrole: subrole,
            title: nil,
            value: nil,
            valueLength: nil,
            valueTruncated: false,
            redacted: true,
            isEditable: nil
        )
        return FocusedStatePayload(
            app: appName,
            bundleId: bundleId,
            pid: pid,
            windowTitle: windowTitle,
            privacyBlocked: false,
            redacted: true,
            role: role,
            title: nil,
            value: nil,
            valueLength: nil,
            valueTruncated: false,
            focusedElement: elem,
            durationMs: elapsedMs()
        )
    }

    var title: String? = nil
    for attr in [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute] {
        if let s = axStringAttr(focusedEl, attr)?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
            title = String(s.prefix(200))
            break
        }
    }

    let rawVal = axRawValueString(focusedEl)
    let valueLen = rawVal?.count
    let valueTruncated = (rawVal?.count ?? 0) > 300
    let truncatedVal = rawVal.map { String($0.prefix(300)) }
    let editable = elementSupportsSettableValue(focusedEl)

    let elem = FocusedElementState(
        role: role,
        subrole: subrole,
        title: title,
        value: truncatedVal,
        valueLength: valueLen,
        valueTruncated: valueTruncated,
        redacted: false,
        isEditable: editable
    )
    return FocusedStatePayload(
        app: appName,
        bundleId: bundleId,
        pid: pid,
        windowTitle: windowTitle,
        privacyBlocked: false,
        redacted: false,
        role: role,
        title: title,
        value: truncatedVal,
        valueLength: valueLen,
        valueTruncated: valueTruncated,
        focusedElement: elem,
        durationMs: elapsedMs()
    )
}

func performOpenUrl(_ rawUrl: String) -> (ok: Bool, url: String?, error: String?) {
    let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(), !scheme.isEmpty else {
        return (false, nil, "Invalid URL: '\(rawUrl)'")
    }
    guard scheme == "http" || scheme == "https" else {
        return (false, nil, "Blocked unsafe URL scheme '\(scheme)': only http and https are allowed")
    }
    guard let host = url.host, !host.isEmpty else {
        return (false, nil, "Invalid URL host: '\(rawUrl)'")
    }
    let opened = NSWorkspace.shared.open(url)
    if opened {
        return (true, url.absoluteString, nil)
    }
    return (false, url.absoluteString, "Failed to open URL: \(url.absoluteString)")
}

func runDaemon(fps: Int) {
    let systemWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(systemWide, 0.25)

    var activeGuardrails = DaemonGuardrails.empty
    var streamCache: AnyObject? = nil
    if #available(macOS 14.0, *) {
        let cache = ScreenStreamCache()
        cache.start(fps: fps, displayID: CGMainDisplayID())
        streamCache = cache
    }

    let readyLine = "{\"ready\":true,\"capture\":\"ScreenCaptureKit\",\"fps\":\(fps),\"bridgeVersion\":\"\(BridgeBuildMeta.version)\",\"sourceHash\":\"\(BridgeBuildMeta.sourceHash)\"}\n"
    FileHandle.standardOutput.write(Data(readyLine.utf8))

    while let line = readLine(strippingNewline: true) {
        guard !line.isEmpty,
              let data = line.data(using: .utf8),
              let req = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let op = req["op"] as? String else { continue }
        let reqId = req["id"] as? Int ?? 0

        var responseObj: [String: Any] = ["id": reqId, "ok": true]
        switch op {
        case "version":
            responseObj["bridgeVersion"] = BridgeBuildMeta.version
            responseObj["sourceHash"] = BridgeBuildMeta.sourceHash
            responseObj["capabilities"] = BridgeBuildMeta.capabilities
        case "permissions":
            responseObj["screenRecording"] = CGPreflightScreenCaptureAccess()
            responseObj["accessibility"] = AXIsProcessTrusted()
            responseObj["secureEventInput"] = IsSecureEventInputEnabled()
            responseObj["pid"] = Int(ProcessInfo.processInfo.processIdentifier)
        case "set-guardrails":
            let bundleIds = (req["blockedBundleIds"] as? [String])
                ?? (req["blockedBundleIds"] as? [Any])?.compactMap { $0 as? String }
                ?? []
            let appNames = (req["blockedAppNames"] as? [String])
                ?? (req["blockedAppNames"] as? [Any])?.compactMap { $0 as? String }
                ?? []
            let titlePatterns = (req["blockedTitlePatterns"] as? [String])
                ?? (req["blockedTitlePatterns"] as? [Any])?.compactMap { $0 as? String }
                ?? []
            activeGuardrails = DaemonGuardrails.from(
                blockedBundleIds: bundleIds,
                blockedAppNames: appNames,
                blockedTitlePatterns: titlePatterns
            )
        case "snapshot":
            let drawCursor = (req["cursor"] as? Bool) ?? true
            let maxEdge = (req["maxEdge"] as? Int) ?? (req["maxEdge"] as? Double).map { Int($0) } ?? 1280
            let quality = (req["quality"] as? Double) ?? (req["quality"] as? Int).map { Double($0) } ?? 0.55
            let somEnabled = (req["somEnabled"] as? Bool) ?? true
            let focusWindowCrop = (req["focusWindowCrop"] as? Bool) ?? true
            let includeThumbnail = (req["includeThumbnail"] as? Bool) ?? true
            let includeSecondaryDisplays = (req["includeSecondaryDisplays"] as? Bool) ?? false
            let skipAxElements = (req["skipAxElements"] as? Bool) ?? false
            let maxBase64Chars = (req["maxBase64Chars"] as? Int) ?? (req["maxBase64Chars"] as? Double).map { Int($0) }
            let displayTarget = (req["displayTarget"] as? String) ?? "active"
            let blockedApps: [String] = (req["blockedApps"] as? [String])
                ?? (req["blockedApps"] as? [Any])?.compactMap { $0 as? String }
                ?? []
            var requestedCropRegion: CropRegionInput? = nil
            if let cropDict = req["cropRegion"] as? [String: Any],
               let rx = (cropDict["x"] as? NSNumber)?.doubleValue,
               let ry = (cropDict["y"] as? NSNumber)?.doubleValue,
               let rw = (cropDict["width"] as? NSNumber)?.doubleValue,
               let rh = (cropDict["height"] as? NSNumber)?.doubleValue,
               rw > 0, rh > 0 {
                requestedCropRegion = CropRegionInput(
                    x: Int(rx.rounded()),
                    y: Int(ry.rounded()),
                    width: Int(rw.rounded()),
                    height: Int(rh.rounded()),
                    imageWidth: (cropDict["imageWidth"] as? NSNumber)?.intValue,
                    imageHeight: (cropDict["imageHeight"] as? NSNumber)?.intValue
                )
            }
            let snap = buildSnapshot(
                drawCursor: drawCursor,
                maxEdge: maxEdge,
                quality: quality,
                somEnabled: somEnabled,
                focusWindowCrop: focusWindowCrop,
                requestedCropRegion: requestedCropRegion,
                blockedApps: blockedApps,
                guardrails: activeGuardrails,
                includeThumbnail: includeThumbnail,
                includeSecondaryDisplays: includeSecondaryDisplays,
                includeAxElements: !skipAxElements,
                maxBase64Chars: maxBase64Chars,
                displayTarget: displayTarget,
                streamCache: streamCache
            )
            if let encoded = try? JSONEncoder().encode(snap),
               let dict = try? JSONSerialization.jsonObject(with: encoded) {
                responseObj["data"] = dict
            }
        case "live-frame":
            let drawCursor = (req["cursor"] as? Bool) ?? false
            let maxWidth = (req["maxWidth"] as? Int)
                ?? (req["maxWidth"] as? Double).map { Int($0) }
                ?? (req["maxEdge"] as? Int)
                ?? (req["maxEdge"] as? Double).map { Int($0) }
                ?? 1024
            let quality = (req["quality"] as? Double) ?? (req["quality"] as? Int).map { Double($0) } ?? 0.58
            let maxBase64Chars = (req["maxBase64Chars"] as? Int)
                ?? (req["maxBase64Chars"] as? Double).map { Int($0) }
                ?? 180_000
            let focusWindowCrop = (req["focusWindowCrop"] as? Bool) ?? true
            let includeThumbnail = (req["includeThumbnail"] as? Bool) ?? true
            let blockedApps: [String] = (req["blockedApps"] as? [String])
                ?? (req["blockedApps"] as? [Any])?.compactMap { $0 as? String }
                ?? []
            let snap = buildSnapshot(
                drawCursor: drawCursor,
                maxEdge: max(320, maxWidth),
                quality: quality,
                somEnabled: false,
                focusWindowCrop: focusWindowCrop,
                requestedCropRegion: nil,
                blockedApps: blockedApps,
                guardrails: activeGuardrails,
                includeThumbnail: includeThumbnail,
                includeSecondaryDisplays: false,
                includeAxElements: false,
                maxBase64Chars: max(24_000, maxBase64Chars),
                streamCache: streamCache
            )
            if let encoded = try? JSONEncoder().encode(snap),
               let dict = try? JSONSerialization.jsonObject(with: encoded) {
                responseObj["data"] = dict
            }
        case "focused-state":
            let blockedApps: [String] = (req["blockedApps"] as? [String])
                ?? (req["blockedApps"] as? [Any])?.compactMap { $0 as? String }
                ?? []
            let state = queryFocusedState(blockedApps: blockedApps, guardrails: activeGuardrails)
            if let encoded = try? JSONEncoder().encode(state),
               let dict = try? JSONSerialization.jsonObject(with: encoded) {
                responseObj["data"] = dict
            }
        case "move":
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                let x = (req["x"] as? Double) ?? 0
                let y = (req["y"] as? Double) ?? 0
                performMove(x: x, y: y)
            }
        case "click":
            let x = (req["x"] as? Double) ?? 0
            let y = (req["y"] as? Double) ?? 0
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails, points: [CGPoint(x: x, y: y)]) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                performClick(
                    x: x,
                    y: y,
                    button: (req["button"] as? String) ?? "left",
                    count: (req["count"] as? Int) ?? 1
                )
            }
        case "down":
            let x = (req["x"] as? Double) ?? 0
            let y = (req["y"] as? Double) ?? 0
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails, points: [CGPoint(x: x, y: y)]) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                performMouseButton(x: x, y: y, button: (req["button"] as? String) ?? "left", down: true)
            }
        case "up":
            let x = (req["x"] as? Double) ?? 0
            let y = (req["y"] as? Double) ?? 0
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails, points: [CGPoint(x: x, y: y)]) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                performMouseButton(x: x, y: y, button: (req["button"] as? String) ?? "left", down: false)
            }
        case "drag":
            let x1 = (req["x1"] as? Double) ?? 0
            let y1 = (req["y1"] as? Double) ?? 0
            let x2 = (req["x2"] as? Double) ?? 0
            let y2 = (req["y2"] as? Double) ?? 0
            if let blockedReason = checkInputPrivacyShield(
                guardrails: activeGuardrails,
                points: [CGPoint(x: x1, y: y1), CGPoint(x: x2, y: y2)]
            ) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                performDrag(x1: x1, y1: y1, x2: x2, y2: y2)
            }
        case "scroll":
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                let dy = Int32((req["dy"] as? Int) ?? 0)
                let dx = Int32((req["dx"] as? Int) ?? 0)
                performScroll(dy: dy, dx: dx)
            }
        case "type":
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails, checkFocusedSecure: true) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                postTextReliably((req["text"] as? String) ?? "", delayMs: (req["delayMs"] as? Int) ?? 8)
            }
        case "press":
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails, checkFocusedSecure: true) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                postChord((req["chord"] as? String) ?? "")
            }
        case "keydown":
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails, checkFocusedSecure: true) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                let key = (req["key"] as? String) ?? ""
                let res = performKeyEvent(key: key, down: true)
                if !res.ok {
                    responseObj["ok"] = false
                    responseObj["error"] = res.error ?? "keydown failed"
                }
            }
        case "keyup":
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                let key = (req["key"] as? String) ?? ""
                let res = performKeyEvent(key: key, down: false)
                if !res.ok {
                    responseObj["ok"] = false
                    responseObj["error"] = res.error ?? "keyup failed"
                }
            }
        case "release":
            // PERMANENTLY EXEMPT from Privacy Shield so held modifiers/mouse buttons can never get stuck.
            releaseAllInputs()
        case "open":
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                let appName = (req["app"] as? String) ?? ""
                let res = openAndActivateApp(appName, guardrails: activeGuardrails)
                if res.ok {
                    responseObj["data"] = [
                        "app": res.appName ?? appName,
                        "bundleId": res.bundleId ?? ""
                    ]
                } else {
                    responseObj["ok"] = false
                    if res.privacyBlocked {
                        responseObj["code"] = "PRIVACY_BLOCKED"
                        responseObj["fallbackNeeded"] = false
                    }
                    responseObj["error"] = res.error ?? "Failed to open '\(appName)'"
                }
            }
        case "ax-press":
            let x = (req["x"] as? NSNumber)?.doubleValue
            let y = (req["y"] as? NSNumber)?.doubleValue
            let role = req["role"] as? String
            let title = (req["title"] as? String) ?? (req["label"] as? String)
            let index = (req["index"] as? NSNumber)?.intValue
            let targetPid = ((req["targetPid"] as? NSNumber) ?? (req["pid"] as? NSNumber)).map { pid_t($0.int32Value) }
            let targetWindowId: CGWindowID? = {
                if let n = req["targetWindowId"] as? NSNumber { return n.uint32Value }
                if let s = req["targetWindowId"] as? String, let v = UInt32(s) { return v }
                if let n = req["windowId"] as? NSNumber { return n.uint32Value }
                if let s = req["windowId"] as? String, let v = UInt32(s) { return v }
                return nil
            }()
            let background = (req["background"] as? Bool) ?? false
            let includeMenuBar = (req["includeMenuBar"] as? Bool) ?? false
            let outcome = performAxPress(
                x: x,
                y: y,
                role: role,
                title: title,
                index: index,
                guardrails: activeGuardrails,
                targetPid: targetPid,
                targetWindowId: targetWindowId,
                background: background,
                includeMenuBar: includeMenuBar
            )
            responseObj["ok"] = outcome.ok
            responseObj["fallbackNeeded"] = outcome.fallbackNeeded
            if outcome.requiresForeground {
                responseObj["requiresForeground"] = true
            }
            if outcome.ok {
                responseObj["data"] = [
                    "method": outcome.method ?? "ax-press",
                    "role": outcome.role ?? "",
                    "title": outcome.title ?? ""
                ]
            } else {
                if let code = outcome.code, !code.isEmpty {
                    responseObj["code"] = code
                } else if outcome.requiresForeground {
                    responseObj["code"] = "REQUIRES_FOREGROUND"
                }
                responseObj["error"] = outcome.error ?? "ax-press failed"
            }
        case "ax-set-value":
            let text = (req["text"] as? String) ?? ""
            let x = (req["x"] as? NSNumber)?.doubleValue
            let y = (req["y"] as? NSNumber)?.doubleValue
            let role = req["role"] as? String
            let title = (req["title"] as? String) ?? (req["label"] as? String)
            let index = (req["index"] as? NSNumber)?.intValue
            let focus = (req["focus"] as? Bool) ?? true
            let submit = (req["submit"] as? Bool) ?? false
            let targetPid = ((req["targetPid"] as? NSNumber) ?? (req["pid"] as? NSNumber)).map { pid_t($0.int32Value) }
            let targetWindowId: CGWindowID? = {
                if let n = req["targetWindowId"] as? NSNumber { return n.uint32Value }
                if let s = req["targetWindowId"] as? String, let v = UInt32(s) { return v }
                if let n = req["windowId"] as? NSNumber { return n.uint32Value }
                if let s = req["windowId"] as? String, let v = UInt32(s) { return v }
                return nil
            }()
            let background = (req["background"] as? Bool) ?? false
            let outcome = performAxSetValue(
                text: text,
                x: x,
                y: y,
                role: role,
                title: title,
                index: index,
                focus: focus,
                submit: submit,
                guardrails: activeGuardrails,
                targetPid: targetPid,
                targetWindowId: targetWindowId,
                background: background
            )
            responseObj["ok"] = outcome.ok
            responseObj["fallbackNeeded"] = outcome.fallbackNeeded
            if outcome.requiresForeground {
                responseObj["requiresForeground"] = true
            }
            if outcome.ok {
                responseObj["data"] = [
                    "method": outcome.method ?? "ax-set-value",
                    "role": outcome.role ?? "",
                    "title": outcome.title ?? ""
                ]
            } else {
                if let code = outcome.code, !code.isEmpty {
                    responseObj["code"] = code
                } else if outcome.requiresForeground {
                    responseObj["code"] = "REQUIRES_FOREGROUND"
                }
                responseObj["error"] = outcome.error ?? "ax-set-value failed"
            }
        case "open-url":
            if let blockedReason = checkInputPrivacyShield(guardrails: activeGuardrails) {
                responseObj["ok"] = false
                responseObj["code"] = "PRIVACY_BLOCKED"
                responseObj["fallbackNeeded"] = false
                responseObj["error"] = blockedReason
            } else {
                let rawUrl = (req["url"] as? String) ?? ""
                let res = performOpenUrl(rawUrl)
                if res.ok {
                    responseObj["data"] = ["url": res.url ?? rawUrl]
                } else {
                    responseObj["ok"] = false
                    responseObj["error"] = res.error ?? "Failed to open URL"
                }
            }
        case "list-windows":
            let appFilter = req["app"] as? String
            let includeMinimized = (req["includeMinimized"] as? Bool) ?? true
            let includePrivacyBlocked = (req["includePrivacyBlocked"] as? Bool) ?? true
            let windows = listWindows(
                appFilter: appFilter,
                includeMinimized: includeMinimized,
                includePrivacyBlocked: includePrivacyBlocked,
                guardrails: activeGuardrails
            )
            if let encoded = try? JSONEncoder().encode(windows),
               let arr = try? JSONSerialization.jsonObject(with: encoded) {
                responseObj["data"] = ["windows": arr]
            } else {
                responseObj["data"] = ["windows": []]
            }
        case "window-snapshot":
            let targetPid = ((req["targetPid"] as? NSNumber) ?? (req["pid"] as? NSNumber)).map { pid_t($0.int32Value) }
            let targetWindowId: CGWindowID? = {
                if let n = req["targetWindowId"] as? NSNumber { return n.uint32Value }
                if let s = req["targetWindowId"] as? String, let v = UInt32(s) { return v }
                if let n = req["windowId"] as? NSNumber { return n.uint32Value }
                if let s = req["windowId"] as? String, let v = UInt32(s) { return v }
                return nil
            }()
            let maxEdge = (req["maxEdge"] as? NSNumber)?.intValue ?? 1280
            let quality = (req["quality"] as? NSNumber)?.doubleValue ?? 0.6
            let somEnabled = (req["somEnabled"] as? Bool) ?? true
            let includeThumbnail = (req["includeThumbnail"] as? Bool) ?? false
            let skipAxElements = (req["skipAxElements"] as? Bool) ?? false
            let includeMenuBar = (req["includeMenuBar"] as? Bool) ?? false
            let maxBase64Chars = (req["maxBase64Chars"] as? NSNumber)?.intValue ?? 1_200_000
            let timeoutSec = (req["timeoutSec"] as? NSNumber)?.doubleValue ?? 1.5
            let res = buildWindowSnapshot(
                windowId: targetWindowId,
                pid: targetPid,
                maxEdge: maxEdge,
                quality: quality,
                somEnabled: somEnabled,
                includeThumbnail: includeThumbnail,
                includeAxElements: !skipAxElements,
                includeMenuBar: includeMenuBar,
                maxBase64Chars: maxBase64Chars,
                timeoutSec: timeoutSec,
                guardrails: activeGuardrails
            )
            responseObj["ok"] = res.ok
            if let code = res.code {
                responseObj["code"] = code
            }
            if let err = res.error {
                responseObj["error"] = err
            }
            if let d = res.data {
                responseObj["data"] = d
            }
        case "post-key-to-pid":
            let targetPid = ((req["targetPid"] as? NSNumber) ?? (req["pid"] as? NSNumber)).map { pid_t($0.int32Value) }
            let targetWindowId: CGWindowID? = {
                if let n = req["targetWindowId"] as? NSNumber { return n.uint32Value }
                if let s = req["targetWindowId"] as? String, let v = UInt32(s) { return v }
                if let n = req["windowId"] as? NSNumber { return n.uint32Value }
                if let s = req["windowId"] as? String, let v = UInt32(s) { return v }
                return nil
            }()
            let key = (req["key"] as? String) ?? ""
            let modifiers: [String] = (req["modifiers"] as? [String])
                ?? (req["modifiers"] as? [Any])?.compactMap { $0 as? String }
                ?? []
            let res = postKeyToPid(
                pid: targetPid,
                windowId: targetWindowId,
                key: key,
                modifiers: modifiers,
                guardrails: activeGuardrails
            )
            responseObj["ok"] = res.ok
            if res.ok {
                responseObj["method"] = "post_to_pid"
                responseObj["background"] = true
            } else {
                responseObj["fallbackNeeded"] = false
                if res.requiresForeground { responseObj["requiresForeground"] = true }
                if res.privacyBlocked { responseObj["privacyBlocked"] = true }
                if let code = res.code { responseObj["code"] = code }
                responseObj["error"] = res.error ?? "post-key-to-pid failed"
            }
        case "post-text-to-pid":
            let targetPid = ((req["targetPid"] as? NSNumber) ?? (req["pid"] as? NSNumber)).map { pid_t($0.int32Value) }
            let targetWindowId: CGWindowID? = {
                if let n = req["targetWindowId"] as? NSNumber { return n.uint32Value }
                if let s = req["targetWindowId"] as? String, let v = UInt32(s) { return v }
                if let n = req["windowId"] as? NSNumber { return n.uint32Value }
                if let s = req["windowId"] as? String, let v = UInt32(s) { return v }
                return nil
            }()
            let text = (req["text"] as? String) ?? ""
            let res = postTextToPid(
                pid: targetPid,
                windowId: targetWindowId,
                text: text,
                guardrails: activeGuardrails
            )
            responseObj["ok"] = res.ok
            if res.ok {
                responseObj["method"] = "post_to_pid"
                responseObj["background"] = true
            } else {
                responseObj["fallbackNeeded"] = false
                if res.requiresForeground { responseObj["requiresForeground"] = true }
                if res.privacyBlocked { responseObj["privacyBlocked"] = true }
                if let code = res.code { responseObj["code"] = code }
                responseObj["error"] = res.error ?? "post-text-to-pid failed"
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
            fputs("Usage: opendive-mac-bridge <--version|permissions|daemon|snapshot|frontmost|focused-state|move|click|down|up|drag|scroll|type|press|keydown|keyup|release|open|ax-press|ax-set-value|open-url>\n", stderr)
            exit(1)
        }

        switch args[1] {
        case "--version", "version":
            let payload: [String: Any] = [
                "ok": true,
                "bridgeVersion": BridgeBuildMeta.version,
                "sourceHash": BridgeBuildMeta.sourceHash,
                "capabilities": BridgeBuildMeta.capabilities
            ]
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let str = String(data: data, encoding: .utf8) {
                print(str)
            }
        case "permissions":
            let payload: [String: Any] = [
                "ok": true,
                "screenRecording": CGPreflightScreenCaptureAccess(),
                "accessibility": AXIsProcessTrusted(),
                "secureEventInput": IsSecureEventInputEnabled(),
                "pid": Int(ProcessInfo.processInfo.processIdentifier)
            ]
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let str = String(data: data, encoding: .utf8) {
                print(str)
            }
        case "daemon":
            let fps = args.count >= 3 ? (Int(args[2]) ?? 20) : 20
            runDaemon(fps: fps)
        case "snapshot":
            var cliDisplayTarget = "active"
            if let eqArg = args.first(where: { $0.hasPrefix("--display-target=") }) {
                cliDisplayTarget = String(eqArg.dropFirst("--display-target=".count))
            } else if let idx = args.firstIndex(of: "--display-target"), idx + 1 < args.count {
                cliDisplayTarget = args[idx + 1]
            }
            let snap = buildSnapshot(
                drawCursor: args.contains("--cursor"),
                somEnabled: !args.contains("--no-som"),
                focusWindowCrop: !args.contains("--no-crop"),
                includeSecondaryDisplays: args.contains("--all-displays") || args.contains("--secondary-displays") || cliDisplayTarget.lowercased() == "all",
                displayTarget: cliDisplayTarget,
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
        case "focused-state":
            let state = queryFocusedState()
            if let data = try? JSONEncoder().encode(state),
               let str = String(data: data, encoding: .utf8) {
                print(str)
            }
        case "move":
            guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(2) }
            performMove(x: x, y: y)
        case "click":
            guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(2) }
            performClick(x: x, y: y, button: args.count >= 5 ? args[4] : "left", count: args.count >= 6 ? (Int(args[5]) ?? 1) : 1)
        case "down":
            guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(2) }
            performMouseButton(x: x, y: y, button: args.count >= 5 ? args[4] : "left", down: true)
        case "up":
            guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(2) }
            performMouseButton(x: x, y: y, button: args.count >= 5 ? args[4] : "left", down: false)
        case "drag":
            guard args.count >= 6,
                  let x1 = Double(args[2]), let y1 = Double(args[3]),
                  let x2 = Double(args[4]), let y2 = Double(args[5]) else { exit(2) }
            performDrag(x1: x1, y1: y1, x2: x2, y2: y2)
        case "scroll":
            guard args.count >= 3, let dy = Int32(args[2]) else { exit(2) }
            let dx: Int32 = args.count >= 4 ? (Int32(args[3]) ?? 0) : 0
            performScroll(dy: dy, dx: dx)
        case "type":
            guard args.count >= 3 else { exit(2) }
            postTextReliably(args[2], delayMs: args.count >= 4 ? (Int(args[3]) ?? 8) : 8)
        case "press":
            guard args.count >= 3 else { exit(2) }
            postChord(args[2])
        case "keydown":
            guard args.count >= 3 else { exit(2) }
            let res = performKeyEvent(key: args[2], down: true)
            if !res.ok {
                fputs("\(res.error ?? "keydown failed")\n", stderr)
                exit(1)
            }
        case "keyup":
            guard args.count >= 3 else { exit(2) }
            let res = performKeyEvent(key: args[2], down: false)
            if !res.ok {
                fputs("\(res.error ?? "keyup failed")\n", stderr)
                exit(1)
            }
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
        case "ax-press":
            let x = args.count >= 3 ? Double(args[2]) : nil
            let y = args.count >= 4 ? Double(args[3]) : nil
            let role = args.count >= 5 ? args[4] : nil
            let title = args.count >= 6 ? args[5] : nil
            let index = args.count >= 7 ? Int(args[6]) : nil
            let res = performAxPress(x: x, y: y, role: role, title: title, index: index)
            let out: [String: Any] = [
                "ok": res.ok,
                "fallbackNeeded": res.fallbackNeeded,
                "role": res.role ?? "",
                "title": res.title ?? "",
                "error": res.error ?? ""
            ]
            if let data = try? JSONSerialization.data(withJSONObject: out),
               let str = String(data: data, encoding: .utf8) {
                print(str)
            }
            if !res.ok { exit(1) }
        case "ax-set-value":
            guard args.count >= 3 else { exit(2) }
            let text = args[2]
            let submit = args.contains("--submit")
            let numericArgs = args.dropFirst(3).filter { $0 != "--submit" }
            let x = numericArgs.first.flatMap { Double($0) }
            let y = numericArgs.dropFirst().first.flatMap { Double($0) }
            let res = performAxSetValue(
                text: text,
                x: x,
                y: y,
                role: nil,
                title: nil,
                index: nil,
                focus: true,
                submit: submit
            )
            let out: [String: Any] = [
                "ok": res.ok,
                "fallbackNeeded": res.fallbackNeeded,
                "role": res.role ?? "",
                "title": res.title ?? "",
                "error": res.error ?? ""
            ]
            if let data = try? JSONSerialization.data(withJSONObject: out),
               let str = String(data: data, encoding: .utf8) {
                print(str)
            }
            if !res.ok { exit(1) }
        case "open-url":
            guard args.count >= 3 else { exit(2) }
            let res = performOpenUrl(args[2])
            if res.ok {
                let out: [String: String] = ["ok": "true", "url": res.url ?? args[2]]
                if let data = try? JSONSerialization.data(withJSONObject: out),
                   let str = String(data: data, encoding: .utf8) {
                    print(str)
                }
            } else {
                fputs("\(res.error ?? "Failed to open URL")\n", stderr)
                exit(1)
            }
        default:
            fputs("Unknown command: \(args[1])\n", stderr)
            exit(1)
        }
    }
}
