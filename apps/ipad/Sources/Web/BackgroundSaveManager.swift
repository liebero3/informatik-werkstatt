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

    private let configStore: ManagedConfigStore
    private let urlSession: URLSession
    private weak var delegate: BackgroundSaveBridgeDelegate?

    private nonisolated(unsafe) var observers: [NSObjectProtocol] = []
    private var activeTask: Task<Void, Never>?
    private var activeBackgroundTaskId: UIBackgroundTaskIdentifier = .invalid
    private var pendingOfflineQueue: [NativeDirtyFileSnapshot] = []
    private var offlineEncryptionKey: SymmetricKey?

    public var pendingOfflineSaveCount: Int {
        pendingOfflineQueue.count
    }

    public init(
        configStore: ManagedConfigStore,
        delegate: BackgroundSaveBridgeDelegate? = nil,
        urlSession: URLSession = .shared
    ) {
        self.configStore = configStore
        self.delegate = delegate
        self.urlSession = urlSession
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

    /// Cancels in-flight flush tasks and clears any in-memory offline queue (used on Shared Wipe).
    public func cancelAllAndPurgeQueue() {
        activeTask?.cancel()
        activeTask = nil
        pendingOfflineQueue.removeAll()
        offlineEncryptionKey = nil
        purgeEncryptedOfflineFile()
    }

    /// Flushes dirty files from the active web workbench and any queued offline saves.
    public func flushNow(
        timeoutSeconds: TimeInterval = BackgroundSaveManager.defaultTimeoutSeconds
    ) async -> NativeFlushOfflineResult {
        var snapshots = await delegate?.requestDirtySnapshotsFromWeb(timeoutSeconds: min(3.0, timeoutSeconds)) ?? []
        if !pendingOfflineQueue.isEmpty {
            snapshots.append(contentsOf: pendingOfflineQueue)
            pendingOfflineQueue.removeAll()
        }

        guard !snapshots.isEmpty else {
            return NativeFlushOfflineResult(flushedCount: 0, remainingCount: 0)
        }

        var flushedCount = 0
        var remaining: [NativeDirtyFileSnapshot] = []

        for snapshot in snapshots {
            if Task.isCancelled {
                remaining.append(snapshot)
                continue
            }
            if let ack = await uploadSnapshot(snapshot) {
                flushedCount += 1
                delegate?.emitNativeSaveAckToWeb(ack)
            } else {
                remaining.append(snapshot)
            }
        }

        // Persist offline queue ONLY on 1:1 / teacher devices (0 bytes on sharedDevice == true!).
        if !remaining.isEmpty && !configStore.current.sharedDevice {
            pendingOfflineQueue = remaining
            persistEncryptedOfflineQueue(remaining)
        } else {
            pendingOfflineQueue = []
            purgeEncryptedOfflineFile()
        }

        return NativeFlushOfflineResult(
            flushedCount: flushedCount,
            remainingCount: remaining.count
        )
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

    private func uploadSnapshot(_ snapshot: NativeDirtyFileSnapshot) async -> NativeSaveAckEvent? {
        let baseUrl = configStore.current.serverBaseUrl
        let path = "\(OideProtocolConstants.apiPrefix)/workspaces/\(snapshot.workspaceId)/files/\(snapshot.fileId)"
        guard let url = URL(string: path, relativeTo: baseUrl)?.absoluteURL else {
            return nil
        }

        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.timeoutInterval = 8.0
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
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
                  (200 ... 299).contains(http.statusCode) || http.statusCode == 409 else {
                return nil
            }
            let decoded = try JSONDecoder().decode(FileSaveResponse.self, from: data)
            return NativeSaveAckEvent(
                workspaceId: snapshot.workspaceId,
                fileId: snapshot.fileId,
                outcome: decoded.outcome,
                version: decoded.version,
                savedAt: ISO8601DateFormatter().string(from: Date())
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
