import { NativeHostAdapter } from "@oide/client-core";
import { OIDE_API_PREFIX } from "@oide/contracts";

/** The iPad app saves with a token of its own while the page sleeps; a cookie is no use to it. */
export function isInNativeApp(): boolean {
  return new NativeHostAdapter().isAvailable();
}

/**
 * Whether this page runs in the iPad app on a shared device. A page has to know this before it
 * renders: if it changed under an open task, the text typed there would not be saved.
 */
export function isSharedAppDevice(): Promise<boolean> {
  return new NativeHostAdapter().isSharedDevice();
}

/** What a page keeps in its history entry about how it was signed in. */
export interface SignInHistoryState {
  /** Signed in with a one-time code, for this page only. */
  readonly oideCodeLogin?: boolean;
}

/**
 * Whether this page was signed in with a one-time code before a reload. It then does not take over
 * the session cookie, which can belong to another account.
 */
export function wasSignedInByCode(): boolean {
  return (window.history.state as SignInHistoryState | null)?.oideCodeLogin === true;
}

export interface SchoolLoginOptions {
  /** Path in the IDE or the cockpit where the login returns to. */
  readonly returnTo: string;
  /** Nothing stays on a shared device, so a reload signs out there. */
  readonly sharedDevice: boolean;
  /** Even if the sign-on server still knows somebody, it asks who signs in. */
  readonly asksWho?: boolean;
  /** Detected by default. */
  readonly inNativeApp?: boolean;
}

export function buildSchoolLoginHref(options: SchoolLoginOptions): string {
  const params = new URLSearchParams({ redirectTo: options.returnTo });
  if (options.sharedDevice) {
    params.set("sharedDevice", "true");
  }
  if (options.asksWho === true) {
    params.set("prompt", "login");
  }
  if (options.inNativeApp ?? isInNativeApp()) {
    params.set("mode", "bearer");
  }
  return `${OIDE_API_PREFIX}/auth/oidc/login?${params}`;
}

export const LOGOUT_FAILED_DE =
  "Abmelden hat nicht geklappt. Bitte lade die Seite neu und melde dich noch einmal ab.";

export const LOGIN_FAILED_DE =
  "Die Anmeldung hat nicht geklappt oder zu lange gedauert. Bitte melde dich noch einmal an.";

export const CONNECTION_LOST_DE =
  "Keine Verbindung zum Server. Prüfe das WLAN und versuche es noch einmal.";

/** Explains why a school login came back without signing in; `null` if the fragment names no error. */
export function describeLoginError(fragment: string): string | null {
  const reason = new URLSearchParams(fragment.replace(/^#/, "")).get("login_error");
  if (reason === null) {
    return null;
  }
  return reason === "cancelled"
    ? "Die Anmeldung wurde abgebrochen. Du kannst dich jederzeit neu anmelden."
    : LOGIN_FAILED_DE;
}
