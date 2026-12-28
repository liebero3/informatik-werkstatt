import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { isConnectionError, type AuthClient, type SessionEnd } from "@oide/client-core";
import type { Principal } from "@oide/contracts";
import {
  PAGE_ID,
  announceCookieLogin,
  canReachOtherTabs,
  listenToOtherTabs,
  tellOtherTabs,
  type TabMessage,
} from "../account-tabs.js";
import {
  CONNECTION_LOST_DE,
  LOGIN_FAILED_DE,
  buildSchoolLoginHref,
  describeLoginError,
  type SignInHistoryState,
} from "../school-login.js";
import { sanitizeAppReturnPath } from "./ide-router.js";

/** Where a login in a window of its own ends. */
const LOGIN_WINDOW_PATH = "/app/login-window";

export const OTHER_ACCOUNT_LOGIN_DE =
  "Das war ein anderes Konto. Melde dich mit dem Konto an, zu dem der Text hier gehört.";

/** Attributes for the link to the school login. */
export interface SchoolLoginLink {
  readonly href: string;
  readonly target?: string;
  readonly rel?: string;
}

export interface SchoolLoginLinkOptions {
  readonly returnTo: string;
  readonly sharedDevice: boolean;
  /** Text that is only on this page: the login then opens a window of its own. */
  readonly keepsPageOpen: boolean;
  /** The page only takes one account back, so the sign-on server must not pick another. */
  readonly asksWho: boolean;
}

export function buildSchoolLoginLink(options: SchoolLoginLinkOptions): SchoolLoginLink {
  const { returnTo, sharedDevice, keepsPageOpen, asksWho } = options;
  // Without a way to hand the login back, a window of its own would be a dead end.
  return keepsPageOpen && canReachOtherTabs()
    ? {
        href: buildSchoolLoginHref({
          returnTo: `${LOGIN_WINDOW_PATH}?for=${PAGE_ID}`,
          sharedDevice,
          asksWho,
        }),
        target: "_blank",
        // Only a window with an opener may close itself after the login.
        rel: "opener",
      }
    : { href: buildSchoolLoginHref({ returnTo, sharedDevice, asksWho }) };
}

export interface LoginWindowResult {
  readonly pageId: string;
  readonly code: string | null;
  readonly fragment: string;
}

/** Reads how the login of this window went; `null` if this is an ordinary page. */
export function readLoginWindow(
  location: Pick<Location, "pathname" | "search" | "hash" | "origin">,
): LoginWindowResult | null {
  const params = new URLSearchParams(location.hash.slice(1));
  const code = params.get("code");
  const { pathname, searchParams } = new URL(
    code !== null ? sanitizeAppReturnPath(params.get("next")) : location.pathname + location.search,
    location.origin,
  );
  return pathname === LOGIN_WINDOW_PATH
    ? { pageId: searchParams.get("for") ?? "", code, fragment: location.hash }
    : null;
}

/** All that a login window shows: it passes the login on and closes. */
export function LoginWindow({ pageId, code, fragment }: LoginWindowResult) {
  const [isReceived, setIsReceived] = useState(false);
  useEffect(() => {
    window.history.replaceState(null, "", LOGIN_WINDOW_PATH);
    const stop = listenToOtherTabs((message) => {
      if (message.kind === "login-received" && message.pageId === pageId) {
        setIsReceived(true);
        window.close();
      }
    });
    tellOtherTabs({ kind: "login-finished", pageId, code, fragment });
    return stop;
  }, [code, fragment, pageId]);

  return (
    <main style={{ maxWidth: "36rem", margin: "15vh auto", padding: "0 16px" }}>
      <p role="status">
        {isReceived
          ? "Fertig. Schließe dieses Fenster und arbeite im anderen weiter."
          : "Die Anmeldung wird an das andere Fenster weitergegeben. Ist es nicht mehr offen, öffne die Startseite neu."}
      </p>
      {isReceived ? null : <a href="/app">Zur Startseite</a>}
    </main>
  );
}

export interface AccountTabsOptions {
  readonly authClient: AuthClient;
  /** The same account is signed in again: whatever failed meanwhile can be sent now. */
  readonly onResumed: () => void;
  /** Somebody signed out in another tab. Also called for guests. */
  readonly onSignedOut: (isWipe: boolean) => void;
  /** `null` after a login that went well. */
  readonly onLoginMessage: (textDe: string | null) => void;
}

/**
 * Follows logins and logouts in the other tabs of this browser. Returns why this page cannot save
 * any more, or `null` while everything is fine.
 */
