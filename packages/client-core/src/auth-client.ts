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

/**
 * How signing in went:
 * - `other_account`: refused, because what is open here belongs to the first account
 * - `superseded`: somebody signed out here in the meantime
 */
export type SignInResult = "signed_in" | "other_account" | "superseded";

/** All that this page knows about who is signed in. Replaced as a whole with every change. */
interface SignIn {
  readonly principal: Principal | null;
  readonly accessToken: string | null;
  readonly expiresAt: string | null;
  readonly csrfToken: string | null;
  readonly sessionEnd: SessionEnd | null;
}

const SIGNED_OUT: SignIn = {
  principal: null,
  accessToken: null,
  expiresAt: null,
  csrfToken: null,
  sessionEnd: null,
};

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
/** An answer about the session is given up after this time. */
const ANSWER_TIMEOUT_MS = 10_000;
/** Waits between the attempts to sign in; each gets up to twice as long. */
const OUTAGE_RETRY_DELAYS_MS = [1000, 2500] as const;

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

/** Throws unless the session is over, which it also is if the server does not know it any more. */
function assertLoggedOut({ ok, status }: Response): void {
  if (!ok && status !== 401) {
    throw new AuthClientError(`Logout failed with HTTP ${status}`, status, "logout_failed");
  }
}

/** `POST /beamer/stage` refuses an old beamer token like this. The sign-in itself is fine then. */
async function isAboutBeamer(response: Response): Promise<boolean> {
  const body = (await response.clone().json().catch(() => null)) as { code?: unknown } | null;
  return body?.code === "invalid_beamer_token";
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
  private current: SignIn;
  /** Rises with every change, and whenever the cookie may have changed. */
  private revision = 0;
  /** The revision that the last sign-out led to. */
  private signedOutAt = 0;
  private signOutsRunning = 0;
  private cookieAnswer: Promise<AuthMeResponse> | null = null;

  constructor(options: AuthClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.csrfHeaderName = options.csrfHeaderName ?? "X-CSRF-Token";
    this.current = {
      ...SIGNED_OUT,
      accessToken: options.initialAccessToken ?? null,
      expiresAt: options.initialExpiresAt ?? null,
      principal: options.initialPrincipal ?? null,
    };
  }

  /** The only place that changes who is signed in here. */
  private change(next: Partial<SignIn>): void {
    this.revision += 1;
    this.current = { ...this.current, ...next };
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private end(sessionEnd: SessionEnd): void {
    if (this.current.principal !== null && this.current.sessionEnd !== sessionEnd) {
      this.change({ sessionEnd });
    }
  }

  private hasSignedOutSince(revision: number): boolean {
    return this.signOutsRunning > 0 || this.signedOutAt > revision;
  }

  /**
   * Returns an immutable snapshot of the current in-memory auth state.
   */
  getState(): AuthState {
    const { principal, accessToken, expiresAt, csrfToken, sessionEnd } = this.current;
    return {
      status: principal !== null ? "authenticated" : "anonymous",
      principal,
      hasBearerToken: accessToken !== null,
      expiresAt,
      csrfToken,
      sharedDevice: principal?.sharedDevice ?? false,
      sessionEnd,
    };
  }

  /**
   * Returns the in-RAM Bearer token, or `null` if none is held.
   */
  getAccessToken(): string | null {
    return this.current.accessToken;
  }

  /**
   * Returns the authenticated principal, or `null` if anonymous.
   */
  getPrincipal(): Principal | null {
    return this.current.principal;
  }

  /**
   * Indicates whether the active principal is running on a shared classroom device.
   */
  isSharedDevice(): boolean {
    return this.current.principal?.sharedDevice ?? false;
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
    const { accessToken, csrfToken } = this.current;
    const headers: Record<string, string> = { ...options.extra };
    if (accessToken !== null) {
      headers["Authorization"] = `Bearer ${accessToken}`;
    } else if (options.includeCsrf !== false && csrfToken !== null) {
      headers[this.csrfHeaderName] = csrfToken;
    }
    return headers;
  }

  /**
   * Returns the appropriate Fetch credentials mode:
   * `"omit"` when using Bearer auth (Safari cross-origin iframe safe),
   * `"include"` when using cookie-backed standalone sessions.
   */
  getCredentialsMode(): RequestCredentials {
    return this.current.accessToken !== null ? "omit" : "include";
  }

  /**
   * The one question before any request goes out, also before it is repeated: is this page still
   * signed in for the account the request belongs to (`null` for guests)? After the session has
   * ended it is not, because the cookie may belong to somebody else.
   */
  maySend(userId: string | null): boolean {
    const { principal, sessionEnd } = this.current;
    return sessionEnd === null && (principal?.userId ?? null) === userId;
  }

  /**
   * Sends a request for an account, by default the current one. If it is refused although the
   * account is still or again signed in, it is sent once more with the new credentials, so `request`
   * has to call `buildAuthHeaders` each time. What may not go out is answered with `401` right here.
   */
  async send(
    request: () => Promise<Response>,
    userId = this.current.principal?.userId ?? null,
  ): Promise<Response> {
    let response = new Response(null, { status: 401 });
    for (let attempt = 1; attempt <= 2 && this.maySend(userId); attempt += 1) {
      const sentWith = this.current;
      response = await request();
      if (!(await this.hasNewCredentials(response, sentWith))) {
        break;
      }
    }
    return response;
  }

  /** Finds out what a refusal means, and whether other credentials than `sentWith` are held now. */
  private async hasNewCredentials(response: Response, sentWith: SignIn): Promise<boolean> {
    if (response.status !== 401 && response.status !== 403) {
      return false;
    }
    const isUnchanged = () =>
      sentWith.accessToken === this.current.accessToken &&
      sentWith.csrfToken === this.current.csrfToken;
    const isStillOpen = () => isUnchanged() && this.current.sessionEnd === null;
    if (response.status === 401) {
      if (!(await isAboutBeamer(response)) && isStillOpen()) {
        this.end("expired");
      }
    } else if (sentWith.csrfToken !== null && isStillOpen()) {
      // All tabs share the session cookie, so a new login in another tab outdates the CSRF token.
      await Promise.race([
        this.signIn(null).catch((error: unknown) => {
          if (error instanceof AuthClientError && error.status === 401 && isStillOpen()) {
            this.end("expired");
          }
        }),
        new Promise((resolve) => setTimeout(resolve, ANSWER_TIMEOUT_MS)),
      ]);
    }
    return !isUnchanged();
  }

  /** Exchanges a one-time handoff/launch code for a session of its own. Does not sign in yet. */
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
          signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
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

  /**
   * Signs this page in with a session that is on its way, or with the cookie if that is `null`.
   * What is open here belongs to the account shown, so only `mayReplace` lets another one in.
   * A session that is not or no longer used here is ended.
   */
  async signIn(
    session: Promise<TokenExchangeResponse> | null,
    mayReplace: (userId: string) => boolean = () => false,
  ): Promise<SignInResult> {
    const { revision } = this;
    let found: TokenExchangeResponse | AuthMeResponse;
    try {
      found = await (session ?? this.askCookie());
    } catch (error) {
      if (this.hasSignedOutSince(revision)) {
        return "superseded";
      }
      throw error;
    }
    const accessToken = "accessToken" in found ? found.accessToken : null;
    const isSuperseded = this.hasSignedOutSince(revision);
    const { principal } = found;
    const shown = this.current.principal;
    if (
      isSuperseded ||
      (shown !== null && shown.userId !== principal.userId && !mayReplace(principal.userId))
    ) {
      if (accessToken !== null) {
        await this.revokeToken(accessToken).catch(() => {});
      } else if (!isSuperseded) {
        this.reportOtherAccount();
      }
      return isSuperseded ? "superseded" : "other_account";
    }
    const csrfToken = ("csrfToken" in found ? found.csrfToken : null) ?? null;
    if (
      !this.maySend(principal.userId) ||
      accessToken !== this.current.accessToken ||
      csrfToken !== this.current.csrfToken
    ) {
      const expiresAt = "expiresAt" in found ? found.expiresAt : null;
      if (this.current.accessToken !== null && this.current.sessionEnd === null) {
        void this.revokeToken(this.current.accessToken).catch(() => {});
      }
      this.change({ principal, accessToken, expiresAt, csrfToken, sessionEnd: null });
    }
    return "signed_in";
  }

  /** Asks whose session the cookie keeps. All who ask at the same time get the latest answer. */
  private askCookie(): Promise<AuthMeResponse> {
    this.revision += 1;
    this.cookieAnswer ??= this.readCookieSession().finally(() => {
      this.cookieAnswer = null;
    });
    return this.cookieAnswer;
  }

  private async readCookieSession(): Promise<AuthMeResponse> {
    for (;;) {
      const { revision } = this;
      try {
        const response = await retryOutage(() => this.requestMe(SIGNED_OUT));
        if (!response.ok) {
          throw new AuthClientError(
            `No session to sign in with (HTTP ${response.status})`,
            response.status,
            "sign_in_failed",
          );
        }
        const me = (await response.json()) as AuthMeResponse;
        if (this.revision === revision) {
          return me;
        }
      } catch (error) {
        if (this.revision === revision) {
          throw error;
        }
      }
      // The cookie may be another one by now.
    }
  }

  /**
   * To be called when somebody else may have signed in with the cookie, if this page relies on it.
   * It sends nothing more until `signIn(null)` finds its own account there.
   */
  reportOtherAccount(): void {
    if (this.current.accessToken === null) {
      this.end("other_account");
    }
  }

  /**
   * Fetches the active session principal via `GET /api/v2/auth/me`, and signs a guest in with it.
   * Returns `null` if nobody is signed in, or somebody else than this page shows.
   */
  async fetchMe(): Promise<AuthMeResponse | null> {
    const { revision } = this;
    const response = await this.send(() => retryOutage(() => this.requestMe(this.current)));
    if (response.status === 401 || response.status === 403) {
      return null;
    }
    if (!response.ok) {
      throw new AuthClientError(
        `Failed to fetch current session (HTTP ${response.status})`,
        response.status,
        "fetch_me_failed",
      );
    }
    const me = (await response.json()) as AuthMeResponse;
    if (this.current.principal === null && !this.hasSignedOutSince(revision)) {
      this.change({ principal: me.principal, csrfToken: me.csrfToken ?? null });
    }
    return this.current.principal?.userId === me.principal.userId ? me : null;
  }

  /**
   * Refreshes the active principal via `GET /api/v2/auth/me` (e.g. to reflect updated
   * `examLockAttemptId` after entering or submitting an exam). Updates state ONLY if the
   * same account is still signed in and no logout occurred while the request was in flight.
   */
  async refreshMe(): Promise<AuthMeResponse | null> {
    const { revision } = this;
    const expectedUserId = this.current.principal?.userId ?? null;
    if (expectedUserId === null) {
      return this.fetchMe();
    }
    const response = await this.send(
      () => retryOutage(() => this.requestMe(this.current)),
      expectedUserId,
    );
    if (response.status === 401 || response.status === 403) {
      return null;
    }
    if (!response.ok) {
      throw new AuthClientError(
        `Failed to refresh current session (HTTP ${response.status})`,
        response.status,
        "fetch_me_failed",
      );
    }
    const me = (await response.json()) as AuthMeResponse;
    if (
      !this.hasSignedOutSince(revision) &&
      this.current.principal !== null &&
      this.current.principal.userId === expectedUserId &&
      me.principal.userId === expectedUserId
    ) {
      this.change({
        principal: me.principal,
        ...(me.csrfToken !== undefined ? { csrfToken: me.csrfToken } : {}),
      });
      return me;
    }
    return null;
  }

  private requestMe(
    { accessToken }: SignIn,
    signal = AbortSignal.timeout(ANSWER_TIMEOUT_MS),
  ): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/auth/me`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(accessToken !== null ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      credentials: accessToken !== null ? "omit" : "include",
      signal,
    });
  }

  /**
   * Returns a one-time code that signs the next page in to this session, or `null` if none is needed,
   * because all pages share the session cookie, or the session has ended. The code is there at once,
   * so that a click can open the page right away; browsers block windows that open later.
   */
  handOffSession(): string | null {
    if (this.current.accessToken === null || this.current.sessionEnd !== null) {
      return null;
    }
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(HANDOFF_CODE_BYTES));
    const exchangeToken = btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_");
    const payload: TokenHandoffRequest = { exchangeToken };
    // If this fails, the next page asks to sign in.
    void this.send(() =>
      this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/auth/handoff`, {
        method: "POST",
        headers: this.buildAuthHeaders({ extra: { "Content-Type": "application/json" } }),
        credentials: "omit",
        // The click may replace this page.
        keepalive: true,
        body: JSON.stringify(payload),
      }),
    ).catch(() => {});
    return exchangeToken;
  }

  /**
   * Signs this browser out: ends the own session and one that the cookie keeps
   * (`POST /api/v2/auth/logout`), and unconditionally wipes all in-RAM credentials and session
   * metadata. Throws if a session may still be valid, because a reload could then sign in again.
   * `lastRequests` still need the session; from now on, no sign-in that is under way counts.
   */
  logout(lastRequests?: Promise<unknown>): Promise<void> {
    return this.signOut(lastRequests, async () => {
      // Whoever hands the device on is waiting for the result.
      const signal = AbortSignal.timeout(LOGOUT_TIMEOUT_MS);
      const requestLogout = (headers: Record<string, string>) =>
        this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/auth/logout`, {
          method: "POST",
          headers: { ...headers, Accept: "application/json" },
          credentials: "include",
          signal,
        });

      let response = await requestLogout(this.buildAuthHeaders());
      if (response.status === 401 || response.status === 403) {
        // The own session has ended or another tab signed in again. Whoever it was, this browser is
        // to be signed out.
        response = await this.requestMe(SIGNED_OUT, signal);
        if (response.ok) {
          const { csrfToken = "" } = (await response.json()) as AuthMeResponse;
          response = await requestLogout({ [this.csrfHeaderName]: csrfToken });
        }
      }
      assertLoggedOut(response);
    });
  }

  /**
   * Like `logout`, but for a page that follows a logout in another tab. The cookie may belong to
   * somebody else by now and is left alone.
   */
  followLogout(lastRequests?: Promise<unknown>): Promise<void> {
    return this.signOut(lastRequests, () => this.revokeToken(this.current.accessToken));
  }

  private async signOut(
    lastRequests: Promise<unknown> | undefined,
    endSession: () => Promise<void>,
  ): Promise<void> {
    this.signOutsRunning += 1;
    try {
      await lastRequests?.catch(() => {});
      await endSession();
    } finally {
      this.signOutsRunning -= 1;
      this.signedOutAt = this.revision + 1;
      this.change(SIGNED_OUT);
    }
  }

  /**
   * Ends the session of this page, and any sign-in that is under way, but keeps showing its account,
   * so that unsaved text can still be signed in for. If the server cannot be told, the session runs
   * out by itself.
   */
  async endOwnSession(): Promise<void> {
    this.revision += 1;
    this.signedOutAt = this.revision;
    this.end("expired");
    await this.revokeToken(this.current.accessToken).catch(() => {});
  }

  private async revokeToken(accessToken: string | null): Promise<void> {
    if (accessToken !== null) {
      assertLoggedOut(
        await this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/auth/logout`, {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}` },
          credentials: "omit",
          signal: AbortSignal.timeout(LOGOUT_TIMEOUT_MS),
        }),
      );
    }
  }
}
