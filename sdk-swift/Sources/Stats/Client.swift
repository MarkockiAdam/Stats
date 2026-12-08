import Foundation

/// Sends a batch. Swapped out in tests.
protocol Transport: Sendable {
    /// Returns the HTTP status, or nil when the request failed (offline, timeout).
    func post(_ url: URL, body: Data) async -> Int?
}

struct URLSessionTransport: Transport {
    func post(_ url: URL, body: Data) async -> Int? {
        var req = URLRequest(url: url, timeoutInterval: 20)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.httpBody = body
        do {
            let (_, res) = try await URLSession.shared.data(for: req)
            return (res as? HTTPURLResponse)?.statusCode
        } catch {
            return nil
        }
    }
}

struct AppInfo: Codable, Equatable, Sendable {
    var version: String?
    var build: String?
    var os: String?
    var os_version: String?
    var device: String?
    var model: String?
    var locale: String?
}

struct Batch: Encodable {
    let k: String
    let install_id: String
    let user_id: String?
    let app: AppInfo
    let adservices_token: String?
    let events: [Event]
}

/// All state lives on one serial queue, so calls from any thread keep their order.
final class Client: @unchecked Sendable {
    nonisolated(unsafe) static var shared: Client?
    private static let lock = NSLock()

    let key: String
    let endpoint: URL
    let options: Stats.Options
    let installId: String
    private let transport: Transport
    private let defaults: UserDefaults
    private let queue = DispatchQueue(label: "dev.stats.client")
    private let events: EventQueue
    private let app: AppInfo
    private let now: @Sendable () -> Date

    // state (queue only)
    private var sessionId: String
    private var backgroundedAt: Date?
    private var userId: String?
    private var enabled: Bool
    private var sending = false
    private var retryAfter: Date = .distantPast
    private var failures = 0
    private var adServicesToken: String?
    private var timer: DispatchSourceTimer?
    private var lastScreen: (name: String, at: Date)?
    private var _webVisitor: String?

    static func configure(key: String, endpoint: URL, options: Stats.Options) {
        lock.lock()
        defer { lock.unlock() }
        if shared != nil {
            log(options, "Stats.configure called twice; ignoring the second call")
            return
        }
        let c = Client(key: key, endpoint: endpoint, options: options)
        shared = c
        c.start()
        Lifecycle.install(c)
        if options.reportCrashes { Crashes.install(c) }
    }

    init(
        key: String,
        endpoint: URL,
        options: Stats.Options,
        storage: SecureStorage = KeychainStorage(),
        transport: Transport = URLSessionTransport(),
        defaults: UserDefaults = .standard,
        directory: URL? = EventQueue.defaultDirectory,
        app: AppInfo = Device.info(),
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.key = key
        self.endpoint = endpoint.appendingPathComponent("e/app")
        self.options = options
        self.transport = transport
        self.defaults = defaults
        self.installId = InstallID.load(storage: storage, defaults: defaults)
        self.events = EventQueue(directory: directory)
        self.app = app
        self.now = now
        self.sessionId = UUID().uuidString.lowercased()
        self.enabled = !defaults.bool(forKey: Stats.Keys.disabled)
        self._webVisitor = defaults.string(forKey: Stats.Keys.webVisitor)
        if !key.hasPrefix("pk_") { Client.log(options, "Stats: the key should start with pk_ (copy it from the property's install page)") }
    }

    var webVisitor: String? { queue.sync { _webVisitor } }

    func start() {
        queue.async {
            if self.options.trackOpens { self.enqueue("$open", props: ["launch": true]) }
            self.startTimer()
        }
        if options.searchAdsAttribution && !defaults.bool(forKey: Stats.Keys.adServicesSent) {
            Task.detached(priority: .utility) {
                let token = SearchAds.token()
                self.queue.async { self.adServicesToken = token }
            }
        }
    }

    // ───── public calls ─────

    func track(_ name: String, properties: [String: PropertyValue]) {
        let n = name.trimmingCharacters(in: .whitespaces)
        guard !n.isEmpty, !n.hasPrefix("$") else {
            Client.log(options, "Stats.track: event names can't be empty or start with $")
            return
        }
        let t = now()
        queue.async { self.enqueue(String(n.prefix(100)), props: properties, at: t) }
    }

    func screen(_ name: String, properties: [String: PropertyValue]) {
        let t = now()
        queue.async {
            if let last = self.lastScreen, last.name == name, t.timeIntervalSince(last.at) < 1 { return } // SwiftUI may call onAppear twice
            self.lastScreen = (name, t)
            self.enqueue("screen", screen: String(name.prefix(200)), props: properties, at: t)
        }
    }

    func identify(_ id: String?) {
        queue.async { self.userId = id.map { String($0.prefix(200)) } }
    }

    func reportError(_ error: Error, properties: [String: PropertyValue]) {
        let ns = error as NSError
        var p = properties
        p["message"] = .string(String("\(ns.domain) \(ns.code): \(ns.localizedDescription)".prefix(300)))
        p["source"] = .string(String(describing: type(of: error)))
        let t = now()
        let props = p
        queue.async { self.enqueue("$error", props: props, at: t) }
    }

    func reportCrash(_ props: [String: PropertyValue], at date: Date) {
        queue.async {
            self.enqueue("$crash", props: props, at: date)
            self.events.save()
        }
    }

