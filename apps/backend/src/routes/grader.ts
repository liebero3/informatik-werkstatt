import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import { OIDE_API_PREFIX, type ModuleKind, type Principal } from "@oide/contracts";
import type { AutomatonDocument, WordTestCase } from "@oide/edu-modules/automata";
import type { SqlDatasetSpec } from "@oide/sql-engine/equivalence";
import type { SqlProfile } from "@oide/sql-engine/profile";
import {
  fileModeOf,
  keepsStoredProtectedFiles,
  pathsCollide,
  readFileOwner,
  readStarterFiles,
  storedPathOf,
  type WorkspaceSyncState,
} from "../courses/assignment-files.js";
import { getAssignment } from "../courses/assignment-store.js";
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

interface WorkspaceGradeAuthRow extends WorkspaceSyncState {
  id: number;
  owner_id: number;
  owner_school_id: number;
  course_id: number | null;
  kind: ModuleKind;
  assignment_id: number | null;
  exam_attempt_state: string | null;
  exam_state: string | null;
  exam_check_allowed: number | null;
}

interface WorkspaceGradeFileRow {
  path: string;
  content_text: string;
  is_locked: number;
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

/**
 * Files "Prüfen" works with. Protected files come from the assignment, not from the workspace; own
 * files that pose as one of them are left out. Exams and submitted work are graded with the
 * files they were written with.
 */
function loadGradeFiles(
  dbManager: DatabaseManager,
  ws: WorkspaceGradeAuthRow,
): readonly WorkspaceGradeFileRow[] {
  return dbManager.read((db) => {
    const rows = db
      .prepare(
        `SELECT path, content_text, is_locked, is_hidden_test
           FROM workspace_files
          WHERE workspace_id = ?
          ORDER BY sorting_order ASC, id ASC`,
      )
      .all(ws.id) as unknown as WorkspaceGradeFileRow[];
    const assignment =
      ws.assignment_id !== null ? getAssignment(db, ws.assignment_id) : undefined;
    if (
      assignment === undefined ||
      keepsStoredProtectedFiles(readFileOwner(assignment), ws)
    ) {
      return rows;
    }
    const protectedFiles = readStarterFiles(assignment)
      .filter((file) => fileModeOf(file) !== "editable")
      .map((file) => ({
        path: storedPathOf(file),
        content_text: file.content,
        is_locked: 1,
        is_hidden_test: fileModeOf(file) === "hidden" ? 1 : 0,
      }));
    if (protectedFiles.length === 0) {
      return rows;
    }
    return [
      ...rows.filter(
        (row) =>
          row.is_locked === 0 &&
          row.is_hidden_test === 0 &&
          !protectedFiles.some((file) => pathsCollide(file.path, row.path)),
      ),
      ...protectedFiles,
    ];
  });
}

/** The program to grade. Read-only files are material, unless there is nothing else. */
function pickStudentFile(
  visibleFiles: readonly WorkspaceGradeFileRow[],
  preferredPath: string | undefined,
  extensions: readonly string[],
): WorkspaceGradeFileRow | undefined {
  const ownFiles = visibleFiles.filter((f) => f.is_locked === 0);
  const candidates = ownFiles.length > 0 ? ownFiles : visibleFiles;
  if (preferredPath !== undefined) {
    const exact = candidates.find((f) => f.path === preferredPath);
    if (exact !== undefined) {
      return exact;
    }
  }
  for (const ext of extensions) {
    const match = candidates.find((f) => f.path.toLowerCase().endsWith(ext));
    if (match !== undefined) {
      return match;
    }
  }
  return candidates[0];
}

/** Settings from all hidden `.json` tests of an assignment. */
class HiddenSpec {
  private readonly parts: readonly Record<string, unknown>[];

  constructor(hiddenFiles: readonly WorkspaceGradeFileRow[]) {
    this.parts = hiddenFiles.flatMap((f) => {
      if (!f.path.toLowerCase().endsWith(".json")) {
        return [];
      }
      try {
        const parsed: unknown = JSON.parse(f.content_text);
        return isRecord(parsed) ? [parsed] : [];
      } catch {
        return [];
      }
    });
  }

  /** First value of this type; a second file cannot contradict it. */
  find<T>(key: string, isType: (value: unknown) => value is T): T | undefined {
    return this.parts.map((part) => part[key]).find(isType);
  }

  /** Every value of this type, one per file. */
  findAll<T>(key: string, isType: (value: unknown) => value is T): readonly T[] {
    return this.parts.map((part) => part[key]).filter(isType);
  }

  /** List entries of all files. */
  list(key: string): readonly Record<string, unknown>[] {
    return this.parts.flatMap((part) => {
      const value = part[key];
      return Array.isArray(value) ? value.filter(isRecord) : [];
    });
  }

