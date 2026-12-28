import {
  OIDE_API_PREFIX,
  type AuthMeResponse,
  type DeviceKind,
  type Principal,
  type TokenExchangeRequest,
  type TokenExchangeResponse,
  type TokenHandoffRequest,
} from "@oide/contracts";

/**
 * Fetch-compatible function signature allowing clean injection in Node 26 / Vitest
 * without global DOM mocks.
 */
export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Why the server takes nothing more from this page although it still shows an account:
 * - `expired`: the session has ended, by itself or by signing out elsewhere
 * - `other_account`: somebody else has signed in in this browser; both share the session cookie
 */
export type SessionEnd = "expired" | "other_account";

/**
 * Snapshot of the in-memory authentication state.
 * Never persisted by scripts. Only the server may keep a session, in an `HttpOnly` cookie.
 */
export interface AuthState {
  readonly status: "anonymous" | "authenticated";
  readonly principal: Principal | null;
  readonly hasBearerToken: boolean;
  readonly expiresAt: string | null;
  readonly csrfToken: string | null;
  readonly sharedDevice: boolean;
  /** Set until the account signs in again; the page keeps its content meanwhile. */
  readonly sessionEnd: SessionEnd | null;
}

export type AuthChangeListener = (state: AuthState) => void;

export interface AuthClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: FetchLike;
  readonly csrfHeaderName?: string;
  readonly initialAccessToken?: string;
  readonly initialExpiresAt?: string;
  readonly initialPrincipal?: Principal;
}

export interface BuildAuthHeadersOptions {
  readonly includeCsrf?: boolean;
  readonly extra?: Readonly<Record<string, string>>;
}

const HANDOFF_CODE_BYTES = 24;
const EXCHANGE_RETRY_DELAY_MS = 1000;
const LOGOUT_TIMEOUT_MS = 5000;
/** Waits between the attempts to sign in; each gets up to twice as long. */
const OUTAGE_RETRY_DELAYS_MS = [1000, 2500] as const;
const CSRF_RENEWAL_TIMEOUT_MS = 10_000;

/**
 * Typed error raised when an authentication HTTP call fails.
 */
export class AuthClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code = "auth_error") {
    super(message);
    this.name = "AuthClientError";
    this.status = status;
    this.code = code;
  }
}

/** Timeouts, rate limits and server errors say nothing about the request itself. */
function isOutageStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Whether signing in failed without an answer about the account or the code. */
export function isConnectionError(error: unknown): boolean {
  return !(error instanceof AuthClientError) || isOutageStatus(error.status);
}

/**
 * Bridges a short outage while signing in. The random part keeps a whole class from asking again at
 * the same moment.
 */
async function retryOutage(send: () => Promise<Response>): Promise<Response> {
  for (const delayMs of OUTAGE_RETRY_DELAYS_MS) {
    const response = await send().catch(() => null);
    if (response !== null && !isOutageStatus(response.status)) {
      return response;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs * (1 + Math.random())));
  }
  return send();
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
  if (!baseUrl) {
    return "";
  }
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

/**
 * Zero-storage in-RAM authentication client supporting:
 * - Safari-iframe-safe one-time code exchange to `Authorization: Bearer oides_...`
 * - Cookie-backed standalone sessions with automatic CSRF header attachment
 * - Reactive subscriber callbacks without any UI/signal framework dependency
 */
