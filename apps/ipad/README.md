# `apps/ipad/` — 100% MIT iPadOS Thin-App

Ultra-thin UIKit + SwiftUI-Modal `WKWebView` shell for `informatik-werkstatt` targeting **iPadOS 17.0+**.

## Architectural Principles

- **Zero external dependencies:** Uses exclusively Apple system frameworks (`Foundation`, `UIKit`, `WebKit`, `SwiftUI`, `AVFoundation`, `CryptoKit`, `DeviceCheck`, `AutomaticAssessmentConfiguration`, `Security`). Zero third-party SwiftPM packages, zero Private-API swizzling.
- **Zero business logic in Swift:** All compilers, VMs, SQL engines, and didactic modules live on the school server (`apps/web/` + `apps/backend/`). The `.ipa` ships only native chrome, Jamf config, 7-step Shared iPad wipe, hardware keyboard shortcuts, 40-pt `CodeAccessoryBar`, lossless background save flush, `AVFoundation` QR scanner, AAC/ASAM exam lock, Dual-`WKWebView` exam container, and 2-tier offline emergency unlock.
- **Single Source of Truth (`OideContracts.swift`):** `Sources/Generated/OideContracts.swift` is deterministically generated from `packages/contracts` by `scripts/gen-swift-contracts.ts` and verified on every Linux CI run via `pnpm check:swift-contracts`.

## Building with XcodeGen (macOS / Xcode Cloud)

```bash
# 1. Ensure Swift contracts are up to date (from repo root)
pnpm build
pnpm check:swift-contracts

# 2. Generate Xcode project (zero SPM downloads)
cd apps/ipad
xcodegen generate
open OideIpad.xcodeproj
```

## Jamf Pro Managed App Configuration (`com.apple.configuration.managed`)

| Key | Type | Default | Description |
|---|---|---|---|
| `serverBaseUrl` | `String` (HTTPS URL) | `https://ide.luisen-gym.de` | Primary IDE origin (strictly gates `window.oideNative` v1 injection) |
| `moodleBaseUrl` | `String` (HTTPS URL) | *(optional)* | School Moodle origin for Dual-`WKWebView` Exam Part A (never receives `window.oideNative`) |
| `allowedHostSuffixes` | `[String]` | `[]` | Additional allowed HTTPS host suffixes for `WKNavigationDelegate` |
| `deviceMode` | `String` | `"one_to_one"` | `"shared_cart"`, `"one_to_one"`, or `"teacher"` |
| `sharedDevice` | `Bool` | `false` (`true` for `shared_cart`) | Forces `.nonPersistent()` `WKWebsiteDataStore` and 0-byte local persistence |
| `schoolEmergencyPubKeyB64` | `String` (Base64) | *(optional)* | 32-byte raw Ed25519 public key for Tier-2 daily emergency unlock QR |
| `examModeEnabled` | `Bool` | `true` | Enables `DualExamContainerVC` + AAC/ASAM exam locking |
| `examAsamFallbackEnabled` | `Bool` | `true` | Enables Day-1 Jamf ASAM (`UIAccessibility.requestGuidedAccessSession`) fallback |
| `wipeOnBackgroundSeconds` | `Number` | `120` | Background timeout (seconds) before triggering Shared iPad wipe |
| `deviceAssetTag` | `String` | *(optional)* | Non-PII school inventory tag reported back via Managed App Feedback |
| `allowInsecureLocalHttp` | `Bool` | `false` | Dev/Tailscale override allowing `http://` endpoints |

### Managed App Feedback (`com.apple.feedback.managed`)

`ManagedConfigStore` publishes strictly non-PII operational telemetry (`appVersion`, `bridgeVersion`, `deviceMode`, `sharedDevice`, `aacAvailable`, `asamFallbackEnabled`, `attestSupported`, `wipeCount`, `lastWipeIso`, optional `deviceAssetTag`).

## Release Cadence (`ipad/v*` Tags)

The iPadOS thin shell is decoupled from daily web/backend deployments:

1. Tag a release on `main`: `git tag ipad/v1.0.0 && git push origin ipad/v1.0.0`
2. Apple **Xcode Cloud** triggers on `ipad/v*`, builds with `xcodegen`, and uploads to **TestFlight**.
3. Promote to **Apple School Manager (ASM) Private Custom App** → **Jamf Pro Device-Based VPP** (no student Apple IDs required).