  /** A file that is itself a document of this schema. */
  document(schema: string): Record<string, unknown> | undefined {
    return this.parts.find((part) => part["schema"] === schema);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

/** Replaces the map in the program, which learners could have made easier. */
function withGridMap(documentJson: string, gridMap: Record<string, unknown>): string {
  try {
    const parsed: unknown = JSON.parse(documentJson);
    return isRecord(parsed) ? JSON.stringify({ ...parsed, gridMap }) : documentJson;
  } catch {
    return documentJson;
  }
}

/**
 * SECURITY INVARIANT: EVERY dataset from an `is_hidden_test = 1` file is forcibly marked
 * `hidden: true` so table/column/row names can NEVER leak.
 */
function readHiddenSqlDatasets(spec: HiddenSpec): readonly SqlDatasetSpec[] {
  return spec.list("datasets").flatMap(({ name, seedSql }) =>
    isString(name) && isString(seedSql) ? [{ name, seedSql, hidden: true }] : [],
  );
}

/** SECURITY INVARIANT: EVERY word test from a hidden file is forcibly marked `hidden: true`. */
function readHiddenWordTests(spec: HiddenSpec): readonly WordTestCase[] {
  return spec.list("wordTests").flatMap(({ word, expected }) =>
    isString(word) && isBoolean(expected) ? [{ word, expected, hidden: true }] : [],
  );
}

function buildGradeRequest(
  engine: GraderEngine,
  files: readonly WorkspaceGradeFileRow[],
  body: GradeWorkspaceBody,
): { readonly ok: true; readonly request: UnifiedGradeRequest } | { readonly ok: false; readonly message: string } {
  const visibleFiles = files.filter((f) => f.is_hidden_test === 0);
  const hiddenFiles = files.filter((f) => f.is_hidden_test === 1);
  const hiddenSpec = new HiddenSpec(hiddenFiles);
  // When server-side hidden tests exist, client grading spec overrides are strictly ignored
  // so students can NEVER substitute or probe hidden reference solutions / datasets.
  const hasServerHiddenSpec = hiddenFiles.length > 0;

  switch (engine) {
    case "java": {
      const javaFiles = files
        .filter((f) => f.path.toLowerCase().endsWith(".java"))
        .map((f) => ({
          path: f.path,
          content: f.content_text,
          hidden: f.is_hidden_test === 1,
          locked: f.is_locked === 1,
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
      if (hasServerHiddenSpec) {
        const combinedHidden: PythonHiddenAssertion[] = [
          ...(hiddenSpec.list("hiddenAssertions") as readonly PythonHiddenAssertion[]),
          ...hiddenSpec
            .findAll("expectedStdout", isString)
            .map((expectedStdout) => ({ expectedStdout })),
          ...hiddenSpec
            .findAll("turtleAssertions", isRecord)
            .map((turtleAssertions) => ({
              turtleAssertions: turtleAssertions as TurtleAssertions,
            })),
        ];
        return {
          ok: true,
          request: {
            engine: "python",
            source: studentFile.content_text,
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
        const serverExpectedStdout = hiddenSpec.find("expectedStdout", isString);
        const serverTurtle = hiddenSpec.find("turtleAssertions", isRecord) as
          | TurtleAssertions
          | undefined;
        const serverGridGoal = hiddenSpec.find("gridGoalRequired", isBoolean);
        const serverForbidCollisions = hiddenSpec.find("forbidCollisions", isBoolean);
        const serverGridMap = hiddenSpec.find("gridMap", isRecord);
        return {
          ok: true,
          request: {
            engine: "blocks",
            hiddenExpectations: true,
            document:
              serverGridMap !== undefined
                ? withGridMap(studentFile.content_text, serverGridMap)
                : studentFile.content_text,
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
        const serverRefDoc = (hiddenSpec.document("oide.automata.v1") ??
          hiddenSpec.find("referenceDoc", isRecord) ??
          hiddenSpec.find("referenceDoc", isString)) as AutomatonDocument | string | undefined;
        const serverWordTests = readHiddenWordTests(hiddenSpec);
        return {
          ok: true,
          request: {
            engine: "automata",
            studentDoc: studentFile.content_text,
            ...(serverRefDoc !== undefined
              ? { referenceDoc: serverRefDoc, hiddenReference: true }
              : {}),
            ...(serverWordTests.length > 0 ? { wordTests: serverWordTests } : {}),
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
        const serverRefSql = hiddenSpec.find("referenceSql", isString);
        const serverSeedSql = hiddenSpec.find("seedSql", isString);
        const listedDatasets = readHiddenSqlDatasets(hiddenSpec);
        const serverDatasets: readonly SqlDatasetSpec[] =
          listedDatasets.length === 0 && serverSeedSql !== undefined
            ? [{ name: "seedSql", seedSql: serverSeedSql, hidden: true }]
            : listedDatasets;
        const serverOrderSensitive = hiddenSpec.find("orderSensitive", isBoolean);
        const serverProfile = hiddenSpec.find(
          "profile",
          (value): value is SqlProfile =>
            value === "abitur-nrw" || value === "sqlite-standard",
        );

        return {
          ok: true,
          request: {
            engine: "sql",
            studentSql: studentFile.content_text,
            ...(serverRefSql !== undefined ? { referenceSql: serverRefSql } : {}),
            ...(serverDatasets.length > 0 ? { datasets: serverDatasets } : {}),
            ...(serverSeedSql !== undefined
              ? { seedSql: serverSeedSql, hiddenSeed: true }
              : {}),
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
                    w.is_readonly, w.exam_attempt_id, w.assignment_id, w.created_at,
                    COALESCE(cm.role, u.school_role) = 'student' AS is_learner,
                    ea.state AS exam_attempt_state,
                    e.state AS exam_state,
                    e.check_allowed AS exam_check_allowed
               FROM workspaces w
               JOIN users u ON u.id = w.owner_id
               LEFT JOIN course_memberships cm
                      ON cm.course_id = w.course_id AND cm.user_id = w.owner_id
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

      // ALL files server-side, INCLUDING hidden tests!
      // Hidden test contents & details NEVER leave the server unredacted.
      const files = loadGradeFiles(dbManager, ws);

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
          message: `Grading payload exceeds the ${MAX_GRADE_PAYLOAD_BYTES} byte limit.`,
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
