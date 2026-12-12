import Foundation
import DeviceCheck

/// Structured representation of Jamf Pro Managed App Configuration
/// (`com.apple.configuration.managed`) for the iPadOS thin shell.
public struct ManagedAppConfig: Sendable, Equatable {
    public let serverBaseUrl: URL
    public let moodleBaseUrl: URL?
    public let allowedHostSuffixes: [String]
    public let deviceMode: NativeDeviceMode
    public let sharedDevice: Bool
    public let schoolEmergencyPubKeyB64: String?
    public let examModeEnabled: Bool
    public let examAsamFallbackEnabled: Bool
    public let wipeOnBackgroundSeconds: TimeInterval
    public let deviceAssetTag: String?
    public let allowInsecureLocalHttp: Bool

    public init(
        serverBaseUrl: URL,
        moodleBaseUrl: URL? = nil,
        allowedHostSuffixes: [String] = [],
        deviceMode: NativeDeviceMode = .oneToOne,
        sharedDevice: Bool = false,
        schoolEmergencyPubKeyB64: String? = nil,
        examModeEnabled: Bool = true,
        examAsamFallbackEnabled: Bool = true,
        wipeOnBackgroundSeconds: TimeInterval = 120,
        deviceAssetTag: String? = nil,
        allowInsecureLocalHttp: Bool = false
    ) {
        self.serverBaseUrl = serverBaseUrl
        self.moodleBaseUrl = moodleBaseUrl
        self.allowedHostSuffixes = allowedHostSuffixes
        self.deviceMode = deviceMode
        self.sharedDevice = sharedDevice
        self.schoolEmergencyPubKeyB64 = schoolEmergencyPubKeyB64
        self.examModeEnabled = examModeEnabled
        self.examAsamFallbackEnabled = examAsamFallbackEnabled
        self.wipeOnBackgroundSeconds = wipeOnBackgroundSeconds
        self.deviceAssetTag = deviceAssetTag
        self.allowInsecureLocalHttp = allowInsecureLocalHttp
    }

    /// Returns `true` if `url` is allowed to load in the IDE WebView based on
    /// `serverBaseUrl` and `allowedHostSuffixes` with HTTPS-only enforcement.
    public func isAllowedNavigationUrl(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else {
            return false
        }
        let validScheme = scheme == "https" || (allowInsecureLocalHttp && scheme == "http")
        guard validScheme else {
            return false
        }
        if let baseHost = serverBaseUrl.host?.lowercased(), host == baseHost {
            return true
        }
        if let moodleHost = moodleBaseUrl?.host?.lowercased(), host == moodleHost {
            return true
        }
        return allowedHostSuffixes.contains { suffix in
            let normalized = suffix.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
            guard !normalized.isEmpty else { return false }
            return host == normalized || host.hasSuffix(".\(normalized)")
        }
    }

    /// Returns `true` strictly when `url` matches the trusted IDE origin (scheme + host + port).
    /// Used to gate `window.oideNative` bridge injection so external/Moodle pages never receive it.
    public func isTrustedIdeOrigin(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(),
              let baseScheme = serverBaseUrl.scheme?.lowercased(),
              scheme == baseScheme,
              let host = url.host?.lowercased(),
              let baseHost = serverBaseUrl.host?.lowercased(),
              host == baseHost else {
            return false
        }
        let effectivePort = url.port ?? (scheme == "https" ? 443 : 80)
        let basePort = serverBaseUrl.port ?? (baseScheme == "https" ? 443 : 80)
        return effectivePort == basePort
    }
}

/// Reads Jamf Pro Managed App Configuration (`com.apple.configuration.managed`),
/// observes live MDM updates, and publishes strictly PII-free telemetry to
/// `com.apple.feedback.managed`.
@MainActor
public final class ManagedConfigStore {
    public static let managedConfigKey = "com.apple.configuration.managed"
    public static let managedFeedbackKey = "com.apple.feedback.managed"
    public static let wipeCountStorageKey = "de.oide.ipad.nonpii.wipeCount"
    public static let lastWipeIsoStorageKey = "de.oide.ipad.nonpii.lastWipeIso"

    public static let defaultServerUrl = URL(string: "https://ide.luisen-gym.de")!

    private let userDefaults: UserDefaults
    private var observer: NSObjectProtocol?

    public private(set) var current: ManagedAppConfig
    public var onConfigChanged: ((ManagedAppConfig) -> Void)?

    public init(userDefaults: UserDefaults = .standard) {
        self.userDefaults = userDefaults
        self.current = Self.parseConfig(
            from: userDefaults.dictionary(forKey: Self.managedConfigKey)
        )
        startObserving()
    }

