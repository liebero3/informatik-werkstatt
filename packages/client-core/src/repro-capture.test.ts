import { describe, expect, it, vi } from "vitest";
import {
  CreateBugReportRequestSchema,
  Value,
  type CreateBugReportResponse,
  type DiagnosticItem,
  type EnvSummary,
} from "@oide/contracts";
import { AuthClient } from "./auth-client.js";
import {
  REDACTED_EMAIL,
  REDACTED_IP,
  REDACTED_NAME,
  REDACTED_TOKEN,
  scrubPiiText,
} from "./pii-scrubber.js";
import {
  REPRO_MAX_FILES,
  REPRO_MAX_TOTAL_FILE_BYTES,
  ReproCaptureService,
  type ReproSourceFile,
} from "./repro-capture.js";

const SAMPLE_ENV: EnvSummary = {
  zone: "ide",
  moduleKind: "java",
  uiProfile: "sek2",
  deviceKind: "web",
  osFamily: "iPadOS",
  browserFamily: "WebKit",
  viewportWidth: 1024,
  viewportHeight: 768,
  appBuildSha: "abc1234",
};

describe("scrubPiiText", () => {
  it("redacts emails, OIDE/Bearer/JWT tokens, IPv4/IPv6 addresses, and known user names", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfMSJ9.signaturePart123";
    const input = [
      "Contact: max.mustermann@luisen-gym.de",
      "Session: oides_abc1234567890",
      "Beamer: oideb_room42_secret",
      "Agent: oidea2_kid123456789_secretXYZ",
      "Header: Authorization: Bearer supersecret_bearer_token_999",
      `JWT: ${jwt}`,
      "IPv4: 192.168.178.42 and 10.0.0.1",
      "IPv6: 2001:db8::1 and fe80::1ff:fe23:4567:890a",
      "Author: Max Mustermann (m.muster)",
    ].join("\n");

    const scrubbed = scrubPiiText(input, {
      displayName: "Max Mustermann",
      username: "m.muster",
      firstName: "Max",
      lastName: "Mustermann",
    });

    expect(scrubbed).not.toContain("max.mustermann@luisen-gym.de");
    expect(scrubbed).not.toContain("oides_");
    expect(scrubbed).not.toContain("oideb_");
    expect(scrubbed).not.toContain("oidea2_");
    expect(scrubbed).not.toContain("supersecret_bearer_token_999");
    expect(scrubbed).not.toContain(jwt);
    expect(scrubbed).not.toContain("192.168.178.42");
    expect(scrubbed).not.toContain("10.0.0.1");
    expect(scrubbed).not.toContain("2001:db8::1");
    expect(scrubbed).not.toContain("fe80::1ff:fe23:4567:890a");
    expect(scrubbed).not.toContain("Max");
    expect(scrubbed).not.toContain("Mustermann");
    expect(scrubbed).not.toContain("m.muster");

    expect(scrubbed).toContain(REDACTED_EMAIL);
    expect(scrubbed).toContain(REDACTED_TOKEN);
    expect(scrubbed).toContain(REDACTED_IP);
    expect(scrubbed).toContain(REDACTED_NAME);
  });

  it("handles >= 100 KB pathological ReDoS inputs in linear time (< 100 ms)", () => {
    const input1 = "a.".repeat(50_000);
    const input2 = `a@${"a.".repeat(50_000)}!`;

    const start = performance.now();
    const out1 = scrubPiiText(input1);
    const out2 = scrubPiiText(input2);
    const elapsedMs = performance.now() - start;

    expect(out1).toBe(input1);
    expect(out2).toBe(input2);
    expect(elapsedMs).toBeLessThan(100);
  });

  it("enforces Unicode word boundaries and never corrupts code identifiers or [REDACTED_*] placeholders", () => {
    expect(
      scrubPiiText("public List<String> lines;", { firstName: "Li" }),
    ).toBe("public List<String> lines;");

    expect(
      scrubPiiText("Math.max(a, Integer.MAX_VALUE)", { firstName: "Max" }),
    ).toBe("Math.max(a, Integer.MAX_VALUE)");

    expect(
      scrubPiiText("Contact: user@school.de", { firstName: "Ed", lastName: "Email" }),
    ).toBe(`Contact: ${REDACTED_EMAIL}`);

    expect(
      scrubPiiText("Schüler: Max, Li und Müller.", {
        firstName: "Max",
        lastName: "Müller",
        extra: ["Li"],
      }),
    ).toBe(`Schüler: ${REDACTED_NAME}, ${REDACTED_NAME} und ${REDACTED_NAME}.`);
  });
});

