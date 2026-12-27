import Foundation
import SwiftUI
import UIKit
import WebKit

/// Delegate notifying `RootViewController` of exam lifecycle transitions and tamper events.
@MainActor
public protocol DualExamContainerDelegate: AnyObject {
    func dualExamDidEmitEvent(_ event: NativeExamEvent)
    func dualExamDidSubmitAndUnlock(receipt: NativeExamSubmitReceipt)
    func dualExamDidEmergencyUnlock(reason: String)
}

/// UIKit container holding BOTH `moodleWebView` (Part A — **NO `window.oideNative` bridge!**)
/// and `ideWebView` (Part B — with `window.oideNative` bridge) simultaneously in RAM via
/// `isHidden` toggling (`⌘1` / `⌘2`, 0 reloads, 0 lost input!).
///
/// Includes a native 44-pt top bar displaying:
/// - Server-offset countdown timer
/// - Part A / Part B tab switcher
/// - Two-step submit confirmation
/// - 3-second long-press emergency unlock trigger opening the Offline-PIN modal
@MainActor
public final class DualExamContainerVC: UIViewController {
    public static let topBarHeight: CGFloat = 44

    public weak var delegate: DualExamContainerDelegate?

    private let ticket: NativeExamTicket
    private let configStore: ManagedConfigStore
    private let lockProvider: ExamLockProviding
    private let offlinePinVerifier = OfflinePinVerifier()

    /// Part A WebView (Moodle) — strictly NO `window.oideNative` bridge injected!
    public let moodleWebView: OideWebView?
    /// Part B WebView (IDE) — has `window.oideNative` bridge on verified IDE origin.
    public let ideWebView: OideWebView

    private let topBar = UIView()
    private let partSegment = UISegmentedControl(items: ["Teil A (Moodle)", "Teil B (IDE)"])
    private let timerLabel = UILabel()
    private let submitButton = UIButton(type: .system)
    private let emergencyLockButton = UIButton(type: .system)
    private let contentContainer = UIView()

    private var activePart: ExamPart
    private var serverOffsetMs: Int64 = 0
    private var deadlineDate: Date?
    private var countdownTimer: Timer?
    private let deviceChallenge = OfflinePinVerifier.generateDeviceChallenge()

    public init(
        ticket: NativeExamTicket,
        configStore: ManagedConfigStore,
        lockProvider: ExamLockProviding,
        ideWebView: OideWebView
    ) {
        self.ticket = ticket
        self.configStore = configStore
        self.lockProvider = lockProvider
        self.ideWebView = ideWebView

        if ticket.moodlePartAUrl != nil {
            self.moodleWebView = OideWebView(
                configStore: configStore,
                dataStore: .nonPersistent(),
                enableNativeBridge: false
            )
            self.activePart = .a
        } else {
            self.moodleWebView = nil
            self.activePart = .b
        }

        super.init(nibName: nil, bundle: nil)

        let iso = ISO8601DateFormatter()
        if let serverDate = iso.date(from: ticket.serverTime) {
            self.serverOffsetMs = Int64(serverDate.timeIntervalSince(Date()) * 1000.0)
        }
        self.deadlineDate = iso.date(from: ticket.deadlineAt)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    public override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        configureTopBar()
        configureWebViews()
        applyExamAllowlistAndLoad()
        startCountdownTimer()
        lockProvider.delegate = self
    }