    deinit {
        if let observer {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    /// Reloads managed configuration from `UserDefaults` and notifies listeners if changed.
    public func reload() {
        let updated = Self.parseConfig(
            from: userDefaults.dictionary(forKey: Self.managedConfigKey)
        )
        guard updated != current else { return }
        current = updated
        onConfigChanged?(updated)
    }

    /// Records a completed shared-device wipe (non-PII counter + UTC timestamp) and
    /// publishes updated feedback to `com.apple.feedback.managed`.
    public func recordWipeCompleted(
        at date: Date = Date(),
        aacAvailable: Bool
    ) {
        let nextCount = userDefaults.integer(forKey: Self.wipeCountStorageKey) + 1
        let iso = ISO8601DateFormatter().string(from: date)
        userDefaults.set(nextCount, forKey: Self.wipeCountStorageKey)
        userDefaults.set(iso, forKey: Self.lastWipeIsoStorageKey)
        publishManagedFeedback(aacAvailable: aacAvailable)
    }

    /// Writes strictly non-PII operational telemetry to Jamf Managed App Feedback.
    /// Never includes student usernames, display names, workspace IDs, or IP addresses.
    public func publishManagedFeedback(aacAvailable: Bool) {
        let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
        let wipeCount = userDefaults.integer(forKey: Self.wipeCountStorageKey)
        let lastWipeIso = userDefaults.string(forKey: Self.lastWipeIsoStorageKey) ?? ""

        let attestSupported: Bool
        #if targetEnvironment(simulator)
        attestSupported = false
        #else
        attestSupported = DCAppAttestService.shared.isSupported
        #endif

        var feedback: [String: Any] = [
            "appVersion": appVersion,
            "bridgeVersion": OideNativeBridgeVersion.current,
            "deviceMode": current.deviceMode.rawValue,
            "sharedDevice": current.sharedDevice,
            "aacAvailable": aacAvailable,
            "asamFallbackEnabled": current.examAsamFallbackEnabled,
            "attestSupported": attestSupported,
            "wipeCount": wipeCount,
            "lastWipeIso": lastWipeIso,
        ]
        if let assetTag = current.deviceAssetTag, !assetTag.isEmpty {
            feedback["deviceAssetTag"] = assetTag
        }

        userDefaults.set(feedback, forKey: Self.managedFeedbackKey)
    }

    private func startObserving() {
        observer = NotificationCenter.default.addObserver(
            forName: UserDefaults.didChangeNotification,
            object: userDefaults,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.reload()
            }
        }
    }

    /// Validates an HTTPS URL (or HTTP only when `allowInsecureLocalHttp` is explicitly set
    /// for local development or Tailscale testbeds).
    public static func validateEndpointUrl(
        _ raw: String?,
        allowInsecureLocalHttp: Bool
    ) -> URL? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              let host = url.host,
              !host.isEmpty else {
            return nil
        }
        if scheme == "https" {
            return url
        }
        if allowInsecureLocalHttp && scheme == "http" {
            return url
        }
        return nil
    }

    public static func parseConfig(from dict: [String: Any]?) -> ManagedAppConfig {
        guard let dict else {
            return ManagedAppConfig(serverBaseUrl: defaultServerUrl)
        }

        let allowInsecureLocalHttp = (dict["allowInsecureLocalHttp"] as? Bool) ?? false
        let serverBaseUrl = validateEndpointUrl(
            dict["serverBaseUrl"] as? String,
            allowInsecureLocalHttp: allowInsecureLocalHttp
        ) ?? defaultServerUrl

        let moodleBaseUrl = validateEndpointUrl(
            dict["moodleBaseUrl"] as? String,
            allowInsecureLocalHttp: allowInsecureLocalHttp
        )

        let allowedHostSuffixes = (dict["allowedHostSuffixes"] as? [String]) ?? []

        let rawMode = (dict["deviceMode"] as? String) ?? NativeDeviceMode.oneToOne.rawValue
        let deviceMode = NativeDeviceMode(rawValue: rawMode) ?? .oneToOne

        // `shared_cart` mode always enforces `sharedDevice = true` (0 bytes local storage).
        let explicitShared = (dict["sharedDevice"] as? Bool) ?? false
        let sharedDevice = deviceMode == .sharedCart || explicitShared

        let schoolEmergencyPubKeyB64 = (dict["schoolEmergencyPubKeyB64"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        let examModeEnabled = (dict["examModeEnabled"] as? Bool) ?? true
        let examAsamFallbackEnabled = (dict["examAsamFallbackEnabled"] as? Bool) ?? true

        let wipeSecondsNum = dict["wipeOnBackgroundSeconds"] as? NSNumber
        let wipeOnBackgroundSeconds = max(15, wipeSecondsNum?.doubleValue ?? 120)

        let deviceAssetTag = (dict["deviceAssetTag"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        return ManagedAppConfig(
            serverBaseUrl: serverBaseUrl,
            moodleBaseUrl: moodleBaseUrl,
            allowedHostSuffixes: allowedHostSuffixes,
            deviceMode: deviceMode,
            sharedDevice: sharedDevice,
            schoolEmergencyPubKeyB64: schoolEmergencyPubKeyB64?.isEmpty == true ? nil : schoolEmergencyPubKeyB64,
            examModeEnabled: examModeEnabled,
            examAsamFallbackEnabled: examAsamFallbackEnabled,
            wipeOnBackgroundSeconds: wipeOnBackgroundSeconds,
            deviceAssetTag: deviceAssetTag?.isEmpty == true ? nil : deviceAssetTag,
            allowInsecureLocalHttp: allowInsecureLocalHttp
        )
    }
}
