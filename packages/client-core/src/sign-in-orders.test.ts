import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileSaveRequest, Principal } from "@oide/contracts";
import { AuthClient, type FetchLike, type SignInResult } from "./auth-client.js";
import { MemoryOnlyDirtyJournal } from "./dirty-journal.js";
import { KeepaliveBudgetScheduler } from "./keepalive-scheduler.js";
import { SaveEngine } from "./save-engine.js";

const OWN = "own";
const OTHER = "other";
const RUNS = 1000;
const ACTIONS_PER_RUN = 12;

const principalOf = (userId: string): Principal => ({
  userId,
  schoolId: "1",
  username: userId,
  displayName: userId,
  schoolRole: "student",
  authMethod: "oidc",
  sharedDevice: false,
  deviceKind: "web",
  sessionScope: { kind: "full" },
});

/** The same numbers for the same seed, so that a failing order can be run again. */
function makeRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

interface Session {
  readonly userId: string;
  readonly secret: string;
  isOpen: boolean;
}

/** A page with one open file, and its server. Everything between them takes a random time. */
class World {
  readonly client: AuthClient;
  readonly violations: string[] = [];
  /** The text in the editor; `null` while no account is shown. */
  typed: string | null = null;
  /** Whether signing in or signing out was begun last. */
  lastBegun: "sign-in" | "sign-out" | null = null;
  private engine: SaveEngine | null = null;
  private shownUserId: string | null = null;
  private count = 0;
  private cookie: Session | null = null;
  /** Everybody whose session the cookie has kept, one after the other. */
  private readonly cookieUsers: (string | null)[] = [null];
  private readonly tokens: Session[] = [];
  private readonly saved = new Map<string, { readonly seq: number; readonly content: string }>();
  private readonly signIns: Promise<void>[] = [];

  constructor(private readonly random: () => number) {
    this.client = new AuthClient({ fetch: this.fetch });
    // Like the page: every account gets an engine of its own, and leaving clears the text.
    this.client.onAuthChange(({ principal }) => {
      const userId = principal?.userId ?? null;
      if (userId === this.shownUserId) {
        return;
      }
      this.shownUserId = userId;
      this.engine?.dispose();
      this.engine = null;
      this.typed = null;
      if (userId !== null) {
        this.engine = new SaveEngine({
          sharedDevice: true,
          authClient: this.client,
          dirtyJournal: new MemoryOnlyDirtyJournal(),
          keepaliveScheduler: new KeepaliveBudgetScheduler({ fetch: this.fetch }),
          fetch: this.fetch,
          random: this.random,
        });
        this.engine.registerFile({ workspaceId: userId, fileId: "f", content: "", version: 1 });
      }
    });
  }

