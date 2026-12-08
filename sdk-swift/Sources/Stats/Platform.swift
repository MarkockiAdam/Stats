import Foundation
#if canImport(UIKit)
import UIKit
#endif
#if canImport(AppKit)
import AppKit
#endif
#if canImport(AdServices)
import AdServices
#endif
#if canImport(MetricKit)
import MetricKit
#endif
#if canImport(SwiftUI)
import SwiftUI
#endif

enum Device {
    static func info() -> AppInfo {
        let bundle = Bundle.main
        let v = ProcessInfo.processInfo.operatingSystemVersion
        var info = AppInfo(
            version: bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
            build: bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String,
            os: nil,
            os_version: "\(v.majorVersion).\(v.minorVersion)\(v.patchVersion > 0 ? ".\(v.patchVersion)" : "")",
            device: nil,
            model: sysctl("hw.machine"),
            locale: Locale.current.identifier
        )
        #if os(macOS)
        info.os = "macOS"
        info.device = "desktop"
        info.model = sysctl("hw.model") ?? info.model
        #elseif os(visionOS)
        info.os = "visionOS"
        info.device = "desktop"
        #elseif os(tvOS)
        info.os = "tvOS"
        info.device = "desktop"
        #elseif os(iOS)
        info.os = ProcessInfo.processInfo.isiOSAppOnMac ? "macOS" : "iOS"
        // UIDevice is main-actor; the idiom is fixed for the process, so reading it once is fine
        let pad: Bool = Thread.isMainThread
            ? MainActor.assumeIsolated { UIDevice.current.userInterfaceIdiom == .pad }
            : DispatchQueue.main.sync { MainActor.assumeIsolated { UIDevice.current.userInterfaceIdiom == .pad } }
        info.device = pad ? "tablet" : "mobile"
        #endif
        return info
    }

    private static func sysctl(_ name: String) -> String? {
        var size = 0
        guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 0 else { return nil }
        var buf = [UInt8](repeating: 0, count: size)
        guard sysctlbyname(name, &buf, &size, nil, 0) == 0 else { return nil }
        return String(decoding: buf.prefix { $0 != 0 }, as: UTF8.self)
    }
}

/// Apple Search Ads attribution: a token the server exchanges with Apple once, on the first visit.
enum SearchAds {
    static func token() -> String? {
        #if canImport(AdServices) && !os(tvOS) && !targetEnvironment(simulator)
        if #available(iOS 14.3, macOS 11.1, visionOS 1.0, *) {
            return try? AAAttribution.attributionToken()
        }
        #endif
        return nil
    }
}

/// Watches the app going to the background and back.
@MainActor
enum Lifecycle {
    private static var observers: [NSObjectProtocol] = []

    nonisolated static func install(_ client: Client) {
        if Thread.isMainThread {
            MainActor.assumeIsolated { add(client) }
        } else {
            DispatchQueue.main.async { MainActor.assumeIsolated { add(client) } }
        }
    }

    private static func add(_ client: Client) {
        let nc = NotificationCenter.default
        #if canImport(UIKit) && !os(watchOS)
        observers.append(nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            // a few seconds to send what's queued
            MainActor.assumeIsolated {
                var task: UIBackgroundTaskIdentifier = .invalid
                task = UIApplication.shared.beginBackgroundTask(withName: "stats.flush") {
                    UIApplication.shared.endBackgroundTask(task)
                    task = .invalid
                }
                client.didEnterBackground()
                DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
                    if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
                }
            }
        })
        observers.append(nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { _ in client.willEnterForeground() })
        observers.append(nc.addObserver(forName: UIApplication.willTerminateNotification, object: nil, queue: .main) { _ in client.willTerminate() })
        #elseif canImport(AppKit)
        // On the Mac "background" means: no window of the app is active.
        observers.append(nc.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { _ in client.didEnterBackground() })
        observers.append(nc.addObserver(forName: NSApplication.willBecomeActiveNotification, object: nil, queue: .main) { _ in client.willEnterForeground() })
        observers.append(nc.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { _ in client.willTerminate() })
        #endif
    }
}

/// MetricKit delivers crash and hang reports once a day (on the next launch after a crash).
/// Counts only: keep Crashlytics or Sentry if you need symbolicated stack traces.
enum Crashes {
    nonisolated(unsafe) private static var subscriber: AnyObject?

    static func install(_ client: Client) {
        #if canImport(MetricKit) && !os(tvOS)
        if #available(iOS 14.0, macOS 12.0, visionOS 1.0, *) {
            let s = CrashSubscriber(client: client)
            subscriber = s
            MXMetricManager.shared.add(s)
        }
        #endif
    }
}

#if canImport(MetricKit) && !os(tvOS)
@available(iOS 14.0, macOS 12.0, visionOS 1.0, *)
final class CrashSubscriber: NSObject, MXMetricManagerSubscriber, @unchecked Sendable {
    let client: Client
    init(client: Client) { self.client = client }

    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        for payload in payloads {
            for crash in payload.crashDiagnostics ?? [] {
                var p: [String: PropertyValue] = ["kind": "crash", "app_version": .string(crash.applicationVersion)]
                let type = crash.exceptionType.map { "EXC \($0)" } ?? ""
                let signal = crash.signal.map { "signal \($0)" } ?? ""
                let reason = crash.terminationReason ?? ""
                p["message"] = .string(String([type, signal, reason].filter { !$0.isEmpty }.joined(separator: " · ").prefix(300)))
                if let frame = Self.topFrame(crash.callStackTree.jsonRepresentation()) { p["source"] = .string(frame) }
                client.reportCrash(p, at: payload.timeStampEnd)
            }
            for hang in payload.hangDiagnostics ?? [] {
                let p: [String: PropertyValue] = [
                    "kind": "hang",
                    "app_version": .string(hang.applicationVersion),
                    "message": .string("Hang \(Int(hang.hangDuration.converted(to: .seconds).value))s"),
                ]
                client.reportCrash(p, at: payload.timeStampEnd)
            }
        }
    }

    /// "BookWorm+0x1a2b": first frame of the crashed thread in the app's own binary, for grouping.
    static func topFrame(_ json: Data) -> String? {
        guard let root = try? JSONSerialization.jsonObject(with: json) as? [String: Any],
              let stacks = root["callStacks"] as? [[String: Any]] else { return nil }
        let crashed = stacks.first { ($0["threadAttributed"] as? Bool) == true } ?? stacks.first
        var frames = (crashed?["callStackRootFrames"] as? [[String: Any]]) ?? []
        let app = Bundle.main.executableURL?.lastPathComponent
        while let f = frames.first {
            if let name = f["binaryName"] as? String, app == nil || name == app {
                return "\(name)+\(f["offsetIntoBinaryTextSegment"] ?? 0)"
            }
            frames = (f["subFrames"] as? [[String: Any]]) ?? []
        }
        return nil
    }
}
#endif

#if canImport(SwiftUI)
public extension View {
    /// Tracks this view as a screen each time it appears.
    func statsScreen(_ name: String, _ properties: [String: PropertyValue] = [:]) -> some View {
        onAppear { Stats.screen(name, properties) }
    }
}
#endif
