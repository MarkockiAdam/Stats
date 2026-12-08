import XCTest
@testable import Stats

final class FakeTransport: Transport, @unchecked Sendable {
    private let lock = NSLock()
    private var _bodies: [[String: Any]] = []
    var statuses: [Int?] = []
    var bodies: [[String: Any]] { lock.withLock { _bodies } }

    func post(_ url: URL, body: Data) async -> Int? {
        lock.withLock {
            _bodies.append((try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:])
            return statuses.isEmpty ? 202 : statuses.removeFirst()
        }
    }
}

final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var t = Date(timeIntervalSince1970: 1_800_000_000)
    var now: Date { lock.withLock { t } }
    func advance(_ s: TimeInterval) { lock.withLock { t = t.addingTimeInterval(s) } }
}

final class StatsTests: XCTestCase {
    var defaults: UserDefaults!
    var dir: URL!

    override func setUp() {
        defaults = UserDefaults(suiteName: "stats-tests-\(UUID().uuidString)")!
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("stats-\(UUID().uuidString)")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: dir)
    }

    func makeClient(_ transport: FakeTransport = FakeTransport(), storage: SecureStorage = MemoryStorage(), clock: Clock = Clock(), options: Stats.Options = .init()) -> Client {
        Client(
            key: "pk_proj_prop",
            endpoint: URL(string: "https://stats.example.workers.dev")!,
            options: options,
            storage: storage,
            transport: transport,
            defaults: defaults,
            directory: dir,
            app: AppInfo(version: "1.2", build: "42", os: "iOS", os_version: "26.1", device: "mobile", model: "iPhone17,1", locale: "en_US"),
            now: { clock.now }
        )
    }

    func waitFor(_ condition: () -> Bool, timeout: TimeInterval = 2) {
        let end = Date().addingTimeInterval(timeout)
        while !condition() && Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
    }

    func testInstallIdIsStableAndValid() {
        let storage = MemoryStorage()
        let a = InstallID.load(storage: storage, defaults: defaults)
        let b = InstallID.load(storage: storage, defaults: defaults)
        XCTAssertEqual(a, b)
        XCTAssertTrue(InstallID.valid(a))
        // Keychain lost but defaults copy kept: same id
        XCTAssertEqual(InstallID.load(storage: MemoryStorage(), defaults: defaults), a)
        XCTAssertFalse(InstallID.valid("short"))
        XCTAssertFalse(InstallID.valid("has spaces in it"))
    }

    func testBatchMatchesServerContract() throws {
        let t = FakeTransport()
        let c = makeClient(t)
        c.track("tipJarOpened", properties: ["source": "settings", "count": 3, "pro": true, "score": 2.5])
        c.screen("Library", properties: [:])
        c.identify("user-1")
        c.flush()
        waitFor { !t.bodies.isEmpty }
        let body = try XCTUnwrap(t.bodies.first)
        XCTAssertEqual(body["k"] as? String, "pk_proj_prop")
        XCTAssertEqual(body["install_id"] as? String, c.installId)
        XCTAssertEqual(body["user_id"] as? String, "user-1")
        XCTAssertEqual((body["app"] as? [String: Any])?["version"] as? String, "1.2")
        let events = try XCTUnwrap(body["events"] as? [[String: Any]])
        XCTAssertEqual(events.map { $0["n"] as? String }, ["tipJarOpened", "screen"])
        XCTAssertEqual(events[0]["ts"] as? Int64, 1_800_000_000_000)
        XCTAssertEqual(events[0]["sid"] as? String, c.currentSession)
        XCTAssertEqual((events[0]["p"] as? [String: Any])?["count"] as? Int, 3)
        XCTAssertEqual((events[0]["p"] as? [String: Any])?["pro"] as? Bool, true)
        XCTAssertEqual(events[1]["screen"] as? String, "Library")
        waitFor { c.pendingCount == 0 }
        XCTAssertEqual(c.pendingCount, 0)
    }

    func testReservedNamesAreRefused() {
        let c = makeClient()
        c.track("$open", properties: [:])
        c.track("  ", properties: [:])
        XCTAssertEqual(c.pendingCount, 0)
    }

    func testNewSessionAfterLongBackground() {
        let clock = Clock()
        let c = makeClient(clock: clock)
        let first = c.currentSession
        c.didEnterBackground()
        clock.advance(60)
        c.willEnterForeground()
        XCTAssertEqual(c.currentSession, first, "a short break continues the visit")
        c.didEnterBackground()
        clock.advance(31 * 60)
        c.willEnterForeground()
        XCTAssertNotEqual(c.currentSession, first)
        XCTAssertEqual(c.pending.last?.n, "$open")
    }

    func testFailedSendsAreKeptAndRetried() {
        let t = FakeTransport()
        t.statuses = [nil, 503, 202]
        let clock = Clock()
        let c = makeClient(t, clock: clock)
        c.track("a", properties: [:])
        c.flush()
        waitFor { t.bodies.count == 1 }
        c.waitIdle()
        XCTAssertEqual(c.pendingCount, 1)
        c.flush()
        waitFor { t.bodies.count == 2 }
        c.waitIdle()
        XCTAssertEqual(c.pendingCount, 1)
        c.flush()
        waitFor { c.pendingCount == 0 }
        XCTAssertEqual(c.pendingCount, 0)
    }

    func testRejectedBatchIsDropped() {
        let t = FakeTransport()
        t.statuses = [400]
        let c = makeClient(t)
        c.track("a", properties: [:])
        c.flush()
        waitFor { c.pendingCount == 0 }
        XCTAssertEqual(c.pendingCount, 0)
    }

    func testQueueSurvivesRestart() {
        let t = FakeTransport()
        t.statuses = [nil]
        let storage = MemoryStorage()
        let c = makeClient(t, storage: storage)
        c.track("offline", properties: [:])
        c.didEnterBackground() // saves and tries to send (fails)
        waitFor { t.bodies.count == 1 }
        c.waitIdle()
        let again = makeClient(FakeTransport(), storage: storage)
        XCTAssertEqual(again.pending.map(\.n), ["offline"])
        XCTAssertEqual(again.installId, c.installId)
    }

    func testCampaignLinkStartsVisitAndKeepsWebVisitor() {
        let t = FakeTransport()
        t.statuses = [nil, nil, nil]
        let c = makeClient(t)
        let before = c.currentSession
        c.handle(url: URL(string: "bookworm://open?utm_source=newsletter&utm_campaign=dec&stats_visitor=stv_abc&other=1")!)
        c.waitIdle()
        XCTAssertNotEqual(c.currentSession, before)
        let open = c.pending.last { $0.n == "$open" }
        XCTAssertEqual(open?.p?["utm_source"], "newsletter")
        XCTAssertEqual(open?.p?["stats_visitor"], "stv_abc")
        XCTAssertNil(open?.p?["other"])
        XCTAssertEqual(c.webVisitor, "stv_abc")
    }

    func testSearchAdsTokenSentOnceThenForgotten() {
        let t = FakeTransport()
        let c = makeClient(t)
        c.setAdServicesToken("tok123")
        c.track("a", properties: [:])
        c.flush()
        waitFor { c.pendingCount == 0 }
        c.track("b", properties: [:])
        c.flush()
        waitFor { t.bodies.count == 2 }
        XCTAssertEqual(t.bodies[0]["adservices_token"] as? String, "tok123")
        XCTAssertNil(t.bodies[1]["adservices_token"])
        XCTAssertTrue(defaults.bool(forKey: Stats.Keys.adServicesSent))
    }

    func testDisablingDropsQueueAndStopsTracking() {
        let c = makeClient()
        c.track("a", properties: [:])
        c.setEnabled(false)
        c.track("b", properties: [:])
        XCTAssertEqual(c.pendingCount, 0)
    }

    func testLongStringsAreCut() {
        let c = makeClient()
        c.track("a", properties: ["long": .string(String(repeating: "x", count: 1000))])
        guard case .string(let s)? = c.pending.first?.p?["long"] else { return XCTFail("missing") }
        XCTAssertEqual(s.count, 300)
    }
}
