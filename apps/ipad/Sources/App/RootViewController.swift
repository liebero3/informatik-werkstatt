import DeviceCheck
import Foundation
import SwiftUI
import UIKit
import WebKit

/// Root UIKit host controller wiring together:
/// - `ManagedConfigStore` (Jamf Pro Managed App Config + Feedback)
/// - `SharedWipeCoordinator` (7-step Grade-6 Shared iPad wipe)
/// - `OideWebView` (`window.oideNative` v1 on verified IDE origin)
/// - `CodeAccessoryBar` (40-pt App-Store-safe bar anchored to `keyboardLayoutGuide.topAnchor`)
/// - `BackgroundSaveManager` (lossless background flush)
/// - `DualExamContainerVC` (AAC/ASAM + dual-WebView exam mode)
@MainActor
public final class RootViewController: UIViewController {
    private let configStore: ManagedConfigStore
    private let lockProvider: ExamLockProvider
    private let wipeCoordinator: SharedWipeCoordinator
    private let backgroundSaveManager: BackgroundSaveManager

    private let webContainer = UIView()
    private let accessoryBar = CodeAccessoryBar()
    private let privacyShieldView = UIVisualEffectView(effect: UIBlurEffect(style: .systemMaterial))
    private let idleWipeLabel = UILabel()

    private var webView: OideWebView?
    private var activeExamController: DualExamContainerVC?
    private var inMemoryBearerToken: String?
    /// Hosts the privacy shield, so that it also covers presented screens. Set by `SceneDelegate`.
    public weak var shieldWindow: UIWindow?
    /// `ContinuousClock` keeps running while the iPad sleeps and ignores clock changes.
    private var backgroundedAt: ContinuousClock.Instant?
    private var isIdleWipeRunning = false
    private var pendingDirtySnapshotContinuations: [String: CheckedContinuation<[NativeDirtyFileSnapshot], Never>] = [:]
    private nonisolated(unsafe) var keyboardObservers: [NSObjectProtocol] = []

