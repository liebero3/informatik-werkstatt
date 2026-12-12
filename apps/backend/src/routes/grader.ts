import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import { OIDE_API_PREFIX, type ModuleKind, type Principal } from "@oide/contracts";
import type { AutomatonDocument, WordTestCase } from "@oide/edu-modules/automata";
import type { SqlDatasetSpec } from "@oide/sql-engine/equivalence";
import type { DatabaseManager } from "../db/database-manager.js";
import {
  UnifiedGraderService,
  type GraderEngine,
  type PythonHiddenAssertion,
  type TurtleAssertions,
  type UnifiedGradeRequest,
  type UnifiedGraderServiceOptions,
} from "../grader/index.js";
import { SlidingWindowRateLimiter } from "./sql.js";

const TurtleAssertionsSchema = Type.Object(
  {
    minSegments: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
    maxSegments: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
    exactSegments: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
    closedPolygon: Type.Optional(Type.Boolean()),
    minPathLength: Type.Optional(Type.Number({ minimum: 0 })),
    minVertices: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
  },
  { additionalProperties: false },
);

const WordTestCaseSchema = Type.Object(
  {
    word: Type.String({ maxLength: 512 }),
    expected: Type.Boolean(),
    hidden: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const SqlDatasetSpecSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 120 }),
    hidden: Type.Optional(Type.Boolean()),
    seedSql: Type.String({ maxLength: 64 * 1024 }),
  },
  { additionalProperties: false },
);

const GradeWorkspaceBodySchema = Type.Object(
  {
    timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 5_000 })),
    maxSteps: Type.Optional(Type.Integer({ minimum: 100, maximum: 1_000_000 })),
    entryFile: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    expectedStdout: Type.Optional(Type.String({ maxLength: 65_536 })),
    stdoutContains: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxLength: 32 }),
    ),
    turtleAssertions: Type.Optional(TurtleAssertionsSchema),
    gridGoalRequired: Type.Optional(Type.Boolean()),
    forbidCollisions: Type.Optional(Type.Boolean()),
    referenceAutomaton: Type.Optional(Type.Unknown()),
    wordTests: Type.Optional(Type.Array(WordTestCaseSchema, { maxLength: 128 })),
    referenceSql: Type.Optional(Type.String({ maxLength: 32 * 1024 })),
    seedSql: Type.Optional(Type.String({ maxLength: 64 * 1024 })),
    datasets: Type.Optional(Type.Array(SqlDatasetSpecSchema, { maxLength: 16 })),
    orderSensitive: Type.Optional(Type.Boolean()),
    profile: Type.Optional(
      Type.Union([Type.Literal("abitur-nrw"), Type.Literal("sqlite-standard")]),
    ),
  },
  { additionalProperties: false },
);
type GradeWorkspaceBody = Static<typeof GradeWorkspaceBodySchema>;

interface WorkspaceGradeAuthRow {
  id: number;
  owner_id: number;
  owner_school_id: number;
  course_id: number | null;
  kind: ModuleKind;
}

interface WorkspaceGradeFileRow {
  path: string;
  content_text: string;
  is_hidden_test: number;
}

export interface RegisterGraderRoutesOptions {
  readonly dbManager: DatabaseManager;
  readonly graderService?: UnifiedGraderService;
  readonly graderOptions?: UnifiedGraderServiceOptions;
  /** Max grade requests per window per user. @default 20 */
  readonly rateLimitMax?: number;
  /** Sliding window duration in ms for per-user rate limit. @default 60000 */
  readonly rateLimitWindowMs?: number;
  /** Hard cap on tracked user entries in the O(1) LRU rate limiter. @default 2048 */
  readonly rateLimitMaxEntries?: number;
}

const SUPPORTED_ENGINES: ReadonlySet<string> = new Set<GraderEngine>([
  "java",
  "python",
  "blocks",
  "automata",
  "sql",
]);

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function canGradeWorkspace(
  dbManager: DatabaseManager,
  ws: WorkspaceGradeAuthRow,
  principal: Principal,
): boolean {
  const userId = Number.parseInt(principal.userId, 10);
  const principalSchoolId = Number.parseInt(principal.schoolId, 10);

  if (principal.schoolRole === "system_admin") {
    return true;
  }
  if (
    principal.schoolRole === "school_admin" &&
    principalSchoolId === ws.owner_school_id
  ) {
    return true;
  }
  if (ws.owner_school_id !== principalSchoolId) {
    return false;
  }
  if (ws.owner_id === userId) {
    return true;
  }
  if (ws.course_id !== null) {
    return dbManager.read((db) => {
      const mem = db
        .prepare(
          "SELECT role FROM course_memberships WHERE course_id = ? AND user_id = ?",
        )
        .get(ws.course_id, userId) as { role: string } | undefined;
      return (
        mem !== undefined &&
        (mem.role === "teacher" ||
          mem.role === "co_teacher" ||
          mem.role === "tutor" ||
          mem.role === "substitute")
      );
    });
  }
  return false;
}

