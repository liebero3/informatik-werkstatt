import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import { OIDE_API_PREFIX, isPythonDataFile, type ModuleKind, type Principal } from "@oide/contracts";
import type { AutomatonDocument, WordTestCase } from "@oide/edu-modules/automata";
import type { SqlDatasetSpec } from "@oide/sql-engine/equivalence";
import type { SqlProfile } from "@oide/sql-engine/profile";
import { parseGridWorldV1 } from "@oide/stage/core";
import type { DatabaseManager } from "../db/database-manager.js";
import {
  MAX_GRADE_PAYLOAD_BYTES,
  UnifiedGraderService,
  type GraderEngine,
  type PythonHiddenAssertion,
  type TurtleAssertions,
  type UnifiedGradeRequest,
  type UnifiedGraderServiceOptions,
} from "../grader/index.js";
import { abortOnDisconnect } from "../grader/worker-slot-queue.js";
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

const BoundedAutomatonStateSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64 }),
    label: Type.String({ maxLength: 64 }),
    x: Type.Number(),
    y: Type.Number(),
    isStart: Type.Boolean(),
    isAccepting: Type.Boolean(),
  },
  { additionalProperties: false },
);

const BoundedAutomatonTransitionSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64 }),
    from: Type.String({ minLength: 1, maxLength: 64 }),
    to: Type.String({ minLength: 1, maxLength: 64 }),
    symbol: Type.String({ maxLength: 32 }),
  },
  { additionalProperties: false },
);

