import { Type, type Static } from "typebox";
import type { FastifyInstance } from "fastify";
import {
  isProgramFile,
  isPythonDataFile,
  OIDE_API_PREFIX,
  pickMainProgram,
  type ModuleKind,
  type Principal,
} from "@oide/contracts";
import type { AutomatonDocument } from "@oide/edu-modules/automata";
import { parseGridWorldV1 } from "@oide/stage/core";
import {
  extractJavaDatabaseSqlFromFiles,
  readAssignmentDatabaseConfig,
  type AssignmentDatabaseConfig,
} from "../courses/assignment-database.js";
import {
  fileModeOf,
  keepsStoredProtectedFiles,
  readFileOwner,
  readStarterFiles,
  storedPathOf,
  withoutProtectedPaths,
  type WorkspaceSyncState,
} from "../courses/assignment-files.js";
import {
  countFailedCheck,
  isFailedCheck,
  isGraderProblem,
  readWorkspaceHelp,
} from "../courses/assignment-hints.js";
import { getAssignment } from "../courses/assignment-store.js";
import type { DatabaseManager } from "../db/database-manager.js";
import {
  MAX_GRADE_PAYLOAD_BYTES,
  UnifiedGraderService,
  type GraderEngine,
  type TurtleAssertions,
  type UnifiedGradeRequest,
  type UnifiedGraderServiceOptions,
} from "../grader/index.js";
import { readHiddenTests } from "../grader/hidden-spec.js";
import { isGraderEngine } from "../grader/types.js";
import { readWorkspaceState, recordVerificationRun } from "../grader/verification-runs.js";
import { abortOnDisconnect } from "../grader/worker-slot-queue.js";
import { INSTAHUB_SEED_SQL, SlidingWindowRateLimiter } from "./sql.js";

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
    maxSteps: Type.Optional(Type.Integer({ minimum: 100, maximum: 5_000_000 })),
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

/** Says nothing about the test itself: learners read this. */
const HIDDEN_TESTS_INVALID_ERROR = {
  code: "hidden_tests_invalid",
  message:
    "Der versteckte Test dieser Aufgabe ist ungültig. Das liegt nicht an deinem Programm. Sag deiner Lehrkraft Bescheid.",
} as const;

const HIDDEN_TESTS_MISSING_ERROR = {
  code: "hidden_tests_missing",
  message:
    "Diese Aufgabe hat versteckte Tests, die in diesem Arbeitsstand fehlen, zum Beispiel weil sie erst nach der Abgabe dazukamen. Deshalb gibt es kein automatisches Ergebnis. Der Arbeitsstand bleibt unverändert.",
} as const;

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
 * files they were written with; without any hidden test (say, because it was added later) they get
 * no result, as neither leaving it out nor using it would be what the submission was promised.
 */
function loadGradeContext(
  dbManager: DatabaseManager,
  ws: WorkspaceGradeAuthRow,
):
  | {
      readonly files: readonly WorkspaceGradeFileRow[];
      readonly assignmentDatabase: AssignmentDatabaseConfig | null;
    }
  | "hidden_tests_missing" {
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
    if (assignment === undefined) {
      return { files: rows, assignmentDatabase: null };
    }
    const assignmentDatabase = readAssignmentDatabaseConfig(assignment.config_json);
    const starterFiles = readStarterFiles(assignment);
    if (keepsStoredProtectedFiles(readFileOwner(assignment), ws)) {
      return starterFiles.some((file) => fileModeOf(file) === "hidden") &&
        !rows.some((row) => row.is_hidden_test === 1)
        ? "hidden_tests_missing"
        : { files: rows, assignmentDatabase };
    }
    const protectedFiles = starterFiles
      .filter((file) => fileModeOf(file) !== "editable")
      .map((file) => ({
        path: storedPathOf(file),
        content_text: file.content,
        is_locked: 1,
        is_hidden_test: fileModeOf(file) === "hidden" ? 1 : 0,
      }));
    if (protectedFiles.length === 0) {
      return { files: rows, assignmentDatabase };
    }
    return {
      files: [
        ...withoutProtectedPaths(
          rows.filter((row) => row.is_locked === 0 && row.is_hidden_test === 0),
          protectedFiles.map((file) => file.path),
        ),
        ...protectedFiles,
      ],
      assignmentDatabase,
    };
  });
}

/** The program to grade; `ownPrograms` must not contain files of the assignment. */
function pickStudentFile(
  engine: GraderEngine,
  ownPrograms: readonly WorkspaceGradeFileRow[],
  preferredPath: string | undefined,
): WorkspaceGradeFileRow | undefined {
  return (
    ownPrograms.find((f) => f.path === preferredPath) ?? pickMainProgram(engine, ownPrograms)
  );
}

type BuiltGradeRequest =
  | { readonly ok: true; readonly request: UnifiedGradeRequest }
  | { readonly ok: false; readonly problem: "no_own_program" | "hidden_tests_invalid" };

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

const NO_OWN_PROGRAM: BuiltGradeRequest = { ok: false, problem: "no_own_program" };
const HIDDEN_TESTS_INVALID: BuiltGradeRequest = { ok: false, problem: "hidden_tests_invalid" };

