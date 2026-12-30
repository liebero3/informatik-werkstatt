import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import {
  AgentKeyProfileSchema,
  AgentMeResponseSchema,
  AgentScopeSchema,
} from "./agent.js";
import {
  EmbedFrameToHostMessageSchema,
  EmbedHostToFrameMessageSchema,
} from "./embed-protocol.js";
import {
  AppAttestEventKindSchema,
  NativeDiagnosticsSchema,
  NativeEnvironmentSchema,
  type NativeSaveAckEvent,
  type OideNativeBridgeV1,
} from "./native-bridge.js";
import {
  OideCourseYamlV1Schema,
  OideTaskYamlV1Schema,
  validateContinueFromDag,
  validateOideCourseInvariants,
  validateOideTaskInvariants,
  type OideCourseYamlV1,
  type OideTaskYamlV1,
} from "./oide-yaml.js";
import {
  ExecutionFrameDeltaSchema,
  GraderRequestSchema,
  GraderResultSchema,
  PointerIncidentKindSchema,
  PointerIncidentSchema,
  RuntimeRunRequestSchema,
  RuntimeRunResultSchema,
  TraceFrameSchema,
} from "./runtime-ports.js";
import {
  InputSnapshotSchema,
  SourceAnchorSchema,
  StageMode,
  StageOpCode,
  StageReproBundleSchema,
  type CommandBatchPacket,
} from "./stage-protocol.js";

const VALID_TS = "2026-12-12T08:15:30Z";
const VALID_SHA256 = "b".repeat(64);

describe("@oide/contracts stage-protocol", () => {
  it("defines StageMode and StageOpCode constants and validates stage schemas", () => {
    expect(StageMode.Turtle).toBe(1);
    expect(StageMode.GridWorld).toBe(2);
    expect(StageMode.SpriteStage).toBe(3);
    expect(StageMode.PixelCanvas).toBe(4);
    expect(StageMode.Plot).toBe(5);

    expect(StageOpCode.InitStage).toBe(0x01);
    expect(StageOpCode.TurtleMove).toBe(0x11);
    expect(StageOpCode.GridCollision).toBe(0x26);
    expect(StageOpCode.SpriteFrameBatch).toBe(0x30);
    expect(StageOpCode.RasterBlit).toBe(0x42);

    const anchor = { sourceId: 1, file: "program.blocks.json", line: 0, blockId: "blk_1" };
    expect(Value.Check(SourceAnchorSchema, anchor)).toBe(true);
    expect(Value.Check(SourceAnchorSchema, { sourceId: -1, file: "a.py", line: 1 })).toBe(false);

    const input = {
      tick: 12,
      axisX: 1,
      axisY: -0.5,
      keysDown: ["ArrowRight"],
      keysPressed: ["Space"],
    };
    expect(Value.Check(InputSnapshotSchema, input)).toBe(true);
    expect(Value.Check(InputSnapshotSchema, { ...input, axisX: 2 })).toBe(false);

    expect(
      Value.Check(StageReproBundleSchema, {
        schemaVersion: 1,
        mode: StageMode.SpriteStage,
        prngSeed: 123456,
        inputs: [input],
        finalSeq: 90,
        anchors: [anchor],
      }),
    ).toBe(true);

    // Verify transferable binary packet interface ergonomics
    const packet: CommandBatchPacket = {
      kind: "stage:batch",
      runId: 1,
      mode: StageMode.Turtle,
      startSeq: 0,
      endSeq: 1,
      ops: new Int32Array([StageOpCode.TurtleMove, 0, 1, 0]),
      floats: new Float32Array([0, 0, 100, 0]),
      strings: [],
      anchors: [anchor],
      usedInputsMask: 0,
    };
    expect(packet.ops[0]).toBe(StageOpCode.TurtleMove);
  });
});