    public override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if isBeingDismissed {
            cleanupExamSession()
        }
    }

    /// Invalidates the countdown timer and clears exam navigation allowlists cleanly on exit.
    public func cleanupExamSession() {
        countdownTimer?.invalidate()
        countdownTimer = nil
        ideWebView.setExamNavigationAllowlist([])
        moodleWebView?.setExamNavigationAllowlist([])
        ideWebView.isExamActive = false
        moodleWebView?.isExamActive = false
    }

    /// Activates the AAC/ASAM exam lock and emits `exam.lock_entered`.
    public func enterExamLock() async throws {
        try await lockProvider.beginLock(allowance: ticket.allowance)
        emitExamEvent(kind: .examLockEntered, part: activePart, detail: "lock=\(lockProvider.activeMechanism.rawValue)")
    }

    /// Switches between Part A (Moodle) and Part B (IDE) purely via `isHidden` (0 reloads).
    public func switchToPart(_ part: ExamPart) {
        if part == .a && moodleWebView == nil {
            return
        }
        guard activePart != part else { return }
        activePart = part
        updateVisibleWebView()
        emitExamEvent(kind: .examPartSwitched, part: part, detail: nil)
    }

    /// Returns a live status snapshot for diagnostics or bridge queries.
    public func currentStatus() -> NativeExamStatus {
        NativeExamStatus(
            examId: ticket.examId,
            examAttemptId: ticket.examAttemptId,
            lifecycleState: .running,
            lockMechanism: lockProvider.activeMechanism,
            activePart: activePart,
            serverOffsetMs: Int(serverOffsetMs),
            deadlineAt: ticket.deadlineAt,
            allowance: ticket.allowance,
            screenCaptured: lockProvider.isScreenCaptured
        )
    }

    /// Ends the exam lock cleanly after submission and emits `exam.submitted_and_unlocked`.
    public func finishAndUnlock(receipt: NativeExamSubmitReceipt) async {
        cleanupExamSession()
        emitExamEvent(kind: .examSubmittedAndUnlocked, part: activePart, detail: "receipt=\(receipt.receipt)")
        await lockProvider.endLock()
        delegate?.dualExamDidSubmitAndUnlock(receipt: receipt)
    }

    private func configureTopBar() {
        topBar.translatesAutoresizingMaskIntoConstraints = false
        topBar.backgroundColor = .secondarySystemBackground
        view.addSubview(topBar)

        partSegment.translatesAutoresizingMaskIntoConstraints = false
        partSegment.selectedSegmentIndex = activePart == .a ? 0 : 1
        partSegment.isHidden = moodleWebView == nil
        partSegment.addTarget(self, action: #selector(partSegmentChanged), for: .valueChanged)

        timerLabel.translatesAutoresizingMaskIntoConstraints = false
        timerLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 15, weight: .semibold)
        timerLabel.textColor = .label
        timerLabel.text = "--:--"

        var submitConfig = UIButton.Configuration.filled()
        submitConfig.title = "Abgeben"
        submitConfig.baseBackgroundColor = .systemBlue
        submitConfig.cornerStyle = .medium
        submitButton.configuration = submitConfig
        submitButton.translatesAutoresizingMaskIntoConstraints = false
        submitButton.addTarget(self, action: #selector(handleSubmitTapped), for: .touchUpInside)

        emergencyLockButton.translatesAutoresizingMaskIntoConstraints = false
        emergencyLockButton.setImage(UIImage(systemName: "lock.shield"), for: .normal)
        emergencyLockButton.tintColor = .secondaryLabel
        emergencyLockButton.accessibilityLabel = "Notfall-Entsperrung (3 Sekunden gedrückt halten)"
        let longPress = UILongPressGestureRecognizer(
            target: self,
            action: #selector(handleEmergencyLongPress(_:))
        )
        longPress.minimumPressDuration = 3.0
        emergencyLockButton.addGestureRecognizer(longPress)

        topBar.addSubview(emergencyLockButton)
        topBar.addSubview(partSegment)
        topBar.addSubview(timerLabel)
        topBar.addSubview(submitButton)

        contentContainer.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(contentContainer)

        NSLayoutConstraint.activate([
            topBar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            topBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            topBar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            topBar.heightAnchor.constraint(equalToConstant: Self.topBarHeight),

            emergencyLockButton.leadingAnchor.constraint(equalTo: topBar.leadingAnchor, constant: 12),
            emergencyLockButton.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),

            partSegment.centerXAnchor.constraint(equalTo: topBar.centerXAnchor),
            partSegment.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),

            submitButton.trailingAnchor.constraint(equalTo: topBar.trailingAnchor, constant: -12),
            submitButton.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),

            timerLabel.trailingAnchor.constraint(equalTo: submitButton.leadingAnchor, constant: -14),
            timerLabel.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),

            contentContainer.topAnchor.constraint(equalTo: topBar.bottomAnchor),
            contentContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            contentContainer.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            contentContainer.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
    }

    private func configureWebViews() {
        let views: [OideWebView] = [moodleWebView, ideWebView].compactMap { $0 }
        for webView in views {
            webView.translatesAutoresizingMaskIntoConstraints = false
            contentContainer.addSubview(webView)
            NSLayoutConstraint.activate([
                webView.topAnchor.constraint(equalTo: contentContainer.topAnchor),
                webView.leadingAnchor.constraint(equalTo: contentContainer.leadingAnchor),
                webView.trailingAnchor.constraint(equalTo: contentContainer.trailingAnchor),
                webView.bottomAnchor.constraint(equalTo: contentContainer.bottomAnchor),
            ])
        }
        updateVisibleWebView()
    }

    private func applyExamAllowlistAndLoad() {
        ideWebView.setExamNavigationAllowlist(ticket.allowedUrlPrefixes)
        moodleWebView?.setExamNavigationAllowlist(ticket.allowedUrlPrefixes)
        ideWebView.isExamActive = true
        moodleWebView?.isExamActive = true

        if let moodleUrlStr = ticket.moodlePartAUrl, let moodleUrl = URL(string: moodleUrlStr) {
            moodleWebView?.load(URLRequest(url: moodleUrl))
        }
        if let ideUrl = URL(string: ticket.idePartBUrl) {
            ideWebView.load(URLRequest(url: ideUrl))
        }
    }

    private func updateVisibleWebView() {
        moodleWebView?.isHidden = (activePart != .a)
        ideWebView.isHidden = (activePart != .b)
        partSegment.selectedSegmentIndex = (activePart == .a) ? 0 : 1
    }

    private func startCountdownTimer() {
        updateCountdownLabel()
        countdownTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.updateCountdownLabel()
            }
        }
    }

    private func updateCountdownLabel() {
        guard let deadlineDate else {
            timerLabel.text = "Prüfung aktiv"
            return
        }
        let adjustedNow = Date().addingTimeInterval(Double(serverOffsetMs) / 1000.0)
        let remaining = max(0, Int(deadlineDate.timeIntervalSince(adjustedNow)))
        let minutes = remaining / 60
        let seconds = remaining % 60
        timerLabel.text = String(format: "%02d:%02d", minutes, seconds)
        timerLabel.textColor = remaining <= 300 ? .systemRed : .label
    }

    private func emitExamEvent(kind: AppAttestEventKind, part: ExamPart?, detail: String?) {
        let event = NativeExamEvent(
            kind: kind,
            examAttemptId: ticket.examAttemptId,
            part: part,
            detail: detail,
            occurredAt: ISO8601DateFormatter().string(from: Date())
        )
        ideWebView.dispatchHostEvent(.examEvent(event: event))
        delegate?.dualExamDidEmitEvent(event)
    }

    @objc private func partSegmentChanged() {
        switchToPart(partSegment.selectedSegmentIndex == 0 ? .a : .b)
    }

    @objc private func handleSubmitTapped() {
        // Two-step submit confirmation to prevent accidental exam termination.
        let alert = UIAlertController(
            title: "Prüfung verbindlich abgeben?",
            message: "Alle Dateien werden gespeichert und eingefroren. Danach wird der Prüfungsmodus beendet.",
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "Abbrechen", style: .cancel))
        alert.addAction(UIAlertAction(title: "Jetzt endgültig abgeben", style: .destructive) { [weak self] _ in
            guard let self else { return }
            let confirm = UIAlertController(
                title: "Letzte Bestätigung",
                message: "Eine Rückkehr in die Prüfung ist nach der Abgabe nicht mehr möglich.",
                preferredStyle: .alert
            )
            confirm.addAction(UIAlertAction(title: "Zurück", style: .cancel))
            confirm.addAction(UIAlertAction(title: "Abgabe bestätigen", style: .destructive) { [weak self] _ in
                guard let self else { return }
                let receipt = NativeExamSubmitReceipt(
                    receipt: "local-pending-\(self.ticket.examAttemptId)",
                    submittedAt: ISO8601DateFormatter().string(from: Date())
                )
                Task { @MainActor in
                    await self.finishAndUnlock(receipt: receipt)
                }
            })
            self.present(confirm, animated: true)
        })
        present(alert, animated: true)
    }

    @objc private func handleEmergencyLongPress(_ recognizer: UILongPressGestureRecognizer) {
        guard recognizer.state == .began else { return }
        presentOfflinePinModal()
    }

    private func presentOfflinePinModal() {
        let challenge = OfflinePinChallenge(
            examAttemptId: ticket.examAttemptId,
            deviceChallenge: deviceChallenge,
            timeBucketMinutes: Int(OfflinePinVerifier.timeBucketSeconds / 60),
            issuedAt: ISO8601DateFormatter().string(from: Date())
        )

        let modal = OfflinePinUnlockSheet(
            challenge: challenge,
            onVerifyPin: { [weak self] pin in
                guard let self else { return .invalid(reason: "Container released") }
                guard let seedB64 = self.ticket.offlineSeedB64,
                      let seedData = Data(base64Encoded: seedB64) else {
                    return .invalid(reason: "Kein Offline-Seed im Prüfungsticket hinterlegt.")
                }
                return self.offlinePinVerifier.verifyTier1Pin(
                    enteredPin: pin,
                    examOfflineSeed: seedData,
                    examAttemptId: self.ticket.examAttemptId,
                    deviceChallenge: self.deviceChallenge
                )
            },
            onVerifyEmergencyQr: { [weak self] qrPayload in
                guard let self else { return .invalid(reason: "Container released") }
                guard let pubKeyB64 = self.configStore.current.schoolEmergencyPubKeyB64 else {
                    return .invalid(reason: "Kein Schul-Notfallschlüssel in Jamf konfiguriert.")
                }
                return self.offlinePinVerifier.verifyTier2EmergencyQr(
                    payload: qrPayload,
                    schoolEmergencyPubKeyB64: pubKeyB64
                )
            },
            onUnlocked: { [weak self] reason in
                guard let self else { return }
                self.dismiss(animated: true) {
                    Task { @MainActor in
                        self.cleanupExamSession()
                        self.emitExamEvent(
                            kind: .examLockInterrupted,
                            part: self.activePart,
                            detail: reason
                        )
                        await self.lockProvider.endLock()
                        self.delegate?.dualExamDidEmergencyUnlock(reason: reason)
                    }
                }
            },
            onCancel: { [weak self] in
                self?.dismiss(animated: true)
            }
        )

        let hosting = UIHostingController(rootView: modal)
        hosting.modalPresentationStyle = .formSheet
        present(hosting, animated: true)
    }
}

