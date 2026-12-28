import { Type, type Static } from "typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { OIDE_API_PREFIX } from "@oide/contracts";
import { checkSqlProfile, type SqlProfile } from "@oide/sql-engine/profile";
import { executeSqlInLockdown } from "@oide/sql-engine/grader-node";
import { abortOnDisconnect, WorkerSlotQueue } from "../grader/worker-slot-queue.js";

export const MAX_SEED_SQL_BYTES = 64 * 1024; // 64 KiB
export const MAX_IDE_SQL_BYTES = 32 * 1024; // 32 KiB
export const MAX_EMBED_SQL_BYTES = 16 * 1024; // 16 KiB

/**
 * Built-in Q1 school sample database ("instahub") with normalized relational tables
 * (`users`, `posts`, `likes`, `follows`) and foreign keys for ER diagram & QueryStepper exploration.
 * Two gaps are deliberate, because tasks compare LEFT JOIN with JOIN on them: post 106 has no likes
 * (starter task) and `konrad_z` has no posts (curriculum task `q1-sql/instahub-top-user`).
 */
export const INSTAHUB_SEED_SQL = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  grade_level TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  caption TEXT NOT NULL,
  topic TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE likes (
  user_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, post_id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (post_id) REFERENCES posts(id)
);

CREATE TABLE follows (
  follower_id INTEGER NOT NULL,
  followee_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (follower_id, followee_id),
  FOREIGN KEY (follower_id) REFERENCES users(id),
  FOREIGN KEY (followee_id) REFERENCES users(id)
);

INSERT INTO users (id, username, display_name, grade_level, created_at) VALUES
  (1, 'ada_l', 'Ada Lovelace', 'Q1', '2026-09-01'),
  (2, 'alan_t', 'Alan Turing', 'Q1', '2026-09-02'),
  (3, 'grace_h', 'Grace Hopper', 'Q2', '2026-09-03'),
  (4, 'konrad_z', 'Konrad Zuse', 'EF', '2026-09-04'),
  (5, 'margaret_h', 'Margaret Hamilton', 'Q1', '2026-09-05'),
  (6, 'katherine_j', 'Katherine Johnson', 'Q1', '2026-09-06'),
  (7, 'hedy_l', 'Hedy Lamarr', 'EF', '2026-09-07');

INSERT INTO posts (id, user_id, caption, topic, created_at) VALUES
  (101, 1, 'Erste SQL-Abfrage mit JOIN läuft!', 'SQL', '2026-09-10'),
  (102, 2, 'Endliche Automaten und Turingmaschinen', 'Automaten', '2026-09-11'),
  (103, 1, 'Normalisierung bis zur 3. Normalform erklärt', 'SQL', '2026-09-12'),
  (104, 3, 'Compilerbau ohne Bugs', 'Java', '2026-09-13'),
  (105, 5, 'Apollo-Software und Fehlertoleranz', 'Softwaretechnik', '2026-09-14'),
  (106, 6, 'Flugbahnen von Hand nachgerechnet', 'Algorithmen', '2026-09-15'),
  (107, 7, 'Frequenzsprung: Funk ohne Störung', 'Technik', '2026-09-16');

INSERT INTO likes (user_id, post_id, created_at) VALUES
  (2, 101, '2026-09-10'),
  (3, 101, '2026-09-10'),
  (5, 101, '2026-09-11'),
  (1, 102, '2026-09-11'),
  (4, 102, '2026-09-12'),
  (2, 103, '2026-09-12'),
  (1, 104, '2026-09-13'),
  (2, 104, '2026-09-13'),
  (3, 105, '2026-09-14'),
  (1, 107, '2026-09-16'),
  (5, 107, '2026-09-17');

INSERT INTO follows (follower_id, followee_id, created_at) VALUES
  (1, 2, '2026-09-05'),
  (1, 3, '2026-09-05'),
  (2, 1, '2026-09-06'),
  (3, 1, '2026-09-06'),
  (4, 1, '2026-09-07'),
  (5, 1, '2026-09-08'),
  (5, 3, '2026-09-08');