describe("@oide/contracts runtime-ports", () => {
  it("validates all eight PointerIncidentKind values, trace frames, runtime, and grader payloads", () => {
    for (const kind of [
      "ORPHANED_SUBCHAIN",
      "DESTRUCTIVE_TRAVERSAL",
      "NULL_DEREF_IMMINENT",
      "ALIASING_MUTATION",
      "CYCLE_DETECTED",
      "DANGLING_TAIL_OR_HEAD",
      "STRING_IDENTITY_TRAP",
      "ARRAY_OOB",
    ]) {
      expect(Value.Check(PointerIncidentKindSchema, kind)).toBe(true);
    }
    expect(Value.Check(PointerIncidentKindSchema, "STACK_OVERFLOW")).toBe(false);

    const incident = {
      kind: "NULL_DEREF_IMMINENT",
      stepIndex: 14,
      messageDe: "Zugriff auf null-Referenz steht unmittelbar bevor.",
      hintDe: "Prüfe vorher mit isEmpty().",
    };
    expect(Value.Check(PointerIncidentSchema, incident)).toBe(true);

    const targetRef = {
      kind: "text_range",
      filePath: "Main.java",
      startLine: 12,
      startCol: 1,
      endLine: 12,
      endCol: 20,
    };

    expect(
      Value.Check(TraceFrameSchema, {
        stepIndex: 14,
        targetRef,
        callStack: [{ functionName: "main", locals: { n: 5 } }],
        stageSeq: 3,
        incidents: [incident],
      }),
    ).toBe(true);

    expect(
      Value.Check(ExecutionFrameDeltaSchema, {
        stepIndex: 64,
        isKeyframe: true,
        targetRef,
        changedLocals: { n: 6 },
      }),
    ).toBe(true);

    expect(
      Value.Check(RuntimeRunRequestSchema, {
        runId: "run_1",
        moduleKind: "python",
        files: [{ path: "main.py", content: "print('hi')" }],
        timeoutMs: 3000,
        enableTrace: true,
      }),
    ).toBe(true);

    expect(
      Value.Check(RuntimeRunResultSchema, {
        runId: "run_1",
        status: "ok",
        stdout: "hi\n",
        stderr: "",
        durationMs: 12.5,
        diagnostics: [],
      }),
    ).toBe(true);

    expect(
      Value.Check(GraderRequestSchema, {
        moduleKind: "java",
        submissionFiles: [{ path: "Main.java", content: "class Main {}" }],
        testFiles: [{ path: "MainTest.java", content: "class MainTest {}" }],
        includeHidden: true,
      }),
    ).toBe(true);

    expect(
      Value.Check(GraderResultSchema, {
        passed: true,
        score: 1,
        durationMs: 45,
        diagnostics: [],
        testCases: [{ name: "testFifo", tier: "basis", passed: true, durationMs: 12 }],
      }),
    ).toBe(true);
    expect(
      Value.Check(GraderResultSchema, {
        passed: true,
        score: 1.5,
        durationMs: 45,
        diagnostics: [],
        testCases: [],
      }),
    ).toBe(false);
  });
});