export class AuthClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly csrfHeaderName: string;
  private readonly listeners = new Set<AuthChangeListener>();

  // Strictly RAM-only credentials; never written to any browser storage.
  private accessToken: string | null = null;
  private expiresAt: string | null = null;
  private principal: Principal | null = null;
  private csrfToken: string | null = null;
  private sessionEnd: SessionEnd | null = null;
  /**
   * Rises with every change of the sign-in state. An answer about the session only counts if this
   * is still the same as when it was asked for.
   */
  private revision = 0;

  constructor(options: AuthClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.csrfHeaderName = options.csrfHeaderName ?? "X-CSRF-Token";
    this.accessToken = options.initialAccessToken ?? null;
    this.expiresAt = options.initialExpiresAt ?? null;
    this.principal = options.initialPrincipal ?? null;
  }

  /**
   * Returns an immutable snapshot of the current in-memory auth state.
   */
  getState(): AuthState {
    return {
      status: this.principal !== null ? "authenticated" : "anonymous",
      principal: this.principal,
      hasBearerToken: this.accessToken !== null,
      expiresAt: this.expiresAt,
      csrfToken: this.csrfToken,
      sharedDevice: this.principal?.sharedDevice ?? false,
      sessionEnd: this.sessionEnd,
    };
  }

  /**
   * Returns the in-RAM Bearer token, or `null` if none is held.
   */
  getAccessToken(): string | null {
    return this.accessToken;
  }

  /**
   * Returns the authenticated principal, or `null` if anonymous.
   */
  getPrincipal(): Principal | null {
    return this.principal;
  }

  /**
   * Indicates whether the active principal is running on a shared classroom device.
   */
  isSharedDevice(): boolean {
    return this.principal?.sharedDevice ?? false;
  }

  /**
   * Subscribes to authentication state transitions. Returns an unsubscribe callback.
   */
  onAuthChange(listener: AuthChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Builds request headers for authenticated API calls:
   * - Attaches `Authorization: Bearer <token>` when an in-RAM Bearer token is active.
   * - Otherwise attaches the CSRF header for cookie-backed standalone mode when `includeCsrf` is true.
   */
  buildAuthHeaders(options: BuildAuthHeadersOptions = {}): Record<string, string> {
    const headers: Record<string, string> = {};
    if (options.extra !== undefined) {
      for (const [key, value] of Object.entries(options.extra)) {
        headers[key] = value;
      }
    }

    if (this.accessToken !== null) {
      headers["Authorization"] = `Bearer ${this.accessToken}`;
    } else if (options.includeCsrf !== false && this.csrfToken !== null) {
      headers[this.csrfHeaderName] = this.csrfToken;
    }

    return headers;
  }

  /**
   * Returns the appropriate Fetch credentials mode:
   * `"omit"` when using Bearer auth (Safari cross-origin iframe safe),
   * `"include"` when using cookie-backed standalone sessions.
   */
  getCredentialsMode(): RequestCredentials {
    return this.accessToken !== null ? "omit" : "include";
  }

  /**
   * Exchanges a one-time handoff/launch code for an in-RAM `oides_` Bearer session token.
   */
  async exchangeOneTimeCode(
    code: string,
    deviceKind?: DeviceKind,
  ): Promise<TokenExchangeResponse> {
    const session = await this.redeemOneTimeCode(code, deviceKind);
    this.adoptSession(session);
    return session;
  }

  /** Like `exchangeOneTimeCode`, but leaves this page as it is. */
  async redeemOneTimeCode(code: string, deviceKind?: DeviceKind): Promise<TokenExchangeResponse> {
    const payload: TokenExchangeRequest =
      deviceKind !== undefined
        ? { exchangeToken: code, deviceKind }
        : { exchangeToken: code };

    const requestExchange = () =>
      retryOutage(() =>
        this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/auth/exchange`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          credentials: "omit",
          body: JSON.stringify(payload),
        }),
      );

    let response = await requestExchange();
    if (response.status === 401) {
      // The page that opened this one may still be registering the code (`handOffSession`).
      await new Promise((resolve) => setTimeout(resolve, EXCHANGE_RETRY_DELAY_MS));
      response = await requestExchange();
    }

    if (!response.ok) {
      throw new AuthClientError(
        `One-time code exchange failed with HTTP ${response.status}`,
        response.status,
        "exchange_failed",
      );
    }

    return (await response.json()) as TokenExchangeResponse;
  }

  private adoptSession({ accessToken, expiresAt, principal }: TokenExchangeResponse): void {
    this.accessToken = accessToken;
    this.expiresAt = expiresAt;
    this.principal = principal;
    this.csrfToken = null;
    this.sessionEnd = null;
    this.notify();
  }

  /**
   * Signs this page in with a session from another window, or with the cookie if that is `null`.
   * A page that already shows an account only takes that account back and returns `false` for any
   * other, because what is open here belongs to the first one.
   */
  async signInAgain(session: TokenExchangeResponse | null): Promise<boolean> {
    if (session !== null) {
      if (this.principal !== null && this.principal.userId !== session.principal.userId) {
        await this.revokeToken(session.accessToken).catch(() => {});
        return false;
      }
      this.adoptSession(session);
      return true;
    }

    // Of several checks at once, only the last one counts: the cookie may change in between.
    this.revision += 1;
    const { revision } = this;
    const response = await retryOutage(() =>
      this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/auth/me`, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "include",
      }),
    );
    const me = response.ok ? ((await response.json()) as AuthMeResponse) : null;
    if (this.revision !== revision) {
      return this.principal !== null && this.sessionEnd === null;
    }
    if (me === null) {
      throw new AuthClientError(
        `No session to sign in with (HTTP ${response.status})`,
        response.status,
        "sign_in_failed",
      );
    }
    const { principal, csrfToken } = me;
    if (this.principal !== null && this.principal.userId !== principal.userId) {
      this.setSessionEnd("other_account");
      return false;
    }
    this.accessToken = null;
    this.expiresAt = null;
    this.principal = principal;
    this.csrfToken = csrfToken ?? null;
    this.sessionEnd = null;
    this.notify();
    return true;
  }

  /**
   * To be called when the server answered `401` to a request that was sent while `sentAs` was signed
   * in here. A late answer to an earlier session says nothing about the current one: if that belongs
   * to the same account, this returns `true`, and the request can be sent again.
   */
  reportUnauthorized(sentAs: Principal | null): boolean {
    if (sentAs === null) {
      return false;
    }
    if (sentAs === this.principal) {
      this.setSessionEnd(this.sessionEnd ?? "expired");
      return false;
    }
    return sentAs.userId === this.principal?.userId;
  }

  /**
   * To be called when somebody else may have signed in with the cookie that this page relies on.
   * It sends nothing more until `signInAgain(null)` finds its own account there.
   */
  reportOtherAccount(): void {
    if (this.principal !== null && this.accessToken === null) {
      this.setSessionEnd("other_account");
    }
  }

  /**
   * Ends the session of this page but keeps showing its account, so that unsaved text can still be
   * signed in for. If the server cannot be told, the session runs out by itself.
   */
  async endOwnSession(): Promise<void> {
    if (this.principal !== null) {
      this.setSessionEnd("expired");
      await this.revokeToken(this.accessToken).catch(() => {});
    }
  }

  /**
   * Like `logout`, but for a page that follows a logout in another tab. The cookie may belong to
   * somebody else by now and is left alone.
   */
  async followLogout(): Promise<void> {
    try {
      await this.revokeToken(this.accessToken);
    } finally {
      this.clearSession();
    }
  }

  private async revokeToken(accessToken: string | null): Promise<void> {
    if (accessToken === null) {
      return;
    }
    const response = await this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      credentials: "omit",
      signal: AbortSignal.timeout(LOGOUT_TIMEOUT_MS),
    });
    if (!response.ok && response.status !== 401) {
      throw new AuthClientError(
        `Logout failed with HTTP ${response.status}`,
        response.status,
        "logout_failed",
      );
    }
  }

  private setSessionEnd(sessionEnd: SessionEnd | null): void {
    if (this.sessionEnd !== sessionEnd) {
      this.sessionEnd = sessionEnd;
      this.notify();
    }
  }

  /**
   * Fetches the active session principal via `GET /api/v2/auth/me`.
   * Returns `null` and clears RAM state on `401` / `403`.
   */
  async fetchMe(): Promise<AuthMeResponse | null> {
    const { revision } = this;
    const response = await retryOutage(() => this.requestMe());

    if (response.status === 401 || response.status === 403) {
      if (this.revision === revision) {
        this.clearSession();
      }
      return null;
    }

    if (!response.ok) {
      throw new AuthClientError(
        `Failed to fetch current session (HTTP ${response.status})`,
        response.status,
        "fetch_me_failed",
      );
    }

    const data = (await response.json()) as AuthMeResponse;
    if (this.revision !== revision) {
      return data;
    }
    this.principal = data.principal;
    this.csrfToken = data.csrfToken ?? null;
    this.sessionEnd = null;
    this.notify();
    return data;
  }

  private requestMe(signal: AbortSignal | null = null): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/auth/me`, {
      method: "GET",
      headers: this.buildAuthHeaders({
        includeCsrf: false,
        extra: { Accept: "application/json" },
      }),
      credentials: this.getCredentialsMode(),
      signal,
    });
  }

  /**
   * All tabs share the session cookie, so a new login in another tab outdates the CSRF token here.
   * Fetches the current one for the same account. Returns whether a request that was refused with
   * `403` when it carried `refusedToken` is worth sending again.
   */
  async renewCsrfToken(refusedToken: string | null): Promise<boolean> {
    if (this.accessToken !== null || this.csrfToken === null) {
      return false;
    }
    if (this.csrfToken !== refusedToken) {
      return true;
    }
    const { revision } = this;
    const askedFor = this.principal?.userId;
    const response = await this.requestMe(AbortSignal.timeout(CSRF_RENEWAL_TIMEOUT_MS));
    const me = response.ok ? ((await response.json()) as AuthMeResponse) : null;
    if (this.revision !== revision) {
      return (
        this.sessionEnd === null &&
        this.principal?.userId === askedFor &&
        this.csrfToken !== refusedToken
      );
    }
    if (me === null) {
      return false;
    }
    const { principal, csrfToken } = me;
    if (principal.userId !== askedFor) {
      if (this.principal !== null) {
        this.setSessionEnd("other_account");
      }
      return false;
    }
    const isRenewed = csrfToken !== undefined && csrfToken !== refusedToken;
    if (isRenewed) {
      this.csrfToken = csrfToken;
    }
    this.setSessionEnd(null);
    return isRenewed;
  }

  /**
   * Sends a request again once if it was refused because of an outdated CSRF token.
   * `send` has to call `buildAuthHeaders` each time. After the session has ended, nothing is sent:
   * the cookie may belong to another account, and the answer would show here what is not for this
   * one.
   */
  async sendWithCurrentCsrfToken(send: () => Promise<Response>): Promise<Response> {
    if (this.sessionEnd !== null) {
      return new Response(null, { status: 401 });
    }
    const { csrfToken } = this;
    const response = await send();
    return response.status === 403 && (await this.renewCsrfToken(csrfToken).catch(() => false))
      ? send()
      : response;
  }

  /**
   * Returns a one-time code that signs the next page in to this session, or `null` if none is needed,
   * because all pages share the session cookie. The code is there at once, so that a click can open
   * the page right away; browsers block windows that open later.
   */
  handOffSession(): string | null {
    if (this.accessToken === null) {
      return null;
    }
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(HANDOFF_CODE_BYTES));
    const exchangeToken = btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_");
    const payload: TokenHandoffRequest = { exchangeToken };
    // If this fails, the next page asks to sign in.
    void this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/auth/handoff`, {
      method: "POST",
      headers: this.buildAuthHeaders({ extra: { "Content-Type": "application/json" } }),
      credentials: "omit",
      // The click may replace this page.
      keepalive: true,
      body: JSON.stringify(payload),
    }).catch(() => {});
    return exchangeToken;
  }

  /**
   * Signs this browser out: ends the own session and one that the cookie keeps
   * (`POST /api/v2/auth/logout`), and unconditionally wipes all in-RAM credentials and session
   * metadata. Throws if a session may still be valid, because a reload could then sign in again.
   */
  async logout(): Promise<void> {
    // Whoever hands the device on is waiting for the result.
    const signal = AbortSignal.timeout(LOGOUT_TIMEOUT_MS);
    const requestLogout = () =>
      this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/auth/logout`, {
        method: "POST",
        headers: this.buildAuthHeaders({
          includeCsrf: true,
          extra: { Accept: "application/json" },
        }),
        credentials: "include",
        signal,
      });

    try {
      let response = await requestLogout();
      if (response.status === 401 || response.status === 403) {
        // The own session has ended or another tab signed in again. Whoever it was, this browser is
        // to be signed out.
        this.accessToken = null;
        const me = await this.requestMe(signal);
        if (me.ok) {
          this.csrfToken = ((await me.json()) as AuthMeResponse).csrfToken ?? null;
          response = await requestLogout();
        } else {
          response = me;
        }
      }
      if (!response.ok && response.status !== 401) {
        throw new AuthClientError(
          `Logout failed with HTTP ${response.status}`,
          response.status,
          "logout_failed",
        );
      }
    } finally {
      this.clearSession();
    }
  }

  /**
   * Explicitly sets or clears the in-RAM Bearer token without touching any storage.
   */
  setAccessToken(token: string | null, expiresAt: string | null = null): void {
    this.accessToken = token;
    this.expiresAt = expiresAt;
    if (token !== null) {
      this.csrfToken = null;
    }
    this.notify();
  }

  /**
   * Wipes all in-RAM session credentials and notifies listeners.
   */
  clearSession(): void {
    const changed =
      this.accessToken !== null ||
      this.expiresAt !== null ||
      this.principal !== null ||
      this.csrfToken !== null;

    this.accessToken = null;
    this.expiresAt = null;
    this.principal = null;
    this.csrfToken = null;
    this.sessionEnd = null;

    if (changed) {
      this.notify();
    }
  }

  private notify(): void {
    this.revision += 1;
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
