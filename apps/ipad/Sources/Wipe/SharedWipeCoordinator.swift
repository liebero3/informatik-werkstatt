import Foundation
import Security
import UIKit
import WebKit

/// Callback hooks allowing `SharedWipeCoordinator` to orchestrate the 7-step
/// Grade-6 Shared iPad wipe (`< 200 ms`) without coupling to concrete view controllers.
@MainActor
public protocol SharedWipeDelegate: AnyObject {
    /// Cancels any in-flight app-owned network or background save tasks.
    func cancelPendingTasksForWipe()
    /// Clears in-memory Bearer/session tokens (never touches device-attest keys).
    func clearInMemoryAuthTokens()
    /// Destroys the active `WKWebView` (terminating its WebContent XPC heap) and
    /// mounts a fresh landing / QR-login view backed by `dataStore`.
    func rebuildCleanWebView(using dataStore: WKWebsiteDataStore)
}

/// Result summary emitted after a 7-step shared-device wipe completes.
public struct SharedWipeReport: Sendable, Equatable {
    public let completedAt: Date
    public let durationMs: Int
    public let removedTempFiles: Int
    public let usedNonPersistentStore: Bool

    public init(
        completedAt: Date,
        durationMs: Int,
        removedTempFiles: Int,
        usedNonPersistentStore: Bool
    ) {
        self.completedAt = completedAt
        self.durationMs = durationMs
        self.removedTempFiles = removedTempFiles
        self.usedNonPersistentStore = usedNonPersistentStore
    }
}

/// Coordinates the 7-step Grade-6 Shared iPad Wipe (`< 200 ms`):
/// 1. Cancel pending network and background tasks
/// 2. Reset in-memory auth tokens and app-owned user-session Keychain items
///    (preserving device-attest Keychain namespace `de.oide.ipad.device-attest`)
/// 3. Clear `WKWebsiteDataStore.default()` (cookies, caches, localStorage, IndexedDB)
///    and allocate a fresh `.nonPersistent()` data store when `sharedDevice == true`
/// 4. Clear `UIPasteboard.general.items = []`
/// 5. Purge temporary files under `FileManager.default.temporaryDirectory`
/// 6. Reset `URLCache.shared.removeAllCachedResponses()`
/// 7. Reload clean landing/QR-login screen and report non-PII wipe timestamp to Jamf feedback
@MainActor
public final class SharedWipeCoordinator {
    /// Keychain service namespace for ephemeral student session secrets (wiped).
    public static let userSessionKeychainService = "de.oide.ipad.user-session"
    /// Keychain service namespace for hardware App Attest key ID (preserved across wipes!).
    public static let deviceAttestKeychainService = "de.oide.ipad.device-attest"

    private let configStore: ManagedConfigStore
    private let fileManager: FileManager
    private weak var delegate: SharedWipeDelegate?
    private var isWiping = false

    public init(
        configStore: ManagedConfigStore,
        delegate: SharedWipeDelegate? = nil,
        fileManager: FileManager = .default
    ) {
        self.configStore = configStore
        self.delegate = delegate
        self.fileManager = fileManager
    }

    public func setDelegate(_ delegate: SharedWipeDelegate?) {
        self.delegate = delegate
    }

    /// Executes the 7-step wipe sequence atomically on the main actor.
    @discardableResult
    public func executeWipe(aacAvailable: Bool) async -> SharedWipeReport {
        if isWiping {
            return SharedWipeReport(
                completedAt: Date(),
                durationMs: 0,
                removedTempFiles: 0,
                usedNonPersistentStore: configStore.current.sharedDevice
            )
        }
        isWiping = true
        defer { isWiping = false }

        let startedAt = Date()

        // Step 1: Cancel pending network and background tasks.
        delegate?.cancelPendingTasksForWipe()

        // Step 2: Reset in-memory auth tokens and app-owned user-session Keychain items.
        delegate?.clearInMemoryAuthTokens()
        clearUserSessionKeychain()

        // Step 3: Clear WKWebsiteDataStore.default() and prepare fresh non-persistent store.
        await clearDefaultWebsiteDataStore()
        let nextDataStore: WKWebsiteDataStore = configStore.current.sharedDevice
            ? .nonPersistent()
            : .default()

        // Step 4: Clear system clipboard so no student code or credentials leak.
        UIPasteboard.general.items = []

        // Step 5: Purge temporary files under FileManager.default.temporaryDirectory.
        let removedTempFiles = purgeTemporaryDirectory()

        // Step 6: Reset shared URLCache.
        URLCache.shared.removeAllCachedResponses()

        // Step 7: Rebuild clean landing / QR-login WebView and report non-PII wipe timestamp.
        delegate?.rebuildCleanWebView(using: nextDataStore)
        let completedAt = Date()
        configStore.recordWipeCompleted(at: completedAt, aacAvailable: aacAvailable)

        let durationMs = max(0, Int(completedAt.timeIntervalSince(startedAt) * 1000.0))
        return SharedWipeReport(
            completedAt: completedAt,
            durationMs: durationMs,
            removedTempFiles: removedTempFiles,
            usedNonPersistentStore: configStore.current.sharedDevice
        )
    }

    /// Deletes only Keychain items owned by `userSessionKeychainService`, never touching
    /// `deviceAttestKeychainService` or other system items.
    private func clearUserSessionKeychain() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.userSessionKeychainService,
        ]
        SecItemDelete(query as CFDictionary)
    }

    private func clearDefaultWebsiteDataStore() async {
        let dataTypes = WKWebsiteDataStore.allWebsiteDataTypes()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            WKWebsiteDataStore.default().removeData(
                ofTypes: dataTypes,
                modifiedSince: .distantPast
            ) {
                continuation.resume()
            }
        }
    }

    private func purgeTemporaryDirectory() -> Int {
        let tempDir = fileManager.temporaryDirectory
        guard let entries = try? fileManager.contentsOfDirectory(
            at: tempDir,
            includingPropertiesForKeys: nil,
            options: []
        ) else {
            return 0
        }
        var removed = 0
        for itemUrl in entries {
            if (try? fileManager.removeItem(at: itemUrl)) != nil {
                removed += 1
            }
        }
        return removed
    }
}