describe("@oide/contracts oide-yaml", () => {
  const baseTask: OideTaskYamlV1 = {
    apiVersion: "oide.dev/v1",
    kind: "Task",
    slug: "q1-lds/b2-queue/warteschlange-drucker",
    title: "Drucker-Warteschlange (FIFO)",
    module: "java",
    visibility: "department",
    materialScope: "oer",
    license: "CC-BY-SA-4.0",
    pedagogy: {
      layer: "core",
      competencies: ["KLP-Q1-DS-02"],
      estimatedMinutes: 25,
      preset: "practice",
    },
    runtime: {
      java: {
        profile: "nrw-abi-2028",
        libraries: ["nrw-linear"],
        mainClass: "DruckerWarteschlange",
        autoSemicolons: false,
      },
    },
    files: {
      statement: "AUFGABE.md",
      starterDir: "starter/",
      solutionDir: "solution/",
      lockedRegions: { mode: "markers" },
    },
    testing: {
      runner: "junit5",
      timeoutMs: 3000,
      tiers: [
        { name: "basis", dir: "tests/basis/", visibleToStudents: true, weight: 0.5 },
        { name: "hidden", dir: "tests/hidden/", visibleToStudents: false, weight: 0.5 },
      ],
    },
    embed: { publish: false },
  };

  it("validates OideTaskYamlV1Schema and OideCourseYamlV1Schema", () => {
    expect(Value.Check(OideTaskYamlV1Schema, baseTask)).toBe(true);
    expect(
      Value.Check(OideTaskYamlV1Schema, { ...baseTask, apiVersion: "oide.dev/v2" }),
    ).toBe(false);

    const course = {
      apiVersion: "oide.dev/v1",
      kind: "Course",
      namespace: "q1-lds",
      slug: "2026-27/if-q1-gk1",
      title: "Q1 Informatik: Lineare Datenstrukturen",
      schoolYear: "2026/27",
      gradeBand: "sek2",
      databases: [
        {
          slug: "arztpraxis-db",
          sqlSeed: "./db/arztpraxis.sql",
          checkSqlSeed: "./db/arztpraxis.pruef.sql",
          embedPublic: true,
        },
      ],
      blocks: [
        {
          slug: "block-02-queue",
          title: "Block 2: Warteschlangen (Queue)",
          tasks: [
            { path: "./blocks/02-queue/einstieg" },
            {
              path: "./blocks/02-queue/warteschlange-drucker",
              continueFromSlug: "q1-lds/b2-queue/einstieg",
            },
          ],
        },
      ],
      docks: {
        standalone: { oidcGroup: "/IFGK1Q126", mode: "full" },
        moodle: { ltiVersion: "1.3", openExamsInNewWindow: true },
      },
    };
    expect(Value.Check(OideCourseYamlV1Schema, course)).toBe(true);
    expect(Value.Check(OideCourseYamlV1Schema, { ...course, gradeBand: "uni" })).toBe(false);
    expect(
      Value.Check(OideCourseYamlV1Schema, {
        ...course,
        docks: { standalone: { mode: "companion" } },
      }),
    ).toBe(true);
    expect(
      Value.Check(OideCourseYamlV1Schema, {
        ...course,
        docks: { standalone: { mode: "hidden" } },
      }),
    ).toBe(true);
    expect(
      Value.Check(OideCourseYamlV1Schema, {
        ...course,
        docks: { standalone: { mode: "readonly" } },
      }),
    ).toBe(false);

    // Slug pattern enforcement on databases[].slug, blocks[].slug, and runtime.sql.databaseSlug
    expect(
      Value.Check(OideCourseYamlV1Schema, {
        ...course,
        databases: [{ slug: "Invalid_Slug!", sqlSeed: "./db/a.sql" }],
      }),
    ).toBe(false);
    expect(
      Value.Check(OideCourseYamlV1Schema, {
        ...course,
        blocks: [{ slug: "bad/slash", title: "Bad", tasks: [] }],
      }),
    ).toBe(false);
    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        module: "sql",
        runtime: { sql: { databaseSlug: "q1-db/instahub" } },
      }),
    ).toBe(true);
    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        module: "sql",
        runtime: { sql: { databaseSlug: "arztpraxis-db" } },
      }),
    ).toBe(true);
    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        module: "sql",
        runtime: { sql: { databaseSlug: "Invalid DB" } },
      }),
    ).toBe(false);

    // Extended runtime.blocks policy schema (#152 M3)
    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        module: "blocks",
        runtime: {
          blocks: {
            toolboxProfile: "grid-sensors",
            maxBlocks: 10,
            allowedBlocks: ["grid_move", "grid_turn_left", "repeat"],
            allowedOperators: ["not", "and"],
            allowVariables: false,
            allowProcedures: "simple",
            blockQuotas: { grid_move: 2, repeat: 1 },
            allowExtraBlocksToggle: true,
          },
        },
      }),
    ).toBe(true);
    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        module: "blocks",
        runtime: {
          blocks: {
            allowProcedures: "recursive",
          },
        },
      }),
    ).toBe(false);
    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        module: "blocks",
        runtime: {
          blocks: {
            toolboxProfile: "turtel-basic",
          },
        },
      }),
    ).toBe(false);
    expect(
      Value.Check(OideTaskYamlV1Schema, {
        ...baseTask,
        module: "blocks",
        runtime: {
          blocks: {
            blockQuotas: { grid_move: -1 },
          },
        },
      }),
    ).toBe(false);
  });

  it("enforces validateOideTaskInvariants safety and OER license rules", () => {
    expect(validateOideTaskInvariants(baseTask)).toEqual([]);

    const missingLicense: OideTaskYamlV1 = {
      ...baseTask,
      materialScope: "oer",
      license: "   ",
    };
    expect(validateOideTaskInvariants(missingLicense).map((v) => v.code)).toContain(
      "OER_LICENSE_REQUIRED",
    );

    const examVaultPublished: OideTaskYamlV1 = {
      ...baseTask,
      visibility: "exam_vault",
      pedagogy: { ...baseTask.pedagogy, layer: "exam", preset: "exam" },
      exam: { mode: "exam", durationMinutes: 45 },
      embed: { publish: true },
    };
    const codes = validateOideTaskInvariants(examVaultPublished).map((v) => v.code);
    expect(codes).toContain("EMBED_PUBLISH_FORBIDDEN_IN_EXAM_VAULT");
    expect(codes).toContain("EMBED_PUBLISH_FORBIDDEN_IN_EXAM_LAYER");
    expect(codes).toContain("EMBED_PUBLISH_FORBIDDEN_IN_EXAM_PRESET");
    expect(codes).toContain("EMBED_PUBLISH_FORBIDDEN_WITH_EXAM_CONFIG");

    const publicExamByPreset: OideTaskYamlV1 = {
      ...baseTask,
      visibility: "embed_public",
      pedagogy: { ...baseTask.pedagogy, preset: "exam" },
      embed: { publish: false },
    };
    expect(validateOideTaskInvariants(publicExamByPreset).map((v) => v.code)).toContain(
      "EXAM_PUBLIC_VISIBILITY_FORBIDDEN",
    );

    const publicExamByBlock: OideTaskYamlV1 = {
      ...baseTask,
      visibility: "embed_public",
      exam: { mode: "test", durationMinutes: 10 },
      embed: { publish: false },
    };
    expect(validateOideTaskInvariants(publicExamByBlock).map((v) => v.code)).toContain(
      "EXAM_PUBLIC_VISIBILITY_FORBIDDEN",
    );

    const publicUrhg60a: OideTaskYamlV1 = {
      ...baseTask,
      visibility: "embed_public",
      materialScope: "urhg_60a",
      embed: { publish: false },
    };
    expect(validateOideTaskInvariants(publicUrhg60a).map((v) => v.code)).toContain(
      "URHG_60A_PUBLIC_VISIBILITY_FORBIDDEN",
    );
  });

  it("validates course uniqueness and continueFromSlug DAG invariants", () => {
    expect(
      validateContinueFromDag([
        { taskSlug: "q1/b1/t1" },
        { taskSlug: "q1/b1/t2", continueFromSlug: "q1/b1/t1" },
        { taskSlug: "q1/b1/t3", continueFromSlug: "q1/b1/t2" },
      ]),
    ).toEqual([]);

    expect(
      validateContinueFromDag([
        { taskSlug: "q1/b1/t1", continueFromSlug: "q1/b1/t1" },
      ]).map((v) => v.code),
    ).toEqual(["CONTINUE_FROM_SELF_REFERENCE"]);

    expect(
      validateContinueFromDag([
        { taskSlug: "q1/b1/t1", continueFromSlug: "q1/b1/t3" },
        { taskSlug: "q1/b1/t2", continueFromSlug: "q1/b1/t1" },
        { taskSlug: "q1/b1/t3", continueFromSlug: "q1/b1/t2" },
      ]).map((v) => v.code),
    ).toEqual(["CONTINUE_FROM_CYCLE"]);

    const invalidCourse: OideCourseYamlV1 = {
      apiVersion: "oide.dev/v1",
      kind: "Course",
      namespace: "q1-lds",
      slug: "2026-27/if-q1-gk1",
      title: "Q1 Informatik",
      schoolYear: "2026/27",
      gradeBand: "sek2",
      databases: [
        { slug: "db-a", sqlSeed: "./db/a.sql" },
        { slug: "db-a", sqlSeed: "./db/a2.sql" },
      ],
      blocks: [
        {
          slug: "block-01",
          title: "Block 1",
          tasks: [
            { path: "./t1", continueFromSlug: "q1/b1/t2" },
            { path: "./t2", continueFromSlug: "q1/b1/t1" },
          ],
        },
        {
          slug: "block-01",
          title: "Block 1 Duplicate",
          tasks: [{ path: "./t1" }],
        },
      ],
    };

    const slugMap = new Map<string, string>([
      ["./t1", "q1/b1/t1"],
      ["./t2", "q1/b1/t2"],
    ]);
    const courseViolationCodes = validateOideCourseInvariants(invalidCourse, slugMap).map(
      (v) => v.code,
    );
    expect(courseViolationCodes).toContain("DUPLICATE_DATABASE_SLUG");
    expect(courseViolationCodes).toContain("DUPLICATE_BLOCK_SLUG");
    expect(courseViolationCodes).toContain("DUPLICATE_TASK_PATH");
    expect(courseViolationCodes).toContain("CONTINUE_FROM_CYCLE");
  });
});