const BoundedAutomatonDocumentSchema = Type.Object(
  {
    schema: Type.Literal("oide.automata.v1"),
    kind: Type.Union([Type.Literal("dfa"), Type.Literal("nfa")]),
    alphabet: Type.Array(Type.String({ maxLength: 32 }), { maxItems: 64 }),
    states: Type.Array(BoundedAutomatonStateSchema, { maxItems: 64 }),
    transitions: Type.Array(BoundedAutomatonTransitionSchema, { maxItems: 1024 }),
    grammarText: Type.Optional(Type.String({ maxLength: 32 * 1024 })),
    meta: Type.Optional(
      Type.Object(
        {
          title: Type.Optional(Type.String({ maxLength: 200 })),
          showcaseOptOut: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const ReferenceAutomatonSchema = Type.Union([
  Type.String({ maxLength: 128 * 1024 }),
  BoundedAutomatonDocumentSchema,
]);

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
      Type.Array(Type.String({ minLength: 1, maxLength: 1024 }), { maxItems: 32 }),
    ),
    turtleAssertions: Type.Optional(TurtleAssertionsSchema),
    gridGoalRequired: Type.Optional(Type.Boolean()),
    forbidCollisions: Type.Optional(Type.Boolean()),
    referenceAutomaton: Type.Optional(ReferenceAutomatonSchema),
    wordTests: Type.Optional(Type.Array(WordTestCaseSchema, { maxItems: 128 })),
    referenceSql: Type.Optional(Type.String({ maxLength: 32 * 1024 })),
    seedSql: Type.Optional(Type.String({ maxLength: 64 * 1024 })),
    datasets: Type.Optional(Type.Array(SqlDatasetSpecSchema, { maxItems: 16 })),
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
  is_readonly: number;
  exam_attempt_id: number | null;
  exam_attempt_state: string | null;
  exam_state: string | null;
  exam_check_allowed: number | null;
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

function resolveGradeAccess(
  dbManager: DatabaseManager,
  ws: WorkspaceGradeAuthRow,
  principal: Principal,
): { readonly allowed: boolean; readonly isStaff: boolean } {
  const userId = Number.parseInt(principal.userId, 10);
  const principalSchoolId = Number.parseInt(principal.schoolId, 10);

  if (principal.schoolRole === "system_admin") {
    return { allowed: true, isStaff: true };
  }
  if (
    principal.schoolRole === "school_admin" &&
    principalSchoolId === ws.owner_school_id
  ) {
    return { allowed: true, isStaff: true };
  }
  if (ws.owner_school_id !== principalSchoolId) {
    return { allowed: false, isStaff: false };
  }
  if (ws.course_id !== null) {
    const isCourseStaff = dbManager.read((db) => {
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
    if (isCourseStaff) {
      return { allowed: true, isStaff: true };
    }
  }
  if (ws.owner_id === userId) {
    return {
      allowed: true,
      isStaff: principal.schoolRole === "teacher",
    };
  }
  return { allowed: false, isStaff: false };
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

function parseHiddenSqlDatasets(raw: unknown): readonly SqlDatasetSpec[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const datasets: SqlDatasetSpec[] = [];
  for (const item of raw) {
    if (
      item !== null &&
      typeof item === "object" &&
      typeof (item as { name?: unknown }).name === "string" &&
      typeof (item as { seedSql?: unknown }).seedSql === "string"
    ) {
      // SECURITY INVARIANT: EVERY dataset from an `is_hidden_test = 1` file
      // is forcibly marked `hidden: true` so table/column/row names can NEVER leak.
      datasets.push({
        name: (item as { name: string }).name,
        seedSql: (item as { seedSql: string }).seedSql,
        hidden: true,
      });
    }
  }
  return datasets.length > 0 ? datasets : undefined;
}

/**
 * Programs can only load grid levels. Other files keep their name, so that `GridWorld.load` can say
 * what is wrong, but not their content, which could exceed `MAX_GRADE_PAYLOAD_BYTES`.
 */
function levelContent(content: string): string {
  try {
    parseGridWorldV1(content);
    return content;
  } catch {
    return "";
  }
}

function parseHiddenWordTests(raw: unknown): readonly WordTestCase[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const tests: WordTestCase[] = [];
  for (const item of raw) {
    if (
      item !== null &&
      typeof item === "object" &&
      typeof (item as { word?: unknown }).word === "string" &&
      typeof (item as { expected?: unknown }).expected === "boolean"
    ) {
      // SECURITY INVARIANT: EVERY word test from an `is_hidden_test = 1` file
      // is forcibly marked `hidden: true`.
      tests.push({
        word: (item as { word: string }).word,
        expected: (item as { expected: boolean }).expected,
        hidden: true,
      });
    }
  }
  return tests.length > 0 ? tests : undefined;
}

function buildGradeRequest(
  engine: GraderEngine,
  files: readonly WorkspaceGradeFileRow[],
  body: GradeWorkspaceBody,
): { readonly ok: true; readonly request: UnifiedGradeRequest } | { readonly ok: false; readonly message: string } {
  const visibleFiles = files.filter((f) => f.is_hidden_test === 0);
  const hiddenFiles = files.filter((f) => f.is_hidden_test === 1);
  const hiddenSpec = tryParseHiddenJson(hiddenFiles);
  // When a server-side hidden spec exists, client grading spec overrides are strictly ignored
  // so students can NEVER substitute or probe hidden reference solutions / datasets.
  const hasServerHiddenSpec = hiddenSpec !== null;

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
      // SECURITY INVARIANT: only visible files. A program must not be able to open a hidden test.
      const dataFiles = visibleFiles.filter((f) => isPythonDataFile(f.path));
      const filesField =
        dataFiles.length > 0
          ? { files: Object.fromEntries(dataFiles.map((f) => [f.path, levelContent(f.content_text)])) }
          : {};
      if (hasServerHiddenSpec) {
        const hiddenAssertions = Array.isArray(hiddenSpec["hiddenAssertions"])
          ? (hiddenSpec["hiddenAssertions"] as PythonHiddenAssertion[])
          : undefined;
        const serverExpectedStdout =
          typeof hiddenSpec["expectedStdout"] === "string"
            ? hiddenSpec["expectedStdout"]
            : undefined;
        const serverTurtleAssertions =
          hiddenSpec["turtleAssertions"] !== null &&
          typeof hiddenSpec["turtleAssertions"] === "object"
            ? (hiddenSpec["turtleAssertions"] as TurtleAssertions)
            : undefined;
        const combinedHidden: PythonHiddenAssertion[] = [
          ...(hiddenAssertions ?? []),
          ...(serverExpectedStdout !== undefined
            ? [{ expectedStdout: serverExpectedStdout }]
            : []),
          ...(serverTurtleAssertions !== undefined
            ? [{ turtleAssertions: serverTurtleAssertions }]
            : []),
        ];
        return {
          ok: true,
          request: {
            engine: "python",
            source: studentFile.content_text,
            ...filesField,
            ...(body.maxSteps !== undefined ? { maxSteps: body.maxSteps } : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            ...(combinedHidden.length > 0 ? { hiddenAssertions: combinedHidden } : {}),
          },
        };
      }
      return {
        ok: true,
        request: {
          engine: "python",
          source: studentFile.content_text,
          ...filesField,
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
      if (hasServerHiddenSpec) {
        const serverExpectedStdout =
          typeof hiddenSpec["expectedStdout"] === "string"
            ? hiddenSpec["expectedStdout"]
            : undefined;
        const serverTurtle =
          hiddenSpec["turtleAssertions"] !== null &&
          typeof hiddenSpec["turtleAssertions"] === "object"
            ? (hiddenSpec["turtleAssertions"] as TurtleAssertions)
            : undefined;
        const serverGridGoal =
          typeof hiddenSpec["gridGoalRequired"] === "boolean"
            ? hiddenSpec["gridGoalRequired"]
            : undefined;
        const serverForbidCollisions =
          typeof hiddenSpec["forbidCollisions"] === "boolean"
            ? hiddenSpec["forbidCollisions"]
            : undefined;
        return {
          ok: true,
          request: {
            engine: "blocks",
            document: studentFile.content_text,
            ...(body.maxSteps !== undefined ? { maxSteps: body.maxSteps } : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            ...(serverExpectedStdout !== undefined
              ? { expectedStdout: serverExpectedStdout }
              : {}),
            ...(serverTurtle !== undefined ? { turtleAssertions: serverTurtle } : {}),
            ...(serverGridGoal !== undefined ? { gridGoalRequired: serverGridGoal } : {}),
            ...(serverForbidCollisions !== undefined
              ? { forbidCollisions: serverForbidCollisions }
              : {}),
          },
        };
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
      if (hasServerHiddenSpec) {
        // Server-side hidden spec takes strict precedence; client overrides ignored!
        const serverRefDoc =
          hiddenSpec["schema"] === "oide.automata.v1"
            ? (hiddenSpec as unknown as AutomatonDocument)
            : (hiddenSpec["referenceDoc"] as AutomatonDocument | string | undefined);
        const serverWordTests = parseHiddenWordTests(hiddenSpec["wordTests"]);
        return {
          ok: true,
          request: {
            engine: "automata",
            studentDoc: studentFile.content_text,
            ...(serverRefDoc !== undefined ? { referenceDoc: serverRefDoc } : {}),
            ...(serverWordTests !== undefined ? { wordTests: serverWordTests } : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
          },
        };
      }
      return {
        ok: true,
        request: {
          engine: "automata",
          studentDoc: studentFile.content_text,
          ...(body.referenceAutomaton !== undefined
            ? { referenceDoc: body.referenceAutomaton as AutomatonDocument | string }
            : {}),
          ...(body.wordTests !== undefined && body.wordTests.length > 0
            ? { wordTests: body.wordTests }
            : {}),
          ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
        },
      };
    }

    case "sql": {
      const studentFile = pickStudentFile(visibleFiles, body.entryFile, [".sql"]);
      if (studentFile === undefined) {
        return { ok: false, message: "Workspace contains no .sql file to grade." };
      }
      if (hasServerHiddenSpec) {
        // Server-side hidden spec takes strict precedence; client NEVER overrides
        // referenceSql/datasets/seedSql or mixes client datasets with server referenceSql!
        const serverRefSql =
          typeof hiddenSpec["referenceSql"] === "string"
            ? hiddenSpec["referenceSql"]
            : undefined;
        const serverDatasets = parseHiddenSqlDatasets(hiddenSpec["datasets"]);
        const serverSeedSql =
          typeof hiddenSpec["seedSql"] === "string" ? hiddenSpec["seedSql"] : undefined;
        const serverOrderSensitive =
          typeof hiddenSpec["orderSensitive"] === "boolean"
            ? hiddenSpec["orderSensitive"]
            : undefined;
        const serverProfile: SqlProfile | undefined =
          hiddenSpec["profile"] === "abitur-nrw" ||
          hiddenSpec["profile"] === "sqlite-standard"
            ? hiddenSpec["profile"]
            : undefined;

        return {
          ok: true,
          request: {
            engine: "sql",
            studentSql: studentFile.content_text,
            ...(serverRefSql !== undefined ? { referenceSql: serverRefSql } : {}),
            ...(serverDatasets !== undefined ? { datasets: serverDatasets } : {}),
            ...(serverSeedSql !== undefined ? { seedSql: serverSeedSql } : {}),
            ...(serverOrderSensitive !== undefined
              ? { orderSensitive: serverOrderSensitive }
              : {}),
            ...(serverProfile !== undefined ? { profile: serverProfile } : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            filePath: studentFile.path,
          },
        };
      }

      return {
        ok: true,
        request: {
          engine: "sql",
          studentSql: studentFile.content_text,
          ...(body.referenceSql !== undefined ? { referenceSql: body.referenceSql } : {}),
          ...(body.datasets !== undefined ? { datasets: body.datasets } : {}),
          ...(body.seedSql !== undefined ? { seedSql: body.seedSql } : {}),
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
  app.addHook("preClose", async () => {
    graderService.close();
  });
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
            `SELECT w.id, w.owner_id, u.school_id AS owner_school_id, w.course_id, w.kind,
                    w.is_readonly, w.exam_attempt_id,
                    ea.state AS exam_attempt_state,
                    e.state AS exam_state,
                    e.check_allowed AS exam_check_allowed
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
               LEFT JOIN exam_attempts ea ON ea.id = w.exam_attempt_id
               LEFT JOIN exams e ON e.id = ea.exam_id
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

      const access = resolveGradeAccess(dbManager, ws, principal);
      if (!access.allowed) {
        return reply.code(403).send({
          code: "forbidden",
          message: "Not authorized to grade this workspace.",
        });
      }

      // Enforce Exam Isolation for students (staff remain allowed to grade for marking!)
      if (!access.isStaff) {
        const isFrozenAttempt =
          ws.exam_attempt_id !== null && ws.exam_attempt_state !== "writing";
        if (ws.is_readonly === 1 || isFrozenAttempt) {
          return reply.code(423).send({
            error: "exam_workspace_frozen",
            code: "exam_workspace_frozen",
            message: "This exam workspace is frozen or submitted and cannot be graded.",
          });
        }
        if (
          ws.exam_attempt_id !== null &&
          (ws.exam_check_allowed === 0 || ws.exam_state !== "running")
        ) {
          return reply.code(403).send({
            error: "exam_check_disallowed",
            code: "exam_check_disallowed",
            message: "Automated grading checks are disabled for this exam.",
          });
        }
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

      // Hard pre-spawn payload size cap (1 MiB) BEFORE invoking graderService or spawning ANY worker!
      const payloadBytes = Buffer.byteLength(JSON.stringify(built.request), "utf8");
      if (payloadBytes > MAX_GRADE_PAYLOAD_BYTES) {
        return reply.code(413).send({
          error: "grade_payload_too_large",
          code: "grade_payload_too_large",
          message: `Grading payload (${payloadBytes} bytes) exceeds the ${MAX_GRADE_PAYLOAD_BYTES} byte limit.`,
        });
      }

      const result = await graderService.grade(
        built.request,
        abortOnDisconnect(reply.raw),
      );

      if (result.errorCode === "grader_busy") {
        return reply
          .code(503)
          .header("Retry-After", "1")
          .send({
            code: "grader_busy",
            message: result.summary,
          });
      }

      if (result.errorCode === "payload_too_large") {
        return reply.code(413).send({
          error: "grade_payload_too_large",
          code: "grade_payload_too_large",
          message: result.errorMessage ?? result.summary,
        });
      }

      return reply.code(200).send(result);
    },
  );

  return graderService;
}
