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

struct OverlayPoint: Decodable {
    let x: Double
    let y: Double
}

struct OverlayStroke: Decodable {
    let id: String
    let tool: String
    let color: String
    let width: Double
    let points: [OverlayPoint]
}

struct OverlayAnnotation: Decodable {
    let id: String
    let x: Double
    let y: Double
    let text: String
    let color: String
    let size: Double
}

struct OverlayConfirm: Decodable {
    let id: String
    let x: Double
    let y: Double
    let durationMs: Double
    let reason: String
}

struct OverlayPayload: Decodable {
    let strokes: [OverlayStroke]
    let annotations: [OverlayAnnotation]
    let pendingConfirm: OverlayConfirm?
    let label: String
    let launcherState: String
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

// MARK: - 支持按需聚焦的无边框透明面板

final class FocusableGlassPanel: NSPanel {
    var onRequestFocus: (() -> Void)?
    var interactiveInputFrameProvider: (() -> NSRect)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown {
            let pt = event.locationInWindow
            if let hitRect = interactiveInputFrameProvider?(), hitRect.contains(pt) {
                onRequestFocus?()
            }
        }
        super.sendEvent(event)
    }
}

// MARK: - 左侧 Blossom 状态光点视图

final class BlossomOrbView: NSView {
    enum OrbState {
        case idle
        case listening
        case working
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

// MARK: - 极简悬停圆形图标按钮

final class GlassIconButton: NSButton {
    var restBackgroundColor: NSColor = .clear {
        didSet { updateAppearance() }
    }
    var hoverBackgroundColor: NSColor = NSColor(white: 1.0, alpha: 0.13) {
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
    }

    func setSymbol(_ name: String, pointSize: CGFloat, weight: NSFont.Weight = .medium, tint: NSColor) {
        let cfg = NSImage.SymbolConfiguration(pointSize: pointSize, weight: weight)
        if let img = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(cfg) {
            img.isTemplate = true
            self.image = img
            self.contentTintColor = tint
        }
    }
}

// MARK: - 全屏透明穿透 Inkwash 画布

final class InkwashOverlayView: NSView {
    var strokes: [OverlayStroke] = []
    var annotations: [OverlayAnnotation] = []

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)

        for s in strokes {
            guard !s.points.isEmpty else { continue }
            ctx.saveGState()
            let isHighlighter = s.tool == "highlighter"
            let strokeColor = colorFromHex(s.color, alpha: isHighlighter ? 0.34 : 0.94)
            ctx.setStrokeColor(strokeColor.cgColor)
            ctx.setLineWidth(CGFloat(s.width))
            ctx.setLineCap(.round)
            ctx.setLineJoin(.round)
            if !isHighlighter {
                ctx.setShadow(offset: .zero, blur: 10, color: strokeColor.cgColor)
            }
            ctx.beginPath()
            ctx.move(to: CGPoint(x: s.points[0].x, y: s.points[0].y))
            for pt in s.points.dropFirst() {
                ctx.addLine(to: CGPoint(x: pt.x, y: pt.y))
            }
            ctx.strokePath()
            ctx.restoreGState()
        }

        for ann in annotations {
            let font = NSFont.systemFont(ofSize: CGFloat(max(13, ann.size)), weight: .semibold)
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: NSColor.white
            ]
            let attrStr = NSAttributedString(string: ann.text, attributes: attrs)
            let textSize = attrStr.boundingRect(
                with: NSSize(width: 320, height: 150),
                options: [.usesLineFragmentOrigin, .usesFontLeading]
            ).size

            let padX: CGFloat = 12
            let padY: CGFloat = 8
            let cardRect = CGRect(
                x: CGFloat(ann.x),
                y: CGFloat(ann.y),
                width: textSize.width + padX * 2,
                height: textSize.height + padY * 2
            )

            ctx.saveGState()
            let path = CGPath(roundedRect: cardRect, cornerWidth: 11, cornerHeight: 11, transform: nil)
            ctx.addPath(path)
            ctx.setFillColor(NSColor(srgbRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.88).cgColor)
            ctx.fillPath()

            ctx.addPath(path)
            ctx.setStrokeColor(colorFromHex(ann.color, alpha: 0.92).cgColor)
            ctx.setLineWidth(1.6)
            ctx.strokePath()
            ctx.restoreGState()

            attrStr.draw(in: CGRect(
                x: cardRect.minX + padX,
                y: cardRect.minY + padY,
                width: textSize.width + 2,
                height: textSize.height + 2
            ))
        }
    }
}

// MARK: - 原生双向语音引擎（24kHz PCM16 推流 + 实时播报 + 本地 SFSpeechRecognizer 兜底）