    public init(configStore: ManagedConfigStore = ManagedConfigStore()) {
        self.configStore = configStore
        self.lockProvider = ExamLockProvider(
            asamFallbackEnabled: configStore.current.examAsamFallbackEnabled
        )
        self.wipeCoordinator = SharedWipeCoordinator(configStore: configStore)
        self.backgroundSaveManager = BackgroundSaveManager(configStore: configStore)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    deinit {
        for observer in keyboardObservers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    public override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        wipeCoordinator.setDelegate(self)
        backgroundSaveManager.setDelegate(self)

        configureLayout()
        configureAccessoryBar()
        observeKeyboardFrameChanges()

        let initialStore: WKWebsiteDataStore = configStore.current.sharedDevice
            ? .nonPersistent()
            : .default()
        mountWebView(using: initialStore)
        configStore.publishManagedFeedback(aacAvailable: lockProvider.isAacAvailable)
    }

    /// Shows or hides the App Switcher privacy shield (enforced on `sharedDevice == true`).
    /// Stays visible until a running idle wipe has removed the previous person's session.
    public func setPrivacyShieldVisible(_ visible: Bool) {
        guard configStore.current.sharedDevice else {
            privacyShieldView.isHidden = true
            return
        }
        if visible {
            let host: UIView = shieldWindow ?? view
            privacyShieldView.frame = host.bounds
            host.addSubview(privacyShieldView)
            privacyShieldView.isHidden = false
        } else if !isIdleWipeRunning {
            privacyShieldView.isHidden = true
        }
    }

    /// Invoked by `SceneDelegate.sceneDidEnterBackground` to shield shared devices and
    /// flush all unsaved editor changes via `BackgroundSaveManager`.
    public func handleSceneDidEnterBackground() {
        setPrivacyShieldVisible(true)
        backgroundedAt = ContinuousClock.now
        backgroundSaveManager.triggerBackgroundFlush()
    }

    /// Invoked by `SceneDelegate.sceneWillEnterForeground` to deliver any save
    /// acknowledgements received in the background and retry remaining offline saves.
    /// Shared devices are wiped instead once `wipeOnBackgroundSeconds` have passed.
    public func handleSceneWillEnterForeground() {
        let since = backgroundedAt
        backgroundedAt = nil
        if let since, isIdleWipeDue(since: since) {
            runIdleWipe()
            return
        }
        backgroundSaveManager.drainPendingAcksForWeb()
        if backgroundSaveManager.pendingOfflineSaveCount > 0 {
            Task { @MainActor [weak self] in
                guard let self else { return }
                _ = await self.backgroundSaveManager.flushNow()
                self.backgroundSaveManager.drainPendingAcksForWeb()
            }
        }
    }

    /// Invoked by `SceneDelegate.sceneDidBecomeActive` to ensure any queued
    /// background save acknowledgements are delivered once the WebView is active.
    public func handleSceneDidBecomeActive() {
        backgroundSaveManager.drainPendingAcksForWeb()
    }

    /// A running exam is never wiped: the student continues after the iPad has slept.
    private func isIdleWipeDue(since: ContinuousClock.Instant) -> Bool {
        let cfg = configStore.current
        return cfg.sharedDevice
            && activeExamController == nil
            && since.duration(to: ContinuousClock.now) >= .seconds(cfg.wipeOnBackgroundSeconds)
    }

    /// Saves what the background flush could not upload (retrying for a limited time), wipes in
    /// any case, and only then lifts the shield.
    private func runIdleWipe() {
        guard !isIdleWipeRunning else { return }
        isIdleWipeRunning = true
        idleWipeLabel.isHidden = false
        setPrivacyShieldVisible(true)
        // The shield only stops touches. Without this, a hardware keyboard would type into the
        // previous person's editor, and that text would be saved to their account.
        OideWebView.isInputLocked = true
        let host: UIView = shieldWindow ?? view
        host.endEditing(true)
        Task { @MainActor in
            await backgroundSaveManager.flushBeforeWipe()
            _ = await wipeCoordinator.executeWipe(aacAvailable: lockProvider.isAacAvailable)
            isIdleWipeRunning = false
            OideWebView.isInputLocked = false
            idleWipeLabel.isHidden = true
            // Otherwise `sceneDidBecomeActive` lifts the shield later.
            if shieldWindow?.windowScene?.activationState == .foregroundActive {
                setPrivacyShieldVisible(false)
            }
        }
    }

    private func configureLayout() {
        webContainer.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webContainer)
        view.addSubview(accessoryBar)

        privacyShieldView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        privacyShieldView.isHidden = true

        idleWipeLabel.text = "Änderungen werden gespeichert, danach wird das iPad geleert …"
        idleWipeLabel.font = .preferredFont(forTextStyle: .headline)
        idleWipeLabel.textAlignment = .center
        idleWipeLabel.numberOfLines = 0
        idleWipeLabel.isHidden = true
        idleWipeLabel.translatesAutoresizingMaskIntoConstraints = false
        let shieldContent = privacyShieldView.contentView
        shieldContent.addSubview(idleWipeLabel)

        NSLayoutConstraint.activate([
            idleWipeLabel.centerYAnchor.constraint(equalTo: shieldContent.centerYAnchor),
            idleWipeLabel.leadingAnchor.constraint(equalTo: shieldContent.leadingAnchor, constant: 24),
            idleWipeLabel.trailingAnchor.constraint(equalTo: shieldContent.trailingAnchor, constant: -24),

            webContainer.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            webContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webContainer.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webContainer.bottomAnchor.constraint(equalTo: accessoryBar.topAnchor),

            accessoryBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            accessoryBar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            accessoryBar.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
    }

    private func configureAccessoryBar() {
        accessoryBar.onInsertText = { [weak self] text in
            self?.webView?.dispatchHostEvent(.insertText(text: text))
        }
        accessoryBar.onCommand = { [weak self] command in
            guard let self else { return }
            if command == "dismissKeyboard" {
                self.webView?.endEditing(true)
            }
            let event = NativeCommandEvent(
                command: command,
                timestamp: ISO8601DateFormatter().string(from: Date())
            )
            self.webView?.dispatchHostEvent(.command(event: event))
        }
    }

    private func observeKeyboardFrameChanges() {
        let willChange = NotificationCenter.default.addObserver(
            forName: UIResponder.keyboardWillChangeFrameNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let self,
                  let frame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else {
                return
            }
            Task { @MainActor in
                let converted = self.view.convert(frame, from: nil)
                let overlap = max(0, self.view.bounds.maxY - converted.minY)
                self.accessoryBar.updateKeyboardHeight(overlap)
            }
        }

        let willHide = NotificationCenter.default.addObserver(
            forName: UIResponder.keyboardWillHideNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.accessoryBar.updateKeyboardHeight(0)
            }
        }

        keyboardObservers = [willChange, willHide]
    }

    private func mountWebView(using dataStore: WKWebsiteDataStore) {
        webView?.tearDownBridge()
        webView?.removeFromSuperview()

        let nextWebView = OideWebView(
            configStore: configStore,
            dataStore: dataStore,
            enableNativeBridge: true
        )
        nextWebView.bridgeDelegate = self
        webView = nextWebView
        attachWebViewToContainer(nextWebView)
        nextWebView.load(URLRequest(url: configStore.current.serverBaseUrl))
    }

    /// Re-attaches an existing `OideWebView` into `webContainer` with full AutoLayout constraints
    /// and clears any exam-specific hidden/allowlist state (used on exam-lock failure recovery).
    private func attachWebViewToContainer(_ targetWebView: OideWebView) {
        targetWebView.setExamNavigationAllowlist([])
        targetWebView.isExamActive = false
        targetWebView.isHidden = false
        targetWebView.removeFromSuperview()
        targetWebView.translatesAutoresizingMaskIntoConstraints = false
        webContainer.addSubview(targetWebView)

        NSLayoutConstraint.activate([
            targetWebView.topAnchor.constraint(equalTo: webContainer.topAnchor),
            targetWebView.leadingAnchor.constraint(equalTo: webContainer.leadingAnchor),
            targetWebView.trailingAnchor.constraint(equalTo: webContainer.trailingAnchor),
            targetWebView.bottomAnchor.constraint(equalTo: webContainer.bottomAnchor),
        ])
    }

    private func buildEnvironmentPayload() -> NativeEnvironment {
        let cfg = configStore.current
        let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
        let attestSupported: Bool
        #if targetEnvironment(simulator)
        attestSupported = false
        #else
        attestSupported = DCAppAttestService.shared.isSupported
        #endif

        return NativeEnvironment(
            bridgeVersion: OideNativeBridgeVersion.current,
            platform: "ipados",
            appVersion: appVersion,
            osVersion: UIDevice.current.systemVersion,
            deviceMode: cfg.deviceMode,
            sharedDevice: cfg.sharedDevice,
            aacAvailable: lockProvider.isAacAvailable,
            asamFallbackEnabled: cfg.examAsamFallbackEnabled,
            appAttestSupported: attestSupported
        )
    }

    private func buildDiagnosticsPayload() -> NativeDiagnostics {
        let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
        return NativeDiagnostics(
            appVersion: appVersion,
            osVersion: UIDevice.current.systemVersion,
            deviceModelClass: UIDevice.current.model,
            hasHardwareKeyboard: accessoryBar.hasHardwareKeyboardAttached,
            lockMechanism: lockProvider.activeMechanism,
            memoryPressure: .normal,
            pendingOfflineSaves: backgroundSaveManager.pendingOfflineSaveCount
        )
    }

    private func presentQrScanner(
        prompt: String,
        onResult: @escaping @MainActor (String?) -> Void
    ) {
        let scanner = QrScannerView(
            prompt: prompt,
            onCodeScanned: { [weak self] payload in
                self?.dismiss(animated: true) {
                    onResult(payload)
                }
            },
            onCancel: { [weak self] in
                self?.dismiss(animated: true) {
                    onResult(nil)
                }
            }
        )
        let hosting = UIHostingController(rootView: scanner)
        hosting.modalPresentationStyle = .fullScreen
        present(hosting, animated: true)
    }
}

// MARK: - SharedWipeDelegate

extension RootViewController: SharedWipeDelegate {
    public func cancelPendingTasksForWipe() {
        backgroundSaveManager.cancelAllAndPurgeQueue()
        for (_, continuation) in pendingDirtySnapshotContinuations {
            continuation.resume(returning: [])
        }
        pendingDirtySnapshotContinuations.removeAll()
    }