function buildGradeRequest(
  engine: GraderEngine,
  files: readonly WorkspaceGradeFileRow[],
  body: GradeWorkspaceBody,
  assignmentDatabase: AssignmentDatabaseConfig | null = null,
): BuiltGradeRequest {
  const ownPrograms = files.filter(
    (f) => f.is_locked === 0 && f.is_hidden_test === 0 && isProgramFile(engine, f.path),
  );
  const hiddenFiles = files
    .filter((f) => f.is_hidden_test === 1)
    .map((f) => ({ path: f.path, content: f.content_text }));
  // When server-side hidden tests exist, client grading spec overrides are strictly ignored
  // so students can NEVER substitute or probe hidden reference solutions / datasets.
  const readHidden = <K extends GraderEngine>(kind: K) =>
    hiddenFiles.length > 0
      ? readHiddenTests(kind, hiddenFiles, { strict: false })
      : undefined;

  switch (engine) {
    case "java": {
      const javaFiles = files
        .filter((f) => isProgramFile(engine, f.path))
        .map((f) => ({
          path: f.path,
          content: f.content_text,
          hidden: f.is_hidden_test === 1,
          locked: f.is_locked === 1,
        }));
      if (ownPrograms.length === 0) {
        return NO_OWN_PROGRAM;
      }
      if (readHidden("java")?.ok === false) {
        return HIDDEN_TESTS_INVALID;
      }
      const hasHidden = hiddenFiles.length > 0;
      const hasLockedFiles = files.some((f) => f.is_locked === 1);
      // SECURITY INVARIANT:
      // 1. When assignment config_json defines a database, NEVER mix workspace `.sql` files
      //    (prevents learner-created schema.sql from running before lockReadOnly()).
      // 2. When hidden tests or locked/protected files exist, ONLY teacher-locked `.sql` files
      //    are trusted so learner-editable `.sql` files can never tamper with the grading DB
      //    or force the node:sqlite worker on a non-DB assignment.
      let databaseSchemaSql: string | undefined;
      let databaseSeedSql: string | undefined;
      let databaseReadOnly: boolean | undefined;
      if (assignmentDatabase !== null) {
        databaseSchemaSql = assignmentDatabase.schemaSql;
        databaseSeedSql = assignmentDatabase.seedSql;
        databaseReadOnly = assignmentDatabase.readOnly;
      } else {
        const lockedOnly = hasHidden || hasLockedFiles;
        const fromSqlFiles = extractJavaDatabaseSqlFromFiles(files, { lockedOnly });
        databaseSchemaSql = fromSqlFiles?.schemaSql;
        databaseSeedSql =
          fromSqlFiles?.seedSql ??
          (!lockedOnly &&
          fromSqlFiles === null &&
          body.seedSql !== undefined &&
          body.seedSql.trim().length > 0
            ? body.seedSql
            : undefined);
      }
      return {
        ok: true,
        request: {
          engine: "java",
          files: javaFiles,
          ...(body.maxSteps !== undefined ? { maxSteps: body.maxSteps } : {}),
          ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
          ...(databaseSchemaSql !== undefined ? { databaseSchemaSql } : {}),
          ...(databaseSeedSql !== undefined ? { databaseSeedSql } : {}),
          ...(databaseReadOnly !== undefined ? { databaseReadOnly } : {}),
          ...(!hasHidden && body.expectedStdout !== undefined
            ? { expectedStdout: body.expectedStdout }
            : {}),
          ...(!hasHidden && body.stdoutContains !== undefined
            ? { stdoutContains: body.stdoutContains }
            : {}),
        },
      };
    }

    case "python": {
      const studentFile = pickStudentFile(engine, ownPrograms, body.entryFile);
      if (studentFile === undefined) {
        return NO_OWN_PROGRAM;
      }
      // SECURITY INVARIANT: only visible files. A program must not be able to open a hidden test.
      const dataFiles = files.filter((f) => f.is_hidden_test === 0 && isPythonDataFile(f.path));
      const filesField =
        dataFiles.length > 0
          ? { files: Object.fromEntries(dataFiles.map((f) => [f.path, levelContent(f.content_text)])) }
          : {};
      const hidden = readHidden("python");
      if (hidden?.ok === false) {
        return HIDDEN_TESTS_INVALID;
      }
      if (hidden !== undefined) {
        return {
          ok: true,
          request: {
            engine: "python",
            source: studentFile.content_text,
            filePath: studentFile.path,
            ...filesField,
            ...(body.maxSteps !== undefined ? { maxSteps: body.maxSteps } : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            ...hidden.tests,
          },
        };
      }
      return {
        ok: true,
        request: {
          engine: "python",
          source: studentFile.content_text,
          filePath: studentFile.path,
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
      const studentFile = pickStudentFile(engine, ownPrograms, body.entryFile);
      if (studentFile === undefined) {
        return NO_OWN_PROGRAM;
      }
      const hidden = readHidden("blocks");
      if (hidden?.ok === false) {
        return HIDDEN_TESTS_INVALID;
      }
      if (hidden !== undefined) {
        return {
          ok: true,
          request: {
            engine: "blocks",
            filePath: studentFile.path,
            document: studentFile.content_text,
            ...(body.maxSteps !== undefined ? { maxSteps: body.maxSteps } : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            ...hidden.tests,
          },
        };
      }
      return {
        ok: true,
        request: {
          engine: "blocks",
          filePath: studentFile.path,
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
      const studentFile = pickStudentFile(engine, ownPrograms, body.entryFile);
      if (studentFile === undefined) {
        return NO_OWN_PROGRAM;
      }
      const hidden = readHidden("automata");
      if (hidden?.ok === false) {
        return HIDDEN_TESTS_INVALID;
      }
      if (hidden !== undefined) {
        return {
          ok: true,
          request: {
            engine: "automata",
            filePath: studentFile.path,
            studentDoc: studentFile.content_text,
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            ...hidden.tests,
          },
        };
      }
      return {
        ok: true,
        request: {
          engine: "automata",
          filePath: studentFile.path,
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
      const studentFile = pickStudentFile(engine, ownPrograms, body.entryFile);
      if (studentFile === undefined) {
        return NO_OWN_PROGRAM;
      }
      const hidden = readHidden("sql");
      if (hidden?.ok === false) {
        return HIDDEN_TESTS_INVALID;
      }
      if (hidden !== undefined) {
        return {
          ok: true,
          request: {
            engine: "sql",
            studentSql: studentFile.content_text,
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            filePath: studentFile.path,
            ...hidden.tests,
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
          // The same database as in „Ausführen“.
          seedSql: body.seedSql ?? INSTAHUB_SEED_SQL,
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

      if (!isGraderEngine(ws.kind)) {
        return reply.code(400).send({
          code: "unsupported_engine",
          message: `Workspace kind '${ws.kind}' does not support automated grading.`,
        });
      }

      const account = `${principal.schoolId}:${principal.userId}`;
      if (!userLimiter.allow(account)) {
        return reply.code(429).send({
          code: "rate_limited",
          message: "Too many grading requests. Please wait a moment.",
        });
      }

      // ALL files server-side, INCLUDING hidden tests!
      // Hidden test contents & details NEVER leave the server unredacted.
      const gradeContext = loadGradeContext(dbManager, ws);
      if (gradeContext === "hidden_tests_missing") {
        return reply.code(409).send(HIDDEN_TESTS_MISSING_ERROR);
      }
      const { files, assignmentDatabase } = gradeContext;
      const state = dbManager.read((db) => readWorkspaceState(db, ws.id));

      // Learners must not hold a worker slot longer than the server allows by default.
      const { timeoutMs: _timeoutMs, maxSteps: _maxSteps, ...learnerBody } = request.body ?? {};
      const body = access.isStaff ? (request.body ?? {}) : learnerBody;
      const built = buildGradeRequest(ws.kind, files, body, assignmentDatabase);
      if (!built.ok) {
        return built.problem === "hidden_tests_invalid"
          ? reply.code(422).send(HIDDEN_TESTS_INVALID_ERROR)
          : reply.code(400).send({
              code: "no_own_program",
              message:
                "In diesem Arbeitsbereich gibt es noch kein eigenes Programm. Schreibgeschützte Dateien zählen nicht.",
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
        account,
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

      // Last line of defence: success always needs the result of a hidden test, if there is one.
      const passedWithoutHiddenTest =
        result.passed &&
        files.some((f) => f.is_hidden_test === 1) &&
        !result.tests.some((test) => test.hidden);
      if (result.errorCode === "hidden_tests_invalid" || passedWithoutHiddenTest) {
        return reply.code(422).send(HIDDEN_TESTS_INVALID_ERROR);
      }

      if (result.errorCode === "payload_too_large") {
        return reply.code(413).send({
          error: "grade_payload_too_large",
          code: "grade_payload_too_large",
          message: result.errorMessage ?? result.summary,
        });
      }

      // Expectations from the browser say nothing about the assignment; hidden tests replace them.
      const { entryFile: _entryFile, profile: _profile, ...expectations } = learnerBody;
      const checksAssignment =
        Object.keys(expectations).length === 0 || files.some((f) => f.is_hidden_test === 1);
      if (checksAssignment && !isGraderProblem(result)) {
        try {
          recordVerificationRun(dbManager, {
            workspaceId: ws.id,
            state,
            userId: Number.parseInt(principal.userId, 10),
            result,
          });
        } catch (err) {
          // Learners get their result even if it cannot be stored for the agent.
          request.log.error({ err, workspaceId: ws.id }, "Storing the check result failed");
        }
      }

      if (isFailedCheck(result)) {
        dbManager.writeTx((db) => countFailedCheck(db, wsId, principal), "grade:failed-check");
      }
      const help = dbManager.read((db) => readWorkspaceHelp(db, wsId, principal));
      // Another file may be open in the editor. Java always checks all files.
      const checkedFile = built.request.engine === "java" ? undefined : built.request.filePath;
      return reply.code(200).send({ ...result, checkedFile, ...help });
    },
  );

  return graderService;
}