    func handle(url: URL) {
        guard let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return }
        var p: [String: PropertyValue] = [:]
        for item in items {
            guard let v = item.value, !v.isEmpty else { continue }
            switch item.name {
            case "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "stats_visitor":
                p[item.name] = .string(String(v.prefix(200)))
            default: break
            }
        }
        guard !p.isEmpty else { return }
        let t = now()
        let found = p
        queue.async {
            let p = found
            if case .string(let v)? = p["stats_visitor"] {
                self._webVisitor = v
                self.defaults.set(v, forKey: Stats.Keys.webVisitor)
            }
            // a campaign link starts a new visit, credited to the campaign
            if p["utm_source"] != nil || p["utm_campaign"] != nil { self.sessionId = UUID().uuidString.lowercased() }
            var props = p
            props["link"] = .bool(true)
            self.enqueue("$open", props: props, at: t)
            self.sendNow()
        }
    }

    func setEnabled(_ on: Bool) {
        queue.async {
            self.enabled = on
            if !on {
                self.events.remove(self.events.events.count)
                self.events.save()
            }
        }
    }

    func flush() { queue.async { self.sendNow(force: true) } }

    // ───── lifecycle (called by Lifecycle) ─────

    func didEnterBackground() {
        let t = now()
        queue.async {
            self.backgroundedAt = t
            self.events.save()
            self.sendNow(force: true)
        }
    }

    func willEnterForeground() {
        let t = now()
        queue.async {
            if let b = self.backgroundedAt, t.timeIntervalSince(b) > self.options.sessionTimeout {
                self.sessionId = UUID().uuidString.lowercased()
                if self.options.trackOpens { self.enqueue("$open", props: [:], at: t) }
            }
            self.backgroundedAt = nil
        }
    }

    func willTerminate() {
        queue.sync { self.events.save() }
    }

    // ───── internals (queue only) ─────

    private func enqueue(_ name: String, screen: String? = nil, props: [String: PropertyValue], at date: Date? = nil) {
        guard enabled else { return }
        let t = date ?? now()
        var p = props.isEmpty ? nil : Dictionary(props.prefix(30).map { ($0.key, Client.clean($0.value)) }, uniquingKeysWith: { a, _ in a })
        if p?.isEmpty == true { p = nil }
        events.append(Event(n: name, ts: Int64(t.timeIntervalSince1970 * 1000), sid: sessionId, screen: screen, p: p, d: nil))
        Client.log(options, "Stats ← \(name)\(screen.map { " \($0)" } ?? "")")
        if events.events.count >= 50 { sendNow() } else if events.events.count % 10 == 0 { events.save() }
    }

    private static func clean(_ v: PropertyValue) -> PropertyValue {
        if case .string(let s) = v, s.count > 300 { return .string(String(s.prefix(300))) }
        return v
    }

    private func startTimer() {
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 5, repeating: options.flushInterval, leeway: .seconds(5))
        t.setEventHandler { [weak self] in self?.sendNow() }
        t.resume()
        timer = t
    }

    /// Sends up to 100 events. Failed sends are retried with backoff; the queue file keeps them meanwhile.
    func sendNow(force: Bool = false) {
        guard enabled, !sending, !events.events.isEmpty else { return }
        if !force && now() < retryAfter { return }
        let batch = events.peek(100)
        let token = adServicesToken
        let body: Data
        do {
            body = try JSONEncoder().encode(Batch(k: key, install_id: installId, user_id: userId, app: app, adservices_token: token, events: batch))
        } catch {
            events.remove(batch.count)
            return
        }
        sending = true
        let transport = self.transport
        let url = endpoint
        Task.detached(priority: .utility) {
            let status = await transport.post(url, body: body)
            self.queue.async { self.finished(count: batch.count, status: status, sentToken: token) }
        }
    }

    private func finished(count: Int, status: Int?, sentToken: String?) {
        sending = false
        switch status {
        case .some(200..<300):
            events.remove(count)
            failures = 0
            retryAfter = .distantPast
            if sentToken != nil {
                adServicesToken = nil
                defaults.set(true, forKey: Stats.Keys.adServicesSent)
            }
            events.save()
            Client.log(options, "Stats → sent \(count)")
            if !events.events.isEmpty { sendNow() }
        case .some(400), .some(413):
            // the server can't use this batch (bad key or payload): drop it rather than retry forever
            events.remove(count)
            events.save()
            Client.log(options, "Stats: batch rejected (\(status!)); check the key")
        default:
            failures += 1
            retryAfter = now().addingTimeInterval(min(600, pow(2, Double(failures)) * 5))
            events.save()
            Client.log(options, "Stats: send failed (\(status.map(String.init) ?? "offline")), retrying later")
        }
    }

    // test hooks
    var pendingCount: Int { queue.sync { events.events.count } }
    var pending: [Event] { queue.sync { events.events } }
    var currentSession: String { queue.sync { sessionId } }
    func setAdServicesToken(_ t: String?) { queue.sync { adServicesToken = t } }
    func waitIdle() { queue.sync {} }

    static func log(_ options: Stats.Options, _ message: @autoclosure () -> String) {
        #if DEBUG
        if options.debugLogging { print(message()) }
        #endif
    }
}