    public func clearInMemoryAuthTokens() {
        inMemoryBearerToken = nil
    }

    public func rebuildCleanWebView(using dataStore: WKWebsiteDataStore) {
        // Link sheets, dialogs, and share sheets may still show the previous person's data.
        if activeExamController == nil, presentedViewController != nil {
            dismiss(animated: false)
        }
        mountWebView(using: dataStore)
    }
}

// MARK: - BackgroundSaveBridgeDelegate

extension RootViewController: BackgroundSaveBridgeDelegate {
    public func requestDirtySnapshotsFromWeb(
        timeoutSeconds: TimeInterval
    ) async -> [NativeDirtyFileSnapshot] {
        guard let webView else { return [] }
        let requestId = "dirty_\(UUID().uuidString)"

        return await withCheckedContinuation { continuation in
            pendingDirtySnapshotContinuations[requestId] = continuation
            webView.dispatchHostEvent(.requestDirtySnapshots(requestId: requestId))

            Task { @MainActor [weak self] in
                let nanos = UInt64(max(0.2, timeoutSeconds) * 1_000_000_000)
                try? await Task.sleep(nanoseconds: nanos)
                if let pending = self?.pendingDirtySnapshotContinuations.removeValue(forKey: requestId) {
                    pending.resume(returning: [])
                }
            }
        }
    }

