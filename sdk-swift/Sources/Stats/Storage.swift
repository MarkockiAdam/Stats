import Foundation
#if canImport(Security)
import Security
#endif

/// Where the install id is kept. The Keychain survives app updates (and, on iOS, usually a reinstall).
protocol SecureStorage: Sendable {
    func read(_ key: String) -> String?
    func write(_ key: String, _ value: String) -> Bool
}

struct KeychainStorage: SecureStorage {
    let service = "dev.stats.sdk"

    func read(_ key: String) -> String? {
        #if canImport(Security)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
        #else
        return nil
        #endif
    }

    func write(_ key: String, _ value: String) -> Bool {
        #if canImport(Security)
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        SecItemDelete(base as CFDictionary)
        var add = base
        add[kSecValueData as String] = Data(value.utf8)
        // readable in the background after the first unlock; never synced to other devices
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
        #else
        return false
        #endif
    }
}

/// For tests, and the fallback when the Keychain is unavailable.
final class MemoryStorage: SecureStorage, @unchecked Sendable {
    private var values: [String: String] = [:]
    private let lock = NSLock()
    init(_ initial: [String: String] = [:]) { values = initial }
    func read(_ key: String) -> String? { lock.withLock { values[key] } }
    func write(_ key: String, _ value: String) -> Bool { lock.withLock { values[key] = value }; return true }
}

enum InstallID {
    static let key = "install_id"
    private static let defaultsKey = "stats.install_id"

    /// Reads the install id, creating it on first launch.
    static func load(storage: SecureStorage, defaults: UserDefaults = .standard) -> String {
        if let id = storage.read(key), valid(id) { return id }
        // Keychain unreadable (e.g. before first unlock): fall back to a copy in defaults.
        if let id = defaults.string(forKey: defaultsKey), valid(id) {
            _ = storage.write(key, id)
            return id
        }
        let id = UUID().uuidString.lowercased()
        _ = storage.write(key, id)
        defaults.set(id, forKey: defaultsKey)
        return id
    }

    static func valid(_ id: String) -> Bool {
        (8...64).contains(id.count) && id.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
    }
}

/// Events waiting to be sent, kept in a file so nothing is lost when the app is killed or offline.
final class EventQueue: @unchecked Sendable {
    private let url: URL?
    private(set) var events: [Event] = []
    let capacity: Int

    init(directory: URL?, capacity: Int = 1000) {
        self.capacity = capacity
        if let directory {
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            url = directory.appendingPathComponent("queue.json")
        } else {
            url = nil
        }
        if let url, let data = try? Data(contentsOf: url), let saved = try? JSONDecoder().decode([Event].self, from: data) {
            events = saved
        }
    }

    static var defaultDirectory: URL? {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?.appendingPathComponent("Stats", isDirectory: true)
    }

    func append(_ e: Event) {
        events.append(e)
        // never grow without bound: drop the oldest
        if events.count > capacity { events.removeFirst(events.count - capacity) }
    }

    func peek(_ n: Int) -> [Event] { Array(events.prefix(n)) }

    func remove(_ n: Int) { events.removeFirst(min(n, events.count)) }

    func save() {
        guard let url else { return }
        if events.isEmpty {
            try? FileManager.default.removeItem(at: url)
            return
        }
        if let data = try? JSONEncoder().encode(events) {
            try? data.write(to: url, options: [.atomic])
        }
    }
}

struct Event: Codable, Equatable, Sendable {
    var n: String
    var ts: Int64
    var sid: String
    var screen: String?
    var p: [String: PropertyValue]?
    var d: Int?
}
