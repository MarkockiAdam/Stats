import Foundation

/// Stats for iOS and macOS apps.
///
/// ```swift
/// Stats.configure(key: "pk_…", endpoint: URL(string: "https://stats.<you>.workers.dev")!)
/// Purchases.shared.attribution.setAttributes(Stats.revenueCatAttributes)   // RevenueCat
/// Stats.track("tipJarOpened", ["source": "settings"])
/// LibraryView().statsScreen("Library")
/// ```
///
/// Privacy: no IDFA, no fingerprinting. The install id is a random UUID kept in the Keychain,
/// so it survives updates; it is not shared with other apps. Nothing needs an ATT prompt.
public enum Stats {
    /// Starts collecting. Call once, early (App init or `application(_:didFinishLaunchingWithOptions:)`).
    public static func configure(key: String, endpoint: URL, options: Options = .init()) {
        Client.configure(key: key, endpoint: endpoint, options: options)
    }

    /// A custom event. Property values: String, Int, Double or Bool (up to 30).
    public static func track(_ name: String, _ properties: [String: PropertyValue] = [:]) {
        Client.shared?.track(name, properties: properties)
    }

    /// Marks a screen as viewed. In SwiftUI use `.statsScreen("Name")`.
    public static func screen(_ name: String, _ properties: [String: PropertyValue] = [:]) {
        Client.shared?.screen(name, properties: properties)
    }

    /// Your own user id, if the app has accounts. `nil` clears it.
    public static func identify(_ userId: String?) {
        Client.shared?.identify(userId)
    }

    /// Call from `onOpenURL` / `application(_:open:)` / Universal Link handlers. A link with
    /// `utm_source`/`utm_campaign` starts a new visit credited to that campaign, and a link
    /// carrying `stats_visitor` (from your website) joins the web and app histories.
    public static func handle(url: URL) {
        Client.shared?.handle(url: url)
    }

    /// Reports an error you caught (shows under Errors, grouped by message).
    public static func error(_ error: Error, _ properties: [String: PropertyValue] = [:]) {
        Client.shared?.reportError(error, properties: properties)
    }

    /// Sends queued events now (they are also sent every 30 seconds and when the app goes to the background).
    public static func flush() {
        Client.shared?.flush()
    }

    /// The random id of this install. Stable across launches and updates.
    public static var installId: String {
        Client.shared?.installId ?? InstallID.load(storage: KeychainStorage())
    }

    /// Attributes to give RevenueCat so its purchases are linked to this install:
    /// `Purchases.shared.attribution.setAttributes(Stats.revenueCatAttributes)`.
    /// Call after `Purchases.configure` and before the first purchase.
    public static var revenueCatAttributes: [String: String] {
        var attrs = ["stats_install_id": installId]
        if let web = Client.shared?.webVisitor { attrs["stats_visitor"] = web }
        return attrs
    }

    /// Stops sending (for example, when a user opts out in your settings). Persists across launches.
    public static var isEnabled: Bool {
        get { !UserDefaults.standard.bool(forKey: Keys.disabled) }
        set {
            UserDefaults.standard.set(!newValue, forKey: Keys.disabled)
            Client.shared?.setEnabled(newValue)
        }
    }

    public struct Options: Sendable {
        /// Sends events at most this often while the app is active.
        public var flushInterval: TimeInterval = 30
        /// A visit ends after this long in the background.
        public var sessionTimeout: TimeInterval = 30 * 60
        /// Track `$open` on every launch and return from background.
        public var trackOpens: Bool = true
        /// Read MetricKit crash and hang reports and send them as `$crash`.
        public var reportCrashes: Bool = true
        /// On iOS, fetch the Apple Search Ads attribution token on first launch (no ATT prompt needed).
        public var searchAdsAttribution: Bool = true
        /// Print what is sent (DEBUG builds only).
        public var debugLogging: Bool = false

        public init() {}
    }

    enum Keys {
        static let disabled = "stats.disabled"
        static let adServicesSent = "stats.adservices.sent"
        static let webVisitor = "stats.webVisitor"
    }
}

/// A property value: `"text"`, `3`, `2.5` or `true` all work as literals.
public enum PropertyValue: Sendable, Equatable, Codable, ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral, ExpressibleByBooleanLiteral {
    case string(String)
    case int(Int)
    case double(Double)
    case bool(Bool)

    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int) { self = .int(value) }
    public init(floatLiteral value: Double) { self = .double(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .int(let i): try c.encode(i)
        case .double(let d): try c.encode(d.isFinite ? d : 0)
        case .bool(let b): try c.encode(b)
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let i = try? c.decode(Int.self) { self = .int(i) }
        else if let d = try? c.decode(Double.self) { self = .double(d) }
        else { self = .string(try c.decode(String.self)) }
    }
}
