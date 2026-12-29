import CryptoKit
import Foundation
import UIKit

/// Delegate bridge used by `BackgroundSaveManager` to request dirty snapshots from
/// `window.oideNative` and deliver `NativeSaveAckEvent` notifications back to JS.
@MainActor
public protocol BackgroundSaveBridgeDelegate: AnyObject {
    func requestDirtySnapshotsFromWeb(timeoutSeconds: TimeInterval) async -> [NativeDirtyFileSnapshot]
    func emitNativeSaveAckToWeb(_ ack: NativeSaveAckEvent)
    func currentBearerToken() -> String?
}

/// Handles lossless iPadOS cover-close / backgrounding saves without the 64 KiB
/// browser `keepalive` cap. Always ends its `UIBackgroundTaskIdentifier` cleanly
/// to guarantee zero iOS watchdog kills.
@MainActor
public final class BackgroundSaveManager {
    public static let backgroundTaskName = "oide.flushSave"
    public static let defaultTimeoutSeconds: TimeInterval = 12.0
    /// How long `flushBeforeWipe()` keeps retrying, e.g. until the iPad is back on Wi-Fi.
    public static let wipeRetrySeconds: TimeInterval = 10.0
    /// Hard limit for `flushBeforeWipe()`, also if the server accepts uploads but never answers.
    public static let wipeFlushLimitSeconds: TimeInterval = 30.0

    private let configStore: ManagedConfigStore
    private let urlSession: URLSession
    private weak var delegate: BackgroundSaveBridgeDelegate?

    private nonisolated(unsafe) var observers: [NSObjectProtocol] = []
    private var activeTask: Task<Void, Never>?
    private var activeFlushTask: Task<NativeFlushOfflineResult, Never>?
    private var activeBackgroundTaskId: UIBackgroundTaskIdentifier = .invalid
    private var isFlushingBeforeWipe = false
    private var purgeGeneration: UInt64 = 0
    private var pendingOfflineQueue: [NativeDirtyFileSnapshot] = []
    private var pendingAcksForWeb: [NativeSaveAckEvent] = []
    private var offlineEncryptionKey: SymmetricKey?

    public var pendingOfflineSaveCount: Int {
        pendingOfflineQueue.count
    }

