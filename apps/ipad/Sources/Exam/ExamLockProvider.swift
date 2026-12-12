import Foundation
import UIKit
#if canImport(AutomaticAssessmentConfiguration)
import AutomaticAssessmentConfiguration
#endif

/// Tamper or lifecycle interruption detected while an exam lock is active.
public enum ExamLockInterruptionReason: String, Sendable, Equatable {
    case sessionInterrupted = "session_interrupted"
    case screenCaptured = "screen_captured"
    case offlineEmergencyUnlock = "offline_emergency_unlock"
}

/// Delegate receiving lock lifecycle events and screen-capture tamper signals.
@MainActor
public protocol ExamLockProviderDelegate: AnyObject {
    func examLockDidActivate(mechanism: NativeLockMechanism)
    func examLockDidFail(error: Error)
    func examLockDidDetectInterruption(reason: ExamLockInterruptionReason, detail: String)
    func examLockDidEnd()
}

/// Protocol abstracting BOTH Apple Automatic Assessment Configuration (`AEAssessmentSession`)
/// and Day-1 Jamf ASAM (`UIAccessibility.requestGuidedAccessSession`) fallback.
@MainActor
public protocol ExamLockProviding: AnyObject {
    var delegate: ExamLockProviderDelegate? { get set }
    var activeMechanism: NativeLockMechanism { get }
    var isAacAvailable: Bool { get }
    var isScreenCaptured: Bool { get }

    func beginLock(allowance: ExamAllowance) async throws
    func endLock() async
}

public enum ExamLockError: LocalizedError, Sendable {
    case unavailable
    case asamDenied
    case aacFailed(String)

    public var errorDescription: String? {
        switch self {
        case .unavailable:
            return "Kein Prüfungs-Sperrmodus (AAC oder ASAM) auf diesem iPad verfügbar."
        case .asamDenied:
            return "Jamf ASAM (Geführter Zugriff) konnte nicht aktiviert werden."
        case .aacFailed(let message):
            return "Apple Assessment Mode (AAC) fehlgeschlagen: \(message)"
        }
    }
}

/// Production `ExamLockProviding` implementation supporting:
/// - Apple Automatic Assessment Configuration (`AEAssessmentSession`) with per-student
///   `ExamAllowance` (`allowsAccessibilitySpeech`, `allowsDictation`, `allowsSpellCheck`)
/// - Day-1 Jamf ASAM (`UIAccessibility.requestGuidedAccessSession`) fallback
/// - Automatic clipboard wipe (`UIPasteboard.general.items = []`) on lock entry
/// - Continuous `UIScreen.capturedDidChangeNotification` monitoring (Screen Recording / AirPlay)
@MainActor
public final class ExamLockProvider: NSObject, ExamLockProviding {
    public weak var delegate: ExamLockProviderDelegate?
    public private(set) var activeMechanism: NativeLockMechanism = .none

    private let asamFallbackEnabled: Bool
    private nonisolated(unsafe) var screenCaptureObserver: NSObjectProtocol?

    #if canImport(AutomaticAssessmentConfiguration)
    private var assessmentSession: AEAssessmentSession?
    #endif