extension DualExamContainerVC: ExamLockProviderDelegate {
    public func examLockDidActivate(mechanism: NativeLockMechanism) {}

    public func examLockDidFail(error: Error) {
        emitExamEvent(kind: .examLockInterrupted, part: activePart, detail: error.localizedDescription)
    }

    public func examLockDidDetectInterruption(
        reason: ExamLockInterruptionReason,
        detail: String
    ) {
        emitExamEvent(kind: .examLockInterrupted, part: activePart, detail: "\(reason.rawValue): \(detail)")
    }

    public func examLockDidEnd() {}
}

/// SwiftUI modal presented on 3-second long-press of the lock icon for Tier-1 PIN
/// or Tier-2 Ed25519 QR emergency unlock.
private struct OfflinePinUnlockSheet: View {
    let challenge: OfflinePinChallenge
    let onVerifyPin: (String) -> OfflinePinVerificationResult
    let onVerifyEmergencyQr: (String) -> OfflinePinVerificationResult
    let onUnlocked: (String) -> Void
    let onCancel: () -> Void

    @State private var enteredPin = ""
    @State private var errorMessage: String?
    @State private var showingQrScanner = false

    var body: some View {
        NavigationStack {
            Form {
                Section("Geräte-Challenge (Stufe 1)") {
                    HStack {
                        Text("Prüfungs-ID")
                        Spacer()
                        Text(challenge.examAttemptId).font(.footnote.monospaced())
                    }
                    HStack {
                        Text("4-stellige Challenge")
                        Spacer()
                        Text(challenge.deviceChallenge)
                            .font(.title2.monospaced().bold())
                    }
                }

                Section("6-stellige Notfall-PIN der Lehrkraft") {
                    TextField("000000", text: $enteredPin)
                        .keyboardType(.numberPad)
                        .font(.title3.monospaced())
                    Button("Mit PIN entsperren") {
                        switch onVerifyPin(enteredPin) {
                        case .validTier1(let bucket):
                            onUnlocked("offline_pin_tier1:bucket=\(bucket)")
                        case .validTier2(let schoolId, _, _):
                            onUnlocked("offline_qr_tier2:school=\(schoolId)")
                        case .invalid(let reason):
                            errorMessage = reason
                        }
                    }
                    .disabled(enteredPin.trimmingCharacters(in: .whitespaces).count != 6)
                }

                Section("Totalausfall-Notfall-QR (Stufe 2)") {
                    Button("Tages-Notfall-QR scannen") {
                        showingQrScanner = true
                    }
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("Notfall-Entsperrung")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Abbrechen", action: onCancel)
                }
            }
            .sheet(isPresented: $showingQrScanner) {
                QrScannerView(
                    prompt: "Signierten Tages-Notfall-QR der Schule scannen",
                    onCodeScanned: { payload in
                        showingQrScanner = false
                        switch onVerifyEmergencyQr(payload) {
                        case .validTier2(let schoolId, _, _):
                            onUnlocked("offline_qr_tier2:school=\(schoolId)")
                        case .validTier1(let bucket):
                            onUnlocked("offline_pin_tier1:bucket=\(bucket)")
                        case .invalid(let reason):
                            errorMessage = reason
                        }
                    },
                    onCancel: {
                        showingQrScanner = false
                    }
                )
            }
        }
    }
}