  private pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.random() * items.length)]!;
  }

  private travel(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.random() * 2_000));
  }

  private openSession(userId: string): Session {
    this.count += 1;
    return { userId, secret: `${userId}-${this.count}`, isOpen: true };
  }

  private setCookie(session: Session | null): void {
    this.cookie = session;
    this.cookieUsers.push(session?.userId ?? null);
  }

  private readonly fetch: FetchLike = async (url, init = {}) => {
    const { sessionEnd } = this.client.getState();
    if (String(url).includes("/files/") && sessionEnd !== null) {
      this.violations.push(`a save was sent after ${sessionEnd}`);
    }
    const isLogout = String(url).endsWith("/logout");
    await this.travel();
    if (!isLogout && this.random() < 0.05) {
      throw new TypeError("network down");
    }
    const response = this.answer(String(url), init);
    await this.travel();
    init.signal?.throwIfAborted();
    return response;
  };

  private answer(url: string, init: RequestInit): Response {
    const headers = new Headers(init.headers);
    if (url.endsWith("/auth/exchange")) {
      const { exchangeToken } = JSON.parse(String(init.body)) as { exchangeToken: string };
      const session = this.openSession(exchangeToken);
      this.tokens.push(session);
      return Response.json({
        accessToken: session.secret,
        tokenType: "Bearer",
        expiresAt: "2026-12-29T08:00:00.000Z",
        principal: principalOf(session.userId),
      });
    }
    const token = headers.get("Authorization")?.replace("Bearer ", "");
    const cookie = init.credentials === "include" ? this.cookie : null;
    const session = token !== undefined ? this.tokens.find((s) => s.secret === token) : cookie;
    if (!session?.isOpen) {
      return new Response(null, { status: 401 });
    }
    if (url.endsWith("/auth/me")) {
      return Response.json({ principal: principalOf(session.userId), csrfToken: session.secret });
    }
    if (token === undefined && headers.get("X-CSRF-Token") !== session.secret) {
      return new Response(null, { status: 403 });
    }
    if (url.endsWith("/auth/logout")) {
      session.isOpen = false;
      if (cookie !== null) {
        cookie.isOpen = false;
      }
      return new Response(null, { status: 204 });
    }
    const [, owner = ""] = /workspaces\/(\w+)\/files/.exec(url)!;
    if (owner !== session.userId) {
      this.violations.push(`text of ${owner} arrived in the name of ${session.userId}`);
    }
    const { clientSeq, clientSessionId, content, expectedVersion } = JSON.parse(
      String(init.body),
    ) as FileSaveRequest;
    const last = this.saved.get(clientSessionId);
    const outcome =
      last === undefined || last.seq < clientSeq
        ? "saved"
        : last.seq === clientSeq
          ? "idempotent_replay"
          : "stale_client_seq";
    if (outcome === "saved") {
      this.saved.set(clientSessionId, { seq: clientSeq, content });
    }
    return Response.json(
      {
        outcome,
        version: expectedVersion + (outcome === "saved" ? 1 : 0),
        contentSha256: "a".repeat(64),
        showcaseOptOut: false,
      },
      { status: outcome === "stale_client_seq" ? 409 : 200 },
    );
  }

  signInWithCode(userId: string): void {
    this.follow(this.client.signIn(this.client.redeemOneTimeCode(userId)), userId);
  }

  signInWithCookie(userId: string): void {
    this.setCookie(this.openSession(userId));
    if (this.client.getPrincipal() !== null && this.client.getPrincipal()?.userId !== userId) {
      this.client.reportOtherAccount();
    }
    this.follow(this.client.signIn(null), null);
  }

  /** `codeUserId`: whom the one-time code is for; `null` if the cookie is asked. */
  private follow(signIn: Promise<SignInResult>, codeUserId: string | null): void {
    this.lastBegun = "sign-in";
    const shownBefore = this.client.getPrincipal()?.userId;
    const cookiesBefore = this.cookieUsers.length;
    this.signIns.push(
      signIn.then(
        (result) => {
          const shown = this.client.getPrincipal()?.userId;
          const found = codeUserId !== null ? [codeUserId] : this.cookieUsers.slice(cookiesBefore - 1);
          if (
            result === "other_account" &&
            shown === shownBefore &&
            found.every((userId) => userId === shown)
          ) {
            this.violations.push(`${shown} was taken for another account`);
          }
        },
        () => {},
      ),
    );
  }

  private fetchMe(): void {
    if (this.client.getPrincipal() === null) {
      this.lastBegun = "sign-in";
    }
    void this.client.fetchMe().catch(() => {});
  }

  private signOut(): void {
    this.lastBegun = "sign-out";
    const lastRequests = this.random() < 0.5 ? this.travel() : undefined;
    const leave = this.pick([
      () => this.client.logout(lastRequests),
      () => this.client.followLogout(lastRequests),
      () => this.client.endOwnSession(),
    ]);
    void leave().catch(() => {});
  }

  type(): void {
    if (this.engine !== null) {
      this.count += 1;
      this.typed = `text ${this.count}`;
      this.engine.markDirty(this.shownUserId!, "f", this.typed);
    }
  }

  act(): void {
    this.pick([
      () => this.type(),
      () => this.type(),
      () => void this.engine?.flushAll(),
      () => void this.engine?.flushPagehide(),
      () => this.fetchMe(),
      () => this.signInWithCode(OWN),
      () => this.signInWithCode(OTHER),
      () => this.signInWithCookie(OWN),
      () => this.signInWithCookie(OWN),
      () => this.signInWithCookie(OTHER),
      () => this.signOut(),
      // The sessions run out.
      () => [...this.tokens, this.cookie].forEach((s) => s !== null && (s.isOpen = false)),
    ])();
  }

  async settle(): Promise<void> {
    await vi.advanceTimersByTimeAsync(300_000);
    await Promise.all(this.signIns);
  }

  isSignedIn(): boolean {
    return this.client.getPrincipal() !== null && this.client.getState().sessionEnd === null;
  }

  /** Sessions that nobody could end any more. */
  forgottenSessions(): string[] {
    return this.tokens
      .filter(({ isOpen, secret }) => isOpen && secret !== this.client.getAccessToken())
      .map(({ secret }) => secret);
  }

  async saveTyped(): Promise<string | undefined> {
    await Promise.all([this.engine?.flushAll(), this.settle()]);
    return this.engine === null ? undefined : this.saved.get(this.engine.clientSessionId)?.content;
  }
}

describe("signing in and out in any order, with answers that come late", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it(`keeps its promises in ${RUNS} orders`, { timeout: 60_000 }, async () => {
    let savedAfterAll = 0;
    let endedSignedOut = 0;
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const random = makeRandom(seed);
      vi.spyOn(Math, "random").mockImplementation(random);
      const world = new World(random);
      if (random() < 0.5) {
        world.signInWithCode(OWN);
      } else {
        world.signInWithCookie(OWN);
      }
      for (let action = 0; action < ACTIONS_PER_RUN; action += 1) {
        await vi.advanceTimersByTimeAsync(random() * 3_000);
        world.act();
      }
      await world.settle();
      expect(world.violations, `order ${seed}`).toEqual([]);
      expect(world.forgottenSessions(), `order ${seed}`).toEqual([]);
      if (world.lastBegun === "sign-out") {
        expect(world.isSignedIn(), `order ${seed}: after signing out`).toBe(false);
        endedSignedOut += 1;
      }

      // Whatever is still in the editor reaches the server once its account is back.
      const { typed } = world;
      const userId = world.client.getPrincipal()?.userId;
      if (typed !== null && userId !== undefined) {
        let saved = await world.saveTyped();
        // A session that has run out is only noticed now, and the connection may fail as well.
        for (let attempt = 0; attempt < 5 && saved !== typed; attempt += 1) {
          world.signInWithCode(userId);
          await world.settle();
          saved = await world.saveTyped();
        }
        expect(saved, `order ${seed}`).toBe(typed);
        expect(world.violations, `order ${seed}`).toEqual([]);
        savedAfterAll += 1;
      }
    }
    // The orders are worth something only if they often get this far.
    expect(savedAfterAll).toBeGreaterThan(RUNS / 5);
    expect(endedSignedOut).toBeGreaterThan(RUNS / 20);
  });
});
