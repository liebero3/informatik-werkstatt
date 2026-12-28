import { AuthClientError, NativeHostAdapter, type AuthClient } from "@oide/client-core";
import { OIDE_API_PREFIX, type SchoolRole, type TokenExchangeResponse } from "@oide/contracts";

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

export const OTHER_ACCOUNT_LOGIN_DE =
  "Das war ein anderes Konto. Melde dich mit dem Konto an, zu dem der Text hier gehört.";

/** Signs in with an account for development; resolves to an error message or `null`. */
export async function devLogin(
  authClient: AuthClient,
  role: SchoolRole,
  sharedDevice: boolean,
  mayReplace?: (userId: string) => boolean,
): Promise<string | null> {
  const requestSession = async () => {
    const res = await fetch(`${OIDE_API_PREFIX}/auth/dev-login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "omit",
      body: JSON.stringify({
        username: role === "teacher" ? "demo-teacher" : "demo-student",
        displayName: role === "teacher" ? "Lehrkraft (Dev)" : "Schüler:in (Dev)",
        role,
        sharedDevice,
        mode: "bearer",
      }),
    });
    if (!res.ok) {
      throw new AuthClientError(`Dev login failed with HTTP ${res.status}`, res.status);
    }
    return (await res.json()) as TokenExchangeResponse;
  };
  try {
    const result = await authClient.signIn(requestSession(), mayReplace);
    return result === "other_account" ? OTHER_ACCOUNT_LOGIN_DE : null;
  } catch (error) {
    if (!(error instanceof AuthClientError)) {
      return "Dev-Login fehlgeschlagen. Bitte prüfe die Internetverbindung.";
    }
    return error.status === 404
      ? "Dev-Login ist auf diesem Server deaktiviert (OIDE_DEV_AUTH_ENABLED=false)."
      : `Dev-Login fehlgeschlagen (HTTP ${error.status})`;
  }
}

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