export function useAccountTabs(options: AccountTabsOptions): SessionEnd | null {
  const { authClient } = options;
  const latest = useRef(options);
  latest.current = options;
  const [sessionEnd, setSessionEnd] = useState<SessionEnd | null>(null);

  useEffect(() => {
    let previous = authClient.getState();
    const stopFollowing = authClient.onAuthChange((state) => {
      setSessionEnd(state.sessionEnd);
      const wasEnded = previous.sessionEnd !== null;
      const isSameAccount = previous.principal?.userId === state.principal?.userId;
      previous = state;
      if (wasEnded && state.sessionEnd === null && isSameAccount) {
        latest.current.onResumed();
      }
    });
    const stopAnnouncing = announceCookieLogin(authClient);
    const stopListening = listenToOtherTabs((message) => {
      if (message.kind === "login-finished" && message.pageId === PAGE_ID) {
        tellOtherTabs({ kind: "login-received", pageId: PAGE_ID });
        void finishLogin(authClient, message).then(latest.current.onLoginMessage);
        return;
      }
      if (message.kind === "signed-out") {
        latest.current.onSignedOut(message.isWipe);
        return;
      }
      const state = authClient.getState();
      if (state.principal === null || state.hasBearerToken) {
        return;
      }
      const mayHaveChangedCookie =
        message.kind === "signed-in"
          ? state.sessionEnd !== null || message.userId !== state.principal.userId
          : // The login of another page may have put somebody else into the cookie.
            message.kind === "login-finished" && message.code === null;
      if (mayHaveChangedCookie) {
        void authClient.signInAgain(null).catch(() => {});
      }
    });
    return () => {
      stopFollowing();
      stopAnnouncing();
      stopListening();
    };
  }, [authClient]);

  return sessionEnd;
}

/** Signs this page in with what its login window brought back; resolves to an error message. */
async function finishLogin(
  authClient: AuthClient,
  { code, fragment }: Extract<TabMessage, { kind: "login-finished" }>,
): Promise<string | null> {
  const loginError = describeLoginError(fragment);
  if (loginError !== null) {
    return loginError;
  }
  try {
    const session = code !== null ? await authClient.redeemOneTimeCode(code) : null;
    if (!(await authClient.signInAgain(session))) {
      return OTHER_ACCOUNT_LOGIN_DE;
    }
    const history: SignInHistoryState = {
      ...window.history.state,
      oideCodeLogin: session !== null,
    };
    window.history.replaceState(history, "");
    return null;
  } catch (error) {
    return isConnectionError(error) ? CONNECTION_LOST_DE : LOGIN_FAILED_DE;
  }
}

function AccountBanner({
  labelDe,
  children,
}: {
  readonly labelDe: string;
  readonly children: ComponentChildren;
}) {
  return (
    <div
      role="alert"
      aria-label={labelDe}
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "8px",
        padding: "6px 12px",
        borderBottom: "1px solid var(--oide-border)",
        borderLeft: "3px solid var(--oide-danger)",
        background: "var(--oide-danger-soft)",
        color: "var(--oide-fg)",
        fontSize: "13px",
      }}
    >
      {children}
    </div>
  );
}

export interface SessionExpiredBannerProps {
  readonly sessionEnd: SessionEnd;
  readonly principal: Principal;
  /** `null` where only the LMS can sign in again. */
  readonly loginLink: SchoolLoginLink | null;
  /** Only for accounts of the dev login. */
  readonly onDevLogin: () => void;
}

/** Stays on top of the page, which keeps everything typed, until the account is back. */
export function SessionExpiredBanner({
  sessionEnd,
  principal,
  loginLink,
  onDevLogin,
}: SessionExpiredBannerProps) {
  const reason =
    sessionEnd === "other_account"
      ? `In diesem Browser ist jetzt ein anderes Konto angemeldet. Diese Seite gehört zu „${principal.displayName}“.`
      : "Deine Anmeldung ist abgelaufen oder wurde in einem anderen Tab beendet.";
  return (
    <AccountBanner labelDe="Nicht mehr angemeldet">
      <span>
        {reason} Dein Text bleibt hier stehen, wird aber gerade nicht gespeichert.{" "}
        {loginLink === null
          ? "Kopiere ihn zur Sicherheit und öffne die Aufgabe dann neu aus Moodle."
          : loginLink.target === undefined
            ? "Kopiere ihn zur Sicherheit und melde dich dann neu an."
            : "Melde dich in einem neuen Fenster mit demselben Konto an, dann geht es hier weiter."}
      </span>
      <div style={{ display: "inline-flex", flexWrap: "wrap", gap: "6px" }}>
        {loginLink !== null ? (
          <a {...loginLink} class="oide-btn oide-btn--primary oide-btn--compact">
            Neu anmelden
          </a>
        ) : null}
        {principal.authMethod === "password" ? (
          <button type="button" class="oide-btn oide-btn--compact" onClick={onDevLogin}>
            Dev-Login
          </button>
        ) : null}
      </div>
    </AccountBanner>
  );
}

/** Shown when the server could not be asked who is signed in. */
export function ConnectionLostBanner({
  isRetrying,
  onRetry,
}: {
  readonly isRetrying: boolean;
  readonly onRetry: () => void;
}) {
  return (
    <AccountBanner labelDe="Keine Verbindung">
      <span>{CONNECTION_LOST_DE}</span>
      <button
        type="button"
        class="oide-btn oide-btn--primary oide-btn--compact"
        disabled={isRetrying}
        onClick={onRetry}
      >
        {isRetrying ? "Wird versucht…" : "Erneut versuchen"}
      </button>
    </AccountBanner>
  );
}