function pickStudentFile(
  visibleFiles: readonly WorkspaceGradeFileRow[],
  preferredPath: string | undefined,
  extensions: readonly string[],
): WorkspaceGradeFileRow | undefined {
  if (preferredPath !== undefined) {
    const exact = visibleFiles.find((f) => f.path === preferredPath);
    if (exact !== undefined) {
      return exact;
    }
  }
  for (const ext of extensions) {
    const match = visibleFiles.find((f) => f.path.toLowerCase().endsWith(ext));
    if (match !== undefined) {
      return match;
    }
  }
  return visibleFiles[0];
}

function tryParseHiddenJson(
  hiddenFiles: readonly WorkspaceGradeFileRow[],
): Record<string, unknown> | null {
  for (const f of hiddenFiles) {
    if (!f.path.toLowerCase().endsWith(".json")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(f.content_text);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore non-JSON hidden files
    }
  }
  return null;
}

function buildGradeRequest(
  engine: GraderEngine,
  files: readonly WorkspaceGradeFileRow[],
  body: GradeWorkspaceBody,
): { readonly ok: true; readonly request: UnifiedGradeRequest } | { readonly ok: false; readonly message: string } {
  const visibleFiles = files.filter((f) => f.is_hidden_test === 0);
  const hiddenFiles = files.filter((f) => f.is_hidden_test === 1);

  switch (engine) {
    case "java": {
      const javaFiles = files
        .filter((f) => f.path.toLowerCase().endsWith(".java"))
        .map((f) => ({
          path: f.path,
          content: f.content_text,
          hidden: f.is_hidden_test === 1,
        }));
      if (javaFiles.length === 0) {
        return { ok: false, message: "Workspace contains no .java files to grade." };
      }
      return {
        ok: true,
        request: {
          engine: "java",
          files: javaFiles,
          ...(body.maxSteps !== undefined ? { maxSteps: body.maxSteps } : {}),
          ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
        },
      };
    }

    case "python": {
      const studentFile = pickStudentFile(visibleFiles, body.entryFile, [".py"]);
      if (studentFile === undefined) {
        return { ok: false, message: "Workspace contains no Python source file to grade." };
      }
      const hiddenSpec = tryParseHiddenJson(hiddenFiles);
      const hiddenAssertions = Array.isArray(hiddenSpec?.["hiddenAssertions"])
        ? (hiddenSpec["hiddenAssertions"] as PythonHiddenAssertion[])
        : undefined;
      return {
        ok: true,
        request: {
          engine: "python",
          source: studentFile.content_text,
          ...(body.maxSteps !== undefined ? { maxSteps: body.maxSteps } : {}),
          ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
          ...(body.expectedStdout !== undefined
            ? { expectedStdout: body.expectedStdout }
            : {}),
          ...(body.stdoutContains !== undefined
            ? { stdoutContains: body.stdoutContains }
            : {}),
          ...(body.turtleAssertions !== undefined
            ? { turtleAssertions: body.turtleAssertions as TurtleAssertions }
            : {}),
          ...(hiddenAssertions !== undefined ? { hiddenAssertions } : {}),
        },
      };
    }

    case "blocks": {
      const studentFile = pickStudentFile(visibleFiles, body.entryFile, [
        ".blocks.json",
        ".json",
      ]);
      if (studentFile === undefined) {
        return { ok: false, message: "Workspace contains no Blocks JSON file to grade." };
      }
      return {
        ok: true,
        request: {
          engine: "blocks",
          document: studentFile.content_text,
          ...(body.maxSteps !== undefined ? { maxSteps: body.maxSteps } : {}),
          ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
          ...(body.expectedStdout !== undefined
            ? { expectedStdout: body.expectedStdout }
            : {}),
          ...(body.turtleAssertions !== undefined
            ? { turtleAssertions: body.turtleAssertions as TurtleAssertions }
            : {}),
          ...(body.gridGoalRequired !== undefined
            ? { gridGoalRequired: body.gridGoalRequired }
            : {}),
          ...(body.forbidCollisions !== undefined
            ? { forbidCollisions: body.forbidCollisions }
            : {}),
        },
      };
    }

    case "automata": {
      const studentFile = pickStudentFile(visibleFiles, body.entryFile, [
        ".automata.json",
        ".json",
      ]);
      if (studentFile === undefined) {
        return { ok: false, message: "Workspace contains no Automata document to grade." };
      }
      const hiddenSpec = tryParseHiddenJson(hiddenFiles);
      const referenceDoc =
        body.referenceAutomaton !== undefined
          ? (body.referenceAutomaton as AutomatonDocument | string)
          : hiddenSpec?.["schema"] === "oide.automata.v1"
            ? (hiddenSpec as unknown as AutomatonDocument)
            : (hiddenSpec?.["referenceDoc"] as AutomatonDocument | string | undefined);
      const wordTests: WordTestCase[] = [];
      if (body.wordTests !== undefined) {
        wordTests.push(...body.wordTests);
      }
      if (Array.isArray(hiddenSpec?.["wordTests"])) {
        for (const wt of hiddenSpec["wordTests"] as WordTestCase[]) {
          wordTests.push({ ...wt, hidden: true });
        }
      }
      return {
        ok: true,
        request: {
          engine: "automata",
          studentDoc: studentFile.content_text,
          ...(referenceDoc !== undefined ? { referenceDoc } : {}),
          ...(wordTests.length > 0 ? { wordTests } : {}),
          ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
        },
      };
    }

    case "sql": {
      const studentFile = pickStudentFile(visibleFiles, body.entryFile, [".sql"]);
      if (studentFile === undefined) {
        return { ok: false, message: "Workspace contains no .sql file to grade." };
      }
      const hiddenSpec = tryParseHiddenJson(hiddenFiles);
      const referenceSql =
        body.referenceSql ??
        (typeof hiddenSpec?.["referenceSql"] === "string"
          ? hiddenSpec["referenceSql"]
          : undefined);
      const datasets =
        body.datasets ??
        (Array.isArray(hiddenSpec?.["datasets"])
          ? (hiddenSpec["datasets"] as SqlDatasetSpec[])
          : undefined);
      const seedSql =
        body.seedSql ??
        (typeof hiddenSpec?.["seedSql"] === "string" ? hiddenSpec["seedSql"] : undefined);

      return {
        ok: true,
        request: {
          engine: "sql",
          studentSql: studentFile.content_text,
          ...(referenceSql !== undefined ? { referenceSql } : {}),
          ...(datasets !== undefined ? { datasets } : {}),
          ...(seedSql !== undefined ? { seedSql } : {}),
          ...(body.orderSensitive !== undefined
            ? { orderSensitive: body.orderSensitive }
            : {}),
          ...(body.profile !== undefined ? { profile: body.profile } : {}),
          ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
          filePath: studentFile.path,
        },
      };
    }
  }
}

