// OpenDiveMacApp.swift — 原生 macOS 独立菜单栏托管应用 + 全屏透明穿透叠加层 + 现代 Liquid Glass 悬浮指令条 + 实时双向语音 + 4 项隐私权限体检
// 连接本地 OpenDive 服务: ws://127.0.0.1:8765/realtime/od
//
// 核心体验与特性:
//   - LocalServerSupervisor: 启动探测 127.0.0.1:8765/api/health，若已运行则直接附着；
//     否则自动定位 dist-server/server/cli.js 与 node，注入 Magpie 与 PATH，托管启停与崩溃自拉起
//   - 原生菜单栏 (NSStatusItem): 服务状态 + 模型名、呼出指令条、打开 Web 控制台、重启/停止服务、
//     4 项隐私权限子菜单（点击直达系统设置）、开机自启 LaunchAgent、中英双语切换、持续语音模式
//   - Hardware-masked NSVisualEffectView + 独立透明外边距阴影层，在纯白/深色背景下四角完全通透、零白边
//   - Spotlight / Raycast 级极简设计：左侧 Blossom 状态光点 + 中间单行输入区 + 右侧 SF Symbols 克制图标
//   - 严格保护中文 IME 选词回车（hasMarkedText() 检查），绝不因输入法选词误触发发送
//   - 发送指令后立即让出键盘焦点并激活原前台应用，避免 OpenDive 抢占焦点或遮挡目标窗口
//   - 全局快捷键: Control+Space 呼出/隐藏并聚焦输入框，Esc 清标注，连按两次 Esc 急停

import Foundation
import AppKit
import AVFoundation
import Speech
import CoreGraphics
import ApplicationServices
import Carbon.HIToolbox
import Security
import CryptoKit

// MARK: - Live 状态顺序（跨 HTTP 交错响应与本地服务重启）

struct LiveStatusOrderState {
    private var instanceId: String?
    private var instanceStartedAt: Int64?
    private var generation: Int?
    private var revision: Int?
    private var retiredInstances: Set<String> = []
    private var stopBarrier = false
    private(set) var acceptedSnapshots = 0

    var activeInstanceId: String? { instanceId }
    var activeGeneration: Int? { generation }
    var hasStopBarrier: Bool { stopBarrier }

    mutating func beginStop() {
        stopBarrier = true
    }

    mutating func clearStopBarrier() {
        stopBarrier = false
    }

    mutating func accept(
        instanceId rawInstance: String?,
        instanceStartedAt incomingStartedAt: Int64?,
        generation incomingGeneration: Int?,
        revision incomingRevision: Int?,
        active: Bool
    ) -> Bool {
        let trimmed = rawInstance?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let instance = trimmed.isEmpty ? nil : trimmed
        if let instance = instance, retiredInstances.contains(instance) {
            return false
        }
        if stopBarrier && active {
            return false
        }

        let hasIncomingVersion =
            instance != nil || incomingStartedAt != nil
                || incomingGeneration != nil || incomingRevision != nil
        let hasCurrentVersion =
            instanceId != nil || instanceStartedAt != nil
                || generation != nil || revision != nil

        if !hasIncomingVersion {
            if hasCurrentVersion {
                return false
            }
        } else if let instance = instance, instanceId == nil {
            instanceId = instance
            instanceStartedAt = incomingStartedAt
            generation = incomingGeneration
            revision = incomingRevision
        } else if let instance = instance, let current = instanceId, instance != current {
            guard isDifferentInstanceNewer(incomingStartedAt) else {
                return false
            }
            retiredInstances.insert(current)
            instanceId = instance
            instanceStartedAt = incomingStartedAt
            generation = incomingGeneration
            revision = incomingRevision
        } else {
            if instance == instanceId,
               let incomingStartedAt = incomingStartedAt,
               instanceStartedAt == nil {
                instanceStartedAt = incomingStartedAt
            }
            if let inGen = incomingGeneration, let curGen = generation {
                if inGen < curGen {
                    return false
                }
                if inGen > curGen {
                    generation = inGen
                    revision = incomingRevision
                } else if let inRev = incomingRevision, let curRev = revision {
                    if inRev < curRev {
                        return false
                    }
                    if inRev > curRev {
                        revision = inRev
                    }
                } else if let inRev = incomingRevision {
                    revision = inRev
                }
            } else if let inRev = incomingRevision, let curRev = revision {
                if inRev < curRev {
                    return false
                }
                if inRev > curRev {
                    revision = inRev
                }
            } else if let inRev = incomingRevision, revision == nil {
                revision = inRev
            }
            if let inGen = incomingGeneration, generation == nil {
                generation = inGen
            }
            if let instance = instance, instanceId == nil {
                instanceId = instance
            }
        }

        if stopBarrier && !active {
            stopBarrier = false
        }
        acceptedSnapshots += 1
        return true
    }

    private func isDifferentInstanceNewer(_ incomingStartedAt: Int64?) -> Bool {
        if let incoming = incomingStartedAt, let current = instanceStartedAt {
            return incoming > current
        }
        if incomingStartedAt != nil {
            return true
        }
        if instanceStartedAt != nil {
            return false
        }
        return true
    }
}

struct LiveAudioSessionBinding: Equatable {
    let serverInstanceId: String
    let sessionGeneration: Int
}

extension LiveStatusOrderState {
    func acceptsAudioBinding(
        _ binding: LiveAudioSessionBinding?,
        isLiveActive: Bool,
        liveConnectionState: String
    ) -> Bool {
        guard let binding = binding else {
            return true
        }
        return isLiveActive
            && liveConnectionState != "error"
            && activeInstanceId == binding.serverInstanceId
            && activeGeneration == binding.sessionGeneration
    }
}

// MARK: - 本地直连 URLSession（显式绕过 HTTP_PROXY/HTTPS_PROXY 与系统代理）

func makeLoopbackURLSessionConfiguration(timeout: TimeInterval? = nil) -> URLSessionConfiguration {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.connectionProxyDictionary = [:]
    cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    cfg.urlCache = nil
    if let timeout = timeout {
        cfg.timeoutIntervalForRequest = timeout
        cfg.timeoutIntervalForResource = timeout
    }
    return cfg
}

let loopbackURLSession = URLSession(configuration: makeLoopbackURLSessionConfiguration())

// 系统网络 URLSession（保留系统代理配置，用于检查更新等外部 HTTPS 请求）
func makeSystemNetworkURLSession(timeout: TimeInterval = 5.0) -> URLSession {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    cfg.urlCache = nil
    cfg.timeoutIntervalForRequest = timeout
    cfg.timeoutIntervalForResource = timeout
    return URLSession(configuration: cfg)
}

let systemNetworkURLSession = makeSystemNetworkURLSession(timeout: 5.0)

// MARK: - 代码签名检测（识别 ad-hoc 签名以提示 TCC 授权重置）

enum AppCodeSignature {
    static let isAdhocSigned: Bool = {
        var code: SecCode?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let secCode = code else {
            return false
        }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(secCode, [], &staticCode) == errSecSuccess, let sCode = staticCode else {
            return false
        }
        var infoCF: CFDictionary?
        guard SecCodeCopySigningInformation(sCode, SecCSFlags(rawValue: kSecCSSigningInformation), &infoCF) == errSecSuccess,
              let info = infoCF as? [String: Any] else {
            return false
        }
        if let flags = info[kSecCodeInfoFlags as String] as? UInt32,
           (flags & SecCodeSignatureFlags.adhoc.rawValue) != 0 {
            return true
        }
        let team = info[kSecCodeInfoTeamIdentifier as String] as? String
        let certs = info[kSecCodeInfoCertificates as String] as? [Any]
        return (team == nil || team?.isEmpty == true) && (certs == nil || certs?.isEmpty == true)
    }()
}

// MARK: - 语言与本地化

enum AppLanguage: String {
    case zhCN = "zh-CN"
    case enUS = "en-US"

    static var current: AppLanguage {
        get {
            if let saved = UserDefaults.standard.string(forKey: "opendive.language")
                ?? UserDefaults.standard.string(forKey: "skydive.language"),
               let lang = AppLanguage(rawValue: saved) {
                return lang
            }
            return .zhCN
        }
        set {
            UserDefaults.standard.set(newValue.rawValue, forKey: "opendive.language")
        }
    }
}

func L(_ zh: String, _ en: String) -> String {
    return AppLanguage.current == .zhCN ? zh : en
}

// MARK: - 多主题配色体系（默认 Apple 瓷白浅色 / 深邃黑曜石 / 跟随系统）

enum AppTheme: String {
    case light
    case dark
    case system

    static var current: AppTheme {
        get {
            if let saved = UserDefaults.standard.string(forKey: "opendive.theme"),
               let t = AppTheme(rawValue: saved) {
                return t
            }
            return .light
        }
        set {
            UserDefaults.standard.set(newValue.rawValue, forKey: "opendive.theme")
        }
    }

    static func systemPrefersDark() -> Bool {
        if let app = NSApp {
            let match = app.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua])
            return match == .darkAqua
        }
        if let style = UserDefaults.standard.string(forKey: "AppleInterfaceStyle") {
            return style.caseInsensitiveCompare("Dark") == .orderedSame
        }
        return false
    }

    var resolvedDark: Bool {
        switch self {
        case .light:
            return false
        case .dark:
            return true
        case .system:
            return AppTheme.systemPrefersDark()
        }
    }

    var palette: NativeThemePalette {
        NativeThemePalette(isDark: resolvedDark)
    }
}

struct NativeThemePalette {
    let isDark: Bool

    var appearance: NSAppearance? {
        NSAppearance(named: isDark ? .darkAqua : .aqua)
    }

    var glassMaterial: NSVisualEffectView.Material {
        isDark ? .hudWindow : .popover
    }

    var composerTintCG: CGColor {
        isDark
            ? NSColor(srgbRed: 0.08, green: 0.09, blue: 0.12, alpha: 0.62).cgColor
            : NSColor(white: 1.0, alpha: 0.72).cgColor
    }

    var panelTintCG: CGColor {
        isDark
            ? NSColor(srgbRed: 0.07, green: 0.09, blue: 0.14, alpha: 0.80).cgColor
            : NSColor(srgbRed: 0.985, green: 0.99, blue: 1.0, alpha: 0.84).cgColor
    }

    var glassBorderCG: CGColor {
        isDark
            ? NSColor(white: 1.0, alpha: 0.18).cgColor
            : NSColor(srgbRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.10).cgColor
    }

    var dividerCG: CGColor {
        isDark
            ? NSColor(white: 1.0, alpha: 0.09).cgColor
            : NSColor(srgbRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.09).cgColor
    }

    var shadowOpacity: Float {
        isDark ? 0.36 : 0.14
    }

    var primaryText: NSColor {
        isDark ? .white : NSColor(srgbRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.96)
    }

    var secondaryText: NSColor {
        isDark
            ? NSColor(white: 1.0, alpha: 0.82)
            : NSColor(srgbRed: 0.24, green: 0.30, blue: 0.39, alpha: 0.92)
    }

    var mutedText: NSColor {
        isDark
            ? NSColor(white: 1.0, alpha: 0.56)
            : NSColor(srgbRed: 0.39, green: 0.45, blue: 0.55, alpha: 0.88)
    }

    var placeholderText: NSColor {
        isDark
            ? NSColor(white: 1.0, alpha: 0.45)
            : NSColor(srgbRed: 0.39, green: 0.45, blue: 0.55, alpha: 0.65)
    }

    var subtleBG: NSColor {
        isDark
            ? NSColor(white: 1.0, alpha: 0.08)
            : NSColor(srgbRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.06)
    }

    var subtleHoverBG: NSColor {
        isDark
            ? NSColor(white: 1.0, alpha: 0.17)
            : NSColor(srgbRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.12)
    }

    var subtleBorder: NSColor {
        isDark
            ? NSColor(white: 1.0, alpha: 0.16)
            : NSColor(srgbRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.12)
    }

    var accentColor: NSColor {
        isDark
            ? NSColor(srgbRed: 0.35, green: 0.82, blue: 1.0, alpha: 1.0)
            : NSColor(srgbRed: 0.15, green: 0.39, blue: 0.92, alpha: 1.0)
    }

    var accentSoftBG: NSColor {
        isDark
            ? NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.22)
            : NSColor(srgbRed: 0.15, green: 0.39, blue: 0.92, alpha: 0.12)
    }

    var accentSoftHoverBG: NSColor {
        isDark
            ? NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.38)
            : NSColor(srgbRed: 0.15, green: 0.39, blue: 0.92, alpha: 0.22)
    }

    var accentStrongBG: NSColor {
        isDark
            ? NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.94)
            : NSColor(srgbRed: 0.15, green: 0.39, blue: 0.92, alpha: 0.96)
    }

    var accentButtonLabel: NSColor {
        isDark ? NSColor(srgbRed: 0.04, green: 0.07, blue: 0.12, alpha: 1.0) : .white
    }

    var warnText: NSColor {
        isDark
            ? NSColor(srgbRed: 0.99, green: 0.83, blue: 0.38, alpha: 1.0)
            : NSColor(srgbRed: 0.71, green: 0.33, blue: 0.04, alpha: 1.0)
    }

    var dangerText: NSColor {
        isDark
            ? NSColor(srgbRed: 0.99, green: 0.65, blue: 0.70, alpha: 1.0)
            : NSColor(srgbRed: 0.75, green: 0.07, blue: 0.24, alpha: 1.0)
    }

    var successText: NSColor {
        isDark
            ? NSColor(srgbRed: 0.43, green: 0.96, blue: 0.75, alpha: 1.0)
            : NSColor(srgbRed: 0.02, green: 0.47, blue: 0.34, alpha: 1.0)
    }
}

// MARK: - 4 项 macOS 隐私权限检测与系统设置直达

enum MacPermissionKey: String, CaseIterable {
    case screenRecording
    case accessibility
    case microphone
    case speechRecognition

    var isCritical: Bool {
        switch self {
        case .screenRecording, .accessibility:
            return true
        case .microphone, .speechRecognition:
            return false
        }
    }

    var title: String {
        switch self {
        case .screenRecording: return L("屏幕录制", "Screen Recording")
        case .accessibility: return L("辅助功能", "Accessibility")
        case .microphone: return L("麦克风", "Microphone")
        case .speechRecognition: return L("语音识别", "Speech Recognition")
        }
    }

    var settingsURL: URL {
        switch self {
        case .screenRecording:
            return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")!
        case .accessibility:
            return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!
        case .microphone:
            return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")!
        case .speechRecognition:
            return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition")!
        }
    }
}

enum MacPermissionStatus: String {
    case granted
    case denied
    case notDetermined = "not_determined"
    case unknown
}

struct MacPermissionSnapshot {
    let statuses: [MacPermissionKey: MacPermissionStatus]

    var criticalMissing: [MacPermissionKey] {
        MacPermissionKey.allCases.filter { $0.isCritical && statuses[$0] != .granted }
    }

    var allGranted: Bool {
        MacPermissionKey.allCases.allSatisfy { statuses[$0] == .granted }
    }

    var grantedCount: Int {
        MacPermissionKey.allCases.filter { statuses[$0] == .granted }.count
    }

    static func collectCurrent() -> MacPermissionSnapshot {
        var result: [MacPermissionKey: MacPermissionStatus] = [:]

        // 1. Screen Recording
        result[.screenRecording] = CGPreflightScreenCaptureAccess() ? .granted : .denied

        // 2. Accessibility
        result[.accessibility] = AXIsProcessTrusted() ? .granted : .denied

        // 3. Microphone
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            result[.microphone] = .granted
        case .denied, .restricted:
            result[.microphone] = .denied
        case .notDetermined:
            result[.microphone] = .notDetermined
        @unknown default:
            result[.microphone] = .unknown
        }

        // 4. Speech Recognition
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized:
            result[.speechRecognition] = .granted
        case .denied, .restricted:
            result[.speechRecognition] = .denied
        case .notDetermined:
            result[.speechRecognition] = .notDetermined
        @unknown default:
            result[.speechRecognition] = .unknown
        }

        return MacPermissionSnapshot(statuses: result)
    }

    func openSettings(for key: MacPermissionKey, onRefreshed: (() -> Void)? = nil) {
        let status = statuses[key] ?? .unknown
        switch key {
        case .microphone where status == .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { granted in
                DispatchQueue.main.async {
                    onRefreshed?()
                    if !granted {
                        NSWorkspace.shared.open(key.settingsURL)
                    }
                }
            }
        case .speechRecognition where status == .notDetermined:
            SFSpeechRecognizer.requestAuthorization { auth in
                DispatchQueue.main.async {
                    onRefreshed?()
                    if auth != .authorized {
                        NSWorkspace.shared.open(key.settingsURL)
                    }
                }
            }
        case .accessibility:
            let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(opts)
            NSWorkspace.shared.open(key.settingsURL)
        case .screenRecording:
            _ = CGRequestScreenCaptureAccess()
            NSWorkspace.shared.open(key.settingsURL)
        default:
            NSWorkspace.shared.open(key.settingsURL)
        }
    }

    func postToServer(baseURL: URL) {
        let endpoint = baseURL.appendingPathComponent("api/permissions")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 2.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")

        var permDict: [String: String] = [:]
        for key in MacPermissionKey.allCases {
            permDict[key.rawValue] = (statuses[key] ?? .unknown).rawValue
        }

        let body: [String: Any] = [
            "source": "OpenDive.app",
            "bundleId": Bundle.main.bundleIdentifier ?? "oss.opendive.app",
            "reportedAt": Int(Date().timeIntervalSince1970 * 1000),
            "permissions": permDict
        ]

        guard let data = try? JSONSerialization.data(withJSONObject: body) else { return }
        req.httpBody = data
        loopbackURLSession.dataTask(with: req) { _, _, _ in }.resume()
    }
}

// MARK: - 开机自启 LaunchAgent 管理

final class LaunchAgentManager {
    static let label = "oss.opendive.app"
    static let legacyLabel = "oss.skydive.overlay"

    static var plistURL: URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home
            .appendingPathComponent("Library/LaunchAgents", isDirectory: true)
            .appendingPathComponent("\(label).plist")
    }

    static var legacyPlistURL: URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home
            .appendingPathComponent("Library/LaunchAgents", isDirectory: true)
            .appendingPathComponent("\(legacyLabel).plist")
    }

    static var isEnabled: Bool {
        FileManager.default.fileExists(atPath: plistURL.path)
    }

    static func toggle(repoRoot: String?) -> Bool {
        let fm = FileManager.default
        try? fm.removeItem(at: legacyPlistURL)
        if isEnabled {
            try? fm.removeItem(at: plistURL)
            return false
        }

        let dir = plistURL.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)

        let exePath = Bundle.main.executablePath
            ?? Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/OpenDive").path

        var plist: [String: Any] = [
            "Label": label,
            "ProgramArguments": [exePath],
            "RunAtLoad": true,
            "KeepAlive": false
        ]
        if let root = repoRoot, !root.isEmpty {
            let bundlePrefix = Bundle.main.bundleURL.standardizedFileURL.path
            let normalizedRoot = (root as NSString).standardizingPath
            if !normalizedRoot.hasPrefix(bundlePrefix) {
                plist["EnvironmentVariables"] = [
                    "OPENDIVE_ROOT": root
                ]
            }
        }

        if let data = try? PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0) {
            try? data.write(to: plistURL, options: .atomic)
            return true
        }
        return false
    }
}

// MARK: - 内建本地服务端托管器 (LocalServerSupervisor)

enum SupervisorState: Equatable {
    case starting
    case running(external: Bool)
    case stopped
}

final class LocalServerSupervisor {
    let port: Int
    let host: String
    var baseURL: URL { URL(string: "http://\(host):\(port)")! }

    private(set) var state: SupervisorState = .starting
    private(set) var discoveredRoot: String?
    private(set) var isBundledRuntime: Bool = false
    private(set) var modelDisplayName: String = "—"

    private var managedProcess: Process?
    private var logHandle: FileHandle?
    private var manualStop = false
    private var appTerminating = false
    private var consecutiveCrashes = 0
    private let maxCrashes = 5
    private var pendingRestartWork: DispatchWorkItem?
    private let queue = DispatchQueue(label: "oss.opendive.supervisor")

    var onStateChanged: ((SupervisorState) -> Void)?
    var onServerReady: (() -> Void)?
    var onModelNameChanged: ((String) -> Void)?
    var onStatusMessage: ((String) -> Void)?

    init(host: String = "127.0.0.1", port: Int = 8765) {
        self.host = host
        self.port = port
        if let resolved = Self.locateServerRoot() {
            self.discoveredRoot = resolved.root
            self.isBundledRuntime = resolved.isBundled
        } else {
            self.discoveredRoot = nil
            self.isBundledRuntime = false
        }
    }

    func start() {
        queue.async { [weak self] in
            guard let self = self else { return }
            self.manualStop = false
            self.pendingRestartWork?.cancel()
            self.pendingRestartWork = nil
            self.setState(.starting)

            if self.probeHealth(timeout: 0.6) {
                self.consecutiveCrashes = 0
                self.setState(.running(external: true))
                self.fetchModelFromHealth()
                self.notifyReady()
                return
            }

            self.launchManagedNodeServer()
        }
    }

    func stop() {
        queue.sync {
            self.manualStop = true
            self.pendingRestartWork?.cancel()
            self.pendingRestartWork = nil
            self.terminateManagedProcessSync()
            self.setState(.stopped)
        }
    }

    func restart() {
        queue.async { [weak self] in
            guard let self = self else { return }
            self.manualStop = true
            self.pendingRestartWork?.cancel()
            self.pendingRestartWork = nil
            self.terminateManagedProcessSync()

            self.manualStop = false
            self.consecutiveCrashes = 0
            self.setState(.starting)

            if self.probeHealth(timeout: 0.6) {
                self.setState(.running(external: true))
                self.fetchModelFromHealth()
                self.notifyReady()
                return
            }

            self.launchManagedNodeServer()
        }
    }

    func shutdownForQuit() {
        queue.sync {
            self.appTerminating = true
            self.manualStop = true
            self.pendingRestartWork?.cancel()
            self.pendingRestartWork = nil
            self.terminateManagedProcessSync()
        }
    }

    func markWebSocketConnected() {
        queue.async { [weak self] in
            self?.consecutiveCrashes = 0
        }
    }

    func updateModelName(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.modelDisplayName != trimmed {
                self.modelDisplayName = trimmed
                self.onModelNameChanged?(trimmed)
            }
        }
    }

    private func setState(_ newState: SupervisorState) {
        self.state = newState
        DispatchQueue.main.async { [weak self] in
            self?.onStateChanged?(newState)
        }
    }

    private func notifyReady() {
        DispatchQueue.main.async { [weak self] in
            self?.onServerReady?()
        }
    }

    private func emitStatus(_ msg: String) {
        DispatchQueue.main.async { [weak self] in
            self?.onStatusMessage?(msg)
        }
    }

    private func probeHealth(timeout: TimeInterval) -> Bool {
        let healthURL = baseURL.appendingPathComponent("api/health")
        var req = URLRequest(url: healthURL)
        req.timeoutInterval = timeout
        req.cachePolicy = .reloadIgnoringLocalCacheData

        let cfg = makeLoopbackURLSessionConfiguration(timeout: timeout)
        let session = URLSession(configuration: cfg)

        let sem = DispatchSemaphore(value: 0)
        var healthy = false
        session.dataTask(with: req) { data, resp, _ in
            if let http = resp as? HTTPURLResponse, http.statusCode == 200,
               let data = data,
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               (json["ok"] as? Bool) == true {
                healthy = true
            }
            sem.signal()
        }.resume()

        _ = sem.wait(timeout: .now() + timeout + 0.15)
        session.invalidateAndCancel()
        return healthy
    }

    private func fetchModelFromHealth() {
        let stateURL = baseURL.appendingPathComponent("api/state")
        var req = URLRequest(url: stateURL)
        req.timeoutInterval = 2.0
        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, _ in
            guard let self = self,
                  let http = resp as? HTTPURLResponse, http.statusCode == 200,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let settings = json["settings"] as? [String: Any],
                  let provider = settings["provider"] as? String else { return }
            self.updateModelName(provider)
        }.resume()
    }

    private func probeMagpieReachable() -> Bool {
        guard let url = URL(string: "http://127.0.0.1:3425/v1/models") else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = 0.45
        let cfg = makeLoopbackURLSessionConfiguration(timeout: 0.45)
        let session = URLSession(configuration: cfg)

        let sem = DispatchSemaphore(value: 0)
        var reachable = false
        session.dataTask(with: req) { _, resp, err in
            if err == nil && resp != nil {
                reachable = true
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 0.6)
        session.invalidateAndCancel()
        return reachable
    }

    private func launchManagedNodeServer() {
        let resolved: (root: String, isBundled: Bool)?
        if let existingRoot = discoveredRoot {
            let cliCheck = (existingRoot as NSString).appendingPathComponent("dist-server/server/cli.js")
            if FileManager.default.fileExists(atPath: cliCheck) {
                resolved = (existingRoot, isBundledRuntime)
            } else {
                resolved = Self.locateServerRoot()
            }
        } else {
            resolved = Self.locateServerRoot()
        }

        guard let serverTarget = resolved else {
            setState(.stopped)
            emitStatus(L(
                "未找到 OpenDive 服务端（包内 Contents/Resources/app 与仓库目录均缺少 dist-server/server/cli.js），请先运行 npm run build",
                "OpenDive server not found (missing dist-server/server/cli.js in app bundle or repo root). Run npm run build first."
            ))
            return
        }
        let root = serverTarget.root
        let bundled = serverTarget.isBundled
        discoveredRoot = root
        isBundledRuntime = bundled

        guard let nodeBin = Self.locateNodeBinary() else {
            setState(.stopped)
            emitStatus(L(
                "未找到 Node.js 可执行文件（包内 Contents/Helpers/node 与系统均缺失），请安装 Node 20+ 或配置 OPENDIVE_NODE_BIN",
                "Node.js binary not found in app bundle or system PATH. Install Node 20+ or set OPENDIVE_NODE_BIN."
            ))
            return
        }

        let cliPath = (root as NSString).appendingPathComponent("dist-server/server/cli.js")
        let staticPath = (root as NSString).appendingPathComponent("dist")
        guard FileManager.default.fileExists(atPath: cliPath) else {
            setState(.stopped)
            emitStatus(L(
                "未找到服务端构建产物 dist-server/server/cli.js，请先运行 npm run build",
                "Missing dist-server/server/cli.js. Please run npm run build first."
            ))
            return
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        var args = [cliPath, "serve", "--platform", "macos", "--port", "\(port)"]
        if FileManager.default.fileExists(atPath: staticPath) {
            args.append(contentsOf: ["--static", staticPath])
        }

        var workingDirPath = root
        var env = ProcessInfo.processInfo.environment
        let explicitDb = (env["OPENDIVE_DB"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !explicitDb.isEmpty {
            let dbDir = (explicitDb as NSString).deletingLastPathComponent
            if !dbDir.isEmpty {
                try? FileManager.default.createDirectory(atPath: dbDir, withIntermediateDirectories: true)
            }
            args.append(contentsOf: ["--db", explicitDb])
            if bundled {
                workingDirPath = dbDir.isEmpty ? NSHomeDirectory() : dbDir
            }
        } else if bundled {
            let dbPath = Self.resolveBundledDatabasePath()
            args.append(contentsOf: ["--db", dbPath])
            workingDirPath = (dbPath as NSString).deletingLastPathComponent
        }

        proc.arguments = args
        proc.currentDirectoryURL = URL(fileURLWithPath: workingDirPath)

        // 清洗从父终端/代理进程继承的失效 TMPDIR，避免 Node os.tmpdir() 触发 ENOENT
        let rawTmpDir = (env["TMPDIR"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var tmpIsDir = ObjCBool(false)
        let tmpDirValid = !rawTmpDir.isEmpty
            && !rawTmpDir.contains("/oacp-")
            && FileManager.default.fileExists(atPath: rawTmpDir, isDirectory: &tmpIsDir)
            && tmpIsDir.boolValue
            && FileManager.default.isWritableFile(atPath: rawTmpDir)
        if !tmpDirValid {
            env["TMPDIR"] = "/tmp"
        }
        let nodeDir = (nodeBin as NSString).deletingLastPathComponent
        let existingPath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        var pathParts = existingPath.split(separator: ":").map(String.init)
        for prefix in ["/opt/homebrew/bin", "/usr/local/bin", nodeDir].reversed() {
            if !pathParts.contains(prefix) {
                pathParts.insert(prefix, at: 0)
            }
        }
        env["PATH"] = pathParts.joined(separator: ":")

        if (env["OPENDIVE_APP_BUNDLE"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            env["OPENDIVE_APP_BUNDLE"] = Bundle.main.bundlePath
        }
        if (env["OPENDIVE_MAC_BRIDGE"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let helperBridge = Bundle.main.bundleURL
                .appendingPathComponent("Contents/Helpers/opendive-mac-bridge").path
            if FileManager.default.isExecutableFile(atPath: helperBridge) {
                env["OPENDIVE_MAC_BRIDGE"] = helperBridge
            }
        }
        if (env["OPENAI_BASE_URL"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            if probeMagpieReachable() {
                env["OPENAI_BASE_URL"] = "http://127.0.0.1:3425/v1"
                if (env["OPENAI_API_KEY"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    env["OPENAI_API_KEY"] = "magpie"
                }
            }
        }
        proc.environment = env

        let logPath = "/tmp/opendive.log"
        let fm = FileManager.default
        if !fm.fileExists(atPath: logPath) {
            fm.createFile(atPath: logPath, contents: nil)
        }
        if let fh = FileHandle(forWritingAtPath: logPath) {
            fh.seekToEndOfFile()
            let banner = "\n--- OpenDive starting local server at \(Date()) ---\n"
            if let d = banner.data(using: .utf8) {
                fh.write(d)
            }
            proc.standardOutput = fh
            proc.standardError = fh
            self.logHandle = fh
        }

        proc.terminationHandler = { [weak self] terminated in
            guard let self = self else { return }
            self.queue.async {
                if self.managedProcess === terminated {
                    self.managedProcess = nil
                }
                try? self.logHandle?.close()
                self.logHandle = nil

                if self.manualStop || self.appTerminating {
                    self.setState(.stopped)
                    return
                }

                self.consecutiveCrashes += 1
                if self.consecutiveCrashes > self.maxCrashes {
                    self.setState(.stopped)
                    self.emitStatus(L(
                        "本地服务连续异常退出超过 \(self.maxCrashes) 次，已停止（日志：/tmp/opendive.log）",
                        "Local server crashed \(self.maxCrashes)+ times; stopped (see /tmp/opendive.log)"
                    ))
                    return
                }

                let backoffSchedule: [TimeInterval] = [1.0, 2.0, 5.0]
                let delay = backoffSchedule[min(self.consecutiveCrashes - 1, backoffSchedule.count - 1)]
                self.setState(.starting)
                self.emitStatus(L(
                    "本地服务意外退出，\(Int(delay))s 后第 \(self.consecutiveCrashes) 次自动重启…",
                    "Local server exited unexpectedly; restarting (#\(self.consecutiveCrashes)) in \(Int(delay))s…"
                ))

                let work = DispatchWorkItem { [weak self] in
                    guard let self = self, !self.manualStop, !self.appTerminating else { return }
                    self.launchManagedNodeServer()
                }
                self.pendingRestartWork = work
                self.queue.asyncAfter(deadline: .now() + delay, execute: work)
            }
        }

        do {
            try proc.run()
            self.managedProcess = proc
        } catch {
            setState(.stopped)
            emitStatus(L(
                "启动本地 Node 服务失败：\(error.localizedDescription)",
                "Failed to launch Node server: \(error.localizedDescription)"
            ))
            return
        }

        // 轮询等待 /api/health 就绪
        var ready = false
        for _ in 0..<40 {
            if manualStop || appTerminating || !proc.isRunning {
                break
            }
            if probeHealth(timeout: 0.25) {
                ready = true
                break
            }
            Thread.sleep(forTimeInterval: 0.15)
        }

        if ready && proc.isRunning {
            consecutiveCrashes = 0
            setState(.running(external: false))
            fetchModelFromHealth()
            notifyReady()
        }
    }

    private func terminateManagedProcessSync() {
        guard let proc = managedProcess else { return }
        let pid = proc.processIdentifier
        if proc.isRunning && pid > 0 {
            // 先清理 Node 派生出的 opendive-mac-bridge 子进程
            let pkill = Process()
            pkill.executableURL = URL(fileURLWithPath: "/usr/bin/pkill")
            pkill.arguments = ["-TERM", "-P", "\(pid)"]
            try? pkill.run()
            pkill.waitUntilExit()

            proc.terminate()
            let deadline = Date().addingTimeInterval(1.5)
            while proc.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if proc.isRunning {
                _ = Darwin.kill(pid, SIGKILL)
            }
        }
        managedProcess = nil
        try? logHandle?.close()
        logHandle = nil
    }

    static func locateBundledAppRoot() -> String? {
        let fm = FileManager.default
        let bundledApp = Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/app").path
        let cli = (bundledApp as NSString).appendingPathComponent("dist-server/server/cli.js")
        return fm.fileExists(atPath: cli) ? bundledApp : nil
    }

    static func locateServerRoot() -> (root: String, isBundled: Bool)? {
        if let bundled = locateBundledAppRoot() {
            return (bundled, true)
        }
        if let repo = locateRepoRoot() {
            return (repo, false)
        }
        return nil
    }

    static func resolveBundledDatabasePath() -> String {
        let fm = FileManager.default
        let appSupportDir = fm.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/OpenDive").path
        try? fm.createDirectory(atPath: appSupportDir, withIntermediateDirectories: true)
        let dbPath = (appSupportDir as NSString).appendingPathComponent("state.json")

        if !fm.fileExists(atPath: dbPath) {
            var legacyCandidates: [String] = [
                (appSupportDir as NSString).appendingPathComponent(".opendive-state.json"),
                (appSupportDir as NSString).appendingPathComponent(".skydive-state.json"),
                fm.homeDirectoryForCurrentUser.appendingPathComponent(".opendive-state.json").path,
                fm.homeDirectoryForCurrentUser.appendingPathComponent(".skydive-state.json").path
            ]
            if let repoRoot = locateRepoRoot() {
                legacyCandidates.append((repoRoot as NSString).appendingPathComponent(".opendive-state.json"))
                legacyCandidates.append((repoRoot as NSString).appendingPathComponent(".skydive-state.json"))
            }
            for candidate in legacyCandidates where fm.fileExists(atPath: candidate) {
                if let attrs = try? fm.attributesOfItem(atPath: candidate),
                   let size = attrs[.size] as? NSNumber,
                   size.intValue > 2,
                   (try? fm.copyItem(atPath: candidate, toPath: dbPath)) != nil {
                    break
                }
            }
        }
        return dbPath
    }

    static func locateRepoRoot() -> String? {
        let fm = FileManager.default
        var candidates: [String] = []

        if let envRoot = ProcessInfo.processInfo.environment["OPENDIVE_ROOT"], !envRoot.isEmpty {
            candidates.append((envRoot as NSString).expandingTildeInPath)
        }
        if let legacyEnvRoot = ProcessInfo.processInfo.environment["SKYDIVE_ROOT"], !legacyEnvRoot.isEmpty {
            candidates.append((legacyEnvRoot as NSString).expandingTildeInPath)
        }

        // 从 Bundle.main.bundlePath 向上溯源最多 5 级（覆盖上溯 3 级及 build/ 目录 4 级）
        var current = Bundle.main.bundleURL.standardizedFileURL
        for _ in 0..<5 {
            current = current.deletingLastPathComponent()
            candidates.append(current.path)
        }

        for markerName in [".opendive-root", ".skydive-root"] {
            let markerFile = (fm.homeDirectoryForCurrentUser.path as NSString).appendingPathComponent(markerName)
            if let raw = try? String(contentsOfFile: markerFile, encoding: .utf8) {
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    candidates.append((trimmed as NSString).expandingTildeInPath)
                }
            }
        }

        candidates.append(fm.currentDirectoryPath)

        for candidate in candidates {
            let cli = (candidate as NSString).appendingPathComponent("dist-server/server/cli.js")
            if fm.fileExists(atPath: cli) {
                return candidate
            }
        }
        return nil
    }

    static func locateNodeBinary() -> String? {
        let fm = FileManager.default
        var candidates: [String] = []

        let bundledNode = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/node").path
        candidates.append(bundledNode)

        if let envNode = ProcessInfo.processInfo.environment["OPENDIVE_NODE_BIN"], !envNode.isEmpty {
            candidates.append(envNode)
        }
        if let legacyNode = ProcessInfo.processInfo.environment["SKYDIVE_NODE_BIN"], !legacyNode.isEmpty {
            candidates.append(legacyNode)
        }
        candidates.append("/opt/homebrew/bin/node")
        candidates.append("/usr/local/bin/node")

        let nvmDir = fm.homeDirectoryForCurrentUser.appendingPathComponent(".nvm/versions/node")
        if let versions = try? fm.contentsOfDirectory(atPath: nvmDir.path) {
            let sorted = versions.sorted { $0.compare($1, options: .numeric) == .orderedDescending }
            for v in sorted {
                candidates.append(nvmDir.appendingPathComponent("\(v)/bin/node").path)
            }
        }

        if let pathEnv = ProcessInfo.processInfo.environment["PATH"] {
            for dir in pathEnv.split(separator: ":") {
                candidates.append("\(dir)/node")
            }
        }

        for bin in candidates where fm.isExecutableFile(atPath: bin) {
            return bin
        }
        return nil
    }
}

// MARK: - 协议数据结构

struct OverlayPoint: Decodable, Equatable {
    let x: Double
    let y: Double
}

struct OverlayStroke: Decodable, Equatable {
    let id: String
    let tool: String
    let color: String
    let width: Double
    let points: [OverlayPoint]
    let speed: Double?
    let createdAt: Double?
}

struct OverlayAnnotation: Decodable, Equatable {
    let id: String
    let x: Double
    let y: Double
    let text: String
    let color: String
    let size: Double
}

struct OverlayConfirm: Decodable, Equatable {
    let id: String?
    let x: Double?
    let y: Double?
    let durationMs: Double?
    let timeoutMs: Double?
    let confirmMs: Double?
    let startedAt: Double?
    let reason: String?
    let commandRaw: String?

    var effectiveDurationMs: Double {
        max(500, durationMs ?? timeoutMs ?? confirmMs ?? 5000)
    }

    var effectiveReason: String {
        let r = (reason ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return r.isEmpty ? "Confirm action" : r
    }
}

struct OverlayPayload: Decodable {
    let strokes: [OverlayStroke]
    let annotations: [OverlayAnnotation]
    let pendingConfirm: OverlayConfirm?
    let label: String
    let launcherState: String
    let paused: Bool?
    let step: Int?
    let maxSteps: Int?
    let stepLabel: String?
}

struct SnapshotElementLight: Decodable {
    let id: Int
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct SnapshotDimensionsLight: Decodable {
    let width: Double
    let height: Double
}

struct SnapshotLight: Decodable {
    let dimensions: SnapshotDimensionsLight?
    let displayId: UInt32?
    let cursor: OverlayPoint?
    let elements: [SnapshotElementLight]?
}

struct SemanticVersion: Comparable {
    let major: Int
    let minor: Int
    let patch: Int
    let prerelease: String?

    init?(_ raw: String) {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("v") || s.hasPrefix("V") {
            s = String(s.dropFirst())
        }
        if let plusIdx = s.firstIndex(of: "+") {
            s = String(s[..<plusIdx])
        }
        var pre: String?
        if let dashIdx = s.firstIndex(of: "-") {
            let tail = String(s[s.index(after: dashIdx)...])
            if !tail.isEmpty { pre = tail }
            s = String(s[..<dashIdx])
        }
        let parts = s.split(separator: ".").map(String.init)
        guard !parts.isEmpty, let maj = Int(parts[0]) else { return nil }
        let minVal = parts.count > 1 ? (Int(parts[1]) ?? 0) : 0
        let patVal = parts.count > 2 ? (Int(parts[2]) ?? 0) : 0
        self.major = maj
        self.minor = minVal
        self.patch = patVal
        self.prerelease = pre
    }

    var displayString: String {
        if let pre = prerelease, !pre.isEmpty {
            return "\(major).\(minor).\(patch)-\(pre)"
        }
        return "\(major).\(minor).\(patch)"
    }

    static func < (lhs: SemanticVersion, rhs: SemanticVersion) -> Bool {
        if lhs.major != rhs.major { return lhs.major < rhs.major }
        if lhs.minor != rhs.minor { return lhs.minor < rhs.minor }
        if lhs.patch != rhs.patch { return lhs.patch < rhs.patch }
        switch (lhs.prerelease, rhs.prerelease) {
        case (nil, nil): return false
        case (.some, nil): return true
        case (nil, .some): return false
        case (.some(let a), .some(let b)):
            return a.compare(b, options: .numeric) == .orderedAscending
        }
    }
}

struct GitHubReleaseAsset: Decodable {
    let name: String
    let browser_download_url: String
    let size: Int64?
    let content_type: String?
}

struct GitHubReleaseInfo: Decodable {
    let tag_name: String
    let name: String?
    let html_url: String?
    let body: String?
    let assets: [GitHubReleaseAsset]?
}

struct ProviderModelItem: Decodable, Equatable {
    let spec: String
    let label: String
    let modelId: String?
    let ownedBy: String?
    let configured: Bool?
    let supportsVision: Bool?
}

struct ProviderSourceItem: Decodable, Equatable {
    let id: String
    let label: String
    let status: String
    let statusDetail: String
    let models: [ProviderModelItem]
}

struct ProviderCatalogResponse: Decodable, Equatable {
    let sources: [ProviderSourceItem]
    let models: [ProviderModelItem]
    let totalModels: Int?
    let magpieReachable: Bool?
}

func colorFromHex(_ raw: String, alpha: CGFloat = 1.0) -> NSColor {
    let named: [String: String] = [
        "red": "#f43f5e", "blue": "#38bdf8", "green": "#10b981",
        "yellow": "#fde047", "orange": "#f59e0b", "purple": "#a855f7",
        "pink": "#ec4899", "cyan": "#22d3ee", "white": "#ffffff"
    ]
    var hex = (named[raw.lowercased()] ?? raw).trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    if hex.count == 3 {
        hex = hex.map { "\($0)\($0)" }.joined()
    }
    var val: UInt64 = 0
    Scanner(string: hex).scanHexInt64(&val)
    let r = CGFloat((val >> 16) & 0xFF) / 255.0
    let g = CGFloat((val >> 8) & 0xFF) / 255.0
    let b = CGFloat(val & 0xFF) / 255.0
    return NSColor(srgbRed: r, green: g, blue: b, alpha: alpha)
}

func makeRoundedMaskImage(cornerRadius: CGFloat) -> NSImage {
    let edge = cornerRadius * 2 + 2
    let size = NSSize(width: edge, height: edge)
    let img = NSImage(size: size, flipped: false) { rect in
        NSColor.black.setFill()
        NSBezierPath(roundedRect: rect, xRadius: cornerRadius, yRadius: cornerRadius).fill()
        return true
    }
    img.capInsets = NSEdgeInsets(top: cornerRadius, left: cornerRadius, bottom: cornerRadius, right: cornerRadius)
    img.resizingMode = .stretch
    return img
}

// MARK: - 支持按需聚焦的无边框透明面板 + 剪贴板快捷键输入框

final class FocusableGlassPanel: NSPanel {
    var onRequestFocus: (() -> Void)?
    var interactiveInputFrameProvider: (() -> NSRect)?
    weak var inputField: NSTextField?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown || event.type == .rightMouseDown {
            let pt = event.locationInWindow
            if let hitRect = interactiveInputFrameProvider?(), hitRect.contains(pt) {
                onRequestFocus?()
            }
        }
        super.sendEvent(event)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if let input = inputField, input.performKeyEquivalent(with: event) {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

final class ComposerTextField: NSTextField {
    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok, let editor = currentEditor() as? NSTextView {
            editor.isRichText = false
            editor.importsGraphics = false
            editor.allowsUndo = true
        }
        return ok
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.type == .keyDown else {
            return super.performKeyEquivalent(with: event)
        }
        let editor = (currentEditor() as? NSTextView)
            ?? ((window?.firstResponder as? NSTextView).flatMap { $0.delegate === self ? $0 : nil })
        guard let editor = editor else {
            return super.performKeyEquivalent(with: event)
        }
        // 中文等 IME 处于组词阶段时绝不抢占按键
        if editor.hasMarkedText() {
            return super.performKeyEquivalent(with: event)
        }
        if !editor.allowsUndo {
            editor.allowsUndo = true
        }

        let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let key = event.charactersIgnoringModifiers?.lowercased() ?? ""

        if mods == [.command] {
            switch key {
            case "c":
                if !NSApp.sendAction(#selector(NSText.copy(_:)), to: editor, from: self) {
                    editor.copy(nil)
                }
                return true
            case "v":
                // 纯文本粘贴优先，确保换行或富文本源粘入单行指令框时不会失真
                if editor.responds(to: #selector(NSTextView.pasteAsPlainText(_:))) {
                    editor.pasteAsPlainText(nil)
                } else {
                    editor.paste(nil)
                }
                return true
            case "x":
                if !NSApp.sendAction(#selector(NSText.cut(_:)), to: editor, from: self) {
                    editor.cut(nil)
                }
                return true
            case "a":
                if !NSApp.sendAction(#selector(NSText.selectAll(_:)), to: editor, from: self) {
                    editor.selectAll(nil)
                }
                return true
            case "z":
                if let um = editor.undoManager, um.canUndo {
                    um.undo()
                } else {
                    _ = NSApp.sendAction(Selector(("undo:")), to: editor, from: self)
                }
                return true
            default:
                break
            }
        } else if mods == [.command, .shift], key == "z" {
            if let um = editor.undoManager, um.canRedo {
                um.redo()
            } else {
                _ = NSApp.sendAction(Selector(("redo:")), to: editor, from: self)
            }
            return true
        }

        return super.performKeyEquivalent(with: event)
    }
}

// MARK: - 左侧 Blossom 状态光点视图

final class BlossomOrbView: NSView {
    enum OrbState {
        case idle
        case listening
        case working
        case live
        case disconnected
    }

    var state: OrbState = .disconnected {
        didSet {
            if oldValue != state {
                updateAnimations()
            }
        }
    }

    private let glowLayer = CALayer()
    private let ringLayer = CAShapeLayer()
    private let petalsLayer = CALayer()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        setupLayers()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func setupLayers() {
        guard let root = layer else { return }
        let center = CGPoint(x: bounds.midX, y: bounds.midY)

        glowLayer.bounds = CGRect(x: 0, y: 0, width: 22, height: 22)
        glowLayer.position = center
        glowLayer.cornerRadius = 11
        root.addSublayer(glowLayer)

        ringLayer.bounds = CGRect(x: 0, y: 0, width: 20, height: 20)
        ringLayer.position = center
        ringLayer.path = CGPath(ellipseIn: CGRect(x: 1, y: 1, width: 18, height: 18), transform: nil)
        ringLayer.fillColor = NSColor.clear.cgColor
        ringLayer.lineWidth = 1.4
        root.addSublayer(ringLayer)

        petalsLayer.bounds = CGRect(x: 0, y: 0, width: 14, height: 14)
        petalsLayer.position = center
        for i in 0..<4 {
            let petal = CALayer()
            petal.bounds = CGRect(x: 0, y: 0, width: 5.5, height: 5.5)
            petal.cornerRadius = 2.75
            let angle = CGFloat(i) * (.pi / 2.0) + (.pi / 4.0)
            petal.position = CGPoint(x: 7 + cos(angle) * 3.1, y: 7 + sin(angle) * 3.1)
            petal.backgroundColor = NSColor.white.withAlphaComponent(0.92).cgColor
            petalsLayer.addSublayer(petal)
        }
        let core = CALayer()
        core.bounds = CGRect(x: 0, y: 0, width: 4.5, height: 4.5)
        core.position = CGPoint(x: 7, y: 7)
        core.cornerRadius = 2.25
        core.backgroundColor = NSColor.white.cgColor
        petalsLayer.addSublayer(core)

        root.addSublayer(petalsLayer)
        updateAnimations()
    }

    override func layout() {
        super.layout()
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        glowLayer.position = center
        ringLayer.position = center
        petalsLayer.position = center
        CATransaction.commit()
    }

    private func updateAnimations() {
        petalsLayer.removeAllAnimations()
        ringLayer.removeAllAnimations()
        glowLayer.removeAllAnimations()

        switch state {
        case .idle:
            glowLayer.backgroundColor = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.20).cgColor
            ringLayer.strokeColor = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.52).cgColor
            setPetalColors(NSColor(srgbRed: 0.48, green: 0.85, blue: 1.0, alpha: 0.95))
        case .listening:
            glowLayer.backgroundColor = NSColor(srgbRed: 0.06, green: 0.73, blue: 0.51, alpha: 0.28).cgColor
            ringLayer.strokeColor = NSColor(srgbRed: 0.20, green: 0.83, blue: 0.60, alpha: 0.85).cgColor
            setPetalColors(NSColor(srgbRed: 0.43, green: 0.96, blue: 0.75, alpha: 1.0))

            let pulse = CABasicAnimation(keyPath: "transform.scale")
            pulse.fromValue = 0.90
            pulse.toValue = 1.24
            pulse.duration = 0.75
            pulse.autoreverses = true
            pulse.repeatCount = .infinity
            pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            ringLayer.add(pulse, forKey: "pulse")
        case .working:
            glowLayer.backgroundColor = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.34).cgColor
            ringLayer.strokeColor = NSColor(srgbRed: 0.51, green: 0.55, blue: 0.97, alpha: 0.85).cgColor
            setPetalColors(NSColor(srgbRed: 0.38, green: 0.82, blue: 1.0, alpha: 1.0))

            let spin = CABasicAnimation(keyPath: "transform.rotation.z")
            spin.fromValue = 0
            spin.toValue = Double.pi * 2
            spin.duration = 2.6
            spin.repeatCount = .infinity
            petalsLayer.add(spin, forKey: "spin")

            let breathe = CABasicAnimation(keyPath: "opacity")
            breathe.fromValue = 0.55
            breathe.toValue = 1.0
            breathe.duration = 0.85
            breathe.autoreverses = true
            breathe.repeatCount = .infinity
            glowLayer.add(breathe, forKey: "breathe")
        case .live:
            glowLayer.backgroundColor = NSColor(srgbRed: 0.18, green: 0.62, blue: 1.0, alpha: 0.34).cgColor
            ringLayer.strokeColor = NSColor(srgbRed: 0.96, green: 0.28, blue: 0.38, alpha: 0.86).cgColor
            setPetalColors(NSColor(srgbRed: 0.38, green: 0.82, blue: 1.0, alpha: 1.0))

            let pulse = CABasicAnimation(keyPath: "transform.scale")
            pulse.fromValue = 0.92
            pulse.toValue = 1.24
            pulse.duration = 0.90
            pulse.autoreverses = true
            pulse.repeatCount = .infinity
            pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            ringLayer.add(pulse, forKey: "livePulse")

            let breathe = CABasicAnimation(keyPath: "opacity")
            breathe.fromValue = 0.45
            breathe.toValue = 1.0
            breathe.duration = 0.90
            breathe.autoreverses = true
            breathe.repeatCount = .infinity
            glowLayer.add(breathe, forKey: "liveBreathe")
        case .disconnected:
            glowLayer.backgroundColor = NSColor(white: 1.0, alpha: 0.08).cgColor
            ringLayer.strokeColor = NSColor(white: 1.0, alpha: 0.22).cgColor
            setPetalColors(NSColor(white: 0.75, alpha: 0.75))
        }
    }

    private func setPetalColors(_ color: NSColor) {
        for sub in petalsLayer.sublayers ?? [] {
            sub.backgroundColor = color.cgColor
        }
    }
}

// MARK: - 原生渐变呼吸光球（LiveGradientOrbView）

final class LiveGradientOrbView: NSView {
    enum Mood {
        case watching
        case listening
        case speaking
        case executing
    }

    private let glowLayer = CALayer()
    private let gradientLayer = CAGradientLayer()
    private let specularLayer = CALayer()
    private var currentMood: Mood = .watching

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        setupLayers()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func setupLayers() {
        guard let root = layer else { return }
        root.masksToBounds = false

        glowLayer.masksToBounds = false
        root.addSublayer(glowLayer)

        gradientLayer.startPoint = CGPoint(x: 0.15, y: 0.9)
        gradientLayer.endPoint = CGPoint(x: 0.85, y: 0.1)
        gradientLayer.borderWidth = 0.65
        gradientLayer.borderColor = NSColor(white: 1.0, alpha: 0.38).cgColor
        gradientLayer.masksToBounds = true
        root.addSublayer(gradientLayer)

        specularLayer.backgroundColor = NSColor(white: 1.0, alpha: 0.48).cgColor
        gradientLayer.addSublayer(specularLayer)

        update(mood: .watching, pulsePhase: 0)
    }

    override func layout() {
        super.layout()
        let side = max(4, min(bounds.width, bounds.height))
        let orbFrame = CGRect(
            x: (bounds.width - side) * 0.5,
            y: (bounds.height - side) * 0.5,
            width: side,
            height: side
        )
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        glowLayer.frame = orbFrame
        glowLayer.cornerRadius = side * 0.5
        gradientLayer.frame = orbFrame
        gradientLayer.cornerRadius = side * 0.5
        let specSize = max(2.5, side * 0.30)
        specularLayer.frame = CGRect(
            x: side * 0.20,
            y: side * 0.54,
            width: specSize,
            height: specSize
        )
        specularLayer.cornerRadius = specSize * 0.5
        CATransaction.commit()
    }

    func update(mood: Mood, pulsePhase: Int) {
        currentMood = mood
        let wave = 0.5 - 0.5 * cos(Double(pulsePhase) * (.pi / 6.0))
        let colors: [CGColor]
        let glowColor: NSColor
        switch mood {
        case .listening:
            colors = [
                NSColor(srgbRed: 0.10, green: 0.85, blue: 0.60, alpha: 1.0).cgColor,
                NSColor(srgbRed: 0.04, green: 0.68, blue: 0.72, alpha: 1.0).cgColor
            ]
            glowColor = NSColor(srgbRed: 0.08, green: 0.80, blue: 0.58, alpha: 1.0)
        case .speaking:
            colors = [
                NSColor(srgbRed: 0.68, green: 0.40, blue: 0.99, alpha: 1.0).cgColor,
                NSColor(srgbRed: 0.24, green: 0.76, blue: 0.98, alpha: 1.0).cgColor
            ]
            glowColor = NSColor(srgbRed: 0.66, green: 0.38, blue: 0.98, alpha: 1.0)
        case .executing:
            colors = [
                NSColor(srgbRed: 0.98, green: 0.68, blue: 0.16, alpha: 1.0).cgColor,
                NSColor(srgbRed: 0.95, green: 0.42, blue: 0.12, alpha: 1.0).cgColor
            ]
            glowColor = NSColor(srgbRed: 0.98, green: 0.62, blue: 0.10, alpha: 1.0)
        case .watching:
            colors = [
                NSColor(srgbRed: 0.26, green: 0.82, blue: 0.99, alpha: 1.0).cgColor,
                NSColor(srgbRed: 0.28, green: 0.48, blue: 0.98, alpha: 1.0).cgColor
            ]
            glowColor = NSColor(srgbRed: 0.24, green: 0.74, blue: 0.98, alpha: 1.0)
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        gradientLayer.colors = colors
        glowLayer.backgroundColor = glowColor.withAlphaComponent(0.32 + 0.18 * wave).cgColor
        glowLayer.shadowColor = glowColor.cgColor
        glowLayer.shadowOpacity = Float(0.50 + 0.36 * wave)
        glowLayer.shadowRadius = CGFloat(3.5 + 3.0 * wave)
        glowLayer.shadowOffset = .zero
        let scale = CGFloat(0.96 + 0.08 * wave)
        gradientLayer.transform = CATransform3DMakeScale(scale, scale, 1.0)
        CATransaction.commit()
    }
}

// MARK: - 极简悬停圆形图标按钮

final class GlassIconButton: NSButton {
    var restBackgroundColor: NSColor = .clear {
        didSet { updateAppearance() }
    }
    var hoverBackgroundColor: NSColor = NSColor(white: 1.0, alpha: 0.13) {
        didSet { updateAppearance() }
    }
    var borderWidthValue: CGFloat = 0 {
        didSet { layer?.borderWidth = borderWidthValue }
    }
    var restBorderColor: NSColor = .clear {
        didSet { updateAppearance() }
    }
    var hoverBorderColor: NSColor = .clear {
        didSet { updateAppearance() }
    }
    var cornerRadiusValue: CGFloat = 14 {
        didSet { layer?.cornerRadius = cornerRadiusValue }
    }
    private var isHovered = false
    private var tracking: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isBordered = false
        bezelStyle = .regularSquare
        imagePosition = .imageOnly
        wantsLayer = true
        layer?.cornerRadius = cornerRadiusValue
        layer?.masksToBounds = true
        setButtonType(.momentaryChange)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        updateAppearance()
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        updateAppearance()
    }

    func updateAppearance() {
        let bg = isHovered ? hoverBackgroundColor : restBackgroundColor
        layer?.backgroundColor = bg.cgColor
        if borderWidthValue > 0 {
            let border = (isHovered && hoverBorderColor != .clear) ? hoverBorderColor : restBorderColor
            layer?.borderColor = border.cgColor
        } else {
            layer?.borderColor = nil
        }
    }

    func setSymbol(_ name: String, pointSize: CGFloat, weight: NSFont.Weight = .medium, tint: NSColor) {
        self.title = ""
        self.imagePosition = .imageOnly
        let cfg = NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)
        if let img = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(cfg) {
            img.isTemplate = true
            self.image = img
            self.contentTintColor = tint
        }
    }

    func setSymbolAndTitle(
        _ name: String,
        title text: String,
        pointSize: CGFloat,
        weight: NSFont.Weight = .medium,
        tint: NSColor
    ) {
        self.imagePosition = .imageLeading
        self.imageHugsTitle = true
        let cfg = NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)
        if let img = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(cfg) {
            img.isTemplate = true
            self.image = img
            self.contentTintColor = tint
        }
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 11.0, weight: .medium),
            .foregroundColor: tint
        ]
        self.attributedTitle = NSAttributedString(string: text, attributes: attrs)
    }
}

/// 极简胶囊操作按钮（用于 Live 打断/停止与浮窗快捷控制）
final class LiveCapsuleActionButton: NSButton {
    var restBackgroundColor: NSColor = NSColor(white: 1.0, alpha: 0.12) {
        didSet { updateAppearance() }
    }
    var hoverBackgroundColor: NSColor = NSColor(white: 1.0, alpha: 0.22) {
        didSet { updateAppearance() }
    }
    var cornerRadiusValue: CGFloat = 11 {
        didSet { layer?.cornerRadius = cornerRadiusValue }
    }
    private var isHovered = false
    private var tracking: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isBordered = false
        bezelStyle = .regularSquare
        imagePosition = .noImage
        wantsLayer = true
        layer?.cornerRadius = cornerRadiusValue
        layer?.masksToBounds = true
        setButtonType(.momentaryChange)
        font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        updateAppearance()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        updateAppearance()
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        updateAppearance()
    }

    func setStyledTitle(_ text: String, textColor: NSColor = .white) {
        attributedTitle = NSAttributedString(
            string: text,
            attributes: [
                .font: NSFont.systemFont(ofSize: 11.5, weight: .semibold),
                .foregroundColor: textColor
            ]
        )
    }

    func updateAppearance() {
        let bg = isHovered ? hoverBackgroundColor : restBackgroundColor
        layer?.backgroundColor = bg.cgColor
    }
}

// MARK: - 坐标系与 HUD 几何工具

enum HUDGeometry {
    static func activeTargetScreen() -> NSScreen? {
        let screens = NSScreen.screens
        let mouseLoc = NSEvent.mouseLocation
        if let exact = screens.first(where: { $0.frame.contains(mouseLoc) }) {
            return exact
        }
        if let edge = screens.first(where: { $0.frame.insetBy(dx: -2, dy: -2).contains(mouseLoc) }) {
            return edge
        }
        return NSScreen.main ?? screens.first
    }

    static func unionScreenFrame() -> NSRect {
        let screens = NSScreen.screens
        guard let first = screens.first else {
            return NSScreen.main?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        }
        return screens.dropFirst().reduce(first.frame) { acc, screen in
            acc.union(screen.frame)
        }
    }

    static func screen(forDisplayId displayId: UInt32) -> NSScreen? {
        return NSScreen.screens.first { screen in
            guard let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
                return false
            }
            return num.uint32Value == displayId
        }
    }

    static func resolveScreen(for dimensions: CGSize?, displayId: UInt32? = nil, preferred: NSScreen? = nil) -> NSScreen? {
        let screens = NSScreen.screens
        if let did = displayId, let byId = screen(forDisplayId: did) {
            return byId
        }
        let fallback = preferred ?? activeTargetScreen() ?? NSScreen.main ?? screens.first
        guard let primary = fallback else { return nil }
        if let dim = dimensions, dim.width > 10, dim.height > 10 {
            if abs(primary.frame.width - dim.width) <= 2 && abs(primary.frame.height - dim.height) <= 2 {
                return primary
            }
            if let matched = screens.first(where: {
                abs($0.frame.width - dim.width) <= 2 && abs($0.frame.height - dim.height) <= 2
            }) {
                return matched
            }
        }
        return primary
    }

    static func isValidServerCoordinate(x: Double?, y: Double?, on screen: NSScreen) -> Bool {
        guard let x = x, let y = y, x.isFinite, y.isFinite else { return false }
        return x >= 0 && y >= 0 && x <= Double(screen.frame.width) + 40 && y <= Double(screen.frame.height) + 40
    }

    static func serverPointToAppKit(x: Double, y: Double, on screen: NSScreen) -> NSPoint {
        NSPoint(x: screen.frame.minX + CGFloat(x), y: screen.frame.maxY - CGFloat(y))
    }

    static func appKitPointToServer(_ pt: NSPoint, on screen: NSScreen) -> CGPoint {
        CGPoint(x: pt.x - screen.frame.minX, y: screen.frame.maxY - pt.y)
    }

    static func clampedOrigin(_ desired: NSPoint, size: NSSize, inside bounds: NSRect, padding: CGFloat = 10) -> NSPoint {
        let minX = bounds.minX + padding
        let maxX = max(minX, bounds.maxX - size.width - padding)
        let minY = bounds.minY + padding
        let maxY = max(minY, bounds.maxY - size.height - padding)
        return NSPoint(
            x: round(min(max(desired.x, minX), maxX)),
            y: round(min(max(desired.y, minY), maxY))
        )
    }

    static func distance(from point: CGPoint, to rect: CGRect) -> CGFloat {
        let dx = max(rect.minX - point.x, 0, point.x - rect.maxX)
        let dy = max(rect.minY - point.y, 0, point.y - rect.maxY)
        return hypot(dx, dy)
    }

    static func minDistance(from points: [OverlayPoint], to rect: CGRect) -> CGFloat {
        guard !points.isEmpty, !rect.isNull else { return .greatestFiniteMagnitude }
        var best = CGFloat.greatestFiniteMagnitude
        for pt in points {
            let d = distance(from: CGPoint(x: pt.x, y: pt.y), to: rect)
            if d < best { best = d }
        }
        return best
    }

    static func minPointDistance(between a: [OverlayPoint], and b: [OverlayPoint]) -> CGFloat {
        guard !a.isEmpty, !b.isEmpty else { return .greatestFiniteMagnitude }
        var best = CGFloat.greatestFiniteMagnitude
        for pa in a {
            let ca = CGPoint(x: pa.x, y: pa.y)
            for pb in b {
                let d = hypot(ca.x - CGFloat(pb.x), ca.y - CGFloat(pb.y))
                if d < best { best = d }
            }
        }
        return best
    }

    static func colorsApproximatelyEqual(_ a: String, _ b: String) -> Bool {
        guard let ca = colorFromHex(a).usingColorSpace(.sRGB),
              let cb = colorFromHex(b).usingColorSpace(.sRGB) else {
            return a.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                == b.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        return abs(ca.redComponent - cb.redComponent) < 0.14
            && abs(ca.greenComponent - cb.greenComponent) < 0.14
            && abs(ca.blueComponent - cb.blueComponent) < 0.14
    }
}

func makeCircularMaskImage(diameter: CGFloat) -> NSImage {
    let size = NSSize(width: diameter, height: diameter)
    return NSImage(size: size, flipped: false) { rect in
        NSColor.black.setFill()
        NSBezierPath(ovalIn: rect).fill()
        return true
    }
}

// MARK: - 全屏透明穿透 Inkwash 画布（多屏联合覆盖 + 发光水墨笔触 + 渐进描边动画）

final class InkwashOverlayWindow: NSWindow {
    private(set) var targetScreenFrame: NSRect = .zero

    init() {
        let union = HUDGeometry.unionScreenFrame()
        super.init(
            contentRect: union,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        level = .screenSaver
        ignoresMouseEvents = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
    }

    @discardableResult
    func syncToScreens(targetScreen: NSScreen) -> CGPoint {
        let union = HUDGeometry.unionScreenFrame()
        if frame != union {
            setFrame(union, display: true)
        }
        targetScreenFrame = targetScreen.frame
        // 将目标屏幕局部坐标（左上角为原点）换算到联合画布（左上角为原点，isFlipped == true）
        return CGPoint(
            x: targetScreen.frame.minX - union.minX,
            y: union.maxY - targetScreen.frame.maxY
        )
    }
}

final class InkwashOverlayView: NSView {
    private(set) var strokes: [OverlayStroke] = []
    private var strokeStartTimes: [String: TimeInterval] = [:]
    private var animationTimer: Timer?
    var targetOffset: CGPoint = .zero {
        didSet {
            if oldValue != targetOffset {
                needsDisplay = true
            }
        }
    }

    override var isFlipped: Bool { true }

    deinit {
        animationTimer?.invalidate()
    }

    func setStrokes(_ newStrokes: [OverlayStroke]) {
        if newStrokes == strokes { return }
        let shrank = newStrokes.count < strokes.count || newStrokes.isEmpty
        let now = CACurrentMediaTime()
        let newIds = Set(newStrokes.map { $0.id })
        strokeStartTimes = strokeStartTimes.filter { newIds.contains($0.key) }
        for s in newStrokes where strokeStartTimes[s.id] == nil {
            strokeStartTimes[s.id] = now
        }
        strokes = newStrokes
        updateAnimationTimer()
        needsDisplay = true
        if shrank {
            displayIfNeeded()
        }
    }

    func clearStrokes() {
        animationTimer?.invalidate()
        animationTimer = nil
        strokeStartTimes.removeAll()
        if !strokes.isEmpty {
            strokes = []
            needsDisplay = true
            displayIfNeeded()
        }
    }

    private func strokeDuration(_ stroke: OverlayStroke) -> TimeInterval {
        let speed = max(1.0, stroke.speed ?? 4.0)
        return max(0.18, min(0.85, 1.35 / speed))
    }

    private func updateAnimationTimer() {
        let now = CACurrentMediaTime()
        let hasActive = strokes.contains { s in
            guard let start = strokeStartTimes[s.id] else { return false }
            return (now - start) < strokeDuration(s)
        }
        if hasActive {
            if animationTimer == nil {
                let timer = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
                    guard let self = self else { return }
                    self.needsDisplay = true
                    let current = CACurrentMediaTime()
                    let stillAnimating = self.strokes.contains { s in
                        guard let start = self.strokeStartTimes[s.id] else { return false }
                        return (current - start) < self.strokeDuration(s)
                    }
                    if !stillAnimating {
                        self.animationTimer?.invalidate()
                        self.animationTimer = nil
                    }
                }
                RunLoop.main.add(timer, forMode: .common)
                animationTimer = timer
            }
        } else {
            animationTimer?.invalidate()
            animationTimer = nil
        }
    }

    private func visiblePoints(for stroke: OverlayStroke, progress: Double) -> [CGPoint] {
        let raw = stroke.points.map { CGPoint(x: $0.x + targetOffset.x, y: $0.y + targetOffset.y) }
        guard raw.count > 1, progress < 1.0 else { return raw }
        let totalSegments = raw.count - 1
        let exact = max(0.0, min(Double(totalSegments), progress * Double(totalSegments)))
        let fullCount = Int(floor(exact))
        let frac = CGFloat(exact - Double(fullCount))
        var result = Array(raw.prefix(fullCount + 1))
        if fullCount < totalSegments {
            let p0 = raw[fullCount]
            let p1 = raw[fullCount + 1]
            let interp = CGPoint(x: p0.x + (p1.x - p0.x) * frac, y: p0.y + (p1.y - p0.y) * frac)
            result.append(interp)
        }
        return result
    }

    private func strokeSmoothPath(in ctx: CGContext, points: [CGPoint]) {
        guard let first = points.first else { return }
        ctx.beginPath()
        ctx.move(to: first)
        if points.count == 1 {
            ctx.addLine(to: CGPoint(x: first.x + 0.5, y: first.y + 0.5))
        } else if points.count == 2 {
            ctx.addLine(to: points[1])
        } else {
            for i in 1..<(points.count - 1) {
                let mid = CGPoint(
                    x: (points[i].x + points[i + 1].x) * 0.5,
                    y: (points[i].y + points[i + 1].y) * 0.5
                )
                ctx.addQuadCurve(to: mid, control: points[i])
            }
            ctx.addLine(to: points[points.count - 1])
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)
        let now = CACurrentMediaTime()

        for s in strokes {
            guard !s.points.isEmpty else { continue }
            let start = strokeStartTimes[s.id] ?? 0
            let dur = strokeDuration(s)
            let progress = min(1.0, max(0.0, (now - start) / dur))
            let pts = visiblePoints(for: s, progress: progress)
            guard !pts.isEmpty else { continue }

            let isHighlighter = s.tool == "highlighter"
            let baseWidth = CGFloat(max(1.5, s.width))

            if isHighlighter {
                // 柔和半透明荧光水彩叠加 + 微光晕
                ctx.saveGState()
                let washColor = colorFromHex(s.color, alpha: 0.28)
                let glowColor = colorFromHex(s.color, alpha: 0.34)
                ctx.setStrokeColor(washColor.cgColor)
                ctx.setLineWidth(baseWidth)
                ctx.setLineCap(.round)
                ctx.setLineJoin(.round)
                ctx.setShadow(offset: .zero, blur: 14, color: glowColor.cgColor)
                strokeSmoothPath(in: ctx, points: pts)
                ctx.strokePath()
                ctx.restoreGState()

                ctx.saveGState()
                ctx.setStrokeColor(colorFromHex(s.color, alpha: 0.16).cgColor)
                ctx.setLineWidth(max(2.0, baseWidth * 0.52))
                ctx.setLineCap(.round)
                ctx.setLineJoin(.round)
                strokeSmoothPath(in: ctx, points: pts)
                ctx.strokePath()
                ctx.restoreGState()
            } else {
                // 发光水墨主笔触：外发光墨晕 + 中心高光丝线
                ctx.saveGState()
                let strokeColor = colorFromHex(s.color, alpha: 0.94)
                let outerGlow = colorFromHex(s.color, alpha: 0.72)
                ctx.setStrokeColor(strokeColor.cgColor)
                ctx.setLineWidth(baseWidth)
                ctx.setLineCap(.round)
                ctx.setLineJoin(.round)
                ctx.setShadow(offset: .zero, blur: 12, color: outerGlow.cgColor)
                strokeSmoothPath(in: ctx, points: pts)
                ctx.strokePath()
                ctx.restoreGState()

                ctx.saveGState()
                ctx.setStrokeColor(NSColor.white.withAlphaComponent(0.32).cgColor)
                ctx.setLineWidth(max(1.0, baseWidth * 0.34))
                ctx.setLineCap(.round)
                ctx.setLineJoin(.round)
                strokeSmoothPath(in: ctx, points: pts)
                ctx.strokePath()
                ctx.restoreGState()
            }

            // 正在描边时在笔尖渲染一枚柔和发光墨滴
            if progress < 0.999, let tip = pts.last {
                ctx.saveGState()
                let tipColor = colorFromHex(s.color, alpha: isHighlighter ? 0.65 : 0.95)
                ctx.setFillColor(NSColor.white.withAlphaComponent(0.9).cgColor)
                ctx.setShadow(offset: .zero, blur: 10, color: tipColor.cgColor)
                let r = max(2.8, min(6.5, baseWidth * 0.6))
                ctx.fillEllipse(in: CGRect(x: tip.x - r, y: tip.y - r, width: r * 2, height: r * 2))
                ctx.restoreGState()
            }
        }
    }
}

// MARK: - 原地圆形 confirm 倒计时确认环（ConfirmRingPanel）

final class ConfirmPillButton: NSButton {
    var normalBG: NSColor = NSColor(white: 1.0, alpha: 0.11) { didSet { updateStyle() } }
    var hoverBG: NSColor = NSColor(white: 1.0, alpha: 0.20) { didSet { updateStyle() } }
    var borderColor: NSColor = NSColor(white: 1.0, alpha: 0.20) { didSet { updateStyle() } }
    var labelColor: NSColor = .white { didSet { updateTitle() } }

    override var title: String {
        didSet { updateTitle() }
    }

    private var isHovered = false
    private var tracking: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isBordered = false
        bezelStyle = .regularSquare
        setButtonType(.momentaryChange)
        wantsLayer = true
        layer?.cornerRadius = 9
        layer?.borderWidth = 1.0
        layer?.masksToBounds = true
        updateStyle()
        updateTitle()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        updateStyle()
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        updateStyle()
    }

    private func updateStyle() {
        layer?.backgroundColor = (isHovered ? hoverBG : normalBG).cgColor
        layer?.borderColor = borderColor.cgColor
    }

    private func updateTitle() {
        let p = NSMutableParagraphStyle()
        p.alignment = .center
        attributedTitle = NSAttributedString(
            string: title,
            attributes: [
                .font: NSFont.systemFont(ofSize: 11.5, weight: .semibold),
                .foregroundColor: labelColor,
                .paragraphStyle: p
            ]
        )
    }
}

final class ConfirmRingTargetView: NSView {
    var progress: CGFloat = 1.0 { didSet { needsDisplay = true } }
    var pulsePhase: CGFloat = 0.0 { didSet { needsDisplay = true } }
    var onApprove: (() -> Void)?

    private var isHovered = false
    private var tracking: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        NSCursor.pointingHand.set()
        needsDisplay = true
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        NSCursor.arrow.set()
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        let dist = hypot(pt.x - bounds.midX, pt.y - bounds.midY)
        if dist <= min(bounds.width, bounds.height) * 0.5 {
            onApprove?()
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        let dist = hypot(local.x - bounds.midX, local.y - bounds.midY)
        return dist <= 34 ? self : nil
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)

        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        let arcRadius: CGFloat = 24.5

        // 中心扩散脉冲波纹
        let rippleProgress = pulsePhase.truncatingRemainder(dividingBy: 1.0)
        let rippleRadius = 6.0 + rippleProgress * 15.0
        let rippleAlpha = (1.0 - rippleProgress) * 0.65
        ctx.saveGState()
        ctx.setStrokeColor(NSColor(srgbRed: 0.99, green: 0.68, blue: 0.16, alpha: rippleAlpha).cgColor)
        ctx.setLineWidth(1.6)
        ctx.strokeEllipse(in: CGRect(
            x: center.x - rippleRadius,
            y: center.y - rippleRadius,
            width: rippleRadius * 2,
            height: rippleRadius * 2
        ))
        ctx.restoreGState()

        // 轨道底环
        ctx.saveGState()
        ctx.setStrokeColor(NSColor(white: 1.0, alpha: isHovered ? 0.24 : 0.14).cgColor)
        ctx.setLineWidth(3.8)
        ctx.strokeEllipse(in: CGRect(
            x: center.x - arcRadius,
            y: center.y - arcRadius,
            width: arcRadius * 2,
            height: arcRadius * 2
        ))
        ctx.restoreGState()

        // 琥珀金 -> 警示橙 径向倒计时进度弧（12 点方向顺时针递减）
        let clamped = max(0.0, min(1.0, progress))
        if clamped > 0.005 {
            let t = 1.0 - clamped
            let r: CGFloat = 0.96 + (0.94 - 0.96) * t
            let g: CGFloat = 0.66 + (0.34 - 0.66) * t
            let b: CGFloat = 0.08 + (0.12 - 0.08) * t
            let arcColor = NSColor(srgbRed: r, green: g, blue: b, alpha: 0.98)

            ctx.saveGState()
            ctx.setStrokeColor(arcColor.cgColor)
            ctx.setLineWidth(4.0)
            ctx.setLineCap(.round)
            ctx.setShadow(offset: .zero, blur: 7, color: arcColor.withAlphaComponent(0.75).cgColor)

            let startAngle = CGFloat.pi / 2.0
            let endAngle = startAngle - CGFloat.pi * 2.0 * clamped
            ctx.addArc(center: center, radius: arcRadius, startAngle: startAngle, endAngle: endAngle, clockwise: true)
            ctx.strokePath()
            ctx.restoreGState()
        }

        // 中心点击脉冲实心光点
        let dotScale: CGFloat = 1.0 + 0.18 * sin(pulsePhase * .pi * 2.0)
        let dotR: CGFloat = (isHovered ? 5.6 : 4.8) * dotScale
        ctx.saveGState()
        let dotColor = NSColor(srgbRed: 0.99, green: 0.72, blue: 0.18, alpha: 1.0)
        ctx.setFillColor(dotColor.cgColor)
        ctx.setShadow(offset: .zero, blur: 8, color: dotColor.cgColor)
        ctx.fillEllipse(in: CGRect(x: center.x - dotR, y: center.y - dotR, width: dotR * 2, height: dotR * 2))
        ctx.restoreGState()
    }
}

final class ConfirmRingRootView: NSView {
    var ringHitRectProvider: (() -> NSRect)?
    var platterHitRectProvider: (() -> NSRect)?

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        if let ringRect = ringHitRectProvider?() {
            let cx = ringRect.midX
            let cy = ringRect.midY
            if hypot(local.x - cx, local.y - cy) <= 35 {
                return super.hitTest(point)
            }
        }
        if let platterRect = platterHitRectProvider?(), platterRect.contains(local) {
            return super.hitTest(point)
        }
        return nil
    }
}

final class ConfirmRingPanel: NSPanel {
    private(set) var activeConfirmId: String?
    private var onApproveAction: (() -> Void)?
    private var onCancelAction: (() -> Void)?
    private var onTimeoutAction: (() -> Void)?
    private var isEnglish = false

    private let rootView = ConfirmRingRootView(frame: .zero)
    private let ringShadowView = NSView(frame: .zero)
    private let ringGlassView = NSVisualEffectView(frame: .zero)
    private let ringTintView = NSView(frame: .zero)
    private let ringTargetView = ConfirmRingTargetView(frame: .zero)

    private let platterShadowView = NSView(frame: .zero)
    private let platterGlassView = NSVisualEffectView(frame: .zero)
    private let platterTintView = NSView(frame: .zero)
    private let badgeLabel = NSTextField(labelWithString: "")
    private let countdownLabel = NSTextField(labelWithString: "")
    private let reasonLabel = NSTextField(wrappingLabelWithString: "")
    private let allowButton = ConfirmPillButton(frame: .zero)
    private let cancelButton = ConfirmPillButton(frame: .zero)
    private let policyButton = ConfirmPillButton(frame: .zero)
    private let voiceHintLabel = NSTextField(labelWithString: "")

    private var onSelectPolicyAction: ((String) -> Void)?
    private var currentApprovalPolicy = "smart_risk"
    private var voiceListening = false
    private var palette = AppTheme.current.palette

    private var timer: Timer?
    private var startTimestamp: TimeInterval = 0
    private var totalDurationSec: TimeInterval = 5.0
    private var currentReason = ""

    private let ringDiameter: CGFloat = 62
    private let ringCanvasSize: CGFloat = 74
    private let platterWidth: CGFloat = 264
    private let shadowPad: CGFloat = 14

    init() {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 280, height: 180),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isReleasedWhenClosed = false
        appearance = palette.appearance
        level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue + 2)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        setupViews()
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    deinit {
        timer?.invalidate()
    }

    private func setupViews() {
        rootView.wantsLayer = true
        rootView.layer?.backgroundColor = NSColor.clear.cgColor
        rootView.ringHitRectProvider = { [weak self] in self?.ringTargetView.frame ?? .zero }
        rootView.platterHitRectProvider = { [weak self] in self?.platterShadowView.frame ?? .zero }

        // 圆形毛玻璃基底
        ringShadowView.wantsLayer = true
        ringShadowView.layer?.backgroundColor = NSColor.clear.cgColor
        ringShadowView.layer?.shadowColor = NSColor.black.cgColor
        ringShadowView.layer?.shadowOpacity = 0.42
        ringShadowView.layer?.shadowRadius = 10
        ringShadowView.layer?.shadowOffset = CGSize(width: 0, height: -2)
        rootView.addSubview(ringShadowView)

        ringGlassView.frame = NSRect(origin: .zero, size: NSSize(width: ringDiameter, height: ringDiameter))
        ringGlassView.appearance = NSAppearance(named: .darkAqua)
        ringGlassView.material = .hudWindow
        ringGlassView.blendingMode = .behindWindow
        ringGlassView.state = .active
        ringGlassView.maskImage = makeCircularMaskImage(diameter: ringDiameter)
        ringGlassView.wantsLayer = true
        ringGlassView.layer?.cornerRadius = ringDiameter / 2
        ringGlassView.layer?.masksToBounds = true
        ringShadowView.addSubview(ringGlassView)

        ringTintView.frame = ringGlassView.bounds
        ringTintView.wantsLayer = true
        ringTintView.layer?.cornerRadius = ringDiameter / 2
        ringTintView.layer?.backgroundColor = NSColor(srgbRed: 0.06, green: 0.08, blue: 0.14, alpha: 0.72).cgColor
        ringTintView.layer?.borderWidth = 1.0
        ringTintView.layer?.borderColor = NSColor(srgbRed: 0.96, green: 0.64, blue: 0.12, alpha: 0.48).cgColor
        ringGlassView.addSubview(ringTintView)

        ringTargetView.onApprove = { [weak self] in
            self?.handleApprove()
        }
        rootView.addSubview(ringTargetView)

        // 紧凑毛玻璃操作条
        platterShadowView.wantsLayer = true
        platterShadowView.layer?.backgroundColor = NSColor.clear.cgColor
        platterShadowView.layer?.shadowColor = NSColor.black.cgColor
        platterShadowView.layer?.shadowOpacity = 0.36
        platterShadowView.layer?.shadowRadius = 12
        platterShadowView.layer?.shadowOffset = CGSize(width: 0, height: -3)
        rootView.addSubview(platterShadowView)

        platterGlassView.appearance = NSAppearance(named: .darkAqua)
        platterGlassView.material = .hudWindow
        platterGlassView.blendingMode = .behindWindow
        platterGlassView.state = .active
        platterGlassView.maskImage = makeRoundedMaskImage(cornerRadius: 13)
        platterGlassView.wantsLayer = true
        platterGlassView.layer?.cornerRadius = 13
        platterGlassView.layer?.masksToBounds = true
        platterShadowView.addSubview(platterGlassView)

        platterTintView.autoresizingMask = [.width, .height]
        platterTintView.wantsLayer = true
        platterTintView.layer?.cornerRadius = 13
        platterTintView.layer?.backgroundColor = NSColor(srgbRed: 0.07, green: 0.09, blue: 0.15, alpha: 0.78).cgColor
        platterTintView.layer?.borderWidth = 1.0
        platterTintView.layer?.borderColor = NSColor(srgbRed: 0.96, green: 0.64, blue: 0.14, alpha: 0.42).cgColor
        platterGlassView.addSubview(platterTintView)

        badgeLabel.font = NSFont.systemFont(ofSize: 10.5, weight: .bold)
        badgeLabel.textColor = NSColor(srgbRed: 0.99, green: 0.76, blue: 0.28, alpha: 1.0)
        platterGlassView.addSubview(badgeLabel)

        countdownLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .semibold)
        countdownLabel.textColor = NSColor(srgbRed: 0.99, green: 0.76, blue: 0.28, alpha: 0.95)
        countdownLabel.alignment = .right
        platterGlassView.addSubview(countdownLabel)

        reasonLabel.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        reasonLabel.textColor = NSColor(white: 1.0, alpha: 0.94)
        reasonLabel.maximumNumberOfLines = 2
        reasonLabel.lineBreakMode = .byTruncatingTail
        platterGlassView.addSubview(reasonLabel)

        allowButton.normalBG = NSColor(srgbRed: 0.92, green: 0.54, blue: 0.08, alpha: 0.92)
        allowButton.hoverBG = NSColor(srgbRed: 0.98, green: 0.62, blue: 0.14, alpha: 1.0)
        allowButton.borderColor = NSColor(srgbRed: 1.0, green: 0.78, blue: 0.36, alpha: 0.65)
        allowButton.labelColor = .white
        allowButton.target = self
        allowButton.action = #selector(handleApprove)
        platterGlassView.addSubview(allowButton)

        cancelButton.normalBG = NSColor(white: 1.0, alpha: 0.10)
        cancelButton.hoverBG = NSColor(white: 1.0, alpha: 0.18)
        cancelButton.borderColor = NSColor(white: 1.0, alpha: 0.20)
        cancelButton.labelColor = NSColor(white: 1.0, alpha: 0.88)
        cancelButton.target = self
        cancelButton.action = #selector(handleCancel)
        platterGlassView.addSubview(cancelButton)

        policyButton.normalBG = NSColor(white: 1.0, alpha: 0.08)
        policyButton.hoverBG = NSColor(white: 1.0, alpha: 0.18)
        policyButton.borderColor = NSColor(white: 1.0, alpha: 0.22)
        policyButton.labelColor = NSColor(white: 1.0, alpha: 0.88)
        policyButton.title = "▾"
        policyButton.target = self
        policyButton.action = #selector(handlePolicyMenu)
        platterGlassView.addSubview(policyButton)

        voiceHintLabel.font = NSFont.systemFont(ofSize: 10.5, weight: .medium)
        voiceHintLabel.textColor = NSColor(srgbRed: 0.45, green: 0.86, blue: 0.99, alpha: 0.92)
        voiceHintLabel.alignment = .left
        voiceHintLabel.isHidden = true
        platterGlassView.addSubview(voiceHintLabel)

        contentView = rootView
        applyTheme(palette)
    }

    func applyTheme(_ p: NativeThemePalette) {
        palette = p
        appearance = p.appearance
        ringShadowView.layer?.shadowOpacity = p.shadowOpacity
        ringGlassView.appearance = p.appearance
        ringGlassView.material = p.glassMaterial
        ringTintView.layer?.backgroundColor = p.panelTintCG

        platterShadowView.layer?.shadowOpacity = p.shadowOpacity
        platterGlassView.appearance = p.appearance
        platterGlassView.material = p.glassMaterial
        platterTintView.layer?.backgroundColor = p.panelTintCG
        platterTintView.layer?.borderColor = NSColor(srgbRed: 0.96, green: 0.64, blue: 0.14, alpha: p.isDark ? 0.42 : 0.36).cgColor

        badgeLabel.textColor = p.warnText
        countdownLabel.textColor = p.warnText
        reasonLabel.textColor = p.primaryText
        voiceHintLabel.textColor = p.accentColor

        cancelButton.normalBG = p.subtleBG
        cancelButton.hoverBG = p.subtleHoverBG
        cancelButton.borderColor = p.subtleBorder
        cancelButton.labelColor = p.primaryText
        cancelButton.needsDisplay = true

        policyButton.normalBG = p.subtleBG
        policyButton.hoverBG = p.subtleHoverBG
        policyButton.borderColor = p.subtleBorder
        policyButton.labelColor = p.primaryText
        policyButton.needsDisplay = true
    }

    func updateLanguage(isEnglish: Bool) {
        self.isEnglish = isEnglish
        badgeLabel.stringValue = isEnglish ? "SAFETY REVIEW" : "安全确认"
        allowButton.title = isEnglish ? "Allow" : "允许"
        cancelButton.title = isEnglish ? "Cancel" : "取消"
        policyButton.toolTip = isEnglish ? "Switch approval policy" : "切换批准策略"
        voiceHintLabel.stringValue = isEnglish ? "🎙 Say \"Allow\" or \"Cancel\"" : "🎙 说“允许”或“取消”"
        ringTargetView.toolTip = isEnglish ? "Click ring to allow once" : "点击圆环允许执行一次"
        reasonLabel.stringValue = currentReason
    }

    func show(
        confirm: OverlayConfirm,
        x: Double,
        y: Double,
        on screen: NSScreen,
        isEnglish: Bool,
        approvalPolicy: String,
        voiceListening: Bool,
        onApprove: @escaping () -> Void,
        onCancel: @escaping () -> Void,
        onSelectPolicy: @escaping (String) -> Void,
        onTimeout: @escaping () -> Void
    ) {
        let confirmId = confirm.id ?? "cfm_\(Int(x))_\(Int(y))"
        let isSameConfirm = (activeConfirmId == confirmId && isVisible)
        self.activeConfirmId = confirmId
        self.onApproveAction = onApprove
        self.onCancelAction = onCancel
        self.onSelectPolicyAction = onSelectPolicy
        self.onTimeoutAction = onTimeout
        self.currentApprovalPolicy = approvalPolicy
        self.voiceListening = voiceListening
        self.currentReason = confirm.effectiveReason
        updateLanguage(isEnglish: isEnglish)

        if !isSameConfirm {
            self.totalDurationSec = max(0.5, confirm.effectiveDurationMs / 1000.0)
            if let startedMs = confirm.startedAt {
                let serverElapsed = max(0.0, Date().timeIntervalSince1970 - startedMs / 1000.0)
                let clampedElapsed = min(serverElapsed, max(0.0, self.totalDurationSec - 0.3))
                self.startTimestamp = CACurrentMediaTime() - clampedElapsed
            } else {
                self.startTimestamp = CACurrentMediaTime()
            }
        }

        layoutForTarget(x: x, y: y, on: screen)
        updateCountdownTick()
        startTimer()
        ignoresMouseEvents = false

        if !isVisible {
            alphaValue = 0.0
            orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.14
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.animator().alphaValue = 1.0
            }
        } else {
            alphaValue = 1.0
            orderFrontRegardless()
        }
    }

    private func layoutForTarget(x: Double, y: Double, on screen: NSScreen) {
        let targetAppKit = HUDGeometry.serverPointToAppKit(x: x, y: y, on: screen)
        let ringHalf = ringCanvasSize * 0.5
        let safeRingMinX = screen.frame.minX + ringHalf + 4
        let safeRingMaxX = screen.frame.maxX - ringHalf - 4
        let safeRingMinY = screen.frame.minY + ringHalf + 4
        let safeRingMaxY = screen.frame.maxY - ringHalf - 4
        let ringCenter = NSPoint(
            x: round(min(max(targetAppKit.x, safeRingMinX), safeRingMaxX)),
            y: round(min(max(targetAppKit.y, safeRingMinY), safeRingMaxY))
        )

        // 计算紧凑操作条高度
        let textAttr = NSAttributedString(
            string: currentReason,
            attributes: [.font: NSFont.systemFont(ofSize: 12, weight: .medium)]
        )
        let textHeight = min(34, ceil(textAttr.boundingRect(
            with: NSSize(width: platterWidth - 24, height: 40),
            options: [.usesLineFragmentOrigin, .usesFontLeading]
        ).height))
        let voiceExtra: CGFloat = voiceListening ? 16 : 0
        let platterHeight = max(72 + voiceExtra, 26 + textHeight + 36 + voiceExtra)
        let gap: CGFloat = 8

        let belowPlatterMinY = ringCenter.y - ringDiameter * 0.5 - gap - platterHeight
        let placeAbove = belowPlatterMinY < screen.visibleFrame.minY + 8
        let platterOriginY = placeAbove
            ? round(min(screen.visibleFrame.maxY - platterHeight - 8, ringCenter.y + ringDiameter * 0.5 + gap))
            : round(max(screen.visibleFrame.minY + 8, belowPlatterMinY))

        let desiredPlatterX = ringCenter.x - platterWidth * 0.5
        let platterOriginX = round(min(
            max(desiredPlatterX, screen.visibleFrame.minX + 10),
            screen.visibleFrame.maxX - platterWidth - 10
        ))

        let ringCanvasRect = NSRect(
            x: ringCenter.x - ringHalf,
            y: ringCenter.y - ringHalf,
            width: ringCanvasSize,
            height: ringCanvasSize
        )
        let platterScreenRect = NSRect(
            x: platterOriginX,
            y: platterOriginY,
            width: platterWidth,
            height: platterHeight
        )
        let unionRect = ringCanvasRect.union(platterScreenRect).insetBy(dx: -shadowPad, dy: -shadowPad)
        setFrame(unionRect, display: true)
        rootView.frame = NSRect(origin: .zero, size: unionRect.size)

        let localRingCenter = NSPoint(
            x: ringCenter.x - unionRect.minX,
            y: ringCenter.y - unionRect.minY
        )
        ringTargetView.frame = NSRect(
            x: localRingCenter.x - ringHalf,
            y: localRingCenter.y - ringHalf,
            width: ringCanvasSize,
            height: ringCanvasSize
        )
        ringShadowView.frame = NSRect(
            x: localRingCenter.x - ringDiameter * 0.5,
            y: localRingCenter.y - ringDiameter * 0.5,
            width: ringDiameter,
            height: ringDiameter
        )
        ringShadowView.layer?.shadowPath = CGPath(
            ellipseIn: CGRect(origin: .zero, size: ringShadowView.bounds.size),
            transform: nil
        )
        ringGlassView.frame = ringShadowView.bounds

        let localPlatterRect = NSRect(
            x: platterScreenRect.minX - unionRect.minX,
            y: platterScreenRect.minY - unionRect.minY,
            width: platterWidth,
            height: platterHeight
        )
        platterShadowView.frame = localPlatterRect
        platterShadowView.layer?.shadowPath = CGPath(
            roundedRect: CGRect(origin: .zero, size: localPlatterRect.size),
            cornerWidth: 13,
            cornerHeight: 13,
            transform: nil
        )
        platterGlassView.frame = platterShadowView.bounds

        badgeLabel.frame = NSRect(x: 12, y: platterHeight - 21, width: platterWidth - 76, height: 14)
        countdownLabel.frame = NSRect(x: platterWidth - 62, y: platterHeight - 21, width: 50, height: 14)
        reasonLabel.frame = NSRect(x: 12, y: 38 + voiceExtra, width: platterWidth - 24, height: textHeight + 2)

        let policyBtnW: CGFloat = 28
        let btnW = (platterWidth - 38 - policyBtnW) * 0.5
        let btnY: CGFloat = 9 + voiceExtra
        allowButton.frame = NSRect(x: 12, y: btnY, width: btnW, height: 24)
        cancelButton.frame = NSRect(x: 18 + btnW, y: btnY, width: btnW, height: 24)
        policyButton.frame = NSRect(x: 24 + btnW * 2, y: btnY, width: policyBtnW, height: 24)

        if voiceListening {
            voiceHintLabel.isHidden = false
            voiceHintLabel.frame = NSRect(x: 12, y: 5, width: platterWidth - 24, height: 14)
        } else {
            voiceHintLabel.isHidden = true
        }
    }

    private func startTimer() {
        if timer != nil { return }
        let t = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
            self?.updateCountdownTick()
        }
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    private func updateCountdownTick() {
        let now = CACurrentMediaTime()
        let elapsed = max(0.0, now - startTimestamp)
        let remaining = max(0.0, totalDurationSec - elapsed)
        let progress = CGFloat(remaining / totalDurationSec)

        ringTargetView.progress = progress
        ringTargetView.pulsePhase = CGFloat(elapsed / 1.1)
        countdownLabel.stringValue = String(format: "%.1fs", remaining)

        if remaining <= 0.0 {
            let timeoutCallback = onTimeoutAction
            dismiss(animated: true)
            timeoutCallback?()
        }
    }

    @objc private func handleApprove() {
        let cb = onApproveAction
        dismiss(animated: false)
        cb?()
    }

    @objc private func handleCancel() {
        let cb = onCancelAction
        dismiss(animated: false)
        cb?()
    }

    @objc private func handlePolicyMenu() {
        let menu = NSMenu()
        let items: [(value: String, title: String, isWarn: Bool)] = [
            ("always_ask", isEnglish ? "Ask for approval" : "请求批准（始终询问）", false),
            ("smart_risk", isEnglish ? "Auto-approve safe actions" : "帮我批准（仅风险操作询问）", false),
            ("full_access", isEnglish ? "⚠️ Full access (skip confirms)" : "⚠️ 完全访问权限（跳过确认并立即放行）", true)
        ]
        for entry in items {
            let item = NSMenuItem(title: entry.title, action: #selector(handlePolicyPicked(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = entry.value
            item.state = (entry.value == currentApprovalPolicy) ? .on : .off
            if entry.isWarn {
                item.attributedTitle = NSAttributedString(
                    string: entry.title,
                    attributes: [
                        .font: NSFont.systemFont(ofSize: 12, weight: .medium),
                        .foregroundColor: NSColor(srgbRed: 0.96, green: 0.68, blue: 0.24, alpha: 1.0)
                    ]
                )
            }
            menu.addItem(item)
        }
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: policyButton.bounds.height + 2), in: policyButton)
    }

    @objc private func handlePolicyPicked(_ sender: NSMenuItem) {
        guard let policy = sender.representedObject as? String else { return }
        currentApprovalPolicy = policy
        onSelectPolicyAction?(policy)
    }

    func dismiss(animated: Bool = true) {
        timer?.invalidate()
        timer = nil
        activeConfirmId = nil
        onApproveAction = nil
        onCancelAction = nil
        onSelectPolicyAction = nil
        onTimeoutAction = nil
        ignoresMouseEvents = true

        guard isVisible else { return }
        if !animated {
            orderOut(nil)
            alphaValue = 1.0
            return
        }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.14
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            self.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            guard let self = self, self.activeConfirmId == nil else { return }
            self.orderOut(nil)
            self.alphaValue = 1.0
        })
    }
}

// MARK: - 带实时动作胶囊的平滑 AI 虚拟光标（AgentCursorPanel + AgentCursorView）

final class AgentCursorView: NSView {
    struct ClickRipple {
        let startedAt: TimeInterval
        let color: NSColor
        let isDouble: Bool
    }

    var tipOffset: CGPoint = CGPoint(x: 34, y: 34) {
        didSet { if oldValue != tipOffset { layoutCapsule() } }
    }
    var flipCapsuleLeft = false {
        didSet { if oldValue != flipCapsuleLeft { layoutCapsule() } }
    }
    var flipCapsuleUp = false {
        didSet { if oldValue != flipCapsuleUp { layoutCapsule() } }
    }
    var ripples: [ClickRipple] = [] { didSet { needsDisplay = true } }

    private let capsuleShadowView = NSView(frame: .zero)
    private let capsuleGlassView = NSVisualEffectView(frame: .zero)
    private let capsuleTintView = NSView(frame: .zero)
    private let dotView = NSView(frame: .zero)
    private let capsuleLabel = NSTextField(labelWithString: "")

    private var currentCaption = ""

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        setupCapsule()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func setupCapsule() {
        capsuleShadowView.wantsLayer = true
        capsuleShadowView.layer?.backgroundColor = NSColor.clear.cgColor
        capsuleShadowView.layer?.shadowColor = NSColor(srgbRed: 0.24, green: 0.32, blue: 0.78, alpha: 1.0).cgColor
        capsuleShadowView.layer?.shadowOpacity = 0.42
        capsuleShadowView.layer?.shadowRadius = 8
        capsuleShadowView.layer?.shadowOffset = CGSize(width: 0, height: -2)
        capsuleShadowView.isHidden = true
        addSubview(capsuleShadowView)

        capsuleGlassView.appearance = NSAppearance(named: .darkAqua)
        capsuleGlassView.material = .hudWindow
        capsuleGlassView.blendingMode = .behindWindow
        capsuleGlassView.state = .active
        capsuleGlassView.maskImage = makeRoundedMaskImage(cornerRadius: 11)
        capsuleGlassView.wantsLayer = true
        capsuleGlassView.layer?.cornerRadius = 11
        capsuleGlassView.layer?.masksToBounds = true
        capsuleShadowView.addSubview(capsuleGlassView)

        capsuleTintView.autoresizingMask = [.width, .height]
        capsuleTintView.wantsLayer = true
        capsuleTintView.layer?.cornerRadius = 11
        capsuleTintView.layer?.backgroundColor = NSColor(srgbRed: 0.08, green: 0.11, blue: 0.20, alpha: 0.78).cgColor
        capsuleTintView.layer?.borderWidth = 1.0
        capsuleTintView.layer?.borderColor = NSColor(srgbRed: 0.50, green: 0.56, blue: 0.98, alpha: 0.55).cgColor
        capsuleGlassView.addSubview(capsuleTintView)

        dotView.frame = NSRect(x: 8, y: 8, width: 6, height: 6)
        dotView.wantsLayer = true
        dotView.layer?.cornerRadius = 3
        dotView.layer?.backgroundColor = NSColor(srgbRed: 0.38, green: 0.80, blue: 0.99, alpha: 1.0).cgColor
        capsuleGlassView.addSubview(dotView)

        capsuleLabel.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        capsuleLabel.textColor = NSColor(white: 1.0, alpha: 0.95)
        capsuleLabel.lineBreakMode = .byTruncatingTail
        capsuleGlassView.addSubview(capsuleLabel)
    }

    func setCaption(_ caption: String?) {
        let cleaned = (caption ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned == currentCaption { return }
        currentCaption = cleaned
        capsuleLabel.stringValue = cleaned
        layoutCapsule()
    }

    private func layoutCapsule() {
        if currentCaption.isEmpty {
            capsuleShadowView.isHidden = true
            return
        }
        capsuleShadowView.isHidden = false
        let attr = NSAttributedString(
            string: currentCaption,
            attributes: [.font: NSFont.systemFont(ofSize: 11, weight: .semibold)]
        )
        let textW = min(176, ceil(attr.size().width))
        let capW = max(46, textW + 28)
        let capH: CGFloat = 22

        let capX = flipCapsuleLeft ? max(4, tipOffset.x - capW - 8) : min(bounds.width - capW - 4, tipOffset.x + 15)
        let capY = flipCapsuleUp ? max(4, tipOffset.y - capH - 6) : min(bounds.height - capH - 4, tipOffset.y + 18)

        capsuleShadowView.frame = NSRect(x: capX, y: capY, width: capW, height: capH)
        capsuleShadowView.layer?.shadowPath = CGPath(
            roundedRect: CGRect(origin: .zero, size: NSSize(width: capW, height: capH)),
            cornerWidth: 11,
            cornerHeight: 11,
            transform: nil
        )
        capsuleGlassView.frame = capsuleShadowView.bounds
        dotView.frame = NSRect(x: 8, y: (capH - 6) * 0.5, width: 6, height: 6)
        capsuleLabel.frame = NSRect(x: 18, y: 3.5, width: capW - 26, height: 15)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)

        let now = CACurrentMediaTime()
        // 点击扩散涟漪波纹
        for ripple in ripples {
            let age = now - ripple.startedAt
            if age < 0 || age > 0.52 { continue }
            let p = CGFloat(age / 0.48)
            let radius = 4.0 + p * 24.0
            let alpha = max(0.0, (1.0 - p) * 0.85)
            ctx.saveGState()
            ctx.setStrokeColor(ripple.color.withAlphaComponent(alpha).cgColor)
            ctx.setLineWidth(max(0.8, 2.4 * (1.0 - p * 0.6)))
            ctx.strokeEllipse(in: CGRect(
                x: tipOffset.x - radius,
                y: tipOffset.y - radius,
                width: radius * 2,
                height: radius * 2
            ))
            ctx.restoreGState()

            if ripple.isDouble && age > 0.08 {
                let p2 = CGFloat((age - 0.08) / 0.44)
                let r2 = 3.0 + min(1.0, p2) * 18.0
                let a2 = max(0.0, (1.0 - min(1.0, p2)) * 0.72)
                ctx.saveGState()
                ctx.setStrokeColor(ripple.color.withAlphaComponent(a2).cgColor)
                ctx.setLineWidth(1.6)
                ctx.strokeEllipse(in: CGRect(
                    x: tipOffset.x - r2,
                    y: tipOffset.y - r2,
                    width: r2 * 2,
                    height: r2 * 2
                ))
                ctx.restoreGState()
            }
        }

        // 精致斜向 AI 指针 + 蓝紫辉光
        let tx = tipOffset.x
        let ty = tipOffset.y
        let pointerPath = CGMutablePath()
        pointerPath.move(to: CGPoint(x: tx, y: ty))
        pointerPath.addLine(to: CGPoint(x: tx + 1.4, y: ty + 18.5))
        pointerPath.addLine(to: CGPoint(x: tx + 6.3, y: ty + 13.8))
        pointerPath.addLine(to: CGPoint(x: tx + 10.6, y: ty + 20.6))
        pointerPath.addLine(to: CGPoint(x: tx + 13.4, y: ty + 19.0))
        pointerPath.addLine(to: CGPoint(x: tx + 9.0, y: ty + 12.2))
        pointerPath.addLine(to: CGPoint(x: tx + 15.2, y: ty + 10.8))
        pointerPath.closeSubpath()

        // 柔和蓝紫辉光底影
        ctx.saveGState()
        ctx.setShadow(
            offset: .zero,
            blur: 9,
            color: NSColor(srgbRed: 0.42, green: 0.46, blue: 0.98, alpha: 0.85).cgColor
        )
        ctx.addPath(pointerPath)
        ctx.setFillColor(NSColor(srgbRed: 0.94, green: 0.97, blue: 1.0, alpha: 0.98).cgColor)
        ctx.fillPath()
        ctx.restoreGState()

        // 指针蓝紫渐变内填充 + 细轮廓
        ctx.saveGState()
        ctx.addPath(pointerPath)
        ctx.clip()
        if let grad = CGGradient(
            colorsSpace: CGColorSpaceCreateDeviceRGB(),
            colors: [
                NSColor.white.cgColor,
                NSColor(srgbRed: 0.78, green: 0.88, blue: 1.0, alpha: 1.0).cgColor
            ] as CFArray,
            locations: [0.0, 1.0]
        ) {
            ctx.drawLinearGradient(
                grad,
                start: CGPoint(x: tx, y: ty),
                end: CGPoint(x: tx + 15, y: ty + 21),
                options: []
            )
        }
        ctx.restoreGState()

        ctx.saveGState()
        ctx.addPath(pointerPath)
        ctx.setStrokeColor(NSColor(srgbRed: 0.40, green: 0.56, blue: 0.99, alpha: 0.95).cgColor)
        ctx.setLineWidth(1.2)
        ctx.setLineJoin(.round)
        ctx.strokePath()
        ctx.restoreGState()
    }
}

final class AgentCursorPanel: NSPanel {
    enum ClickStyle {
        case single
        case double
        case right
    }

    private(set) var isCurrentlyVisible = false
    private let cursorView = AgentCursorView(frame: NSRect(x: 0, y: 0, width: 280, height: 112))
    private let panelSize = NSSize(width: 280, height: 112)

    private var currentPos: CGPoint = .zero
    private var targetPos: CGPoint = .zero
    private var velocity: CGPoint = .zero
    private var hasInitializedPos = false
    private var targetScreen: NSScreen? = NSScreen.screens.first ?? NSScreen.main
    private var springTimer: Timer?
    private var lastTickTime: TimeInterval = 0

    init() {
        super.init(
            contentRect: NSRect(origin: .zero, size: NSSize(width: 280, height: 112)),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isReleasedWhenClosed = false
        appearance = NSAppearance(named: .darkAqua)
        level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue + 3)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        hidesOnDeactivate = false
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        contentView = cursorView
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    deinit {
        springTimer?.invalidate()
    }

    func updatePoint(
        x: Double?,
        y: Double?,
        on screen: NSScreen,
        caption: String?,
        click: ClickStyle? = nil
    ) {
        self.targetScreen = screen
        if let caption = caption {
            cursorView.setCaption(caption)
        }

        if let x = x, let y = y, x.isFinite, y.isFinite {
            let clampedTarget = CGPoint(
                x: max(0, min(Double(screen.frame.width), x)),
                y: max(0, min(Double(screen.frame.height), y))
            )
            targetPos = clampedTarget
            if !hasInitializedPos || !isCurrentlyVisible {
                currentPos = CGPoint(
                    x: max(0, clampedTarget.x - 14),
                    y: max(0, clampedTarget.y - 10)
                )
                velocity = .zero
                hasInitializedPos = true
            }
        } else if !hasInitializedPos {
            currentPos = CGPoint(x: screen.frame.width * 0.5, y: screen.frame.height * 0.5)
            targetPos = currentPos
            hasInitializedPos = true
        }

        if let click = click {
            let rippleColor: NSColor = (click == .right)
                ? NSColor(srgbRed: 0.68, green: 0.45, blue: 0.98, alpha: 1.0)
                : NSColor(srgbRed: 0.28, green: 0.78, blue: 0.99, alpha: 1.0)
            cursorView.ripples.append(AgentCursorView.ClickRipple(
                startedAt: CACurrentMediaTime(),
                color: rippleColor,
                isDouble: click == .double
            ))
        }

        showIfNeeded()
        applyWindowPosition()
        startSpringTimer()
    }

    func updateCaptionOnly(_ caption: String?) {
        guard isCurrentlyVisible else { return }
        cursorView.setCaption(caption)
    }

    func hide(animated: Bool = true) {
        guard isCurrentlyVisible || isVisible else { return }
        isCurrentlyVisible = false
        springTimer?.invalidate()
        springTimer = nil

        if !animated {
            orderOut(nil)
            return
        }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.16
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            self.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            guard let self = self, !self.isCurrentlyVisible else { return }
            self.orderOut(nil)
            self.alphaValue = 1.0
            self.cursorView.ripples.removeAll()
        })
    }

    private func showIfNeeded() {
        if !isCurrentlyVisible {
            isCurrentlyVisible = true
            if !isVisible {
                alphaValue = 0.0
                orderFrontRegardless()
                NSAnimationContext.runAnimationGroup { ctx in
                    ctx.duration = 0.12
                    ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    self.animator().alphaValue = 1.0
                }
            } else {
                alphaValue = 1.0
                orderFrontRegardless()
            }
        }
    }

    private func startSpringTimer() {
        if springTimer != nil { return }
        lastTickTime = CACurrentMediaTime()
        let t = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
            self?.stepSpring()
        }
        RunLoop.main.add(t, forMode: .common)
        springTimer = t
    }

    private func stepSpring() {
        let now = CACurrentMediaTime()
        let dt = CGFloat(min(0.033, max(0.004, now - lastTickTime)))
        lastTickTime = now

        // 60fps 阻尼弹簧插值（ζ ≈ 0.87）
        let stiffness: CGFloat = 260.0
        let damping: CGFloat = 28.0
        let dx = targetPos.x - currentPos.x
        let dy = targetPos.y - currentPos.y
        let ax = stiffness * dx - damping * velocity.x
        let ay = stiffness * dy - damping * velocity.y
        velocity.x += ax * dt
        velocity.y += ay * dt
        currentPos.x += velocity.x * dt
        currentPos.y += velocity.y * dt

        let dist = hypot(targetPos.x - currentPos.x, targetPos.y - currentPos.y)
        let speed = hypot(velocity.x, velocity.y)
        let settled = dist < 0.25 && speed < 1.0
        if settled {
            currentPos = targetPos
            velocity = .zero
        }

        // 清理过期点击涟漪
        cursorView.ripples.removeAll { (now - $0.startedAt) > 0.52 }
        if !cursorView.ripples.isEmpty {
            cursorView.needsDisplay = true
        }

        applyWindowPosition()

        if settled && cursorView.ripples.isEmpty {
            springTimer?.invalidate()
            springTimer = nil
        }
    }

    private func applyWindowPosition() {
        guard let targetScreen = targetScreen ?? NSScreen.screens.first ?? NSScreen.main else { return }
        let flipLeft = currentPos.x > targetScreen.frame.width - 210
        let flipUp = currentPos.y > targetScreen.frame.height - 86
        let tip = CGPoint(x: flipLeft ? 244 : 34, y: flipUp ? 74 : 34)
        cursorView.flipCapsuleLeft = flipLeft
        cursorView.flipCapsuleUp = flipUp
        cursorView.tipOffset = tip

        let appKitTip = HUDGeometry.serverPointToAppKit(
            x: Double(currentPos.x),
            y: Double(currentPos.y),
            on: targetScreen
        )
        let origin = NSPoint(
            x: round(appKitTip.x - tip.x),
            y: round(appKitTip.y - (panelSize.height - tip.y))
        )
        if frame.origin != origin {
            setFrameOrigin(origin)
        }
    }
}

// MARK: - 悬浮可单条点 × 清除的磨砂玻璃标注卡片（PlatterGlassCardPanel）

final class PlatterCloseBadgeButton: NSButton {
    var onHoverChanged: ((Bool) -> Void)?
    private var isHovered = false
    private var tracking: NSTrackingArea?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        isBordered = false
        bezelStyle = .regularSquare
        setButtonType(.momentaryChange)
        imagePosition = .imageOnly
        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.masksToBounds = true
        layer?.borderWidth = 1.0
        let cfg = NSImage.SymbolConfiguration(pointSize: 9.5, weight: .bold)
        if let img = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Dismiss")?.withSymbolConfiguration(cfg) {
            img.isTemplate = true
            self.image = img
        }
        updateStyle()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        isHovered = true
        updateStyle()
        onHoverChanged?(true)
    }

    override func mouseExited(with event: NSEvent) {
        isHovered = false
        updateStyle()
        onHoverChanged?(false)
    }

    private func updateStyle() {
        layer?.backgroundColor = (isHovered
            ? NSColor(srgbRed: 0.94, green: 0.27, blue: 0.34, alpha: 0.95)
            : NSColor(srgbRed: 0.12, green: 0.15, blue: 0.22, alpha: 0.92)).cgColor
        layer?.borderColor = NSColor(white: 1.0, alpha: isHovered ? 0.45 : 0.26).cgColor
        contentTintColor = .white
    }
}

final class PlatterGlassCardView: NSView {
    var onDismiss: (() -> Void)?

    private let shadowView = NSView(frame: .zero)
    private let glassView = NSVisualEffectView(frame: .zero)
    private let tintView = NSView(frame: .zero)
    private let textField = NSTextField(wrappingLabelWithString: "")
    private let closeButton = PlatterCloseBadgeButton(frame: .zero)

    private var accentColor = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 1.0)
    private var hoverTracking: NSTrackingArea?
    private var isCardHovered = false
    private var isBadgeHovered = false
    private var mouseDownInCard = false

    let shadowPad: CGFloat = 12
    private let cornerRadius: CGFloat = 12

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        setupSublayers()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func setupSublayers() {
        shadowView.wantsLayer = true
        shadowView.layer?.backgroundColor = NSColor.clear.cgColor
        shadowView.layer?.shadowColor = NSColor.black.cgColor
        shadowView.layer?.shadowOpacity = 0.34
        shadowView.layer?.shadowRadius = 10
        shadowView.layer?.shadowOffset = CGSize(width: 0, height: -3)
        addSubview(shadowView)

        glassView.appearance = NSAppearance(named: .darkAqua)
        glassView.material = .hudWindow
        glassView.blendingMode = .behindWindow
        glassView.state = .active
        glassView.maskImage = makeRoundedMaskImage(cornerRadius: cornerRadius)
        glassView.wantsLayer = true
        glassView.layer?.cornerRadius = cornerRadius
        glassView.layer?.masksToBounds = true
        shadowView.addSubview(glassView)

        tintView.autoresizingMask = [.width, .height]
        tintView.wantsLayer = true
        tintView.layer?.cornerRadius = cornerRadius
        tintView.layer?.backgroundColor = NSColor(srgbRed: 0.05, green: 0.08, blue: 0.15, alpha: 0.74).cgColor
        tintView.layer?.borderWidth = 1.35
        glassView.addSubview(tintView)

        textField.textColor = NSColor(white: 1.0, alpha: 0.96)
        textField.isEditable = false
        textField.isSelectable = false
        glassView.addSubview(textField)

        closeButton.alphaValue = 0.0
        closeButton.target = self
        closeButton.action = #selector(handleCloseTap)
        closeButton.onHoverChanged = { [weak self] inside in
            self?.isBadgeHovered = inside
            self?.refreshHoverState()
        }
        addSubview(closeButton)
    }

    func configure(text: String, colorHex: String, fontSize: Double, cardSize: NSSize) {
        accentColor = colorFromHex(colorHex, alpha: 1.0)
        let font = NSFont.systemFont(ofSize: CGFloat(max(12.5, min(22.0, fontSize))), weight: .semibold)
        textField.font = font
        textField.stringValue = text

        let cardRect = NSRect(x: shadowPad, y: shadowPad, width: cardSize.width, height: cardSize.height)
        shadowView.frame = cardRect
        shadowView.layer?.shadowPath = CGPath(
            roundedRect: CGRect(origin: .zero, size: cardSize),
            cornerWidth: cornerRadius,
            cornerHeight: cornerRadius,
            transform: nil
        )
        glassView.frame = shadowView.bounds
        textField.frame = NSRect(x: 12, y: 7, width: cardSize.width - 24, height: cardSize.height - 14)

        // 左上角（AppKit 坐标系 y 在 cardRect.maxY 附近）
        closeButton.frame = NSRect(
            x: shadowPad - 7,
            y: shadowPad + cardSize.height - 13,
            width: 20,
            height: 20
        )
        refreshHoverState()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = hoverTracking { removeTrackingArea(t) }
        let areaRect = shadowView.frame.union(closeButton.frame)
        let area = NSTrackingArea(
            rect: areaRect,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        hoverTracking = area
    }

    override func mouseEntered(with event: NSEvent) {
        isCardHovered = true
        NSCursor.pointingHand.set()
        refreshHoverState()
    }

    override func mouseExited(with event: NSEvent) {
        isCardHovered = false
        NSCursor.arrow.set()
        refreshHoverState()
    }

    override func mouseDown(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        mouseDownInCard = shadowView.frame.contains(pt)
    }

    override func mouseUp(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        let clicked = mouseDownInCard && shadowView.frame.contains(pt)
        mouseDownInCard = false
        if clicked {
            onDismiss?()
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        if closeButton.alphaValue > 0.05 && closeButton.frame.contains(local) {
            return closeButton
        }
        if shadowView.frame.contains(local) {
            return super.hitTest(point) ?? self
        }
        return nil
    }

    private func refreshHoverState() {
        let hovered = isCardHovered || isBadgeHovered
        tintView.layer?.borderColor = accentColor.withAlphaComponent(hovered ? 0.98 : 0.74).cgColor
        tintView.layer?.backgroundColor = NSColor(
            srgbRed: 0.06,
            green: 0.09,
            blue: 0.17,
            alpha: hovered ? 0.84 : 0.72
        ).cgColor
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.12
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            self.closeButton.animator().alphaValue = hovered ? 1.0 : 0.0
        }
    }

    @objc private func handleCloseTap() {
        onDismiss?()
    }
}

final class PlatterGlassCardPanel: NSPanel {
    let annotationId: String
    private(set) var lastAnnotation: OverlayAnnotation?
    private(set) var serverCardRect: CGRect = .zero
    private let cardView = PlatterGlassCardView(frame: .zero)
    private var isDismissing = false

    init(annotation: OverlayAnnotation, on screen: NSScreen, onDismiss: @escaping (String) -> Void) {
        self.annotationId = annotation.id
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 200, height: 60),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isReleasedWhenClosed = false
        appearance = NSAppearance(named: .darkAqua)
        level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue + 1)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        cardView.onDismiss = { [weak self] in
            guard let self = self else { return }
            onDismiss(self.annotationId)
        }
        contentView = cardView
        update(annotation: annotation, on: screen)
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    func update(annotation: OverlayAnnotation, on screen: NSScreen) {
        guard lastAnnotation != annotation else { return }
        lastAnnotation = annotation

        let font = NSFont.systemFont(ofSize: CGFloat(max(12.5, min(22.0, annotation.size))), weight: .semibold)
        let attr = NSAttributedString(string: annotation.text, attributes: [.font: font])
        let textBounds = attr.boundingRect(
            with: NSSize(width: 256, height: 220),
            options: [.usesLineFragmentOrigin, .usesFontLeading]
        ).size

        let cardSize = NSSize(
            width: ceil(max(84, min(280, textBounds.width + 24))),
            height: ceil(max(34, textBounds.height + 16))
        )
        let pad = cardView.shadowPad
        let panelSize = NSSize(width: cardSize.width + pad * 2, height: cardSize.height + pad * 2)

        let topLeftAppKit = HUDGeometry.serverPointToAppKit(x: annotation.x, y: annotation.y, on: screen)
        let desiredCardOrigin = NSPoint(x: topLeftAppKit.x, y: topLeftAppKit.y - cardSize.height)
        let clampedCardOrigin = HUDGeometry.clampedOrigin(desiredCardOrigin, size: cardSize, inside: screen.frame, padding: 8)
        let panelOrigin = NSPoint(x: clampedCardOrigin.x - pad, y: clampedCardOrigin.y - pad)

        let clampedTopLeftServer = HUDGeometry.appKitPointToServer(
            NSPoint(x: clampedCardOrigin.x, y: clampedCardOrigin.y + cardSize.height),
            on: screen
        )
        self.serverCardRect = CGRect(
            x: clampedTopLeftServer.x,
            y: clampedTopLeftServer.y,
            width: cardSize.width,
            height: cardSize.height
        )

        setFrame(NSRect(origin: panelOrigin, size: panelSize), display: true)
        cardView.frame = NSRect(origin: .zero, size: panelSize)
        cardView.configure(
            text: annotation.text,
            colorHex: annotation.color,
            fontSize: annotation.size,
            cardSize: cardSize
        )
        cardView.updateTrackingAreas()
    }

    func presentAnimated() {
        guard !isVisible else { return }
        alphaValue = 0.0
        orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.16
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            self.animator().alphaValue = 1.0
        }
    }

    func dismissAnimated(completion: (() -> Void)? = nil) {
        if isDismissing { return }
        isDismissing = true
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.13
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            self.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            self?.orderOut(nil)
            self?.close()
            completion?()
        })
    }

    func closeImmediately() {
        isDismissing = true
        orderOut(nil)
        close()
    }
}

// MARK: - 执行态迷你进度胶囊（LiveStepPillPanel）

final class LiveStepPillPanel: NSPanel, NSTextFieldDelegate {
    var onPauseResume: (() -> Void)?
    var onRequestSteerFocus: (() -> Void)?
    var onSteerSubmit: ((String) -> Void)?
    var onSteerCollapse: (() -> Void)?
    var onStop: (() -> Void)?
    var onBargeIn: (() -> Void)?
    var onLiveStop: (() -> Void)?

    private let shadowPad: CGFloat = 14
    private let pillWidth: CGFloat = 436
    private let mainRowHeight: CGFloat = 42
    private let steerRowHeight: CGFloat = 40
    private let cornerRadius: CGFloat = 17

    private let rootCanvas = NSView(frame: .zero)
    private let shadowWrapper = NSView(frame: .zero)
    private let glassView = NSVisualEffectView(frame: .zero)
    private let tintOverlay = NSView(frame: .zero)

    private let orbView = BlossomOrbView(frame: .zero)
    private let stepLabel = NSTextField(labelWithString: "")
    private let pauseResumeButton = GlassIconButton(frame: .zero)
    private let steerButton = GlassIconButton(frame: .zero)
    private let stopButton = GlassIconButton(frame: .zero)
    private let bargeInButton = LiveCapsuleActionButton(frame: .zero)
    private let liveStopButton = LiveCapsuleActionButton(frame: .zero)

    private let steerDivider = NSView(frame: .zero)
    private let steerField = ComposerTextField(frame: .zero)
    private let steerSendButton = GlassIconButton(frame: .zero)
    private let steerCloseButton = GlassIconButton(frame: .zero)

    private(set) var isSteerExpanded = false
    private(set) var isPausedState = false
    private(set) var isLiveCompanionState = false
    private var isTaskWorkingState = false
    private var isEnglish = false
    private var lastAnchorScreen: NSScreen?
    private var presentationGeneration: UInt64 = 0
    private var shouldBeVisible = false
    private var palette = AppTheme.current.palette

    init() {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 464, height: 70),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isReleasedWhenClosed = false
        appearance = NSAppearance(named: .darkAqua)
        level = NSWindow.Level(rawValue: NSWindow.Level.floating.rawValue + 1)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        isMovableByWindowBackground = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        setupViews()
    }

    override var canBecomeKey: Bool { isSteerExpanded }
    override var canBecomeMain: Bool { false }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if isSteerExpanded && steerField.performKeyEquivalent(with: event) {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    private func setupViews() {
        rootCanvas.wantsLayer = true
        rootCanvas.layer?.backgroundColor = NSColor.clear.cgColor

        shadowWrapper.wantsLayer = true
        shadowWrapper.layer?.backgroundColor = NSColor.clear.cgColor
        shadowWrapper.layer?.cornerRadius = cornerRadius
        shadowWrapper.layer?.masksToBounds = false
        shadowWrapper.layer?.shadowColor = NSColor.black.cgColor
        shadowWrapper.layer?.shadowOpacity = 0.30
        shadowWrapper.layer?.shadowRadius = 12
        shadowWrapper.layer?.shadowOffset = CGSize(width: 0, height: -4)
        rootCanvas.addSubview(shadowWrapper)

        glassView.appearance = NSAppearance(named: .darkAqua)
        glassView.material = .hudWindow
        glassView.blendingMode = .behindWindow
        glassView.state = .active
        glassView.maskImage = makeRoundedMaskImage(cornerRadius: cornerRadius)
        glassView.wantsLayer = true
        glassView.layer?.cornerRadius = cornerRadius
        glassView.layer?.masksToBounds = true
        shadowWrapper.addSubview(glassView)

        tintOverlay.autoresizingMask = [.width, .height]
        tintOverlay.wantsLayer = true
        tintOverlay.layer?.cornerRadius = cornerRadius
        tintOverlay.layer?.masksToBounds = true
        tintOverlay.layer?.backgroundColor = NSColor(srgbRed: 0.08, green: 0.09, blue: 0.13, alpha: 0.72).cgColor
        tintOverlay.layer?.borderWidth = 1.0
        tintOverlay.layer?.borderColor = NSColor(white: 1.0, alpha: 0.18).cgColor
        glassView.addSubview(tintOverlay)

        orbView.state = .working
        glassView.addSubview(orbView)

        stepLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        stepLabel.textColor = NSColor(white: 1.0, alpha: 0.94)
        stepLabel.lineBreakMode = .byTruncatingTail
        glassView.addSubview(stepLabel)

        pauseResumeButton.cornerRadiusValue = 13
        pauseResumeButton.target = self
        pauseResumeButton.action = #selector(handlePauseResumeTap)
        glassView.addSubview(pauseResumeButton)

        steerButton.cornerRadiusValue = 13
        steerButton.target = self
        steerButton.action = #selector(handleSteerToggleTap)
        glassView.addSubview(steerButton)

        stopButton.cornerRadiusValue = 13
        stopButton.restBackgroundColor = NSColor(srgbRed: 0.94, green: 0.27, blue: 0.27, alpha: 0.85)
        stopButton.hoverBackgroundColor = NSColor(srgbRed: 0.97, green: 0.35, blue: 0.35, alpha: 1.0)
        stopButton.setSymbol("stop.fill", pointSize: 10.5, weight: .bold, tint: .white)
        stopButton.target = self
        stopButton.action = #selector(handleStopTap)
        glassView.addSubview(stopButton)

        bargeInButton.cornerRadiusValue = 12
        bargeInButton.restBackgroundColor = NSColor(srgbRed: 0.22, green: 0.65, blue: 0.98, alpha: 0.30)
        bargeInButton.hoverBackgroundColor = NSColor(srgbRed: 0.22, green: 0.72, blue: 1.0, alpha: 0.48)
        bargeInButton.target = self
        bargeInButton.action = #selector(handleBargeInTap)
        bargeInButton.isHidden = true
        glassView.addSubview(bargeInButton)

        liveStopButton.cornerRadiusValue = 12
        liveStopButton.restBackgroundColor = NSColor(srgbRed: 0.94, green: 0.27, blue: 0.27, alpha: 0.82)
        liveStopButton.hoverBackgroundColor = NSColor(srgbRed: 0.97, green: 0.35, blue: 0.35, alpha: 0.98)
        liveStopButton.target = self
        liveStopButton.action = #selector(handleLiveStopTap)
        liveStopButton.isHidden = true
        glassView.addSubview(liveStopButton)

        steerDivider.wantsLayer = true
        steerDivider.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.10).cgColor
        steerDivider.isHidden = true
        glassView.addSubview(steerDivider)

        steerField.isEditable = true
        steerField.isSelectable = true
        steerField.allowsEditingTextAttributes = false
        steerField.importsGraphics = false
        steerField.isBordered = false
        steerField.drawsBackground = false
        steerField.focusRingType = .none
        steerField.textColor = .white
        steerField.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        steerField.cell?.usesSingleLineMode = true
        steerField.cell?.lineBreakMode = .byTruncatingHead
        steerField.delegate = self
        steerField.isHidden = true
        glassView.addSubview(steerField)

        steerSendButton.cornerRadiusValue = 12
        steerSendButton.restBackgroundColor = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.92)
        steerSendButton.hoverBackgroundColor = NSColor(srgbRed: 0.35, green: 0.80, blue: 0.99, alpha: 1.0)
        steerSendButton.setSymbol("arrow.up", pointSize: 11.5, weight: .bold, tint: NSColor(srgbRed: 0.04, green: 0.07, blue: 0.12, alpha: 1.0))
        steerSendButton.target = self
        steerSendButton.action = #selector(handleSteerSendTap)
        steerSendButton.isHidden = true
        glassView.addSubview(steerSendButton)

        steerCloseButton.cornerRadiusValue = 12
        steerCloseButton.setSymbol("xmark", pointSize: 10.5, weight: .semibold, tint: NSColor(white: 1.0, alpha: 0.65))
        steerCloseButton.target = self
        steerCloseButton.action = #selector(handleSteerCloseTap)
        steerCloseButton.isHidden = true
        glassView.addSubview(steerCloseButton)

        contentView = rootCanvas
        applyTheme(palette)
        refreshControls()
        layoutContent(animated: false, repositionOn: nil)
    }

    func applyTheme(_ p: NativeThemePalette) {
        palette = p
        appearance = p.appearance
        shadowWrapper.layer?.shadowOpacity = p.shadowOpacity
        glassView.appearance = p.appearance
        glassView.material = p.glassMaterial
        tintOverlay.layer?.backgroundColor = p.panelTintCG
        tintOverlay.layer?.borderColor = p.glassBorderCG
        stepLabel.textColor = p.primaryText
        steerDivider.layer?.backgroundColor = p.dividerCG
        steerField.textColor = p.primaryText
        steerSendButton.restBackgroundColor = p.accentStrongBG
        steerSendButton.hoverBackgroundColor = p.accentColor
        steerSendButton.setSymbol("arrow.up", pointSize: 11.5, weight: .bold, tint: p.accentButtonLabel)
        steerSendButton.updateAppearance()
        steerCloseButton.restBackgroundColor = p.subtleBG
        steerCloseButton.hoverBackgroundColor = p.subtleHoverBG
        steerCloseButton.setSymbol("xmark", pointSize: 10.5, weight: .semibold, tint: p.secondaryText)
        steerCloseButton.updateAppearance()
        bargeInButton.restBackgroundColor = p.accentSoftBG
        bargeInButton.hoverBackgroundColor = p.accentSoftHoverBG
        refreshControls()
    }

    func update(
        stepText: String,
        paused: Bool,
        isLive: Bool = false,
        isWorkingTask: Bool = true,
        isEnglish: Bool,
        on screen: NSScreen
    ) {
        self.isEnglish = isEnglish
        self.isPausedState = paused
        self.isLiveCompanionState = isLive
        self.isTaskWorkingState = isWorkingTask
        if !isWorkingTask && isSteerExpanded {
            isSteerExpanded = false
            steerField.stringValue = ""
            makeFirstResponder(nil)
        }
        stepLabel.stringValue = stepText
        orbView.state = isLive ? .live : (paused ? .idle : .working)
        refreshControls()

        let shouldReposition = !isVisible || lastAnchorScreen !== screen
        lastAnchorScreen = screen
        layoutContent(animated: isVisible, repositionOn: shouldReposition ? screen : nil)
    }

    func presentIfNeeded(on screen: NSScreen) {
        shouldBeVisible = true
        presentationGeneration &+= 1
        if !isVisible {
            lastAnchorScreen = screen
            layoutContent(animated: false, repositionOn: screen)
            alphaValue = 0.0
            orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.animator().alphaValue = 1.0
            }
        } else if alphaValue < 0.99 {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.12
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.animator().alphaValue = 1.0
            }
        }
    }

    func dismissAnimated() {
        if isSteerExpanded {
            isSteerExpanded = false
            steerField.stringValue = ""
        }
        shouldBeVisible = false
        presentationGeneration &+= 1
        let dismissGen = presentationGeneration
        guard isVisible else { return }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.14
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            self.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            guard let self = self,
                  !self.shouldBeVisible,
                  self.presentationGeneration == dismissGen else { return }
            self.orderOut(nil)
            self.alphaValue = 1.0
        })
    }

    func focusSteerField() {
        guard isSteerExpanded else { return }
        makeKeyAndOrderFront(nil)
        makeFirstResponder(steerField)
    }

    func collapseSteer(notifyCollapse: Bool = false) {
        guard isSteerExpanded else { return }
        isSteerExpanded = false
        steerField.stringValue = ""
        makeFirstResponder(nil)
        refreshControls()
        layoutContent(animated: true, repositionOn: nil)
        if notifyCollapse {
            onSteerCollapse?()
        }
    }

    private func refreshControls() {
        if isPausedState {
            pauseResumeButton.restBackgroundColor = NSColor(srgbRed: 0.10, green: 0.72, blue: 0.48, alpha: 0.85)
            pauseResumeButton.hoverBackgroundColor = NSColor(srgbRed: 0.14, green: 0.82, blue: 0.56, alpha: 0.96)
            pauseResumeButton.setSymbol("play.fill", pointSize: 10.5, weight: .bold, tint: .white)
            pauseResumeButton.toolTip = isEnglish ? "Resume task" : "继续执行"
        } else {
            pauseResumeButton.restBackgroundColor = palette.subtleBG
            pauseResumeButton.hoverBackgroundColor = palette.subtleHoverBG
            pauseResumeButton.setSymbol("pause.fill", pointSize: 10.5, weight: .bold, tint: palette.primaryText)
            pauseResumeButton.toolTip = isEnglish ? "Pause task" : "暂停执行"
        }
        pauseResumeButton.updateAppearance()

        steerButton.restBackgroundColor = isSteerExpanded
            ? palette.accentSoftBG
            : palette.subtleBG
        steerButton.hoverBackgroundColor = palette.subtleHoverBG
        steerButton.setSymbol(
            "square.and.pencil",
            pointSize: 11.5,
            weight: .medium,
            tint: isSteerExpanded ? palette.accentColor : palette.secondaryText
        )
        steerButton.toolTip = isEnglish ? "Steer / change instruction" : "改指令（实时纠偏）"
        steerButton.updateAppearance()

        stopButton.toolTip = isEnglish ? "Stop task" : "停止任务"
        bargeInButton.setStyledTitle(
            isEnglish ? "Barge-in" : "打断",
            textColor: NSColor(srgbRed: 0.78, green: 0.93, blue: 1.0, alpha: 1.0)
        )
        bargeInButton.toolTip = isEnglish ? "Interrupt Live speech (Barge-in)" : "打断当前 Live 回复"
        bargeInButton.updateAppearance()

        liveStopButton.setStyledTitle(isEnglish ? "Stop" : "停止", textColor: .white)
        liveStopButton.toolTip = isEnglish ? "Stop Live Companion" : "停止 Live 陪伴"
        liveStopButton.updateAppearance()

        steerSendButton.toolTip = isEnglish ? "Send steer instruction (Enter)" : "发送纠偏指令 (Enter)"
        steerCloseButton.toolTip = isEnglish ? "Close (Esc)" : "收起 (Esc)"

        let placeholder = isEnglish ? "Steer agent (Enter to send)..." : "输入纠偏新指令，回车立即介入…"
        steerField.placeholderAttributedString = NSAttributedString(
            string: placeholder,
            attributes: [
                .foregroundColor: NSColor(white: 1.0, alpha: 0.44),
                .font: NSFont.systemFont(ofSize: 13, weight: .regular)
            ]
        )
    }

    private func effectivePillWidth() -> CGFloat {
        if isLiveCompanionState {
            return isTaskWorkingState ? 548 : 458
        }
        return pillWidth
    }

    private func layoutContent(animated: Bool, repositionOn screen: NSScreen?) {
        let activePillWidth = effectivePillWidth()
        let pillH = mainRowHeight + (isSteerExpanded ? steerRowHeight : 0)
        let winW = activePillWidth + shadowPad * 2
        let winH = pillH + shadowPad * 2

        var targetFrame = frame
        targetFrame.size = NSSize(width: winW, height: winH)
        if let screen = screen {
            let vis = screen.visibleFrame
            let desired = NSPoint(
                x: round(vis.midX - winW / 2),
                y: round(vis.maxY - winH - 6)
            )
            let clamped = HUDGeometry.clampedOrigin(desired, size: targetFrame.size, inside: vis, padding: 6)
            targetFrame.origin = clamped
        } else if let curScreen = lastAnchorScreen ?? self.screen ?? HUDGeometry.activeTargetScreen() {
            // 展开/收起纠偏行时保持胶囊顶部稳定，向下扩展
            let topY = frame.maxY
            targetFrame.origin.y = topY - winH
            targetFrame.origin = HUDGeometry.clampedOrigin(targetFrame.origin, size: targetFrame.size, inside: curScreen.visibleFrame, padding: 6)
        }

        let apply = {
            self.setFrame(targetFrame, display: true)
            self.rootCanvas.frame = NSRect(x: 0, y: 0, width: winW, height: winH)
            self.shadowWrapper.frame = NSRect(x: self.shadowPad, y: self.shadowPad, width: activePillWidth, height: pillH)
            self.shadowWrapper.layer?.shadowPath = CGPath(
                roundedRect: CGRect(origin: .zero, size: self.shadowWrapper.bounds.size),
                cornerWidth: self.cornerRadius,
                cornerHeight: self.cornerRadius,
                transform: nil
            )
            self.glassView.frame = self.shadowWrapper.bounds

            let topY = pillH - self.mainRowHeight
            self.orbView.frame = NSRect(x: 12, y: topY + 10, width: 22, height: 22)

            var rx = activePillWidth - 10
            if self.isLiveCompanionState {
                let stopW: CGFloat = self.isEnglish ? 50 : 48
                rx -= stopW
                self.liveStopButton.frame = NSRect(x: rx, y: topY + 9, width: stopW, height: 24)
                self.liveStopButton.isHidden = false

                let bargeW: CGFloat = self.isEnglish ? 68 : 50
                rx -= 5 + bargeW
                self.bargeInButton.frame = NSRect(x: rx, y: topY + 9, width: bargeW, height: 24)
                self.bargeInButton.isHidden = false
            } else {
                self.liveStopButton.isHidden = true
                self.bargeInButton.isHidden = true
            }

            if self.isTaskWorkingState {
                if self.isLiveCompanionState {
                    rx -= 6
                    self.stopButton.isHidden = true
                } else {
                    rx -= 26
                    self.stopButton.frame = NSRect(x: rx, y: topY + 8, width: 26, height: 26)
                    self.stopButton.isHidden = false
                }
                rx -= 5 + 26
                self.steerButton.frame = NSRect(x: rx, y: topY + 8, width: 26, height: 26)
                self.steerButton.isHidden = false
                rx -= 5 + 26
                self.pauseResumeButton.frame = NSRect(x: rx, y: topY + 8, width: 26, height: 26)
                self.pauseResumeButton.isHidden = false
            } else {
                self.stopButton.isHidden = true
                self.steerButton.isHidden = true
                self.pauseResumeButton.isHidden = true
            }

            let labelX: CGFloat = 40
            self.stepLabel.frame = NSRect(x: labelX, y: topY + 12, width: max(80, rx - labelX - 8), height: 18)

            if self.isSteerExpanded && self.isTaskWorkingState {
                self.steerDivider.isHidden = false
                self.steerField.isHidden = false
                self.steerSendButton.isHidden = false
                self.steerCloseButton.isHidden = false

                self.steerDivider.frame = NSRect(x: 12, y: topY, width: activePillWidth - 24, height: 1)
                self.steerCloseButton.frame = NSRect(x: activePillWidth - 10 - 24, y: 8, width: 24, height: 24)
                self.steerSendButton.frame = NSRect(x: activePillWidth - 10 - 24 - 5 - 24, y: 8, width: 24, height: 24)
                self.steerField.frame = NSRect(x: 14, y: 10, width: activePillWidth - 88, height: 20)
            } else {
                self.steerDivider.isHidden = true
                self.steerField.isHidden = true
                self.steerSendButton.isHidden = true
                self.steerCloseButton.isHidden = true
            }
        }

        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.15
                ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                apply()
            }
        } else {
            apply()
        }
    }

    @objc private func handlePauseResumeTap() {
        onPauseResume?()
    }

    @objc private func handleSteerToggleTap() {
        if isSteerExpanded {
            collapseSteer(notifyCollapse: true)
        } else {
            isSteerExpanded = true
            refreshControls()
            layoutContent(animated: true, repositionOn: nil)
            onRequestSteerFocus?()
        }
    }

    @objc private func handleStopTap() {
        onStop?()
    }

    @objc private func handleBargeInTap() {
        onBargeIn?()
    }

    @objc private func handleLiveStopTap() {
        onLiveStop?()
    }

    @objc private func handleSteerSendTap() {
        submitSteerIfReady()
    }

    @objc private func handleSteerCloseTap() {
        collapseSteer(notifyCollapse: true)
    }

    private func submitSteerIfReady() {
        let text = steerField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        collapseSteer(notifyCollapse: true)
        onSteerSubmit?(text)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if textView.hasMarkedText() {
            return false
        }
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            submitSteerIfReady()
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            collapseSteer(notifyCollapse: true)
            return true
        }
        return false
    }
}

// MARK: - 顶部灵动岛 Live 陪伴胶囊面板（LiveCompanionIslandPanel）

final class LiveCompanionIslandPanel: NSPanel {
    enum IslandMood {
        case watching
        case listening
        case speaking
        case executing
    }

    var onToggleMic: (() -> Void)?
    var onBargeIn: (() -> Void)?
    var onStop: (() -> Void)?

    private let islandHeight: CGFloat = 46
    private let cornerRadius: CGFloat = 23
    private let shadowPad: CGFloat = 14

    private let rootCanvas = NSView()
    private let shadowWrapper = NSView()
    private let glassView = NSVisualEffectView()
    private let orbView = LiveGradientOrbView(frame: .zero)
    private let statusLabel = NSTextField(labelWithString: "")
    private let micButton = GlassIconButton(frame: .zero)
    private let bargeInButton = GlassIconButton(frame: .zero)
    private let stopButton = GlassIconButton(frame: .zero)

    private var shouldBeVisible = false
    private var presentationGeneration: UInt64 = 0
    private var lastAnchorScreen: NSScreen?
    private var currentMood: IslandMood = .watching
    private var isMicOn = false
    private var isEnglish = false
    private var palette = AppTheme.current.palette

    init() {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 428, height: 74),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isFloatingPanel = true
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        isMovableByWindowBackground = true
        becomesKeyOnlyIfNeeded = true
        ignoresMouseEvents = true

        rootCanvas.wantsLayer = true
        shadowWrapper.wantsLayer = true
        shadowWrapper.layer?.masksToBounds = false
        shadowWrapper.layer?.shadowColor = NSColor.black.cgColor
        shadowWrapper.layer?.shadowOpacity = 0.42
        shadowWrapper.layer?.shadowRadius = 12
        shadowWrapper.layer?.shadowOffset = NSSize(width: 0, height: -4)
        rootCanvas.addSubview(shadowWrapper)

        glassView.material = .hudWindow
        glassView.blendingMode = .withinWindow
        glassView.state = .active
        glassView.wantsLayer = true
        glassView.layer?.cornerRadius = cornerRadius
        glassView.layer?.masksToBounds = true
        glassView.layer?.borderWidth = 0.75
        glassView.layer?.borderColor = NSColor(white: 1.0, alpha: 0.22).cgColor
        glassView.layer?.backgroundColor = NSColor(srgbRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.78).cgColor
        shadowWrapper.addSubview(glassView)

        glassView.addSubview(orbView)

        statusLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
        statusLabel.textColor = NSColor(white: 0.96, alpha: 1.0)
        statusLabel.lineBreakMode = .byTruncatingTail
        statusLabel.maximumNumberOfLines = 1
        glassView.addSubview(statusLabel)

        micButton.cornerRadiusValue = 14
        micButton.target = self
        micButton.action = #selector(handleMicTap)
        glassView.addSubview(micButton)

        bargeInButton.cornerRadiusValue = 14
        bargeInButton.restBackgroundColor = NSColor(srgbRed: 0.96, green: 0.62, blue: 0.04, alpha: 0.20)
        bargeInButton.hoverBackgroundColor = NSColor(srgbRed: 0.96, green: 0.62, blue: 0.04, alpha: 0.36)
        bargeInButton.setSymbol("hand.raised.fill", pointSize: 11, weight: .semibold, tint: NSColor(srgbRed: 0.99, green: 0.83, blue: 0.38, alpha: 1.0))
        bargeInButton.target = self
        bargeInButton.action = #selector(handleBargeInTap)
        glassView.addSubview(bargeInButton)

        stopButton.cornerRadiusValue = 14
        stopButton.restBackgroundColor = NSColor(srgbRed: 0.94, green: 0.27, blue: 0.36, alpha: 0.22)
        stopButton.hoverBackgroundColor = NSColor(srgbRed: 0.94, green: 0.27, blue: 0.36, alpha: 0.42)
        stopButton.setSymbol("xmark", pointSize: 11, weight: .bold, tint: NSColor(srgbRed: 0.99, green: 0.65, blue: 0.70, alpha: 1.0))
        stopButton.target = self
        stopButton.action = #selector(handleStopTap)
        glassView.addSubview(stopButton)

        contentView = rootCanvas
        applyTheme(palette)
        refreshAppearance(pulsePhase: 0)
        layoutPill(on: nil)
    }

    func applyTheme(_ p: NativeThemePalette) {
        palette = p
        appearance = p.appearance
        shadowWrapper.layer?.shadowOpacity = p.shadowOpacity
        glassView.appearance = p.appearance
        glassView.material = p.glassMaterial
        glassView.layer?.borderColor = p.glassBorderCG
        glassView.layer?.backgroundColor = p.panelTintCG
        statusLabel.textColor = p.primaryText

        bargeInButton.restBackgroundColor = NSColor(srgbRed: 0.96, green: 0.62, blue: 0.04, alpha: p.isDark ? 0.20 : 0.14)
        bargeInButton.hoverBackgroundColor = NSColor(srgbRed: 0.96, green: 0.62, blue: 0.04, alpha: p.isDark ? 0.36 : 0.24)
        bargeInButton.setSymbol("hand.raised.fill", pointSize: 11, weight: .semibold, tint: p.warnText)
        bargeInButton.updateAppearance()

        stopButton.restBackgroundColor = NSColor(srgbRed: 0.94, green: 0.27, blue: 0.36, alpha: p.isDark ? 0.22 : 0.14)
        stopButton.hoverBackgroundColor = NSColor(srgbRed: 0.94, green: 0.27, blue: 0.36, alpha: p.isDark ? 0.42 : 0.24)
        stopButton.setSymbol("xmark", pointSize: 11, weight: .bold, tint: p.dangerText)
        stopButton.updateAppearance()
        refreshAppearance(pulsePhase: 0)
    }

    func update(
        text: String,
        mood: IslandMood,
        micOn: Bool,
        isEnglish: Bool,
        pulsePhase: Int,
        on screen: NSScreen
    ) {
        self.currentMood = mood
        self.isMicOn = micOn
        self.isEnglish = isEnglish
        statusLabel.stringValue = text
        refreshAppearance(pulsePhase: pulsePhase)

        let shouldReposition = !isVisible || lastAnchorScreen !== screen
        lastAnchorScreen = screen
        layoutPill(on: shouldReposition ? screen : nil)
    }

    func refreshAppearance(pulsePhase: Int) {
        let wave = 0.5 - 0.5 * cos(Double(pulsePhase) * (.pi / 6.0))
        let orbMood: LiveGradientOrbView.Mood
        switch currentMood {
        case .listening:
            orbMood = .listening
        case .speaking:
            orbMood = .speaking
        case .executing:
            orbMood = .executing
        case .watching:
            orbMood = .watching
        }
        orbView.update(mood: orbMood, pulsePhase: pulsePhase)

        if isMicOn {
            micButton.restBackgroundColor = NSColor(srgbRed: 0.06, green: 0.73, blue: 0.51, alpha: (palette.isDark ? 0.32 : 0.18) + 0.14 * wave)
            micButton.hoverBackgroundColor = NSColor(srgbRed: 0.06, green: 0.73, blue: 0.51, alpha: palette.isDark ? 0.52 : 0.30)
            micButton.setSymbol("mic.fill", pointSize: 11.5, weight: .semibold, tint: palette.successText)
            micButton.toolTip = isEnglish ? "Mute microphone" : "点击闭麦"
        } else {
            micButton.restBackgroundColor = palette.subtleBG
            micButton.hoverBackgroundColor = palette.subtleHoverBG
            micButton.setSymbol("mic.slash.fill", pointSize: 11, weight: .medium, tint: palette.secondaryText)
            micButton.toolTip = isEnglish ? "Turn on microphone" : "手动开启麦克风"
        }
        micButton.updateAppearance()
        bargeInButton.toolTip = isEnglish ? "Interrupt Live reply" : "打断当前播报"
        bargeInButton.updateAppearance()
        stopButton.toolTip = isEnglish ? "End Live Companion (Esc × 2)" : "结束实时陪伴 (Esc × 2)"
        stopButton.updateAppearance()
    }

    private func layoutPill(on screen: NSScreen?) {
        let textW = ceil(statusLabel.attributedStringValue.size().width)
        let desiredPillW = min(440, max(360, textW + 148))
        let winW = desiredPillW + shadowPad * 2
        let winH = islandHeight + shadowPad * 2

        var targetFrame = frame
        targetFrame.size = NSSize(width: winW, height: winH)
        if let screen = screen {
            let vis = screen.visibleFrame
            let desired = NSPoint(
                x: round(vis.midX - winW / 2),
                y: round(vis.maxY - islandHeight - shadowPad - 14)
            )
            targetFrame.origin = HUDGeometry.clampedOrigin(desired, size: targetFrame.size, inside: vis, padding: 6)
        }

        setFrame(targetFrame, display: true)
        rootCanvas.frame = NSRect(x: 0, y: 0, width: winW, height: winH)
        shadowWrapper.frame = NSRect(x: shadowPad, y: shadowPad, width: desiredPillW, height: islandHeight)
        shadowWrapper.layer?.shadowPath = CGPath(
            roundedRect: CGRect(origin: .zero, size: shadowWrapper.bounds.size),
            cornerWidth: cornerRadius,
            cornerHeight: cornerRadius,
            transform: nil
        )
        glassView.frame = shadowWrapper.bounds

        orbView.frame = NSRect(x: 15, y: (islandHeight - 13) / 2, width: 13, height: 13)
        let btnSize: CGFloat = 28
        let btnY = (islandHeight - btnSize) / 2
        stopButton.frame = NSRect(x: desiredPillW - 10 - btnSize, y: btnY, width: btnSize, height: btnSize)
        bargeInButton.frame = NSRect(x: stopButton.frame.minX - 6 - btnSize, y: btnY, width: btnSize, height: btnSize)
        micButton.frame = NSRect(x: bargeInButton.frame.minX - 6 - btnSize, y: btnY, width: btnSize, height: btnSize)
        statusLabel.frame = NSRect(x: 35, y: (islandHeight - 17) / 2, width: max(120, micButton.frame.minX - 43), height: 17)
    }

    func presentIfNeeded(on screen: NSScreen) {
        shouldBeVisible = true
        presentationGeneration &+= 1
        ignoresMouseEvents = false
        if !isVisible {
            lastAnchorScreen = screen
            layoutPill(on: screen)
            alphaValue = 0.0
            orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.animator().alphaValue = 1.0
            }
        } else if alphaValue < 0.99 {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.12
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.animator().alphaValue = 1.0
            }
        }
    }

    func dismissAnimated() {
        shouldBeVisible = false
        presentationGeneration &+= 1
        let dismissGen = presentationGeneration
        ignoresMouseEvents = true
        guard isVisible else { return }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.14
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            self.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            guard let self = self,
                  !self.shouldBeVisible,
                  self.presentationGeneration == dismissGen else { return }
            self.orderOut(nil)
            self.alphaValue = 1.0
        })
    }

    @objc private func handleMicTap() {
        onToggleMic?()
    }

    @objc private func handleBargeInTap() {
        onBargeIn?()
    }

    @objc private func handleStopTap() {
        onStop?()
    }
}

// MARK: - Ask 只读问屏多轮追问与一键转执行卡片（AskResultPanel）

struct AskConversationTurn {
    let id: String?
    let question: String
    var answer: String
    var isLoading: Bool
    var isError: Bool
}

final class AskResultPanel: NSPanel, NSTextFieldDelegate {
    var onDismiss: (() -> Void)?
    var onRequestFollowUpFocus: (() -> Void)?
    var onFollowUpSubmit: ((String, String?) -> Void)?
    var onRunAsAction: ((String?, String?, String?, String?) -> Void)?

    private let shadowPad: CGFloat = 16
    private let cardWidth: CGFloat = 580
    private let cornerRadius: CGFloat = 16
    private let headerHeight: CGFloat = 38
    private let footerHeight: CGFloat = 46

    private let rootCanvas = NSView(frame: .zero)
    private let shadowWrapper = NSView(frame: .zero)
    private let glassView = NSVisualEffectView(frame: .zero)
    private let tintOverlay = NSView(frame: .zero)

    private let badgeIcon = NSImageView(frame: .zero)
    private let questionLabel = NSTextField(labelWithString: "")
    private let copyButton = ConfirmPillButton(frame: .zero)
    private let closeButton = GlassIconButton(frame: .zero)
    private let divider = NSView(frame: .zero)
    private let scrollView = NSScrollView(frame: .zero)
    private let textView = NSTextView(frame: .zero)

    private let footerDivider = NSView(frame: .zero)
    private let followUpContainer = NSView(frame: .zero)
    private let followUpField = ComposerTextField(frame: .zero)
    private let followUpSendButton = GlassIconButton(frame: .zero)
    private let runAsActionButton = ConfirmPillButton(frame: .zero)

    private var turns: [AskConversationTurn] = []
    private(set) var conversationId: String?
    private(set) var latestAskId: String?
    private var currentAnswerText = ""
    private var isEnglish = false
    private var copyResetWork: DispatchWorkItem?
    private var presentationGeneration: UInt64 = 0
    private var shouldBeVisible = false
    private var palette = AppTheme.current.palette

    init() {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 612, height: 226),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isReleasedWhenClosed = false
        appearance = NSAppearance(named: .darkAqua)
        level = .floating
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        isMovableByWindowBackground = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        setupViews()
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown || event.type == .rightMouseDown {
            let pt = event.locationInWindow
            let containerRect = followUpContainer.convert(followUpContainer.bounds, to: nil)
            if containerRect.contains(pt) {
                onRequestFollowUpFocus?()
            }
        }
        super.sendEvent(event)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if followUpField.performKeyEquivalent(with: event) {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    private func setupViews() {
        rootCanvas.wantsLayer = true
        rootCanvas.layer?.backgroundColor = NSColor.clear.cgColor

        shadowWrapper.wantsLayer = true
        shadowWrapper.layer?.backgroundColor = NSColor.clear.cgColor
        shadowWrapper.layer?.cornerRadius = cornerRadius
        shadowWrapper.layer?.masksToBounds = false
        shadowWrapper.layer?.shadowColor = NSColor.black.cgColor
        shadowWrapper.layer?.shadowOpacity = 0.34
        shadowWrapper.layer?.shadowRadius = 14
        shadowWrapper.layer?.shadowOffset = CGSize(width: 0, height: -4)
        rootCanvas.addSubview(shadowWrapper)

        glassView.appearance = NSAppearance(named: .darkAqua)
        glassView.material = .hudWindow
        glassView.blendingMode = .behindWindow
        glassView.state = .active
        glassView.maskImage = makeRoundedMaskImage(cornerRadius: cornerRadius)
        glassView.wantsLayer = true
        glassView.layer?.cornerRadius = cornerRadius
        glassView.layer?.masksToBounds = true
        shadowWrapper.addSubview(glassView)

        tintOverlay.autoresizingMask = [.width, .height]
        tintOverlay.wantsLayer = true
        tintOverlay.layer?.cornerRadius = cornerRadius
        tintOverlay.layer?.masksToBounds = true
        tintOverlay.layer?.backgroundColor = NSColor(srgbRed: 0.07, green: 0.09, blue: 0.14, alpha: 0.78).cgColor
        tintOverlay.layer?.borderWidth = 1.0
        tintOverlay.layer?.borderColor = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.34).cgColor
        glassView.addSubview(tintOverlay)

        let cfg = NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
        if let sym = NSImage(systemSymbolName: "questionmark.bubble", accessibilityDescription: "Ask")?.withSymbolConfiguration(cfg) {
            sym.isTemplate = true
            badgeIcon.image = sym
            badgeIcon.contentTintColor = NSColor(srgbRed: 0.38, green: 0.82, blue: 1.0, alpha: 1.0)
        }
        glassView.addSubview(badgeIcon)

        questionLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
        questionLabel.textColor = NSColor(white: 1.0, alpha: 0.86)
        questionLabel.lineBreakMode = .byTruncatingTail
        glassView.addSubview(questionLabel)

        copyButton.normalBG = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.22)
        copyButton.hoverBG = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.38)
        copyButton.borderColor = NSColor(srgbRed: 0.38, green: 0.82, blue: 1.0, alpha: 0.45)
        copyButton.labelColor = NSColor(white: 1.0, alpha: 0.95)
        copyButton.title = "复制"
        copyButton.target = self
        copyButton.action = #selector(handleCopyTap)
        glassView.addSubview(copyButton)

        closeButton.cornerRadiusValue = 12
        closeButton.setSymbol("xmark", pointSize: 11, weight: .semibold, tint: NSColor(white: 1.0, alpha: 0.75))
        closeButton.target = self
        closeButton.action = #selector(handleCloseTap)
        glassView.addSubview(closeButton)

        divider.wantsLayer = true
        divider.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.09).cgColor
        glassView.addSubview(divider)

        scrollView.drawsBackground = false
        scrollView.borderType = .noBorder
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.scrollerStyle = .overlay

        textView.isEditable = false
        textView.isSelectable = true
        textView.drawsBackground = false
        textView.isRichText = false
        textView.importsGraphics = false
        textView.textContainerInset = NSSize(width: 2, height: 6)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainer?.widthTracksTextView = true
        scrollView.documentView = textView
        glassView.addSubview(scrollView)

        footerDivider.wantsLayer = true
        footerDivider.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.09).cgColor
        glassView.addSubview(footerDivider)

        followUpContainer.wantsLayer = true
        followUpContainer.layer?.cornerRadius = 10
        followUpContainer.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.07).cgColor
        followUpContainer.layer?.borderWidth = 1.0
        followUpContainer.layer?.borderColor = NSColor(white: 1.0, alpha: 0.14).cgColor
        glassView.addSubview(followUpContainer)

        followUpField.isEditable = true
        followUpField.isSelectable = true
        followUpField.allowsEditingTextAttributes = false
        followUpField.importsGraphics = false
        followUpField.isBordered = false
        followUpField.drawsBackground = false
        followUpField.focusRingType = .none
        followUpField.textColor = .white
        followUpField.font = NSFont.systemFont(ofSize: 12.5, weight: .regular)
        followUpField.cell?.usesSingleLineMode = true
        followUpField.cell?.lineBreakMode = .byTruncatingHead
        followUpField.delegate = self
        followUpContainer.addSubview(followUpField)

        followUpSendButton.cornerRadiusValue = 11
        followUpSendButton.restBackgroundColor = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.90)
        followUpSendButton.hoverBackgroundColor = NSColor(srgbRed: 0.35, green: 0.80, blue: 0.99, alpha: 1.0)
        followUpSendButton.setSymbol("arrow.up", pointSize: 11, weight: .bold, tint: NSColor(srgbRed: 0.04, green: 0.07, blue: 0.12, alpha: 1.0))
        followUpSendButton.target = self
        followUpSendButton.action = #selector(handleFollowUpSendTap)
        followUpContainer.addSubview(followUpSendButton)

        runAsActionButton.normalBG = NSColor(srgbRed: 0.08, green: 0.72, blue: 0.48, alpha: 0.28)
        runAsActionButton.hoverBG = NSColor(srgbRed: 0.10, green: 0.82, blue: 0.56, alpha: 0.44)
        runAsActionButton.borderColor = NSColor(srgbRed: 0.22, green: 0.90, blue: 0.65, alpha: 0.55)
        runAsActionButton.labelColor = NSColor(srgbRed: 0.86, green: 1.0, blue: 0.94, alpha: 0.98)
        runAsActionButton.title = "转为执行"
        runAsActionButton.target = self
        runAsActionButton.action = #selector(handleRunAsActionTap)
        glassView.addSubview(runAsActionButton)

        contentView = rootCanvas
        applyTheme(palette)
    }

    func applyTheme(_ p: NativeThemePalette) {
        palette = p
        appearance = p.appearance
        shadowWrapper.layer?.shadowOpacity = p.shadowOpacity
        glassView.appearance = p.appearance
        glassView.material = p.glassMaterial
        tintOverlay.layer?.backgroundColor = p.panelTintCG
        tintOverlay.layer?.borderColor = (turns.last?.isError == true)
            ? NSColor(srgbRed: 0.96, green: 0.36, blue: 0.36, alpha: 0.50).cgColor
            : p.accentColor.withAlphaComponent(p.isDark ? 0.34 : 0.24).cgColor

        badgeIcon.contentTintColor = p.accentColor
        questionLabel.textColor = p.primaryText

        copyButton.normalBG = p.accentSoftBG
        copyButton.hoverBG = p.accentSoftHoverBG
        copyButton.borderColor = p.accentColor.withAlphaComponent(0.38)
        copyButton.labelColor = p.primaryText
        copyButton.needsDisplay = true

        closeButton.restBackgroundColor = p.subtleBG
        closeButton.hoverBackgroundColor = p.subtleHoverBG
        closeButton.setSymbol("xmark", pointSize: 11, weight: .semibold, tint: p.secondaryText)
        closeButton.updateAppearance()

        divider.layer?.backgroundColor = p.dividerCG
        footerDivider.layer?.backgroundColor = p.dividerCG

        followUpContainer.layer?.backgroundColor = p.subtleBG.cgColor
        followUpContainer.layer?.borderColor = p.subtleBorder.cgColor
        followUpField.textColor = p.primaryText
        followUpSendButton.restBackgroundColor = p.accentStrongBG
        followUpSendButton.hoverBackgroundColor = p.accentColor
        followUpSendButton.setSymbol("arrow.up", pointSize: 11, weight: .bold, tint: p.accentButtonLabel)
        followUpSendButton.updateAppearance()

        runAsActionButton.normalBG = NSColor(srgbRed: 0.08, green: 0.72, blue: 0.48, alpha: p.isDark ? 0.28 : 0.14)
        runAsActionButton.hoverBG = NSColor(srgbRed: 0.10, green: 0.82, blue: 0.56, alpha: p.isDark ? 0.44 : 0.24)
        runAsActionButton.borderColor = NSColor(srgbRed: 0.22, green: 0.90, blue: 0.65, alpha: p.isDark ? 0.55 : 0.40)
        runAsActionButton.labelColor = p.successText
        runAsActionButton.needsDisplay = true

        if !turns.isEmpty {
            textView.textStorage?.setAttributedString(buildConversationAttributedString())
        }
    }

    func focusFollowUpField() {
        makeKeyAndOrderFront(nil)
        makeFirstResponder(followUpField)
        if let editor = followUpField.currentEditor() as? NSTextView {
            editor.isRichText = false
            editor.importsGraphics = false
            editor.allowsUndo = true
        }
    }

    func showLoading(
        question: String,
        anchorFrame: NSRect?,
        on screen: NSScreen,
        isEnglish: Bool,
        isFollowUp: Bool = false
    ) {
        let placeholder = isEnglish ? "Reading current screen and thinking…" : "正在读取当前屏幕并整理回答…"
        if !isFollowUp {
            turns.removeAll()
            conversationId = nil
            latestAskId = nil
        }
        turns.append(AskConversationTurn(
            id: nil,
            question: question,
            answer: placeholder,
            isLoading: true,
            isError: false
        ))
        presentConversation(
            anchorFrame: anchorFrame,
            on: screen,
            isEnglish: isEnglish
        )
    }

    func showAnswer(
        question: String,
        answer: String,
        isError: Bool = false,
        askId: String? = nil,
        conversationId: String? = nil,
        anchorFrame: NSRect?,
        on screen: NSScreen,
        isEnglish: Bool
    ) {
        if let cid = conversationId, !cid.isEmpty {
            self.conversationId = cid
        }
        if let aid = askId, !aid.isEmpty {
            self.latestAskId = aid
        }
        if let lastIdx = turns.indices.last, turns[lastIdx].isLoading {
            turns[lastIdx] = AskConversationTurn(
                id: askId ?? turns[lastIdx].id,
                question: question,
                answer: answer,
                isLoading: false,
                isError: isError
            )
        } else {
            turns.append(AskConversationTurn(
                id: askId,
                question: question,
                answer: answer,
                isLoading: false,
                isError: isError
            ))
        }
        presentConversation(
            anchorFrame: anchorFrame,
            on: screen,
            isEnglish: isEnglish
        )
    }

    private func buildConversationAttributedString() -> NSAttributedString {
        let out = NSMutableAttributedString()
        let qFont = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
        let qColor = palette.accentColor
        let bodyFont = NSFont.systemFont(ofSize: 13.5, weight: .regular)

        let qPara = NSMutableParagraphStyle()
        qPara.paragraphSpacingBefore = 6
        qPara.paragraphSpacing = 3

        let firstQPara = NSMutableParagraphStyle()
        firstQPara.paragraphSpacing = 3

        let bodyPara = NSMutableParagraphStyle()
        bodyPara.lineSpacing = 3.5
        bodyPara.paragraphSpacing = 6

        let showQuestionHeaders = turns.count > 1
        for (idx, turn) in turns.enumerated() {
            if idx > 0 {
                out.append(NSAttributedString(string: "\n"))
            }
            if showQuestionHeaders {
                let prefix = isEnglish ? "Q\(idx + 1): " : "追问 \(idx + 1)："
                let qDisplay = idx == 0 ? (isEnglish ? "Q1: \(turn.question)\n" : "问 1：\(turn.question)\n") : "\(prefix)\(turn.question)\n"
                out.append(NSAttributedString(
                    string: qDisplay,
                    attributes: [
                        .font: qFont,
                        .foregroundColor: qColor,
                        .paragraphStyle: idx == 0 ? firstQPara : qPara
                    ]
                ))
            }
            let bodyColor: NSColor = turn.isError
                ? palette.dangerText
                : (turn.isLoading ? palette.mutedText : palette.primaryText)
            out.append(NSAttributedString(
                string: turn.answer,
                attributes: [
                    .font: bodyFont,
                    .foregroundColor: bodyColor,
                    .paragraphStyle: bodyPara
                ]
            ))
        }
        return out
    }

    private func presentConversation(
        anchorFrame: NSRect?,
        on screen: NSScreen,
        isEnglish: Bool
    ) {
        self.isEnglish = isEnglish
        let latestTurn = turns.last
        let isAnyLoading = turns.contains { $0.isLoading }
        let hasErrorOnly = (latestTurn?.isError == true) && !(turns.contains { !$0.isLoading && !$0.isError && !$0.answer.isEmpty })

        self.currentAnswerText = turns.last(where: { !$0.isLoading && !$0.isError && !$0.answer.isEmpty })?.answer ?? ""
        copyResetWork?.cancel()

        let headerQuestion = turns.first?.question ?? latestTurn?.question ?? ""
        if turns.count > 1 {
            let turnTag = isEnglish ? " (\(turns.count) turns)" : "（\(turns.count) 轮对话）"
            questionLabel.stringValue = headerQuestion + turnTag
        } else {
            questionLabel.stringValue = headerQuestion
        }

        copyButton.isEnabled = !currentAnswerText.isEmpty
        copyButton.alphaValue = copyButton.isEnabled ? 1.0 : 0.45
        copyButton.title = isEnglish ? "Copy" : "复制"
        closeButton.toolTip = isEnglish ? "Close (Esc)" : "关闭 (Esc)"

        let placeholder = isEnglish ? "Ask a follow-up… (Enter to send)" : "继续追问…（回车发送，支持粘贴）"
        followUpField.placeholderAttributedString = NSAttributedString(
            string: placeholder,
            attributes: [
                .foregroundColor: palette.placeholderText,
                .font: NSFont.systemFont(ofSize: 12.5, weight: .regular)
            ]
        )
        followUpField.isEnabled = !isAnyLoading
        followUpSendButton.isEnabled = !isAnyLoading
        followUpSendButton.alphaValue = isAnyLoading ? 0.45 : 1.0
        followUpSendButton.toolTip = isEnglish ? "Send follow-up (Enter)" : "发送追问 (Enter)"

        runAsActionButton.title = isEnglish ? "Run as Action" : "转为执行"
        runAsActionButton.isEnabled = !isAnyLoading && !hasErrorOnly && !turns.isEmpty
        runAsActionButton.alphaValue = runAsActionButton.isEnabled ? 1.0 : 0.45
        runAsActionButton.toolTip = isEnglish
            ? "Convert this Q&A into desktop control action"
            : "将该问答转为桌面操控执行"

        tintOverlay.layer?.borderColor = ((latestTurn?.isError == true)
            ? NSColor(srgbRed: 0.96, green: 0.36, blue: 0.36, alpha: 0.55)
            : NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.34)).cgColor

        let attr = buildConversationAttributedString()
        textView.textStorage?.setAttributedString(attr)

        let textContentW = cardWidth - 36
        textView.textContainer?.containerSize = NSSize(width: textContentW, height: CGFloat.greatestFiniteMagnitude)
        if let lm = textView.layoutManager, let tc = textView.textContainer {
            lm.ensureLayout(for: tc)
        }
        let usedHeight = textView.layoutManager?.usedRect(for: textView.textContainer!).height ?? 60
        let scrollH = min(280, max(64, ceil(usedHeight + 16)))
        let cardH = headerHeight + 1 + scrollH + 1 + footerHeight
        let winW = cardWidth + shadowPad * 2
        let winH = cardH + shadowPad * 2

        let vis = screen.visibleFrame
        let origin: NSPoint
        if let anchor = anchorFrame {
            // 优先在浮窗下方弹出；若下方空间不足则智能贴合到浮窗上方
            let anchorPillBottom = anchor.minY + 14
            let belowOriginY = anchorPillBottom - 8 - cardH - shadowPad
            let desiredX = round(anchor.midX - winW / 2)
            if belowOriginY >= vis.minY + 4 {
                origin = HUDGeometry.clampedOrigin(NSPoint(x: desiredX, y: belowOriginY), size: NSSize(width: winW, height: winH), inside: vis, padding: 6)
            } else {
                let anchorPillTop = anchor.maxY - 14
                let aboveOriginY = anchorPillTop + 8 - shadowPad
                origin = HUDGeometry.clampedOrigin(NSPoint(x: desiredX, y: aboveOriginY), size: NSSize(width: winW, height: winH), inside: vis, padding: 6)
            }
        } else {
            let desired = NSPoint(x: round(vis.midX - winW / 2), y: round(vis.minY + 96))
            origin = HUDGeometry.clampedOrigin(desired, size: NSSize(width: winW, height: winH), inside: vis, padding: 6)
        }

        setFrame(NSRect(origin: origin, size: NSSize(width: winW, height: winH)), display: true)
        rootCanvas.frame = NSRect(x: 0, y: 0, width: winW, height: winH)
        shadowWrapper.frame = NSRect(x: shadowPad, y: shadowPad, width: cardWidth, height: cardH)
        shadowWrapper.layer?.shadowPath = CGPath(
            roundedRect: CGRect(origin: .zero, size: shadowWrapper.bounds.size),
            cornerWidth: cornerRadius,
            cornerHeight: cornerRadius,
            transform: nil
        )
        glassView.frame = shadowWrapper.bounds

        let headerY = cardH - headerHeight
        badgeIcon.frame = NSRect(x: 14, y: headerY + 10, width: 18, height: 18)
        closeButton.frame = NSRect(x: cardWidth - 12 - 24, y: headerY + 7, width: 24, height: 24)
        copyButton.frame = NSRect(x: cardWidth - 12 - 24 - 8 - 68, y: headerY + 7, width: 68, height: 24)
        questionLabel.frame = NSRect(x: 38, y: headerY + 10, width: max(120, copyButton.frame.minX - 46), height: 18)
        divider.frame = NSRect(x: 14, y: headerY, width: cardWidth - 28, height: 1)

        scrollView.frame = NSRect(x: 14, y: footerHeight + 1, width: cardWidth - 28, height: scrollH)
        let docH = max(scrollH, ceil(usedHeight + 14))
        textView.frame = NSRect(x: 0, y: 0, width: scrollView.contentSize.width, height: docH)

        footerDivider.frame = NSRect(x: 14, y: footerHeight, width: cardWidth - 28, height: 1)
        let actionBtnW: CGFloat = isEnglish ? 106 : 86
        runAsActionButton.frame = NSRect(x: cardWidth - 14 - actionBtnW, y: 9, width: actionBtnW, height: 28)

        let inputBoxW = max(180, runAsActionButton.frame.minX - 14 - 8)
        followUpContainer.frame = NSRect(x: 14, y: 8, width: inputBoxW, height: 30)
        followUpSendButton.frame = NSRect(x: inputBoxW - 4 - 22, y: 4, width: 22, height: 22)
        followUpField.frame = NSRect(x: 10, y: 6, width: max(100, followUpSendButton.frame.minX - 16), height: 18)

        // 自动滚到底部，确保最新追问回答可见
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let endLoc = (self.textView.string as NSString).length
            self.textView.scrollRangeToVisible(NSRange(location: endLoc, length: 0))
        }

        shouldBeVisible = true
        presentationGeneration &+= 1
        if !isVisible {
            alphaValue = 0.0
            orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.animator().alphaValue = 1.0
            }
        } else if alphaValue < 0.99 {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.12
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.animator().alphaValue = 1.0
            }
        }
    }

    func dismissAnimated() {
        shouldBeVisible = false
        presentationGeneration &+= 1
        let dismissGen = presentationGeneration
        followUpField.stringValue = ""
        makeFirstResponder(nil)
        resignKey()
        guard isVisible else { return }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.13
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            self.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            guard let self = self,
                  !self.shouldBeVisible,
                  self.presentationGeneration == dismissGen else { return }
            self.orderOut(nil)
            self.alphaValue = 1.0
        })
    }

    private func submitFollowUpIfReady() {
        let isAnyLoading = turns.contains { $0.isLoading }
        guard !isAnyLoading else { return }
        let q = followUpField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        followUpField.stringValue = ""
        onFollowUpSubmit?(q, conversationId)
    }

    @objc private func handleFollowUpSendTap() {
        submitFollowUpIfReady()
    }

    @objc private func handleRunAsActionTap() {
        guard runAsActionButton.isEnabled else { return }
        let lastValid = turns.last(where: { !$0.isLoading && !$0.isError })
        let askId = latestAskId ?? lastValid?.id
        let convId = conversationId
        let q = lastValid?.question ?? turns.last?.question
        let a = lastValid?.answer
        onRunAsAction?(askId, convId, q, a)
    }

    @objc private func handleCopyTap() {
        guard !currentAnswerText.isEmpty else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(currentAnswerText, forType: .string)
        copyButton.title = isEnglish ? "✓ Copied" : "✓ 已复制"
        copyResetWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.copyButton.title = self.isEnglish ? "Copy" : "复制"
        }
        copyResetWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: work)
    }

    @objc private func handleCloseTap() {
        dismissAnimated()
        onDismiss?()
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if textView.hasMarkedText() {
            return false
        }
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            submitFollowUpIfReady()
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            handleCloseTap()
            return true
        }
        return false
    }
}

// MARK: - 首次启动 30 秒新手引导卡片（OnboardingPanel）

final class OnboardingPanel: NSPanel {
    static let completedUserDefaultsKey = "opendive.onboardingCompleted.v1"

    var onOpenPermissions: (() -> Void)?
    var onRecheckPermissions: (() -> Void)?
    var onOpenModelSettings: ((NSView) -> Void)?
    var onRefreshModels: (() -> Void)?
    var onRunDemoAnnotation: (() -> Void)?
    var onCompleted: (() -> Void)?

    private let shadowPad: CGFloat = 18
    private let cardWidth: CGFloat = 468
    private let cardHeight: CGFloat = 316
    private let cornerRadius: CGFloat = 18

    private let rootCanvas = NSView(frame: .zero)
    private let shadowWrapper = NSView(frame: .zero)
    private let glassView = NSVisualEffectView(frame: .zero)
    private let tintOverlay = NSView(frame: .zero)

    private let orbView = BlossomOrbView(frame: .zero)
    private let headerTitle = NSTextField(labelWithString: "")
    private let stepCounterLabel = NSTextField(labelWithString: "")
    private let closeButton = GlassIconButton(frame: .zero)
    private let stepPillsStack = NSStackView()
    private var stepPillLabels: [NSTextField] = []
    private let topDivider = NSView(frame: .zero)

    private let stepHeadingLabel = NSTextField(labelWithString: "")
    private let stepDetailLabel = NSTextField(wrappingLabelWithString: "")
    private let statusBox = NSView(frame: .zero)
    private let statusBoxLabel = NSTextField(wrappingLabelWithString: "")

    private let primaryActionButton = ConfirmPillButton(frame: .zero)
    private let secondaryActionButton = ConfirmPillButton(frame: .zero)

    private let bottomDivider = NSView(frame: .zero)
    private let skipButton = ConfirmPillButton(frame: .zero)
    private let backButton = ConfirmPillButton(frame: .zero)
    private let nextButton = ConfirmPillButton(frame: .zero)

    private var currentStep: Int = 0
    private var isEnglish = false
    private var permSnapshot = MacPermissionSnapshot.collectCurrent()
    private var discoveredModelCount = 0
    private var activeModelName = ""
    private var presentationGeneration: UInt64 = 0
    private var shouldBeVisible = false
    private var palette = AppTheme.current.palette

    init() {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 504, height: 352),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isReleasedWhenClosed = false
        appearance = NSAppearance(named: .darkAqua)
        level = .floating
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        isMovableByWindowBackground = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]

        setupViews()
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    private func setupViews() {
        let winW = cardWidth + shadowPad * 2
        let winH = cardHeight + shadowPad * 2

        rootCanvas.frame = NSRect(x: 0, y: 0, width: winW, height: winH)
        rootCanvas.wantsLayer = true
        rootCanvas.layer?.backgroundColor = NSColor.clear.cgColor

        shadowWrapper.frame = NSRect(x: shadowPad, y: shadowPad, width: cardWidth, height: cardHeight)
        shadowWrapper.wantsLayer = true
        shadowWrapper.layer?.backgroundColor = NSColor.clear.cgColor
        shadowWrapper.layer?.cornerRadius = cornerRadius
        shadowWrapper.layer?.masksToBounds = false
        shadowWrapper.layer?.shadowColor = NSColor.black.cgColor
        shadowWrapper.layer?.shadowOpacity = 0.36
        shadowWrapper.layer?.shadowRadius = 16
        shadowWrapper.layer?.shadowOffset = CGSize(width: 0, height: -5)
        shadowWrapper.layer?.shadowPath = CGPath(
            roundedRect: CGRect(origin: .zero, size: shadowWrapper.bounds.size),
            cornerWidth: cornerRadius,
            cornerHeight: cornerRadius,
            transform: nil
        )
        rootCanvas.addSubview(shadowWrapper)

        glassView.frame = shadowWrapper.bounds
        glassView.appearance = NSAppearance(named: .darkAqua)
        glassView.material = .hudWindow
        glassView.blendingMode = .behindWindow
        glassView.state = .active
        glassView.maskImage = makeRoundedMaskImage(cornerRadius: cornerRadius)
        glassView.wantsLayer = true
        glassView.layer?.cornerRadius = cornerRadius
        glassView.layer?.masksToBounds = true
        shadowWrapper.addSubview(glassView)

        tintOverlay.frame = glassView.bounds
        tintOverlay.autoresizingMask = [.width, .height]
        tintOverlay.wantsLayer = true
        tintOverlay.layer?.cornerRadius = cornerRadius
        tintOverlay.layer?.masksToBounds = true
        tintOverlay.layer?.backgroundColor = NSColor(srgbRed: 0.07, green: 0.09, blue: 0.14, alpha: 0.80).cgColor
        tintOverlay.layer?.borderWidth = 1.0
        tintOverlay.layer?.borderColor = NSColor(white: 1.0, alpha: 0.18).cgColor
        glassView.addSubview(tintOverlay)

        // Header
        orbView.frame = NSRect(x: 18, y: cardHeight - 40, width: 24, height: 24)
        orbView.state = .idle
        glassView.addSubview(orbView)

        headerTitle.frame = NSRect(x: 50, y: cardHeight - 38, width: 290, height: 20)
        headerTitle.font = NSFont.systemFont(ofSize: 14.5, weight: .semibold)
        headerTitle.textColor = .white
        glassView.addSubview(headerTitle)

        stepCounterLabel.frame = NSRect(x: cardWidth - 102, y: cardHeight - 37, width: 56, height: 18)
        stepCounterLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .medium)
        stepCounterLabel.alignment = .right
        stepCounterLabel.textColor = NSColor(white: 1.0, alpha: 0.58)
        glassView.addSubview(stepCounterLabel)

        closeButton.frame = NSRect(x: cardWidth - 40, y: cardHeight - 40, width: 24, height: 24)
        closeButton.cornerRadiusValue = 12
        closeButton.setSymbol("xmark", pointSize: 11, weight: .semibold, tint: NSColor(white: 1.0, alpha: 0.72))
        closeButton.target = self
        closeButton.action = #selector(handleSkipTap)
        glassView.addSubview(closeButton)

        // 3-step pill bar
        stepPillsStack.orientation = .horizontal
        stepPillsStack.spacing = 8
        stepPillsStack.distribution = .fillEqually
        stepPillsStack.frame = NSRect(x: 18, y: cardHeight - 74, width: cardWidth - 36, height: 24)
        for _ in 0..<3 {
            let lbl = NSTextField(labelWithString: "")
            lbl.alignment = .center
            lbl.font = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
            lbl.wantsLayer = true
            lbl.layer?.cornerRadius = 7
            lbl.layer?.masksToBounds = true
            stepPillLabels.append(lbl)
            stepPillsStack.addArrangedSubview(lbl)
        }
        glassView.addSubview(stepPillsStack)

        topDivider.frame = NSRect(x: 18, y: cardHeight - 84, width: cardWidth - 36, height: 1)
        topDivider.wantsLayer = true
        topDivider.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.09).cgColor
        glassView.addSubview(topDivider)

        // Body
        stepHeadingLabel.frame = NSRect(x: 20, y: cardHeight - 116, width: cardWidth - 40, height: 22)
        stepHeadingLabel.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        stepHeadingLabel.textColor = .white
        glassView.addSubview(stepHeadingLabel)

        stepDetailLabel.frame = NSRect(x: 20, y: cardHeight - 160, width: cardWidth - 40, height: 40)
        stepDetailLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .regular)
        stepDetailLabel.textColor = NSColor(white: 1.0, alpha: 0.74)
        glassView.addSubview(stepDetailLabel)

        statusBox.frame = NSRect(x: 20, y: 102, width: cardWidth - 40, height: 50)
        statusBox.wantsLayer = true
        statusBox.layer?.cornerRadius = 10
        statusBox.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.06).cgColor
        statusBox.layer?.borderWidth = 1
        statusBox.layer?.borderColor = NSColor(white: 1.0, alpha: 0.12).cgColor
        glassView.addSubview(statusBox)

        statusBoxLabel.frame = NSRect(x: 12, y: 7, width: statusBox.bounds.width - 24, height: 36)
        statusBoxLabel.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        statusBoxLabel.textColor = NSColor(white: 1.0, alpha: 0.90)
        statusBox.addSubview(statusBoxLabel)

        primaryActionButton.frame = NSRect(x: 20, y: 62, width: 200, height: 28)
        primaryActionButton.normalBG = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.26)
        primaryActionButton.hoverBG = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.42)
        primaryActionButton.borderColor = NSColor(srgbRed: 0.38, green: 0.82, blue: 1.0, alpha: 0.55)
        primaryActionButton.labelColor = .white
        primaryActionButton.target = self
        primaryActionButton.action = #selector(handlePrimaryStepAction)
        glassView.addSubview(primaryActionButton)

        secondaryActionButton.frame = NSRect(x: 228, y: 62, width: 120, height: 28)
        secondaryActionButton.normalBG = NSColor(white: 1.0, alpha: 0.09)
        secondaryActionButton.hoverBG = NSColor(white: 1.0, alpha: 0.17)
        secondaryActionButton.borderColor = NSColor(white: 1.0, alpha: 0.20)
        secondaryActionButton.labelColor = NSColor(white: 1.0, alpha: 0.88)
        secondaryActionButton.target = self
        secondaryActionButton.action = #selector(handleSecondaryStepAction)
        glassView.addSubview(secondaryActionButton)

        // Footer
        bottomDivider.frame = NSRect(x: 18, y: 48, width: cardWidth - 36, height: 1)
        bottomDivider.wantsLayer = true
        bottomDivider.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.09).cgColor
        glassView.addSubview(bottomDivider)

        skipButton.frame = NSRect(x: 18, y: 12, width: 84, height: 26)
        skipButton.normalBG = NSColor(white: 1.0, alpha: 0.06)
        skipButton.hoverBG = NSColor(white: 1.0, alpha: 0.14)
        skipButton.borderColor = NSColor(white: 1.0, alpha: 0.16)
        skipButton.labelColor = NSColor(white: 1.0, alpha: 0.74)
        skipButton.target = self
        skipButton.action = #selector(handleSkipTap)
        glassView.addSubview(skipButton)

        nextButton.frame = NSRect(x: cardWidth - 18 - 104, y: 12, width: 104, height: 26)
        nextButton.normalBG = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.92)
        nextButton.hoverBG = NSColor(srgbRed: 0.35, green: 0.80, blue: 0.99, alpha: 1.0)
        nextButton.borderColor = NSColor(srgbRed: 0.48, green: 0.85, blue: 1.0, alpha: 0.95)
        nextButton.labelColor = NSColor(srgbRed: 0.04, green: 0.07, blue: 0.12, alpha: 1.0)
        nextButton.target = self
        nextButton.action = #selector(handleNextTap)
        glassView.addSubview(nextButton)

        backButton.frame = NSRect(x: nextButton.frame.minX - 8 - 84, y: 12, width: 84, height: 26)
        backButton.normalBG = NSColor(white: 1.0, alpha: 0.08)
        backButton.hoverBG = NSColor(white: 1.0, alpha: 0.16)
        backButton.borderColor = NSColor(white: 1.0, alpha: 0.18)
        backButton.labelColor = NSColor(white: 1.0, alpha: 0.86)
        backButton.target = self
        backButton.action = #selector(handleBackTap)
        glassView.addSubview(backButton)

        contentView = rootCanvas
        applyTheme(palette)
        refreshUI()
    }

    func applyTheme(_ p: NativeThemePalette) {
        palette = p
        appearance = p.appearance
        shadowWrapper.layer?.shadowOpacity = p.shadowOpacity
        glassView.appearance = p.appearance
        glassView.material = p.glassMaterial
        tintOverlay.layer?.backgroundColor = p.panelTintCG
        tintOverlay.layer?.borderColor = p.glassBorderCG
        headerTitle.textColor = p.primaryText
        stepCounterLabel.textColor = p.mutedText
        closeButton.restBackgroundColor = p.subtleBG
        closeButton.hoverBackgroundColor = p.subtleHoverBG
        closeButton.setSymbol("xmark", pointSize: 11, weight: .semibold, tint: p.secondaryText)
        closeButton.updateAppearance()
        topDivider.layer?.backgroundColor = p.dividerCG
        bottomDivider.layer?.backgroundColor = p.dividerCG
        stepHeadingLabel.textColor = p.primaryText
        stepDetailLabel.textColor = p.secondaryText
        statusBox.layer?.backgroundColor = p.subtleBG.cgColor
        statusBox.layer?.borderColor = p.subtleBorder.cgColor
        statusBoxLabel.textColor = p.primaryText

        primaryActionButton.normalBG = p.accentSoftBG
        primaryActionButton.hoverBG = p.accentSoftHoverBG
        primaryActionButton.borderColor = p.accentColor.withAlphaComponent(0.42)
        primaryActionButton.labelColor = p.primaryText
        primaryActionButton.needsDisplay = true

        secondaryActionButton.normalBG = p.subtleBG
        secondaryActionButton.hoverBG = p.subtleHoverBG
        secondaryActionButton.borderColor = p.subtleBorder
        secondaryActionButton.labelColor = p.primaryText
        secondaryActionButton.needsDisplay = true

        skipButton.normalBG = p.subtleBG
        skipButton.hoverBG = p.subtleHoverBG
        skipButton.borderColor = p.subtleBorder
        skipButton.labelColor = p.mutedText
        skipButton.needsDisplay = true

        backButton.normalBG = p.subtleBG
        backButton.hoverBG = p.subtleHoverBG
        backButton.borderColor = p.subtleBorder
        backButton.labelColor = p.primaryText
        backButton.needsDisplay = true

        nextButton.normalBG = p.accentStrongBG
        nextButton.hoverBG = p.accentColor
        nextButton.borderColor = p.accentColor
        nextButton.labelColor = p.accentButtonLabel
        nextButton.needsDisplay = true

        refreshUI()
    }

    func present(
        resetToFirstStep: Bool,
        permissions: MacPermissionSnapshot,
        modelCount: Int,
        activeModel: String,
        isEnglish: Bool,
        on screen: NSScreen
    ) {
        if resetToFirstStep {
            currentStep = 0
        }
        updateContext(permissions: permissions, modelCount: modelCount, activeModel: activeModel, isEnglish: isEnglish)

        let vis = screen.visibleFrame
        let desired = NSPoint(x: round(vis.midX - frame.width / 2), y: round(vis.midY - frame.height / 2 + 24))
        let origin = HUDGeometry.clampedOrigin(desired, size: frame.size, inside: vis, padding: 8)
        setFrameOrigin(origin)

        shouldBeVisible = true
        presentationGeneration &+= 1
        if !isVisible {
            alphaValue = 0.0
            orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.animator().alphaValue = 1.0
            }
        } else if alphaValue < 0.99 {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.12
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                self.animator().alphaValue = 1.0
            }
        }
    }

    func updateContext(
        permissions: MacPermissionSnapshot,
        modelCount: Int,
        activeModel: String,
        isEnglish: Bool
    ) {
        self.permSnapshot = permissions
        self.discoveredModelCount = modelCount
        self.activeModelName = activeModel
        self.isEnglish = isEnglish
        refreshUI()
    }

    func dismissAnimated(markCompleted: Bool) {
        if markCompleted {
            UserDefaults.standard.set(true, forKey: OnboardingPanel.completedUserDefaultsKey)
            onCompleted?()
        }
        shouldBeVisible = false
        presentationGeneration &+= 1
        let dismissGen = presentationGeneration
        guard isVisible else { return }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.14
            ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
            self.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            guard let self = self,
                  !self.shouldBeVisible,
                  self.presentationGeneration == dismissGen else { return }
            self.orderOut(nil)
            self.alphaValue = 1.0
        })
    }

    private func refreshUI() {
        headerTitle.stringValue = isEnglish ? "OpenDive · 30s Quick Setup" : "OpenDive · 30 秒新手引导"
        stepCounterLabel.stringValue = "\(currentStep + 1) / 3"

        let pillTitles = isEnglish
            ? ["1. Permissions", "2. Models", "3. Try Demo"]
            : ["① 核心权限", "② 模型配置", "③ 试跑标注"]
        for (idx, lbl) in stepPillLabels.enumerated() {
            lbl.stringValue = pillTitles[idx]
            let isCurrent = idx == currentStep
            let isDone = idx < currentStep
            if isCurrent {
                lbl.textColor = palette.accentColor
                lbl.layer?.backgroundColor = palette.accentSoftBG.cgColor
                lbl.layer?.borderWidth = 1
                lbl.layer?.borderColor = palette.accentColor.withAlphaComponent(0.42).cgColor
            } else if isDone {
                lbl.textColor = palette.successText
                lbl.layer?.backgroundColor = NSColor(srgbRed: 0.06, green: 0.73, blue: 0.51, alpha: 0.14).cgColor
                lbl.layer?.borderWidth = 0
            } else {
                lbl.textColor = palette.mutedText
                lbl.layer?.backgroundColor = palette.subtleBG.cgColor
                lbl.layer?.borderWidth = 0
            }
        }

        skipButton.title = isEnglish ? "Skip" : "跳过引导"
        backButton.isHidden = currentStep == 0
        backButton.title = isEnglish ? "← Back" : "← 上一步"
        nextButton.title = currentStep == 2
            ? (isEnglish ? "Done" : "完成")
            : (isEnglish ? "Next →" : "下一步 →")

        switch currentStep {
        case 0:
            stepHeadingLabel.stringValue = isEnglish ? "Step 1 · Core macOS Permissions" : "第 1 步 · 核心系统权限一览"
            stepDetailLabel.stringValue = isEnglish
                ? "Screen Recording & Accessibility let OpenDive see the screen and click/type safely. Voice permissions stay off until you click the mic."
                : "「屏幕录制」与「辅助功能」用于看屏与安全操控桌面；麦克风保持关闭，仅在你主动点击时才请求开启。"

            let srOk = permSnapshot.statuses[.screenRecording] == .granted
            let axOk = permSnapshot.statuses[.accessibility] == .granted
            let micOk = permSnapshot.statuses[.microphone] == .granted
            if isEnglish {
                statusBoxLabel.stringValue = "\(srOk ? "✅" : "⚠️") Screen Recording: \(srOk ? "Granted" : "Missing")   ·   \(axOk ? "✅" : "⚠️") Accessibility: \(axOk ? "Granted" : "Missing")\n\(micOk ? "✅" : "○") Microphone: \(micOk ? "Granted" : "On-demand")   (\(permSnapshot.grantedCount)/4 total)"
            } else {
                statusBoxLabel.stringValue = "\(srOk ? "✅" : "⚠️") 屏幕录制：\(srOk ? "已授权" : "未授权")   ·   \(axOk ? "✅" : "⚠️") 辅助功能：\(axOk ? "已授权" : "未授权")\n\(micOk ? "✅" : "○") 麦克风：\(micOk ? "已授权" : "按需开启")   （共 \(permSnapshot.grantedCount)/4 项就绪）"
            }

            primaryActionButton.title = permSnapshot.criticalMissing.isEmpty
                ? (isEnglish ? "Open System Settings" : "打开权限设置")
                : (isEnglish ? "Grant Missing Permission" : "一键前往授权")
            primaryActionButton.frame = NSRect(x: 20, y: 62, width: 190, height: 28)
            secondaryActionButton.isHidden = false
            secondaryActionButton.title = isEnglish ? "Re-check" : "刷新状态"
            secondaryActionButton.frame = NSRect(x: 218, y: 62, width: 110, height: 28)

        case 1:
            stepHeadingLabel.stringValue = isEnglish ? "Step 2 · Model Discovery & Switch" : "第 2 步 · 模型发现与切换"
            stepDetailLabel.stringValue = isEnglish
                ? "OpenDive automatically discovers local and configured API models. Pick a vision-capable model or configure keys in settings."
                : "OpenDive 会自动发现本地及已配置的 API 模型。可直接切换支持视觉的模型，或前往设置配置密钥。"

            let activeDisplay = activeModelName.isEmpty ? (isEnglish ? "Default / Not set" : "默认 / 未指定") : activeModelName
            if isEnglish {
                statusBoxLabel.stringValue = "Discovered models: \(discoveredModelCount)\nActive model: \(activeDisplay)"
            } else {
                statusBoxLabel.stringValue = "当前已发现可用模型：\(discoveredModelCount) 个\n当前选中模型：\(activeDisplay)"
            }

            primaryActionButton.title = isEnglish ? "Open Model Settings" : "打开模型设置"
            primaryActionButton.frame = NSRect(x: 20, y: 62, width: 180, height: 28)
            secondaryActionButton.isHidden = false
            secondaryActionButton.title = isEnglish ? "Refresh" : "刷新模型"
            secondaryActionButton.frame = NSRect(x: 208, y: 62, width: 110, height: 28)

        default:
            stepHeadingLabel.stringValue = isEnglish ? "Step 3 · Try Your First Annotation" : "第 3 步 · 试跑一次屏幕标注"
            stepDetailLabel.stringValue = isEnglish
                ? "Press ⌃Space anytime to summon OpenDive, type ? question to ask about your screen (read-only), or click below to preview InkWash annotations."
                : "随时按 ⌃Space 呼出浮窗，输入 ? 问题 即可只读问屏，或点击下方按钮立刻体验水墨标注与悬浮卡片。"

            statusBoxLabel.stringValue = isEnglish
                ? "Tip: Demo annotations draw visual highlights only (never click). Click × on a card or press Esc to clear."
                : "提示：演示标注仅绘制视觉高亮（绝不触发任何键鼠点击）；点击卡片 × 或按 Esc 即可清除。"

            primaryActionButton.title = isEnglish ? "Try a Quick Annotation" : "试跑一次标注"
            primaryActionButton.frame = NSRect(x: 20, y: 62, width: 200, height: 28)
            secondaryActionButton.isHidden = true
        }
    }

    @objc private func handlePrimaryStepAction() {
        switch currentStep {
        case 0:
            onOpenPermissions?()
        case 1:
            onOpenModelSettings?(primaryActionButton)
        default:
            dismissAnimated(markCompleted: true)
            onRunDemoAnnotation?()
        }
    }

    @objc private func handleSecondaryStepAction() {
        switch currentStep {
        case 0:
            onRecheckPermissions?()
        case 1:
            onRefreshModels?()
        default:
            break
        }
    }

    @objc private func handleSkipTap() {
        dismissAnimated(markCompleted: true)
    }

    @objc private func handleBackTap() {
        guard currentStep > 0 else { return }
        currentStep -= 1
        refreshUI()
    }

    @objc private func handleNextTap() {
        if currentStep < 2 {
            currentStep += 1
            refreshUI()
        } else {
            dismissAnimated(markCompleted: true)
        }
    }
}

// MARK: - 本地调试日志（安全记录运行态指标，绝不输出任何密钥或音频明文）

private let openDiveDebugLogQueue = DispatchQueue(label: "oss.opendive.debuglog")

func appendOpenDiveLog(_ message: String) {
    let ts = ISO8601DateFormatter().string(from: Date())
    let line = "[\(ts)] \(message)\n"
    openDiveDebugLogQueue.async {
        let logPath = "/tmp/opendive.log"
        let fm = FileManager.default
        if !fm.fileExists(atPath: logPath) {
            fm.createFile(atPath: logPath, contents: nil)
        }
        if let fh = FileHandle(forWritingAtPath: logPath),
           let data = line.data(using: .utf8) {
            defer { try? fh.close() }
            fh.seekToEndOfFile()
            fh.write(data)
        }
    }
}

// MARK: - 原生双向语音引擎（24kHz PCM16 推流 + 实时播报 + 本地 SFSpeechRecognizer 兜底）

final class NativeVoiceStreamer {
    private let stateLock = NSLock()
    private let playbackQueue = DispatchQueue(label: "oss.opendive.voice.playback")
    private let captureEngine = AVAudioEngine()
    private let playbackEngine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private var converter: AVAudioConverter?
    private let targetFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24000, channels: 1, interleaved: true)!
    private var activePlaybackFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24000, channels: 1, interleaved: false)!
    private var currentPlaybackSampleRate: Int = 24000
    private var playbackAttached = false
    private var playbackConnected = false
    private var playbackNeedsReconfigure = false
    private var playbackChunkCounter: Int = 0
    private var pendingBufferCount: Int = 0
    private var playbackEpoch: UInt64 = 0
    private var configChangeObserver: NSObjectProtocol?
    private var wakeObserver: NSObjectProtocol?

    private var speechRecognizer: SFSpeechRecognizer?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var lastTranscript = ""
    private var committedLength = 0
    private var lastCommittedNormalized = ""
    private var lastCommittedAt = Date.distantPast
    private var silenceTimer: DispatchWorkItem?
    private var rolloverTimer: DispatchWorkItem?
    private var isCapturing = false
    private var playbackReady = false
    private var localAsrEnabled = false
    private var isVoiceConfirmListening = false
    private var recognitionGeneration: UInt64 = 0
    private var captureRequestGeneration: UInt64 = 0

    var isActivelyCapturing: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return isCapturing
    }

    var language: String = "zh-CN"
    var continuousMode: Bool = false

    var onPcmChunk: ((String, LiveAudioSessionBinding?, UInt64) -> Void)?
    var onLocalTranscript: ((String, Bool) -> Void)?
    var onUtteranceCommit: ((String) -> Void)?
    var onEmergencyStopVoice: (() -> Void)?
    var onVoiceConfirmDecision: ((String) -> Void)?
    var onStatus: ((String) -> Void)?
    var onPermissionUpdated: (() -> Void)?
    var onPlaybackActivityChanged: ((Bool) -> Void)?

    private var isEnglish: Bool { language == "en-US" }

    init() {
        observePlaybackRouteChanges()
        playbackQueue.async { [weak self] in
            _ = self?.ensurePlaybackReadyOnQueue(sampleRateHz: 24000, startPlaying: false)
        }
    }

    deinit {
        if let obs = configChangeObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        if let obs = wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
        }
    }

    private func observePlaybackRouteChanges() {
        configChangeObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: playbackEngine,
            queue: nil
        ) { [weak self] _ in
            guard let self = self else { return }
            self.playbackQueue.async { [weak self] in
                guard let self = self else { return }
                self.playbackNeedsReconfigure = true
                appendOpenDiveLog("[LiveAudio] AVAudioEngineConfigurationChange detected -> reconfiguring playback graph")
                _ = self.ensurePlaybackReadyOnQueue(sampleRateHz: self.currentPlaybackSampleRate, startPlaying: false)
            }
        }
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            guard let self = self else { return }
            self.playbackQueue.async { [weak self] in
                guard let self = self else { return }
                self.playbackNeedsReconfigure = true
                appendOpenDiveLog("[LiveAudio] System wake detected -> refreshing playback engine")
            }
        }
    }

    private func rebuildPlaybackGraphOnQueue(sampleRateHz: Int) -> AVAudioFormat? {
        let srcRate = max(8000, min(48000, sampleRateHz))
        guard let fmt = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: Double(srcRate),
            channels: 1,
            interleaved: false
        ) else {
            playbackReady = false
            return nil
        }

        if playbackEngine.isRunning {
            playbackEngine.stop()
        }
        if playbackConnected {
            playbackEngine.disconnectNodeOutput(playerNode)
            playbackConnected = false
        }
        if !playbackAttached {
            playbackEngine.attach(playerNode)
            playbackAttached = true
        }

        playbackEngine.connect(playerNode, to: playbackEngine.mainMixerNode, format: fmt)
        playbackConnected = true
        playbackEngine.mainMixerNode.outputVolume = 1.0
        playerNode.volume = 1.0
        playbackEngine.prepare()

        do {
            try playbackEngine.start()
            activePlaybackFormat = fmt
            currentPlaybackSampleRate = srcRate
            playbackNeedsReconfigure = false
            playbackReady = playbackEngine.isRunning
            let outFmt = playbackEngine.outputNode.outputFormat(forBus: 0)
            appendOpenDiveLog("[LiveAudio] playback graph ready rate=\(srcRate)Hz engineRunning=\(playbackEngine.isRunning) hwOutRate=\(Int(outFmt.sampleRate))Hz hwOutCh=\(outFmt.channelCount)")
            return fmt
        } catch {
            appendOpenDiveLog("[LiveAudio] playbackEngine.start() failed: \(error.localizedDescription); resetting graph")
            playbackEngine.reset()
            playbackConnected = false
            playbackAttached = false
            playbackEngine.attach(playerNode)
            playbackAttached = true
            playbackEngine.connect(playerNode, to: playbackEngine.mainMixerNode, format: fmt)
            playbackConnected = true
            playbackEngine.mainMixerNode.outputVolume = 1.0
            playerNode.volume = 1.0
            playbackEngine.prepare()
            do {
                try playbackEngine.start()
                activePlaybackFormat = fmt
                currentPlaybackSampleRate = srcRate
                playbackNeedsReconfigure = false
                playbackReady = playbackEngine.isRunning
                appendOpenDiveLog("[LiveAudio] playback graph recovered after reset rate=\(srcRate)Hz engineRunning=\(playbackEngine.isRunning)")
                return fmt
            } catch {
                playbackReady = false
                appendOpenDiveLog("[LiveAudio] playback graph recovery failed: \(error.localizedDescription)")
                return nil
            }
        }
    }

    private func ensurePlaybackReadyOnQueue(sampleRateHz: Int, startPlaying: Bool = true) -> AVAudioFormat? {
        let srcRate = max(8000, min(48000, sampleRateHz))
        if playbackNeedsReconfigure || !playbackAttached || !playbackConnected || currentPlaybackSampleRate != srcRate {
            guard let fmt = rebuildPlaybackGraphOnQueue(sampleRateHz: srcRate) else {
                return nil
            }
            if startPlaying && playbackEngine.isRunning && !playerNode.isPlaying {
                playerNode.play()
            }
            return fmt
        }

        if !playbackEngine.isRunning {
            playbackEngine.prepare()
            do {
                try playbackEngine.start()
                playbackReady = playbackEngine.isRunning
                appendOpenDiveLog("[LiveAudio] restarted stopped playbackEngine running=\(playbackEngine.isRunning)")
            } catch {
                appendOpenDiveLog("[LiveAudio] restart failed (\(error.localizedDescription)); rebuilding graph")
                playbackNeedsReconfigure = true
                guard let fmt = rebuildPlaybackGraphOnQueue(sampleRateHz: srcRate) else {
                    return nil
                }
                if startPlaying && playbackEngine.isRunning && !playerNode.isPlaying {
                    playerNode.play()
                }
                return fmt
            }
        }

        if startPlaying && playbackEngine.isRunning && !playerNode.isPlaying {
            playerNode.play()
        }
        return activePlaybackFormat
    }

    func playPcm16Base64(_ b64: String, sampleRateHz: Int = 24000) {
        guard let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters), data.count >= 2 else {
            return
        }
        let srcRate = max(8000, min(48000, sampleRateHz))
        let sampleCount = data.count / 2
        guard sampleCount > 0 else { return }

        var samples = [Float](repeating: 0, count: sampleCount)
        var sumSq: Double = 0
        data.withUnsafeBytes { raw in
            let bytes = raw.bindMemory(to: UInt8.self)
            for i in 0..<sampleCount {
                let lo = UInt16(bytes[i * 2])
                let hi = UInt16(bytes[i * 2 + 1])
                let signed = Int16(bitPattern: lo | (hi << 8))
                let norm = Float(signed) / 32768.0
                samples[i] = norm
                sumSq += Double(norm) * Double(norm)
            }
        }
        let rms = sqrt(sumSq / Double(sampleCount))

        playbackQueue.async { [weak self] in
            guard let self = self else { return }
            guard let fmt = self.ensurePlaybackReadyOnQueue(sampleRateHz: srcRate, startPlaying: true),
                  let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(sampleCount)),
                  let floatCh = buf.floatChannelData?[0] else {
                appendOpenDiveLog("[LiveAudio] skipped chunk: playback engine unavailable")
                return
            }
            buf.frameLength = AVAudioFrameCount(sampleCount)
            samples.withUnsafeBufferPointer { src in
                if let base = src.baseAddress {
                    floatCh.update(from: base, count: sampleCount)
                }
            }

            self.playbackChunkCounter += 1
            let chunkNum = self.playbackChunkCounter
            self.pendingBufferCount += 1
            let wasIdle = (self.pendingBufferCount == 1)
            let epochSnapshot = self.playbackEpoch

            self.playerNode.scheduleBuffer(buf, completionCallbackType: .dataPlayedBack) { [weak self] _ in
                guard let self = self else { return }
                self.playbackQueue.async {
                    guard self.playbackEpoch == epochSnapshot else { return }
                    self.pendingBufferCount = max(0, self.pendingBufferCount - 1)
                    if self.pendingBufferCount == 0 {
                        DispatchQueue.main.async {
                            self.onPlaybackActivityChanged?(false)
                        }
                    }
                }
            }
            if !self.playerNode.isPlaying && self.playbackEngine.isRunning {
                self.playerNode.play()
            }
            if wasIdle {
                DispatchQueue.main.async {
                    self.onPlaybackActivityChanged?(true)
                }
            }
            if chunkNum <= 3 || chunkNum % 25 == 0 {
                let rmsStr = String(format: "%.4f", rms)
                appendOpenDiveLog("[LiveAudio] playing chunk #\(chunkNum) samples=\(sampleCount) bytes=\(data.count) rate=\(srcRate)Hz rms=\(rmsStr) engineRunning=\(self.playbackEngine.isRunning) playerPlaying=\(self.playerNode.isPlaying)")
            }
        }
    }

    func stopPlayback(reason: String = "stop") {
        playbackQueue.async { [weak self] in
            guard let self = self else { return }
            self.playbackEpoch &+= 1
            self.pendingBufferCount = 0
            self.playbackChunkCounter = 0
            if self.playbackAttached {
                self.playerNode.stop()
                if self.playbackEngine.isRunning {
                    self.playerNode.play()
                }
            }
            appendOpenDiveLog("[LiveAudio] stopPlayback reason=\(reason) engineRunning=\(self.playbackEngine.isRunning) playerPlaying=\(self.playerNode.isPlaying)")
            DispatchQueue.main.async {
                self.onPlaybackActivityChanged?(false)
            }
        }
    }

    func start(enableLocalAsr: Bool, liveBinding: LiveAudioSessionBinding? = nil) {
        stateLock.lock()
        if isCapturing {
            stateLock.unlock()
            return
        }
        captureRequestGeneration &+= 1
        let requestGeneration = captureRequestGeneration
        stateLock.unlock()
        localAsrEnabled = enableLocalAsr
        AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
            guard let self = self else { return }
            DispatchQueue.main.async {
                self.onPermissionUpdated?()
            }
            if !granted {
                DispatchQueue.main.async {
                    self.stateLock.lock()
                    let stillCurrent = self.captureRequestGeneration == requestGeneration
                    self.stateLock.unlock()
                    guard stillCurrent else { return }
                    self.onStatus?(
                        self.isEnglish
                            ? "Please allow Microphone access for OpenDive in System Settings -> Privacy"
                            : "请在「系统设置 → 隐私与安全性 → 麦克风」中允许 OpenDive"
                    )
                }
                return
            }
            DispatchQueue.main.async {
                self.stateLock.lock()
                let stillCurrent =
                    self.captureRequestGeneration == requestGeneration && !self.isCapturing
                self.stateLock.unlock()
                guard stillCurrent else { return }
                self.beginAudioCapture(
                    enableLocalAsr: enableLocalAsr,
                    captureGeneration: requestGeneration,
                    liveBinding: liveBinding
                )
            }
        }
    }

    private func cleanVoiceText(_ raw: String) -> String {
        let trimSet = CharacterSet.whitespacesAndNewlines
            .union(.punctuationCharacters)
            .union(.symbols)
        return raw.trimmingCharacters(in: trimSet)
    }

    private func isMeaningfulUtterance(_ raw: String) -> Bool {
        let cleaned = cleanVoiceText(raw)
        if cleaned.isEmpty { return false }
        let fillers: Set<String> = ["uh", "um", "ah", "oh", "er", "hm", "mm", "嗯", "啊", "呃", "哦", "唉", "诶"]
        if fillers.contains(cleaned.lowercased()) { return false }
        let coreScalars = cleaned.unicodeScalars.filter {
            !CharacterSet.whitespacesAndNewlines.contains($0) &&
            !CharacterSet.punctuationCharacters.contains($0) &&
            !CharacterSet.symbols.contains($0)
        }
        return coreScalars.count >= 2
    }

    private func isEmergencyStopPhrase(_ raw: String) -> Bool {
        let cleaned = cleanVoiceText(raw).lowercased()
        let stops: Set<String> = ["停止", "停下", "暂停", "急停", "取消", "算了", "stop", "cancel", "abort", "halt", "never mind"]
        return stops.contains(cleaned)
    }

    private func isInstantCommandPhrase(_ raw: String) -> Bool {
        let cleaned = cleanVoiceText(raw).lowercased()
        let instants: Set<String> = [
            "向下滚动", "向上滚动", "往下滑", "往上滑", "清除标注", "清屏", "清除画面", "左键点击", "双击", "右键点击",
            "scroll down", "scroll up", "clear annotations", "clear drawings", "double click", "right click"
        ]
        return instants.contains(cleaned)
    }

    /// 语音确认决策解析（与 src/core/voice-utterance.ts 完全一致，严防否定词误放行）
    func parseVoiceConfirmDecision(_ raw: String) -> String? {
        let cleaned = cleanVoiceText(raw)
        if cleaned.isEmpty { return nil }

        let compactZh = cleaned
            .replacingOccurrences(of: " ", with: "")
            .replacingOccurrences(of: "，", with: "")
            .replacingOccurrences(of: "。", with: "")
            .replacingOccurrences(of: "！", with: "")
            .replacingOccurrences(of: "？", with: "")
            .replacingOccurrences(of: "、", with: "")
            .replacingOccurrences(of: ",", with: "")
            .replacingOccurrences(of: ".", with: "")
            .replacingOccurrences(of: "!", with: "")
            .replacingOccurrences(of: "?", with: "")

        let normalizedEn = cleaned
            .lowercased()
            .replacingOccurrences(of: "\u{2018}", with: "'")
            .replacingOccurrences(of: "\u{2019}", with: "'")
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")

        let cancelZhExact: Set<String> = [
            "取消", "不要", "别发", "别删", "算了", "停止", "拒绝", "不行", "不", "停",
            "别", "不用", "不发", "不删", "不要发", "不要删", "不要确认", "不许发",
            "别执行", "别点", "取消吧", "算了吧", "停下", "停下来", "不确认", "不允许", "不同意"
        ]
        let cancelEnExact: Set<String> = [
            "cancel", "no", "stop", "deny", "abort", "never mind", "nevermind",
            "don't", "dont", "nope", "reject", "decline",
            "don't allow", "dont allow", "do not allow",
            "don't confirm", "dont confirm", "do not confirm",
            "not yes", "don't send", "dont send", "do not send",
            "don't delete", "dont delete", "do not delete",
            "don't approve", "dont approve", "do not approve"
        ]

        if cancelZhExact.contains(compactZh) || cancelEnExact.contains(normalizedEn) {
            return "cancel"
        }
        if let _ = compactZh.range(of: "^(不要|别|不许|不能)(确认|允许|同意|执行|发送|发|删|继续)", options: .regularExpression) {
            return "cancel"
        }
        if let _ = normalizedEn.range(of: "^(don'?t|do\\s+not|not)\\s+(allow|confirm|approve|send|delete|proceed|execute|do\\s+it|yes)$", options: [.regularExpression, .caseInsensitive]) {
            return "cancel"
        }

        // 若包含任何否定词，绝不能触发 approve
        if let _ = cleaned.range(of: "(不|别|勿|没|算了|取消|停止|拒绝)", options: .regularExpression) {
            return nil
        }
        if let _ = normalizedEn.range(of: "(?<![a-z])(no|not|never|don'?t|do\\s+not|cancel|stop|deny|abort|reject|decline)(?![a-z])", options: [.regularExpression, .caseInsensitive]) {
            return nil
        }

        let approveZhExact: Set<String> = [
            "确认", "允许", "同意", "好的", "好", "行", "可以", "发吧", "执行", "继续", "确定",
            "确认吧", "允许吧", "同意吧", "行吧", "可以吧", "发出去", "确认执行", "允许执行", "确认发送", "确认删除"
        ]
        let approveEnExact: Set<String> = [
            "confirm", "allow", "yes", "approve", "approved", "go ahead", "proceed", "do it", "send it", "confirm it", "allow it"
        ]

        if approveZhExact.contains(compactZh) || approveEnExact.contains(normalizedEn) {
            return "approve"
        }
        return nil
    }

    /// 仅在当前用户已主动开启语音监听时复用现有识别流进行确认/取消匹配；绝不自行开启麦克风。
    func attachConfirmToActiveVoice() -> Bool {
        stateLock.lock()
        guard isCapturing, localAsrEnabled else {
            isVoiceConfirmListening = false
            stateLock.unlock()
            return false
        }
        isVoiceConfirmListening = true
        stateLock.unlock()
        committedLength = lastTranscript.count
        return true
    }

    func stopConfirmVoice() {
        stateLock.lock()
        let wasListening = isVoiceConfirmListening
        isVoiceConfirmListening = false
        stateLock.unlock()
        if wasListening {
            committedLength = lastTranscript.count
        }
    }

    private func currentRecognitionState() -> (capturing: Bool, generation: UInt64) {
        stateLock.lock()
        defer { stateLock.unlock() }
        return (isCapturing, recognitionGeneration)
    }

    private func startRecognitionTask() {
        stateLock.lock()
        guard isCapturing, localAsrEnabled else {
            stateLock.unlock()
            return
        }
        recognitionGeneration &+= 1
        let gen = recognitionGeneration
        let oldReq = recognitionRequest
        let oldTask = recognitionTask
        recognitionRequest = nil
        recognitionTask = nil
        stateLock.unlock()

        silenceTimer?.cancel()
        silenceTimer = nil
        rolloverTimer?.cancel()
        rolloverTimer = nil
        oldReq?.endAudio()
        oldTask?.cancel()
        committedLength = 0
        lastTranscript = ""

        let localeId = isEnglish ? "en-US" : "zh-CN"
        let rec = SFSpeechRecognizer(locale: Locale(identifier: localeId)) ?? SFSpeechRecognizer()
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true

        stateLock.lock()
        guard isCapturing, recognitionGeneration == gen else {
            stateLock.unlock()
            return
        }
        self.speechRecognizer = rec
        self.recognitionRequest = req
        stateLock.unlock()

        let task = rec?.recognitionTask(with: req) { [weak self] result, error in
            guard let self = self else { return }
            DispatchQueue.main.async {
                let state = self.currentRecognitionState()
                guard state.capturing, state.generation == gen else { return }
                if let res = result {
                    let txt = res.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !txt.isEmpty {
                        self.lastTranscript = txt
                        self.handleSpeechResult(transcript: txt, isFinal: res.isFinal)
                    }
                    let latestState = self.currentRecognitionState()
                    if res.isFinal && self.continuousMode && latestState.capturing && latestState.generation == gen {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
                            guard let self = self else { return }
                            let st = self.currentRecognitionState()
                            guard st.capturing, st.generation == gen else { return }
                            self.startRecognitionTask()
                        }
                    }
                } else if error != nil && self.continuousMode {
                    let latestState = self.currentRecognitionState()
                    if latestState.capturing && latestState.generation == gen {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                            guard let self = self else { return }
                            let st = self.currentRecognitionState()
                            guard st.capturing, st.generation == gen else { return }
                            self.startRecognitionTask()
                        }
                    }
                }
            }
        }

        stateLock.lock()
        if isCapturing && recognitionGeneration == gen {
            self.recognitionTask = task
            stateLock.unlock()
        } else {
            stateLock.unlock()
            task?.cancel()
            return
        }

        if continuousMode {
            let item = DispatchWorkItem { [weak self] in
                guard let self = self else { return }
                let st = self.currentRecognitionState()
                guard st.capturing, self.continuousMode, st.generation == gen else { return }
                self.startRecognitionTask()
            }
            rolloverTimer = item
            DispatchQueue.main.asyncAfter(deadline: .now() + 50.0, execute: item)
        }
    }

    private func handleSpeechResult(transcript: String, isFinal: Bool) {
        guard isActivelyCapturing else { return }
        stateLock.lock()
        let confirmMode = isVoiceConfirmListening
        stateLock.unlock()
        if confirmMode {
            let safeOffset = committedLength > transcript.count ? 0 : max(0, committedLength)
            let startIdx = transcript.index(transcript.startIndex, offsetBy: safeOffset)
            let rawDelta = String(transcript[startIdx...])
            let delta = cleanVoiceText(rawDelta)
            if delta.isEmpty { return }
            if let decision = parseVoiceConfirmDecision(delta) {
                committedLength = transcript.count
                stateLock.lock()
                isVoiceConfirmListening = false
                stateLock.unlock()
                DispatchQueue.main.async { [weak self] in
                    self?.onVoiceConfirmDecision?(decision)
                }
            } else if isFinal {
                committedLength = transcript.count
            }
            return
        }

        if !continuousMode {
            onLocalTranscript?(transcript, isFinal)
            return
        }

        let safeOffset = committedLength > transcript.count ? 0 : max(0, committedLength)
        let startIdx = transcript.index(transcript.startIndex, offsetBy: safeOffset)
        let rawDelta = String(transcript[startIdx...])
        let delta = cleanVoiceText(rawDelta)
        if delta.isEmpty { return }

        onLocalTranscript?(delta, false)
        silenceTimer?.cancel()
        silenceTimer = nil

        if isEmergencyStopPhrase(delta) {
            committedLength = transcript.count
            onEmergencyStopVoice?()
            return
        }

        if isInstantCommandPhrase(delta) {
            commitContinuousDelta(delta, fullLength: transcript.count)
            return
        }

        if isFinal {
            commitContinuousDelta(delta, fullLength: transcript.count)
            return
        }

        let targetLength = transcript.count
        let item = DispatchWorkItem { [weak self] in
            self?.commitContinuousDelta(delta, fullLength: targetLength)
        }
        silenceTimer = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.82, execute: item)
    }

    private func commitContinuousDelta(_ delta: String, fullLength: Int) {
        silenceTimer?.cancel()
        silenceTimer = nil
        committedLength = max(committedLength, fullLength)

        if isEmergencyStopPhrase(delta) {
            onEmergencyStopVoice?()
            return
        }
        guard isMeaningfulUtterance(delta) else { return }

        let now = Date()
        if delta == lastCommittedNormalized && now.timeIntervalSince(lastCommittedAt) < 1.5 {
            return
        }
        lastCommittedNormalized = delta
        lastCommittedAt = now
        onUtteranceCommit?(delta)
    }

    private func beginAudioCapture(
        enableLocalAsr: Bool,
        silentStatus: Bool = false,
        requestAuthIfNeeded: Bool = true,
        captureGeneration: UInt64? = nil,
        liveBinding: LiveAudioSessionBinding? = nil
    ) {
        stateLock.lock()
        let generation = captureGeneration ?? captureRequestGeneration
        stateLock.unlock()
        let inputNode = captureEngine.inputNode
        let hwFormat = inputNode.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0 else {
            if !silentStatus {
                onStatus?(isEnglish ? "No microphone device detected" : "未检测到可用麦克风设备")
            }
            return
        }

        let newConverter = AVAudioConverter(from: hwFormat, to: targetFormat)
        stateLock.lock()
        converter = newConverter
        stateLock.unlock()
        lastTranscript = ""
        committedLength = 0

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 2048, format: hwFormat) { [weak self] buffer, _ in
            guard let self = self else { return }
            self.stateLock.lock()
            let active = self.isCapturing && self.captureRequestGeneration == generation
            let req = self.recognitionRequest
            let conv = self.isVoiceConfirmListening ? nil : self.converter
            self.stateLock.unlock()

            guard active else { return }
            req?.append(buffer)

            guard let conv = conv else { return }
            let ratio = self.targetFormat.sampleRate / hwFormat.sampleRate
            let outCap = AVAudioFrameCount(max(256, Int(Double(buffer.frameLength) * ratio) + 64))
            guard let outBuf = AVAudioPCMBuffer(pcmFormat: self.targetFormat, frameCapacity: outCap) else { return }

            var consumed = false
            var convErr: NSError?
            conv.convert(to: outBuf, error: &convErr) { _, outStatus in
                if consumed {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                consumed = true
                outStatus.pointee = .haveData
                return buffer
            }

            if convErr == nil && outBuf.frameLength > 0, let ch = outBuf.int16ChannelData?[0] {
                let byteLen = Int(outBuf.frameLength) * MemoryLayout<Int16>.size
                let pcmData = Data(bytes: ch, count: byteLen)
                self.emitPcmChunk(pcmData.base64EncodedString(), liveBinding, generation)
            }
        }

        do {
            captureEngine.prepare()
            try captureEngine.start()
            stateLock.lock()
            isCapturing = true
            stateLock.unlock()
            if enableLocalAsr {
                if !requestAuthIfNeeded {
                    if SFSpeechRecognizer.authorizationStatus() == .authorized {
                        DispatchQueue.main.async {
                            guard self.isCurrentCapture(generation) else { return }
                            self.startRecognitionTask()
                        }
                    }
                } else {
                    SFSpeechRecognizer.requestAuthorization { [weak self] auth in
                        guard let self = self else { return }
                        DispatchQueue.main.async {
                            self.onPermissionUpdated?()
                        }
                        guard auth == .authorized else { return }
                        DispatchQueue.main.async {
                            guard self.isCurrentCapture(generation) else { return }
                            self.startRecognitionTask()
                        }
                    }
                }
            }
            if !silentStatus {
                if continuousMode {
                    onStatus?(
                        isEnglish
                            ? "Continuous voice active — pause to act (say 'stop' to abort)"
                            : "持续语音监听中… 说完停顿即自动执行（说「停止」可急停）"
                    )
                } else {
                    onStatus?(
                        isEnglish
                            ? "Listening… edit anytime, pauses auto-refine"
                            : "正在聆听语音… 可随时手动修改，停顿自动语义整理"
                    )
                }
            }
        } catch {
            if !silentStatus {
                onStatus?(
                    isEnglish
                        ? "Microphone start failed: \(error.localizedDescription)"
                        : "麦克风启动失败：\(error.localizedDescription)"
                )
            }
        }
    }

    func isCurrentCapture(_ generation: UInt64) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return isCapturing && captureRequestGeneration == generation
    }

    private func emitPcmChunk(_ audio: String, _ binding: LiveAudioSessionBinding?, _ generation: UInt64) {
        guard isCurrentCapture(generation) else { return }
        onPcmChunk?(audio, binding, generation)
    }

    #if DEBUG
    static func runCaptureOwnershipSelfTest() {
        let streamer = NativeVoiceStreamer()
        let binding = LiveAudioSessionBinding(serverInstanceId: "synthetic-server", sessionGeneration: 1)
        var queued: [(String, LiveAudioSessionBinding?, UInt64)] = []
        streamer.onPcmChunk = { queued.append(($0, $1, $2)) }
        streamer.isCapturing = true
        streamer.captureRequestGeneration = 1
        let audio = Data(repeating: 0, count: 64).base64EncodedString()
        streamer.emitPcmChunk(audio, binding, 1)
        liveStatusOrderSelfTestAssert(queued.count == 1 && queued[0].1 == binding, "PCM must retain capture-time Live binding")
        streamer.isCapturing = false
        streamer.captureRequestGeneration = 2
        liveStatusOrderSelfTestAssert(!streamer.isCurrentCapture(queued[0].2), "queued PCM callback after stop must be rejected")
        streamer.isCapturing = true
        streamer.captureRequestGeneration = 3
        streamer.emitPcmChunk(audio, binding, 1)
        liveStatusOrderSelfTestAssert(queued.count == 1, "old tap must not send audio into replacement capture")
        streamer.emitPcmChunk(audio, nil, 3)
        liveStatusOrderSelfTestAssert(queued.count == 2 && queued[1].1 == nil && streamer.isCurrentCapture(queued[1].2), "ordinary voice must still emit unbound PCM")
        streamer.isCapturing = false
    }
    #endif

    func stop() -> String {
        silenceTimer?.cancel()
        silenceTimer = nil
        rolloverTimer?.cancel()
        rolloverTimer = nil

        stateLock.lock()
        recognitionGeneration &+= 1
        captureRequestGeneration &+= 1
        let wasCapturing = isCapturing
        isCapturing = false
        isVoiceConfirmListening = false
        let oldReq = recognitionRequest
        let oldTask = recognitionTask
        recognitionRequest = nil
        recognitionTask = nil
        converter = nil
        stateLock.unlock()

        captureEngine.inputNode.removeTap(onBus: 0)
        if wasCapturing || captureEngine.isRunning {
            captureEngine.stop()
            captureEngine.reset()
        }
        oldReq?.endAudio()
        oldTask?.cancel()
        committedLength = 0
        if !wasCapturing {
            lastTranscript = ""
            return ""
        }
        let finalText = continuousMode ? "" : lastTranscript
        lastTranscript = ""
        return finalText
    }
}

// MARK: - 应用内下载与 CryptoKit SHA-256 校验更新 (InAppUpdater)

final class InAppUpdater: NSObject, URLSessionTaskDelegate {
    private(set) var isCheckingUpdates = false
    private(set) var isDownloadingUpdate = false
    var isBusy: Bool { isCheckingUpdates || isDownloadingUpdate }

    private lazy var trustedDownloadSession: URLSession = {
        let cfg = systemNetworkURLSession.configuration
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let nextURL = request.url, Self.isAllowedAssetDownloadURL(nextURL) else {
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }

    static func resolvedReleaseRepository() -> String {
        if let envRepo = ProcessInfo.processInfo.environment["OPENDIVE_RELEASE_REPO"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !envRepo.isEmpty,
           envRepo.contains("/") {
            return envRepo
        }
        if let plistRepo = (Bundle.main.infoDictionary?["OpenDiveReleaseRepo"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !plistRepo.isEmpty,
           plistRepo.contains("/") {
            return plistRepo
        }
        return "tony-sha/opendive"
    }

    static func isAllowedGitHubReleaseURL(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https",
              let host = url.host?.lowercased(),
              !host.isEmpty else {
            return false
        }
        return host == "github.com" || host.hasSuffix(".github.com")
    }

    /// 严格校验 .dmg 与 SHA256SUMS.txt 下载资产 URL（含 302 逐跳）仅来自 GitHub Releases 官方下载域名
    static func isAllowedAssetDownloadURL(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https",
              let host = url.host?.lowercased(),
              !host.isEmpty else {
            return false
        }
        if host == "github.com" {
            let repo = resolvedReleaseRepository().lowercased()
            return url.path.lowercased().hasPrefix("/\(repo)/releases/download/")
        }
        if host == "objects.githubusercontent.com" || host == "release-assets.githubusercontent.com" {
            return !url.path.isEmpty && url.path != "/"
        }
        return false
    }

    static func selectDMGAsset(from release: GitHubReleaseInfo) -> (asset: GitHubReleaseAsset, url: URL)? {
        let dmgAssets = (release.assets ?? []).filter {
            $0.name.lowercased().hasSuffix(".dmg")
        }
        let ordered = dmgAssets.sorted { a, b in
            let aArm = a.name.lowercased().contains("arm64")
            let bArm = b.name.lowercased().contains("arm64")
            if aArm != bArm { return aArm && !bArm }
            return a.name < b.name
        }
        for asset in ordered {
            let trimmed = asset.browser_download_url.trimmingCharacters(in: .whitespacesAndNewlines)
            if let url = URL(string: trimmed), isAllowedAssetDownloadURL(url) {
                return (asset, url)
            }
        }
        return nil
    }

    static func selectChecksumAsset(from release: GitHubReleaseInfo) -> URL? {
        let checksumAssets = (release.assets ?? []).filter { asset in
            let lower = asset.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return lower == "sha256sums.txt" || lower == "sha256sums"
        }
        for asset in checksumAssets {
            let trimmed = asset.browser_download_url.trimmingCharacters(in: .whitespacesAndNewlines)
            if let url = URL(string: trimmed), isAllowedAssetDownloadURL(url) {
                return url
            }
        }
        return nil
    }

    static func extractSHA256(from body: String?, assetName: String?) -> String? {
        guard let body = body, !body.isEmpty else { return nil }
        let nsRange = NSRange(body.startIndex..<body.endIndex, in: body)

        func firstHexMatch(pattern: String, options: NSRegularExpression.Options = [.caseInsensitive]) -> String? {
            guard let regex = try? NSRegularExpression(pattern: pattern, options: options),
                  let match = regex.firstMatch(in: body, range: nsRange),
                  match.numberOfRanges >= 2,
                  let range = Range(match.range(at: 1), in: body) else {
                return nil
            }
            return String(body[range]).lowercased()
        }

        if let name = assetName, !name.isEmpty {
            let escaped = NSRegularExpression.escapedPattern(for: name)
            if let matched = firstHexMatch(pattern: "(?<![a-f0-9])([a-f0-9]{64})\\s+\\*?\(escaped)\\b") {
                return matched
            }
            if let matched = firstHexMatch(pattern: "\(escaped)[^a-f0-9\\n\\r]{0,36}([a-f0-9]{64})(?![a-f0-9])") {
                return matched
            }
        }

        if let matched = firstHexMatch(pattern: "(?:sha-?256|checksum)[^a-f0-9\\n\\r]{0,24}([a-f0-9]{64})(?![a-f0-9])") {
            return matched
        }
        if let matched = firstHexMatch(pattern: "(?<![a-f0-9])([a-f0-9]{64})\\s+[^\\s]*\\.dmg\\b") {
            return matched
        }
        return nil
    }

    private func resolveExpectedSHA256(
        release: GitHubReleaseInfo,
        assetName: String?,
        completion: @escaping (String?) -> Void
    ) {
        if let fromBody = Self.extractSHA256(from: release.body, assetName: assetName) {
            completion(fromBody)
            return
        }
        guard let checksumURL = Self.selectChecksumAsset(from: release) else {
            completion(nil)
            return
        }
        var req = URLRequest(url: checksumURL)
        req.httpMethod = "GET"
        req.timeoutInterval = 8.0
        req.setValue("OpenDive-macOS-Updater", forHTTPHeaderField: "User-Agent")

        trustedDownloadSession.dataTask(with: req) { data, resp, _ in
            if let finalURL = resp?.url, !Self.isAllowedAssetDownloadURL(finalURL) {
                completion(nil)
                return
            }
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(code),
                  let data = data,
                  let text = String(data: data, encoding: .utf8) else {
                completion(nil)
                return
            }
            completion(Self.extractSHA256(from: text, assetName: assetName))
        }.resume()
    }

    static func sanitizedDownloadFilename(tag: String) -> String {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
        let filteredScalars = tag.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.filter {
            allowed.contains($0)
        }
        var cleanTag = String(String.UnicodeScalarView(filteredScalars))
        while cleanTag.contains("..") {
            cleanTag = cleanTag.replacingOccurrences(of: "..", with: ".")
        }
        cleanTag = cleanTag.trimmingCharacters(in: CharacterSet(charactersIn: "."))
        if cleanTag.isEmpty {
            cleanTag = "latest"
        }
        return "OpenDive-\(cleanTag)-arm64.dmg"
    }

    static func computeStreamingSHA256(fileURL: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        var hasher = CryptoKit.SHA256()
        let chunkSize = 65536
        while true {
            let chunk: Data? = try autoreleasepool {
                if #available(macOS 10.15.4, *) {
                    return try handle.read(upToCount: chunkSize)
                } else {
                    let data = handle.readData(ofLength: chunkSize)
                    return data.isEmpty ? nil : data
                }
            }
            guard let data = chunk, !data.isEmpty else { break }
            hasher.update(data: data)
        }
        let digest = hasher.finalize()
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    func checkForUpdates(
        isEnglish: Bool,
        onStateChanged: @escaping () -> Void,
        onStatus: @escaping (String?) -> Void
    ) {
        guard !isBusy else { return }
        isCheckingUpdates = true
        onStateChanged()

        let currentRaw = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? "0.1.1"
        let currentVer = SemanticVersion(currentRaw) ?? SemanticVersion("0.1.1")!
        let releaseRepo = Self.resolvedReleaseRepository()
        guard let url = URL(string: "https://api.github.com/repos/\(releaseRepo)/releases/latest") else {
            isCheckingUpdates = false
            onStateChanged()
            return
        }

        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 8.0
        req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        req.setValue("OpenDive-macOS/\(currentVer.displayString)", forHTTPHeaderField: "User-Agent")

        systemNetworkURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                self.isCheckingUpdates = false
                onStateChanged()

                NSApp.activate(ignoringOtherApps: true)
                let alert = NSAlert()
                alert.alertStyle = .informational

                if let err = err {
                    alert.messageText = isEnglish ? "Update Check Failed" : "检查更新失败"
                    alert.informativeText = isEnglish
                        ? "Unable to reach GitHub Releases (\(err.localizedDescription)).\nCurrent version: v\(currentVer.displayString)"
                        : "无法连接到 GitHub Releases（\(err.localizedDescription)）。\n当前版本：v\(currentVer.displayString)"
                    alert.addButton(withTitle: isEnglish ? "OK" : "好")
                    alert.runModal()
                    return
                }

                let statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if statusCode == 404 {
                    alert.messageText = isEnglish ? "You're Up to Date" : "暂未发现新版本"
                    alert.informativeText = isEnglish
                        ? "No published GitHub releases were found yet.\nCurrent version: v\(currentVer.displayString)"
                        : "当前版本 v\(currentVer.displayString)（仓库暂未发布正式 Release）。"
                    alert.addButton(withTitle: isEnglish ? "OK" : "好")
                    alert.runModal()
                    return
                }

                guard (200..<300).contains(statusCode),
                      let data = data,
                      let release = try? JSONDecoder().decode(GitHubReleaseInfo.self, from: data),
                      let latestVer = SemanticVersion(release.tag_name) else {
                    alert.messageText = isEnglish ? "Update Check Unavailable" : "检查更新暂不可用"
                    alert.informativeText = isEnglish
                        ? "Unexpected response from GitHub (HTTP \(statusCode)).\nCurrent version: v\(currentVer.displayString)"
                        : "GitHub 返回了异常状态（HTTP \(statusCode)）。\n当前版本：v\(currentVer.displayString)"
                    alert.addButton(withTitle: isEnglish ? "OK" : "好")
                    alert.runModal()
                    return
                }

                if latestVer > currentVer {
                    let fallbackURL = URL(string: "https://github.com/\(releaseRepo)/releases/latest")
                    let parsedReleaseURL = release.html_url.flatMap {
                        URL(string: $0.trimmingCharacters(in: .whitespacesAndNewlines))
                    }
                    let safeReleasePageURL = (parsedReleaseURL.map { Self.isAllowedGitHubReleaseURL($0) } == true)
                        ? parsedReleaseURL
                        : fallbackURL
                    let dmgSelection = Self.selectDMGAsset(from: release)

                    self.resolveExpectedSHA256(release: release, assetName: dmgSelection?.asset.name) { resolvedSha256 in
                        DispatchQueue.main.async {
                            NSApp.activate(ignoringOtherApps: true)
                            let updateAlert = NSAlert()
                            updateAlert.alertStyle = .informational
                            let expectedSha256 = resolvedSha256

                            let notes = (release.body ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                            let trimmedNotes = notes.count > 220 ? String(notes.prefix(217)) + "…" : notes

                            var infoLines: [String] = []
                            infoLines.append(
                                isEnglish
                                    ? "Current: v\(currentVer.displayString) → Latest: v\(latestVer.displayString)"
                                    : "当前版本：v\(currentVer.displayString) → 最新版本：v\(latestVer.displayString)"
                            )
                            if let sel = dmgSelection {
                                infoLines.append(isEnglish ? "Package: \(sel.asset.name)" : "安装包：\(sel.asset.name)")
                            } else {
                                infoLines.append(
                                    isEnglish
                                        ? "Note: No verified .dmg asset found for automatic download."
                                        : "提示：未检测到可自动校验下载的官方 .dmg 资产，可前往 GitHub 页面查看。"
                                )
                            }
                            if let sha = expectedSha256 {
                                infoLines.append("SHA-256: \(sha)")
                            } else if dmgSelection != nil {
                                infoLines.append(
                                    isEnglish
                                        ? "Security note: Official SHA-256 checksum was not found; automatic DMG mounting is disabled."
                                        : "安全提示：未找到官方 SHA-256 校验值，已禁用自动挂载，请前往发布页手动核验。"
                                )
                            }
                            if !trimmedNotes.isEmpty {
                                infoLines.append("")
                                infoLines.append(trimmedNotes)
                            }

                            updateAlert.messageText = isEnglish
                                ? "New Version Available: v\(latestVer.displayString)"
                                : "发现新版本：v\(latestVer.displayString)"
                            updateAlert.informativeText = infoLines.joined(separator: "\n")

                            updateAlert.addButton(withTitle: isEnglish ? "Download & Verify" : "下载并校验更新")
                            updateAlert.addButton(withTitle: isEnglish ? "Open GitHub Page" : "前往 GitHub 页面")
                            updateAlert.addButton(withTitle: isEnglish ? "Later" : "稍后")

                            let choice = updateAlert.runModal()
                            if choice == .alertFirstButtonReturn {
                                if let sel = dmgSelection {
                                    self.downloadAndVerifyDMG(
                                        assetURL: sel.url,
                                        tag: release.tag_name,
                                        expectedSha256: expectedSha256,
                                        releasePageURL: safeReleasePageURL,
                                        isEnglish: isEnglish,
                                        onStateChanged: onStateChanged,
                                        onStatus: onStatus
                                    )
                                } else {
                                    let warn = NSAlert()
                                    warn.alertStyle = .warning
                                    warn.messageText = isEnglish ? "No Verified .dmg Asset Found" : "未找到可校验的官方 .dmg 安装包"
                                    warn.informativeText = isEnglish
                                        ? "This release does not expose a .dmg download link from github.com/\(releaseRepo)/releases/download/ or trusted GitHub asset hosts."
                                        : "该 Release 未提供来自官方下载源的 .dmg 资产，请前往 GitHub 页面确认。"
                                    warn.addButton(withTitle: isEnglish ? "Open GitHub Page" : "前往 GitHub 页面")
                                    warn.addButton(withTitle: isEnglish ? "Cancel" : "取消")
                                    if warn.runModal() == .alertFirstButtonReturn,
                                       let pageURL = safeReleasePageURL,
                                       Self.isAllowedGitHubReleaseURL(pageURL) {
                                        NSWorkspace.shared.open(pageURL)
                                    }
                                }
                            } else if choice == .alertSecondButtonReturn {
                                if let pageURL = safeReleasePageURL, Self.isAllowedGitHubReleaseURL(pageURL) {
                                    NSWorkspace.shared.open(pageURL)
                                }
                            }
                        }
                    }
                } else {
                    alert.messageText = isEnglish ? "OpenDive is Up to Date" : "当前已是最新版本"
                    alert.informativeText = isEnglish
                        ? "OpenDive v\(currentVer.displayString) is the latest version (latest release: v\(latestVer.displayString))."
                        : "当前版本 v\(currentVer.displayString) 已是最新版（远端最新：v\(latestVer.displayString)）。"
                    alert.addButton(withTitle: isEnglish ? "OK" : "好")
                    alert.runModal()
                }
            }
        }.resume()
    }

    private func downloadAndVerifyDMG(
        assetURL: URL,
        tag: String,
        expectedSha256: String?,
        releasePageURL: URL?,
        isEnglish: Bool,
        onStateChanged: @escaping () -> Void,
        onStatus: @escaping (String?) -> Void
    ) {
        guard Self.isAllowedAssetDownloadURL(assetURL) else {
            let warn = NSAlert()
            warn.alertStyle = .critical
            warn.messageText = isEnglish ? "Blocked Untrusted Download URL" : "已拦截不可信的下载链接"
            warn.informativeText = isEnglish
                ? "Download URL failed origin verification: \(assetURL.absoluteString)"
                : "下载链接未通过官方域名校验，已拒绝下载：\(assetURL.absoluteString)"
            warn.addButton(withTitle: isEnglish ? "OK" : "好")
            warn.runModal()
            return
        }

        guard let expected = expectedSha256 else {
            let warn = NSAlert()
            warn.alertStyle = .critical
            warn.messageText = isEnglish ? "Missing Official SHA-256 Checksum" : "缺少官方 SHA-256 校验值"
            warn.informativeText = isEnglish
                ? "For security, OpenDive refuses to auto-download or mount an update without an official SHA-256 checksum from the Release notes or SHA256SUMS.txt."
                : "出于安全保护，未在 Release 说明或校验文件中找到官方 SHA-256 值时，系统拒绝自动下载或挂载安装包，请前往 GitHub 页面手动核验。"
            warn.addButton(withTitle: isEnglish ? "Open GitHub Page" : "前往 GitHub 页面")
            warn.addButton(withTitle: isEnglish ? "Cancel" : "取消")
            if warn.runModal() == .alertFirstButtonReturn,
               let pageURL = releasePageURL,
               Self.isAllowedGitHubReleaseURL(pageURL) {
                NSWorkspace.shared.open(pageURL)
            }
            return
        }

        isDownloadingUpdate = true
        onStateChanged()
        onStatus(
            isEnglish
                ? "Downloading \(Self.sanitizedDownloadFilename(tag: tag)) in background…"
                : "正在后台下载 \(Self.sanitizedDownloadFilename(tag: tag))…"
        )

        var req = URLRequest(url: assetURL)
        req.httpMethod = "GET"
        req.timeoutInterval = 300.0
        req.setValue("OpenDive-macOS-Updater", forHTTPHeaderField: "User-Agent")

        trustedDownloadSession.downloadTask(with: req) { [weak self] tempLocation, resp, err in
            guard let self = self else { return }

            func finishOnMain(_ block: @escaping () -> Void) {
                DispatchQueue.main.async {
                    self.isDownloadingUpdate = false
                    onStateChanged()
                    onStatus(nil)
                    NSApp.activate(ignoringOtherApps: true)
                    block()
                }
            }

            if let err = err {
                finishOnMain {
                    let alert = NSAlert()
                    alert.alertStyle = .warning
                    alert.messageText = isEnglish ? "Update Download Failed" : "更新下载失败"
                    alert.informativeText = isEnglish
                        ? "Failed to download the update (\(err.localizedDescription))."
                        : "下载更新包失败（\(err.localizedDescription)）。"
                    alert.addButton(withTitle: isEnglish ? "Open GitHub Page" : "前往 GitHub 页面")
                    alert.addButton(withTitle: isEnglish ? "Close" : "关闭")
                    if alert.runModal() == .alertFirstButtonReturn,
                       let pageURL = releasePageURL,
                       Self.isAllowedGitHubReleaseURL(pageURL) {
                        NSWorkspace.shared.open(pageURL)
                    }
                }
                return
            }

            let httpCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if let finalURL = resp?.url, !Self.isAllowedAssetDownloadURL(finalURL) {
                if let temp = tempLocation { try? FileManager.default.removeItem(at: temp) }
                finishOnMain {
                    let alert = NSAlert()
                    alert.alertStyle = .critical
                    alert.messageText = isEnglish ? "Security Alert: Untrusted Redirect" : "安全告警：检测到非信任域重定向"
                    alert.informativeText = isEnglish
                        ? "Download was redirected to an untrusted URL (\(finalURL.absoluteString)) and aborted."
                        : "更新下载被重定向至非官方信任地址，已立即中止并清理。"
                    alert.addButton(withTitle: isEnglish ? "OK" : "好")
                    alert.runModal()
                }
                return
            }

            guard (200..<300).contains(httpCode), let tempLocation = tempLocation else {
                if let temp = tempLocation { try? FileManager.default.removeItem(at: temp) }
                finishOnMain {
                    let alert = NSAlert()
                    alert.alertStyle = .warning
                    alert.messageText = isEnglish ? "Update Download Failed" : "更新下载失败"
                    alert.informativeText = isEnglish
                        ? "Server returned HTTP \(httpCode) while downloading the .dmg."
                        : "下载 .dmg 安装包时服务器返回异常状态（HTTP \(httpCode)）。"
                    alert.addButton(withTitle: isEnglish ? "OK" : "好")
                    alert.runModal()
                }
                return
            }

            let fm = FileManager.default
            let downloadsDir = fm.urls(for: .downloadsDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Downloads", isDirectory: true)
            try? fm.createDirectory(at: downloadsDir, withIntermediateDirectories: true)
            let fileName = Self.sanitizedDownloadFilename(tag: tag)
            let destURL = downloadsDir.appendingPathComponent(fileName, isDirectory: false)

            do {
                if fm.fileExists(atPath: destURL.path) {
                    try fm.removeItem(at: destURL)
                }
                try fm.moveItem(at: tempLocation, to: destURL)
            } catch {
                try? fm.removeItem(at: tempLocation)
                finishOnMain {
                    let alert = NSAlert()
                    alert.alertStyle = .warning
                    alert.messageText = isEnglish ? "Unable to Save Update" : "无法保存更新包"
                    alert.informativeText = isEnglish
                        ? "Could not save to \(destURL.path): \(error.localizedDescription)"
                        : "无法写入 \(destURL.path)：\(error.localizedDescription)"
                    alert.addButton(withTitle: isEnglish ? "OK" : "好")
                    alert.runModal()
                }
                return
            }

            let actualSha256: String
            do {
                actualSha256 = try Self.computeStreamingSHA256(fileURL: destURL)
            } catch {
                try? fm.removeItem(at: destURL)
                finishOnMain {
                    let alert = NSAlert()
                    alert.alertStyle = .critical
                    alert.messageText = isEnglish ? "SHA-256 Verification Error" : "SHA-256 校验失败"
                    alert.informativeText = isEnglish
                        ? "Could not read downloaded file for SHA-256 verification. The file was removed."
                        : "无法读取下载文件完成 SHA-256 校验，已自动删除该文件（\(error.localizedDescription)）。"
                    alert.addButton(withTitle: isEnglish ? "OK" : "好")
                    alert.runModal()
                }
                return
            }

            if actualSha256 != expected {
                try? fm.removeItem(at: destURL)
                finishOnMain {
                    let alert = NSAlert()
                    alert.alertStyle = .critical
                    alert.messageText = isEnglish
                        ? "Security Alert: SHA-256 Mismatch"
                        : "安全告警：SHA-256 校验不匹配"
                    alert.informativeText = isEnglish
                        ? "The downloaded file does NOT match the Release SHA-256 checksum!\n\nExpected: \(expected)\nActual:   \(actualSha256)\n\nFor your safety, the downloaded file has been deleted immediately and will NOT be opened."
                        : "下载文件的真实 SHA-256 与 Release 声明不一致！\n\n期望 SHA-256：\(expected)\n实际 SHA-256：\(actualSha256)\n\n为保障系统安全，已立即删除该下载文件，绝不会打开。"
                    alert.addButton(withTitle: isEnglish ? "OK" : "好")
                    alert.runModal()
                }
                return
            }

            finishOnMain {
                let alert = NSAlert()
                alert.alertStyle = .informational
                alert.messageText = isEnglish ? "Update Verified (SHA-256 Passed)" : "更新包校验通过（SHA-256 一致）"

                let shaNote = isEnglish
                    ? "Verified SHA-256: \(actualSha256)"
                    : "SHA-256 校验通过：\(actualSha256)"

                let guide = isEnglish
                    ? "Upgrade guide:\n1. Click \"Open & Mount DMG\" to mount and open it in Finder;\n2. Quit OpenDive, then drag OpenDive.app into Applications to replace the old version;\n3. Relaunch OpenDive from Applications."
                    : "升级指引：\n1. 点击「打开并挂载 DMG」将在 Finder 中自动挂载并打开镜像窗口；\n2. 请先退出当前 OpenDive，再将 OpenDive.app 拖入 Applications（应用程序）覆盖旧版本；\n3. 重新打开 OpenDive 即可完成更新。"

                alert.informativeText = "\(isEnglish ? "Saved to" : "已保存至")：\(destURL.path)\n\(shaNote)\n\n\(guide)"
                alert.addButton(withTitle: isEnglish ? "Open & Mount DMG" : "打开并挂载 DMG")
                alert.addButton(withTitle: isEnglish ? "Reveal in Finder" : "在 Finder 中显示")
                alert.addButton(withTitle: isEnglish ? "Later" : "稍后")

                let result = alert.runModal()
                if result == .alertFirstButtonReturn {
                    NSWorkspace.shared.open(destURL)
                } else if result == .alertSecondButtonReturn {
                    NSWorkspace.shared.activateFileViewerSelecting([destURL])
                }
            }
        }.resume()
    }
}

// MARK: - 主应用控制（托管本地服务 + 菜单栏 + Liquid Glass 极简悬浮条 + 全屏叠加层 + WebSocket 实时通道）

final class OpenDiveAppDelegate: NSObject, NSApplicationDelegate, NSTextFieldDelegate, NSMenuDelegate {
    private var statusItem: NSStatusItem!
    private weak var statusRootMenu: NSMenu?
    private weak var statusModelRootItem: NSMenuItem?
    private weak var statusModelSubmenu: NSMenu?
    private weak var glassRootMenu: NSMenu?
    private weak var glassModelRootItem: NSMenuItem?
    private weak var glassModelSubmenu: NSMenu?
    private var openMenuCount = 0
    private var pendingMenuRebuild = false
    private var overlayWindow: InkwashOverlayWindow!
    private var overlayView: InkwashOverlayView!
    private var confirmRingPanel: ConfirmRingPanel!
    private var agentCursorPanel: AgentCursorPanel!
    private var liveStepPillPanel: LiveStepPillPanel!
    private var liveCompanionIslandPanel: LiveCompanionIslandPanel!
    private var liveIslandPreviewText: String = ""
    private var liveIslandSpeaking: Bool = false
    private var askResultPanel: AskResultPanel!
    private var onboardingPanel: OnboardingPanel!
    private var annotationCards: [String: PlatterGlassCardPanel] = [:]
    private var locallyDismissedAnnotationIds: Set<String> = []
    private var composerPanel: FocusableGlassPanel!

    // 视图层级：rootCanvas (透明阴影留白) -> shadowWrapper (纯圆角阴影) -> glassView (硬件圆角遮罩磨砂玻璃)
    private var rootCanvas: NSView!
    private var shadowWrapper: NSView!
    private var glassView: NSVisualEffectView!
    private var tintOverlay: NSView!
    private var orbView: BlossomOrbView!
    private var ghostLabel: NSTextField!
    private var tabHintBadge: NSTextField!
    private var inputField: NSTextField!
    private var clearButton: GlassIconButton!
    private var modeButton: GlassIconButton!
    private var voiceButton: GlassIconButton!
    private var actionButton: GlassIconButton!

    private var dividerLine: NSView!
    private var statusLabel: NSTextField!
    private var liveBanner: NSView!
    private var liveOrbView: LiveGradientOrbView!
    private var liveStatusLabel: NSTextField!
    private var liveMicButton: GlassIconButton!
    private var liveBargeInButton: GlassIconButton!
    private var liveStopButton: GlassIconButton!
    private var confirmBanner: NSView!
    private var confirmLabel: NSTextField!
    private var confirmAllowButton: NSButton!
    private var confirmCancelButton: NSButton!
    private var permBanner: NSView!
    private var permLabel: NSTextField!
    private var permGrantBtn: NSButton!
    private var permRefreshBtn: NSButton!

    private lazy var wsSession: URLSession = URLSession(configuration: makeLoopbackURLSessionConfiguration())
    private var wsTask: URLSessionWebSocketTask?
    private let wsURL: URL
    private let supervisor: LocalServerSupervisor
    private let voice = NativeVoiceStreamer()
    private let updater = InAppUpdater()
    private var isConnected = false
    private var isWorking = false
    private var isPaused = false
    private var isListening = false
    private var activeVoiceBinding: LiveAudioSessionBinding?
    private var isLiveCompanionActive = false
    private var isLiveTransitioning = false
    private var livePulseTimer: Timer?
    private var livePulsePhase: Int = 0
    private var isAskMode = false
    private var hasAnnotations = false
    private var hasConfirm = false
    private var hasConfirmBanner = false
    private var activeConfirmId: String?
    private var lastSnapshotDimensions: CGSize?
    private var lastSnapshotDisplayId: UInt32?
    private var currentStepIndex: Int?
    private var currentMaxSteps: Int?
    private var currentStepAction: String = ""
    private var isCheckingUpdates: Bool { updater.isBusy }
    private var latestSomCenters: [Int: CGPoint] = [:]
    private var lastSyntheticCursorPoint: CGPoint?
    private var lastSyntheticCursorAt: Date = .distantPast
    private var cursorHiddenByPhysicalMouse = false
    private var lastCursorHintAt: Date = .distantPast
    private var realtimeVoiceConnected = false
    private var currentMode = "drive"
    private var currentApprovalPolicy = "smart_risk"
    private var currentLanguage = AppLanguage.current.rawValue
    private var currentTheme = AppTheme.current
    private var themePalette: NativeThemePalette { currentTheme.palette }
    private var systemThemeObserver: NSObjectProtocol?
    private var promptHistory: [String] = []
    private var historyBrowseIndex: Int = -1
    private var historyDraftText: String = ""
    private var currentGhostFullText: String = ""
    private var ghostDismissed = false
    private var suggestWorkItem: DispatchWorkItem?
    private var suggestSeq: Int = 0
    private var frontmostAppName: String = ""
    private var frontmostWindowTitle: String = ""
    private var continuousVoice: Bool = false
    private var autoRefineVoice: Bool = true
    private var voiceAutoSend: Bool = false
    private var userActivatedVoiceInSession: Bool = false
    private var voiceTriggeredInCurrentDraft: Bool = false
    private var isRecordingMacro: Bool = false
    private var isRecorderBusy: Bool = false
    private var recordedMacroStepCount: Int = 0
    private var liveActiveModelLabel: String = ""
    private var liveConnectionState: String = "idle"
    private var liveLastError: String = ""
    private var liveLastErrorCode: String = ""
    private var liveLastErrorMeta: String = ""
    private var liveRequestGeneration: Int = 0
    private var liveStatusOrder = LiveStatusOrderState()
    private var macroEventMonitor: Any?
    private var macroTextBuffer: String = ""
    private var macroTextFlushWork: DispatchWorkItem?
    private var macroLastObservedApp: String?
    private var macroPendingScrollDx: Int = 0
    private var macroPendingScrollDy: Int = 0
    private var macroScrollFlushWork: DispatchWorkItem?
    private let macroEventSerialQueue = DispatchQueue(label: "com.opendive.macro-recorder-events")
    private static let protectedRecorderBundleIDs: Set<String> = [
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
    private var voiceAnchorText: String = ""
    private var voiceConsumedTranscriptLen: Int = 0
    private var lastVoiceTranscript: String = ""
    private var composerEditRevision: Int = 0
    private var userEditedDuringVoice: Bool = false
    private var isProgrammaticInputUpdate: Bool = false
    private var voiceRefineDebounceWorkItem: DispatchWorkItem?
    private var activeProvider = ""
    private var providerCatalog: ProviderCatalogResponse?
    private var isFetchingProviders = false
    private var lastProvidersFetchAt = Date.distantPast
    private var lastConfirmReason: String?
    private var lastEscapeAt: Date?
    private var feedbackText: String? = "正在启动 OpenDive 本地服务…"
    private var feedbackResetWorkItem: DispatchWorkItem?
    private var clipboardHintKind: String?
    private var clipboardHintText: String?
    private var clipboardFetchSeq: Int = 0
    private var reconnectScheduled = false
    private var hotKeyRef: EventHotKeyRef?
    private var previousFrontmostApp: NSRunningApplication?
    private var preConfirmTargetApp: NSRunningApplication?
    private var permSnapshot = MacPermissionSnapshot.collectCurrent()
    private var permTimer: Timer?
    private var firstMissingCritical: MacPermissionKey?

    private var isEnglish: Bool { currentLanguage == "en-US" }
    private var hasPermWarning: Bool { !permSnapshot.criticalMissing.isEmpty }

    // 布局常量
    private let pillWidth: CGFloat = 600
    private let shadowPad: CGFloat = 18
    private let pillCornerRadius: CGFloat = 19
    private let basePillHeight: CGFloat = 54
    private let statusRowHeight: CGFloat = 30
    private let liveRowHeight: CGFloat = 38
    private let permRowHeight: CGFloat = 34
    private let confirmRowHeight: CGFloat = 34

    init(wsURL: URL) {
        self.wsURL = wsURL
        let host = wsURL.host ?? "127.0.0.1"
        let port = wsURL.port ?? 8765
        self.supervisor = LocalServerSupervisor(host: host, port: port)
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let iconURL = Bundle.main.url(forResource: "OpenDive", withExtension: "icns"),
           let iconImage = NSImage(contentsOf: iconURL) {
            NSApp.applicationIconImage = iconImage
        }
        capturePreviousFrontmostApp()
        observeWorkspaceActivation()
        observeScreenParameterChanges()
        observeSystemThemeChanges()
        setupMainMenu()
        setupMenuBar()
        setupOverlayWindow()
        setupComposerPanel()
        setupVoiceCallbacks()
        setupSupervisorCallbacks()
        registerGlobalControlSpaceHotkey()
        setupPhysicalInputMonitor()

        refreshPermissions(postToServer: false)
        startPermissionPollTimer()

        supervisor.start()
        activateAndFocusInput(repositionToActiveScreen: true)

        if !UserDefaults.standard.bool(forKey: OnboardingPanel.completedUserDefaultsKey) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                self?.presentOnboarding(resetToFirstStep: true)
            }
        }
    }

    private func observeScreenParameterChanges() {
        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.updateOverlayScreenIfNeeded()
        }
    }

    private func observeSystemThemeChanges() {
        systemThemeObserver = DistributedNotificationCenter.default().addObserver(
            forName: NSNotification.Name("AppleInterfaceThemeChangedNotification"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self = self, self.currentTheme == .system else { return }
            self.refreshThemeAppearance()
        }
    }

    private func capturePreviousFrontmostApp() {
        if let app = NSWorkspace.shared.frontmostApplication,
           app.bundleIdentifier != Bundle.main.bundleIdentifier {
            previousFrontmostApp = app
        }
    }

    private func observeWorkspaceActivation() {
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let self = self,
                  let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            if self.isRecordingMacro {
                self.flushMacroTextBuffer()
                self.flushMacroScrollBuffer()
            }
            if app.bundleIdentifier != Bundle.main.bundleIdentifier {
                self.previousFrontmostApp = app
            }
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        refreshPermissions(postToServer: true)
        if case .running = supervisor.state {
            fetchLiveStatus()
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopMacroEventMonitor(flushPending: false)
        livePulseTimer?.invalidate()
        livePulseTimer = nil
        if isLiveCompanionActive {
            stopLiveCompanion(sendStopRequest: true)
        }
        permTimer?.invalidate()
        confirmRingPanel?.dismiss(animated: false)
        agentCursorPanel?.hide(animated: false)
        liveStepPillPanel?.orderOut(nil)
        liveCompanionIslandPanel?.orderOut(nil)
        askResultPanel?.orderOut(nil)
        onboardingPanel?.orderOut(nil)
        clearAllAnnotationCards(animated: false)
        supervisor.shutdownForQuit()
    }

    // MARK: - Supervisor 回调

    private func setupSupervisorCallbacks() {
        supervisor.onStateChanged = { [weak self] st in
            guard let self = self else { return }
            self.rebuildMenus()
            switch st {
            case .starting:
                self.isConnected = false
                self.refreshOrbState()
                self.setTransientFeedback(
                    self.isEnglish ? "Starting local OpenDive server..." : "正在启动 OpenDive 本地服务…"
                )
            case .running(let external):
                self.refreshPermissions(postToServer: true)
                self.setTransientFeedback(
                    external
                        ? (self.isEnglish ? "Attached to existing OpenDive server; connecting..." : "已连接外部 OpenDive 服务，正在同步实时通道…")
                        : (self.isEnglish ? "Local server ready; connecting..." : "本地服务已就绪，正在同步实时通道…")
                )
            case .stopped:
                self.stopMacroEventMonitor(flushPending: false)
                self.stopLiveCompanion(sendStopRequest: false)
                self.isConnected = false
                self.isWorking = false
                self.isPaused = false
                self.isRecordingMacro = false
                self.isRecorderBusy = false
                self.currentStepIndex = nil
                self.currentMaxSteps = nil
                self.currentStepAction = ""
                self.hasConfirm = false
                self.lastConfirmReason = nil
                self.wsTask?.cancel(with: .goingAway, reason: nil)
                self.wsTask = nil
                self.refreshStatusBarIcon()
                self.refreshOrbState()
                self.refreshActionButton()
                self.refreshLiveStepPill()
                self.rebuildMenus()
                self.setTransientFeedback(
                    self.isEnglish ? "Local server stopped · Restart from menu bar" : "本地服务已停止 · 可从顶部菜单栏重启"
                )
            }
        }

        supervisor.onServerReady = { [weak self] in
            guard let self = self else { return }
            self.refreshPermissions(postToServer: true)
            self.connectWebSocket()
            self.fetchProviders(forceRefresh: false)
        }

        supervisor.onModelNameChanged = { [weak self] _ in
            self?.rebuildMenus()
        }

        supervisor.onStatusMessage = { [weak self] msg in
            self?.setTransientFeedback(msg)
        }
    }

    // MARK: - 原生菜单栏 (NSStatusItem)

    private func makeBlossomStatusBarImage(
        listening: Bool,
        recordingMacro: Bool = false,
        liveActive: Bool = false,
        livePulsePhase: Int = 0
    ) -> NSImage {
        let showIndicatorDot = listening || recordingMacro || liveActive
        let size = NSSize(width: 18, height: 18)
        let useLightInk: Bool = {
            guard showIndicatorDot else { return false }
            let appearance = statusItem?.button?.effectiveAppearance ?? NSApp.effectiveAppearance
            return appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        }()
        let petalInk: NSColor = showIndicatorDot ? (useLightInk ? .white : .black) : .black

        let img = NSImage(size: size, flipped: false) { _ in
            let center = NSPoint(x: 9, y: 9)

            // 纯净 4 瓣花朵 Blossom 矢量轮廓（无鼠标箭头），平时为系统模板图标；仅用户手动开麦、录制宏或 Live 陪伴中时绘制右上角指示点并切彩色渲染
            for i in 0..<4 {
                let angle = CGFloat(i) * (.pi / 2.0)
                let dx = cos(angle) * 3.7
                let dy = sin(angle) * 3.7

                let transform = NSAffineTransform()
                transform.translateX(by: center.x + dx, yBy: center.y + dy)
                transform.rotate(byRadians: angle)

                let petal = NSBezierPath(ovalIn: NSRect(x: -3.1, y: -2.4, width: 6.2, height: 4.8))
                petal.transform(using: transform as AffineTransform)

                petalInk.withAlphaComponent(0.16).setFill()
                petal.fill()

                petal.lineWidth = 1.3
                petalInk.setStroke()
                petal.stroke()
            }

            let core = NSBezierPath(ovalIn: NSRect(x: center.x - 1.5, y: center.y - 1.5, width: 3.0, height: 3.0))
            petalInk.setFill()
            core.fill()

            if showIndicatorDot {
                let dotRect = NSRect(x: 11.4, y: 11.4, width: 5.4, height: 5.4)
                if liveActive && !recordingMacro {
                    let wave = 0.5 - 0.5 * cos(Double(livePulsePhase) * (.pi / 6.0))
                    let t = CGFloat(wave)
                    let haloExpand = 0.55 + 0.55 * t
                    let haloRect = dotRect.insetBy(dx: -haloExpand, dy: -haloExpand)
                    let haloColor = NSColor(
                        srgbRed: 0.16 + 0.78 * t,
                        green: 0.58 - 0.34 * t,
                        blue: 1.0 - 0.66 * t,
                        alpha: 0.35 + 0.25 * t
                    )
                    haloColor.setFill()
                    NSBezierPath(ovalIn: haloRect).fill()

                    let innerColor = NSColor(
                        srgbRed: 0.18 + 0.78 * t,
                        green: 0.62 - 0.38 * t,
                        blue: 1.0 - 0.66 * t,
                        alpha: 1.0
                    )
                    innerColor.setFill()
                    NSBezierPath(ovalIn: dotRect).fill()
                } else {
                    let haloRect = dotRect.insetBy(dx: -0.7, dy: -0.7)
                    (useLightInk ? NSColor.black.withAlphaComponent(0.48) : NSColor.white.withAlphaComponent(0.88)).setFill()
                    NSBezierPath(ovalIn: haloRect).fill()

                    NSColor(srgbRed: 0.96, green: 0.22, blue: 0.24, alpha: 1.0).setFill()
                    NSBezierPath(ovalIn: dotRect).fill()
                }
            }

            return true
        }
        img.isTemplate = !showIndicatorDot
        return img
    }

    private func refreshStatusBarIcon() {
        guard let button = statusItem?.button else { return }
        button.image = makeBlossomStatusBarImage(
            listening: isListening,
            recordingMacro: isRecordingMacro,
            liveActive: isLiveCompanionActive,
            livePulsePhase: livePulsePhase
        )
        button.title = ""
        button.imagePosition = .imageOnly
        if isRecordingMacro {
            button.toolTip = isEnglish ? "OpenDive — 🔴 Recording Macro…" : "OpenDive — 🔴 录制宏中…"
        } else if isLiveCompanionActive {
            button.toolTip = isEnglish
                ? "OpenDive — Live Companion Active · Interrupt anytime"
                : "OpenDive — Live 陪伴中 · 可随时打断"
        } else if !permSnapshot.criticalMissing.isEmpty {
            button.toolTip = isEnglish ? "OpenDive — Permissions required" : "OpenDive — 缺少关键系统权限"
        } else {
            button.toolTip = "OpenDive"
        }
    }

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem?.button {
            button.image = makeBlossomStatusBarImage(listening: false)
            button.title = ""
            button.imagePosition = .imageOnly
            button.imageScaling = .scaleProportionallyDown
            button.toolTip = "OpenDive"
            button.setAccessibilityTitle("OpenDive")
        }
        rebuildMenus()
    }

    private func buildActionMenu(isStatusMenu: Bool) -> NSMenu {
        let missingCritical = !permSnapshot.criticalMissing.isEmpty
        if let button = statusItem?.button {
            button.title = ""
            button.imagePosition = .imageOnly
            if isRecordingMacro {
                button.toolTip = isEnglish ? "OpenDive — 🔴 Recording Macro…" : "OpenDive — 🔴 录制宏中…"
            } else if isLiveCompanionActive {
                button.toolTip = isEnglish
                    ? "OpenDive — Live Companion Active · Interrupt anytime"
                    : "OpenDive — Live 陪伴中 · 可随时打断"
            } else {
                button.toolTip = missingCritical
                    ? (isEnglish ? "OpenDive — Permissions required" : "OpenDive — 缺少关键系统权限")
                    : "OpenDive"
            }
            button.setAccessibilityTitle("OpenDive")
        }

        let menu = NSMenu()
        menu.delegate = self

        // 1. 顶部状态头（1 行 disabled：简洁状态 + 净化模型名）
        let rawModelDisplay = currentActiveModelSpec()
        let cleanModel = cleanDisplayModelName(rawModelDisplay)
        let modelDisplayText = cleanModel.isEmpty ? "—" : cleanModel
        let liveModelText = liveActiveModelLabel.isEmpty ? "Live" : liveActiveModelLabel

        let stateText: String
        if case .stopped = supervisor.state {
            stateText = isEnglish ? "○ Service Stopped" : "○ 服务已停止"
        } else if isLiveCompanionActive {
            if liveConnectionState == "connecting" {
                stateText = isEnglish
                    ? "● Live Connecting · \(liveModelText)"
                    : "● 实时陪伴连接中 · \(liveModelText)"
            } else {
                stateText = isEnglish
                    ? "● Live Active · \(liveModelText)"
                    : "● 实时陪伴中 · \(liveModelText)"
            }
        } else if !liveLastError.isEmpty {
            let compact = compactLiveStatusText(liveLastError, limit: 42)
            stateText = isEnglish
                ? "● Live Error · \(compact)"
                : "● 实时陪伴异常 · \(compact)"
        } else if isRecordingMacro {
            stateText = isEnglish
                ? "● Recording Macro · \(recordedMacroStepCount) steps"
                : "● 录制宏中 · \(recordedMacroStepCount) 步"
        } else if isWorking || isPaused {
            stateText = isEnglish
                ? "● Running Task · \(modelDisplayText)"
                : "● 执行任务中 · \(modelDisplayText)"
        } else {
            stateText = isEnglish
                ? "● OpenDive Ready · \(modelDisplayText)"
                : "● OpenDive 就绪 · \(modelDisplayText)"
        }
        let statusMenuItem = NSMenuItem(title: stateText, action: nil, keyEquivalent: "")
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)

        menu.addItem(NSMenuItem.separator())

        // 第一区：高频核心操作（3 固定行 + 仅活跃态动态行）
        let isComposerOpen = (composerPanel != nil && composerPanel.isVisible)
        menu.addItem(NSMenuItem(
            title: isComposerOpen
                ? (isEnglish ? "Hide Composer (⌃Space)" : "隐藏指令条 (⌃Space)")
                : (isEnglish ? "Show Composer (⌃Space)" : "显示指令条 (⌃Space)"),
            action: #selector(toggleComposer),
            keyEquivalent: ""
        ))

        let liveItemTitle: String
        if isLiveCompanionActive {
            liveItemTitle = isEnglish ? "Stop Live Companion" : "停止实时陪伴"
        } else if !liveLastError.isEmpty {
            liveItemTitle = isEnglish ? "Retry Live Companion" : "重试实时陪伴"
        } else {
            liveItemTitle = isEnglish ? "Start Live Companion" : "开启实时陪伴"
        }
        let liveItem = NSMenuItem(
            title: liveItemTitle,
            action: #selector(toggleLiveCompanionAction),
            keyEquivalent: ""
        )
        liveItem.isEnabled = !isLiveTransitioning
        menu.addItem(liveItem)

        if isLiveCompanionActive {
            menu.addItem(NSMenuItem(
                title: isEnglish ? "Interrupt Speech" : "打断当前播报",
                action: #selector(bargeInLiveAction),
                keyEquivalent: ""
            ))
        }

        let macroRecordItem = NSMenuItem(
            title: isRecordingMacro
                ? (isEnglish ? "🔴 Stop & Save Macro" : "🔴 停止录制并保存")
                : (isEnglish ? "Start Recording Macro" : "开始录制宏"),
            action: #selector(toggleMacroRecording),
            keyEquivalent: ""
        )
        macroRecordItem.isEnabled = !isRecorderBusy
        menu.addItem(macroRecordItem)

        if isWorking || isPaused || hasAnnotations {
            menu.addItem(NSMenuItem(
                title: isEnglish ? "Emergency Stop (Esc × 2)" : "紧急停止 (连按两次 Esc)",
                action: #selector(emergencyStop),
                keyEquivalent: ""
            ))
        }

        menu.addItem(NSMenuItem.separator())

        // 第二区：控制台与高频切换（4 行）
        menu.addItem(NSMenuItem(
            title: isEnglish ? "Open Console" : "打开控制台",
            action: #selector(openWebConsole),
            keyEquivalent: ""
        ))

        let quickPagesItem = NSMenuItem(
            title: isEnglish ? "Console Quick Pages" : "控制台快捷页",
            action: nil,
            keyEquivalent: ""
        )
        let quickPagesSub = NSMenu()
        quickPagesSub.addItem(NSMenuItem(
            title: isEnglish ? "Personal Memory & Workflows" : "个人记忆与工作流",
            action: #selector(openWebConsoleMemory),
            keyEquivalent: ""
        ))
        quickPagesSub.addItem(NSMenuItem(
            title: isEnglish ? "Skill Packs" : "技能包",
            action: #selector(openWebConsolePacks),
            keyEquivalent: ""
        ))
        quickPagesSub.addItem(NSMenuItem(
            title: isEnglish ? "Macros" : "快捷宏",
            action: #selector(openWebConsoleMacros),
            keyEquivalent: ""
        ))
        quickPagesSub.addItem(NSMenuItem(
            title: isEnglish ? "Execution History" : "执行历史",
            action: #selector(openWebConsoleHistory),
            keyEquivalent: ""
        ))
        quickPagesSub.addItem(NSMenuItem(
            title: isEnglish ? "Model Benchmark & Stats" : "模型统计",
            action: #selector(openWebConsoleBenchmark),
            keyEquivalent: ""
        ))
        quickPagesItem.submenu = quickPagesSub
        menu.addItem(quickPagesItem)

        let modelRootItem = NSMenuItem(
            title: modelRootMenuTitle(activeSpec: rawModelDisplay),
            action: nil,
            keyEquivalent: ""
        )
        let modelSubmenu = NSMenu()
        modelSubmenu.delegate = self
        populateModelSubmenu(modelSubmenu)
        modelRootItem.submenu = modelSubmenu
        menu.addItem(modelRootItem)

        if isStatusMenu {
            statusModelRootItem = modelRootItem
            statusModelSubmenu = modelSubmenu
        } else {
            glassModelRootItem = modelRootItem
            glassModelSubmenu = modelSubmenu
        }

        let policyShort: String
        switch currentApprovalPolicy {
        case "always_ask":
            policyShort = isEnglish ? "Ask" : "请求批准"
        case "full_access":
            policyShort = isEnglish ? "Full Access" : "完全访问"
        default:
            policyShort = isEnglish ? "Auto-Safe" : "帮我批准"
        }
        let policyRoot = NSMenuItem(
            title: isEnglish ? "Approval Policy · \(policyShort)" : "批准策略 · \(policyShort)",
            action: nil,
            keyEquivalent: ""
        )
        let policySub = NSMenu()
        let policyEntries: [(value: String, title: String, subtitle: String, isWarn: Bool)] = [
            (
                "always_ask",
                isEnglish ? "Ask for approval" : "请求批准",
                isEnglish ? "Always ask before external edits, submit, or web" : "编辑外部文件、点击提交和使用互联网时始终询问",
                false
            ),
            (
                "smart_risk",
                isEnglish ? "Auto-approve safe actions" : "帮我批准",
                isEnglish ? "Only ask for approval on detected risky actions" : "仅对检测到的风险操作请求批准（默认）",
                false
            ),
            (
                "full_access",
                isEnglish ? "⚠️ Full access" : "⚠️ 完全访问权限",
                isEnglish ? "Run desktop actions without confirmation prompts" : "可不受限制地执行桌面操控，跳过确认环",
                true
            )
        ]
        for entry in policyEntries {
            let item = NSMenuItem(
                title: "\(entry.title) — \(entry.subtitle)",
                action: #selector(selectApprovalPolicyFromMenu(_:)),
                keyEquivalent: ""
            )
            item.representedObject = entry.value
            item.state = (currentApprovalPolicy == entry.value) ? .on : .off
            item.toolTip = entry.subtitle
            if entry.isWarn {
                item.attributedTitle = NSAttributedString(
                    string: "\(entry.title) — \(entry.subtitle)",
                    attributes: [
                        .font: NSFont.systemFont(ofSize: 13, weight: .medium),
                        .foregroundColor: NSColor(srgbRed: 0.96, green: 0.68, blue: 0.24, alpha: 1.0)
                    ]
                )
            }
            policySub.addItem(item)
        }
        policyRoot.submenu = policySub
        menu.addItem(policyRoot)

        menu.addItem(NSMenuItem.separator())

        // 第三区：偏好与系统维护（2 个折叠子菜单）
        let voicePrefsRoot = NSMenuItem(
            title: isEnglish ? "Voice & Preferences" : "语音与偏好",
            action: nil,
            keyEquivalent: ""
        )
        let voicePrefsSub = NSMenu()
        voicePrefsSub.addItem(NSMenuItem(
            title: isEnglish ? "Start / Stop Voice" : "开始 / 停止语音",
            action: #selector(toggleVoice),
            keyEquivalent: ""
        ))
        voicePrefsSub.addItem(NSMenuItem.separator())

        let contItem = NSMenuItem(
            title: isEnglish ? "Continuous Voice Mode" : "持续语音输入模式",
            action: #selector(toggleContinuousVoiceSetting),
            keyEquivalent: ""
        )
        contItem.state = continuousVoice ? .on : .off
        voicePrefsSub.addItem(contItem)

        let refineItem = NSMenuItem(
            title: isEnglish ? "Auto-Refine Voice on Pause" : "停顿自动 AI 语义整理",
            action: #selector(toggleAutoRefineVoiceSetting),
            keyEquivalent: ""
        )
        refineItem.state = autoRefineVoice ? .on : .off
        voicePrefsSub.addItem(refineItem)

        let autoSendItem = NSMenuItem(
            title: isEnglish ? "Auto-Send Voice on Pause" : "停顿后自动发送",
            action: #selector(toggleVoiceAutoSendSetting),
            keyEquivalent: ""
        )
        autoSendItem.state = voiceAutoSend ? .on : .off
        voicePrefsSub.addItem(autoSendItem)

        voicePrefsSub.addItem(NSMenuItem.separator())

        let themeMenu = NSMenu()
        let lightThemeItem = NSMenuItem(
            title: isEnglish ? "Light (Porcelain)" : "浅色（Apple 瓷白）",
            action: #selector(selectLightTheme),
            keyEquivalent: ""
        )
        lightThemeItem.state = currentTheme == .light ? .on : .off
        let darkThemeItem = NSMenuItem(
            title: isEnglish ? "Dark (Obsidian)" : "深色（黑曜石）",
            action: #selector(selectDarkTheme),
            keyEquivalent: ""
        )
        darkThemeItem.state = currentTheme == .dark ? .on : .off
        let sysThemeItem = NSMenuItem(
            title: isEnglish ? "Follow System" : "跟随系统",
            action: #selector(selectSystemTheme),
            keyEquivalent: ""
        )
        sysThemeItem.state = currentTheme == .system ? .on : .off
        themeMenu.addItem(lightThemeItem)
        themeMenu.addItem(darkThemeItem)
        themeMenu.addItem(sysThemeItem)
        let themeRoot = NSMenuItem(
            title: isEnglish ? "Appearance" : "外观主题",
            action: nil,
            keyEquivalent: ""
        )
        themeRoot.submenu = themeMenu
        voicePrefsSub.addItem(themeRoot)

        let langMenu = NSMenu()
        let zhItem = NSMenuItem(title: "简体中文 (zh-CN)", action: #selector(selectZhLanguage), keyEquivalent: "")
        zhItem.state = currentLanguage == "zh-CN" ? .on : .off
        let enItem = NSMenuItem(title: "English (en-US)", action: #selector(selectEnLanguage), keyEquivalent: "")
        enItem.state = currentLanguage == "en-US" ? .on : .off
        langMenu.addItem(zhItem)
        langMenu.addItem(enItem)
        let langRoot = NSMenuItem(title: isEnglish ? "Language / 语言" : "语言 / Language", action: nil, keyEquivalent: "")
        langRoot.submenu = langMenu
        voicePrefsSub.addItem(langRoot)

        let loginItem = NSMenuItem(
            title: isEnglish ? "Launch at Login" : "开机自启",
            action: #selector(toggleLaunchAtLogin),
            keyEquivalent: ""
        )
        loginItem.state = LaunchAgentManager.isEnabled ? .on : .off
        voicePrefsSub.addItem(loginItem)

        voicePrefsRoot.submenu = voicePrefsSub
        menu.addItem(voicePrefsRoot)

        let sysTitle: String
        if permSnapshot.grantedCount < 4 {
            sysTitle = isEnglish
                ? "System & Service · Permissions (\(permSnapshot.grantedCount)/4)"
                : "系统与服务 · 待授权 (\(permSnapshot.grantedCount)/4)"
        } else {
            sysTitle = isEnglish ? "System & Service" : "系统与服务"
        }
        let sysRoot = NSMenuItem(title: sysTitle, action: nil, keyEquivalent: "")
        let sysSub = NSMenu()

        let permHeader = isEnglish
            ? "Permissions (\(permSnapshot.grantedCount)/4)"
            : "权限状态 (\(permSnapshot.grantedCount)/4)"
        let permItem = NSMenuItem(title: permHeader, action: nil, keyEquivalent: "")
        let permSub = NSMenu()
        for key in MacPermissionKey.allCases {
            let status = permSnapshot.statuses[key] ?? .unknown
            let icon: String
            let suffix: String
            switch status {
            case .granted:
                icon = "✅"
                suffix = isEnglish ? "Granted" : "已授权"
            case .notDetermined:
                icon = "⏳"
                suffix = isEnglish ? "Not Requested · Click to Allow" : "待请求 · 点击授权"
            case .denied, .unknown:
                icon = "⚠️"
                suffix = isEnglish ? "Not Granted · Open Settings" : "未授权 · 点击前往设置"
            }
            let subItem = NSMenuItem(
                title: "\(icon) \(key.title)（\(suffix)）",
                action: #selector(openPermissionFromMenu(_:)),
                keyEquivalent: ""
            )
            subItem.representedObject = key.rawValue
            if key == .accessibility && status != .granted && AppCodeSignature.isAdhocSigned {
                let adhocHint = isEnglish
                    ? "If already checked in System Settings, click \"−\" to remove the old entry and re-add with \"+\" (permanent with a Developer ID certificate)"
                    : "若系统设置里已勾选，请点「−」移除旧条目后重新「+」添加（导入正式签名证书后可一劳永逸）"
                subItem.toolTip = adhocHint
                permSub.addItem(subItem)

                let hintText = "   💡 \(adhocHint)"
                let hintItem = NSMenuItem(title: hintText, action: nil, keyEquivalent: "")
                hintItem.isEnabled = false
                hintItem.toolTip = adhocHint
                hintItem.attributedTitle = NSAttributedString(
                    string: hintText,
                    attributes: [
                        .font: NSFont.systemFont(ofSize: 11),
                        .foregroundColor: NSColor.secondaryLabelColor
                    ]
                )
                permSub.addItem(hintItem)
            } else {
                permSub.addItem(subItem)
            }
        }
        permSub.addItem(NSMenuItem.separator())
        permSub.addItem(NSMenuItem(
            title: isEnglish ? "Re-check Permissions" : "重新检测权限",
            action: #selector(recheckPermissionsAction),
            keyEquivalent: ""
        ))
        permItem.submenu = permSub
        sysSub.addItem(permItem)

        sysSub.addItem(NSMenuItem.separator())
        sysSub.addItem(NSMenuItem(
            title: isEnglish ? "Restart Local Service" : "重启本地服务",
            action: #selector(restartLocalService),
            keyEquivalent: ""
        ))
        if supervisor.state == .stopped {
            sysSub.addItem(NSMenuItem(
                title: isEnglish ? "Start Local Service" : "启动本地服务",
                action: #selector(startLocalService),
                keyEquivalent: ""
            ))
        } else {
            sysSub.addItem(NSMenuItem(
                title: isEnglish ? "Stop Local Service" : "停止本地服务",
                action: #selector(stopLocalService),
                keyEquivalent: ""
            ))
        }

        sysSub.addItem(NSMenuItem.separator())
        sysSub.addItem(NSMenuItem(
            title: isEnglish ? "Clear Annotations (Esc)" : "清除屏幕标注 (Esc)",
            action: #selector(clearAnnotations),
            keyEquivalent: ""
        ))
        sysSub.addItem(NSMenuItem(
            title: isEnglish ? "Emergency Stop (Esc × 2)" : "紧急停止 (连按两次 Esc)",
            action: #selector(emergencyStop),
            keyEquivalent: ""
        ))

        sysSub.addItem(NSMenuItem.separator())
        sysSub.addItem(NSMenuItem(
            title: isEnglish ? "Onboarding Guide…" : "新手引导…",
            action: #selector(openOnboardingAction),
            keyEquivalent: ""
        ))
        let updateTitle: String
        if updater.isDownloadingUpdate {
            updateTitle = isEnglish ? "Downloading Update…" : "正在下载更新…"
        } else if updater.isCheckingUpdates {
            updateTitle = isEnglish ? "Checking for Updates…" : "正在检查更新…"
        } else {
            updateTitle = isEnglish ? "Check for Updates…" : "检查更新…"
        }
        let updateItem = NSMenuItem(
            title: updateTitle,
            action: #selector(checkForUpdatesAction),
            keyEquivalent: ""
        )
        updateItem.isEnabled = !updater.isBusy
        sysSub.addItem(updateItem)

        sysRoot.submenu = sysSub
        menu.addItem(sysRoot)

        menu.addItem(NSMenuItem.separator())

        // 第四区：退出（1 行）
        menu.addItem(NSMenuItem(
            title: isEnglish ? "Quit OpenDive" : "退出 OpenDive",
            action: #selector(quitApp),
            keyEquivalent: "q"
        ))
        return menu
    }

    private func rebuildMenus() {
        if openMenuCount > 0 {
            pendingMenuRebuild = true
            let activeSpec = currentActiveModelSpec()
            let rootTitle = modelRootMenuTitle(activeSpec: activeSpec)
            statusModelRootItem?.title = rootTitle
            glassModelRootItem?.title = rootTitle
            if let sm = statusModelSubmenu {
                populateModelSubmenu(sm)
            }
            if let gm = glassModelSubmenu {
                populateModelSubmenu(gm)
            }
            return
        }
        pendingMenuRebuild = false
        let statusMenu = buildActionMenu(isStatusMenu: true)
        statusRootMenu = statusMenu
        statusItem?.menu = statusMenu

        let glassMenu = buildActionMenu(isStatusMenu: false)
        glassRootMenu = glassMenu
        glassView?.menu = glassMenu
    }

    func menuWillOpen(_ menu: NSMenu) {
        refreshStatusBarIcon()
        if menu === statusRootMenu || menu === glassRootMenu {
            openMenuCount += 1
            refreshProvidersIfStale()
        } else if menu === statusModelSubmenu || menu === glassModelSubmenu {
            refreshProvidersIfStale()
        }
    }

    func menuDidClose(_ menu: NSMenu) {
        if menu === statusRootMenu || menu === glassRootMenu {
            openMenuCount = max(0, openMenuCount - 1)
            if openMenuCount == 0 && pendingMenuRebuild {
                DispatchQueue.main.async { [weak self] in
                    self?.rebuildMenus()
                }
            }
        }
    }

    private func currentActiveModelSpec() -> String {
        if !activeProvider.isEmpty {
            return activeProvider
        }
        let sup = supervisor.modelDisplayName
        return sup == "—" ? "" : sup
    }

    private func cleanDisplayModelName(_ raw: String) -> String {
        var stripped = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !stripped.isEmpty else { return "" }

        let prefixes = [
            "magpie:",
            "custom:",
            "openai:",
            "anthropic:",
            "gemini:",
            "deepseek:",
            "codex/",
            "deepseek/",
            "auto/",
            "openai/",
            "anthropic/",
            "google/",
            "gemini/"
        ]
        var changed = true
        while changed {
            changed = false
            for prefix in prefixes {
                if stripped.lowercased().hasPrefix(prefix) {
                    stripped = String(stripped.dropFirst(prefix.count))
                    changed = true
                }
            }
        }
        if let slashIdx = stripped.lastIndex(of: "/") {
            let tail = String(stripped[stripped.index(after: slashIdx)...])
            if !tail.isEmpty { stripped = tail }
        }

        let lower = stripped.lowercased()
        if lower.hasPrefix("gpt-6.1-sol") { return "GPT-6.1-Sol" }
        if lower.hasPrefix("gpt-6.1-terra") { return "GPT-6.1-Terra" }
        if lower.hasPrefix("gpt-4o-realtime") || lower == "gpt-realtime" { return "GPT-Realtime" }
        if lower == "gpt-4o" { return "GPT-4o" }
        if lower.hasPrefix("deepseek-v4.1-flash") { return "DeepSeek-V4.1-Flash" }
        if lower.hasPrefix("qwen3.8-omni") { return "Qwen3.8-Omni" }
        if lower.hasPrefix("qwen-omni") { return "Qwen-Omni" }
        if lower == "gemini-2.5-flash" { return "Gemini-2.5-Flash" }
        if lower.hasPrefix("gemini-2.5-flash-live") { return "Gemini-Live" }
        if lower.hasPrefix("claude-sonnet-4") { return "Claude-Sonnet-4" }

        if stripped.lowercased().hasSuffix("-standard") {
            stripped = String(stripped.dropLast("-standard".count))
        }
        var formatted = stripped
            .replacingOccurrences(of: "gpt-", with: "GPT-", options: .caseInsensitive)
            .replacingOccurrences(of: "deepseek-", with: "DeepSeek-", options: .caseInsensitive)
            .replacingOccurrences(of: "claude-", with: "Claude-", options: .caseInsensitive)
            .replacingOccurrences(of: "gemini-", with: "Gemini-", options: .caseInsensitive)
            .replacingOccurrences(of: "qwen", with: "Qwen", options: .caseInsensitive)
        if formatted.count > 28 {
            formatted = String(formatted.prefix(27)) + "…"
        }
        return formatted
    }

    private func shortModelName(_ spec: String) -> String {
        return cleanDisplayModelName(spec)
    }

    private func modelRootMenuTitle(activeSpec: String) -> String {
        let short = cleanDisplayModelName(activeSpec)
        if short.isEmpty {
            return isEnglish ? "Switch Model" : "切换模型"
        }
        return isEnglish ? "Switch Model · \(short)" : "切换模型 · \(short)"
    }

    private func localizedSourceName(_ source: ProviderSourceItem) -> String {
        switch source.id {
        case "chatgpt":
            return isEnglish ? "ChatGPT Subscription" : "ChatGPT 订阅"
        case "claude":
            return isEnglish ? "Claude Subscription" : "Claude 订阅"
        case "agy":
            return isEnglish ? "AGY Subscription" : "AGY 订阅"
        case "deepseek":
            return isEnglish ? "DeepSeek Subscription" : "DeepSeek 订阅"
        case "magpie":
            return isEnglish ? "Magpie Models" : "Magpie 可用模型"
        case "custom":
            return isEnglish ? "Custom Gateway" : "自定义网关"
        default:
            return source.label
        }
    }

    private func localizedSourceStatus(_ status: String) -> String {
        switch status {
        case "connected":
            return isEnglish ? "Connected" : "已连接"
        case "disabled":
            return isEnglish ? "Switched Off" : "已关闭"
        case "unconfigured":
            return isEnglish ? "Unconfigured" : "未配置"
        case "unavailable":
            return isEnglish ? "Unavailable" : "不可用"
        default:
            return status
        }
    }

    private func formattedStatusHint(_ source: ProviderSourceItem) -> String {
        let detail = source.statusDetail.trimmingCharacters(in: .whitespacesAndNewlines)
        if let range = detail.range(of: "magpie provider on ") {
            let cmd = String(detail[range.lowerBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            return isEnglish ? "Run: \(cmd)" : "可运行: \(cmd)"
        }
        if isEnglish {
            switch (source.id, source.status) {
            case ("chatgpt", "unconfigured"):
                return "Sign in to Magpie Codex or set OPENAI_API_KEY"
            case ("claude", "unconfigured"):
                return "Sign in to Magpie Claude or set ANTHROPIC_API_KEY"
            case ("agy", "unconfigured"):
                return "Sign in to Magpie Gemini or set GEMINI_API_KEY"
            case ("deepseek", "unconfigured"):
                return "Sign in to Magpie DeepSeek or set DEEPSEEK_API_KEY"
            case ("magpie", "unavailable"):
                return "Magpie gateway not detected (127.0.0.1:3425)"
            default:
                break
            }
        }
        if detail.count > 58 {
            return String(detail.prefix(57)) + "…"
        }
        return detail
    }

    private func populateModelSubmenu(_ submenu: NSMenu) {
        submenu.removeAllItems()

        let activeSpec = currentActiveModelSpec()
        let activeDisplay = activeSpec.isEmpty
            ? (isEnglish ? "Not selected" : "未选择")
            : cleanDisplayModelName(activeSpec)
        let currentItem = NSMenuItem(
            title: isEnglish ? "Active: \(activeDisplay)" : "当前: \(activeDisplay)",
            action: nil,
            keyEquivalent: ""
        )
        currentItem.isEnabled = false
        submenu.addItem(currentItem)
        submenu.addItem(NSMenuItem.separator())

        if let catalog = providerCatalog, !catalog.sources.isEmpty {
            for source in catalog.sources {
                let groupName = localizedSourceName(source)
                let visibleModels = source.models.filter {
                    $0.supportsVision != false || $0.spec == activeSpec
                }
                if !visibleModels.isEmpty {
                    let groupItem = NSMenuItem(
                        title: "\(groupName) (\(visibleModels.count))",
                        action: nil,
                        keyEquivalent: ""
                    )
                    let groupMenu = NSMenu()
                    var containsActive = false
                    for model in visibleModels {
                        let baseTitle = model.label.isEmpty ? (model.modelId ?? model.spec) : model.label
                        let title = model.supportsVision == false
                            ? "\(baseTitle) [\(isEnglish ? "No Vision" : "无视觉")]"
                            : baseTitle
                        let item = NSMenuItem(
                            title: title,
                            action: #selector(selectModelFromMenu(_:)),
                            keyEquivalent: ""
                        )
                        item.target = self
                        item.representedObject = model.spec
                        item.toolTip = model.spec
                        let isSelected = (model.spec == activeSpec)
                        item.state = isSelected ? .on : .off
                        if isSelected { containsActive = true }
                        groupMenu.addItem(item)
                    }
                    groupItem.state = containsActive ? .on : .off
                    groupItem.submenu = groupMenu
                    submenu.addItem(groupItem)
                } else if !source.models.isEmpty {
                    let textOnlyHint = isEnglish ? "Text-only, no vision" : "仅纯文本模型，不支持视觉"
                    let groupItem = NSMenuItem(
                        title: "\(groupName) (\(textOnlyHint))",
                        action: nil,
                        keyEquivalent: ""
                    )
                    groupItem.isEnabled = false
                    groupItem.toolTip = source.statusDetail
                    submenu.addItem(groupItem)
                } else {
                    let statusText = localizedSourceStatus(source.status)
                    let groupItem = NSMenuItem(
                        title: "\(groupName) (\(statusText))",
                        action: nil,
                        keyEquivalent: ""
                    )
                    groupItem.isEnabled = false
                    groupItem.toolTip = source.statusDetail
                    submenu.addItem(groupItem)

                    let hint = formattedStatusHint(source)
                    if !hint.isEmpty {
                        let hintText = "   \(hint)"
                        let hintItem = NSMenuItem(title: hintText, action: nil, keyEquivalent: "")
                        hintItem.isEnabled = false
                        hintItem.toolTip = source.statusDetail
                        hintItem.attributedTitle = NSAttributedString(
                            string: hintText,
                            attributes: [
                                .font: NSFont.systemFont(ofSize: 11),
                                .foregroundColor: NSColor.secondaryLabelColor
                            ]
                        )
                        submenu.addItem(hintItem)
                    }
                }
            }
        } else if let catalog = providerCatalog, !catalog.models.isEmpty {
            for model in catalog.models where model.supportsVision != false || model.spec == activeSpec {
                let baseTitle = model.label.isEmpty ? (model.modelId ?? model.spec) : model.label
                let title = model.supportsVision == false
                    ? "\(baseTitle) [\(isEnglish ? "No Vision" : "无视觉")]"
                    : baseTitle
                let item = NSMenuItem(
                    title: title,
                    action: #selector(selectModelFromMenu(_:)),
                    keyEquivalent: ""
                )
                item.target = self
                item.representedObject = model.spec
                item.toolTip = model.spec
                item.state = (model.spec == activeSpec) ? .on : .off
                submenu.addItem(item)
            }
        } else {
            let emptyTitle: String
            if supervisor.state == .stopped {
                emptyTitle = isEnglish ? "Local service stopped" : "本地服务未启动"
            } else if isFetchingProviders {
                emptyTitle = isEnglish ? "Loading models…" : "正在加载模型列表…"
            } else {
                emptyTitle = isEnglish ? "No model catalog loaded yet" : "尚未获取到模型列表"
            }
            let placeholder = NSMenuItem(title: emptyTitle, action: nil, keyEquivalent: "")
            placeholder.isEnabled = false
            submenu.addItem(placeholder)
        }

        submenu.addItem(NSMenuItem.separator())
        let refreshTitle = isFetchingProviders
            ? (isEnglish ? "Refreshing Models…" : "正在刷新模型列表…")
            : (isEnglish ? "Refresh Models" : "刷新模型列表")
        let refreshItem = NSMenuItem(
            title: refreshTitle,
            action: #selector(refreshModelsAction),
            keyEquivalent: ""
        )
        refreshItem.target = self
        refreshItem.isEnabled = !isFetchingProviders
        submenu.addItem(refreshItem)
    }

    private func refreshProvidersIfStale() {
        guard supervisor.state != .stopped else { return }
        if providerCatalog == nil || Date().timeIntervalSince(lastProvidersFetchAt) > 2.0 {
            fetchProviders(forceRefresh: false)
        }
    }

    private func fetchProviders(forceRefresh: Bool, userInitiated: Bool = false) {
        if supervisor.state == .stopped {
            if userInitiated {
                setTransientFeedback(
                    isEnglish ? "Start local service before refreshing models" : "本地服务未运行，请先启动服务",
                    autoCollapseAfter: 3.0
                )
            }
            return
        }
        if isFetchingProviders && !forceRefresh {
            return
        }
        isFetchingProviders = true
        if userInitiated {
            rebuildMenus()
            setTransientFeedback(isEnglish ? "Refreshing model list..." : "正在刷新模型列表…")
        }

        let endpoint = supervisor.baseURL.appendingPathComponent(forceRefresh ? "api/providers/refresh" : "api/providers")
        var req = URLRequest(url: endpoint)
        req.httpMethod = forceRefresh ? "POST" : "GET"
        req.timeoutInterval = forceRefresh ? 8.0 : 5.0
        req.cachePolicy = .reloadIgnoringLocalCacheData

        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                self.isFetchingProviders = false
                guard err == nil,
                      let http = resp as? HTTPURLResponse,
                      (200..<300).contains(http.statusCode),
                      let data = data,
                      let decoded = try? JSONDecoder().decode(ProviderCatalogResponse.self, from: data) else {
                    self.rebuildMenus()
                    if userInitiated {
                        self.setTransientFeedback(
                            self.isEnglish ? "Failed to refresh models" : "刷新模型列表失败",
                            autoCollapseAfter: 3.0
                        )
                    }
                    return
                }
                self.providerCatalog = decoded
                self.lastProvidersFetchAt = Date()
                self.rebuildMenus()
                self.syncOnboardingContext()
                if userInitiated {
                    let count = decoded.totalModels ?? decoded.models.count
                    self.setTransientFeedback(
                        self.isEnglish ? "Refreshed \(count) models" : "已刷新模型列表（共 \(count) 个）",
                        autoCollapseAfter: 3.0
                    )
                }
            }
        }.resume()
    }

    private func switchProvider(to spec: String) {
        let prevProvider = activeProvider
        activeProvider = spec
        supervisor.updateModelName(spec)
        rebuildMenus()
        setTransientFeedback(
            isEnglish ? "Switching model: \(shortModelName(spec))..." : "正在切换模型：\(shortModelName(spec))…"
        )

        let endpoint = supervisor.baseURL.appendingPathComponent("api/settings")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 3.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["provider": spec])

        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                if err == nil,
                   let http = resp as? HTTPURLResponse,
                   (200..<300).contains(http.statusCode),
                   let data = data,
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let settingsObj = json["settings"] as? [String: Any] {
                    self.applySettingsPayload(settingsObj, announceProviderChange: false)
                    self.setTransientFeedback(
                        self.isEnglish
                            ? "Model switched: \(self.shortModelName(spec))"
                            : "已切换模型：\(self.shortModelName(spec))",
                        autoCollapseAfter: 3.0
                    )
                    return
                }

                // Fallback to WebSocket if HTTP failed while socket is open
                if self.isConnected {
                    self.sendJSON(["type": "settings.update", "data": ["provider": spec]])
                    self.setTransientFeedback(
                        self.isEnglish
                            ? "Model switched: \(self.shortModelName(spec))"
                            : "已切换模型：\(self.shortModelName(spec))",
                        autoCollapseAfter: 3.0
                    )
                } else {
                    self.activeProvider = prevProvider
                    if !prevProvider.isEmpty {
                        self.supervisor.updateModelName(prevProvider)
                    }
                    self.rebuildMenus()
                    self.setTransientFeedback(
                        self.isEnglish ? "Failed to switch model (server offline)" : "切换模型失败（本地服务未响应）",
                        autoCollapseAfter: 3.5
                    )
                }
            }
        }.resume()
    }

    // MARK: - 权限检测与浮窗提示条

    private func startPermissionPollTimer() {
        permTimer?.invalidate()
        permTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            self?.refreshPermissions(postToServer: true)
        }
    }

    private func refreshPermissions(postToServer: Bool) {
        let next = MacPermissionSnapshot.collectCurrent()
        self.permSnapshot = next
        if postToServer, case .running = supervisor.state {
            next.postToServer(baseURL: supervisor.baseURL)
        }
        DispatchQueue.main.async {
            self.updatePermissionBannerUI()
            self.rebuildMenus()
            self.syncOnboardingContext()
        }
    }

    private func updatePermissionBannerUI() {
        let missing = permSnapshot.criticalMissing
        firstMissingCritical = missing.first
        if missing.isEmpty {
            permBanner?.isHidden = true
        } else {
            let names = missing.map { $0.title }.joined(separator: " / ")
            if missing.contains(.accessibility) && AppCodeSignature.isAdhocSigned {
                let adhocTip = isEnglish
                    ? "If already checked in System Settings, click \"−\" to remove the old entry and re-add with \"+\" (permanent with a Developer ID certificate)"
                    : "若系统设置里已勾选，请点「−」移除旧条目后重新「+」添加（导入正式签名证书后可一劳永逸）"
                permLabel?.stringValue = isEnglish
                    ? "⚠️ Missing \(names) (if checked, click \"−\" then \"+\")"
                    : "⚠️ 缺少「\(names)」权限（若已勾选请「−」移除后重新「+」添加）"
                permLabel?.toolTip = adhocTip
            } else {
                permLabel?.stringValue = isEnglish
                    ? "⚠️ Missing \(names) permission; screen capture/control limited"
                    : "⚠️ 缺少「\(names)」权限，看屏与桌面操控受限"
                permLabel?.toolTip = nil
            }
            permGrantBtn?.title = isEnglish ? "Grant" : "前往授权"
            permBanner?.isHidden = false
        }
        layoutComposer(animated: true)
    }

    // MARK: - 全屏叠加层 & 液态玻璃浮窗

    func activeTargetScreen() -> NSScreen {
        HUDGeometry.activeTargetScreen() ?? NSScreen.main ?? NSScreen.screens.first!
    }

    private func setupOverlayWindow() {
        overlayWindow = InkwashOverlayWindow()
        let unionFrame = overlayWindow.frame
        overlayView = InkwashOverlayView(frame: NSRect(origin: .zero, size: unionFrame.size))
        overlayWindow.contentView = overlayView
        updateOverlayScreenIfNeeded()
        overlayWindow.orderFrontRegardless()

        confirmRingPanel = ConfirmRingPanel()
        agentCursorPanel = AgentCursorPanel()

        liveStepPillPanel = LiveStepPillPanel()
        liveStepPillPanel.onPauseResume = { [weak self] in
            self?.togglePauseResumeSession()
        }
        liveStepPillPanel.onRequestSteerFocus = { [weak self] in
            guard let self = self else { return }
            self.capturePreviousFrontmostApp()
            NSApp.activate(ignoringOtherApps: true)
            self.liveStepPillPanel.focusSteerField()
        }
        liveStepPillPanel.onSteerSubmit = { [weak self] text in
            self?.steerSession(text)
            self?.yieldFocusToPreviousApp()
        }
        liveStepPillPanel.onSteerCollapse = { [weak self] in
            self?.yieldFocusToPreviousApp()
        }
        liveStepPillPanel.onStop = { [weak self] in
            self?.emergencyStop()
        }
        liveStepPillPanel.onBargeIn = { [weak self] in
            self?.bargeInLiveCompanion()
        }
        liveStepPillPanel.onLiveStop = { [weak self] in
            self?.stopLiveCompanion(sendStopRequest: true)
        }

        liveCompanionIslandPanel = LiveCompanionIslandPanel()
        liveCompanionIslandPanel.onToggleMic = { [weak self] in
            self?.toggleLiveMicAction()
        }
        liveCompanionIslandPanel.onBargeIn = { [weak self] in
            self?.bargeInLiveCompanion()
        }
        liveCompanionIslandPanel.onStop = { [weak self] in
            self?.stopLiveCompanion(sendStopRequest: true)
        }

        askResultPanel = AskResultPanel()
        askResultPanel.onDismiss = { [weak self] in
            guard let self = self else { return }
            if NSApp.isActive || self.askResultPanel.isKeyWindow {
                self.yieldFocusToPreviousApp()
            }
            self.refreshActionButton()
        }
        askResultPanel.onRequestFollowUpFocus = { [weak self] in
            guard let self = self else { return }
            self.capturePreviousFrontmostApp()
            NSApp.activate(ignoringOtherApps: true)
            self.askResultPanel.focusFollowUpField()
        }
        askResultPanel.onFollowUpSubmit = { [weak self] question, conversationId in
            self?.submitAskQuestion(question, conversationId: conversationId, isFollowUp: true)
        }
        askResultPanel.onRunAsAction = { [weak self] askId, conversationId, question, answer in
            self?.convertAskToAction(askId: askId, conversationId: conversationId, question: question, answer: answer)
        }

        onboardingPanel = OnboardingPanel()
        onboardingPanel.onOpenPermissions = { [weak self] in
            self?.openMissingCriticalPermission()
        }
        onboardingPanel.onRecheckPermissions = { [weak self] in
            self?.refreshPermissions(postToServer: true)
        }
        onboardingPanel.onOpenModelSettings = { [weak self] anchorView in
            self?.openModelSettingsFromOnboarding(anchorView: anchorView)
        }
        onboardingPanel.onRefreshModels = { [weak self] in
            self?.fetchProviders(forceRefresh: true, userInitiated: true)
        }
        onboardingPanel.onRunDemoAnnotation = { [weak self] in
            self?.runDemoAnnotation()
        }
        onboardingPanel.onCompleted = { [weak self] in
            self?.activateAndFocusInput(repositionToActiveScreen: true)
        }
    }

    private func currentTargetScreen() -> NSScreen {
        let active = activeTargetScreen()
        return HUDGeometry.resolveScreen(
            for: lastSnapshotDimensions,
            displayId: lastSnapshotDisplayId,
            preferred: active
        ) ?? active
    }

    private func updateOverlayScreenIfNeeded() {
        guard overlayWindow != nil, overlayView != nil else { return }
        let targetScreen = currentTargetScreen()
        let offset = overlayWindow.syncToScreens(targetScreen: targetScreen)
        let expectedSize = overlayWindow.frame.size
        if overlayView.frame.size != expectedSize {
            overlayView.frame = NSRect(origin: .zero, size: expectedSize)
        }
        overlayView.targetOffset = offset
    }

    private func currentTargetPillHeight() -> CGFloat {
        var h = basePillHeight
        if shouldShowStatusRow() {
            h += statusRowHeight
        }
        if isLiveCompanionActive {
            h += liveRowHeight
        }
        if hasPermWarning {
            h += permRowHeight
        }
        if hasConfirmBanner {
            h += confirmRowHeight
        }
        return h
    }

    private func shouldShowStatusRow() -> Bool {
        if isWorking || isListening || !isConnected { return true }
        if !liveLastError.isEmpty { return true }
        if let txt = feedbackText, !txt.isEmpty { return true }
        if let clip = clipboardHintText, !clip.isEmpty { return true }
        return false
    }

    private func setupComposerPanel() {
        let screenFrame = activeTargetScreen().visibleFrame
        let initPillH = currentTargetPillHeight()
        let winW = pillWidth + shadowPad * 2
        let winH = initPillH + shadowPad * 2
        let rect = NSRect(
            x: round(screenFrame.midX - winW / 2),
            y: round(screenFrame.minY + 18),
            width: winW,
            height: winH
        )

        composerPanel = FocusableGlassPanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        composerPanel.appearance = NSAppearance(named: .darkAqua)
        composerPanel.level = .floating
        composerPanel.isOpaque = false
        composerPanel.backgroundColor = .clear
        composerPanel.hasShadow = false
        composerPanel.isMovableByWindowBackground = true
        composerPanel.hidesOnDeactivate = false
        composerPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        composerPanel.onRequestFocus = { [weak self] in
            self?.activateAndFocusInput(repositionToActiveScreen: false)
        }
        composerPanel.interactiveInputFrameProvider = { [weak self] in
            guard let self = self else { return .zero }
            return self.inputField.convert(self.inputField.bounds, to: nil)
        }

        rootCanvas = NSView(frame: NSRect(x: 0, y: 0, width: winW, height: winH))
        rootCanvas.wantsLayer = true
        rootCanvas.layer?.backgroundColor = NSColor.clear.cgColor

        let pillFrame = NSRect(x: shadowPad, y: shadowPad, width: pillWidth, height: initPillH)
        shadowWrapper = NSView(frame: pillFrame)
        shadowWrapper.wantsLayer = true
        shadowWrapper.layer?.backgroundColor = NSColor.clear.cgColor
        shadowWrapper.layer?.cornerRadius = pillCornerRadius
        shadowWrapper.layer?.masksToBounds = false
        shadowWrapper.layer?.shadowColor = NSColor.black.cgColor
        shadowWrapper.layer?.shadowOpacity = 0.28
        shadowWrapper.layer?.shadowRadius = 14
        shadowWrapper.layer?.shadowOffset = CGSize(width: 0, height: -4)
        shadowWrapper.layer?.shadowPath = CGPath(
            roundedRect: CGRect(origin: .zero, size: pillFrame.size),
            cornerWidth: pillCornerRadius,
            cornerHeight: pillCornerRadius,
            transform: nil
        )
        rootCanvas.addSubview(shadowWrapper)

        glassView = NSVisualEffectView(frame: NSRect(origin: .zero, size: pillFrame.size))
        glassView.appearance = NSAppearance(named: .darkAqua)
        glassView.material = .hudWindow
        glassView.blendingMode = .behindWindow
        glassView.state = .active
        glassView.maskImage = makeRoundedMaskImage(cornerRadius: pillCornerRadius)
        glassView.wantsLayer = true
        glassView.layer?.cornerRadius = pillCornerRadius
        glassView.layer?.masksToBounds = true
        shadowWrapper.addSubview(glassView)

        tintOverlay = NSView(frame: glassView.bounds)
        tintOverlay.autoresizingMask = [.width, .height]
        tintOverlay.wantsLayer = true
        tintOverlay.layer?.cornerRadius = pillCornerRadius
        tintOverlay.layer?.masksToBounds = true
        tintOverlay.layer?.backgroundColor = NSColor(srgbRed: 0.08, green: 0.09, blue: 0.12, alpha: 0.62).cgColor
        tintOverlay.layer?.borderWidth = 1.0
        tintOverlay.layer?.borderColor = NSColor(white: 1.0, alpha: 0.17).cgColor
        glassView.addSubview(tintOverlay)

        // 左侧 Blossom 状态光点
        orbView = BlossomOrbView(frame: .zero)
        orbView.toolTip = "OpenDive · ⌃Space 呼出或隐藏 · Esc 清标注"
        glassView.addSubview(orbView)

        // 幽灵补全层与 Tab 徽标（置于 inputField 下层，零拦截鼠标）
        ghostLabel = NSTextField(labelWithString: "")
        ghostLabel.font = NSFont.systemFont(ofSize: 15, weight: .regular)
        ghostLabel.textColor = NSColor(white: 1.0, alpha: 0.34)
        ghostLabel.lineBreakMode = .byTruncatingTail
        ghostLabel.isHidden = true
        glassView.addSubview(ghostLabel)

        tabHintBadge = NSTextField(labelWithString: "⇥ Tab")
        tabHintBadge.font = NSFont.systemFont(ofSize: 10.5, weight: .semibold)
        tabHintBadge.textColor = NSColor(white: 1.0, alpha: 0.62)
        tabHintBadge.alignment = .center
        tabHintBadge.wantsLayer = true
        tabHintBadge.layer?.cornerRadius = 5
        tabHintBadge.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.08).cgColor
        tabHintBadge.layer?.borderWidth = 1
        tabHintBadge.layer?.borderColor = NSColor(white: 1.0, alpha: 0.16).cgColor
        tabHintBadge.isHidden = true
        glassView.addSubview(tabHintBadge)

        // 中间输入区（禁用按钮回车快捷键，严格保护中文 IME 选词，并支持 Cmd+C/V/X/A/Z）
        inputField = ComposerTextField(frame: .zero)
        inputField.placeholderAttributedString = NSAttributedString(
            string: "告诉 OpenDive 你想做什么…",
            attributes: [
                .foregroundColor: NSColor(white: 1.0, alpha: 0.45),
                .font: NSFont.systemFont(ofSize: 15, weight: .regular)
            ]
        )
        inputField.isEditable = true
        inputField.isSelectable = true
        inputField.allowsEditingTextAttributes = false
        inputField.importsGraphics = false
        inputField.isBordered = false
        inputField.drawsBackground = false
        inputField.focusRingType = .none
        inputField.textColor = .white
        inputField.font = NSFont.systemFont(ofSize: 15, weight: .regular)
        inputField.cell?.usesSingleLineMode = true
        inputField.cell?.lineBreakMode = .byTruncatingHead
        inputField.delegate = self
        composerPanel.inputField = inputField
        if let fe = composerPanel.fieldEditor(true, for: inputField) as? NSTextView {
            fe.isRichText = false
            fe.importsGraphics = false
            fe.allowsUndo = true
        }
        glassView.addSubview(inputField)

        // 右侧极简图标组：清标注（仅存在标注时显示）· 模式切换 · 麦克风 · 发送/停止
        clearButton = GlassIconButton(frame: .zero)
        clearButton.target = self
        clearButton.action = #selector(clearAnnotations)
        clearButton.toolTip = "清除屏幕标注 (Esc)"
        clearButton.setSymbol("eraser.line.dashed", pointSize: 13.5, weight: .medium, tint: NSColor(white: 1.0, alpha: 0.78))
        clearButton.isHidden = true
        glassView.addSubview(clearButton)

        modeButton = GlassIconButton(frame: .zero)
        modeButton.target = self
        modeButton.action = #selector(cycleMode)
        glassView.addSubview(modeButton)

        voiceButton = GlassIconButton(frame: .zero)
        voiceButton.target = self
        voiceButton.action = #selector(toggleVoice)
        voiceButton.toolTip = "语音输入（点击开始/停止）"
        glassView.addSubview(voiceButton)

        actionButton = GlassIconButton(frame: .zero)
        actionButton.target = self
        actionButton.action = #selector(handleActionButton)
        actionButton.cornerRadiusValue = 15
        glassView.addSubview(actionButton)

        // 底部展开分割线与副行状态
        dividerLine = NSView(frame: .zero)
        dividerLine.wantsLayer = true
        dividerLine.layer?.backgroundColor = NSColor(white: 1.0, alpha: 0.08).cgColor
        glassView.addSubview(dividerLine)

        statusLabel = NSTextField(labelWithString: "")
        statusLabel.font = NSFont.systemFont(ofSize: 12, weight: .regular)
        statusLabel.textColor = NSColor(white: 1.0, alpha: 0.76)
        statusLabel.lineBreakMode = .byTruncatingTail
        glassView.addSubview(statusLabel)

        // Live 实时陪伴一体化控制条（仅用户手动开启 Live 后于分割线下方轻盈展示，零嵌套盒与零 emoji）
        liveBanner = NSView(frame: .zero)
        liveBanner.isHidden = true

        liveOrbView = LiveGradientOrbView(frame: .zero)
        liveBanner.addSubview(liveOrbView)

        liveStatusLabel = NSTextField(labelWithString: "")
        liveStatusLabel.textColor = NSColor(white: 1.0, alpha: 0.90)
        liveStatusLabel.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        liveStatusLabel.lineBreakMode = .byTruncatingTail
        liveStatusLabel.maximumNumberOfLines = 1
        liveBanner.addSubview(liveStatusLabel)

        liveBargeInButton = GlassIconButton(frame: .zero)
        liveBargeInButton.cornerRadiusValue = 13
        liveBargeInButton.borderWidthValue = 0.75
        liveBargeInButton.restBackgroundColor = NSColor(white: 1.0, alpha: 0.08)
        liveBargeInButton.hoverBackgroundColor = NSColor(srgbRed: 0.96, green: 0.62, blue: 0.04, alpha: 0.24)
        liveBargeInButton.restBorderColor = NSColor(white: 1.0, alpha: 0.14)
        liveBargeInButton.hoverBorderColor = NSColor(srgbRed: 0.98, green: 0.72, blue: 0.22, alpha: 0.45)
        liveBargeInButton.setSymbol("hand.raised.fill", pointSize: 11, weight: .medium, tint: NSColor(white: 1.0, alpha: 0.84))
        liveBargeInButton.target = self
        liveBargeInButton.action = #selector(bargeInLiveAction)
        liveBanner.addSubview(liveBargeInButton)

        liveMicButton = GlassIconButton(frame: .zero)
        liveMicButton.cornerRadiusValue = 13
        liveMicButton.borderWidthValue = 0.75
        liveMicButton.target = self
        liveMicButton.action = #selector(toggleLiveMicAction)
        liveBanner.addSubview(liveMicButton)

        liveStopButton = GlassIconButton(frame: .zero)
        liveStopButton.cornerRadiusValue = 13
        liveStopButton.borderWidthValue = 0.75
        liveStopButton.restBackgroundColor = NSColor(srgbRed: 0.94, green: 0.30, blue: 0.38, alpha: 0.14)
        liveStopButton.hoverBackgroundColor = NSColor(srgbRed: 0.94, green: 0.30, blue: 0.38, alpha: 0.30)
        liveStopButton.restBorderColor = NSColor(srgbRed: 0.96, green: 0.45, blue: 0.52, alpha: 0.28)
        liveStopButton.hoverBorderColor = NSColor(srgbRed: 0.98, green: 0.52, blue: 0.58, alpha: 0.52)
        liveStopButton.setSymbol("xmark", pointSize: 10.5, weight: .semibold, tint: NSColor(srgbRed: 0.99, green: 0.68, blue: 0.72, alpha: 0.95))
        liveStopButton.target = self
        liveStopButton.action = #selector(stopLiveFromBannerAction)
        liveBanner.addSubview(liveStopButton)
        glassView.addSubview(liveBanner)

        // 关键隐私权限缺失引导条（仅缺少屏幕录制或辅助功能权限时展开）
        permBanner = NSView(frame: .zero)
        permBanner.isHidden = true
        permBanner.wantsLayer = true
        permBanner.layer?.cornerRadius = 9
        permBanner.layer?.backgroundColor = NSColor(srgbRed: 0.96, green: 0.62, blue: 0.04, alpha: 0.16).cgColor
        permBanner.layer?.borderWidth = 1
        permBanner.layer?.borderColor = NSColor(srgbRed: 0.96, green: 0.62, blue: 0.04, alpha: 0.42).cgColor

        permLabel = NSTextField(labelWithString: "")
        permLabel.textColor = NSColor(srgbRed: 0.99, green: 0.85, blue: 0.48, alpha: 1.0)
        permLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        permLabel.lineBreakMode = .byTruncatingTail
        permBanner.addSubview(permLabel)

        permGrantBtn = NSButton(title: "前往授权", target: self, action: #selector(openMissingCriticalPermission))
        permGrantBtn.bezelStyle = .rounded
        permGrantBtn.controlSize = .small
        permBanner.addSubview(permGrantBtn)

        permRefreshBtn = NSButton(title: "↻", target: self, action: #selector(recheckPermissionsAction))
        permRefreshBtn.bezelStyle = .rounded
        permRefreshBtn.controlSize = .small
        permBanner.addSubview(permRefreshBtn)
        glassView.addSubview(permBanner)

        // 高风险安全确认条（仅触发 confirm 时展开）
        confirmBanner = NSView(frame: .zero)
        confirmBanner.isHidden = true

        confirmLabel = NSTextField(labelWithString: "安全确认")
        confirmLabel.textColor = NSColor(srgbRed: 0.99, green: 0.75, blue: 0.29, alpha: 1.0)
        confirmLabel.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        confirmLabel.lineBreakMode = .byTruncatingTail
        confirmBanner.addSubview(confirmLabel)

        confirmAllowButton = NSButton(title: "允许一次", target: self, action: #selector(approveConfirm))
        confirmAllowButton.bezelStyle = .rounded
        confirmAllowButton.controlSize = .small
        confirmBanner.addSubview(confirmAllowButton)

        confirmCancelButton = NSButton(title: "取消", target: self, action: #selector(cancelConfirm))
        confirmCancelButton.bezelStyle = .rounded
        confirmCancelButton.controlSize = .small
        confirmBanner.addSubview(confirmCancelButton)

        glassView.addSubview(confirmBanner)

        composerPanel.contentView = rootCanvas
        rebuildMenus()
        refreshThemeAppearance()
        refreshLocalizedUI()
        layoutComposer(animated: false)
    }

    private func refreshThemeAppearance() {
        let p = themePalette
        composerPanel?.appearance = p.appearance
        shadowWrapper?.layer?.shadowOpacity = p.isDark ? 0.28 : 0.14
        glassView?.appearance = p.appearance
        glassView?.material = p.glassMaterial
        tintOverlay?.layer?.backgroundColor = p.composerTintCG
        tintOverlay?.layer?.borderColor = p.glassBorderCG
        ghostLabel?.textColor = p.placeholderText
        tabHintBadge?.textColor = p.secondaryText
        tabHintBadge?.layer?.backgroundColor = p.subtleBG.cgColor
        tabHintBadge?.layer?.borderColor = p.subtleBorder.cgColor
        inputField?.textColor = p.primaryText
        clearButton?.restBackgroundColor = .clear
        clearButton?.hoverBackgroundColor = p.subtleHoverBG
        clearButton?.setSymbol("eraser.line.dashed", pointSize: 13.5, weight: .medium, tint: p.secondaryText)
        clearButton?.updateAppearance()
        dividerLine?.layer?.backgroundColor = p.dividerCG
        statusLabel?.textColor = p.secondaryText
        liveStatusLabel?.textColor = p.primaryText

        liveBargeInButton?.restBackgroundColor = p.subtleBG
        liveBargeInButton?.hoverBackgroundColor = NSColor(srgbRed: 0.96, green: 0.62, blue: 0.04, alpha: p.isDark ? 0.24 : 0.16)
        liveBargeInButton?.restBorderColor = p.subtleBorder
        liveBargeInButton?.hoverBorderColor = p.warnText.withAlphaComponent(0.50)
        liveBargeInButton?.setSymbol("hand.raised.fill", pointSize: 11, weight: .medium, tint: p.warnText)
        liveBargeInButton?.updateAppearance()

        liveStopButton?.restBackgroundColor = NSColor(srgbRed: 0.94, green: 0.30, blue: 0.38, alpha: p.isDark ? 0.14 : 0.10)
        liveStopButton?.hoverBackgroundColor = NSColor(srgbRed: 0.94, green: 0.30, blue: 0.38, alpha: p.isDark ? 0.30 : 0.20)
        liveStopButton?.restBorderColor = p.dangerText.withAlphaComponent(0.28)
        liveStopButton?.hoverBorderColor = p.dangerText.withAlphaComponent(0.52)
        liveStopButton?.setSymbol("xmark", pointSize: 10.5, weight: .semibold, tint: p.dangerText)
        liveStopButton?.updateAppearance()

        permBanner?.layer?.backgroundColor = NSColor(srgbRed: 0.96, green: 0.62, blue: 0.04, alpha: p.isDark ? 0.16 : 0.12).cgColor
        permBanner?.layer?.borderColor = p.warnText.withAlphaComponent(0.38).cgColor
        permLabel?.textColor = p.warnText
        confirmLabel?.textColor = p.warnText

        confirmRingPanel?.applyTheme(p)
        liveStepPillPanel?.applyTheme(p)
        liveCompanionIslandPanel?.applyTheme(p)
        askResultPanel?.applyTheme(p)
        onboardingPanel?.applyTheme(p)

        let placeholderText = currentComposerPlaceholder()
        inputField?.placeholderAttributedString = NSAttributedString(
            string: placeholderText,
            attributes: [
                .foregroundColor: p.placeholderText,
                .font: NSFont.systemFont(ofSize: 15, weight: .regular)
            ]
        )
        refreshVoiceButton()
        refreshActionButton()
        refreshLiveBannerAppearance()
        refreshLiveCompanionIsland()
    }

    private func currentComposerPlaceholder() -> String {
        if isAskMode {
            return isEnglish
                ? "Ask about what's on screen (read-only)..."
                : "询问当前屏幕内容…（只读问屏，不操作桌面）"
        }
        return isEnglish ? "Tell OpenDive what to do..." : "告诉 OpenDive 你想做什么…"
    }

    private func refreshLocalizedUI() {
        let p = themePalette
        let placeholderText = currentComposerPlaceholder()
        inputField?.placeholderAttributedString = NSAttributedString(
            string: placeholderText,
            attributes: [
                .foregroundColor: p.placeholderText,
                .font: NSFont.systemFont(ofSize: 15, weight: .regular)
            ]
        )
        clearButton?.toolTip = isEnglish ? "Clear annotations (Esc)" : "清除屏幕标注 (Esc)"
        refreshLiveBannerAppearance()
        confirmAllowButton?.title = isEnglish ? "Allow Once" : "允许一次"
        confirmCancelButton?.title = isEnglish ? "Cancel" : "取消"
        if hasConfirm, let reason = lastConfirmReason {
            confirmLabel?.stringValue = isEnglish ? "Confirm: \(reason)" : "安全确认：\(reason)"
        } else {
            confirmLabel?.stringValue = isEnglish ? "Safety Confirm" : "安全确认"
        }
        let missing = permSnapshot.criticalMissing
        if !missing.isEmpty {
            let names = missing.map { $0.title }.joined(separator: " / ")
            permLabel?.stringValue = isEnglish
                ? "⚠️ Missing \(names) permission; screen capture/control limited"
                : "⚠️ 缺少「\(names)」权限，看屏与桌面操控受限"
            permGrantBtn?.title = isEnglish ? "Grant" : "前往授权"
        }
        refreshStatusBarIcon()
        refreshOrbState()
        refreshModeButton()
        refreshVoiceButton()
        refreshActionButton()
        refreshGhostUI()
        refreshLiveStepPill()
        syncOnboardingContext()
        if let kind = clipboardHintKind {
            clipboardHintText = localizedClipboardHint(forKind: kind)
        }
        confirmRingPanel?.updateLanguage(isEnglish: isEnglish)
        rebuildMenus()
        layoutComposer(animated: false)
    }

    private func layoutComposer(animated: Bool) {
        guard composerPanel != nil, rootCanvas != nil else { return }
        let targetPillH = currentTargetPillHeight()
        let showStatus = shouldShowStatusRow()
        let showPerm = hasPermWarning
        let winW = pillWidth + shadowPad * 2
        let winH = targetPillH + shadowPad * 2

        var newWindowFrame = composerPanel.frame
        newWindowFrame.size = NSSize(width: winW, height: winH)

        let applyLayout = {
            self.composerPanel.setFrame(newWindowFrame, display: true)
            self.rootCanvas.frame = NSRect(x: 0, y: 0, width: winW, height: winH)
            self.shadowWrapper.frame = NSRect(x: self.shadowPad, y: self.shadowPad, width: self.pillWidth, height: targetPillH)
            self.shadowWrapper.layer?.shadowPath = CGPath(
                roundedRect: CGRect(origin: .zero, size: self.shadowWrapper.bounds.size),
                cornerWidth: self.pillCornerRadius,
                cornerHeight: self.pillCornerRadius,
                transform: nil
            )
            self.glassView.frame = self.shadowWrapper.bounds

            // 顶部主输入行（AppKit 坐标系原点在左下角，因此 topRowY 从 targetPillH 向下定位）
            let topRowY = targetPillH - self.basePillHeight
            self.orbView.frame = NSRect(x: 16, y: topRowY + 15, width: 24, height: 24)

            // 右侧按钮从右向左排布
            var rightX = self.pillWidth - 13
            rightX -= 30
            self.actionButton.frame = NSRect(x: rightX, y: topRowY + 12, width: 30, height: 30)

            rightX -= 6 + 28
            self.voiceButton.frame = NSRect(x: rightX, y: topRowY + 13, width: 28, height: 28)

            rightX -= 4 + 28
            self.modeButton.frame = NSRect(x: rightX, y: topRowY + 13, width: 28, height: 28)

            if self.hasAnnotations {
                rightX -= 4 + 28
                self.clearButton.frame = NSRect(x: rightX, y: topRowY + 13, width: 28, height: 28)
                self.clearButton.isHidden = false
            } else {
                self.clearButton.isHidden = true
            }

            let inputX: CGFloat = 50
            let inputW = max(160, rightX - inputX - 10)
            self.inputField.frame = NSRect(x: inputX, y: topRowY + 14.5, width: inputW, height: 22)
            self.layoutGhostOverlay()

            // 底部次级区域从下往上依次排布：confirmBanner -> permBanner -> statusLabel
            var nextBottomY: CGFloat = 0
            if self.hasConfirmBanner {
                self.confirmBanner.isHidden = false
                self.confirmBanner.frame = NSRect(x: 16, y: nextBottomY + 4, width: self.pillWidth - 32, height: self.confirmRowHeight - 6)
                let bw = self.confirmBanner.bounds.width
                self.confirmLabel.frame = NSRect(x: 4, y: 4, width: bw - 166, height: 18)
                self.confirmAllowButton.frame = NSRect(x: bw - 156, y: 2, width: 82, height: 22)
                self.confirmCancelButton.frame = NSRect(x: bw - 68, y: 2, width: 64, height: 22)
                nextBottomY += self.confirmRowHeight
            } else {
                self.confirmBanner.isHidden = true
            }

            if showPerm {
                self.permBanner.isHidden = false
                self.permBanner.frame = NSRect(x: 16, y: nextBottomY + 4, width: self.pillWidth - 32, height: self.permRowHeight - 6)
                let pw = self.permBanner.bounds.width
                self.permLabel.frame = NSRect(x: 8, y: 4, width: pw - 134, height: 18)
                self.permGrantBtn.frame = NSRect(x: pw - 118, y: 2, width: 78, height: 22)
                self.permRefreshBtn.frame = NSRect(x: pw - 34, y: 2, width: 28, height: 22)
                nextBottomY += self.permRowHeight
            } else {
                self.permBanner.isHidden = true
            }

            if self.isLiveCompanionActive {
                self.liveBanner.isHidden = false
                self.liveBanner.frame = NSRect(x: 16, y: nextBottomY + 2, width: self.pillWidth - 32, height: self.liveRowHeight - 4)
                let lw = self.liveBanner.bounds.width
                let bh = self.liveBanner.bounds.height
                let orbSize: CGFloat = 14
                self.liveOrbView.frame = NSRect(x: 2, y: round((bh - orbSize) * 0.5), width: orbSize, height: orbSize)
                let btnH: CGFloat = 26
                let btnY = round((bh - btnH) * 0.5)
                let stopW: CGFloat = 26
                let bargeW: CGFloat = 26
                let micW: CGFloat = self.isListening
                    ? (self.isEnglish ? 64 : 68)
                    : (self.isEnglish ? 56 : 56)
                self.liveStopButton.frame = NSRect(x: lw - stopW, y: btnY, width: stopW, height: btnH)
                self.liveBargeInButton.frame = NSRect(x: lw - stopW - 6 - bargeW, y: btnY, width: bargeW, height: btnH)
                self.liveMicButton.frame = NSRect(x: lw - stopW - 6 - bargeW - 6 - micW, y: btnY, width: micW, height: btnH)
                self.liveStatusLabel.frame = NSRect(
                    x: 24,
                    y: round((bh - 17) * 0.5),
                    width: max(90, self.liveMicButton.frame.minX - 32),
                    height: 17
                )
                nextBottomY += self.liveRowHeight
            } else {
                self.liveBanner.isHidden = true
            }

            self.dividerLine.isHidden = !(showStatus || showPerm || self.hasConfirmBanner || self.isLiveCompanionActive)
            if !self.dividerLine.isHidden {
                self.dividerLine.frame = NSRect(x: 16, y: topRowY, width: self.pillWidth - 32, height: 1)
            }

            if showStatus {
                self.statusLabel.isHidden = false
                self.statusLabel.frame = NSRect(x: 20, y: nextBottomY + 6, width: self.pillWidth - 40, height: 18)
                let primary = (self.feedbackText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !primary.isEmpty && (self.isLiveCompanionActive || self.liveLastError.isEmpty) {
                    self.statusLabel.stringValue = primary
                } else if !self.liveLastError.isEmpty {
                    self.statusLabel.stringValue = self.formattedLiveErrorLine()
                } else {
                    self.statusLabel.stringValue = self.clipboardHintText ?? ""
                }
            } else {
                self.statusLabel.isHidden = true
            }
        }

        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                applyLayout()
            }
        } else {
            applyLayout()
        }
    }

    private func refreshOrbState() {
        let providerHint = activeProvider.isEmpty ? "" : " [\(activeProvider)]"
        if !isConnected {
            orbView.state = .disconnected
            orbView.toolTip = isEnglish
                ? "Connecting to OpenDive local service..."
                : "正在连接 OpenDive 本地服务…"
        } else if isListening {
            orbView.state = .listening
            orbView.toolTip = continuousVoice
                ? (isEnglish ? "Continuous voice listening..." : "持续语音监听中…")
                : (isEnglish ? "Listening for voice command..." : "正在聆听语音指令…")
        } else if isWorking {
            orbView.state = .working
            orbView.toolTip = isEnglish
                ? "OpenDive is working\(providerHint) (press Esc × 2 to stop)"
                : "OpenDive 正在执行任务\(providerHint)（连按两次 Esc 可急停）"
        } else if isLiveCompanionActive {
            orbView.state = .live
            orbView.toolTip = isEnglish
                ? "Live Companion Active\(providerHint) · Interrupt anytime"
                : "Live 陪伴中\(providerHint) · 可随时打断"
        } else {
            orbView.state = .idle
            orbView.toolTip = isEnglish
                ? "OpenDive Ready\(providerHint) · ⌃Space Toggle · Esc Clear"
                : "OpenDive 已就绪\(providerHint) · ⌃Space 呼出/隐藏 · Esc 清标注"
        }
    }

    private func refreshModeButton() {
        if isAskMode {
            modeButton.setSymbol("questionmark.bubble", pointSize: 14, weight: .medium, tint: NSColor(srgbRed: 0.35, green: 0.84, blue: 1.0, alpha: 0.98))
            modeButton.toolTip = isEnglish
                ? "Mode: Ask Screen (read-only Q&A, click to cycle)"
                : "当前模式：只读问屏（仅回答屏幕问题，点击切换为 操控桌面）"
            return
        }
        switch currentMode {
        case "guide":
            modeButton.setSymbol("pencil.tip.crop.circle", pointSize: 14, weight: .medium, tint: NSColor(srgbRed: 0.99, green: 0.75, blue: 0.29, alpha: 0.95))
            modeButton.toolTip = isEnglish
                ? "Mode: Guide (annotations only, click to cycle)"
                : "当前模式：仅引导（仅标注不操作，点击切换为 演练 / 只读问屏）"
        case "dry-run":
            modeButton.setSymbol("eye", pointSize: 14, weight: .medium, tint: NSColor(srgbRed: 0.65, green: 0.55, blue: 0.98, alpha: 0.95))
            modeButton.toolTip = isEnglish
                ? "Mode: Dry-Run (preview only, click to cycle)"
                : "当前模式：演练预览（不实际点击，点击切换为 只读问屏 / 操控）"
        default:
            modeButton.setSymbol("cursorarrow.rays", pointSize: 14, weight: .medium, tint: NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.95))
            modeButton.toolTip = isEnglish
                ? "Mode: Drive (live desktop control, click to cycle)"
                : "当前模式：操控桌面（点击切换为 仅引导 / 演练 / 只读问屏）"
        }
    }

    private func refreshVoiceButton() {
        if isListening && continuousVoice {
            voiceButton.restBackgroundColor = NSColor(srgbRed: 0.06, green: 0.80, blue: 0.54, alpha: 0.34)
            voiceButton.hoverBackgroundColor = NSColor(srgbRed: 0.06, green: 0.85, blue: 0.58, alpha: 0.45)
            voiceButton.setSymbol("waveform.circle.fill", pointSize: 14.5, weight: .semibold, tint: NSColor(srgbRed: 0.45, green: 0.98, blue: 0.78, alpha: 1.0))
            voiceButton.toolTip = isEnglish
                ? "Continuous Voice Active (click to stop)"
                : "持续语音监听中 · 点击停止"
        } else if isListening {
            voiceButton.restBackgroundColor = NSColor(srgbRed: 0.06, green: 0.73, blue: 0.51, alpha: 0.24)
            voiceButton.hoverBackgroundColor = NSColor(srgbRed: 0.06, green: 0.73, blue: 0.51, alpha: 0.34)
            voiceButton.setSymbol("waveform", pointSize: 14, weight: .semibold, tint: NSColor(srgbRed: 0.43, green: 0.96, blue: 0.75, alpha: 1.0))
            voiceButton.toolTip = isEnglish
                ? "Listening · click to stop and send"
                : "正在聆听 · 点击停止并发送语音"
        } else {
            let p = themePalette
            voiceButton.restBackgroundColor = .clear
            voiceButton.hoverBackgroundColor = p.subtleHoverBG
            voiceButton.setSymbol(
                continuousVoice ? "mic.badge.plus" : "mic.fill",
                pointSize: 13.5,
                weight: .medium,
                tint: continuousVoice ? p.successText : p.secondaryText
            )
            voiceButton.toolTip = continuousVoice
                ? (isEnglish ? "Continuous Voice (click to start, right-click to toggle)" : "持续语音模式（点击开始持续监听，右键菜单可切换）")
                : (isEnglish ? "Voice Input (click to start/stop)" : "语音输入（点击开始/停止）")
        }
        voiceButton.updateAppearance()
    }

    private func refreshActionButton() {
        let p = themePalette
        let rawText = inputField.stringValue
        let hasText = !rawText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let willAsk = isAskMode || extractAskQuestion(from: rawText) != nil
        if isWorking {
            actionButton.restBackgroundColor = NSColor(srgbRed: 0.94, green: 0.27, blue: 0.27, alpha: 0.92)
            actionButton.hoverBackgroundColor = NSColor(srgbRed: 0.97, green: 0.35, blue: 0.35, alpha: 1.0)
            actionButton.setSymbol("stop.fill", pointSize: 11.5, weight: .bold, tint: .white)
            actionButton.toolTip = isEnglish
                ? "Stop current task (or Esc × 2)"
                : "停止当前任务 (或连按两次 Esc)"
        } else if hasText {
            actionButton.restBackgroundColor = p.accentStrongBG
            actionButton.hoverBackgroundColor = p.accentColor
            actionButton.setSymbol(
                willAsk ? "questionmark" : "arrow.up",
                pointSize: 13.5,
                weight: .bold,
                tint: p.accentButtonLabel
            )
            actionButton.toolTip = willAsk
                ? (isEnglish ? "Ask screen (Enter)" : "只读问屏 (Enter)")
                : (isEnglish ? "Send instruction (Enter)" : "发送指令 (Enter)")
        } else {
            actionButton.restBackgroundColor = p.subtleBG
            actionButton.hoverBackgroundColor = p.subtleHoverBG
            actionButton.setSymbol(
                willAsk ? "questionmark" : "arrow.up",
                pointSize: 13.5,
                weight: .semibold,
                tint: p.mutedText
            )
            actionButton.toolTip = willAsk
                ? (isEnglish ? "Type a question about screen and press Enter" : "输入问题并按 Enter 只读问屏")
                : (isEnglish ? "Type a command and press Enter" : "输入指令后按 Enter 发送")
        }
        actionButton.updateAppearance()
    }

    private func setTransientFeedback(_ text: String?, autoCollapseAfter seconds: TimeInterval? = nil) {
        feedbackResetWorkItem?.cancel()
        feedbackResetWorkItem = nil
        feedbackText = text
        layoutComposer(animated: true)

        if let delay = seconds, text != nil {
            let item = DispatchWorkItem { [weak self] in
                guard let self = self, !self.isWorking, !self.isListening, self.isConnected else { return }
                self.feedbackText = nil
                self.layoutComposer(animated: true)
            }
            feedbackResetWorkItem = item
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
        }
    }

    private func positionComposerOnActiveScreen(animated: Bool = false) {
        guard composerPanel != nil else { return }
        let vis = activeTargetScreen().visibleFrame
        let winSize = composerPanel.frame.size
        let desired = NSPoint(
            x: round(vis.midX - winSize.width / 2),
            y: round(vis.minY + 18)
        )
        let origin = HUDGeometry.clampedOrigin(desired, size: winSize, inside: vis, padding: 6)
        if animated {
            composerPanel.animator().setFrameOrigin(origin)
        } else {
            composerPanel.setFrameOrigin(origin)
        }
    }

    private func localizedClipboardHint(forKind kind: String) -> String {
        switch kind {
        case "error":
            return isEnglish ? "📎 Clipboard detected (Error log)" : "📎 已感知剪贴板（报错日志）"
        case "code":
            return isEnglish ? "📎 Clipboard detected (Code snippet)" : "📎 已感知剪贴板（代码片段）"
        case "url":
            return isEnglish ? "📎 Clipboard detected (URL)" : "📎 已感知剪贴板（链接）"
        default:
            return isEnglish ? "📎 Clipboard detected (Text)" : "📎 已感知剪贴板（文本）"
        }
    }

    private func fetchClipboardContextHint() {
        guard supervisor.state != .stopped else { return }
        clipboardFetchSeq &+= 1
        let seq = clipboardFetchSeq
        let endpoint = supervisor.baseURL.appendingPathComponent("api/context/clipboard")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "GET"
        req.timeoutInterval = 1.2

        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            let ok = err == nil && (resp as? HTTPURLResponse)?.statusCode == 200
            let json = ok ? data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } : nil
            let available = (json?["available"] as? Bool) == true
            let redacted = (json?["redacted"] as? Bool) == true
            let kind = ((json?["kind"] as? String) ?? "text").trimmingCharacters(in: .whitespacesAndNewlines)
            let preview = ((json?["preview"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let charCount = (json?["charCount"] as? Int) ?? 0

            DispatchQueue.main.async {
                guard self.clipboardFetchSeq == seq else { return }
                if available && !redacted && (!preview.isEmpty || charCount > 0) && self.composerPanel.isVisible {
                    self.clipboardHintKind = kind
                    self.clipboardHintText = self.localizedClipboardHint(forKind: kind)
                    self.layoutComposer(animated: true)
                } else if self.clipboardHintText != nil || self.clipboardHintKind != nil {
                    self.clipboardHintKind = nil
                    self.clipboardHintText = nil
                    self.layoutComposer(animated: true)
                }
            }
        }.resume()
    }

    private func activateAndFocusInput(repositionToActiveScreen: Bool = false) {
        capturePreviousFrontmostApp()
        if repositionToActiveScreen || !composerPanel.isVisible {
            positionComposerOnActiveScreen(animated: false)
        }
        NSApp.activate(ignoringOtherApps: true)
        composerPanel.makeKeyAndOrderFront(nil)
        composerPanel.makeFirstResponder(inputField)
        refreshLiveStepPill()
        fetchPromptHistory()
        fetchClipboardContextHint()
        ghostDismissed = false
        scheduleSuggestFetch(delay: 0.02)
    }

    private func yieldFocusToPreviousApp() {
        composerPanel.makeFirstResponder(nil)
        composerPanel.resignKey()
        if let prev = previousFrontmostApp, !prev.isTerminated {
            if #available(macOS 14.0, *) {
                NSApp.yieldActivation(to: prev)
            }
            prev.activate(options: .activateAllWindows)
        } else if NSApp.isActive {
            NSApp.hide(nil)
        }
    }

    private func dispatchAfterYieldingFocus(attemptsRemaining: Int = 12, _ work: @escaping () -> Void) {
        let stillActive = NSApp.isActive
            || NSWorkspace.shared.frontmostApplication?.bundleIdentifier == Bundle.main.bundleIdentifier
        if !stillActive || attemptsRemaining <= 0 {
            work()
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) { [weak self] in
            self?.dispatchAfterYieldingFocus(attemptsRemaining: attemptsRemaining - 1, work)
        }
    }

    private func setupVoiceCallbacks() {
        voice.onPcmChunk = { [weak self] b64, binding, captureGeneration in
            guard let self = self else { return }
            DispatchQueue.main.async {
                guard self.voice.isCurrentCapture(captureGeneration) else { return }
                guard self.liveStatusOrder.acceptsAudioBinding(
                    binding,
                    isLiveActive: self.isLiveCompanionActive,
                    liveConnectionState: self.liveConnectionState
                ) else { return }
                var data: [String: Any] = ["audio": b64, "sampleRateHz": 24000]
                if let binding = binding {
                    data["serverInstanceId"] = binding.serverInstanceId
                    data["sessionGeneration"] = binding.sessionGeneration
                }
                self.sendJSON(["type": "input.audio.append", "data": data])
            }
        }
        voice.onLocalTranscript = { [weak self] text, isFinal in
            DispatchQueue.main.async {
                guard let self = self else { return }
                guard !self.isLiveCompanionActive else { return }
                guard !self.voice.continuousMode else {
                    self.setInputFieldProgrammatically(text)
                    self.refreshActionButton()
                    return
                }
                if text.count < self.voiceConsumedTranscriptLen {
                    self.voiceConsumedTranscriptLen = 0
                }
                let startIdx = text.index(text.startIndex, offsetBy: max(0, self.voiceConsumedTranscriptLen))
                let delta = String(text[startIdx...])
                if text != self.lastVoiceTranscript {
                    self.composerEditRevision &+= 1
                }
                self.lastVoiceTranscript = text
                let composed = self.joinAnchorAndVoiceDelta(self.voiceAnchorText, delta)
                self.setInputFieldProgrammatically(composed)
                self.refreshActionButton()
                if isFinal {
                    self.voiceAnchorText = composed
                    self.voiceConsumedTranscriptLen = text.count
                    self.voiceRefineDebounceWorkItem?.cancel()
                    self.triggerAutoVoiceRefine(
                        snapshotText: composed,
                        snapshotRevision: self.composerEditRevision,
                        allowAutoSend: true
                    )
                } else {
                    self.scheduleVoiceRefineOnPause()
                }
            }
        }
        voice.onUtteranceCommit = { [weak self] utterance in
            DispatchQueue.main.async {
                guard let self = self else { return }
                // 实时陪伴模式下音频已直推 Live 通道，禁止本地 ASR 抢发 input.text.append
                guard !self.isLiveCompanionActive else { return }
                self.recordPromptToHistory(utterance)
                self.inputField.stringValue = ""
                self.clearGhostSuggestion()
                self.refreshActionButton()
                if let askQ = self.extractAskQuestion(from: utterance) {
                    self.submitAskQuestion(askQ)
                    return
                }
                self.setTransientFeedback(
                    self.isEnglish ? "Voice command: \(utterance)" : "语音执行：\(utterance)"
                )
                self.yieldFocusToPreviousApp()
                self.dispatchAfterYieldingFocus { [weak self] in
                    self?.sendJSON(["type": "input.text.append", "data": ["text": utterance, "source": "voice"]])
                }
            }
        }
        voice.onEmergencyStopVoice = { [weak self] in
            DispatchQueue.main.async {
                self?.emergencyStop()
            }
        }
        voice.onVoiceConfirmDecision = { [weak self] decision in
            DispatchQueue.main.async {
                guard let self = self, self.hasConfirm else { return }
                if decision == "approve" {
                    self.approveConfirm()
                } else if decision == "cancel" {
                    self.cancelConfirm()
                }
            }
        }
        voice.onStatus = { [weak self] msg in
            DispatchQueue.main.async {
                self?.setTransientFeedback(msg)
            }
        }
        voice.onPermissionUpdated = { [weak self] in
            self?.refreshPermissions(postToServer: true)
        }
        voice.onPlaybackActivityChanged = { [weak self] playing in
            guard let self = self else { return }
            if self.liveIslandSpeaking != playing {
                self.liveIslandSpeaking = playing
                self.refreshLiveCompanionIsland()
            }
        }
    }

    private func registerGlobalControlSpaceHotkey() {
        let hotKeyID = EventHotKeyID(signature: OSType(0x4F444956), id: 1) // 'ODIV'
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(GetApplicationEventTarget(), { _, _, userData in
            guard let ptr = userData else { return noErr }
            let delegate = Unmanaged<OpenDiveAppDelegate>.fromOpaque(ptr).takeUnretainedValue()
            DispatchQueue.main.async { delegate.toggleComposer() }
            return noErr
        }, 1, &eventType, selfPtr, nil)

        RegisterEventHotKey(UInt32(kVK_Space), UInt32(controlKey), hotKeyID, GetApplicationEventTarget(), 0, &hotKeyRef)
    }

    private func handleLocalEscape(fromShortcut: Bool = true) {
        voice.stopPlayback()
        let now = Date()
        if isConnected {
            if let last = lastEscapeAt, now.timeIntervalSince(last) <= 1.0 {
                lastEscapeAt = nil
                if isLiveCompanionActive {
                    stopLiveCompanion(sendStopRequest: true)
                } else {
                    if isListening || voice.isActivelyCapturing {
                        _ = voice.stop()
                        isListening = false
                        userActivatedVoiceInSession = false
                        refreshStatusBarIcon()
                        refreshVoiceButton()
                    }
                }
            } else {
                lastEscapeAt = now
            }
            if hasConfirm {
                dismissAllConfirmUI(animated: true)
                layoutComposer(animated: true)
            }
            sendJSON(["type": "computer.input.nack", "data": ["scope": "escape"]])
            return
        }
        // Offline / disconnected optimistic Esc handling so UI never locks up
        if let last = lastEscapeAt, now.timeIntervalSince(last) <= 1.0 {
            lastEscapeAt = nil
            emergencyStop()
        } else {
            lastEscapeAt = now
            dismissAllConfirmUI(animated: true)
            hasAnnotations = false
            overlayView.clearStrokes()
            clearAllAnnotationCards(animated: true)
            agentCursorPanel?.hide(animated: true)
            refreshActionButton()
            layoutComposer(animated: true)
            if fromShortcut {
                setTransientFeedback(
                    isEnglish
                        ? "Cleared local state (press Esc again to stop)"
                        : "已清除本地状态（再按一次 Esc 停止）",
                    autoCollapseAfter: 2.0
                )
            }
        }
    }

    private func setupPhysicalInputMonitor() {
        NSEvent.addGlobalMonitorForEvents(matching: [.keyDown, .mouseMoved, .leftMouseDragged, .rightMouseDragged]) { [weak self] ev in
            guard let self = self else { return }
            if ev.type == .keyDown {
                if ev.keyCode == UInt16(kVK_Escape) {
                    DispatchQueue.main.async {
                        if let ask = self.askResultPanel, ask.isVisible {
                            ask.dismissAnimated()
                            ask.onDismiss?()
                            return
                        }
                        if let pill = self.liveStepPillPanel, pill.isVisible && pill.isSteerExpanded {
                            pill.collapseSteer(notifyCollapse: true)
                            return
                        }
                        self.handleLocalEscape()
                    }
                }
                return
            }
            // 物理鼠标移动避让：仅在 AI 虚拟光标正在显示且位移明显偏离最近一次合成光标坐标时淡出隐藏
            let loc = NSEvent.mouseLocation
            DispatchQueue.main.async {
                guard let cursorPanel = self.agentCursorPanel, cursorPanel.isCurrentlyVisible else { return }
                let screen = self.currentTargetScreen()
                let serverPt = HUDGeometry.appKitPointToServer(loc, on: screen)
                let sinceSynthetic = Date().timeIntervalSince(self.lastSyntheticCursorAt)
                if let syn = self.lastSyntheticCursorPoint {
                    let dist = hypot(serverPt.x - syn.x, serverPt.y - syn.y)
                    if sinceSynthetic < 0.25 && dist < 42 {
                        return
                    }
                    if dist >= 28 {
                        self.cursorHiddenByPhysicalMouse = true
                        cursorPanel.hide(animated: true)
                    }
                } else if sinceSynthetic > 0.2 {
                    self.cursorHiddenByPhysicalMouse = true
                    cursorPanel.hide(animated: true)
                }
            }
        }
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] ev in
            guard let self = self else { return ev }
            if ev.keyCode == UInt16(kVK_Escape) {
                // 如果正在使用输入法组词，Esc 应先交还给输入法取消候选词
                if let editor = self.composerPanel.firstResponder as? NSTextView, editor.hasMarkedText() {
                    return ev
                }
                if let editor = self.liveStepPillPanel?.firstResponder as? NSTextView, editor.hasMarkedText() {
                    return ev
                }
                if let editor = self.askResultPanel?.firstResponder as? NSTextView, editor.hasMarkedText() {
                    return ev
                }
                if let pill = self.liveStepPillPanel, pill.isVisible && pill.isSteerExpanded {
                    pill.collapseSteer(notifyCollapse: true)
                    return nil
                }
                if let ask = self.askResultPanel, ask.isVisible {
                    ask.dismissAnimated()
                    ask.onDismiss?()
                    return nil
                }
                if let onboarding = self.onboardingPanel, onboarding.isVisible {
                    onboarding.dismissAnimated(markCompleted: true)
                    return nil
                }
                if !self.inputField.stringValue.isEmpty && !self.currentGhostFullText.isEmpty && !self.ghostDismissed {
                    self.ghostDismissed = true
                    self.clearGhostSuggestion()
                    return nil
                }
                self.handleLocalEscape()
                return nil
            }
            return ev
        }
    }

    private func connectWebSocket() {
        reconnectScheduled = false
        wsTask?.cancel(with: .goingAway, reason: nil)
        var req = URLRequest(url: wsURL)
        req.setValue("macos-native", forHTTPHeaderField: "X-OpenDive-Client")
        let task = wsSession.webSocketTask(with: req)
        task.maximumMessageSize = 16 * 1024 * 1024
        wsTask = task
        task.resume()
        receiveNext(task: task)
    }

    private func scheduleReconnect() {
        if reconnectScheduled || supervisor.state == .stopped { return }
        reconnectScheduled = true
        DispatchQueue.main.async {
            self.isConnected = false
            // Always clear transient stuck state when backend disconnects
            self.isWorking = false
            self.isPaused = false
            self.currentStepIndex = nil
            self.currentMaxSteps = nil
            self.currentStepAction = ""
            self.dismissAllConfirmUI(animated: true)
            self.agentCursorPanel?.hide(animated: true)
            self.hasAnnotations = false
            self.locallyDismissedAnnotationIds.removeAll()
            self.overlayView.clearStrokes()
            self.clearAllAnnotationCards(animated: true)
            self.refreshOrbState()
            self.refreshActionButton()
            self.refreshLiveStepPill()
            self.layoutComposer(animated: true)
            self.setTransientFeedback(
                self.isEnglish ? "Reconnecting to local service..." : "正在重连本地服务…"
            )
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self = self, self.supervisor.state != .stopped else { return }
            self.connectWebSocket()
        }
    }

    private func receiveNext(task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self = self, task === self.wsTask else { return }
            switch result {
            case .success(let message):
                if case .string(let text) = message {
                    self.handleServerMessage(text)
                }
                self.receiveNext(task: task)
            case .failure:
                self.scheduleReconnect()
            }
        }
    }

    private func applySettingsPayload(_ settingsObj: [String: Any], announceProviderChange: Bool) {
        let prevProvider = activeProvider
        let prevLang = currentLanguage
        if let mode = settingsObj["mode"] as? String {
            currentMode = mode
        }
        if let policy = settingsObj["approvalPolicy"] as? String,
           ["always_ask", "smart_risk", "full_access"].contains(policy) {
            currentApprovalPolicy = policy
        } else if let autoRev = settingsObj["autoReview"] as? Bool {
            currentApprovalPolicy = autoRev ? "smart_risk" : "full_access"
        }
        if let lang = settingsObj["language"] as? String, (lang == "zh-CN" || lang == "en-US") {
            currentLanguage = lang
            AppLanguage.current = (lang == "en-US") ? .enUS : .zhCN
            voice.language = lang
        }
        let prevTheme = currentTheme
        if let themeRaw = settingsObj["theme"] as? String, let parsed = AppTheme(rawValue: themeRaw) {
            currentTheme = parsed
            AppTheme.current = parsed
        } else {
            currentTheme = .light
            AppTheme.current = .light
        }
        if currentTheme != prevTheme {
            refreshThemeAppearance()
        }
        if let cont = settingsObj["continuousVoice"] as? Bool {
            if announceProviderChange {
                continuousVoice = cont
                voice.continuousMode = cont
            } else {
                // 启动或 WS 重连时绝不沿用历史 continuousVoice 自动开麦，保持默认为 OFF
                continuousVoice = false
                voice.continuousMode = false
                UserDefaults.standard.set(false, forKey: "opendive.continuousVoice")
                if cont {
                    sendJSON(["type": "settings.update", "data": ["continuousVoice": false]])
                }
            }
        }
        if let refine = settingsObj["autoRefineVoice"] as? Bool {
            autoRefineVoice = refine
        }
        if let autoSend = settingsObj["voiceAutoSend"] as? Bool {
            voiceAutoSend = autoSend
        }
        if let prov = settingsObj["provider"] as? String {
            activeProvider = prov
            supervisor.updateModelName(prov)
        }
        refreshLocalizedUI()
        if announceProviderChange && !activeProvider.isEmpty && activeProvider != prevProvider && !isWorking {
            setTransientFeedback(
                isEnglish ? "Model switched: \(activeProvider)" : "模型已切换：\(activeProvider)",
                autoCollapseAfter: 3.0
            )
        } else if currentLanguage != prevLang && !isWorking && isConnected {
            setTransientFeedback(
                isEnglish ? "Language: English (en-US)" : "界面语言：简体中文 (zh-CN)",
                autoCollapseAfter: 2.5
            )
        }
    }

    private func handleServerMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = json["type"] as? String else { return }
        let payload = json["data"] as? [String: Any] ?? [:]

        if type == "session.created" {
            supervisor.markWebSocketConnected()
            sendJSON(["type": "client.hello", "data": ["client": "macos-native", "audioPlayback": true]])
            var catalogFromBoot: ProviderCatalogResponse?
            if let catObj = payload["providerCatalog"],
               let catData = try? JSONSerialization.data(withJSONObject: catObj),
               let decoded = try? JSONDecoder().decode(ProviderCatalogResponse.self, from: catData) {
                catalogFromBoot = decoded
            }
            let snapLight = decodeSnapshotLight(from: payload["snapshot"])
            DispatchQueue.main.async {
                self.isConnected = true
                self.locallyDismissedAnnotationIds.removeAll()
                self.cursorHiddenByPhysicalMouse = false
                if let snap = snapLight {
                    self.applySnapshotLight(snap, moveCursorIfWorking: false)
                }
                if let cat = catalogFromBoot {
                    self.providerCatalog = cat
                    self.lastProvidersFetchAt = Date()
                }
                if let settingsObj = payload["settings"] as? [String: Any] {
                    self.applySettingsPayload(settingsObj, announceProviderChange: false)
                } else {
                    self.refreshOrbState()
                }
                if let recObj = payload["recorderState"] as? [String: Any],
                   let recording = recObj["recording"] as? Bool {
                    self.isRecordingMacro = recording
                    if recording {
                        self.startMacroEventMonitor()
                    } else {
                        self.stopMacroEventMonitor(flushPending: false)
                    }
                    self.refreshStatusBarIcon()
                    self.rebuildMenus()
                }
                self.setTransientFeedback(nil)
                self.syncOnboardingContext()
                self.fetchLiveStatus()
                self.fetchProviders(forceRefresh: false)
                self.fetchPromptHistory()
                self.scheduleSuggestFetch(delay: 0.05)
            }
        }

        if type == "desktop.state" {
            if let snapObj = payload["snapshot"] as? [String: Any],
               let fw = snapObj["frontmostWindow"] as? [String: Any] {
                let appName = (fw["app"] as? String) ?? ""
                let winTitle = (fw["title"] as? String) ?? ""
                DispatchQueue.main.async {
                    self.frontmostAppName = appName
                    self.frontmostWindowTitle = winTitle
                }
            }
            if let snapLight = decodeSnapshotLight(from: payload["snapshot"]) {
                DispatchQueue.main.async {
                    self.applySnapshotLight(snapLight, moveCursorIfWorking: true)
                }
            }
            return
        }

        if type == "computer.commands" {
            let lines = (payload["lines"] as? [String]) ?? []
            if !lines.isEmpty {
                DispatchQueue.main.async {
                    self.handleComputerCommandsForCursor(lines)
                }
            }
            return
        }

        if type == "computer.label.updated" {
            let rawLabel = payload["label"] as? String
            let cursorObj = payload["cursor"] as? [String: Any]
            let cursorX = (cursorObj?["x"] as? NSNumber)?.doubleValue
            let cursorY = (cursorObj?["y"] as? NSNumber)?.doubleValue
            DispatchQueue.main.async {
                if let rawLabel = rawLabel {
                    self.ingestStepMetadata(fromLabel: rawLabel)
                    if let localized = self.localizeStatus(rawLabel), !localized.isEmpty {
                        self.currentStepAction = self.compactCapsuleText(localized)
                    }
                    self.refreshLiveStepPill()
                }
                guard self.isWorking, !self.cursorHiddenByPhysicalMouse else { return }
                let now = Date()
                var captionToApply: String?
                if let rawLabel = rawLabel,
                   now.timeIntervalSince(self.lastCursorHintAt) >= 0.45,
                   let localized = self.localizeStatus(rawLabel),
                   !localized.isEmpty {
                    captionToApply = self.compactCapsuleText(localized)
                }
                if let cx = cursorX, let cy = cursorY, cx.isFinite, cy.isFinite {
                    self.lastSyntheticCursorPoint = CGPoint(x: cx, y: cy)
                    self.lastSyntheticCursorAt = now
                    let screen = self.currentTargetScreen()
                    self.agentCursorPanel?.updatePoint(
                        x: cx,
                        y: cy,
                        on: screen,
                        caption: captionToApply,
                        click: nil
                    )
                } else if let cap = captionToApply {
                    self.agentCursorPanel?.updateCaptionOnly(cap)
                }
            }
            return
        }

        if type == "computer.safety.finished" {
            let decision = (payload["decision"] as? String) ?? ""
            if decision == "confirm" {
                DispatchQueue.main.async {
                    if self.isWorking && !self.cursorHiddenByPhysicalMouse {
                        self.agentCursorPanel?.updateCaptionOnly(self.isEnglish ? "Safety Confirm" : "安全确认")
                    }
                }
            }
            return
        }

        if type == "confirm" {
            if let cfmBytes = try? JSONSerialization.data(withJSONObject: payload),
               let cfm = try? JSONDecoder().decode(OverlayConfirm.self, from: cfmBytes) {
                DispatchQueue.main.async {
                    self.handlePendingConfirm(cfm)
                    self.layoutComposer(animated: true)
                }
            }
            return
        }

        if type == "confirm.approve" || type == "confirm.cancel" {
            DispatchQueue.main.async {
                if self.hasConfirm {
                    self.dismissAllConfirmUI(animated: true)
                    self.layoutComposer(animated: true)
                }
            }
            return
        }

        if type == "annotation.dismiss" || type == "annotations.remove" {
            var targetIds: [String] = []
            if let ids = payload["ids"] as? [String] {
                targetIds.append(contentsOf: ids.filter { !$0.isEmpty })
            }
            if let targetId = payload["id"] as? String, !targetId.isEmpty, !targetIds.contains(targetId) {
                targetIds.append(targetId)
            }
            if !targetIds.isEmpty {
                DispatchQueue.main.async {
                    for tid in targetIds {
                        self.removeAnnotationLocally(id: tid, notifyServer: false)
                    }
                }
            }
            return
        }

        if type == "annotations.clear" {
            DispatchQueue.main.async {
                self.locallyDismissedAnnotationIds.removeAll()
                self.overlayView.clearStrokes()
                self.clearAllAnnotationCards(animated: true)
                self.hasAnnotations = false
                self.layoutComposer(animated: true)
            }
            return
        }

        if type == "computer.input.nack" {
            let scope = (payload["scope"] as? String) ?? ""
            DispatchQueue.main.async {
                self.agentCursorPanel?.hide(animated: true)
                if self.hasConfirm {
                    self.dismissAllConfirmUI(animated: true)
                    self.layoutComposer(animated: true)
                }
                if (scope == "escape" || scope == "stop_button" || scope == "reset") && self.isLiveCompanionActive {
                    self.stopLiveCompanion(sendStopRequest: true)
                }
            }
            return
        }

        if type == "live.stopped" || type == "live.state" {
            let eventType = (payload["eventType"] as? String) ?? ""
            let isBargeIn = (eventType == "barge_in") || (payload["bargeIn"] as? Bool == true)
            let isStoppedEvent = type == "live.stopped"
            DispatchQueue.main.async {
                let accepted = self.applyLiveStatusPayload(payload, forceInactive: isStoppedEvent)
                guard accepted else { return }
                if isBargeIn || isStoppedEvent {
                    self.liveIslandSpeaking = false
                    self.voice.stopPlayback(reason: isStoppedEvent ? "live.stopped" : "barge_in")
                }
            }
            return
        }

        if type == "output.audio.delta" {
            if let b64 = (payload["audio"] as? String) ?? (json["audio"] as? String) {
                let rate = (payload["sampleRateHz"] as? NSNumber)?.intValue
                    ?? (json["sampleRateHz"] as? NSNumber)?.intValue
                    ?? 24000
                let isLiveAudio = (payload["live"] as? Bool == true) || (json["live"] as? Bool == true)
                if isLiveAudio {
                    let payloadInstanceRaw = (payload["serverInstanceId"] as? String)?
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    let payloadInstance = (payloadInstanceRaw?.isEmpty == false) ? payloadInstanceRaw : nil
                    let payloadGeneration = (payload["sessionGeneration"] as? NSNumber)?.intValue
                    DispatchQueue.main.async {
                        guard self.isLiveCompanionActive,
                              self.liveConnectionState != "error" else { return }
                        if let pi = payloadInstance,
                           let ci = self.liveStatusOrder.activeInstanceId,
                           pi != ci {
                            return
                        }
                        if let pg = payloadGeneration,
                           let cg = self.liveStatusOrder.activeGeneration,
                           pg != cg {
                            return
                        }
                        self.voice.playPcm16Base64(b64, sampleRateHz: rate)
                        self.liveIslandSpeaking = true
                        self.refreshLiveCompanionIsland()
                    }
                } else {
                    // Regardless of speakReplies / mic state, non-Live output audio always plays directly.
                    voice.playPcm16Base64(b64, sampleRateHz: rate)
                    DispatchQueue.main.async {
                        if self.isLiveCompanionActive {
                            self.liveIslandSpeaking = true
                            self.refreshLiveCompanionIsland()
                        }
                    }
                }
            }
            return
        }

        if type == "live.assistant_text" || type == "live.transcript" {
            let text = ((payload["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                DispatchQueue.main.async {
                    if self.isLiveCompanionActive {
                        if type == "live.assistant_text" {
                            self.liveIslandPreviewText = text
                            self.liveIslandSpeaking = (payload["final"] as? Bool == false)
                        }
                        self.refreshLiveBannerAppearance()
                        self.refreshLiveCompanionIsland()
                    } else {
                        self.setTransientFeedback(text, autoCollapseAfter: 5.0)
                    }
                }
            }
            return
        }

        if type == "settings.updated" {
            if let settingsObj = payload["settings"] as? [String: Any] {
                DispatchQueue.main.async {
                    self.applySettingsPayload(settingsObj, announceProviderChange: true)
                    self.fetchProviders(forceRefresh: false)
                }
            }
            return
        }

        if type == "recorder.state" || type == "recorder.status" {
            if let recording = (payload["recording"] as? Bool) ?? (payload["active"] as? Bool) {
                let stepCount = (payload["stepCount"] as? NSNumber)?.intValue
                    ?? (payload["stepsCount"] as? NSNumber)?.intValue
                    ?? (payload["commandsCount"] as? NSNumber)?.intValue
                DispatchQueue.main.async {
                    self.isRecordingMacro = recording
                    if let sc = stepCount {
                        self.recordedMacroStepCount = max(0, sc)
                    } else if !recording {
                        self.recordedMacroStepCount = 0
                    }
                    if recording {
                        if self.macroEventMonitor == nil {
                            self.startMacroEventMonitor()
                        }
                    } else {
                        self.stopMacroEventMonitor(flushPending: false)
                    }
                    self.refreshStatusBarIcon()
                    self.rebuildMenus()
                }
            }
            return
        }

        if type == "voice.state" {
            let state = (payload["state"] as? String) ?? ""
            let transcript = (payload["transcript"] as? String) ?? ""
            let connected = (payload["realtimeConnected"] as? Bool) ?? false
            self.realtimeVoiceConnected = connected
            DispatchQueue.main.async {
                if !transcript.isEmpty {
                    self.inputField.stringValue = transcript
                    self.refreshActionButton()
                }
                if state == "listening" {
                    self.setTransientFeedback(
                        connected
                            ? (self.isEnglish ? "Realtime voice connected · speak now" : "实时语音已连接 · 请直接说话（支持随时打断）")
                            : (self.isEnglish ? "Listening · click waveform to send" : "语音聆听中 · 说完点击右侧波形即可发送")
                    )
                } else if let msg = payload["message"] as? String, !msg.isEmpty {
                    self.setTransientFeedback(msg, autoCollapseAfter: 4.0)
                }
            }
            return
        }

        if type == "task.step" || type == "session.step" || type == "session.state" || type == "session.paused" || type == "session.resumed" {
            let pausedVal = payload["paused"] as? Bool
            let stepVal = (payload["step"] as? NSNumber)?.intValue ?? (payload["currentStep"] as? NSNumber)?.intValue
            let maxVal = (payload["maxSteps"] as? NSNumber)?.intValue ?? (payload["totalSteps"] as? NSNumber)?.intValue
            let actionVal = (payload["action"] as? String) ?? (payload["stepLabel"] as? String) ?? (payload["label"] as? String)
            let stateStr = (payload["state"] as? String) ?? (payload["status"] as? String)
            DispatchQueue.main.async {
                if type == "session.paused" || stateStr == "paused" {
                    self.isPaused = true
                } else if type == "session.resumed" || stateStr == "running" {
                    self.isPaused = false
                } else if let p = pausedVal {
                    self.isPaused = p
                }
                if let s = stepVal { self.currentStepIndex = s }
                if let m = maxVal { self.currentMaxSteps = m }
                if let act = actionVal, !act.isEmpty {
                    self.currentStepAction = self.compactCapsuleText(self.localizeStatus(act) ?? act)
                }
                if stateStr == "idle" || stateStr == "completed" || stateStr == "cancelled" {
                    self.isWorking = false
                    self.isPaused = false
                }
                self.refreshLiveStepPill()
            }
            return
        }

        if type == "task.finish" {
            DispatchQueue.main.async {
                self.isWorking = false
                self.isPaused = false
                self.currentStepIndex = nil
                self.currentMaxSteps = nil
                self.currentStepAction = ""
                self.agentCursorPanel?.hide(animated: true)
                self.refreshOrbState()
                self.refreshActionButton()
                self.refreshLiveStepPill()
            }
            if continuousVoice && userActivatedVoiceInSession {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                    guard let self = self,
                          self.continuousVoice,
                          self.userActivatedVoiceInSession,
                          !self.isListening,
                          !self.isWorking,
                          self.supervisor.state != .stopped else { return }
                    self.startListeningVoice()
                }
            }
            return
        }

        if type == "overlay.state" || type == "session.created" {
            let rawOverlay: Any? = (type == "session.created") ? payload["overlay"] : payload
            guard let ovObj = rawOverlay,
                  let ovBytes = try? JSONSerialization.data(withJSONObject: ovObj),
                  let ov = try? JSONDecoder().decode(OverlayPayload.self, from: ovBytes) else { return }

            DispatchQueue.main.async {
                self.updateOverlayScreenIfNeeded()
                self.overlayView.setStrokes(ov.strokes)
                self.syncAnnotationCards(ov.annotations)

                let visibleAnnCount = self.annotationCards.count
                self.hasAnnotations = !ov.strokes.isEmpty || visibleAnnCount > 0
                let wasWorking = self.isWorking
                self.isWorking = ov.launcherState == "working" || ov.launcherState == "paused"
                if let explicitPaused = ov.paused {
                    self.isPaused = explicitPaused
                } else if ov.launcherState == "paused" {
                    self.isPaused = true
                } else if !self.isWorking {
                    self.isPaused = false
                }
                if let s = ov.step { self.currentStepIndex = s }
                if let m = ov.maxSteps { self.currentMaxSteps = m }
                if let sl = ov.stepLabel, !sl.isEmpty {
                    self.currentStepAction = self.compactCapsuleText(self.localizeStatus(sl) ?? sl)
                } else {
                    self.ingestStepMetadata(fromLabel: ov.label)
                }

                if self.isWorking && !wasWorking {
                    self.cursorHiddenByPhysicalMouse = false
                }
                if !self.isWorking {
                    self.currentStepIndex = nil
                    self.currentMaxSteps = nil
                    self.currentStepAction = ""
                    self.agentCursorPanel?.hide(animated: true)
                }

                let wasConfirmBanner = self.hasConfirmBanner
                self.handlePendingConfirm(ov.pendingConfirm)

                self.refreshOrbState()
                self.refreshActionButton()
                self.refreshLiveStepPill()

                if type != "session.created" {
                    let localized = self.localizeStatus(ov.label)
                    if self.isWorking {
                        self.setTransientFeedback(localized)
                    } else if let msg = localized {
                        self.setTransientFeedback(msg, autoCollapseAfter: 6.0)
                    } else if !self.isListening {
                        self.setTransientFeedback(nil)
                    } else if wasConfirmBanner != self.hasConfirmBanner {
                        self.layoutComposer(animated: true)
                    }
                } else {
                    self.layoutComposer(animated: false)
                }
            }
        }
    }

    // MARK: - HUD 协调（原地确认环 / 平滑虚拟光标 / 悬浮可关闭标注卡片）

    private func decodeSnapshotLight(from obj: Any?) -> SnapshotLight? {
        guard let obj = obj,
              let bytes = try? JSONSerialization.data(withJSONObject: obj),
              let snap = try? JSONDecoder().decode(SnapshotLight.self, from: bytes) else {
            return nil
        }
        return snap
    }

    private func applySnapshotLight(_ snap: SnapshotLight, moveCursorIfWorking: Bool) {
        if let did = snap.displayId {
            lastSnapshotDisplayId = did
        }
        if let dim = snap.dimensions, dim.width > 10, dim.height > 10 {
            lastSnapshotDimensions = CGSize(width: dim.width, height: dim.height)
            updateOverlayScreenIfNeeded()
        }
        if let els = snap.elements {
            var map: [Int: CGPoint] = [:]
            map.reserveCapacity(els.count)
            for el in els {
                map[el.id] = CGPoint(x: el.x + el.width * 0.5, y: el.y + el.height * 0.5)
            }
            latestSomCenters = map
        }
        if let cur = snap.cursor {
            lastSyntheticCursorPoint = CGPoint(x: cur.x, y: cur.y)
            lastSyntheticCursorAt = Date()
            if moveCursorIfWorking && isWorking && !cursorHiddenByPhysicalMouse {
                let screen = currentTargetScreen()
                agentCursorPanel?.updatePoint(
                    x: cur.x,
                    y: cur.y,
                    on: screen,
                    caption: nil,
                    click: nil
                )
            }
        }
    }

    private func handlePendingConfirm(_ cfm: OverlayConfirm?) {
        guard let cfm = cfm else {
            dismissAllConfirmUI(animated: true)
            return
        }

        if let front = NSWorkspace.shared.frontmostApplication,
           front.bundleIdentifier != Bundle.main.bundleIdentifier {
            preConfirmTargetApp = front
        } else if preConfirmTargetApp == nil {
            preConfirmTargetApp = previousFrontmostApp
        }

        let screen = currentTargetScreen()
        let reason = cfm.effectiveReason
        hasConfirm = true
        activeConfirmId = cfm.id
        lastConfirmReason = reason
        confirmLabel.stringValue = isEnglish ? "Confirm: \(reason)" : "安全确认：\(reason)"

        let canUseVoiceConfirm = isListening && userActivatedVoiceInSession && voice.isActivelyCapturing
        let voiceActive = canUseVoiceConfirm ? voice.attachConfirmToActiveVoice() : false

        if HUDGeometry.isValidServerCoordinate(x: cfm.x, y: cfm.y, on: screen),
           let cx = cfm.x, let cy = cfm.y {
            // 有有效坐标：弹出原地圆形倒计时确认环，同时隐藏浮窗底部冗余横条
            hasConfirmBanner = false
            confirmRingPanel?.show(
                confirm: cfm,
                x: cx,
                y: cy,
                on: screen,
                isEnglish: isEnglish,
                approvalPolicy: currentApprovalPolicy,
                voiceListening: voiceActive,
                onApprove: { [weak self] in
                    self?.approveConfirm()
                },
                onCancel: { [weak self] in
                    self?.cancelConfirm()
                },
                onSelectPolicy: { [weak self] newPolicy in
                    self?.updateApprovalPolicy(newPolicy)
                },
                onTimeout: { [weak self] in
                    guard let self = self else { return }
                    self.voice.stopConfirmVoice()
                    self.hasConfirm = false
                    self.hasConfirmBanner = false
                    self.activeConfirmId = nil
                    self.lastConfirmReason = nil
                    self.refreshOrbState()
                    self.refreshActionButton()
                    self.layoutComposer(animated: true)
                }
            )
            if isWorking && !cursorHiddenByPhysicalMouse {
                lastSyntheticCursorPoint = CGPoint(x: cx, y: cy)
                lastSyntheticCursorAt = Date()
                agentCursorPanel?.updatePoint(
                    x: cx,
                    y: cy,
                    on: screen,
                    caption: isEnglish ? "Safety Confirm" : "安全确认",
                    click: nil
                )
            }
        } else {
            // 无有效坐标：优雅回退到浮窗底部 confirmBanner 横条
            confirmRingPanel?.dismiss(animated: true)
            hasConfirmBanner = true
        }
    }

    private func dismissAllConfirmUI(animated: Bool) {
        voice.stopConfirmVoice()
        hasConfirm = false
        hasConfirmBanner = false
        activeConfirmId = nil
        lastConfirmReason = nil
        confirmRingPanel?.dismiss(animated: animated)
    }

    private func syncAnnotationCards(_ annotations: [OverlayAnnotation]) {
        let serverIds = Set(annotations.map { $0.id })
        // 若服务端已确认移除，清理本地待消抖集合
        locallyDismissedAnnotationIds = locallyDismissedAnnotationIds.intersection(serverIds)

        let visible = annotations.filter { !locallyDismissedAnnotationIds.contains($0.id) }
        let visibleIds = Set(visible.map { $0.id })
        let screen = currentTargetScreen()

        // 关闭并移除不再存在的标注窗口（防止窗口引用泄漏）
        for (id, panel) in annotationCards where !visibleIds.contains(id) {
            annotationCards.removeValue(forKey: id)
            panel.dismissAnimated()
        }

        // 创建或增量更新标注卡片
        for ann in visible {
            if let existing = annotationCards[ann.id] {
                existing.update(annotation: ann, on: screen)
            } else {
                let panel = PlatterGlassCardPanel(annotation: ann, on: screen) { [weak self] dismissedId in
                    self?.removeAnnotationLocally(id: dismissedId, notifyServer: true)
                }
                annotationCards[ann.id] = panel
                panel.presentAnimated()
            }
        }
    }

    private func computeAssociatedStrokeIds(
        for dismissedId: String,
        dismissedPanel: PlatterGlassCardPanel?,
        remainingCards: [String: PlatterGlassCardPanel]
    ) -> Set<String> {
        var removedIds = Set<String>()
        let strokes = overlayView.strokes
        guard !strokes.isEmpty else { return removedIds }

        for s in strokes where s.id == dismissedId {
            removedIds.insert(s.id)
        }

        // 若关掉该卡片后屏幕上不再有任何 text1 卡片，则一并清理全部孤儿笔触
        if remainingCards.isEmpty {
            for s in strokes {
                removedIds.insert(s.id)
            }
            return removedIds
        }

        guard let cardPanel = dismissedPanel, let ann = cardPanel.lastAnnotation else {
            return removedIds
        }
        let cardRect = cardPanel.serverCardRect
        let otherCards: [(rect: CGRect, color: String)] = remainingCards.values.compactMap { panel in
            guard let otherAnn = panel.lastAnnotation else { return nil }
            return (panel.serverCardRect, otherAnn.color)
        }

        // 1. 种子笔触：距离卡片区域 <= 100pt 且属于该卡片（比其他残余卡片更近或同色独占）
        for s in strokes {
            let distToDismissed = HUDGeometry.minDistance(from: s.points, to: cardRect)
            guard distToDismissed <= 100.0 else { continue }

            var nearestOtherDist = CGFloat.greatestFiniteMagnitude
            var nearestOtherColor = ""
            for other in otherCards {
                let d = HUDGeometry.minDistance(from: s.points, to: other.rect)
                if d < nearestOtherDist {
                    nearestOtherDist = d
                    nearestOtherColor = other.color
                }
            }

            let sameColorAsDismissed = HUDGeometry.colorsApproximatelyEqual(s.color, ann.color)
            let sameColorAsOther = !nearestOtherColor.isEmpty && HUDGeometry.colorsApproximatelyEqual(s.color, nearestOtherColor)

            if distToDismissed <= nearestOtherDist + 6.0 || (sameColorAsDismissed && !sameColorAsOther && distToDismissed <= 90.0) {
                removedIds.insert(s.id)
            }
        }

        // 2. 连通分量扩散：同色且与已选中笔触有任意点间距 <= 32pt（如圆圈 + 引出折线相连）
        var expanded = true
        while expanded {
            expanded = false
            let currentRemoved = strokes.filter { removedIds.contains($0.id) }
            for candidate in strokes where !removedIds.contains(candidate.id) {
                let matchesRemoved = currentRemoved.contains { seed in
                    HUDGeometry.colorsApproximatelyEqual(candidate.color, seed.color)
                        && HUDGeometry.minPointDistance(between: candidate.points, and: seed.points) <= 32.0
                }
                guard matchesRemoved else { continue }

                // 避免误伤直接贴在另一张未关闭同色卡片上的笔触
                let distToCandidateDismissed = HUDGeometry.minDistance(from: candidate.points, to: cardRect)
                let touchesOtherCardDirectly = otherCards.contains { other in
                    let dOther = HUDGeometry.minDistance(from: candidate.points, to: other.rect)
                    return dOther <= 24.0 && dOther + 16.0 < distToCandidateDismissed
                }
                if !touchesOtherCardDirectly {
                    removedIds.insert(candidate.id)
                    expanded = true
                }
            }
        }

        return removedIds
    }

    private func removeAnnotationLocally(id: String, notifyServer: Bool) {
        let dismissedPanel = annotationCards.removeValue(forKey: id)
        if let panel = dismissedPanel {
            panel.dismissAnimated()
        }

        let associatedStrokeIds = notifyServer
            ? computeAssociatedStrokeIds(for: id, dismissedPanel: dismissedPanel, remainingCards: annotationCards)
            : Set<String>([id])

        var allRemovedIds: [String] = [id]
        for sid in associatedStrokeIds where sid != id {
            allRemovedIds.append(sid)
        }

        if notifyServer {
            for rid in allRemovedIds {
                locallyDismissedAnnotationIds.insert(rid)
            }
        } else {
            for rid in allRemovedIds {
                locallyDismissedAnnotationIds.remove(rid)
            }
        }

        let removeSet = Set(allRemovedIds)
        let remainingStrokes = overlayView.strokes.filter { !removeSet.contains($0.id) }
        if remainingStrokes.count != overlayView.strokes.count {
            overlayView.setStrokes(remainingStrokes)
            overlayView.needsDisplay = true
            overlayView.displayIfNeeded()
        }
        hasAnnotations = !overlayView.strokes.isEmpty || !annotationCards.isEmpty
        layoutComposer(animated: true)
        if notifyServer && isConnected {
            sendJSON(["type": "annotations.remove", "data": ["id": id, "ids": allRemovedIds]])
        }
    }

    private func clearAllAnnotationCards(animated: Bool) {
        let panels = Array(annotationCards.values)
        annotationCards.removeAll()
        for panel in panels {
            if animated {
                panel.dismissAnimated()
            } else {
                panel.closeImmediately()
            }
        }
    }

    private func compactCapsuleText(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count <= 20 { return trimmed }
        return String(trimmed.prefix(19)) + "…"
    }

    private func parseCoordPairToken(_ token: String) -> (x: Double, y: Double, relX: Bool, relY: Bool)? {
        let parts = token.split(separator: ",")
        guard parts.count == 2 else { return nil }
        let rx = String(parts[0])
        let ry = String(parts[1])
        guard let x = Double(rx), let y = Double(ry), x.isFinite, y.isFinite else { return nil }
        return (x, y, rx.hasPrefix("+") || rx.hasPrefix("-"), ry.hasPrefix("+") || ry.hasPrefix("-"))
    }

    private func resolveSomOrCoordToken(_ token: String) -> CGPoint? {
        if token.hasPrefix("#"), let id = Int(token.dropFirst()) {
            return latestSomCenters[id]
        }
        if let pt = parseCoordPairToken(token) {
            if pt.relX || pt.relY {
                let base = lastSyntheticCursorPoint ?? CGPoint(x: 720, y: 450)
                return CGPoint(
                    x: pt.relX ? base.x + pt.x : pt.x,
                    y: pt.relY ? base.y + pt.y : pt.y
                )
            }
            return CGPoint(x: pt.x, y: pt.y)
        }
        return nil
    }

    private func handleComputerCommandsForCursor(_ lines: [String]) {
        let screen = currentTargetScreen()
        for rawLine in lines {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty || line.hasPrefix("#") || line.hasPrefix("//") { continue }

            let lower = line.lowercased()
            let tokens = line.split(whereSeparator: { $0.isWhitespace }).map(String.init)
            guard let verbRaw = tokens.first?.lowercased() else { continue }

            if verbRaw == "done" || lower.hasPrefix("done ") {
                agentCursorPanel?.hide(animated: true)
                return
            }

            if verbRaw == "sleep" || verbRaw == "wait" || verbRaw == "continue" || verbRaw == "release" {
                continue
            }

            cursorHiddenByPhysicalMouse = false
            lastCursorHintAt = Date()

            var targetPt: CGPoint?
            var clickStyle: AgentCursorPanel.ClickStyle?
            var caption: String?

            if verbRaw == "move" || (verbRaw.hasPrefix("move") && verbRaw.count > 4) {
                let coordTok = (verbRaw == "move") ? (tokens.count > 1 ? tokens[1] : "") : String(tokens[0].dropFirst(4))
                targetPt = resolveSomOrCoordToken(coordTok)
                caption = isEnglish ? "Moving" : "移动光标"
            } else if verbRaw == "click" || verbRaw == "double_click" || verbRaw == "right_click" {
                var isRight = (verbRaw == "right_click")
                var isDouble = (verbRaw == "double_click")
                for tok in tokens.dropFirst() {
                    let t = tok.lowercased()
                    if t == "right" { isRight = true }
                    else if t == "double" || t == "triple" { isDouble = true }
                    else if t.hasPrefix("#") || t.contains(",") {
                        targetPt = resolveSomOrCoordToken(tok)
                    }
                }
                clickStyle = isRight ? .right : (isDouble ? .double : .single)
                caption = isRight
                    ? (isEnglish ? "Right Click" : "右键点击")
                    : (isDouble ? (isEnglish ? "Double Click" : "双击") : (isEnglish ? "Click" : "点击"))
            } else if verbRaw == "down" || verbRaw == "up" {
                for tok in tokens.dropFirst() where tok.hasPrefix("#") || tok.contains(",") {
                    targetPt = resolveSomOrCoordToken(tok)
                }
                caption = (verbRaw == "down") ? (isEnglish ? "Mouse Down" : "按住") : (isEnglish ? "Release" : "释放")
            } else if verbRaw == "drag" {
                if tokens.count >= 3 {
                    targetPt = resolveSomOrCoordToken(tokens[2]) ?? resolveSomOrCoordToken(tokens[1])
                } else if tokens.count == 2 {
                    targetPt = resolveSomOrCoordToken(tokens[1])
                }
                caption = isEnglish ? "Dragging" : "拖拽"
            } else if lower.hasPrefix("text1") || verbRaw == "pen1" || verbRaw.hasPrefix("bg") {
                caption = isEnglish ? "Annotating" : "屏幕标注"
            } else if lower.hasPrefix("text ") || verbRaw == "text" {
                caption = isEnglish ? "Typing" : "输入文本"
            } else if verbRaw == "scroll" || verbRaw.hasPrefix("scroll") {
                caption = isEnglish ? "Scrolling" : "滚动页面"
            } else if verbRaw == "press" || verbRaw == "keydown" || verbRaw == "keyup" {
                let chord = tokens.count > 1 ? tokens[1] : ""
                caption = chord.isEmpty
                    ? (isEnglish ? "Key Press" : "按键")
                    : compactCapsuleText(isEnglish ? "Key \(chord)" : "按键 \(chord)")
            } else if verbRaw == "open_url" {
                caption = isEnglish ? "Opening URL" : "打开网页"
            } else if verbRaw == "open" {
                let appName = line.dropFirst(4).trimmingCharacters(in: CharacterSet(charactersIn: " \"'"))
                caption = appName.isEmpty
                    ? (isEnglish ? "Opening App" : "打开应用")
                    : compactCapsuleText(isEnglish ? "Open \(appName)" : "打开 \(appName)")
            } else if verbRaw == "confirm" {
                for tok in tokens.dropFirst() where tok.contains(",") {
                    targetPt = resolveSomOrCoordToken(tok)
                }
                caption = isEnglish ? "Safety Confirm" : "安全确认"
            } else if verbRaw == "label" || verbRaw == "speak" {
                let msg = line.dropFirst(verbRaw.count).trimmingCharacters(in: .whitespacesAndNewlines)
                if !msg.isEmpty {
                    caption = compactCapsuleText(msg)
                }
            }

            if let pt = targetPt {
                lastSyntheticCursorPoint = pt
                lastSyntheticCursorAt = Date()
            }
            if targetPt != nil || caption != nil || clickStyle != nil {
                if let cap = caption, !cap.isEmpty {
                    currentStepAction = cap
                    refreshLiveStepPill()
                }
                agentCursorPanel?.updatePoint(
                    x: targetPt.map { Double($0.x) },
                    y: targetPt.map { Double($0.y) },
                    on: screen,
                    caption: caption,
                    click: clickStyle
                )
            }
        }
    }

    private func localizeStatus(_ raw: String) -> String? {
        if raw.contains("Ready — press Ctrl+Space") || raw.contains("就绪 — 按 ⌃Space") {
            return nil
        }
        if raw.hasPrefix("Thinking (") || raw.hasPrefix("正在思考 (") {
            return isEnglish ? "Understanding screen..." : "正在理解屏幕内容…"
        }
        if raw.hasPrefix("Turn ") || raw.hasPrefix("第 ") {
            return isEnglish ? "Observing screen & executing next step..." : "正在观察画面并执行下一步…"
        }
        if raw.contains("Annotations cleared") || raw.contains("已清除屏幕标注") {
            return isEnglish
                ? "Annotations cleared (press Esc again to stop)"
                : "已清除屏幕标注（连按两次 Esc 可急停）"
        }
        if raw.contains("Stop shortcut pressed") || raw.contains("已触发急停快捷键") {
            return isEnglish
                ? "Emergency stop triggered & all keys released"
                : "已紧急停止并释放所有按键"
        }
        if raw.contains("Session reset by user") || raw.contains("用户已重置会话") {
            return isEnglish ? "Session reset" : "会话已重置"
        }
        if raw.hasPrefix("Failed:") {
            return isEnglish ? raw : raw.replacingOccurrences(of: "Failed:", with: "执行失败：")
        }
        if raw.hasPrefix("Error:") {
            return isEnglish ? raw : raw.replacingOccurrences(of: "Error:", with: "出错：")
        }
        return raw
    }

    private func sendJSON(_ obj: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              let str = String(data: data, encoding: .utf8) else { return }
        wsTask?.send(.string(str)) { _ in }
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu(title: "MainMenu")

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "OpenDive")
        appMenu.addItem(withTitle: "Quit OpenDive", action: #selector(quitApp), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        NSApp.mainMenu = mainMenu
    }

    func controlTextDidBeginEditing(_ obj: Notification) {
        if let textView = obj.userInfo?["NSFieldEditor"] as? NSTextView {
            textView.isRichText = false
            textView.importsGraphics = false
            textView.allowsUndo = true
        }
    }

    // MARK: - 历史指令上下翻阅（↑ / ↓）与 Tab 幽灵补全

    private func fetchPromptHistory() {
        guard supervisor.state != .stopped else { return }
        var comps = URLComponents(string: "http://127.0.0.1:\(supervisor.port)/api/history")
        comps?.queryItems = [URLQueryItem(name: "limit", value: "50")]
        guard let url = comps?.url else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2.0
        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, _ in
            guard let self = self,
                  let http = resp as? HTTPURLResponse, http.statusCode == 200,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let tasks = json["tasks"] as? [[String: Any]] else { return }
            var seen = Set<String>()
            var list: [String] = []
            for t in tasks {
                let instr = ((t["instruction"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if instr.isEmpty || instr.hasPrefix("[Macro]") { continue }
                let key = instr.lowercased()
                if seen.contains(key) { continue }
                seen.insert(key)
                list.append(instr)
            }
            DispatchQueue.main.async {
                self.promptHistory = list
            }
        }.resume()
    }

    private func recordPromptToHistory(_ prompt: String) {
        let cleaned = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty { return }
        let key = cleaned.lowercased()
        promptHistory = [cleaned] + promptHistory.filter { $0.lowercased() != key }
        if promptHistory.count > 50 {
            promptHistory = Array(promptHistory.prefix(50))
        }
        historyBrowseIndex = -1
        historyDraftText = ""
    }

    private func clearGhostSuggestion() {
        currentGhostFullText = ""
        refreshGhostUI()
    }

    private func scheduleSuggestFetch(delay: TimeInterval = 0.12) {
        suggestWorkItem?.cancel()
        suggestWorkItem = nil
        if ghostDismissed || isListening {
            clearGhostSuggestion()
            return
        }

        let currentText = inputField?.stringValue ?? ""
        if !currentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let lower = currentText.lowercased()
            if let localMatch = promptHistory.first(where: { $0.lowercased().hasPrefix(lower) && $0.count > currentText.count }) {
                currentGhostFullText = localMatch
                refreshGhostUI()
            } else {
                currentGhostFullText = ""
                refreshGhostUI()
            }
        }

        suggestSeq += 1
        let seq = suggestSeq
        let work = DispatchWorkItem { [weak self] in
            self?.fetchServerSuggestion(query: currentText, seq: seq)
        }
        suggestWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func fetchServerSuggestion(query: String, seq: Int) {
        guard supervisor.state != .stopped else { return }
        var comps = URLComponents(string: "http://127.0.0.1:\(supervisor.port)/api/suggest")
        var items = [
            URLQueryItem(name: "q", value: query),
            URLQueryItem(name: "lang", value: currentLanguage)
        ]
        let appCtx = !frontmostAppName.isEmpty
            ? frontmostAppName
            : (previousFrontmostApp?.localizedName ?? "")
        if !appCtx.isEmpty {
            items.append(URLQueryItem(name: "app", value: appCtx))
        }
        if !frontmostWindowTitle.isEmpty {
            items.append(URLQueryItem(name: "title", value: frontmostWindowTitle))
        }
        comps?.queryItems = items
        guard let url = comps?.url else { return }

        var req = URLRequest(url: url)
        req.timeoutInterval = 1.5
        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, _ in
            guard let self = self,
                  let http = resp as? HTTPURLResponse, http.statusCode == 200,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
            let fullText = (json["fullText"] as? String) ?? ""
            DispatchQueue.main.async {
                guard self.suggestSeq == seq, !self.ghostDismissed, !self.isListening else { return }
                let nowText = self.inputField?.stringValue ?? ""
                guard nowText == query else { return }
                if !fullText.isEmpty && (nowText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || fullText.lowercased().hasPrefix(nowText.lowercased())) {
                    self.currentGhostFullText = fullText
                } else if nowText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    self.currentGhostFullText = ""
                }
                self.refreshGhostUI()
            }
        }.resume()
    }

    private func refreshGhostUI() {
        guard inputField != nil, ghostLabel != nil, tabHintBadge != nil else { return }
        let current = inputField.stringValue
        let hasGhost: Bool
        if !ghostDismissed && !isListening && !currentGhostFullText.isEmpty {
            if current.isEmpty {
                hasGhost = true
            } else if currentGhostFullText.lowercased().hasPrefix(current.lowercased()) && currentGhostFullText.count > current.count {
                hasGhost = true
            } else {
                hasGhost = false
            }
        } else {
            hasGhost = false
        }

        if current.isEmpty {
            let placeholderText = hasGhost
                ? ""
                : currentComposerPlaceholder()
            inputField.placeholderAttributedString = NSAttributedString(
                string: placeholderText,
                attributes: [
                    .foregroundColor: NSColor(white: 1.0, alpha: 0.45),
                    .font: NSFont.systemFont(ofSize: 15, weight: .regular)
                ]
            )
        }

        if hasGhost {
            ghostLabel.isHidden = false
            tabHintBadge.isHidden = false
            layoutGhostOverlay()
        } else {
            ghostLabel.isHidden = true
            tabHintBadge.isHidden = true
        }
    }

    private func layoutGhostOverlay() {
        guard inputField != nil, ghostLabel != nil, tabHintBadge != nil, !ghostLabel.isHidden else { return }
        let f = inputField.frame
        let badgeW: CGFloat = 46
        let badgeH: CGFloat = 18
        let badgeX = f.maxX - badgeW
        let badgeY = f.minY + (f.height - badgeH) * 0.5
        tabHintBadge.frame = NSRect(x: badgeX, y: badgeY, width: badgeW, height: badgeH)

        let current = inputField.stringValue
        if current.isEmpty {
            ghostLabel.stringValue = currentGhostFullText
            let ghostW = max(20, badgeX - f.minX - 8)
            ghostLabel.frame = NSRect(x: f.minX + 2, y: f.minY, width: ghostW, height: f.height)
            return
        }

        guard currentGhostFullText.lowercased().hasPrefix(current.lowercased()),
              currentGhostFullText.count > current.count else {
            ghostLabel.isHidden = true
            tabHintBadge.isHidden = true
            return
        }
        let suffix = String(currentGhostFullText.dropFirst(current.count))
        let font = inputField.font ?? NSFont.systemFont(ofSize: 15, weight: .regular)
        let prefixW = ceil(NSAttributedString(string: current, attributes: [.font: font]).size().width)
        let startX = f.minX + 2 + prefixW
        let availW = badgeX - startX - 6
        if availW < 18 {
            ghostLabel.isHidden = true
            return
        }
        ghostLabel.stringValue = suffix
        ghostLabel.frame = NSRect(x: startX, y: f.minY, width: availW, height: f.height)
    }

    private func moveCaretToEnd(of text: String, in textView: NSTextView? = nil) {
        let len = (text as NSString).length
        let range = NSRange(location: len, length: 0)
        if let tv = textView ?? (inputField.currentEditor() as? NSTextView) {
            tv.setSelectedRange(range)
        }
    }

    private func joinAnchorAndVoiceDelta(_ anchor: String, _ delta: String) -> String {
        if anchor.isEmpty { return delta }
        if delta.isEmpty { return anchor }
        if let lastScalar = anchor.unicodeScalars.last,
           let firstScalar = delta.unicodeScalars.first {
            let isAsciiAlnum: (UnicodeScalar) -> Bool = { s in
                (s.value >= 48 && s.value <= 57) ||
                (s.value >= 65 && s.value <= 90) ||
                (s.value >= 97 && s.value <= 122)
            }
            if isAsciiAlnum(lastScalar) && isAsciiAlnum(firstScalar) {
                return "\(anchor) \(delta)"
            }
        }
        return "\(anchor)\(delta)"
    }

    private func setInputFieldProgrammatically(_ value: String, registerUndo: Bool = false) {
        isProgrammaticInputUpdate = true
        defer { isProgrammaticInputUpdate = false }
        if registerUndo, let tv = inputField.currentEditor() as? NSTextView {
            let fullRange = NSRange(location: 0, length: (tv.string as NSString).length)
            if tv.shouldChangeText(in: fullRange, replacementString: value) {
                tv.replaceCharacters(in: fullRange, with: value)
                tv.didChangeText()
                let endLoc = (tv.string as NSString).length
                tv.setSelectedRange(NSRange(location: endLoc, length: 0))
                return
            }
        }
        inputField.stringValue = value
        moveCaretToEnd(of: value)
    }

    private func scheduleVoiceRefineOnPause() {
        voiceRefineDebounceWorkItem?.cancel()
        guard autoRefineVoice else { return }
        let snapText = inputField.stringValue
        let snapRev = composerEditRevision
        guard !snapText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let item = DispatchWorkItem { [weak self] in
            self?.triggerAutoVoiceRefine(
                snapshotText: snapText,
                snapshotRevision: snapRev,
                allowAutoSend: true
            )
        }
        voiceRefineDebounceWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.80, execute: item)
    }

    private func triggerAutoVoiceRefine(
        snapshotText: String,
        snapshotRevision: Int,
        allowAutoSend: Bool = false
    ) {
        guard autoRefineVoice else { return }
        let trimmed = snapshotText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, case .running = supervisor.state else { return }

        setTransientFeedback(
            isEnglish ? "Refining voice transcript…" : "正在整理语音语义…"
        )

        let endpoint = supervisor.baseURL.appendingPathComponent("api/voice/refine")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 4.5
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var payload: [String: Any] = [
            "text": snapshotText,
            "language": currentLanguage,
            "userEdited": userEditedDuringVoice
        ]
        if !frontmostAppName.isEmpty {
            payload["foregroundApp"] = frontmostAppName
        }
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)

        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                // 清理轻提示（静默无打扰）
                if self.feedbackText == "正在整理语音语义…" || self.feedbackText == "Refining voice transcript…" {
                    self.setTransientFeedback(nil)
                }
                guard err == nil,
                      let http = resp as? HTTPURLResponse,
                      (200..<300).contains(http.statusCode),
                      let data = data,
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let refined = (json["refinedText"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !refined.isEmpty else {
                    return
                }
                // 乐观锁校验：若用户期间继续手动改字或说了新词，静默丢弃过期返回
                guard self.composerEditRevision == snapshotRevision,
                      self.inputField.stringValue == snapshotText else {
                    return
                }
                if refined != snapshotText {
                    self.composerEditRevision &+= 1
                    self.voiceAnchorText = refined
                    self.voiceConsumedTranscriptLen = self.lastVoiceTranscript.count
                    self.userEditedDuringVoice = false
                    self.setInputFieldProgrammatically(refined, registerUndo: true)
                    self.refreshActionButton()
                }
                // 仅当用户主动开启了本轮语音录音且 voiceAutoSend == true 时，纠偏完成后自动触发发送执行（绝不隐式开麦）
                if allowAutoSend
                    && self.voiceAutoSend
                    && self.voiceTriggeredInCurrentDraft
                    && self.userActivatedVoiceInSession
                    && !self.hasConfirm
                    && !self.isWorking
                    && !self.isPaused {
                    self.submitPrompt()
                }
            }
        }.resume()
    }

    func controlTextDidChange(_ obj: Notification) {
        if !isProgrammaticInputUpdate {
            composerEditRevision &+= 1
            voiceRefineDebounceWorkItem?.cancel()
            voiceRefineDebounceWorkItem = nil
            voiceAnchorText = inputField.stringValue
            voiceConsumedTranscriptLen = lastVoiceTranscript.count
            userEditedDuringVoice = true
            if inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                voiceTriggeredInCurrentDraft = false
            }
        }
        historyBrowseIndex = -1
        ghostDismissed = false
        refreshActionButton()
        scheduleSuggestFetch(delay: 0.12)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        // 中文等 IME 处于组词/选词阶段时，绝不拦截回车 / Tab / 上下键
        if textView.hasMarkedText() {
            return false
        }
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            submitPrompt()
            return true
        }
        if commandSelector == #selector(NSResponder.insertTab(_:)) {
            if !ghostDismissed && !currentGhostFullText.isEmpty {
                let accepted = currentGhostFullText
                inputField.stringValue = accepted
                historyBrowseIndex = -1
                clearGhostSuggestion()
                refreshActionButton()
                moveCaretToEnd(of: accepted, in: textView)
                return true
            }
            return false
        }
        if commandSelector == #selector(NSResponder.moveUp(_:)) {
            let isEmpty = inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            if (isEmpty || historyBrowseIndex >= 0) && !promptHistory.isEmpty {
                if historyBrowseIndex == -1 {
                    historyDraftText = inputField.stringValue
                }
                let nextIdx = min(promptHistory.count - 1, historyBrowseIndex + 1)
                historyBrowseIndex = nextIdx
                let val = promptHistory[nextIdx]
                ghostDismissed = true
                clearGhostSuggestion()
                inputField.stringValue = val
                refreshActionButton()
                moveCaretToEnd(of: val, in: textView)
                return true
            }
            return false
        }
        if commandSelector == #selector(NSResponder.moveDown(_:)) {
            if historyBrowseIndex >= 0 {
                let nextIdx = historyBrowseIndex - 1
                historyBrowseIndex = nextIdx
                let val = (nextIdx < 0) ? historyDraftText : promptHistory[nextIdx]
                clearGhostSuggestion()
                inputField.stringValue = val
                refreshActionButton()
                moveCaretToEnd(of: val, in: textView)
                return true
            }
            return false
        }
        return false
    }

    private func submitPrompt() {
        let prompt = inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { return }
        if isListening {
            userActivatedVoiceInSession = false
            if voice.isActivelyCapturing { _ = voice.stop() }
            isListening = false
            let binding = activeVoiceBinding
            activeVoiceBinding = nil
            refreshStatusBarIcon()
            refreshVoiceButton()
            refreshOrbState()
            sendJSON(["type": "input.audio.stop", "data": voiceAudioStopPayload(binding)])
        }
        voiceRefineDebounceWorkItem?.cancel()
        voiceRefineDebounceWorkItem = nil
        recordPromptToHistory(prompt)
        voiceAnchorText = ""
        voiceConsumedTranscriptLen = 0
        lastVoiceTranscript = ""
        userEditedDuringVoice = false
        voiceTriggeredInCurrentDraft = false
        clipboardHintKind = nil
        clipboardHintText = nil
        composerEditRevision &+= 1
        setInputFieldProgrammatically("")
        ghostDismissed = false
        clearGhostSuggestion()
        refreshActionButton()

        if let askQ = extractAskQuestion(from: prompt) {
            submitAskQuestion(askQ)
            return
        }

        if isWorking || isPaused {
            steerSession(prompt)
            yieldFocusToPreviousApp()
            return
        }

        setTransientFeedback(isEnglish ? "Preparing: \(prompt)" : "正在准备执行：\(prompt)")
        yieldFocusToPreviousApp()
        dispatchAfterYieldingFocus { [weak self] in
            self?.sendJSON(["type": "input.text.append", "data": ["text": prompt, "source": "text"]])
        }
    }

    private func stopVoiceAndKeepOrRefine() {
        userActivatedVoiceInSession = false
        voiceTriggeredInCurrentDraft = false
        let binding = activeVoiceBinding
        activeVoiceBinding = nil
        voiceRefineDebounceWorkItem?.cancel()
        voiceRefineDebounceWorkItem = nil
        if voice.isActivelyCapturing {
            _ = voice.stop()
        }
        isListening = false
        refreshStatusBarIcon()
        refreshVoiceButton()
        refreshOrbState()
        sendJSON(["type": "input.audio.stop", "data": voiceAudioStopPayload(binding)])
        if isLiveCompanionActive {
            refreshLocalizedUI()
            layoutComposer(animated: false)
            refreshLiveCompanionIsland()
            postLiveMicState(enabled: false, binding: binding)
        }
        let current = inputField.stringValue
        voiceAnchorText = current
        voiceConsumedTranscriptLen = 0
        lastVoiceTranscript = ""
        setTransientFeedback(nil)
        if !isLiveCompanionActive && !current.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            triggerAutoVoiceRefine(
                snapshotText: current,
                snapshotRevision: composerEditRevision,
                allowAutoSend: false
            )
        }
    }

    private func startListeningVoice() {
        let liveBinding: LiveAudioSessionBinding?
        if isLiveCompanionActive {
            guard liveConnectionState == "connected",
                  let instanceId = liveStatusOrder.activeInstanceId,
                  let generation = liveStatusOrder.activeGeneration else {
                setTransientFeedback(
                    isEnglish
                        ? "Live session is still connecting — microphone unavailable"
                        : "实时陪伴仍在连接中，请稍后开启麦克风",
                    autoCollapseAfter: 2.0
                )
                return
            }
            liveBinding = LiveAudioSessionBinding(
                serverInstanceId: instanceId,
                sessionGeneration: generation
            )
        } else {
            liveBinding = nil
        }
        userActivatedVoiceInSession = true
        voiceTriggeredInCurrentDraft = true
        isListening = true
        activeVoiceBinding = liveBinding
        voiceRefineDebounceWorkItem?.cancel()
        voiceRefineDebounceWorkItem = nil
        voiceAnchorText = inputField.stringValue
        voiceConsumedTranscriptLen = 0
        lastVoiceTranscript = ""
        userEditedDuringVoice = false
        voice.language = currentLanguage
        voice.continuousMode = continuousVoice
        refreshStatusBarIcon()
        refreshVoiceButton()
        refreshOrbState()
        voice.stopPlayback()
        var audioStartData: [String: Any] = [
            "language": currentLanguage == "en-US" ? "en" : "zh",
            "sampleRateHz": 24000
        ]
        if let binding = liveBinding {
            audioStartData["serverInstanceId"] = binding.serverInstanceId
            audioStartData["sessionGeneration"] = binding.sessionGeneration
        }
        sendJSON(["type": "input.audio.start", "data": audioStartData])
        if isLiveCompanionActive {
            refreshLocalizedUI()
            layoutComposer(animated: false)
            refreshLiveCompanionIsland()
            postLiveMicState(enabled: true, binding: liveBinding)
            voice.start(enableLocalAsr: false, liveBinding: liveBinding)
        } else {
            voice.start(enableLocalAsr: true)
        }
    }

    // MARK: - 菜单与按钮 Actions

    @objc private func toggleVoice() {
        if isListening {
            stopVoiceAndKeepOrRefine()
        } else {
            startListeningVoice()
        }
    }

    @objc private func selectModelFromMenu(_ sender: NSMenuItem) {
        guard let spec = sender.representedObject as? String, !spec.isEmpty else { return }
        switchProvider(to: spec)
    }

    @objc private func refreshModelsAction() {
        fetchProviders(forceRefresh: true, userInitiated: true)
    }

    @objc private func selectApprovalPolicyFromMenu(_ sender: NSMenuItem) {
        guard let policy = sender.representedObject as? String, !policy.isEmpty else { return }
        updateApprovalPolicy(policy)
    }

    private func updateApprovalPolicy(_ policy: String) {
        guard ["always_ask", "smart_risk", "full_access"].contains(policy) else { return }
        currentApprovalPolicy = policy
        if policy == "full_access" && hasConfirm {
            dismissAllConfirmUI(animated: true)
            layoutComposer(animated: true)
        }
        rebuildMenus()
        sendJSON([
            "type": "settings.update",
            "data": [
                "approvalPolicy": policy,
                "autoReview": policy != "full_access"
            ]
        ])
        let msg: String
        switch policy {
        case "always_ask":
            msg = isEnglish ? "Approval Policy: Ask for approval" : "批准策略已切换：请求批准（始终询问）"
        case "full_access":
            msg = isEnglish ? "⚠️ Approval Policy: Full access (no confirm)" : "⚠️ 批准策略已切换：完全访问权限（跳过确认环）"
        default:
            msg = isEnglish ? "Approval Policy: Auto-approve safe actions" : "批准策略已切换：帮我批准（仅风险操作确认）"
        }
        setTransientFeedback(msg, autoCollapseAfter: 3.0)
    }

    @objc private func selectLightTheme() {
        updateThemeFromApp(.light)
    }

    @objc private func selectDarkTheme() {
        updateThemeFromApp(.dark)
    }

    @objc private func selectSystemTheme() {
        updateThemeFromApp(.system)
    }

    private func updateThemeFromApp(_ next: AppTheme) {
        currentTheme = next
        AppTheme.current = next
        refreshThemeAppearance()
        rebuildMenus()
        sendJSON(["type": "settings.update", "data": ["theme": next.rawValue]])
        let msg: String
        switch next {
        case .light:
            msg = isEnglish ? "Theme: Light (Apple Porcelain)" : "外观主题已切换：浅色（Apple 瓷白）"
        case .dark:
            msg = isEnglish ? "Theme: Dark (Obsidian)" : "外观主题已切换：深色（黑曜石）"
        case .system:
            msg = isEnglish ? "Theme: Follow System" : "外观主题已切换：跟随系统"
        }
        setTransientFeedback(msg, autoCollapseAfter: 2.5)
    }

    @objc private func selectZhLanguage() {
        updateLanguageFromApp("zh-CN")
    }

    @objc private func selectEnLanguage() {
        updateLanguageFromApp("en-US")
    }

    private func updateLanguageFromApp(_ lang: String) {
        currentLanguage = lang
        AppLanguage.current = (lang == "en-US") ? .enUS : .zhCN
        voice.language = lang
        refreshLocalizedUI()
        scheduleSuggestFetch(delay: 0.02)
        sendJSON(["type": "settings.update", "data": ["language": lang]])
        setTransientFeedback(
            isEnglish ? "Language: English (en-US)" : "语言已切换为：简体中文 (zh-CN)",
            autoCollapseAfter: 2.5
        )
    }

    @objc private func toggleContinuousVoiceSetting() {
        continuousVoice.toggle()
        voice.continuousMode = continuousVoice
        refreshVoiceButton()
        rebuildMenus()
        sendJSON(["type": "settings.update", "data": ["continuousVoice": continuousVoice]])
        setTransientFeedback(
            continuousVoice
                ? (isEnglish ? "Continuous voice enabled (click mic button to start)" : "已开启持续语音模式（点击麦克风按钮后开始监听）")
                : (isEnglish ? "Continuous voice disabled" : "已关闭持续语音输入模式"),
            autoCollapseAfter: 2.5
        )
    }

    @objc private func toggleAutoRefineVoiceSetting() {
        autoRefineVoice.toggle()
        rebuildMenus()
        sendJSON(["type": "settings.update", "data": ["autoRefineVoice": autoRefineVoice]])
        setTransientFeedback(
            autoRefineVoice
                ? (isEnglish ? "Auto-refine voice enabled" : "已开启语音停顿自动 AI 语义整理")
                : (isEnglish ? "Auto-refine voice disabled" : "已关闭语音自动语义整理"),
            autoCollapseAfter: 2.5
        )
    }

    @objc private func toggleVoiceAutoSendSetting() {
        let nextValue = !voiceAutoSend
        voiceAutoSend = nextValue
        rebuildMenus()

        let endpoint = supervisor.baseURL.appendingPathComponent("api/settings")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 3.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["voiceAutoSend": nextValue])

        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                if err == nil,
                   let http = resp as? HTTPURLResponse,
                   (200..<300).contains(http.statusCode),
                   let data = data,
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let settingsObj = json["settings"] as? [String: Any] {
                    self.applySettingsPayload(settingsObj, announceProviderChange: false)
                } else if self.isConnected {
                    self.sendJSON(["type": "settings.update", "data": ["voiceAutoSend": nextValue]])
                }
            }
        }.resume()

        setTransientFeedback(
            nextValue
                ? (isEnglish ? "Auto-send voice on pause enabled (only after manual mic start)" : "已开启语音停顿后自动发送（仅主动开麦后生效）")
                : (isEnglish ? "Auto-send voice on pause disabled" : "已关闭语音停顿后自动发送"),
            autoCollapseAfter: 3.0
        )
    }

    private static func isProtectedRecorderApp(appName: String, bundleId: String) -> Bool {
        let lowerBid = bundleId.lowercased()
        if !lowerBid.isEmpty && protectedRecorderBundleIDs.contains(lowerBid) {
            return true
        }
        let combined = "\(appName) \(bundleId)".lowercased()
        let patterns = ["bitwarden", "1password", "dashlane", "nordpass", "proton pass", "protonpass", "keychain", "keepass", "password vault"]
        return patterns.contains { combined.contains($0) }
    }

    private func isProtectedPasswordContextActive() -> Bool {
        if IsSecureEventInputEnabled() {
            return true
        }
        let targetApp = previousFrontmostApp ?? NSWorkspace.shared.frontmostApplication
        let appName = targetApp?.localizedName ?? ""
        let bid = targetApp?.bundleIdentifier ?? ""
        return OpenDiveAppDelegate.isProtectedRecorderApp(appName: appName, bundleId: bid)
    }

    private func currentRecorderForegroundContext() -> (blocked: Bool, isSelf: Bool, appName: String, bundleId: String) {
        let fgApp = NSWorkspace.shared.frontmostApplication
        let appName = fgApp?.localizedName ?? ""
        let bid = fgApp?.bundleIdentifier ?? ""
        let isSelf = !bid.isEmpty && bid == Bundle.main.bundleIdentifier
        let blocked = IsSecureEventInputEnabled() || OpenDiveAppDelegate.isProtectedRecorderApp(appName: appName, bundleId: bid)
        return (blocked, isSelf, appName, bid)
    }

    private func isAppKitPointInsideOpenDiveUI(_ appKitPt: NSPoint) -> Bool {
        if let btnWin = statusItem?.button?.window, btnWin.isVisible, btnWin.frame.contains(appKitPt) {
            return true
        }
        if let island = liveCompanionIslandPanel, island.isVisible, island.frame.contains(appKitPt) {
            return true
        }
        for win in NSApp.windows {
            if win === overlayWindow || win === confirmRingPanel || win === agentCursorPanel {
                continue
            }
            if !win.ignoresMouseEvents && win.isVisible && win.frame.contains(appKitPt) {
                return true
            }
        }
        return false
    }

    private func recorderWindowPayload(appName: String, bundleId: String) -> [String: Any]? {
        if appName.isEmpty && bundleId.isEmpty {
            return nil
        }
        return [
            "id": bundleId.isEmpty ? appName : bundleId,
            "app": appName,
            "bundleId": bundleId,
            "title": "",
            "x": 0,
            "y": 0,
            "width": 0,
            "height": 0,
            "focused": true
        ]
    }

    private func postRecorderEvent(_ payload: [String: Any]) {
        let endpoint = supervisor.baseURL.appendingPathComponent("api/recorder/event")
        guard let bodyData = try? JSONSerialization.data(withJSONObject: payload) else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.isRecordingMacro else { return }
            self.recordedMacroStepCount += 1
            self.rebuildMenus()
        }
        macroEventSerialQueue.async { [weak self] in
            guard self != nil else { return }
            var req = URLRequest(url: endpoint)
            req.httpMethod = "POST"
            req.timeoutInterval = 3.0
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = bodyData
            let sem = DispatchSemaphore(value: 0)
            loopbackURLSession.dataTask(with: req) { _, _, _ in
                sem.signal()
            }.resume()
            _ = sem.wait(timeout: .now() + 2.5)
        }
    }

    private func maybeEmitMacroAppSwitch(appName: String, bundleId: String) {
        guard !appName.isEmpty, bundleId != Bundle.main.bundleIdentifier else { return }
        if macroLastObservedApp == appName { return }
        macroLastObservedApp = appName
        var payload: [String: Any] = [
            "kind": "open_app",
            "app": appName,
            "timestamp": Int(Date().timeIntervalSince1970 * 1000)
        ]
        if let win = recorderWindowPayload(appName: appName, bundleId: bundleId) {
            payload["window"] = win
        }
        postRecorderEvent(payload)
    }

    private func flushMacroTextBuffer(appName: String? = nil, bundleId: String? = nil) {
        macroTextFlushWork?.cancel()
        macroTextFlushWork = nil
        let buffered = macroTextBuffer
        macroTextBuffer = ""
        guard !buffered.isEmpty else { return }
        if IsSecureEventInputEnabled() { return }
        let fg = currentRecorderForegroundContext()
        if fg.blocked { return }
        let useApp = appName ?? fg.appName
        let useBid = bundleId ?? fg.bundleId
        var payload: [String: Any] = [
            "kind": "type",
            "text": buffered,
            "timestamp": Int(Date().timeIntervalSince1970 * 1000)
        ]
        if let win = recorderWindowPayload(appName: useApp, bundleId: useBid) {
            payload["window"] = win
        }
        postRecorderEvent(payload)
    }

    private func flushMacroScrollBuffer(appName: String? = nil, bundleId: String? = nil) {
        macroScrollFlushWork?.cancel()
        macroScrollFlushWork = nil
        let dx = macroPendingScrollDx
        let dy = macroPendingScrollDy
        macroPendingScrollDx = 0
        macroPendingScrollDy = 0
        guard dx != 0 || dy != 0 else { return }
        let fg = currentRecorderForegroundContext()
        if fg.blocked { return }
        let useApp = appName ?? fg.appName
        let useBid = bundleId ?? fg.bundleId
        var payload: [String: Any] = [
            "kind": "scroll",
            "dx": dx,
            "dy": dy,
            "timestamp": Int(Date().timeIntervalSince1970 * 1000)
        ]
        if let win = recorderWindowPayload(appName: useApp, bundleId: useBid) {
            payload["window"] = win
        }
        postRecorderEvent(payload)
    }

    private static func mapKeyEventToChord(_ ev: NSEvent) -> (chord: String?, printable: String?) {
        let flags = ev.modifierFlags.intersection([.command, .control, .option, .shift])
        let hasCmd = flags.contains(.command)
        let hasCtrl = flags.contains(.control)
        let hasOpt = flags.contains(.option)
        let hasShift = flags.contains(.shift)

        let specialKeyName: String?
        switch ev.keyCode {
        case 36, 76: specialKeyName = "enter"
        case 48: specialKeyName = "tab"
        case 53: specialKeyName = "escape"
        case 51: specialKeyName = "backspace"
        case 117: specialKeyName = "delete"
        case 123: specialKeyName = "left"
        case 124: specialKeyName = "right"
        case 125: specialKeyName = "down"
        case 126: specialKeyName = "up"
        case 49: specialKeyName = (hasCmd || hasCtrl || hasOpt) ? "space" : nil
        default: specialKeyName = nil
        }

        if hasCmd || hasCtrl || hasOpt || specialKeyName != nil {
            var mods: [String] = []
            if hasCmd { mods.append("cmd") }
            if hasCtrl { mods.append("ctrl") }
            if hasOpt { mods.append("alt") }
            if hasShift { mods.append("shift") }
            let baseKey: String
            if let sp = specialKeyName {
                baseKey = sp
            } else if let raw = ev.charactersIgnoringModifiers?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty {
                baseKey = raw
            } else {
                return (nil, nil)
            }
            let chord = (mods + [baseKey]).joined(separator: "+")
            return (chord, nil)
        }

        if let chars = ev.characters, !chars.isEmpty {
            let filtered = String(chars.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F })
            if !filtered.isEmpty {
                return (nil, filtered)
            }
        }
        return (nil, nil)
    }

    private func startMacroEventMonitor() {
        stopMacroEventMonitor(flushPending: false)
        macroTextBuffer = ""
        macroLastObservedApp = nil
        macroPendingScrollDx = 0
        macroPendingScrollDy = 0

        macroEventMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel]) { [weak self] ev in
            guard let self = self else { return }
            let evType = ev.type
            let mouseLoc = NSEvent.mouseLocation
            let clickCount = (evType == .leftMouseDown || evType == .rightMouseDown) ? ev.clickCount : 1
            let scrollDx = evType == .scrollWheel ? (ev.hasPreciseScrollingDeltas ? Int(ev.scrollingDeltaX.rounded()) : Int((ev.scrollingDeltaX * 18.0).rounded())) : 0
            let scrollDy = evType == .scrollWheel ? (ev.hasPreciseScrollingDeltas ? Int(ev.scrollingDeltaY.rounded()) : Int((ev.scrollingDeltaY * 18.0).rounded())) : 0
            let keyMapped: (chord: String?, printable: String?) = evType == .keyDown
                ? OpenDiveAppDelegate.mapKeyEventToChord(ev)
                : (nil, nil)

            DispatchQueue.main.async {
                guard self.isRecordingMacro else { return }
                let fg = self.currentRecorderForegroundContext()
                if fg.blocked {
                    self.macroTextFlushWork?.cancel()
                    self.macroTextFlushWork = nil
                    self.macroTextBuffer = ""
                    return
                }

                switch evType {
                case .leftMouseDown, .rightMouseDown:
                    if fg.isSelf || self.isAppKitPointInsideOpenDiveUI(mouseLoc) {
                        return
                    }
                    self.flushMacroTextBuffer(appName: fg.appName, bundleId: fg.bundleId)
                    self.flushMacroScrollBuffer(appName: fg.appName, bundleId: fg.bundleId)
                    self.maybeEmitMacroAppSwitch(appName: fg.appName, bundleId: fg.bundleId)
                    let screen = NSScreen.screens.first(where: { $0.frame.contains(mouseLoc) }) ?? self.currentTargetScreen()
                    let serverPt = HUDGeometry.appKitPointToServer(mouseLoc, on: screen)
                    var payload: [String: Any] = [
                        "kind": (evType == .leftMouseDown && clickCount == 2) ? "double_click" : "click",
                        "button": evType == .rightMouseDown ? "right" : "left",
                        "x": Int(serverPt.x.rounded()),
                        "y": Int(serverPt.y.rounded()),
                        "timestamp": Int(Date().timeIntervalSince1970 * 1000)
                    ]
                    if let win = self.recorderWindowPayload(appName: fg.appName, bundleId: fg.bundleId) {
                        payload["window"] = win
                    }
                    self.postRecorderEvent(payload)

                case .scrollWheel:
                    if fg.isSelf || self.isAppKitPointInsideOpenDiveUI(mouseLoc) {
                        return
                    }
                    if scrollDx == 0 && scrollDy == 0 {
                        return
                    }
                    self.flushMacroTextBuffer(appName: fg.appName, bundleId: fg.bundleId)
                    self.maybeEmitMacroAppSwitch(appName: fg.appName, bundleId: fg.bundleId)
                    self.macroPendingScrollDx += scrollDx
                    self.macroPendingScrollDy += scrollDy
                    self.macroScrollFlushWork?.cancel()
                    let scrollWork = DispatchWorkItem { [weak self] in
                        self?.flushMacroScrollBuffer(appName: fg.appName, bundleId: fg.bundleId)
                    }
                    self.macroScrollFlushWork = scrollWork
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.14, execute: scrollWork)

                case .keyDown:
                    if fg.isSelf || NSApp.isActive || IsSecureEventInputEnabled() {
                        self.macroTextFlushWork?.cancel()
                        self.macroTextFlushWork = nil
                        self.macroTextBuffer = ""
                        return
                    }
                    if let chord = keyMapped.chord {
                        self.flushMacroTextBuffer(appName: fg.appName, bundleId: fg.bundleId)
                        self.flushMacroScrollBuffer(appName: fg.appName, bundleId: fg.bundleId)
                        self.maybeEmitMacroAppSwitch(appName: fg.appName, bundleId: fg.bundleId)
                        var payload: [String: Any] = [
                            "kind": "press",
                            "chord": chord,
                            "timestamp": Int(Date().timeIntervalSince1970 * 1000)
                        ]
                        if let win = self.recorderWindowPayload(appName: fg.appName, bundleId: fg.bundleId) {
                            payload["window"] = win
                        }
                        self.postRecorderEvent(payload)
                    } else if let printable = keyMapped.printable {
                        self.flushMacroScrollBuffer(appName: fg.appName, bundleId: fg.bundleId)
                        self.maybeEmitMacroAppSwitch(appName: fg.appName, bundleId: fg.bundleId)
                        self.macroTextBuffer += printable
                        self.macroTextFlushWork?.cancel()
                        let flushWork = DispatchWorkItem { [weak self] in
                            self?.flushMacroTextBuffer(appName: fg.appName, bundleId: fg.bundleId)
                        }
                        self.macroTextFlushWork = flushWork
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12, execute: flushWork)
                    }

                default:
                    break
                }
            }
        }
    }

    private func stopMacroEventMonitor(flushPending: Bool) {
        macroTextFlushWork?.cancel()
        macroTextFlushWork = nil
        macroScrollFlushWork?.cancel()
        macroScrollFlushWork = nil
        if flushPending {
            flushMacroTextBuffer()
            flushMacroScrollBuffer()
        } else {
            macroTextBuffer = ""
            macroPendingScrollDx = 0
            macroPendingScrollDy = 0
        }
        if let mon = macroEventMonitor {
            NSEvent.removeMonitor(mon)
            macroEventMonitor = nil
        }
        macroLastObservedApp = nil
    }

    @objc private func toggleMacroRecording() {
        guard !isRecorderBusy else { return }
        if isRecordingMacro {
            stopAndSaveMacroRecording()
        } else {
            startMacroRecording()
        }
    }

    private func startMacroRecording() {
        if isProtectedPasswordContextActive() {
            setTransientFeedback(
                isEnglish
                    ? "Secure input or password manager active; macro recording blocked"
                    : "检测到密码框或受保护应用，已禁止录制宏",
                autoCollapseAfter: 3.5
            )
            return
        }
        guard case .running = supervisor.state else {
            setTransientFeedback(
                isEnglish ? "Local service is not running" : "本地服务未运行，无法开始录制宏",
                autoCollapseAfter: 3.0
            )
            return
        }

        isRecorderBusy = true
        rebuildMenus()

        let endpoint = supervisor.baseURL.appendingPathComponent("api/recorder/start")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 4.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "skipSecureFields": true,
            "excludePasswordApps": true,
            "language": currentLanguage
        ])

        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                self.isRecorderBusy = false
                if let err = err {
                    self.isRecordingMacro = false
                    self.refreshStatusBarIcon()
                    self.rebuildMenus()
                    self.setTransientFeedback(
                        self.isEnglish ? "Recorder start failed: \(err.localizedDescription)" : "启动宏录制失败：\(err.localizedDescription)",
                        autoCollapseAfter: 3.5
                    )
                    return
                }
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                if (200..<300).contains(code) {
                    self.isRecordingMacro = true
                    self.startMacroEventMonitor()
                    self.refreshStatusBarIcon()
                    self.rebuildMenus()
                    self.setTransientFeedback(
                        self.isEnglish
                            ? "🔴 Recording macro… (click menu bar to stop & save)"
                            : "🔴 录制宏中…（可在顶部菜单栏点击「停止并保存宏」）",
                        autoCollapseAfter: 4.0
                    )
                } else if code == 404 || code == 501 {
                    self.isRecordingMacro = false
                    self.refreshStatusBarIcon()
                    self.rebuildMenus()
                    self.setTransientFeedback(
                        self.isEnglish
                            ? "Macro recorder endpoint unavailable (HTTP \(code))"
                            : "宏录制接口暂未启用 (HTTP \(code))",
                        autoCollapseAfter: 3.5
                    )
                } else {
                    self.isRecordingMacro = false
                    self.refreshStatusBarIcon()
                    self.rebuildMenus()
                    let errMsg = (json?["error"] as? String) ?? "HTTP \(code)"
                    self.setTransientFeedback(
                        self.isEnglish ? "Recorder start rejected: \(errMsg)" : "无法开始录制宏：\(errMsg)",
                        autoCollapseAfter: 3.5
                    )
                }
            }
        }.resume()
    }

    private func stopAndSaveMacroRecording() {
        isRecorderBusy = true
        stopMacroEventMonitor(flushPending: true)
        rebuildMenus()

        let endpoint = supervisor.baseURL.appendingPathComponent("api/recorder/stop")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 5.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "save": true,
            "language": currentLanguage
        ])

        macroEventSerialQueue.async { [weak self] in
            guard self != nil else { return }
            loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
                guard let self = self else { return }
                DispatchQueue.main.async {
                    self.isRecorderBusy = false
                    self.isRecordingMacro = false
                    self.refreshStatusBarIcon()
                    self.rebuildMenus()

                    if let err = err {
                        self.setTransientFeedback(
                            self.isEnglish ? "Stop recorder failed: \(err.localizedDescription)" : "停止录制失败：\(err.localizedDescription)",
                            autoCollapseAfter: 3.5
                        )
                        return
                    }
                    let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                    let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                    if (200..<300).contains(code) {
                        let isEmpty = (json?["empty"] as? Bool) == true || (json?["saved"] as? Bool) == false
                        if isEmpty {
                            let msg = ((json?["message"] as? String) ?? "")
                                .trimmingCharacters(in: .whitespacesAndNewlines)
                            self.setTransientFeedback(
                                msg.isEmpty
                                    ? (self.isEnglish ? "No steps recorded; cancelled saving empty macro" : "未录到任何操作步骤，已取消保存")
                                    : msg,
                                autoCollapseAfter: 3.5
                            )
                            return
                        }
                        let macroObj = json?["macro"] as? [String: Any]
                        let macroName = ((macroObj?["name"] as? String) ?? (json?["name"] as? String) ?? "")
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                        let msg: String
                        if macroName.isEmpty {
                            msg = self.isEnglish ? "✅ Macro stopped and saved" : "✅ 宏录制已停止并保存"
                        } else {
                            msg = self.isEnglish ? "✅ Saved macro: \(macroName)" : "✅ 已保存宏：\(macroName)"
                        }
                        self.setTransientFeedback(msg, autoCollapseAfter: 3.5)
                    } else if code == 400 {
                        let errMsg = ((json?["error"] as? String) ?? (json?["message"] as? String) ?? "")
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                        self.setTransientFeedback(
                            errMsg.isEmpty
                                ? (self.isEnglish ? "No desktop steps recorded; cancelled saving" : "未录到任何操作步骤，请先在桌面点击或输入后再停止保存")
                                : errMsg,
                            autoCollapseAfter: 4.5
                        )
                    } else if code == 404 || code == 501 {
                        self.setTransientFeedback(
                            self.isEnglish
                                ? "Macro recorder endpoint unavailable (HTTP \(code))"
                                : "宏录制接口暂未启用 (HTTP \(code))",
                            autoCollapseAfter: 3.5
                        )
                    } else {
                        let errMsg = (json?["error"] as? String) ?? "HTTP \(code)"
                        self.setTransientFeedback(
                            self.isEnglish ? "Stop recorder error: \(errMsg)" : "停止并保存宏失败：\(errMsg)",
                            autoCollapseAfter: 3.5
                        )
                    }
                }
            }.resume()
        }
    }

    @objc private func cycleMode() {
        if isAskMode {
            isAskMode = false
            currentMode = "drive"
            refreshModeButton()
            refreshLocalizedUI()
            sendJSON(["type": "settings.update", "data": ["mode": "drive"]])
            setTransientFeedback(
                isEnglish ? "Mode: Drive (live desktop control)" : "已切换为「操控桌面」：允许实时操作桌面",
                autoCollapseAfter: 3.5
            )
            return
        }
        let order = ["drive", "guide", "dry-run", "ask"]
        let next = order[((order.firstIndex(of: currentMode) ?? 0) + 1) % order.count]
        if next == "ask" {
            isAskMode = true
            refreshModeButton()
            refreshLocalizedUI()
            setTransientFeedback(
                isEnglish ? "Mode: Ask Screen (read-only Q&A)" : "已切换为「只读问屏」：仅回答当前屏幕内容，不操作桌面",
                autoCollapseAfter: 3.5
            )
            return
        }
        isAskMode = false
        currentMode = next
        refreshModeButton()
        refreshLocalizedUI()
        sendJSON(["type": "settings.update", "data": ["mode": next]])
        let msg = next == "guide"
            ? (isEnglish ? "Mode: Guide (annotations only)" : "已切换为「仅引导」：只在屏幕画图标注，不操控键鼠")
            : next == "dry-run"
                ? (isEnglish ? "Mode: Dry-Run (visual preview only)" : "已切换为「演练预览」：仅标注计划位置，不实际点击")
                : (isEnglish ? "Mode: Drive (live desktop control)" : "已切换为「操控桌面」：允许实时操作桌面")
        setTransientFeedback(msg, autoCollapseAfter: 3.5)
    }

    @objc private func handleActionButton() {
        if isWorking {
            emergencyStop()
        } else {
            submitPrompt()
        }
    }

    @objc private func toggleComposer() {
        let target = activeTargetScreen()
        if composerPanel.isVisible && (composerPanel.isKeyWindow || NSApp.isActive) {
            if let currentScreen = composerPanel.screen, currentScreen != target {
                activateAndFocusInput(repositionToActiveScreen: true)
            } else {
                clipboardHintKind = nil
                clipboardHintText = nil
                composerPanel.orderOut(nil)
                yieldFocusToPreviousApp()
                refreshLiveStepPill()
            }
        } else {
            activateAndFocusInput(repositionToActiveScreen: true)
        }
    }

    @objc private func openWebConsole() {
        openWebConsoleURL(fragment: nil)
    }

    @objc private func openWebConsoleMemory() {
        openWebConsoleURL(fragment: "memory")
    }

    @objc private func openWebConsolePacks() {
        openWebConsoleURL(fragment: "packs")
    }

    @objc private func openWebConsoleMacros() {
        openWebConsoleURL(fragment: "macros")
    }

    @objc private func openWebConsoleHistory() {
        openWebConsoleURL(fragment: "history")
    }

    @objc private func openWebConsoleBenchmark() {
        openWebConsoleURL(fragment: "benchmark")
    }

    private func openWebConsoleURL(fragment: String?) {
        var raw = "http://127.0.0.1:\(supervisor.port)/?lang=\(currentLanguage)"
        if let fragment = fragment, !fragment.isEmpty {
            raw += "#\(fragment)"
        }
        if let url = URL(string: raw) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func toggleLiveCompanionAction() {
        guard !isLiveTransitioning else { return }
        if isLiveCompanionActive {
            stopLiveCompanion(sendStopRequest: true)
        } else {
            startLiveCompanion()
        }
    }

    @objc private func bargeInLiveAction() {
        bargeInLiveCompanion()
    }

    @objc private func toggleLiveMicAction() {
        guard isLiveCompanionActive else { return }
        toggleVoice()
    }

    private func voiceAudioStopPayload(_ binding: LiveAudioSessionBinding?) -> [String: Any] {
        guard let binding = binding else { return [:] }
        return [
            "serverInstanceId": binding.serverInstanceId,
            "sessionGeneration": binding.sessionGeneration
        ]
    }

    private func postLiveMicState(enabled: Bool, binding: LiveAudioSessionBinding? = nil) {
        guard case .running = supervisor.state else { return }
        let endpoint = supervisor.baseURL.appendingPathComponent("api/live/mic")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 3.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = ["enabled": enabled]
        if let binding = binding {
            body["serverInstanceId"] = binding.serverInstanceId
            body["sessionGeneration"] = binding.sessionGeneration
        } else if let instanceId = liveStatusOrder.activeInstanceId,
                  let generation = liveStatusOrder.activeGeneration {
            body["serverInstanceId"] = instanceId
            body["sessionGeneration"] = generation
        }
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        loopbackURLSession.dataTask(with: req) { _, _, _ in }.resume()
    }

    @objc private func stopLiveFromBannerAction() {
        stopLiveCompanion(sendStopRequest: true)
    }

    private static func mapCatalogSpecToLiveProvider(_ spec: String) -> String? {
        let lower = spec.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower == "gemini-live" || lower == "qwen-omni-realtime" || lower == "openai-realtime" {
            return lower
        }
        if lower.hasPrefix("gemini:") || lower.hasPrefix("google:") || lower.contains("gemini") {
            return "gemini-live"
        }
        if lower.hasPrefix("qwen:") || lower.hasPrefix("dashscope:") || lower.contains("qwen") {
            return "qwen-omni-realtime"
        }
        if lower.hasPrefix("openai:") || lower.contains("gpt-realtime") || lower.contains("openai") {
            return "openai-realtime"
        }
        return nil
    }

    private func resolvedReadyLiveProviderSpec() -> String? {
        if let mappedActive = Self.mapCatalogSpecToLiveProvider(activeProvider) {
            if let catalog = providerCatalog,
               let activeItem = catalog.models.first(where: { $0.spec == activeProvider }),
               activeItem.configured == false {
                // Active provider has no configured key yet; fall through to check other configured live providers
            } else {
                return mappedActive
            }
        }
        if let catalog = providerCatalog {
            for item in catalog.models where (item.configured ?? false) {
                if let mapped = Self.mapCatalogSpecToLiveProvider(item.spec) {
                    return mapped
                }
            }
        }
        return nil
    }

    private func startLivePulseTimer() {
        livePulseTimer?.invalidate()
        livePulsePhase = 0
        livePulseTimer = Timer.scheduledTimer(withTimeInterval: 0.14, repeats: true) { [weak self] _ in
            guard let self = self, self.isLiveCompanionActive else { return }
            self.livePulsePhase = (self.livePulsePhase + 1) % 12
            self.refreshStatusBarIcon()
            self.refreshLiveBannerAppearance()
            self.liveCompanionIslandPanel?.refreshAppearance(pulsePhase: self.livePulsePhase)
        }
    }

    private func stopLivePulseTimer() {
        livePulseTimer?.invalidate()
        livePulseTimer = nil
        livePulsePhase = 0
    }

    private func showLiveConfigAlert(title: String, message: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: isEnglish ? "Open Web Settings" : "前往 Web 设置")
        alert.addButton(withTitle: isEnglish ? "OK" : "知道了")
        if alert.runModal() == .alertFirstButtonReturn {
            openWebConsoleURL(fragment: nil)
        }
    }

    private func compactLiveStatusText(_ raw: String, limit: Int = 240) -> String {
        let cleaned = raw
            .components(separatedBy: .controlCharacters)
            .joined(separator: " ")
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        guard cleaned.count > limit else { return cleaned }
        return String(cleaned.prefix(max(0, limit - 1))) + "…"
    }

    private func formattedLiveErrorLine() -> String {
        guard !liveLastError.isEmpty else { return "" }
        var parts: [String] = []
        if !liveLastErrorCode.isEmpty { parts.append(liveLastErrorCode) }
        if !liveLastErrorMeta.isEmpty { parts.append(liveLastErrorMeta) }
        let prefix = isEnglish ? "Live error" : "实时陪伴异常"
        let suffix = parts.isEmpty ? "" : " · " + parts.joined(separator: " · ")
        return "\(prefix)\(suffix): \(compactLiveStatusText(liveLastError, limit: 180))"
    }

    @discardableResult
    private func applyLiveStatusPayload(_ payload: [String: Any], forceInactive: Bool = false) -> Bool {
        let rawState = ((payload["state"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let rawActive = forceInactive ? false : (payload["active"] as? Bool ?? false)
        let uiActive = rawActive && rawState != "error"
        let payloadInstanceRaw = (payload["serverInstanceId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let payloadInstance = (payloadInstanceRaw?.isEmpty == false) ? payloadInstanceRaw : nil
        let payloadStartedAt = (payload["serverStartedAt"] as? NSNumber)?.int64Value
        let payloadGeneration = (payload["sessionGeneration"] as? NSNumber)?.intValue
        let payloadRevision = (payload["statusRevision"] as? NSNumber)?.intValue
        guard liveStatusOrder.accept(
            instanceId: payloadInstance,
            instanceStartedAt: payloadStartedAt,
            generation: payloadGeneration,
            revision: payloadRevision,
            active: rawActive
        ) else {
            return false
        }
        liveConnectionState = rawState.isEmpty ? (uiActive ? "connected" : "idle") : rawState

        // Stop the old tap even when the replacement session is also active.
        // Its capture-time binding must never be rebound to the new session.
        if let binding = activeVoiceBinding,
           !liveStatusOrder.acceptsAudioBinding(
               binding, isLiveActive: uiActive, liveConnectionState: liveConnectionState
           ) {
            _ = voice.stop()
            activeVoiceBinding = nil
            isListening = false
            userActivatedVoiceInSession = false
            refreshVoiceButton()
        }
        let resumeMicWithLiveBinding = uiActive && isListening && activeVoiceBinding == nil
        if resumeMicWithLiveBinding {
            _ = voice.stop()
        }

        if let modelStr = payload["model"] as? String,
           !modelStr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            liveActiveModelLabel = cleanDisplayModelName(modelStr)
        }

        let err = ((payload["lastError"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if err.isEmpty {
            liveLastError = ""
            liveLastErrorCode = ""
            liveLastErrorMeta = ""
        } else {
            liveLastError = compactLiveStatusText(err, limit: 480)
            liveLastErrorCode = ((payload["lastErrorCode"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            var meta: [String] = []
            if let p = payload["lastErrorProvider"] as? String,
               !p.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                meta.append(p.trimmingCharacters(in: .whitespacesAndNewlines))
            }
            if let m = payload["lastErrorModel"] as? String,
               !m.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                meta.append(cleanDisplayModelName(m))
            }
            if let a = payload["lastErrorAttempt"] as? NSNumber {
                meta.append(isEnglish ? "Attempt \(a.intValue)" : "尝试 \(a.intValue)")
            }
            liveLastErrorMeta = meta.joined(separator: " · ")
        }

        if uiActive {
            if !isLiveCompanionActive {
                isLiveCompanionActive = true
                startLivePulseTimer()
            }
            if resumeMicWithLiveBinding && liveConnectionState == "connected" {
                startListeningVoice()
            }
            isLiveTransitioning = false
            liveIslandPreviewText = ""
            liveIslandSpeaking = false
            refreshStatusBarIcon()
            refreshOrbState()
            refreshLiveBannerAppearance()
            layoutComposer(animated: true)
            refreshLiveCompanionIsland()
            rebuildMenus()
        } else {
            if isLiveCompanionActive {
                isLiveCompanionActive = false
                stopLivePulseTimer()
                voice.stopPlayback(reason: "live.ended")
                if isListening || voice.isActivelyCapturing {
                    _ = voice.stop()
                    isListening = false
                    activeVoiceBinding = nil
                    userActivatedVoiceInSession = false
                    refreshVoiceButton()
                }
            }
            isLiveTransitioning = false
            liveIslandPreviewText = ""
            liveIslandSpeaking = false
            refreshStatusBarIcon()
            refreshOrbState()
            refreshLiveStepPill()
            refreshLiveBannerAppearance()
            layoutComposer(animated: true)
            refreshLiveCompanionIsland()
            rebuildMenus()
        }
        return true
    }

    private func fetchLiveStatus() {
        guard case .running = supervisor.state else { return }
        let generation = liveRequestGeneration
        let endpoint = supervisor.baseURL.appendingPathComponent("api/live/status")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "GET"
        req.timeoutInterval = 3.0
        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, _ in
            guard let self = self,
                  (resp as? HTTPURLResponse)?.statusCode == 200,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
            DispatchQueue.main.async {
                guard self.liveRequestGeneration == generation else { return }
                self.applyLiveStatusPayload(json)
            }
        }.resume()
    }

    private func scheduleLiveStatusRefresh(after seconds: TimeInterval) {
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
            self?.fetchLiveStatus()
        }
    }

    private func startLiveCompanion() {
        guard !isLiveTransitioning else { return }
        guard case .running = supervisor.state else {
            showLiveConfigAlert(
                title: isEnglish ? "Local Service Not Running" : "本地服务未运行",
                message: isEnglish
                    ? "Start the local OpenDive service first, then configure your Live Companion model and key in Web Settings."
                    : "请先启动 OpenDive 本地服务，并在 Web 设置中配置实时陪伴模型与访问密钥。"
            )
            return
        }

        liveStatusOrder.clearStopBarrier()
        liveRequestGeneration += 1
        let requestGeneration = liveRequestGeneration
        let snapshotsAtRequest = liveStatusOrder.acceptedSnapshots
        // Preserve an explicitly enabled mic, but retire ordinary capture before
        // Live starts. It resumes with an authoritative Live binding on ready.
        if isListening || voice.isActivelyCapturing {
            _ = voice.stop()
            activeVoiceBinding = nil
        }
        liveLastError = ""
        liveLastErrorCode = ""
        liveLastErrorMeta = ""
        liveConnectionState = "connecting"
        isLiveTransitioning = true
        isLiveCompanionActive = true
        liveIslandPreviewText = ""
        liveIslandSpeaking = false
        startLivePulseTimer()
        refreshStatusBarIcon()
        refreshOrbState()
        refreshLiveBannerAppearance()
        layoutComposer(animated: true)
        refreshLiveCompanionIsland()
        rebuildMenus()

        let endpoint = supervisor.baseURL.appendingPathComponent("api/live/start")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 6.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")

        var payload: [String: Any] = [
            "language": currentLanguage,
            "manualStart": true,
            "micEnabled": isListening
        ]
        if let readyProvider = resolvedReadyLiveProviderSpec(), !readyProvider.isEmpty {
            payload["provider"] = readyProvider
            payload["liveProvider"] = readyProvider
        }
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)

        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                guard self.liveRequestGeneration == requestGeneration else { return }
                self.isLiveTransitioning = false

                if let err = err {
                    guard self.liveStatusOrder.acceptedSnapshots == snapshotsAtRequest else { return }
                    self.isLiveCompanionActive = false
                    self.liveConnectionState = "error"
                    self.liveLastError = self.compactLiveStatusText(err.localizedDescription)
                    self.liveLastErrorCode = ""
                    self.liveLastErrorMeta = ""
                    self.stopLivePulseTimer()
                    self.refreshStatusBarIcon()
                    self.refreshOrbState()
                    self.refreshLiveStepPill()
                    self.refreshLiveBannerAppearance()
                    self.layoutComposer(animated: true)
                    self.refreshLiveCompanionIsland()
                    self.rebuildMenus()
                    self.showLiveConfigAlert(
                        title: self.isEnglish ? "Unable to Start Live Companion" : "无法开启 Live 实时陪伴",
                        message: self.isEnglish
                            ? "Failed to reach local Live service (\(err.localizedDescription)). Please check your local server and Web Settings."
                            : "连接本地 Live 服务失败（\(err.localizedDescription)），请检查本地服务状态并前往 Web 设置确认配置。"
                    )
                    self.fetchLiveStatus()
                    return
                }

                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                let okFlag = json?["ok"] as? Bool
                let errMsg = ((json?["error"] as? String) ?? (json?["message"] as? String) ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)

                if (200..<300).contains(code) && okFlag != false {
                    if let statusPayload = json?["status"] as? [String: Any] {
                        self.applyLiveStatusPayload(statusPayload)
                    } else {
                        self.liveConnectionState = "connecting"
                        self.isLiveCompanionActive = true
                        self.startLivePulseTimer()
                        self.refreshStatusBarIcon()
                        self.refreshOrbState()
                        self.refreshLiveBannerAppearance()
                        self.layoutComposer(animated: true)
                        self.refreshLiveCompanionIsland()
                        self.rebuildMenus()
                        self.fetchLiveStatus()
                    }
                    self.scheduleLiveStatusRefresh(after: 0.5)
                } else {
                    if let statusPayload = json?["status"] as? [String: Any] {
                        guard self.applyLiveStatusPayload(statusPayload, forceInactive: true) else { return }
                    } else {
                        guard self.liveStatusOrder.acceptedSnapshots == snapshotsAtRequest else { return }
                        self.isLiveCompanionActive = false
                        self.stopLivePulseTimer()
                        self.liveConnectionState = "error"
                        self.liveLastError = self.compactLiveStatusText(
                            errMsg.isEmpty ? "HTTP \(code)" : errMsg
                        )
                        self.liveLastErrorCode = ""
                        self.liveLastErrorMeta = ""
                        self.refreshStatusBarIcon()
                        self.refreshOrbState()
                        self.refreshLiveStepPill()
                        self.refreshLiveBannerAppearance()
                        self.layoutComposer(animated: true)
                        self.refreshLiveCompanionIsland()
                        self.rebuildMenus()
                    }

                    let title = self.isEnglish
                        ? "Live Companion Needs Configuration"
                        : "请先在 Web 设置配置 Live 实时陪伴"
                    let defaultDetail = (code == 404 || code == 501)
                        ? (self.isEnglish
                            ? "Live Companion endpoint is not enabled or no supported Live model key is configured yet (HTTP \(code))."
                            : "后端实时陪伴服务暂未就绪，或尚未配置对应的服务商密钥（HTTP \(code)）。")
                        : (self.isEnglish
                            ? "Live Companion could not start (HTTP \(code)). Please configure a supported Live Companion model and key in Web Settings."
                            : "Live 实时陪伴未能启动（HTTP \(code)），请前往 Web 设置配置实时陪伴模型与访问密钥。")
                    let effectiveError = errMsg.isEmpty ? self.liveLastError : errMsg
                    let detail = effectiveError.isEmpty ? defaultDetail : "\(defaultDetail)\n\n\(effectiveError)"
                    self.showLiveConfigAlert(title: title, message: detail)
                }
            }
        }.resume()
    }

    private func bargeInLiveCompanion() {
        voice.stopPlayback()
        liveIslandSpeaking = false
        liveIslandPreviewText = isEnglish ? "Interrupted" : "已打断当前回复"
        refreshLiveBannerAppearance()
        refreshLiveCompanionIsland()
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
            guard let self = self, self.isLiveCompanionActive else { return }
            if self.liveIslandPreviewText == "Interrupted" || self.liveIslandPreviewText == "已打断当前回复" {
                self.liveIslandPreviewText = ""
                self.refreshLiveBannerAppearance()
                self.refreshLiveCompanionIsland()
            }
        }
        guard case .running = supervisor.state else { return }
        let endpoint = supervisor.baseURL.appendingPathComponent("api/live/barge-in")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 3.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "language": currentLanguage
        ])
        loopbackURLSession.dataTask(with: req) { [weak self] _, resp, _ in
            guard let self = self else { return }
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if code == 404 || code == 501 {
                DispatchQueue.main.async {
                    self.setTransientFeedback(
                        self.isEnglish ? "Local audio interrupted (backend interrupt endpoint unavailable)" : "已中断本地播报（后端打断接口暂未启用）",
                        autoCollapseAfter: 2.5
                    )
                }
            }
        }.resume()
    }

    private func stopLiveCompanion(sendStopRequest: Bool, clearError: Bool = true) {
        liveStatusOrder.beginStop()
        liveRequestGeneration += 1
        let stopRequestGeneration = liveRequestGeneration
        if clearError {
            liveConnectionState = "idle"
            liveLastError = ""
            liveLastErrorCode = ""
            liveLastErrorMeta = ""
        }
        let wasActive = isLiveCompanionActive
        isLiveCompanionActive = false
        isLiveTransitioning = false
        liveIslandPreviewText = ""
        liveIslandSpeaking = false
        stopLivePulseTimer()

        voice.stopPlayback()
        if isListening || voice.isActivelyCapturing {
            _ = voice.stop()
            isListening = false
            activeVoiceBinding = nil
            userActivatedVoiceInSession = false
            refreshVoiceButton()
        }

        refreshStatusBarIcon()
        refreshOrbState()
        refreshLiveStepPill()
        refreshLiveCompanionIsland()
        layoutComposer(animated: true)
        rebuildMenus()

        if wasActive {
            setTransientFeedback(
                isEnglish ? "Live Companion stopped" : "Live 实时陪伴已停止",
                autoCollapseAfter: 2.5
            )
        }

        guard sendStopRequest else {
            liveStatusOrder.clearStopBarrier()
            return
        }
        let endpoint = supervisor.baseURL.appendingPathComponent("api/live/stop")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 3.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "language": currentLanguage
        ])
        loopbackURLSession.dataTask(with: req) { [weak self] data, _, _ in
            guard let self = self else { return }
            let json = data.flatMap {
                try? JSONSerialization.jsonObject(with: $0) as? [String: Any]
            }
            DispatchQueue.main.async {
                guard self.liveRequestGeneration == stopRequestGeneration else { return }
                if let statusPayload = json?["status"] as? [String: Any] {
                    _ = self.applyLiveStatusPayload(statusPayload, forceInactive: true)
                }
                if self.liveStatusOrder.hasStopBarrier {
                    self.liveStatusOrder.clearStopBarrier()
                }
                self.fetchLiveStatus()
            }
        }.resume()
    }

    @objc private func restartLocalService() {
        supervisor.restart()
    }

    @objc private func startLocalService() {
        supervisor.start()
    }

    @objc private func stopLocalService() {
        supervisor.stop()
    }

    @objc private func openPermissionFromMenu(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String,
              let key = MacPermissionKey(rawValue: raw) else { return }
        permSnapshot.openSettings(for: key) { [weak self] in
            self?.refreshPermissions(postToServer: true)
        }
    }

    @objc private func openMissingCriticalPermission() {
        let target = firstMissingCritical ?? .screenRecording
        permSnapshot.openSettings(for: target) { [weak self] in
            self?.refreshPermissions(postToServer: true)
        }
    }

    @objc private func recheckPermissionsAction() {
        refreshPermissions(postToServer: true)
    }

    @objc private func toggleLaunchAtLogin() {
        _ = LaunchAgentManager.toggle(repoRoot: supervisor.discoveredRoot)
        rebuildMenus()
    }

    @objc private func clearAnnotations() {
        hasAnnotations = false
        locallyDismissedAnnotationIds.removeAll()
        overlayView.clearStrokes()
        clearAllAnnotationCards(animated: true)
        layoutComposer(animated: true)
        if isConnected {
            sendJSON(["type": "annotations.clear", "data": [:]])
        }
    }

    @objc private func emergencyStop() {
        if isLiveCompanionActive {
            stopLiveCompanion(sendStopRequest: true)
        }
        userActivatedVoiceInSession = false
        voiceTriggeredInCurrentDraft = false
        if isListening || voice.isActivelyCapturing {
            _ = voice.stop()
            isListening = false
            refreshStatusBarIcon()
            refreshVoiceButton()
        }
        voice.stopPlayback()
        // Optimistically reset stuck states immediately even when disconnected
        isWorking = false
        isPaused = false
        currentStepIndex = nil
        currentMaxSteps = nil
        currentStepAction = ""
        dismissAllConfirmUI(animated: true)
        agentCursorPanel?.hide(animated: true)
        hasAnnotations = false
        locallyDismissedAnnotationIds.removeAll()
        overlayView.clearStrokes()
        clearAllAnnotationCards(animated: true)
        refreshOrbState()
        refreshActionButton()
        refreshLiveStepPill()
        layoutComposer(animated: true)
        if isConnected {
            sendJSON(["type": "computer.input.nack", "data": ["scope": "stop_button", "reason": isEnglish ? "Stopped by user" : "用户手动停止"]])
        } else {
            setTransientFeedback(isEnglish ? "Stopped (offline)" : "已停止（本地复位）", autoCollapseAfter: 2.0)
        }
    }

    // MARK: - 执行态迷你胶囊 / Ask 问屏 / 新手引导 / 检查更新

    private func ingestStepMetadata(fromLabel raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let regex = try? NSRegularExpression(pattern: "(?:Turn|Step|步骤|第)\\s*(\\d+)\\s*/\\s*(\\d+)", options: [.caseInsensitive]) {
            let nsRange = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
            if let match = regex.firstMatch(in: trimmed, range: nsRange),
               let r1 = Range(match.range(at: 1), in: trimmed),
               let r2 = Range(match.range(at: 2), in: trimmed),
               let s = Int(trimmed[r1]),
               let m = Int(trimmed[r2]) {
                currentStepIndex = s
                currentMaxSteps = m
            }
        }
    }

    private func formattedLiveStepText() -> String {
        var parts: [String] = []
        if isPaused {
            parts.append(isEnglish ? "Paused" : "已暂停")
        }
        if let s = currentStepIndex, let m = currentMaxSteps, m > 0 {
            parts.append(isEnglish ? "Step \(s)/\(m)" : "步骤 \(s)/\(m)")
        } else if let s = currentStepIndex {
            parts.append(isEnglish ? "Step \(s)" : "步骤 \(s)")
        }
        let action = currentStepAction.trimmingCharacters(in: .whitespacesAndNewlines)
        if !action.isEmpty {
            parts.append(action)
        } else if let fb = feedbackText?.trimmingCharacters(in: .whitespacesAndNewlines), !fb.isEmpty {
            parts.append(compactCapsuleText(fb))
        } else if parts.isEmpty {
            parts.append(isEnglish ? "Working…" : "正在执行任务…")
        }
        return parts.joined(separator: " · ")
    }

    private func currentLiveMood() -> LiveGradientOrbView.Mood {
        if isWorking || isPaused {
            return .executing
        }
        if liveIslandSpeaking {
            return .speaking
        }
        if isListening {
            return .listening
        }
        return .watching
    }

    private func refreshLiveBannerAppearance() {
        let mood = currentLiveMood()
        liveOrbView?.update(mood: mood, pulsePhase: livePulsePhase)

        let modelPrefix = liveActiveModelLabel.isEmpty
            ? (isEnglish ? "Live" : "实时陪伴")
            : liveActiveModelLabel
        if !liveLastError.isEmpty {
            liveStatusLabel?.stringValue = "\(modelPrefix) · \(compactLiveStatusText(liveLastError, limit: 52))"
        } else if !liveIslandPreviewText.isEmpty {
            let clipped = liveIslandPreviewText.count > 38
                ? String(liveIslandPreviewText.prefix(37)) + "…"
                : liveIslandPreviewText
            liveStatusLabel?.stringValue = "\(modelPrefix) · \(clipped)"
        } else {
            let stateHint: String
            if liveConnectionState == "connecting" {
                stateHint = isEnglish ? "Connecting…" : "连接中…"
            } else {
                switch mood {
                case .executing:
                    stateHint = isEnglish ? "Executing" : "执行中"
                case .speaking:
                    stateHint = isEnglish ? "Speaking" : "回复中"
                case .listening:
                    stateHint = isEnglish ? "Listening" : "聆听中"
                case .watching:
                    stateHint = isEnglish ? "Watching" : "看屏中"
                }
            }
            liveStatusLabel?.stringValue = "\(modelPrefix) · \(stateHint)"
        }

        if isListening {
            let p = themePalette
            liveMicButton?.restBackgroundColor = NSColor(srgbRed: 0.06, green: 0.73, blue: 0.51, alpha: p.isDark ? 0.22 : 0.14)
            liveMicButton?.hoverBackgroundColor = NSColor(srgbRed: 0.06, green: 0.73, blue: 0.51, alpha: p.isDark ? 0.36 : 0.24)
            liveMicButton?.restBorderColor = p.successText.withAlphaComponent(0.45)
            liveMicButton?.hoverBorderColor = p.successText.withAlphaComponent(0.68)
            liveMicButton?.setSymbolAndTitle(
                "mic.fill",
                title: isEnglish ? "Live" : "聆听中",
                pointSize: 10.5,
                weight: .semibold,
                tint: p.successText
            )
            liveMicButton?.toolTip = isEnglish ? "Mute microphone" : "点击闭麦"
        } else {
            let p = themePalette
            liveMicButton?.restBackgroundColor = p.subtleBG
            liveMicButton?.hoverBackgroundColor = p.subtleHoverBG
            liveMicButton?.restBorderColor = p.subtleBorder
            liveMicButton?.hoverBorderColor = p.accentColor.withAlphaComponent(0.35)
            liveMicButton?.setSymbolAndTitle(
                "mic.slash.fill",
                title: isEnglish ? "Mic" : "开麦",
                pointSize: 10.5,
                weight: .medium,
                tint: p.secondaryText
            )
            liveMicButton?.toolTip = isEnglish ? "Enable microphone in Live mode" : "手动开启麦克风"
        }
        liveBargeInButton?.toolTip = isEnglish ? "Interrupt Live reply" : "打断当前回复"
        liveBargeInButton?.updateAppearance()
        liveStopButton?.toolTip = isEnglish ? "End Live Companion (Esc × 2)" : "结束实时陪伴 (Esc × 2)"
        liveStopButton?.updateAppearance()
    }

    private func refreshLiveCompanionIsland() {
        guard liveCompanionIslandPanel != nil else { return }
        let composerVisible = (composerPanel != nil && composerPanel.isVisible)
        if isLiveCompanionActive && !composerVisible {
            let targetScreen = activeTargetScreen()
            let mood: LiveCompanionIslandPanel.IslandMood
            if isWorking || isPaused {
                mood = .executing
            } else if liveIslandSpeaking {
                mood = .speaking
            } else if isListening {
                mood = .listening
            } else {
                mood = .watching
            }
            let modelLabel = liveActiveModelLabel.isEmpty ? "Live" : liveActiveModelLabel
            let stateHint: String
            if liveConnectionState == "connecting" {
                stateHint = isEnglish ? "Connecting…" : "连接中…"
            } else if !liveLastError.isEmpty {
                stateHint = compactLiveStatusText(liveLastError, limit: 48)
            } else {
                switch mood {
                case .executing:
                    stateHint = isEnglish ? "Executing task" : "执行任务中"
                case .speaking:
                    stateHint = isEnglish ? "Speaking" : "回复中"
                case .listening:
                    stateHint = isEnglish ? "Listening" : "聆听中"
                case .watching:
                    stateHint = isEnglish ? "Watching screen" : "看屏中"
                }
            }
            let displayText = liveConnectionState == "connecting" || !liveLastError.isEmpty || liveIslandPreviewText.isEmpty
                ? "\(modelLabel) · \(stateHint)"
                : "\(modelLabel) · \(liveIslandPreviewText)"
            liveCompanionIslandPanel.update(
                text: displayText,
                mood: mood,
                micOn: isListening,
                isEnglish: isEnglish,
                pulsePhase: livePulsePhase,
                on: targetScreen
            )
            liveCompanionIslandPanel.presentIfNeeded(on: targetScreen)
        } else {
            liveCompanionIslandPanel.dismissAnimated()
        }
    }

    private func refreshLiveStepPill() {
        refreshLiveCompanionIsland()
        guard liveStepPillPanel != nil, composerPanel != nil else { return }
        let shouldShow = (isWorking || isPaused) && !composerPanel.isVisible
        if shouldShow {
            let targetScreen = activeTargetScreen()
            let displayText = formattedLiveStepText()
            liveStepPillPanel.update(
                stepText: displayText,
                paused: isPaused,
                isLive: false,
                isWorkingTask: true,
                isEnglish: isEnglish,
                on: targetScreen
            )
            liveStepPillPanel.presentIfNeeded(on: targetScreen)
        } else {
            liveStepPillPanel.dismissAnimated()
        }
    }

    private func togglePauseResumeSession() {
        let targetPaused = !isPaused
        let path = targetPaused ? "api/session/pause" : "api/session/resume"
        isPaused = targetPaused
        refreshLiveStepPill()

        let endpoint = supervisor.baseURL.appendingPathComponent(path)
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 3.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{}".utf8)

        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                guard err == nil,
                      let http = resp as? HTTPURLResponse,
                      (200..<300).contains(http.statusCode) else {
                    self.isPaused = !targetPaused
                    self.refreshLiveStepPill()
                    self.setTransientFeedback(
                        self.isEnglish ? "Pause/Resume endpoint unavailable" : "暂停/继续接口暂未响应",
                        autoCollapseAfter: 2.5
                    )
                    return
                }
                if let data = data,
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let serverPaused = json["paused"] as? Bool {
                    self.isPaused = serverPaused
                }
                self.refreshLiveStepPill()
            }
        }.resume()
    }

    private func steerSession(_ instruction: String) {
        let cleaned = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        currentStepAction = compactCapsuleText(cleaned)
        refreshLiveStepPill()
        setTransientFeedback(
            isEnglish ? "Steering: \(cleaned)" : "已发送纠偏指令：\(cleaned)",
            autoCollapseAfter: 3.0
        )

        let endpoint = supervisor.baseURL.appendingPathComponent("api/session/steer")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 4.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "instruction": cleaned,
            "prompt": cleaned,
            "text": cleaned,
            "source": "text"
        ])

        loopbackURLSession.dataTask(with: req) { [weak self] _, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                if let err = err {
                    self.setTransientFeedback(
                        self.isEnglish ? "Steer failed: \(err.localizedDescription)" : "纠偏发送失败：\(err.localizedDescription)",
                        autoCollapseAfter: 3.0
                    )
                    return
                }
                if let http = resp as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                    self.setTransientFeedback(
                        self.isEnglish ? "Steer rejected (HTTP \(http.statusCode))" : "纠偏请求返回状态 \(http.statusCode)",
                        autoCollapseAfter: 3.0
                    )
                }
            }
        }.resume()
    }

    private func extractAskQuestion(from rawPrompt: String) -> String? {
        let trimmed = rawPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("/ask ") {
            let q = String(trimmed.dropFirst(5)).trimmingCharacters(in: .whitespacesAndNewlines)
            return q.isEmpty ? nil : q
        }
        if trimmed.hasPrefix("? ") {
            let q = String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespacesAndNewlines)
            return q.isEmpty ? nil : q
        }
        if trimmed.hasPrefix("？") {
            let q = String(trimmed.dropFirst(1)).trimmingCharacters(in: .whitespacesAndNewlines)
            return q.isEmpty ? nil : q
        }
        if trimmed.hasPrefix("问：") || trimmed.hasPrefix("问:") {
            let q = String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespacesAndNewlines)
            return q.isEmpty ? nil : q
        }
        if isAskMode {
            return trimmed
        }
        return nil
    }

    private func submitAskQuestion(
        _ question: String,
        conversationId: String? = nil,
        isFollowUp: Bool = false
    ) {
        let screen = composerPanel.isVisible ? (composerPanel.screen ?? activeTargetScreen()) : activeTargetScreen()
        let anchor: NSRect? = composerPanel.isVisible ? composerPanel.frame : nil
        askResultPanel.showLoading(
            question: question,
            anchorFrame: anchor,
            on: screen,
            isEnglish: isEnglish,
            isFollowUp: isFollowUp
        )
        setTransientFeedback(
            isEnglish
                ? (isFollowUp ? "Following up: \(question)" : "Asking screen: \(question)")
                : (isFollowUp ? "追问屏幕中：\(question)" : "只读问屏中：\(question)")
        )

        let endpoint = supervisor.baseURL.appendingPathComponent("api/ask")
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 45.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = [
            "question": question,
            "prompt": question,
            "language": currentLanguage
        ]
        if let cid = conversationId, !cid.isEmpty {
            body["conversationId"] = cid
        }
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)

        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                let targetScreen = self.composerPanel.isVisible ? (self.composerPanel.screen ?? self.activeTargetScreen()) : self.activeTargetScreen()
                let targetAnchor: NSRect? = self.composerPanel.isVisible ? self.composerPanel.frame : nil

                if let err = err {
                    let msg = self.isEnglish ? "Ask failed: \(err.localizedDescription)" : "问屏请求失败：\(err.localizedDescription)"
                    self.askResultPanel.showAnswer(
                        question: question,
                        answer: msg,
                        isError: true,
                        askId: nil,
                        conversationId: conversationId,
                        anchorFrame: targetAnchor,
                        on: targetScreen,
                        isEnglish: self.isEnglish
                    )
                    self.setTransientFeedback(msg, autoCollapseAfter: 3.5)
                    return
                }

                let statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
                let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                let rawError = (json?["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let respConversationId = ((json?["conversationId"] as? String) ?? conversationId)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let askId = ((json?["id"] as? String) ?? (json?["askId"] as? String) ?? respConversationId)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let answerText = ((json?["answer"] as? String)
                    ?? (json?["text"] as? String)
                    ?? (json?["reply"] as? String)
                    ?? (json?["result"] as? String)
                    ?? (json?["content"] as? String)
                    ?? (json?["message"] as? String)
                    ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

                if !(200..<300).contains(statusCode) || (answerText.isEmpty && rawError != nil) {
                    let errDesc = rawError ?? (self.isEnglish ? "Server returned HTTP \(statusCode)" : "服务端返回状态 \(statusCode)")
                    self.askResultPanel.showAnswer(
                        question: question,
                        answer: errDesc,
                        isError: true,
                        askId: askId,
                        conversationId: respConversationId,
                        anchorFrame: targetAnchor,
                        on: targetScreen,
                        isEnglish: self.isEnglish
                    )
                    self.setTransientFeedback(errDesc, autoCollapseAfter: 3.5)
                    return
                }

                let finalAnswer = answerText.isEmpty
                    ? (self.isEnglish ? "(No answer text returned)" : "（未返回有效文本内容）")
                    : answerText
                self.askResultPanel.showAnswer(
                    question: question,
                    answer: finalAnswer,
                    isError: false,
                    askId: askId,
                    conversationId: respConversationId,
                    anchorFrame: targetAnchor,
                    on: targetScreen,
                    isEnglish: self.isEnglish
                )
                self.setTransientFeedback(nil)
            }
        }.resume()
    }

    private func convertAskToAction(
        askId: String?,
        conversationId: String?,
        question: String?,
        answer: String?
    ) {
        askResultPanel.dismissAnimated()
        if isAskMode {
            isAskMode = false
            currentMode = "drive"
            refreshModeButton()
            refreshLocalizedUI()
            sendJSON(["type": "settings.update", "data": ["mode": "drive"]])
        }
        yieldFocusToPreviousApp()
        setTransientFeedback(
            isEnglish ? "Converting Ask into desktop action…" : "正在将问答转为桌面操控…",
            autoCollapseAfter: 3.0
        )

        let rawId = (askId?.isEmpty == false ? askId! : (conversationId?.isEmpty == false ? conversationId! : "latest"))
        let safeId = rawId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? "latest"
        let endpoint = supervisor.baseURL
            .appendingPathComponent("api")
            .appendingPathComponent("ask")
            .appendingPathComponent(safeId)
            .appendingPathComponent("to-action")

        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 15.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = ["language": currentLanguage]
        if let aid = askId, !aid.isEmpty { body["id"] = aid }
        if let cid = conversationId, !cid.isEmpty { body["conversationId"] = cid }
        if let q = question, !q.isEmpty { body["question"] = q }
        if let a = answer, !a.isEmpty { body["answer"] = a }
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)

        loopbackURLSession.dataTask(with: req) { [weak self] data, resp, err in
            guard let self = self else { return }
            DispatchQueue.main.async {
                if let err = err {
                    self.setTransientFeedback(
                        self.isEnglish ? "Run as Action failed: \(err.localizedDescription)" : "转为执行失败：\(err.localizedDescription)",
                        autoCollapseAfter: 3.5
                    )
                    return
                }
                let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
                let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                if (200..<300).contains(code) {
                    let resultObj = json?["result"] as? [String: Any]
                    let started = (resultObj?["started"] as? Bool)
                        ?? (json?["submitted"] as? Bool)
                        ?? (json?["started"] as? Bool)
                        ?? true
                    let actionPrompt = ((json?["prompt"] as? String)
                        ?? (json?["actionPrompt"] as? String)
                        ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !started && !actionPrompt.isEmpty {
                        self.dispatchAfterYieldingFocus { [weak self] in
                            self?.sendJSON(["type": "input.text.append", "data": ["text": actionPrompt, "source": "text"]])
                        }
                    }
                    self.setTransientFeedback(
                        self.isEnglish ? "Started action from Ask" : "已开始按问答内容执行操作",
                        autoCollapseAfter: 3.0
                    )
                } else if code == 404 || code == 501 {
                    self.setTransientFeedback(
                        self.isEnglish ? "Run as Action endpoint unavailable (HTTP \(code))" : "转为执行接口暂未启用 (HTTP \(code))",
                        autoCollapseAfter: 3.5
                    )
                } else {
                    let errMsg = (json?["error"] as? String) ?? "HTTP \(code)"
                    self.setTransientFeedback(
                        self.isEnglish ? "Run as Action rejected: \(errMsg)" : "转为执行失败：\(errMsg)",
                        autoCollapseAfter: 3.5
                    )
                }
            }
        }.resume()
    }

    private func syncOnboardingContext() {
        guard onboardingPanel != nil else { return }
        let count = providerCatalog?.totalModels ?? providerCatalog?.models.count ?? 0
        onboardingPanel.updateContext(
            permissions: permSnapshot,
            modelCount: count,
            activeModel: shortModelName(currentActiveModelSpec()),
            isEnglish: isEnglish
        )
    }

    private func presentOnboarding(resetToFirstStep: Bool) {
        guard onboardingPanel != nil else { return }
        let count = providerCatalog?.totalModels ?? providerCatalog?.models.count ?? 0
        onboardingPanel.present(
            resetToFirstStep: resetToFirstStep,
            permissions: permSnapshot,
            modelCount: count,
            activeModel: shortModelName(currentActiveModelSpec()),
            isEnglish: isEnglish,
            on: activeTargetScreen()
        )
    }

    private func openModelSettingsFromOnboarding(anchorView: NSView) {
        if let catalog = providerCatalog, !catalog.models.isEmpty {
            let menu = NSMenu()
            menu.delegate = self
            populateModelSubmenu(menu)
            menu.popUp(positioning: nil, at: NSPoint(x: 0, y: anchorView.bounds.height + 4), in: anchorView)
        } else {
            onboardingPanel.dismissAnimated(markCompleted: false)
            openWebConsole()
        }
    }

    private func runDemoAnnotation() {
        let targetScreen = currentTargetScreen()
        let sw = Double(targetScreen.frame.width)
        let sh = Double(targetScreen.frame.height)
        let cx = round(sw * 0.5)
        let cy = round(sh * 0.42)
        let rx = 120.0
        let ry = 46.0
        var circlePts: [String] = []
        for i in 0...16 {
            let theta = Double(i) * (Double.pi * 2.0 / 16.0)
            let px = Int(round(cx + cos(theta) * rx))
            let py = Int(round(cy + sin(theta) * ry))
            circlePts.append("\(px),\(py)")
        }
        let penCmd = "pen1 @4 #38bdf8 4 " + circlePts.joined(separator: " ")
        let labelText = isEnglish
            ? "✨ OpenDive InkWash ready! Click × or press Esc to clear."
            : "✨ OpenDive 水墨标注已就绪！点击 × 或按 Esc 清除"
        let textCmd = "text1 #38bdf8 15 \(Int(cx - 140)),\(Int(cy + ry + 18)):\(labelText)"

        if isConnected {
            let endpoint = supervisor.baseURL.appendingPathComponent("api/dsl")
            var req = URLRequest(url: endpoint)
            req.httpMethod = "POST"
            req.timeoutInterval = 3.0
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: ["lines": [penCmd, textCmd]])
            loopbackURLSession.dataTask(with: req) { [weak self] _, resp, err in
                guard let self = self else { return }
                DispatchQueue.main.async {
                    if err == nil, let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                        self.setTransientFeedback(
                            self.isEnglish ? "Demo annotation active · Press Esc to clear" : "演示标注已展示 · 点卡片 × 或按 Esc 清除",
                            autoCollapseAfter: 4.5
                        )
                    } else {
                        self.renderLocalDemoAnnotation(cx: cx, cy: cy, rx: rx, ry: ry, text: labelText, on: targetScreen)
                    }
                }
            }.resume()
        } else {
            renderLocalDemoAnnotation(cx: cx, cy: cy, rx: rx, ry: ry, text: labelText, on: targetScreen)
        }
    }

    private func renderLocalDemoAnnotation(cx: Double, cy: Double, rx: Double, ry: Double, text: String, on screen: NSScreen) {
        var pts: [OverlayPoint] = []
        for i in 0...16 {
            let theta = Double(i) * (Double.pi * 2.0 / 16.0)
            pts.append(OverlayPoint(x: cx + cos(theta) * rx, y: cy + sin(theta) * ry))
        }
        let stroke = OverlayStroke(
            id: "demo_stroke_1",
            tool: "pen1",
            color: "#38bdf8",
            width: 4.0,
            points: pts,
            speed: 4.0,
            createdAt: nil
        )
        let ann = OverlayAnnotation(
            id: "demo_ann_1",
            x: max(20, cx - 140),
            y: cy + ry + 18,
            text: text,
            color: "#38bdf8",
            size: 15
        )
        updateOverlayScreenIfNeeded()
        overlayView.setStrokes([stroke])
        syncAnnotationCards([ann])
        hasAnnotations = true
        layoutComposer(animated: true)
        setTransientFeedback(
            isEnglish ? "Demo annotation active · Press Esc to clear" : "演示标注已展示 · 点卡片 × 或按 Esc 清除",
            autoCollapseAfter: 4.5
        )
    }

    @objc private func openOnboardingAction() {
        presentOnboarding(resetToFirstStep: true)
    }

    @objc private func checkForUpdatesAction() {
        updater.checkForUpdates(
            isEnglish: isEnglish,
            onStateChanged: { [weak self] in
                self?.rebuildMenus()
            },
            onStatus: { [weak self] msg in
                if let msg = msg {
                    self?.setTransientFeedback(msg)
                } else {
                    self?.setTransientFeedback(nil)
                }
            }
        )
    }

    @objc private func approveConfirm() {
        let confirmId = activeConfirmId
        let restoreApp = preConfirmTargetApp ?? previousFrontmostApp
        preConfirmTargetApp = nil
        dismissAllConfirmUI(animated: false)
        if !isConnected { isWorking = false }
        refreshActionButton()
        layoutComposer(animated: true)

        var reactivated = false
        if let app = restoreApp, !app.isTerminated {
            let needsActivate = NSApp.isActive || NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier
            if needsActivate {
                composerPanel.makeFirstResponder(nil)
                composerPanel.resignKey()
                if #available(macOS 14.0, *) {
                    NSApp.yieldActivation(to: app)
                }
                app.activate(options: .activateAllWindows)
                reactivated = true
            }
        } else if NSApp.isActive {
            yieldFocusToPreviousApp()
            reactivated = true
        }

        if isConnected {
            var data: [String: Any] = [:]
            if let confirmId = confirmId { data["id"] = confirmId }
            // 留出 65ms 让 macOS WindowServer 彻底撤掉已隐藏的 ConfirmRingPanel，
            // 避免同坐标紧随的 click x,y 被刚关闭的确认环窗口吃掉。
            let delaySec: TimeInterval = reactivated ? 0.065 : 0.065
            DispatchQueue.main.asyncAfter(deadline: .now() + delaySec) { [weak self] in
                self?.sendJSON(["type": "confirm.approve", "data": data])
            }
        }
    }

    @objc private func cancelConfirm() {
        let confirmId = activeConfirmId
        let restoreApp = preConfirmTargetApp ?? previousFrontmostApp
        preConfirmTargetApp = nil
        dismissAllConfirmUI(animated: false)
        if !isConnected { isWorking = false }
        refreshOrbState()
        refreshActionButton()
        layoutComposer(animated: true)
        if let app = restoreApp, !app.isTerminated, NSApp.isActive {
            composerPanel.makeFirstResponder(nil)
            composerPanel.resignKey()
            app.activate(options: .activateAllWindows)
        }
        if isConnected {
            var data: [String: Any] = [:]
            if let confirmId = confirmId { data["id"] = confirmId }
            sendJSON(["type": "confirm.cancel", "data": data])
        } else {
            setTransientFeedback(isEnglish ? "Cancelled" : "已取消", autoCollapseAfter: 2.0)
        }
    }

    @objc private func quitApp() {
        supervisor.shutdownForQuit()
        NSApp.terminate(nil)
    }
}

#if DEBUG
private func liveStatusOrderSelfTestAssert(
    _ condition: @autoclosure () -> Bool,
    _ message: String
) {
    if !condition() {
        FileHandle.standardError.write(Data("SELFTEST FAILURE: \(message)\n".utf8))
        exit(1)
    }
}

func runLiveStatusOrderSelfTest() {
    NativeVoiceStreamer.runCaptureOwnershipSelfTest()
    var order = LiveStatusOrderState()
    liveStatusOrderSelfTestAssert(
        order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 1,
            revision: 10,
            active: true
        ),
        "newest ready snapshot must apply"
    )
    liveStatusOrderSelfTestAssert(
        !order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 1,
            revision: 5,
            active: true
        ),
        "delayed HTTP connecting snapshot must be rejected after WS ready"
    )
    liveStatusOrderSelfTestAssert(
        !order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 1,
            revision: 9,
            active: false
        ),
        "older inactive snapshot must be rejected"
    )

    order = LiveStatusOrderState()
    liveStatusOrderSelfTestAssert(
        order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 1,
            revision: 12,
            active: false
        ),
        "WS terminal error must apply"
    )
    liveStatusOrderSelfTestAssert(
        !order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 1,
            revision: 5,
            active: true
        ),
        "delayed HTTP connecting snapshot must not hide WS error"
    )
    liveStatusOrderSelfTestAssert(
        order.accept(
            instanceId: "server-b",
            instanceStartedAt: 2000,
            generation: 1,
            revision: 1,
            active: true
        ),
        "new server instance after restart must apply despite lower revision"
    )
    liveStatusOrderSelfTestAssert(
        !order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 9,
            revision: 99,
            active: false
        ),
        "retired server instance late response must be rejected"
    )
    liveStatusOrderSelfTestAssert(
        !order.accept(
            instanceId: "server-never-seen",
            instanceStartedAt: 500,
            generation: 12,
            revision: 500,
            active: false
        ),
        "previously unseen older server instance must not override new instance"
    )
    liveStatusOrderSelfTestAssert(
        order.accept(
            instanceId: "server-c",
            instanceStartedAt: 3000,
            generation: 1,
            revision: 1,
            active: true
        ),
        "genuinely newer server instance must still apply"
    )

    order = LiveStatusOrderState()
    liveStatusOrderSelfTestAssert(
        order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 1,
            revision: 10,
            active: true
        ),
        "active snapshot before stop must apply"
    )
    order.beginStop()
    liveStatusOrderSelfTestAssert(
        !order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 1,
            revision: 11,
            active: true
        ),
        "active snapshot must be blocked while stop is pending"
    )
    liveStatusOrderSelfTestAssert(
        order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 1,
            revision: 12,
            active: false
        ),
        "inactive stop snapshot must apply and clear barrier"
    )
    liveStatusOrderSelfTestAssert(
        !order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 1,
            revision: 11,
            active: true
        ),
        "older active snapshot must remain rejected after stop"
    )
    liveStatusOrderSelfTestAssert(
        order.accept(
            instanceId: "server-a",
            instanceStartedAt: 1000,
            generation: 2,
            revision: 13,
            active: true
        ),
        "newer session snapshot after stop must apply"
    )
    let currentBinding = LiveAudioSessionBinding(
        serverInstanceId: "server-a",
        sessionGeneration: 2
    )
    liveStatusOrderSelfTestAssert(
        order.acceptsAudioBinding(
            currentBinding,
            isLiveActive: true,
            liveConnectionState: "connected"
        ),
        "audio bound to current Live session must be accepted"
    )
    liveStatusOrderSelfTestAssert(
        !order.acceptsAudioBinding(
            LiveAudioSessionBinding(serverInstanceId: "server-a", sessionGeneration: 1),
            isLiveActive: true,
            liveConnectionState: "connected"
        ),
        "audio bound to previous Live generation must be dropped"
    )
    liveStatusOrderSelfTestAssert(
        !order.acceptsAudioBinding(
            LiveAudioSessionBinding(serverInstanceId: "server-old", sessionGeneration: 2),
            isLiveActive: true,
            liveConnectionState: "connected"
        ),
        "audio bound to old server instance must be dropped"
    )
    liveStatusOrderSelfTestAssert(
        !order.acceptsAudioBinding(
            currentBinding,
            isLiveActive: false,
            liveConnectionState: "connected"
        ),
        "bound Live audio must be dropped after session stops"
    )
    liveStatusOrderSelfTestAssert(
        !order.acceptsAudioBinding(
            currentBinding,
            isLiveActive: true,
            liveConnectionState: "error"
        ),
        "bound Live audio must be dropped in error state"
    )
    liveStatusOrderSelfTestAssert(
        order.acceptsAudioBinding(
            nil,
            isLiveActive: false,
            liveConnectionState: "idle"
        ),
        "ordinary voice audio without Live binding must retain existing behavior"
    )
    print("LIVE_STATUS_ORDER_SELFTEST_OK")
}
#endif

let wsStr = ProcessInfo.processInfo.environment["OPENDIVE_WS_URL"]
    ?? ProcessInfo.processInfo.environment["SKYDIVE_WS_URL"]
    ?? "ws://127.0.0.1:8765/realtime/od"
#if DEBUG
if CommandLine.arguments.contains("--self-test-live-status-order") {
    runLiveStatusOrderSelfTest()
    exit(0)
}
#endif
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = OpenDiveAppDelegate(wsURL: URL(string: wsStr)!)
app.delegate = delegate
app.run()
