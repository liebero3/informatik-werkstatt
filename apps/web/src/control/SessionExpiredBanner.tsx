import { useState } from "preact/hooks";
import { OIDE_API_PREFIX, type AuthMeResponse } from "@oide/contracts";
import type { AuthClient } from "@oide/client-core";

const STILL_SIGNED_OUT_DE =
  "Du bist noch nicht angemeldet. Klappt es weiterhin nicht, kopiere deine Texte. " +
  "Melde dich dann ab und wieder an.";

export interface SessionExpiredBannerProps {
  readonly authClient: AuthClient;
  readonly loginHref: string;
  /**
   * Whether a login in another tab reaches this page through the cookie. Shared devices and the
   * iPad app keep none.
   */
  readonly cookieLogin: boolean;
  /** Resolves to an error message, or null after signing in. */
  readonly onDevLogin: () => Promise<string | null>;
  /** Asks before the unsaved texts of this account give way to another account. */
  readonly confirmAccount: (userId: string) => boolean;
}

/**
 * Shown on top of the page as it is, until the auth client brings a principal again. Signing in
 * happens in another tab, so nothing typed gets lost.
 */
export function SessionExpiredBanner({
  authClient,
  loginHref,
  cookieLogin,
  onDevLogin,
  confirmAccount,
}: SessionExpiredBannerProps) {
  const [hint, setHint] = useState<string | null>(null);

  const handleResume = async () => {
    // Asked without the auth client, which would sign out and clear the page after a 401.
    const res = await fetch(`${OIDE_API_PREFIX}/auth/me`, {
      headers: { Accept: "application/json" },
      credentials: "include",
    }).catch(() => null);
    if (res === null || !res.ok) {
      setHint(STILL_SIGNED_OUT_DE);
      return;
    }
    const me = (await res.json()) as AuthMeResponse;
    if (!confirmAccount(me.principal.userId)) {
      return;
    }
    authClient.setAccessToken(null);
    // The cookie signs this page in from now on, also after a reload.
    window.history.replaceState(null, "");
    await authClient.fetchMe().catch(() => setHint(STILL_SIGNED_OUT_DE));
  };

  return (
    <div role="alert" class="oide-ctrl-banner oide-ctrl-banner--warning">
      <span>
        Deine Anmeldung ist abgelaufen.{" "}
        {cookieLogin
          ? "Deine Eingaben bleiben hier stehen. Melde dich in einem neuen Tab an und tippe danach hier auf „Weiterarbeiten“."
          : "Deine Eingaben bleiben hier stehen, bis du dich abmeldest. Kopiere sie, melde dich dann ab und wieder an."}
      </span>
      {hint !== null ? <span>{hint}</span> : null}
      <span class="oide-ctrl-row">
        {cookieLogin ? (
          <>
            <a
              href={loginHref}
              target="_blank"
              rel="noopener noreferrer"
              class="oide-btn oide-btn--primary oide-ctrl-touch-btn oide-ctrl-link-btn"
            >
              Schul-Login
            </a>
            <button
              type="button"
              class="oide-btn oide-ctrl-touch-btn"
              onClick={() => void handleResume()}
            >
              Weiterarbeiten
            </button>
          </>
        ) : null}
        <button
          type="button"
          class="oide-btn oide-ctrl-touch-btn"
          onClick={() => void onDevLogin().then(setHint)}
        >
          Dev-Login
        </button>
      </span>
    </div>
  );
}
