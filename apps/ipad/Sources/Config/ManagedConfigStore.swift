import Foundation
import DeviceCheck

/// Structured representation of Jamf Pro Managed App Configuration
/// (`com.apple.configuration.managed`) for the iPadOS thin shell.
public struct ManagedAppConfig: Sendable, Equatable {
    public let serverBaseUrl: URL
    public let moodleBaseUrl: URL?
    public let oidcIssuerUrl: URL?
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
        oidcIssuerUrl: URL? = nil,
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
        self.oidcIssuerUrl = oidcIssuerUrl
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

    /// Returns `true` if `host` is `localhost`, loopback, RFC1918 private IPv4, or Tailscale CGNAT (`100.64.0.0/10`).
    public static func isAllowedLocalDevHost(_ host: String) -> Bool {
        let lower = host.lowercased()
        if lower == "localhost" || lower == "127.0.0.1" || lower == "::1" || lower == "[::1]" {
            return true
        }
        let parts = lower.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        var octets: [UInt8] = []
        octets.reserveCapacity(4)
        for part in parts {
            guard !part.isEmpty,
                  part.allSatisfy({ $0.isASCII && $0.isNumber }),
                  part.count == 1 || !part.hasPrefix("0"),
                  let octet = UInt8(part) else {
                return false
            }
            octets.append(octet)
        }
        let a = octets[0], b = octets[1]
        if a == 10 { return true }                                // 10.0.0.0/8 (RFC1918)
        if a == 172 && (16 ... 31).contains(b) { return true }    // 172.16.0.0/12 (RFC1918)
        if a == 192 && b == 168 { return true }                   // 192.168.0.0/16 (RFC1918)
        if a == 100 && (64 ... 127).contains(b) { return true }   // 100.64.0.0/10 (Tailscale CGNAT)
        return false
    }

    /// Returns `true` if `url` is allowed to load in the IDE WebView based on
    /// `serverBaseUrl`, `moodleBaseUrl`, `oidcIssuerUrl`, and `allowedHostSuffixes` with strict HTTPS-only enforcement.
    public func isAllowedNavigationUrl(_ url: URL) -> Bool {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: true),
              components.user == nil,
              components.password == nil,
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty else {
            return false
        }
        let validScheme = scheme == "https"
            || (allowInsecureLocalHttp && scheme == "http" && Self.isAllowedLocalDevHost(host))
        guard validScheme else {
            return false
        }
        if let baseHost = serverBaseUrl.host?.lowercased(), host == baseHost {
            return true
        }
        if let moodleHost = moodleBaseUrl?.host?.lowercased(), host == moodleHost {
            return true
        }
        if let oidcHost = oidcIssuerUrl?.host?.lowercased(), host == oidcHost {
            return true
        }
        return allowedHostSuffixes.contains { suffix in
            let normalized = suffix.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
            guard !normalized.isEmpty else { return false }
            return host == normalized || host.hasSuffix(".\(normalized)")
        }
    }

    /// Returns `true` strictly when `(scheme, host, port)` matches the trusted IDE origin
    /// (normalizing default ports `443` for `https` and `80` for `http`; port `0` from
    /// `WKSecurityOrigin` is treated as the scheme default port).
    public func isTrustedIdeOrigin(scheme: String, host: String, port: Int?) -> Bool {
        guard let baseScheme = serverBaseUrl.scheme?.lowercased(),
              let baseHost = serverBaseUrl.host?.lowercased() else {
            return false
        }
        let normalizedScheme = scheme.lowercased()
        let normalizedHost = host.lowercased()
        guard normalizedScheme == baseScheme, normalizedHost == baseHost else {
            return false
        }
        let defaultPort = normalizedScheme == "https" ? 443 : 80
        let effectivePort = (port == nil || port == 0) ? defaultPort : port!
        let baseEffectivePort = serverBaseUrl.port ?? defaultPort
        return effectivePort == baseEffectivePort
    }

    /// Returns `true` strictly when `url` matches the trusted IDE origin (scheme + host + port)
    /// and contains no embedded userinfo (`user@host`).
    public func isTrustedIdeOrigin(_ url: URL) -> Bool {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: true),
              components.user == nil,
              components.password == nil,
              let scheme = components.scheme,
              let host = components.host else {
            return false
        }
        return isTrustedIdeOrigin(scheme: scheme, host: host, port: components.port)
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
    private nonisolated(unsafe) var observer: NSObjectProtocol?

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
              let components = URLComponents(url: url, resolvingAgainstBaseURL: true),
              components.user == nil,
              components.password == nil,
              let scheme = components.scheme?.lowercased(),
              let host = components.host,
              !host.isEmpty else {
            return nil
        }
        if scheme == "https" {
            return url
        }
        if allowInsecureLocalHttp && scheme == "http" && ManagedAppConfig.isAllowedLocalDevHost(host) {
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

        let oidcIssuerUrl = validateEndpointUrl(
            dict["oidcIssuerUrl"] as? String,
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
            oidcIssuerUrl: oidcIssuerUrl,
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