    public var isAacAvailable: Bool {
        #if canImport(AutomaticAssessmentConfiguration) && !targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }

    public var isScreenCaptured: Bool {
        UIScreen.main.isCaptured
    }

    public init(asamFallbackEnabled: Bool = true) {
        self.asamFallbackEnabled = asamFallbackEnabled
        super.init()
        startMonitoringScreenCapture()
    }

    deinit {
        if let screenCaptureObserver {
            NotificationCenter.default.removeObserver(screenCaptureObserver)
        }
    }

    public func beginLock(allowance: ExamAllowance) async throws {
        // Always wipe clipboard before entering exam mode.
        UIPasteboard.general.items = []

        if isScreenCaptured {
            delegate?.examLockDidDetectInterruption(
                reason: .screenCaptured,
                detail: "Screen recording or AirPlay mirroring was active at exam lock entry."
            )
        }

        #if canImport(AutomaticAssessmentConfiguration) && !targetEnvironment(simulator)
        do {
            try await beginAacSession(allowance: allowance)
            activeMechanism = .aac
            delegate?.examLockDidActivate(mechanism: .aac)
            return
        } catch {
            if !asamFallbackEnabled {
                delegate?.examLockDidFail(error: error)
                throw error
            }
        }
        #endif

        guard asamFallbackEnabled else {
            let err = ExamLockError.unavailable
            delegate?.examLockDidFail(error: err)
            throw err
        }

        let granted = await requestAsamSession(enabled: true)
        guard granted else {
            let err = ExamLockError.asamDenied
            delegate?.examLockDidFail(error: err)
            throw err
        }

        activeMechanism = .asam
        delegate?.examLockDidActivate(mechanism: .asam)
    }

    public func endLock() async {
        switch activeMechanism {
        case .aac:
            #if canImport(AutomaticAssessmentConfiguration)
            assessmentSession?.end()
            assessmentSession = nil
            #endif
        case .asam:
            _ = await requestAsamSession(enabled: false)
        case .none:
            break
        }

        activeMechanism = .none
        UIPasteboard.general.items = []
        delegate?.examLockDidEnd()
    }

    private func startMonitoringScreenCapture() {
        screenCaptureObserver = NotificationCenter.default.addObserver(
            forName: UIScreen.capturedDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                if self.activeMechanism != .none && UIScreen.main.isCaptured {
                    self.delegate?.examLockDidDetectInterruption(
                        reason: .screenCaptured,
                        detail: "UIScreen.isCaptured transitioned to true during active exam."
                    )
                }
            }
        }
    }

    private func requestAsamSession(enabled: Bool) async -> Bool {
        await withCheckedContinuation { continuation in
            UIAccessibility.requestGuidedAccessSession(enabled: enabled) { success in
                continuation.resume(returning: success)
            }
        }
    }

    #if canImport(AutomaticAssessmentConfiguration) && !targetEnvironment(simulator)
    private var aacStartContinuation: CheckedContinuation<Void, Error>?

    private func beginAacSession(allowance: ExamAllowance) async throws {
        let config = AEAssessmentConfiguration()
        config.allowsAccessibilitySpeech = allowance.allowsAccessibilitySpeech
        config.allowsDictation = allowance.allowsDictation
        config.allowsSpellCheck = allowance.allowsSpellCheck
        config.allowsAutoCorrection = false
        config.allowsContinuousPathKeyboard = false
        config.allowsPredictiveKeyboard = false
        config.allowsKeyboardShortcuts = true
        config.allowsPasswordAutoFill = false
        config.allowsActivityContinuation = false

        let session = AEAssessmentSession(configuration: config)
        session.delegate = self
        assessmentSession = session

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            aacStartContinuation = continuation
            session.begin()
        }
    }
    #endif
}

#if canImport(AutomaticAssessmentConfiguration) && !targetEnvironment(simulator)
extension ExamLockProvider: AEAssessmentSessionDelegate {
    nonisolated public func assessmentSessionDidBegin(_ session: AEAssessmentSession) {
        Task { @MainActor in
            aacStartContinuation?.resume(returning: ())
            aacStartContinuation = nil
        }
    }

    nonisolated public func assessmentSession(
        _ session: AEAssessmentSession,
        failedToBeginWithError error: Error
    ) {
        Task { @MainActor in
            aacStartContinuation?.resume(throwing: ExamLockError.aacFailed(error.localizedDescription))
            aacStartContinuation = nil
            assessmentSession = nil
        }
    }

    nonisolated public func assessmentSession(
        _ session: AEAssessmentSession,
        wasInterruptedWithError error: Error
    ) {
        Task { @MainActor in
            activeMechanism = .none
            assessmentSession = nil
            delegate?.examLockDidDetectInterruption(
                reason: .sessionInterrupted,
                detail: error.localizedDescription
            )
        }
    }

    nonisolated public func assessmentSessionDidEnd(_ session: AEAssessmentSession) {
        Task { @MainActor in
            activeMechanism = .none
            assessmentSession = nil
            delegate?.examLockDidEnd()
        }
    }
}
#endif