final class NativeVoiceStreamer {
    private let captureEngine = AVAudioEngine()
    private let playbackEngine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private var converter: AVAudioConverter?
    private let targetFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24000, channels: 1, interleaved: true)!
    private let playbackFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24000, channels: 1, interleaved: false)!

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

    var language: String = "zh-CN"
    var continuousMode: Bool = false

    var onPcmChunk: ((String) -> Void)?
    var onLocalTranscript: ((String, Bool) -> Void)?
    var onUtteranceCommit: ((String) -> Void)?
    var onEmergencyStopVoice: (() -> Void)?
    var onStatus: ((String) -> Void)?
    var onPermissionUpdated: (() -> Void)?

    private var isEnglish: Bool { language == "en-US" }

    init() {
        setupPlayback()
    }

    private func setupPlayback() {
        playbackEngine.attach(playerNode)
        playbackEngine.connect(playerNode, to: playbackEngine.mainMixerNode, format: playbackFormat)
        do {
            try playbackEngine.start()
            playerNode.play()
            playbackReady = true
        } catch {
            playbackReady = false
        }
    }

    func playPcm16Base64(_ b64: String) {
        guard playbackReady, let data = Data(base64Encoded: b64), data.count >= 2 else { return }
        let sampleCount = data.count / 2
        guard let buf = AVAudioPCMBuffer(pcmFormat: playbackFormat, frameCapacity: AVAudioFrameCount(sampleCount)) else { return }
        buf.frameLength = AVAudioFrameCount(sampleCount)
        if let floatCh = buf.floatChannelData?[0] {
            data.withUnsafeBytes { raw in
                let i16 = raw.bindMemory(to: Int16.self)
                for i in 0..<sampleCount {
                    floatCh[i] = Float(i16[i]) / 32768.0
                }
            }
            playerNode.scheduleBuffer(buf, completionHandler: nil)
            if !playerNode.isPlaying { playerNode.play() }
        }
    }

    func stopPlayback() {
        playerNode.stop()
        playerNode.play()
    }

    func start(enableLocalAsr: Bool) {
        if isCapturing { return }
        localAsrEnabled = enableLocalAsr
        AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
            guard let self = self else { return }
            DispatchQueue.main.async {
                self.onPermissionUpdated?()
            }
            if !granted {
                DispatchQueue.main.async {
                    self.onStatus?(
                        self.isEnglish
                            ? "Please allow Microphone access for OpenDive in System Settings -> Privacy"
                            : "请在「系统设置 → 隐私与安全性 → 麦克风」中允许 OpenDive"
                    )
                }
                return
            }
            DispatchQueue.main.async {
                self.beginAudioCapture(enableLocalAsr: enableLocalAsr)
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

    private func startRecognitionTask() {
        guard isCapturing, localAsrEnabled else { return }
        silenceTimer?.cancel()
        silenceTimer = nil
        rolloverTimer?.cancel()
        rolloverTimer = nil
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        recognitionRequest = nil
        recognitionTask = nil
        committedLength = 0
        lastTranscript = ""

        let localeId = isEnglish ? "en-US" : "zh-CN"
        let rec = SFSpeechRecognizer(locale: Locale(identifier: localeId)) ?? SFSpeechRecognizer()
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        self.speechRecognizer = rec
        self.recognitionRequest = req

        self.recognitionTask = rec?.recognitionTask(with: req) { [weak self] result, error in
            guard let self = self, self.isCapturing else { return }
            if let res = result {
                let txt = res.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                if !txt.isEmpty {
                    self.lastTranscript = txt
                    self.handleSpeechResult(transcript: txt, isFinal: res.isFinal)
                }
                if res.isFinal && self.continuousMode && self.isCapturing {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
                        self?.startRecognitionTask()
                    }
                }
            } else if error != nil && self.continuousMode && self.isCapturing {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                    self?.startRecognitionTask()
                }
            }
        }

        if continuousMode {
            let item = DispatchWorkItem { [weak self] in
                guard let self = self, self.isCapturing, self.continuousMode else { return }
                self.startRecognitionTask()
            }
            rolloverTimer = item
            DispatchQueue.main.asyncAfter(deadline: .now() + 50.0, execute: item)
        }
    }

    private func handleSpeechResult(transcript: String, isFinal: Bool) {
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

    private func beginAudioCapture(enableLocalAsr: Bool) {
        let inputNode = captureEngine.inputNode
        let hwFormat = inputNode.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0 else {
            onStatus?(isEnglish ? "No microphone device detected" : "未检测到可用麦克风设备")
            return
        }

        converter = AVAudioConverter(from: hwFormat, to: targetFormat)
        lastTranscript = ""
        committedLength = 0

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 2048, format: hwFormat) { [weak self] buffer, _ in
            guard let self = self else { return }
            self.recognitionRequest?.append(buffer)

            guard let conv = self.converter else { return }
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
                self.onPcmChunk?(pcmData.base64EncodedString())
            }
        }

        do {
            captureEngine.prepare()
            try captureEngine.start()
            isCapturing = true
            if enableLocalAsr {
                SFSpeechRecognizer.requestAuthorization { [weak self] auth in
                    guard let self = self else { return }
                    DispatchQueue.main.async {
                        self.onPermissionUpdated?()
                    }
                    guard auth == .authorized else { return }
                    DispatchQueue.main.async {
                        self.startRecognitionTask()
                    }
                }
            }
            if continuousMode {
                onStatus?(
                    isEnglish
                        ? "Continuous voice active — pause to act (say 'stop' to abort)"
                        : "持续语音监听中… 说完停顿即自动执行（说「停止」可急停）"
                )
            } else {
                onStatus?(
                    isEnglish
                        ? "Listening... click waveform button to send"
                        : "正在聆听语音… 说完点击右侧波形按钮即可发送"
                )
            }
        } catch {
            onStatus?(
                isEnglish
                    ? "Microphone start failed: \(error.localizedDescription)"
                    : "麦克风启动失败：\(error.localizedDescription)"
            )
        }
    }

    func stop() -> String {
        silenceTimer?.cancel()
        silenceTimer = nil
        rolloverTimer?.cancel()
        rolloverTimer = nil
        if !isCapturing { return "" }
        isCapturing = false
        captureEngine.inputNode.removeTap(onBus: 0)
        captureEngine.stop()
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        recognitionRequest = nil
        recognitionTask = nil
        committedLength = 0
        let finalText = continuousMode ? "" : lastTranscript
        lastTranscript = ""
        return finalText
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
    private var overlayWindow: NSWindow!
    private var overlayView: InkwashOverlayView!
    private var composerPanel: FocusableGlassPanel!

    // 视图层级：rootCanvas (透明阴影留白) -> shadowWrapper (纯圆角阴影) -> glassView (硬件圆角遮罩磨砂玻璃)
    private var rootCanvas: NSView!
    private var shadowWrapper: NSView!
    private var glassView: NSVisualEffectView!
    private var tintOverlay: NSView!
    private var orbView: BlossomOrbView!
    private var inputField: NSTextField!
    private var clearButton: GlassIconButton!
    private var modeButton: GlassIconButton!
    private var voiceButton: GlassIconButton!
    private var actionButton: GlassIconButton!

    private var dividerLine: NSView!
    private var statusLabel: NSTextField!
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
    private var isConnected = false
    private var isWorking = false
    private var isListening = false
    private var hasAnnotations = false
    private var hasConfirm = false
    private var realtimeVoiceConnected = false
    private var currentMode = "drive"
    private var currentLanguage = AppLanguage.current.rawValue
    private var continuousVoice: Bool = {
        let ud = UserDefaults.standard
        if ud.object(forKey: "opendive.continuousVoice") != nil {
            return ud.bool(forKey: "opendive.continuousVoice")
        }
        return ud.bool(forKey: "skydive.continuousVoice")
    }()
    private var activeProvider = ""
    private var providerCatalog: ProviderCatalogResponse?
    private var isFetchingProviders = false
    private var lastProvidersFetchAt = Date.distantPast
    private var lastConfirmReason: String?
    private var lastEscapeAt: Date?
    private var feedbackText: String? = "正在启动 OpenDive 本地服务…"
    private var feedbackResetWorkItem: DispatchWorkItem?
    private var reconnectScheduled = false
    private var hotKeyRef: EventHotKeyRef?
    private var previousFrontmostApp: NSRunningApplication?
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
        activateAndFocusInput()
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
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  app.bundleIdentifier != Bundle.main.bundleIdentifier else { return }
            self?.previousFrontmostApp = app
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        refreshPermissions(postToServer: true)
    }

    func applicationWillTerminate(_ notification: Notification) {
        permTimer?.invalidate()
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
                self.isConnected = false
                self.isWorking = false
                self.hasConfirm = false
                self.lastConfirmReason = nil
                self.wsTask?.cancel(with: .goingAway, reason: nil)
                self.wsTask = nil
                self.refreshOrbState()
                self.refreshActionButton()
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

    private func makeBlossomStatusBarImage() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let img = NSImage(size: size, flipped: false) { _ in
            let center = NSPoint(x: 9, y: 9)

            // 纯净 4 瓣花朵 Blossom 矢量轮廓（无鼠标箭头），作为系统模板图标自动适配浅色/深色菜单栏
            for i in 0..<4 {
                let angle = CGFloat(i) * (.pi / 2.0)
                let dx = cos(angle) * 3.7
                let dy = sin(angle) * 3.7

                let transform = NSAffineTransform()
                transform.translateX(by: center.x + dx, yBy: center.y + dy)
                transform.rotate(byRadians: angle)

                let petal = NSBezierPath(ovalIn: NSRect(x: -3.1, y: -2.4, width: 6.2, height: 4.8))
                petal.transform(using: transform as AffineTransform)

                NSColor.black.withAlphaComponent(0.16).setFill()
                petal.fill()

                petal.lineWidth = 1.3
                NSColor.black.setStroke()
                petal.stroke()
            }

            let core = NSBezierPath(ovalIn: NSRect(x: center.x - 1.5, y: center.y - 1.5, width: 3.0, height: 3.0))
            NSColor.black.setFill()
            core.fill()

            return true
        }
        img.isTemplate = true
        return img
    }

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem?.button {
            button.image = makeBlossomStatusBarImage()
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
            button.toolTip = missingCritical
                ? (isEnglish ? "OpenDive — Permissions required" : "OpenDive — 缺少关键系统权限")
                : "OpenDive"
            button.setAccessibilityTitle("OpenDive")
        }

        let menu = NSMenu()
        menu.delegate = self

        // 1. 状态行（服务状态 + 模型名）
        let modelDisplay = currentActiveModelSpec()
        let stateText: String
        switch supervisor.state {
        case .running(let external):
            let tag = external ? (isEnglish ? "External" : "外部") : (isEnglish ? "Managed" : "托管")
            stateText = isEnglish
                ? "● Running (\(tag)) · Model: \(modelDisplay.isEmpty ? "—" : modelDisplay)"
                : "● 运行中 (\(tag)) · 模型: \(modelDisplay.isEmpty ? "—" : modelDisplay)"
        case .starting:
            stateText = isEnglish
                ? "◐ Starting… · Model: \(modelDisplay.isEmpty ? "—" : modelDisplay)"
                : "◐ 启动中… · 模型: \(modelDisplay.isEmpty ? "—" : modelDisplay)"
        case .stopped:
            stateText = isEnglish
                ? "○ Stopped · Model: \(modelDisplay.isEmpty ? "—" : modelDisplay)"
                : "○ 已停止 · 模型: \(modelDisplay.isEmpty ? "—" : modelDisplay)"
        }
        let statusMenuItem = NSMenuItem(title: stateText, action: nil, keyEquivalent: "")
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)

        menu.addItem(NSMenuItem.separator())

        // 2. 呼出 / 隐藏悬浮指令条
        menu.addItem(NSMenuItem(
            title: isEnglish ? "Show / Hide Composer (⌃Space)" : "显示 / 隐藏指令条 (⌃Space)",
            action: #selector(toggleComposer),
            keyEquivalent: ""
        ))

        // 3. 打开 Web 控制台
        menu.addItem(NSMenuItem(
            title: isEnglish
                ? "Open Web Console (http://127.0.0.1:\(supervisor.port))"
                : "打开 Web 控制台 (http://127.0.0.1:\(supervisor.port))",
            action: #selector(openWebConsole),
            keyEquivalent: ""
        ))

        // 3.5 动态分组模型切换子菜单
        let modelRootItem = NSMenuItem(
            title: modelRootMenuTitle(activeSpec: modelDisplay),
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

        menu.addItem(NSMenuItem.separator())

        // 4. 重启 / 启动 / 停止本地服务
        menu.addItem(NSMenuItem(
            title: isEnglish ? "Restart Local Service" : "重启本地服务",
            action: #selector(restartLocalService),
            keyEquivalent: ""
        ))
        if supervisor.state == .stopped {
            menu.addItem(NSMenuItem(
                title: isEnglish ? "Start Local Service" : "启动本地服务",
                action: #selector(startLocalService),
                keyEquivalent: ""
            ))
        } else {
            menu.addItem(NSMenuItem(
                title: isEnglish ? "Stop Service" : "停止服务",
                action: #selector(stopLocalService),
                keyEquivalent: ""
            ))
        }

        menu.addItem(NSMenuItem.separator())

        // 5. 4 项隐私权限子菜单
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
        menu.addItem(permItem)

        // 6. 开机自启开关
        let loginItem = NSMenuItem(
            title: isEnglish ? "Launch at Login" : "开机自启",
            action: #selector(toggleLaunchAtLogin),
            keyEquivalent: ""
        )
        loginItem.state = LaunchAgentManager.isEnabled ? .on : .off
        menu.addItem(loginItem)

        // 7. 语言切换子菜单
        let langMenu = NSMenu()
        let zhItem = NSMenuItem(title: "简体中文 (zh-CN)", action: #selector(selectZhLanguage), keyEquivalent: "")
        zhItem.state = currentLanguage == "zh-CN" ? .on : .off
        let enItem = NSMenuItem(title: "English (en-US)", action: #selector(selectEnLanguage), keyEquivalent: "")
        enItem.state = currentLanguage == "en-US" ? .on : .off
        langMenu.addItem(zhItem)
        langMenu.addItem(enItem)
        let langRoot = NSMenuItem(title: isEnglish ? "Language / 语言" : "语言 / Language", action: nil, keyEquivalent: "")
        langRoot.submenu = langMenu
        menu.addItem(langRoot)

        // 8. 持续语音模式开关
        let contItem = NSMenuItem(
            title: isEnglish ? "Continuous Voice Mode" : "持续语音输入模式",
            action: #selector(toggleContinuousVoiceSetting),
            keyEquivalent: ""
        )
        contItem.state = continuousVoice ? .on : .off
        menu.addItem(contItem)

        menu.addItem(NSMenuItem.separator())

        menu.addItem(NSMenuItem(
            title: isEnglish ? "Start / Stop Voice" : "开始 / 停止语音",
            action: #selector(toggleVoice),
            keyEquivalent: ""
        ))
        menu.addItem(NSMenuItem(
            title: isEnglish ? "Clear Annotations (Esc)" : "清除屏幕标注 (Esc)",
            action: #selector(clearAnnotations),
            keyEquivalent: ""
        ))
        menu.addItem(NSMenuItem(
            title: isEnglish ? "Emergency Stop (Esc × 2)" : "紧急停止 (连按两次 Esc)",
            action: #selector(emergencyStop),
            keyEquivalent: ""
        ))
        menu.addItem(NSMenuItem.separator())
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

    private func shortModelName(_ spec: String) -> String {
        let trimmed = spec.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var stripped = trimmed
        for prefix in ["magpie:", "openai:"] {
            if stripped.hasPrefix(prefix) {
                stripped = String(stripped.dropFirst(prefix.count))
                break
            }
        }
        if stripped.count > 34, let slashIdx = stripped.lastIndex(of: "/") {
            let tail = String(stripped[stripped.index(after: slashIdx)...])
            if !tail.isEmpty {
                return tail
            }
        }
        return stripped
    }

    private func modelRootMenuTitle(activeSpec: String) -> String {
        let short = shortModelName(activeSpec)
        if short.isEmpty {
            return isEnglish ? "Model" : "切换模型"
        }
        return isEnglish ? "Model · \(short)" : "切换模型 · \(short)"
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
        let activeDisplay = activeSpec.isEmpty ? (isEnglish ? "Not selected" : "未选择") : activeSpec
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

    private func setupOverlayWindow() {
        let screenFrame = NSScreen.screens.first?.frame ?? NSScreen.main?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        overlayWindow = NSWindow(
            contentRect: screenFrame,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        overlayWindow.isOpaque = false
        overlayWindow.backgroundColor = .clear
        overlayWindow.hasShadow = false
        overlayWindow.level = .screenSaver
        overlayWindow.ignoresMouseEvents = true
        overlayWindow.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]

        overlayView = InkwashOverlayView(frame: NSRect(origin: .zero, size: screenFrame.size))
        overlayWindow.contentView = overlayView
        overlayWindow.orderFrontRegardless()
    }

    private func currentTargetPillHeight() -> CGFloat {
        var h = basePillHeight
        if shouldShowStatusRow() {
            h += statusRowHeight
        }
        if hasPermWarning {
            h += permRowHeight
        }
        if hasConfirm {
            h += confirmRowHeight
        }
        return h
    }

    private func shouldShowStatusRow() -> Bool {
        if isWorking || isListening || !isConnected { return true }
        if let txt = feedbackText, !txt.isEmpty { return true }
        return false
    }

    private func setupComposerPanel() {
        let screenFrame = NSScreen.screens.first?.visibleFrame ?? NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let initPillH = currentTargetPillHeight()
        let winW = pillWidth + shadowPad * 2
        let winH = initPillH + shadowPad * 2
        let rect = NSRect(
            x: round(screenFrame.midX - winW / 2),
            y: round(screenFrame.minY + 14),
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
            self?.activateAndFocusInput()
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

        // 中间输入区（禁用按钮回车快捷键，严格保护中文 IME 选词）
        inputField = NSTextField(frame: .zero)
        inputField.placeholderAttributedString = NSAttributedString(
            string: "告诉 OpenDive 你想做什么…",
            attributes: [
                .foregroundColor: NSColor(white: 1.0, alpha: 0.45),
                .font: NSFont.systemFont(ofSize: 15, weight: .regular)
            ]
        )
        inputField.isEditable = true
        inputField.isSelectable = true
        inputField.isBordered = false
        inputField.drawsBackground = false
        inputField.focusRingType = .none
        inputField.textColor = .white
        inputField.font = NSFont.systemFont(ofSize: 15, weight: .regular)
        inputField.cell?.usesSingleLineMode = true
        inputField.cell?.lineBreakMode = .byTruncatingHead
        inputField.delegate = self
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
        refreshLocalizedUI()
        layoutComposer(animated: false)
    }

    private func refreshLocalizedUI() {
        let placeholderText = isEnglish ? "Tell OpenDive what to do..." : "告诉 OpenDive 你想做什么…"
        inputField?.placeholderAttributedString = NSAttributedString(
            string: placeholderText,
            attributes: [
                .foregroundColor: NSColor(white: 1.0, alpha: 0.45),
                .font: NSFont.systemFont(ofSize: 15, weight: .regular)
            ]
        )
        clearButton?.toolTip = isEnglish ? "Clear annotations (Esc)" : "清除屏幕标注 (Esc)"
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
        refreshOrbState()
        refreshModeButton()
        refreshVoiceButton()
        refreshActionButton()
        rebuildMenus()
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

            // 底部次级区域从下往上依次排布：confirmBanner -> permBanner -> statusLabel
            var nextBottomY: CGFloat = 0
            if self.hasConfirm {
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

            self.dividerLine.isHidden = !(showStatus || showPerm || self.hasConfirm)
            if !self.dividerLine.isHidden {
                self.dividerLine.frame = NSRect(x: 16, y: topRowY, width: self.pillWidth - 32, height: 1)
            }

            if showStatus {
                self.statusLabel.isHidden = false
                self.statusLabel.frame = NSRect(x: 20, y: nextBottomY + 6, width: self.pillWidth - 40, height: 18)
                self.statusLabel.stringValue = self.feedbackText ?? ""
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
        } else {
            orbView.state = .idle
            orbView.toolTip = isEnglish
                ? "OpenDive Ready\(providerHint) · ⌃Space Toggle · Esc Clear"
                : "OpenDive 已就绪\(providerHint) · ⌃Space 呼出/隐藏 · Esc 清标注"
        }
    }

    private func refreshModeButton() {
        switch currentMode {
        case "guide":
            modeButton.setSymbol("pencil.tip.crop.circle", pointSize: 14, weight: .medium, tint: NSColor(srgbRed: 0.99, green: 0.75, blue: 0.29, alpha: 0.95))
            modeButton.toolTip = isEnglish
                ? "Mode: Guide (annotations only, click to cycle)"
                : "当前模式：仅引导（仅标注不操作，点击切换为 演练 / 操控）"
        case "dry-run":
            modeButton.setSymbol("eye", pointSize: 14, weight: .medium, tint: NSColor(srgbRed: 0.65, green: 0.55, blue: 0.98, alpha: 0.95))
            modeButton.toolTip = isEnglish
                ? "Mode: Dry-Run (preview only, click to cycle)"
                : "当前模式：演练预览（不实际点击，点击切换为 操控 / 仅引导）"
        default:
            modeButton.setSymbol("cursorarrow.rays", pointSize: 14, weight: .medium, tint: NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.95))
            modeButton.toolTip = isEnglish
                ? "Mode: Drive (live desktop control, click to cycle)"
                : "当前模式：操控桌面（点击切换为 仅引导 / 演练）"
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
            voiceButton.restBackgroundColor = .clear
            voiceButton.hoverBackgroundColor = NSColor(white: 1.0, alpha: 0.13)
            voiceButton.setSymbol(
                continuousVoice ? "mic.badge.plus" : "mic.fill",
                pointSize: 13.5,
                weight: .medium,
                tint: continuousVoice ? NSColor(srgbRed: 0.43, green: 0.96, blue: 0.75, alpha: 0.90) : NSColor(white: 1.0, alpha: 0.76)
            )
            voiceButton.toolTip = continuousVoice
                ? (isEnglish ? "Continuous Voice (click to start, right-click to toggle)" : "持续语音模式（点击开始持续监听，右键菜单可切换）")
                : (isEnglish ? "Voice Input (click to start/stop)" : "语音输入（点击开始/停止）")
        }
        voiceButton.updateAppearance()
    }

    private func refreshActionButton() {
        let hasText = !inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if isWorking {
            actionButton.restBackgroundColor = NSColor(srgbRed: 0.94, green: 0.27, blue: 0.27, alpha: 0.92)
            actionButton.hoverBackgroundColor = NSColor(srgbRed: 0.97, green: 0.35, blue: 0.35, alpha: 1.0)
            actionButton.setSymbol("stop.fill", pointSize: 11.5, weight: .bold, tint: .white)
            actionButton.toolTip = isEnglish
                ? "Stop current task (or Esc × 2)"
                : "停止当前任务 (或连按两次 Esc)"
        } else if hasText {
            actionButton.restBackgroundColor = NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: 0.95)
            actionButton.hoverBackgroundColor = NSColor(srgbRed: 0.35, green: 0.80, blue: 0.99, alpha: 1.0)
            actionButton.setSymbol("arrow.up", pointSize: 13.5, weight: .bold, tint: NSColor(srgbRed: 0.04, green: 0.07, blue: 0.12, alpha: 1.0))
            actionButton.toolTip = isEnglish ? "Send instruction (Enter)" : "发送指令 (Enter)"
        } else {
            actionButton.restBackgroundColor = NSColor(white: 1.0, alpha: 0.12)
            actionButton.hoverBackgroundColor = NSColor(white: 1.0, alpha: 0.20)
            actionButton.setSymbol("arrow.up", pointSize: 13.5, weight: .semibold, tint: NSColor(white: 1.0, alpha: 0.45))
            actionButton.toolTip = isEnglish ? "Type a command and press Enter" : "输入指令后按 Enter 发送"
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

    private func activateAndFocusInput() {
        capturePreviousFrontmostApp()
        NSApp.activate(ignoringOtherApps: true)
        composerPanel.makeKeyAndOrderFront(nil)
        composerPanel.makeFirstResponder(inputField)
    }

    private func yieldFocusToPreviousApp() {
        composerPanel.makeFirstResponder(nil)
        composerPanel.resignKey()
        if let prev = previousFrontmostApp, !prev.isTerminated {
            prev.activate(options: .activateAllWindows)
        }
    }

    private func setupVoiceCallbacks() {
        voice.onPcmChunk = { [weak self] b64 in
            self?.sendJSON(["type": "input.audio.append", "data": ["audio": b64]])
        }
        voice.onLocalTranscript = { [weak self] text, isFinal in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.inputField.stringValue = text
                self.refreshActionButton()
                if !self.voice.continuousMode && isFinal && !self.realtimeVoiceConnected && !text.isEmpty {
                    self.stopVoiceAndSubmit(fallbackText: text)
                }
            }
        }
        voice.onUtteranceCommit = { [weak self] utterance in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.inputField.stringValue = ""
                self.refreshActionButton()
                self.setTransientFeedback(
                    self.isEnglish ? "Voice command: \(utterance)" : "语音执行：\(utterance)"
                )
                self.yieldFocusToPreviousApp()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
                    self?.sendJSON(["type": "input.text.append", "data": ["text": utterance, "source": "voice"]])
                }
            }
        }
        voice.onEmergencyStopVoice = { [weak self] in
            DispatchQueue.main.async {
                self?.emergencyStop()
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
    }

    private func registerGlobalControlSpaceHotkey() {
        let hotKeyID = EventHotKeyID(signature: OSType(0x534B5944), id: 1)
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
            if hasConfirm {
                hasConfirm = false
                lastConfirmReason = nil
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
            hasConfirm = false
            lastConfirmReason = nil
            hasAnnotations = false
            overlayView.strokes = []
            overlayView.annotations = []
            overlayView.needsDisplay = true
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
        NSEvent.addGlobalMonitorForEvents(matching: [.keyDown]) { [weak self] ev in
            guard let self = self else { return }
            if ev.keyCode == UInt16(kVK_Escape) {
                DispatchQueue.main.async { self.handleLocalEscape() }
            }
        }
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] ev in
            guard let self = self else { return ev }
            if ev.keyCode == UInt16(kVK_Escape) {
                // 如果正在使用输入法组词，Esc 应先交还给输入法取消候选词
                if let editor = self.composerPanel.firstResponder as? NSTextView, editor.hasMarkedText() {
                    return ev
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
        let task = wsSession.webSocketTask(with: wsURL)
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
            self.hasConfirm = false
            self.lastConfirmReason = nil
            self.hasAnnotations = false
            self.overlayView.strokes = []
            self.overlayView.annotations = []
            self.overlayView.needsDisplay = true
            self.refreshOrbState()
            self.refreshActionButton()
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
        if let lang = settingsObj["language"] as? String, (lang == "zh-CN" || lang == "en-US") {
            currentLanguage = lang
            AppLanguage.current = (lang == "en-US") ? .enUS : .zhCN
            voice.language = lang
        }
        if let cont = settingsObj["continuousVoice"] as? Bool {
            continuousVoice = cont
            UserDefaults.standard.set(cont, forKey: "opendive.continuousVoice")
            voice.continuousMode = cont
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
            var catalogFromBoot: ProviderCatalogResponse?
            if let catObj = payload["providerCatalog"],
               let catData = try? JSONSerialization.data(withJSONObject: catObj),
               let decoded = try? JSONDecoder().decode(ProviderCatalogResponse.self, from: catData) {
                catalogFromBoot = decoded
            }
            DispatchQueue.main.async {
                self.isConnected = true
                if let cat = catalogFromBoot {
                    self.providerCatalog = cat
                    self.lastProvidersFetchAt = Date()
                }
                if let settingsObj = payload["settings"] as? [String: Any] {
                    self.applySettingsPayload(settingsObj, announceProviderChange: false)
                } else {
                    self.refreshOrbState()
                }
                self.setTransientFeedback(nil)
                self.fetchProviders(forceRefresh: false)
            }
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

        if type == "output.audio.delta" {
            if let b64 = payload["audio"] as? String {
                voice.playPcm16Base64(b64)
            }
            return
        }

        if type == "task.finish" && continuousVoice {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                guard let self = self,
                      self.continuousVoice,
                      !self.isListening,
                      !self.isWorking,
                      self.supervisor.state != .stopped else { return }
                self.startListeningVoice()
            }
        }

        if type == "overlay.state" || type == "session.created" {
            let rawOverlay: Any? = (type == "session.created") ? payload["overlay"] : payload
            guard let ovObj = rawOverlay,
                  let ovBytes = try? JSONSerialization.data(withJSONObject: ovObj),
                  let ov = try? JSONDecoder().decode(OverlayPayload.self, from: ovBytes) else { return }

            DispatchQueue.main.async {
                self.overlayView.strokes = ov.strokes
                self.overlayView.annotations = ov.annotations
                self.overlayView.needsDisplay = true

                self.hasAnnotations = !ov.strokes.isEmpty || !ov.annotations.isEmpty
                self.isWorking = ov.launcherState == "working"
                if let cfm = ov.pendingConfirm {
                    self.hasConfirm = true
                    self.lastConfirmReason = cfm.reason
                    self.confirmLabel.stringValue = self.isEnglish
                        ? "Confirm: \(cfm.reason)"
                        : "安全确认：\(cfm.reason)"
                } else {
                    self.hasConfirm = false
                    self.lastConfirmReason = nil
                }

                self.refreshOrbState()
                self.refreshActionButton()

                if type != "session.created" {
                    let localized = self.localizeStatus(ov.label)
                    if self.isWorking {
                        self.setTransientFeedback(localized)
                    } else if let msg = localized {
                        self.setTransientFeedback(msg, autoCollapseAfter: 6.0)
                    } else if !self.isListening {
                        self.setTransientFeedback(nil)
                    }
                } else {
                    self.layoutComposer(animated: false)
                }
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

    func controlTextDidChange(_ obj: Notification) {
        refreshActionButton()
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        // 中文等 IME 处于组词/选词阶段时，绝不拦截回车键
        if textView.hasMarkedText() {
            return false
        }
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            submitPrompt()
            return true
        }
        return false
    }

    private func submitPrompt() {
        let prompt = inputField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { return }
        inputField.stringValue = ""
        refreshActionButton()
        setTransientFeedback(isEnglish ? "Preparing: \(prompt)" : "正在准备执行：\(prompt)")
        yieldFocusToPreviousApp()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
            self?.sendJSON(["type": "input.text.append", "data": ["text": prompt, "source": "text"]])
        }
    }

    private func stopVoiceAndSubmit(fallbackText: String) {
        isListening = false
        refreshVoiceButton()
        refreshOrbState()
        sendJSON(["type": "input.audio.stop", "data": [:]])
        if !realtimeVoiceConnected && !fallbackText.isEmpty {
            inputField.stringValue = ""
            refreshActionButton()
            setTransientFeedback(isEnglish ? "Voice recognized: \(fallbackText)" : "语音识别完成：\(fallbackText)")
            yieldFocusToPreviousApp()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
                self?.sendJSON(["type": "input.text.append", "data": ["text": fallbackText, "source": "voice"]])
            }
        } else {
            setTransientFeedback(nil)
        }
    }

    private func startListeningVoice() {
        isListening = true
        voice.language = currentLanguage
        voice.continuousMode = continuousVoice
        refreshVoiceButton()
        refreshOrbState()
        voice.stopPlayback()
        sendJSON(["type": "input.audio.start", "data": ["language": currentLanguage == "en-US" ? "en" : "zh"]])
        voice.start(enableLocalAsr: true)
    }

    // MARK: - 菜单与按钮 Actions

    @objc private func toggleVoice() {
        if isListening {
            let captured = voice.stop()
            stopVoiceAndSubmit(fallbackText: captured)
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
        sendJSON(["type": "settings.update", "data": ["language": lang]])
        setTransientFeedback(
            isEnglish ? "Language: English (en-US)" : "语言已切换为：简体中文 (zh-CN)",
            autoCollapseAfter: 2.5
        )
    }

    @objc private func toggleContinuousVoiceSetting() {
        continuousVoice.toggle()
        UserDefaults.standard.set(continuousVoice, forKey: "opendive.continuousVoice")
        voice.continuousMode = continuousVoice
        refreshVoiceButton()
        rebuildMenus()
        sendJSON(["type": "settings.update", "data": ["continuousVoice": continuousVoice]])
        setTransientFeedback(
            continuousVoice
                ? (isEnglish ? "Continuous voice enabled" : "已开启持续语音输入模式")
                : (isEnglish ? "Continuous voice disabled" : "已关闭持续语音输入模式"),
            autoCollapseAfter: 2.5
        )
        if continuousVoice && !isListening && !isWorking {
            startListeningVoice()
        }
    }

    @objc private func cycleMode() {
        let order = ["drive", "guide", "dry-run"]
        let next = order[((order.firstIndex(of: currentMode) ?? 0) + 1) % order.count]
        currentMode = next
        refreshModeButton()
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
        if composerPanel.isVisible && (composerPanel.isKeyWindow || NSApp.isActive) {
            composerPanel.orderOut(nil)
            yieldFocusToPreviousApp()
        } else {
            activateAndFocusInput()
        }
    }

    @objc private func openWebConsole() {
        if let url = URL(string: "http://127.0.0.1:\(supervisor.port)/?lang=\(currentLanguage)") {
            NSWorkspace.shared.open(url)
        }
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
        overlayView.strokes = []
        overlayView.annotations = []
        overlayView.needsDisplay = true
        layoutComposer(animated: true)
        if isConnected {
            sendJSON(["type": "annotations.clear", "data": [:]])
        }
    }

    @objc private func emergencyStop() {
        if isListening {
            _ = voice.stop()
            isListening = false
            refreshVoiceButton()
        }
        voice.stopPlayback()
        // Optimistically reset stuck states immediately even when disconnected
        isWorking = false
        hasConfirm = false
        lastConfirmReason = nil
        hasAnnotations = false
        overlayView.strokes = []
        overlayView.annotations = []
        overlayView.needsDisplay = true
        refreshOrbState()
        refreshActionButton()
        layoutComposer(animated: true)
        if isConnected {
            sendJSON(["type": "computer.input.nack", "data": ["scope": "stop_button", "reason": isEnglish ? "Stopped by user" : "用户手动停止"]])
        } else {
            setTransientFeedback(isEnglish ? "Stopped (offline)" : "已停止（本地复位）", autoCollapseAfter: 2.0)
        }
    }

    @objc private func approveConfirm() {
        hasConfirm = false
        lastConfirmReason = nil
        if !isConnected { isWorking = false }
        refreshActionButton()
        layoutComposer(animated: true)
        if isConnected {
            sendJSON(["type": "confirm.approve", "data": [:]])
        }
    }

    @objc private func cancelConfirm() {
        hasConfirm = false
        lastConfirmReason = nil
        if !isConnected { isWorking = false }
        refreshOrbState()
        refreshActionButton()
        layoutComposer(animated: true)
        if isConnected {
            sendJSON(["type": "confirm.cancel", "data": [:]])
        } else {
            setTransientFeedback(isEnglish ? "Cancelled" : "已取消", autoCollapseAfter: 2.0)
        }
    }

    @objc private func quitApp() {
        supervisor.shutdownForQuit()
        NSApp.terminate(nil)
    }
}

let wsStr = ProcessInfo.processInfo.environment["OPENDIVE_WS_URL"]
    ?? ProcessInfo.processInfo.environment["SKYDIVE_WS_URL"]
    ?? "ws://127.0.0.1:8765/realtime/od"
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = OpenDiveAppDelegate(wsURL: URL(string: wsStr)!)
app.delegate = delegate
app.run()