`.trim();

const SqlExecuteBodySchema = Type.Object(
  {
    sql: Type.String({ maxLength: MAX_IDE_SQL_BYTES }),
    profile: Type.Optional(
      Type.Union([Type.Literal("abitur-nrw"), Type.Literal("sqlite-standard")]),
    ),
    dataset: Type.Optional(Type.Literal("instahub")),
    seedSql: Type.Optional(Type.String({ maxLength: MAX_SEED_SQL_BYTES })),
    maxRows: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
    includeSteps: Type.Optional(Type.Boolean()),
    includeSchema: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
type SqlExecuteBody = Static<typeof SqlExecuteBodySchema>;

export interface RegisterSqlRoutesOptions {
  /** Time in ms for the SQL of a Zone 1 IDE request, without starting the worker. @default 1500 */
  readonly ideTimeoutMs?: number;
  /** Time in ms for the SQL of a Zone 3 Embed request, without starting the worker. @default 1000 */
  readonly embedTimeoutMs?: number;
  /**
   * Max requests per window per IP on Zone 3 Embed SQL endpoint. A school usually reaches the
   * server through one public IP, so this covers a class of 30 at 10 runs per minute each.
   * @default 300
   */
  readonly embedRateLimitMax?: number;
  /** Sliding window duration in ms for Zone 3 Embed SQL rate limit. @default 60000 */
  readonly embedRateLimitWindowMs?: number;
  /** Hard cap on tracked IP entries in the sliding-window rate limiter. @default 2048 */
  readonly embedRateLimitMaxEntries?: number;
  /** Maximum concurrent SQL worker child processes for signed-in IDE users. @default 4 */
  readonly maxConcurrentSqlWorkers?: number;
  /**
   * Separate worker slots for the public embed endpoint, so anonymous traffic can never take
   * the slots of signed-in users. @default 2
   */
  readonly maxConcurrentEmbedSqlWorkers?: number;
  /** Maximum SQL requests waiting for a worker slot, per endpoint. @default 64 */
  readonly maxQueuedSqlRequests?: number;
  /** Longest wait for a worker slot in ms before `sql_worker_busy`. @default 20000 */
  readonly maxSqlQueueWaitMs?: number;
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxHits: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;

  constructor(maxHits: number, windowMs: number, maxEntries = 2048) {
    this.maxHits = Math.max(1, Math.floor(maxHits));
    this.windowMs = Math.max(1, Math.floor(windowMs));
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.hits.size;
  }

  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const prev = this.hits.get(key);
    if (prev !== undefined) {
      // LRU refresh: move key to tail so oldest keys stay at the front
      this.hits.delete(key);
    }

    const active = prev !== undefined ? prev.filter((ts) => ts > cutoff) : [];
    if (active.length >= this.maxHits) {
      this.hits.set(key, active);
      return false;
    }

    while (this.hits.size >= this.maxEntries) {
      const oldestKey = this.hits.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.hits.delete(oldestKey);
    }

    active.push(now);
    this.hits.set(key, active);
    return true;
  }
}

async function handleSqlExecution(
  request: FastifyRequest<{ Body: SqlExecuteBody }>,
  reply: FastifyReply,
  limits: {
    readonly maxSqlBytes: number;
    readonly maxRowsCap: number;
    readonly timeoutMs: number;
  },
  workerSlots: WorkerSlotQueue,
): Promise<FastifyReply> {
  const { sql, seedSql, includeSteps, includeSchema } = request.body;
  const profile: SqlProfile = request.body.profile ?? "abitur-nrw";

  if (Buffer.byteLength(sql, "utf8") > limits.maxSqlBytes) {
    return reply.code(400).send({
      code: "validation_error",
      message: `SQL query exceeds maximum size of ${limits.maxSqlBytes} bytes.`,
    });
  }

  const effectiveSeed = seedSql !== undefined ? seedSql : INSTAHUB_SEED_SQL;
  if (Buffer.byteLength(effectiveSeed, "utf8") > MAX_SEED_SQL_BYTES) {
    return reply.code(400).send({
      code: "validation_error",
      message: `seedSql exceeds maximum size of ${MAX_SEED_SQL_BYTES} bytes.`,
    });
  }

  if (!(await workerSlots.acquire(abortOnDisconnect(reply.raw)))) {
    return reply
      .code(503)
      .header("Retry-After", "1")
      .send({
        code: "sql_worker_busy",
        message: "SQL execution workers are currently busy. Please retry shortly.",
      });
  }

  const requestedRows = request.body.maxRows ?? 200;
  const maxRows = Math.min(limits.maxRowsCap, Math.max(1, requestedRows));

  try {
    const execRes = await executeSqlInLockdown(
      {
        sql,
        seedSql: effectiveSeed,
        profile,
        maxRows,
        includeSteps: includeSteps !== false,
        includeSchema: includeSchema !== false,
      },
      {
        timeoutMs: limits.timeoutMs,
        maxStdoutBytes: 2 * 1024 * 1024,
        maxRssBytes: 256 * 1024 * 1024,
      },
    );

    if (execRes.ok) {
      return reply.code(200).send({
        ok: true,
        durationMs: Math.round(execRes.durationMs),
        profileDiagnostics: execRes.payload.profileDiagnostics,
        schema: execRes.payload.schema,
        steps: execRes.payload.steps,
        result: execRes.payload.result,
      });
    }

    const fallbackDiagnostics = checkSqlProfile(sql, profile);
    return reply.code(200).send({
      ok: false,
      errorCode: execRes.errorCode,
      durationMs: Math.round(execRes.durationMs),
      profileDiagnostics: fallbackDiagnostics,
      schema: { tables: [] },
      steps: [],
      result: {
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        error: execRes.message,
      },
    });
  } finally {
    workerSlots.release();
  }
}

/**
 * Registers isolated SQL execution & schema introspection endpoints:
 * - Zone 1 (`ide`, `auth: "user"`): `POST /api/v2/sql/execute`
 * - Zone 3 (`embed`, `auth: "public"`, strictly cookieless & rate-limited): `POST /api/v2/embed/sql/execute`
 *
 * Untrusted SQL NEVER executes inside the main Fastify process; every request spawns
 * `@oide/sql-engine/grader-node`'s hardened Node 26 lockdown worker with Parent `SIGKILL` timeout
 * and a bounded worker queue per endpoint.
 */
export function registerSqlRoutes(
  app: FastifyInstance,
  options?: RegisterSqlRoutesOptions,
): void {
  const ideTimeoutMs = options?.ideTimeoutMs ?? 1500;
  const embedTimeoutMs = options?.embedTimeoutMs ?? 1000;
  const embedLimiter = new SlidingWindowRateLimiter(
    options?.embedRateLimitMax ?? 300,
    options?.embedRateLimitWindowMs ?? 60_000,
    options?.embedRateLimitMaxEntries ?? 2048,
  );
  const queueLimits = {
    maxQueued: options?.maxQueuedSqlRequests ?? 64,
    maxWaitMs: options?.maxSqlQueueWaitMs ?? 20_000,
  };
  const ideWorkerSlots = new WorkerSlotQueue({
    maxConcurrent: options?.maxConcurrentSqlWorkers ?? 4,
    ...queueLimits,
  });
  const embedWorkerSlots = new WorkerSlotQueue({
    maxConcurrent: options?.maxConcurrentEmbedSqlWorkers ?? 2,
    ...queueLimits,
  });
  app.addHook("preClose", async () => {
    ideWorkerSlots.close();
    embedWorkerSlots.close();
  });

  app.post<{ Body: SqlExecuteBody }>(
    `${OIDE_API_PREFIX}/sql/execute`,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "user",
        },
      },
      schema: {
        body: SqlExecuteBodySchema,
      },
    },
    async (request, reply) =>
      handleSqlExecution(
        request,
        reply,
        {
          maxSqlBytes: MAX_IDE_SQL_BYTES,
          maxRowsCap: 500,
          timeoutMs: ideTimeoutMs,
        },
        ideWorkerSlots,
      ),
  );

  app.post<{ Body: SqlExecuteBody }>(
    `${OIDE_API_PREFIX}/embed/sql/execute`,
    {
      config: {
        policy: {
          zones: ["embed"],
          auth: "public",
        },
      },
      schema: {
        body: SqlExecuteBodySchema,
      },
    },
    async (request, reply) => {
      const clientKey = request.ip || "unknown";
      if (!embedLimiter.allow(clientKey)) {
        return reply.code(429).send({
          code: "rate_limited",
          message: "Too many SQL execution requests. Please wait a moment.",
        });
      }
      return handleSqlExecution(
        request,
        reply,
        {
          maxSqlBytes: MAX_EMBED_SQL_BYTES,
          maxRowsCap: 200,
          timeoutMs: embedTimeoutMs,
        },
        embedWorkerSlots,
      );
    },
  );
}