describe("@oide/contracts native-bridge, embed-protocol, and agent", () => {
  it("validates NativeBridgeV1 schemas", () => {
    for (const kind of [
      "exam.lock_entered",
      "exam.part_switched",
      "exam.lock_interrupted",
      "exam.submitted_and_unlocked",
    ]) {
      expect(Value.Check(AppAttestEventKindSchema, kind)).toBe(true);
    }
    expect(Value.Check(AppAttestEventKindSchema, "exam.heartbeat")).toBe(false);

    expect(
      Value.Check(NativeDiagnosticsSchema, {
        appVersion: "1.0.0",
        osVersion: "18.2",
        deviceModelClass: "iPad14,3",
        hasHardwareKeyboard: true,
        lockMechanism: "asam",
        memoryPressure: "normal",
        pendingOfflineSaves: 0,
      }),
    ).toBe(true);

    expect(
      Value.Check(NativeEnvironmentSchema, {
        bridgeVersion: 1,
        platform: "ipados",
        appVersion: "1.0.0",
        osVersion: "18.2",
        deviceMode: "shared_cart",
        sharedDevice: true,
        aacAvailable: true,
        asamFallbackEnabled: true,
        appAttestSupported: true,
      }),
    ).toBe(true);

    // Compile-time check for NativeSaveAckEvent.outcome & OideNativeBridgeV1.protocolVersion
    const ack: NativeSaveAckEvent = {
      workspaceId: "ws_1",
      fileId: "f_1",
      outcome: "saved",
      version: 3,
      savedAt: VALID_TS,
      clientSessionId: "sess_1",
      clientSeq: 4,
      contentSha256: VALID_SHA256,
      showcaseOptOut: false,
    };
    const bridgeVersionCheck: OideNativeBridgeV1["protocolVersion"] = 1;
    expect(ack.outcome).toBe("saved");
    expect(ack.clientSeq).toBe(4);
    expect(bridgeVersionCheck).toBe(1);
  });

  it("validates all EmbedProtocolV1 host-to-frame and frame-to-host messages", () => {
    const hostMessages = [
      { type: "oide:set-theme", protocolVersion: 1, theme: "hc-dark" },
      {
        type: "oide:set-files",
        protocolVersion: 1,
        files: [{ path: "Main.java", content: "class Main {}" }],
      },
      { type: "oide:run", protocolVersion: 1, stdin: "42\n" },
      { type: "oide:run-tests", protocolVersion: 1 },
      { type: "oide:request-snapshot", protocolVersion: 1 },
    ];
    for (const msg of hostMessages) {
      expect(Value.Check(EmbedHostToFrameMessageSchema, msg), msg.type).toBe(true);
    }
    expect(
      Value.Check(EmbedHostToFrameMessageSchema, { type: "oide:ready", protocolVersion: 1 }),
    ).toBe(false);

    const frameMessages = [
      { type: "oide:ready", protocolVersion: 1, moduleKind: "java" },
      { type: "oide:resize", protocolVersion: 1, heightPx: 480 },
      { type: "oide:state-changed", protocolVersion: 1, dirty: true, contentSha256: VALID_SHA256 },
      {
        type: "oide:run-complete",
        protocolVersion: 1,
        status: "ok",
        stdout: "done",
        stderr: "",
        diagnosticCount: 0,
      },
      {
        type: "oide:tests-complete",
        protocolVersion: 1,
        passed: true,
        passedCount: 4,
        totalCount: 4,
      },
      {
        type: "oide:export-snapshot",
        protocolVersion: 1,
        moduleKind: "sql",
        files: [{ path: "query.sql", content: "SELECT 1;" }],
        hashPayload: "v1.abc123",
      },
    ];
    for (const msg of frameMessages) {
      expect(Value.Check(EmbedFrameToHostMessageSchema, msg), msg.type).toBe(true);
    }
    expect(
      Value.Check(EmbedFrameToHostMessageSchema, {
        type: "oide:resize",
        protocolVersion: 1,
        heightPx: -10,
      }),
    ).toBe(false);
  });

  it("validates all twelve AgentV2 scopes, profiles, and AgentMeResponse", () => {
    const allScopes = [
      "submissions:read",
      "submissions:solutions",
      "hints:draft",
      "hints:publish",
      "plenum:draft",
      "templates:read",
      "templates:sync",
      "bugs:read",
      "bugs:triage",
      "bugs:verify",
      "analytics:read",
      "events:stream",
    ];
    expect(allScopes).toHaveLength(12);
    for (const scope of allScopes) {
      expect(Value.Check(AgentScopeSchema, scope), scope).toBe(true);
    }
    expect(Value.Check(AgentScopeSchema, "exams:read")).toBe(false);

    for (const profile of ["interactive-mcp", "nightly-daemon", "gitops-ci", "bug-triage"]) {
      expect(Value.Check(AgentKeyProfileSchema, profile)).toBe(true);
    }
    expect(Value.Check(AgentKeyProfileSchema, "root")).toBe(false);

    expect(
      Value.Check(AgentMeResponseSchema, {
        keyId: "kid_1234567890ab",
        name: "m5-nightly-prep",
        profile: "nightly-daemon",
        scopes: ["submissions:read", "hints:draft", "plenum:draft", "events:stream"],
        schoolId: "sch_luisen",
        expiresAt: VALID_TS,
        protocolVersion: 1,
      }),
    ).toBe(true);
  });
});
