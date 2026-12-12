import CryptoKit
import Foundation

/// Verification outcome for 2-tier offline emergency exam unlock.
public enum OfflinePinVerificationResult: Sendable, Equatable {
    case validTier1(matchedBucket: Int64)
    case validTier2(schoolId: String, expiresAtUnixSec: Int64)
    case invalid(reason: String)
}

/// Pure `CryptoKit` 2-tier emergency exam unlock verifier (zero external dependencies):
///
/// - **Tier 1 (Device- & exam-bound 6-digit HMAC-SHA256 one-time code):**
///   - `key = HKDF-SHA256(ikm: examOfflineSeed, salt: "oide-exam-offline-pin-v1", info: "attempt:<examAttemptId>", length: 32)`
///   - `bucket = floor(unixSeconds / 300)` (5-minute window, ±1 bucket clock skew tolerance)
///   - `mac = HMAC-SHA256(key: key, data: "<examAttemptId>:<deviceChallenge>:<bucket>")`
///   - Dynamic truncation (RFC 4226): `offset = mac[31] & 0x0f`, 31-bit big-endian integer `% 1_000_000`, zero-padded to 6 digits.
///   - Constant-time byte comparison.
///
/// - **Tier 2 (Ed25519 signed daily emergency QR payload):**
///   - Wire format: `oide-emergency-v1:<expiresAtUnixSec>:<schoolId>:<nonce>:<signatureBase64Url>`
///   - Signed bytes: UTF-8 of `oide-emergency-v1:<expiresAtUnixSec>:<schoolId>:<nonce>`
///   - Verified against Jamf `schoolEmergencyPubKeyB64` (raw 32-byte Ed25519 public key, Base64)
///     with explicit expiry check (`expiresAtUnixSec > nowUnixSec`).
public struct OfflinePinVerifier: Sendable {
    public static let hkdfSalt = Data("oide-exam-offline-pin-v1".utf8)
    public static let timeBucketSeconds: Int64 = 300
    public static let tier2Prefix = "oide-emergency-v1"

    public init() {}

    /// Generates a cryptographically random 4-digit decimal device challenge (`0000`–`9999`).
    public static func generateDeviceChallenge() -> String {
        let value = UInt32.random(in: 0 ..< 10_000)
        return String(format: "%04u", value)
    }

    /// Computes the 5-minute time bucket index for a given timestamp.
    public static func timeBucket(for date: Date = Date()) -> Int64 {
        Int64(floor(date.timeIntervalSince1970 / Double(timeBucketSeconds)))
    }

    /// Computes the Tier-1 6-digit PIN for an explicit time bucket.
    public func computeTier1Pin(
        examOfflineSeed: Data,
        examAttemptId: String,
        deviceChallenge: String,
        timeBucket: Int64
    ) -> String {
        let derivedKey = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: examOfflineSeed),
            salt: Self.hkdfSalt,
            info: Data("attempt:\(examAttemptId)".utf8),
            outputByteCount: 32
        )
        let message = Data("\(examAttemptId):\(deviceChallenge):\(timeBucket)".utf8)
        let mac = Array(HMAC<SHA256>.authenticationCode(for: message, using: derivedKey))
        let offset = Int(mac[mac.count - 1] & 0x0f)
        let binary: UInt32 =
            (UInt32(mac[offset] & 0x7f) << 24)
            | (UInt32(mac[offset + 1]) << 16)
            | (UInt32(mac[offset + 2]) << 8)
            | UInt32(mac[offset + 3])
        return String(format: "%06u", binary % 1_000_000)
    }

    /// Verifies a teacher-entered 6-digit Tier-1 PIN across `[bucket - 1, bucket, bucket + 1]`
    /// using constant-time byte comparison.
    public func verifyTier1Pin(
        enteredPin: String,
        examOfflineSeed: Data,
        examAttemptId: String,
        deviceChallenge: String,
        now: Date = Date()
    ) -> OfflinePinVerificationResult {
        let trimmed = enteredPin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count == 6, trimmed.allSatisfy(\.isASCII), trimmed.allSatisfy(\.isNumber) else {
            return .invalid(reason: "PIN must be exactly 6 ASCII digits.")
        }
        guard !examOfflineSeed.isEmpty else {
            return .invalid(reason: "Missing exam offline seed.")
        }

        let currentBucket = Self.timeBucket(for: now)
        let enteredBytes = Array(trimmed.utf8)

        for delta in Int64(-1) ... Int64(1) {
            let candidateBucket = currentBucket + delta
            let expected = computeTier1Pin(
                examOfflineSeed: examOfflineSeed,
                examAttemptId: examAttemptId,
                deviceChallenge: deviceChallenge,
                timeBucket: candidateBucket
            )
            if Self.constantTimeEquals(enteredBytes, Array(expected.utf8)) {
                return .validTier1(matchedBucket: candidateBucket)
            }
        }

        return .invalid(reason: "Invalid or expired Tier-1 emergency PIN.")
    }

    /// Verifies a Tier-2 Ed25519 signed daily emergency QR payload against Jamf
    /// `schoolEmergencyPubKeyB64` with explicit expiry enforcement.
    public func verifyTier2EmergencyQr(
        payload: String,
        schoolEmergencyPubKeyB64: String,
        now: Date = Date()
    ) -> OfflinePinVerificationResult {
        let trimmed = payload.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = trimmed.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 5, String(parts[0]) == Self.tier2Prefix else {
            return .invalid(reason: "Malformed Tier-2 emergency QR payload.")
        }

        guard let expiresAtUnixSec = Int64(parts[1]) else {
            return .invalid(reason: "Invalid expiry timestamp in Tier-2 QR payload.")
        }
        let schoolId = String(parts[2])
        let nonce = String(parts[3])
        let sigB64Url = String(parts[4])

        guard !schoolId.isEmpty, !nonce.isEmpty else {
            return .invalid(reason: "Missing schoolId or nonce in Tier-2 QR payload.")
        }

        let nowUnixSec = Int64(floor(now.timeIntervalSince1970))
        guard expiresAtUnixSec > nowUnixSec else {
            return .invalid(reason: "Tier-2 emergency QR payload has expired.")
        }

        guard let pubKeyData = Data(base64Encoded: schoolEmergencyPubKeyB64),
              let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: pubKeyData) else {
            return .invalid(reason: "Invalid schoolEmergencyPubKeyB64 in Managed App Config.")
        }

        guard let signatureData = Self.decodeBase64Url(sigB64Url) else {
            return .invalid(reason: "Invalid base64url signature in Tier-2 QR payload.")
        }

        let signedMessage = Data("\(Self.tier2Prefix):\(expiresAtUnixSec):\(schoolId):\(nonce)".utf8)
        guard publicKey.isValidSignature(signatureData, for: signedMessage) else {
            return .invalid(reason: "Ed25519 signature verification failed.")
        }

        return .validTier2(schoolId: schoolId, expiresAtUnixSec: expiresAtUnixSec)
    }

    /// Constant-time comparison for equal-length byte buffers (no early exit).
    public static func constantTimeEquals(_ lhs: [UInt8], _ rhs: [UInt8]) -> Bool {
        guard lhs.count == rhs.count else { return false }
        var diff: UInt8 = 0
        for index in 0 ..< lhs.count {
            diff |= lhs[index] ^ rhs[index]
        }
        return diff == 0
    }

    public static func decodeBase64Url(_ input: String) -> Data? {
        var base64 = input
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = base64.count % 4
        if remainder > 0 {
            base64.append(String(repeating: "=", count: 4 - remainder))
        }
        return Data(base64Encoded: base64)
    }
}