    public func emitNativeSaveAckToWeb(_ ack: NativeSaveAckEvent) {
        webView?.dispatchHostEvent(.nativeSaveAck(ack: ack))
    }

    public func currentBearerToken() -> String? {
        inMemoryBearerToken
    }
}

// MARK: - OideWebViewBridgeDelegate

extension RootViewController: OideWebViewBridgeDelegate {
    public func webView(
        _ webView: OideWebView,
        didReceiveBridgeMessage message: NativeBridgeWebToHostMessage
    ) {
        switch message {
        case .getEnvironment(let requestId):
            webView.resolveBridgeRequest(requestId: requestId, payload: buildEnvironmentPayload())

        case .getDiagnostics(let requestId):
            webView.resolveBridgeRequest(requestId: requestId, payload: buildDiagnosticsPayload())

        case .setEditorContext(let context):
            accessoryBar.updateEditorContext(context)
            webView.updateEditorContext(context)

        case .setAuthToken(let token):
            let trimmed = token?.trimmingCharacters(in: .whitespacesAndNewlines)
            let nextToken = (trimmed?.isEmpty == false) ? trimmed : nil
            // A page that reloads behind the shield starts signed out. The previous person's
            // changes are still being saved then, and the wipe clears the token anyway.
            if nextToken == nil && isIdleWipeRunning {
                return
            }
            inMemoryBearerToken = nextToken
            if inMemoryBearerToken == nil {
                backgroundSaveManager.cancelAllAndPurgeQueue()
            }

        case .dirtySnapshotResponse(let requestId, let snapshots):
            if let continuation = pendingDirtySnapshotContinuations.removeValue(forKey: requestId) {
                continuation.resume(returning: snapshots)
            }

        case .flushPendingOfflineSaves(let requestId):
            Task { @MainActor in
                let result = await backgroundSaveManager.flushNow()
                webView.resolveBridgeRequest(requestId: requestId, payload: result)
            }

        case .wipeSharedDevice(let requestId):
            Task { @MainActor in
                _ = await backgroundSaveManager.flushNow(timeoutSeconds: 3.0)
                webView.resolveBridgeVoidRequest(requestId: requestId)
                _ = await wipeCoordinator.executeWipe(aacAvailable: lockProvider.isAacAvailable)
            }

        case .scanQrLogin(let requestId):
            presentQrScanner(prompt: "Klassen-QR-Karte in den Rahmen halten") { payload in
                if let payload {
                    webView.resolveBridgeRequest(
                        requestId: requestId,
                        payload: ["rawPayload": payload]
                    )
                } else {
                    webView.rejectBridgeRequest(requestId: requestId, message: "QR scan cancelled")
                }
            }

        case .loginKeycloak(let requestId):
            // Handled via ASWebAuthenticationSession (prefersEphemeralWebBrowserSession on sharedDevice).
            webView.rejectBridgeRequest(
                requestId: requestId,
                message: "OIDC flow must be initiated from the configured Keycloak issuer."
            )

        case .startExamFromTicket(let requestId, let ticketJson):
            guard configStore.current.examModeEnabled,
                  let data = ticketJson.data(using: .utf8),
                  let ticket = try? JSONDecoder().decode(NativeExamTicket.self, from: data) else {
                webView.rejectBridgeRequest(requestId: requestId, message: "Invalid exam ticket")
                return
            }
            let container = DualExamContainerVC(
                ticket: ticket,
                configStore: configStore,
                lockProvider: lockProvider,
                ideWebView: webView
            )
            container.delegate = self
            container.modalPresentationStyle = .fullScreen
            activeExamController = container
            present(container, animated: true) {
                Task { @MainActor in
                    do {
                        try await container.enterExamLock()
                        webView.resolveBridgeVoidRequest(requestId: requestId)
                    } catch {
                        container.cleanupExamSession()
                        self.dismiss(animated: true) {
                            self.activeExamController = nil
                            self.attachWebViewToContainer(webView)
                            webView.rejectBridgeRequest(
                                requestId: requestId,
                                message: error.localizedDescription
                            )
                        }
                    }
                }
            }

        case .switchExamPart(let requestId, let part):
            activeExamController?.switchToPart(part)
            webView.resolveBridgeVoidRequest(requestId: requestId)

        case .submitExamAndUnlock(let requestId):
            Task { @MainActor in
                _ = await backgroundSaveManager.flushNow(timeoutSeconds: 5.0)
                let receipt = NativeExamSubmitReceipt(
                    receipt: "submitted-\(UUID().uuidString)",
                    submittedAt: ISO8601DateFormatter().string(from: Date())
                )
                if let examVC = activeExamController {
                    await examVC.finishAndUnlock(receipt: receipt)
                }
                webView.resolveBridgeRequest(requestId: requestId, payload: receipt)
            }

        case .claimHotSwapViaQr(let requestId):
            presentQrScanner(prompt: "Ersatzgerät-QR-Code der Lehrkraft scannen") { payload in
                if let payload {
                    webView.resolveBridgeRequest(
                        requestId: requestId,
                        payload: ["examAttemptId": payload]
                    )
                } else {
                    webView.rejectBridgeRequest(requestId: requestId, message: "Hot-swap QR cancelled")
                }
            }
        }
    }