describe("ReproCaptureService", () => {
  it("hard-excludes isHiddenTest files, enforces <= 30 files and <= 256 KiB total, scrubs all PII, and passes Value.Check", () => {
    const service = new ReproCaptureService();

    const files: ReproSourceFile[] = [
      {
        path: "HiddenGradingTest.java",
        content: "assertEquals(42, secretGraderAnswer());",
        isHiddenTest: true,
        isActive: true, // Even if marked active, MUST NEVER be included!
      },
      {
        path: "Main.java",
        content:
          "// Max Mustermann max@school.de oides_leak123456 10.20.30.40\npublic class Main {}",
        isActive: true,
      },
    ];

    // Add 35 more files (~10 KiB each = ~350 KiB total > 256 KiB and > 30 files).
    for (let i = 0; i < 35; i += 1) {
      files.push({
        path: `Extra${i}.java`,
        content: `// file ${i}\n` + "a".repeat(10_000),
      });
    }

    const diagnostics: DiagnosticItem[] = [
      {
        id: "d1",
        severity: "error",
        code: "ICE_001",
        messageDe: "Interner Fehler bei Max Mustermann (max@school.de)",
        targetRef: {
          kind: "text_range",
          filePath: "Main.java",
          startLine: 1,
          startCol: 1,
          endLine: 1,
          endCol: 10,
          excerpt: "oides_leak123456",
        },
      },
    ];

    const request = service.buildRequest({
      category: "auto_ice",
      summary: "Crash for Max Mustermann at 192.168.1.5",
      env: SAMPLE_ENV,
      moduleKind: "java",
      files,
      diagnostics,
      stdinLog: "input from max@school.de",
      errorStack: "Error: boom at oides_stack_token_999\n  at Main.java:1",
      prngSeed: 123456,
      knownIdentifiers: {
        displayName: "Max Mustermann",
        firstName: "Max",
        lastName: "Mustermann",
      },
    });

    // Strict TypeBox contract validation!
    expect(Value.Check(CreateBugReportRequestSchema, request)).toBe(true);

    // Hidden test file MUST be excluded.
    expect(
      request.reproBundle.files.some((f) => f.path.includes("HiddenGradingTest")),
    ).toBe(false);

    // <= 30 files AND <= 256 KiB total UTF-8 bytes.
    expect(request.reproBundle.files.length).toBeLessThanOrEqual(REPRO_MAX_FILES);
    const totalBytes = request.reproBundle.files.reduce(
      (sum, f) => sum + new TextEncoder().encode(f.content).byteLength,
      0,
    );
    expect(totalBytes).toBeLessThanOrEqual(REPRO_MAX_TOTAL_FILE_BYTES);

    // Top-priority active file MUST be first.
    expect(request.reproBundle.files[0]?.path).toBe("Main.java");

    // Zero PII anywhere in serialized payload.
    const serialized = JSON.stringify(request);
    expect(serialized).not.toContain("Max Mustermann");
    expect(serialized).not.toContain("max@school.de");
    expect(serialized).not.toContain("oides_");
    expect(serialized).not.toContain("10.20.30.40");
    expect(serialized).not.toContain("192.168.1.5");
  });

  it("enforces anti-nag: max 1 automatic ICE banner per fingerprint per session", () => {
    const service = new ReproCaptureService();

    expect(service.shouldShowAutoIceBanner("ice:fp:1")).toBe(true);
    expect(service.claimAutoIceBanner("ice:fp:1")).toBe(true);
    expect(service.shouldShowAutoIceBanner("ice:fp:1")).toBe(false);
    expect(service.claimAutoIceBanner("ice:fp:1")).toBe(false);

    // Different fingerprint is still allowed once.
    expect(service.claimAutoIceBanner("ice:fp:2")).toBe(true);
    expect(service.claimAutoIceBanner("ice:fp:2")).toBe(false);

    service.resetAntiNag();
    expect(service.shouldShowAutoIceBanner("ice:fp:1")).toBe(true);
  });

  it("submits validated bug reports and supports 5-second undo without leaking undoToken in URL", async () => {
    const serverResponse: CreateBugReportResponse = {
      publicId: "BR-2026-0042",
      clusterId: "clu_1",
      quarantineState: "none",
      undoToken: "undo_secret_token_xyz",
      undoExpiresAt: "2026-12-12T10:00:05Z",
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(serverResponse), { status: 201 }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const authClient = new AuthClient({
      initialAccessToken: "oides_bug_reporter_123456",
    });

    const service = new ReproCaptureService({
      baseUrl: "https://ide.example.test",
      authClient,
      fetch: fetchMock,
    });

    const req = service.buildRequest({
      category: "compiler_wrong",
      env: SAMPLE_ENV,
      moduleKind: "java",
      files: [{ path: "A.java", content: "class A {}" }],
      diagnostics: [],
    });

    const created = await service.submitReport(req);
    expect(created.publicId).toBe("BR-2026-0042");

    await service.undoReport(created.publicId, created.undoToken);

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://ide.example.test/api/v2/bug-reports",
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://ide.example.test/api/v2/bug-reports/BR-2026-0042/undo",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({
          "X-Oide-Undo-Token": "undo_secret_token_xyz",
        }),
      }),
    );
  });

  it("still sends and undoes a report after another tab signed in again", async () => {
    let csrfToken = "first";
    const authClient = new AuthClient({
      fetch: async () => Response.json({ principal: { userId: "usr_42" }, csrfToken }),
    });
    await authClient.fetchMe();
    const sentTokens: Array<string | null> = [];
    const service = new ReproCaptureService({
      authClient,
      fetch: async (_url, init) => {
        const token = new Headers(init?.headers).get("X-CSRF-Token");
        sentTokens.push(token);
        return token === csrfToken
          ? Response.json({ publicId: "BR-2026-0042" })
          : new Response(null, { status: 403 });
      },
    });
    const request = service.buildRequest({
      category: "compiler_wrong",
      env: SAMPLE_ENV,
      moduleKind: "java",
      files: [{ path: "A.java", content: "class A {}" }],
      diagnostics: [],
    });

    csrfToken = "second";
    await service.submitReport(request);
    csrfToken = "third";
    await service.undoReport("BR-2026-0042", "undo_secret_token_xyz");
    expect(sentTokens).toEqual(["first", "second", "second", "third"]);
  });

  it("deep-scrubs stageRepro.anchors[].file and blockId before validation", () => {
    const service = new ReproCaptureService();

    const request = service.buildRequest({
      category: "runtime_bug",
      env: SAMPLE_ENV,
      moduleKind: "java",
      files: [{ path: "Main.java", content: "class Main {}" }],
      diagnostics: [],
      stageRepro: {
        schemaVersion: 1,
        mode: 1,
        prngSeed: 42,
        inputs: [],
        finalSeq: 10,
        anchors: [
          {
            sourceId: 0,
            file: "MaxMustermann_max@school.de.java",
            line: 12,
            blockId: "blk_Max_oides_secret123456",
          },
        ],
      },
      knownIdentifiers: {
        firstName: "Max",
        lastName: "Mustermann",
      },
    });

    expect(Value.Check(CreateBugReportRequestSchema, request)).toBe(true);
    const anchor = request.reproBundle.stageRepro?.anchors?.[0];
    expect(anchor?.file).not.toContain("MaxMustermann");
    expect(anchor?.file).not.toContain("max@school.de");
    expect(anchor?.blockId).not.toContain("oides_");
  });
});
