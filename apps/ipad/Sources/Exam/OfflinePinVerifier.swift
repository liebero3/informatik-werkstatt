import CryptoKit
import Foundation

/// Verification outcome for 2-tier offline emergency exam unlock.
public enum OfflinePinVerificationResult: Sendable, Equatable {
    case validTier1(matchedBucket: Int64)
    case validTier2(schoolId: String, issuedAtEpochSec: Int64, expiresAtEpochSec: Int64)
    case invalid(reason: String)
}

/// Pure `CryptoKit` 2-tier emergency exam unlock verifier (zero external dependencies):
///
/// - **Tier 1 (Device- & exam-bound 6-digit HMAC-SHA256 one-time code):**
///   - Input guards: `examOfflineSeed.count >= 16` (128+ bits), `deviceChallenge` matches `^[0-9]{4}$`,
///     `examAttemptId` is non-empty with zero `:`, whitespace, or control chars, `enteredPin` matches `^[0-9]{6}$`.
///   - `key = HKDF-SHA256(ikm: examOfflineSeed, salt: "oide-exam-offline-pin-v1", info: "attempt:<examAttemptId>", length: 32)`
///   - `bucket = floor(unixSeconds / 300)` (5-minute window, ±1 bucket clock skew tolerance)
///   - `mac = HMAC-SHA256(key: key, data: "<examAttemptId>:<deviceChallenge>:<bucket>")`
///   - Dynamic truncation (RFC 4226): `offset = mac[31] & 0x0f`, 31-bit big-endian integer `% 1_000_000`, zero-padded to 6 digits.
///   - Constant-time byte comparison.
///
/// - **Tier 2 (Ed25519 signed daily emergency QR payload):**
///   - Wire format: `oide-emergency-v1:<issuedAtEpochSec>:<expiresAtEpochSec>:<schoolId>:<nonce>:<signatureBase64Url>`
///   - Signed bytes: UTF-8 of `oide-emergency-v1:<issuedAtEpochSec>:<expiresAtEpochSec>:<schoolId>:<nonce>`
///   - Enforces canonical ASCII digits, `expiresAtEpochSec > issuedAtEpochSec`, max validity window `<= 86_400 s` (24 h),
///     `issuedAtEpochSec <= now + 300`, `expiresAtEpochSec > now`, canonical Base64URL (`[A-Za-z0-9_-]`, no `=`),
///     exact 64-byte Ed25519 signature, and exact 32-byte raw Ed25519 public key (`schoolEmergencyPubKeyB64`).
public struct OfflinePinVerifier: Sendable {
    public static let hkdfSalt = Data("oide-exam-offline-pin-v1".utf8)
    public static let timeBucketSeconds: Int64 = 300
    public static let minSeedBytes: Int = 16
    public static let tier2Prefix = "oide-emergency-v1"
    public static let maxTier2ValiditySeconds: Int64 = 86_400
    public static let maxTier2FutureSkewSeconds: Int64 = 300
    public static let ed25519PublicKeyBytes: Int = 32
    public static let ed25519SignatureBytes: Int = 64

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
    /// using strict input validation and constant-time byte comparison.
    public func verifyTier1Pin(
        enteredPin: String,
        examOfflineSeed: Data,
        examAttemptId: String,
        deviceChallenge: String,
        now: Date = Date()
    ) -> OfflinePinVerificationResult {
        guard Self.isExactAsciiDigits(enteredPin, length: 6) else {
            return .invalid(reason: "PIN must be exactly 6 ASCII digits.")
        }
        guard Self.isExactAsciiDigits(deviceChallenge, length: 4) else {
            return .invalid(reason: "Device challenge must be exactly 4 ASCII digits.")
        }
        guard Self.isValidAttemptIdentifier(examAttemptId) else {
            return .invalid(reason: "Invalid examAttemptId (must be non-empty without ':', whitespace, or control chars).")
        }
        guard examOfflineSeed.count >= Self.minSeedBytes else {
            return .invalid(reason: "Exam offline seed must be at least 16 bytes (128 bits).")
        }

        let currentBucket = Self.timeBucket(for: now)
        let enteredBytes = Array(enteredPin.utf8)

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
    /// `schoolEmergencyPubKeyB64` with strict timestamp, window, encoding, and length checks.
    public func verifyTier2EmergencyQr(
        payload: String,
        schoolEmergencyPubKeyB64: String,
        now: Date = Date()
    ) -> OfflinePinVerificationResult {
        let trimmed = payload.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = trimmed.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 6, String(parts[0]) == Self.tier2Prefix else {
            return .invalid(reason: "Malformed Tier-2 emergency QR payload.")
        }

        let issuedStr = String(parts[1])
        let expiresStr = String(parts[2])
        let schoolId = String(parts[3])
        let nonce = String(parts[4])
        let sigB64Url = String(parts[5])

        guard let issuedAtEpochSec = Self.parseCanonicalEpochSeconds(issuedStr),
              let expiresAtEpochSec = Self.parseCanonicalEpochSeconds(expiresStr) else {
            return .invalid(reason: "Timestamps in Tier-2 QR payload must be canonical ASCII epoch digits.")
        }

        guard expiresAtEpochSec > issuedAtEpochSec else {
            return .invalid(reason: "Tier-2 QR expiry must be strictly greater than issuedAt.")
        }
        guard (expiresAtEpochSec - issuedAtEpochSec) <= Self.maxTier2ValiditySeconds else {
            return .invalid(reason: "Tier-2 QR validity window exceeds 24 hours.")
        }

        let nowUnixSec = Int64(floor(now.timeIntervalSince1970))
        guard issuedAtEpochSec <= (nowUnixSec + Self.maxTier2FutureSkewSeconds) else {
            return .invalid(reason: "Tier-2 QR issuedAt is too far in the future.")
        }
        guard expiresAtEpochSec > nowUnixSec else {
            return .invalid(reason: "Tier-2 emergency QR payload has expired.")
        }

        guard Self.isValidAttemptIdentifier(schoolId), Self.isValidAttemptIdentifier(nonce) else {
            return .invalid(reason: "Invalid schoolId or nonce in Tier-2 QR payload.")
        }

        guard let pubKeyData = Data(base64Encoded: schoolEmergencyPubKeyB64),
              pubKeyData.count == Self.ed25519PublicKeyBytes,
              let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: pubKeyData) else {
            return .invalid(reason: "Invalid 32-byte schoolEmergencyPubKeyB64 in Managed App Config.")
        }

        guard let signatureData = Self.decodeCanonicalBase64Url(sigB64Url),
              signatureData.count == Self.ed25519SignatureBytes else {
            return .invalid(reason: "Invalid canonical 64-byte base64url Ed25519 signature.")
        }

        let signedMessage = Data(
            "\(Self.tier2Prefix):\(issuedAtEpochSec):\(expiresAtEpochSec):\(schoolId):\(nonce)".utf8
        )
        guard publicKey.isValidSignature(signatureData, for: signedMessage) else {
            return .invalid(reason: "Ed25519 signature verification failed.")
        }

        return .validTier2(
            schoolId: schoolId,
            issuedAtEpochSec: issuedAtEpochSec,
            expiresAtEpochSec: expiresAtEpochSec
        )
    }