    public func webView(_ webView: OideWebView, didTriggerKeyCommand command: String) {
        switch command {
        case "switchPartA":
            activeExamController?.switchToPart(.a)
        case "switchPartB":
            activeExamController?.switchToPart(.b)
        default:
            break
        }
    }
}

// MARK: - DualExamContainerDelegate

extension RootViewController: DualExamContainerDelegate {
    public func dualExamDidEmitEvent(_ event: NativeExamEvent) {
        // Forwarded to web workbench by DualExamContainerVC.
    }

    public func dualExamDidSubmitAndUnlock(receipt: NativeExamSubmitReceipt) {
        dismiss(animated: true) { [weak self] in
            guard let self else { return }
            self.activeExamController = nil
            if self.configStore.current.sharedDevice {
                Task { @MainActor in
                    _ = await self.wipeCoordinator.executeWipe(aacAvailable: self.lockProvider.isAacAvailable)
                }
            } else {
                self.mountWebView(using: .default())
            }
        }
    }

    public func dualExamDidEmergencyUnlock(reason: String) {
        activeExamController?.cleanupExamSession()
        dismiss(animated: true) { [weak self] in
            guard let self else { return }
            self.activeExamController = nil
            if self.configStore.current.sharedDevice {
                Task { @MainActor in
                    _ = await self.wipeCoordinator.executeWipe(aacAvailable: self.lockProvider.isAacAvailable)
                }
            } else {
                self.mountWebView(using: .default())
            }
        }
    }
}