/**
 * Registers the unified hardened grading route:
 * - `POST /api/v2/workspaces/:wsId/grade` (`zone: "ide"`, `auth: "user"`, `csrfRequired: true`)
 */
export function registerGraderRoutes(
  app: FastifyInstance,
  options: RegisterGraderRoutesOptions,
): UnifiedGraderService {
  const { dbManager } = options;
  const graderService =
    options.graderService ?? new UnifiedGraderService(options.graderOptions);
  const userLimiter = new SlidingWindowRateLimiter(
    options.rateLimitMax ?? 20,
    options.rateLimitWindowMs ?? 60_000,
    options.rateLimitMaxEntries ?? 2048,
  );

  app.post<{ Params: { wsId: string }; Body: GradeWorkspaceBody }>(
    `${OIDE_API_PREFIX}/workspaces/:wsId/grade`,
    {
      config: {
        policy: {
          zones: ["ide"],
          auth: "user",
          csrfRequired: true,
        },
      },
      schema: {
        body: Type.Optional(GradeWorkspaceBodySchema),
      },
    },
    async (request, reply) => {
      const principal = request.authContext!.principal;
      const wsId = parsePositiveIntId(request.params.wsId);
      if (wsId === null) {
        return reply.code(400).send({
          code: "invalid_workspace_id",
          message: "Workspace ID must be a positive integer.",
        });
      }

      const ws = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT w.id, w.owner_id, u.school_id AS owner_school_id, w.course_id, w.kind
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
              WHERE w.id = ?`,
          )
          .get(wsId) as unknown as WorkspaceGradeAuthRow | undefined;
      });

      if (ws === undefined) {
        return reply.code(404).send({
          code: "workspace_not_found",
          message: "Workspace not found.",
        });
      }

      if (!canGradeWorkspace(dbManager, ws, principal)) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to grade this workspace.",
        });
      }

      if (!SUPPORTED_ENGINES.has(ws.kind)) {
        return reply.code(400).send({
          code: "unsupported_engine",
          message: `Workspace kind '${ws.kind}' does not support automated grading.`,
        });
      }

      const rateKey = `${principal.schoolId}:${principal.userId}`;
      if (!userLimiter.allow(rateKey)) {
        return reply.code(429).send({
          code: "rate_limited",
          message: "Too many grading requests. Please wait a moment.",
        });
      }

      // Load ALL workspace files server-side, INCLUDING `is_hidden_test = 1` files!
      // Hidden test contents & details NEVER leave the server unredacted.
      const files = dbManager.read((db) => {
        return db
          .prepare(
            `SELECT path, content_text, is_hidden_test
               FROM workspace_files
              WHERE workspace_id = ?
              ORDER BY sorting_order ASC, id ASC`,
          )
          .all(wsId) as unknown as WorkspaceGradeFileRow[];
      });

      const body = request.body ?? {};
      const built = buildGradeRequest(ws.kind as GraderEngine, files, body);
      if (!built.ok) {
        return reply.code(400).send({
          code: "validation_error",
          message: built.message,
        });
      }

      const result = await graderService.grade(built.request);

      if (result.errorCode === "grader_busy") {
        return reply
          .code(503)
          .header("Retry-After", "1")
          .send({
            code: "grader_busy",
            message: result.summary,
          });
      }

      return reply.code(200).send(result);
    },
  );

  return graderService;
}