    // MARK: - Strict Validation Helpers

    public static func isExactAsciiDigits(_ value: String, length: Int) -> Bool {
        let bytes = Array(value.utf8)
        guard bytes.count == length else { return false }
        return bytes.allSatisfy { $0 >= 0x30 && $0 <= 0x39 }
    }

    public static func parseCanonicalEpochSeconds(_ value: String) -> Int64? {
        let bytes = Array(value.utf8)
        guard !bytes.isEmpty, bytes.count <= 15 else { return nil }
        guard bytes.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return nil }
        if bytes.count > 1 && bytes[0] == 0x30 {
            return nil
        }
        return Int64(value)
    }

    public static func isValidAttemptIdentifier(_ value: String) -> Bool {
        guard !value.isEmpty else { return false }
        for scalar in value.unicodeScalars {
            if scalar == ":" || scalar.value <= 0x20 || scalar.value == 0x7F {
                return false
            }
            if CharacterSet.whitespacesAndNewlines.contains(scalar) {
                return false
            }
        }
        return true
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

    /// Decodes strict unpadded Base64URL (`[A-Za-z0-9_-]`) and verifies canonical re-encoding.
    public static func decodeCanonicalBase64Url(_ input: String) -> Data? {
        guard !input.isEmpty else { return nil }
        let validAlphabet = input.utf8.allSatisfy { byte in
            (byte >= 0x41 && byte <= 0x5A)     // A-Z
                || (byte >= 0x61 && byte <= 0x7A) // a-z
                || (byte >= 0x30 && byte <= 0x39) // 0-9
                || byte == 0x2D                   // -
                || byte == 0x5F                   // _
        }
        guard validAlphabet, input.count % 4 != 1 else { return nil }

        var base64 = input
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = base64.count % 4
        if remainder > 0 {
            base64.append(String(repeating: "=", count: 4 - remainder))
        }
        guard let decoded = Data(base64Encoded: base64) else { return nil }

        // Ensure canonical encoding (no non-zero trailing padding bits).
        let reencoded = decoded.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        guard reencoded == input else { return nil }
        return decoded
    }
}
