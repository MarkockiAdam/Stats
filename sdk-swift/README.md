# Stats Swift SDK

iOS 15+, macOS 12+ (also tvOS, visionOS). No dependencies, no IDFA, no ATT prompt.

## Install

Xcode → File → Add Package Dependencies → **Add Local…** → choose this `sdk-swift` folder.
(Swift Package Manager only fetches packages from a repository's root, so adding it by
URL needs the SDK in its own repository; local is simplest for your own apps.)

## Set up

```swift
import Stats

@main
struct BookWormApp: App {
    init() {
        Stats.configure(key: "pk_…", endpoint: URL(string: "https://stats.<you>.workers.dev")!)
        // RevenueCat: link purchases to this install (after Purchases.configure)
        Purchases.shared.attribution.setAttributes(Stats.revenueCatAttributes)
    }
    var body: some Scene {
        WindowGroup {
            ContentView()
                .onOpenURL { Stats.handle(url: $0) }   // campaign links and links from your website
        }
    }
}
```

## Use

```swift
Stats.track("bookAdded", ["source": "scan"])
LibraryView().statsScreen("Library")
Stats.error(error)
Stats.isEnabled = false   // opt-out switch for your settings screen
```

What happens on its own: `$open` on launch and after 30 minutes in the background,
Apple Search Ads attribution on first launch, MetricKit crash and hang counts,
batching every 30 seconds and on backgrounding, an on-disk queue for offline use.
