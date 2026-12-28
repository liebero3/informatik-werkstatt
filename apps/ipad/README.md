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
| `oidcIssuerUrl` | `String` (HTTPS URL) | *(optional)* | OIDC issuer of the school login, same value as `OIDE_OIDC_ISSUER` on the server. **Required for "Schul-Login":** without it (or a matching `allowedHostSuffixes` entry) the app blocks the redirect to the login server and names the blocked host |
| `allowedHostSuffixes` | `[String]` | `[]` | Additional allowed HTTPS host suffixes for `WKNavigationDelegate`, e.g. an identity provider that the OIDC issuer forwards to |
| `deviceMode` | `String` | `"one_to_one"` | `"shared_cart"`, `"one_to_one"`, or `"teacher"` |
| `sharedDevice` | `Bool` | `false` (`true` for `shared_cart`) | Forces `.nonPersistent()` `WKWebsiteDataStore` and 0-byte local persistence. The web app asks for this value (`getEnvironment`): "Gemeinsames Gerät" is always ticked, the school login always asks again, and "Abmelden" wipes like "iPad leeren" |
| `schoolEmergencyPubKeyB64` | `String` (Base64) | *(optional)* | 32-byte raw Ed25519 public key for Tier-2 daily emergency unlock QR |
| `examModeEnabled` | `Bool` | `true` | Enables `DualExamContainerVC` + AAC/ASAM exam locking |
| `examAsamFallbackEnabled` | `Bool` | `true` | Enables Day-1 Jamf ASAM (`UIAccessibility.requestGuidedAccessSession`) fallback |
| `wipeOnBackgroundSeconds` | `Number` | `120` | Shared devices only: if the app was in the background or the iPad asleep for at least this many seconds (minimum 15), it wipes on return, before the privacy shield is lifted. Open changes are saved first, with retries for about 10 seconds; **changes are lost if the server stays unreachable during that time**. Not during an active native exam, but see "Exams on shared iPads" below |
| `deviceAssetTag` | `String` | *(optional)* | Non-PII school inventory tag reported back via Managed App Feedback |
| `allowInsecureLocalHttp` | `Bool` | `false` | Dev/Tailscale override allowing `http://` endpoints |

### Managed App Feedback (`com.apple.feedback.managed`)

`ManagedConfigStore` publishes strictly non-PII operational telemetry (`appVersion`, `bridgeVersion`, `deviceMode`, `sharedDevice`, `aacAvailable`, `asamFallbackEnabled`, `attestSupported`, `wipeCount`, `lastWipeIso`, optional `deviceAssetTag`).

## Behavior Without Browser Chrome

- **Network errors:** If a page cannot be loaded, the app shows a retry screen. If another page is still open, it stays visible and a notice offers another attempt.
- **Page ended by iOS:** The app reloads the page once by itself. If iOS ends it again within a minute, the retry screen appears.
- **Links to new windows:** Allowed hosts open in a full-screen page with a "Fertig" button (without the native bridge). "Fertig" leaves the page like a browser does, so that it saves its last changes. Other `http(s)` addresses open in Safari.
- **Downloads:** Saved to a temporary folder, offered through the share sheet as soon as no other dialog or link page is open, and deleted afterwards. Failed downloads always show a notice.
- **Exams:** New windows and downloads are blocked with a notice.
- **One window:** `Resources/Info.plist` disables multiple scenes, because each scene would hold its own session that a wipe in the other window does not reach.
- **Tab:** Indents only while the caret is in the code editor. After `Esc`, the next Tab leaves the editor, as in the web version. The web editor marks this state with `data-tab-leaves-editor`.

### Exams on Shared iPads

The exception from the idle wipe only covers native exams (`startExamFromTicket`), and the web app does not start any at the moment. **Every exam that is currently written in the web app is wiped and signed out like any other session** once the iPad has slept for `wipeOnBackgroundSeconds`. Raise the value in Jamf for exam days if students should be able to close the cover for longer.

"iPad leeren" inside a link page only signs out there, because the page has no native bridge. Tap "Fertig" and use "iPad leeren" on the start page.

### Known Limits on Shared iPads

- **Short return after iOS ended the page:** If the background upload failed, iOS ended the page process, and the app is opened again before `wipeOnBackgroundSeconds`, the reloaded page starts signed out and the changes that were not uploaded are discarded.
- **Copies in the Files app:** The share sheet can save a download to the Files app. The wipe does not remove such copies.

## Manual Test on a Real iPad

There is no Swift toolchain in CI, so check these points before every release:

1. The web workshop shows its preview, also inside a native exam.
2. Start without Wi-Fi: the retry screen appears; "Erneut versuchen" works once Wi-Fi is back.
3. Cockpit: exam transitions ask for confirmation; "Abbrechen" and "OK" both take effect.
4. "Live mitarbeiten" opens and "Fertig" returns to the cockpit; an external link opens Safari. Text typed right before "Fertig" is saved.
5. The SVG export and the exam archive offer the complete file in the share sheet, also after leaving an exam workspace through "Lehrer-Cockpit". A download that fails (Wi-Fi off) shows a notice.
6. "Schul-Login" works with `oidcIssuerUrl` and names the blocked host without it.
7. Hardware keyboard: Tab indents in the editor, moves on from "Ausführen", and leaves the editor after `Esc`, also after waiting a few seconds.
8. Shared device: open a project, sleep the iPad for longer than `wipeOnBackgroundSeconds`, wake it: the start page appears without a glimpse of the old session, and the last change was saved. Repeat with a link page, a dialog, and the share sheet open, with a shorter pause (no wipe), and with Wi-Fi switched on only a few seconds after waking (the change must still be saved). Type on a hardware keyboard while "Änderungen werden gespeichert" is shown: nothing of it may reach the old project.
9. The app offers no second window (App Exposé, Split View with itself).
10. Shared device: "Gemeinsames Gerät" is ticked and cannot be changed. Sign in with "Schul-Login", tap "Abmelden", then "Schul-Login" again: the login server asks for name and password. Repeat in the cockpit. On a personal iPad, the box can be changed and "Abmelden" does not wipe.

## Release Cadence (`ipad/v*` Tags)

The iPadOS thin shell is decoupled from daily web/backend deployments:

1. Tag a release on `main`: `git tag ipad/v1.0.0 && git push origin ipad/v1.0.0`
2. Apple **Xcode Cloud** triggers on `ipad/v*`, builds with `xcodegen`, and uploads to **TestFlight**.
3. Promote to **Apple School Manager (ASM) Private Custom App** → **Jamf Pro Device-Based VPP** (no student Apple IDs required).