    private static func makeDefaultEphemeralSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        return URLSession(configuration: config)
    }

    public init(
        configStore: ManagedConfigStore,
        delegate: BackgroundSaveBridgeDelegate? = nil,
        urlSession: URLSession? = nil
    ) {
        self.configStore = configStore
        self.delegate = delegate
        self.urlSession = urlSession ?? Self.makeDefaultEphemeralSession()
        registerLifecycleObservers()
    }

    deinit {
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    public func setDelegate(_ delegate: BackgroundSaveBridgeDelegate?) {
        self.delegate = delegate
    }

    /// Cancels all in-flight flush tasks (both background and direct `flushNow()` calls),
    /// ends any active `UIBackgroundTaskIdentifier` synchronously, increments `purgeGeneration`
    /// so stale async continuations cannot repopulate state, and wipes all queues/acks/files.
    public func cancelAllAndPurgeQueue() {
        purgeGeneration &+= 1
        activeFlushTask?.cancel()
        activeFlushTask = nil
        endBackgroundTaskIfNeeded(cancelTask: true)
        pendingOfflineQueue.removeAll()
        pendingAcksForWeb.removeAll()
        offlineEncryptionKey = nil
        purgeEncryptedOfflineFile()
    }

    /// Delivers any acknowledgements that completed while the app was backgrounded
    /// back to the active WebView once the app returns to the foreground.
    public func drainPendingAcksForWeb() {
        guard !pendingAcksForWeb.isEmpty else { return }
        let queued = pendingAcksForWeb
        pendingAcksForWeb.removeAll()
        for ack in queued {
            delegate?.emitNativeSaveAckToWeb(ack)
        }
    }

    /// Flushes dirty files from the active web workbench and any queued offline saves.
    /// Serializes concurrent callers and guards all post-`await` mutations against
    /// `cancelAllAndPurgeQueue()` via `purgeGeneration`.
    public func flushNow(
        timeoutSeconds: TimeInterval = BackgroundSaveManager.defaultTimeoutSeconds
    ) async -> NativeFlushOfflineResult {
        if let existingTask = activeFlushTask {
            return await existingTask.value
        }

        let generation = purgeGeneration
        let task = Task<NativeFlushOfflineResult, Never> { @MainActor [weak self] in
            guard let self else {
                return NativeFlushOfflineResult(flushedCount: 0, remainingCount: 0)
            }
            return await self.executeTrackedFlush(
                timeoutSeconds: timeoutSeconds,
                generation: generation
            )
        }
        activeFlushTask = task
        let result = await task.value
        if activeFlushTask == task {
            activeFlushTask = nil
        }
        return result
    }

    /// Last chance to save before an idle wipe: repeats the flush while changes remain, because
    /// the iPad is often not back on Wi-Fi yet when it wakes up. Always returns in the end.
    public func flushBeforeWipe() async {
        let generation = purgeGeneration
        let limit = Task { @MainActor [weak self] in
            try await Task.sleep(for: .seconds(Self.wipeFlushLimitSeconds), clock: .suspending)
            try Task.checkCancellation()
            self?.cancelAllAndPurgeQueue()
        }
        isFlushingBeforeWipe = true
        defer {
            isFlushingBeforeWipe = false
            limit.cancel()
        }

        // A flush that was suspended together with the app only reports its old result and
        // does not contain later edits.
        if let suspendedTask = activeFlushTask {
            _ = await suspendedTask.value
            if activeFlushTask == suspendedTask {
                activeFlushTask = nil
            }
        }

        let retryUntil = SuspendingClock.now + .seconds(Self.wipeRetrySeconds)
        while purgeGeneration == generation {
            let result = await flushNow(timeoutSeconds: 3.0)
            guard result.remainingCount > 0, SuspendingClock.now < retryUntil else { return }
            try? await Task.sleep(for: .seconds(1))
        }
    }

    private func executeTrackedFlush(
        timeoutSeconds: TimeInterval,
        generation: UInt64
    ) async -> NativeFlushOfflineResult {
        var combinedSnapshots = await delegate?.requestDirtySnapshotsFromWeb(timeoutSeconds: min(3.0, timeoutSeconds)) ?? []
        guard !Task.isCancelled, purgeGeneration == generation else {
            return NativeFlushOfflineResult(flushedCount: 0, remainingCount: 0)
        }
        if !pendingOfflineQueue.isEmpty {
            combinedSnapshots.append(contentsOf: pendingOfflineQueue)
            pendingOfflineQueue.removeAll()
        }

        let snapshots = Self.deduplicateSnapshotsKeepingLatestSeq(combinedSnapshots)
        guard !snapshots.isEmpty else {
            return NativeFlushOfflineResult(flushedCount: 0, remainingCount: 0)
        }

        var flushedCount = 0
        var remaining: [NativeDirtyFileSnapshot] = []

        for snapshot in snapshots {
            if Task.isCancelled || purgeGeneration != generation {
                return NativeFlushOfflineResult(flushedCount: 0, remainingCount: 0)
            }
            if let ack = await uploadSnapshot(snapshot) {
                guard !Task.isCancelled, purgeGeneration == generation else {
                    return NativeFlushOfflineResult(flushedCount: 0, remainingCount: 0)
                }
                flushedCount += 1
                if UIApplication.shared.applicationState == .active {
                    delegate?.emitNativeSaveAckToWeb(ack)
                } else {
                    pendingAcksForWeb.append(ack)
                }
            } else {
                guard !Task.isCancelled, purgeGeneration == generation else {
                    return NativeFlushOfflineResult(flushedCount: 0, remainingCount: 0)
                }
                remaining.append(snapshot)
            }
        }

        guard !Task.isCancelled, purgeGeneration == generation else {
            return NativeFlushOfflineResult(flushedCount: 0, remainingCount: 0)
        }

        // Persist offline queue ONLY on 1:1 / teacher devices (0 bytes on sharedDevice == true!).
        if !remaining.isEmpty && !configStore.current.sharedDevice {
            pendingOfflineQueue = remaining
            persistEncryptedOfflineQueue(remaining)
        } else {
            // Shared devices keep unsent changes in memory until the app is used again, because
            // iOS may end the page process while the iPad sleeps.
            let isUnused = isFlushingBeforeWipe || UIApplication.shared.applicationState == .background
            pendingOfflineQueue = isUnused ? remaining : []
            purgeEncryptedOfflineFile()
        }

        return NativeFlushOfflineResult(
            flushedCount: flushedCount,
            remainingCount: remaining.count
        )
    }

    /// Keeps only the highest `clientSeq` per `(workspaceId, fileId)` so stale queued
    /// snapshots never overwrite newer dirty edits collected from the web workbench.
    private static func deduplicateSnapshotsKeepingLatestSeq(
        _ snapshots: [NativeDirtyFileSnapshot]
    ) -> [NativeDirtyFileSnapshot] {
        var latestByKey: [String: NativeDirtyFileSnapshot] = [:]
        var keyOrder: [String] = []
        for snapshot in snapshots {
            let key = "\(snapshot.workspaceId)\u{0000}\(snapshot.fileId)"
            if let existing = latestByKey[key] {
                if snapshot.clientSeq >= existing.clientSeq {
                    latestByKey[key] = snapshot
                }
            } else {
                latestByKey[key] = snapshot
                keyOrder.append(key)
            }
        }
        return keyOrder.compactMap { latestByKey[$0] }
    }

    private func registerLifecycleObservers() {
        let resign = NotificationCenter.default.addObserver(
            forName: UIApplication.willResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.triggerBackgroundFlush()
            }
        }

        let background = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.triggerBackgroundFlush()
            }
        }

        observers = [resign, background]
    }

    /// Starts an iOS background task (`oide.flushSave`), runs `flushNow()`, and guarantees
    /// `endBackgroundTask` is called synchronously and idempotently on both completion and
    /// expiration (zero Swift 6 data races, zero iOS watchdog kills).
    public func triggerBackgroundFlush() {
        guard activeTask == nil, activeBackgroundTaskId == .invalid else { return }

        let taskId = UIApplication.shared.beginBackgroundTask(withName: Self.backgroundTaskName) { [weak self] in
            MainActor.assumeIsolated {
                self?.endBackgroundTaskIfNeeded(cancelTask: true)
            }
        }

        guard taskId != .invalid else { return }
        activeBackgroundTaskId = taskId

        activeTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.endBackgroundTaskIfNeeded(cancelTask: false) }
            _ = await self.flushNow(timeoutSeconds: Self.defaultTimeoutSeconds)
        }
    }

    private func endBackgroundTaskIfNeeded(cancelTask: Bool) {
        if cancelTask {
            activeTask?.cancel()
        }
        activeTask = nil
        guard activeBackgroundTaskId != .invalid else { return }
        let idToEnd = activeBackgroundTaskId
        activeBackgroundTaskId = .invalid
        UIApplication.shared.endBackgroundTask(idToEnd)
    }

    /// Validates that a workspace or file identifier is a safe single URL path segment
    /// (rejects empty strings, `.`, `..`, `/`, `%`, and any non-identifier characters).
    public static func isSafePathSegment(_ segment: String) -> Bool {
        guard !segment.isEmpty, segment != ".", segment != ".." else {
            return false
        }
        let allowed = CharacterSet(
            charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-"
        )
        return segment.unicodeScalars.allSatisfy { allowed.contains($0) }
    }

    private func uploadSnapshot(_ snapshot: NativeDirtyFileSnapshot) async -> NativeSaveAckEvent? {
        guard Self.isSafePathSegment(snapshot.workspaceId),
              Self.isSafePathSegment(snapshot.fileId) else {
            return nil
        }

        let baseUrl = configStore.current.serverBaseUrl
        let path = "\(OideProtocolConstants.apiPrefix)/workspaces/\(snapshot.workspaceId)/files/\(snapshot.fileId)"
        guard let url = URL(string: path, relativeTo: baseUrl)?.absoluteURL,
              url.standardized.path.hasPrefix("\(OideProtocolConstants.apiPrefix)/workspaces/"),
              configStore.current.isTrustedIdeOrigin(url) else {
            return nil
        }

        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.timeoutInterval = 8.0
        request.httpShouldHandleCookies = false
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token = delegate?.currentBearerToken(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        let body = FileSaveRequest(
            content: snapshot.content,
            expectedVersion: snapshot.expectedVersion,
            clientSessionId: snapshot.clientSessionId,
            clientSeq: snapshot.clientSeq,
            isKeepalive: false
        )

        guard let encodedBody = try? JSONEncoder().encode(body) else {
            return nil
        }
        request.httpBody = encodedBody

        do {
            let (data, response) = try await urlSession.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200 ... 299).contains(http.statusCode)
                      || http.statusCode == 409
                      || http.statusCode == 423 else {
                return nil
            }
            let decoded = try JSONDecoder().decode(FileSaveResponse.self, from: data)
            return NativeSaveAckEvent(
                workspaceId: snapshot.workspaceId,
                fileId: snapshot.fileId,
                outcome: decoded.outcome,
                version: decoded.version,
                savedAt: ISO8601DateFormatter().string(from: Date()),
                clientSessionId: snapshot.clientSessionId,
                clientSeq: snapshot.clientSeq,
                contentSha256: decoded.contentSha256,
                showcaseOptOut: decoded.showcaseOptOut,
                serverContent: decoded.serverContent,
                serverVersion: decoded.serverVersion,
                conflictBackupArtifactId: decoded.conflictBackupArtifactId
            )
        } catch {
            return nil
        }
    }

    // MARK: - AES-256-GCM Encrypted Offline Queue (1:1 devices only)

    private var offlineQueueFileUrl: URL? {
        guard let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        return dir.appendingPathComponent("pending_saves.enc")
    }

    private func persistEncryptedOfflineQueue(_ snapshots: [NativeDirtyFileSnapshot]) {
        guard !configStore.current.sharedDevice,
              let fileUrl = offlineQueueFileUrl,
              let plaintext = try? JSONEncoder().encode(snapshots) else {
            return
        }
        let key = offlineEncryptionKey ?? {
            let created = SymmetricKey(size: .bits256)
            offlineEncryptionKey = created
            return created
        }()
        guard let sealed = try? AES.GCM.seal(plaintext, using: key),
              let combined = sealed.combined else {
            return
        }
        try? FileManager.default.createDirectory(
            at: fileUrl.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try? combined.write(to: fileUrl, options: [.atomic, .completeFileProtection])
    }

    private func purgeEncryptedOfflineFile() {
        guard let fileUrl = offlineQueueFileUrl else { return }
        try? FileManager.default.removeItem(at: fileUrl)
    }
}
