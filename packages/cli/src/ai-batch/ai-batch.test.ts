import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  AgentHintInputSchema,
  CreatePlenumDraftRequestSchema,
  Value,
  type AgentHintInput,
  type AgentSubmission,
  type CreatePlenumDraftRequest,
} from "@oide/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../bin.js";
import { formatReport } from "./command.js";
import { runAiBatch, type AiBatchOptions } from "./runner.js";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const STARTER = "class Queue {\n  // TODO\n}\n";
/** Must never be found outside of the prompts. */
const SECRET_IDENTIFIER = "geheimerZaehler";

async function readJson(request: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of request) {
    text += String(chunk);
  }
  return text === "" ? undefined : JSON.parse(text);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

async function listen(
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    handler(request, response).catch((err: unknown) => {
      sendJson(response, 500, { message: String(err) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const fileOf = (name: string, content: string): AgentSubmission["files"][number] => ({
  path: { untrusted: name },
  content: { untrusted: content },
  readOnly: false,
  redacted: false,
  sha256: sha256(content),
  updatedAt: "2026-12-01T10:00:00.000Z",
});

interface StoredHint {
  readonly id: number;
  hint: AgentHintInput;
  isHandled: boolean;
}

/** The Agent-API as the backend answers it, for one assignment. */
class FakeWerkstatt {
  scopes = ["submissions:read", "hints:draft", "plenum:draft"];
  taskRevision = "r1";
  readonly submissions: AgentSubmission[] = [];
  readonly hints = new Map<string, StoredHint>();
  readonly acks = new Map<string, string>();
  readonly plenumDrafts = new Map<string, CreatePlenumDraftRequest>();
  /** Keys of plenum drafts the teacher uses. */
  readonly usedPlenumDrafts = new Set<string>();
  readonly showcaseOptOuts = new Set<string>();
  readonly aiOptOuts = new Set<string>();
  withdrawnBeforePlenum: { readonly submissionId: string; readonly code: string } | undefined;
  courses = ["2026/q1"];
  readonly requests: string[] = [];
  /** Turned down before anything else happens. */
  failures: number[] = [];
  failureMessage = "Neustart";

  add(id: string, code: string, extra: Partial<AgentSubmission> = {}): void {
    const submission: AgentSubmission = {
      submissionId: `sub_${id}`,
      moduleKind: "java",
      contentRevision: sha256(`${id}${code}`),
      updatedAt: "2026-12-01T10:00:00.000Z",
      showcaseOptOut: false,
      unchangedFromStarter: code === STARTER,
      pending: true,
      latestCheck: null,
      placeholderLabels: ["Person", "Nachname"],
      files: [fileOf("Queue.java", code)],
      ...extra,
    };
    const index = this.submissions.findIndex((s) => s.submissionId === submission.submissionId);
    this.submissions.splice(index === -1 ? this.submissions.length : index, 1, submission);
  }

  readonly handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url!, "http://localhost");
    const route = `${request.method} ${decodeURIComponent(url.pathname).replace("/api/v2/agent", "")}`;
    const body = await readJson(request);
    this.requests.push(route);
    const failure = this.failures.shift();
    if (failure !== undefined) {
      return sendJson(response, failure, { code: "unavailable", message: this.failureMessage });
    }
    if (request.headers.authorization !== "Bearer oidea2_agentkey") {
      return sendJson(response, 401, { code: "unauthorized", message: "Unauthorized" });
    }
    switch (route) {
      case "GET /me":
        return sendJson(response, 200, {
          keyId: "kid",
          name: "nachtlauf",
          profile: "nightly-daemon",
          scopes: this.scopes,
          schoolId: "1",
          expiresAt: "2027-01-01T00:00:00.000Z",
          protocolVersion: 1,
        });
      case "GET /assignments": {
        // One per page.
        const index = Number(url.searchParams.get("cursor") ?? 0);
        return sendJson(response, 200, {
          assignments: [{ slug: "q1/schlange", courseSlug: this.courses[index] }],
          nextCursor: index + 1 < this.courses.length ? String(index + 1) : null,
        });
      }
      case "GET /assignments/q1/schlange/context":
        if (this.courses.length > 1 && !url.searchParams.has("courseSlug")) {
          return sendJson(response, 409, {
            code: "ambiguous_assignment",
            message: "Several courses have this assignment; add courseSlug",
          });
        }
        return sendJson(response, 200, {
          assignmentId: "7",
          courseSlug: "2026/q1",
          slug: "q1/schlange",
          title: "Warteschlange",
          moduleKind: "java",
          visibility: "visible",
          dueAt: null,
          instructionsMarkdown: "Implementiere size().",
          starterFiles: [
            { path: "Queue.java", content: STARTER, readOnly: false, sha256: sha256(STARTER) },
          ],
          hasHiddenTests: false,
          revision: this.taskRevision,
        });
      case "GET /assignments/7/submissions": {
        // Pages of 40, like a server with large files.
        const start = Number(url.searchParams.get("cursor") ?? 0);
        const listed = this.submissions.filter((s) => !this.aiOptOuts.has(s.submissionId));
        const page = listed.slice(start, start + 40);
        return sendJson(response, 200, {
          submissions: page.map((submission) => ({
            ...submission,
            pending: this.acks.get(submission.submissionId) !== submission.contentRevision,
          })),
          omittedByAiOptOut: this.submissions.length - listed.length,
          nextCursor: start + 40 < listed.length ? String(start + 40) : null,
        });
      }
      case "GET /assignments/7/hints":
        return sendJson(response, 200, {
          assignmentId: "7",
          hints: [...this.hints.values()].map(({ hint, isHandled }) => ({
            submissionId: hint.submissionId,
            idempotencyKey: hint.idempotencyKey,
            visibility: isHandled ? "student_visible" : "draft",
            status: "open",
          })),
        });
      case "POST /assignments/7/hints": {
        const { hints } = body as { hints: AgentHintInput[] };
        const results = hints.map((hint, index) => ({ index, ...this.#storeHint(hint) }));
        const allRejected = results.every((result) => result.status === "rejected");
        return sendJson(response, allRejected ? 422 : 201, { results });
      }
      case "POST /assignments/7/acks": {
        const { acks } = body as { acks: { submissionId: string; contentRevision: string }[] };
        const [ack] = acks;
        if (this.aiOptOuts.has(ack!.submissionId)) {
          return sendJson(response, 422, {
            results: [{ status: "rejected", code: "ai_opt_out_enforced", message: "opt-out" }],
          });
        }
        this.acks.set(ack!.submissionId, ack!.contentRevision);
        const current = this.#find(ack!.submissionId)?.contentRevision;
        return sendJson(response, 200, {
          results: [{ status: "acknowledged", isCurrent: current === ack!.contentRevision }],
        });
      }
      case "POST /assignments/7/plenum-drafts": {
        if (!Value.Check(CreatePlenumDraftRequestSchema, body)) {
          return sendJson(response, 400, { code: "validation_error", message: "invalid" });
        }
        const named = body.clusters?.flatMap((cluster) => cluster.submissionIds) ?? [];
        if (named.includes(this.withdrawnBeforePlenum?.submissionId ?? "")) {
          return sendJson(response, 403, { ...this.withdrawnBeforePlenum, message: "withdrawn" });
        }
        const optedOut = named.find((id) => this.showcaseOptOuts.has(id));
        if (optedOut !== undefined) {
          return sendJson(response, 403, {
            code: "opt_out_enforced",
            message: "opt-out",
            submissionId: optedOut,
          });
        }
        if (this.usedPlenumDrafts.has(body.idempotencyKey!)) {
          return sendJson(response, 409, { code: "already_handled", message: "used" });
        }
        this.plenumDrafts.set(body.idempotencyKey!, body);
        return sendJson(response, 201, {});
      }
      default:
        return sendJson(response, 404, { code: "not_found", message: "Not found" });
    }
  };

  #find(submissionId: string): AgentSubmission | undefined {
    return this.submissions.find((submission) => submission.submissionId === submissionId);
  }

  #storeHint(hint: AgentHintInput) {
    const reject = (code: string) => ({ status: "rejected" as const, code, message: code });
    if (!Value.Check(AgentHintInputSchema, hint)) {
      return reject("invalid_hint");
    }
    if (this.aiOptOuts.has(hint.submissionId)) {
      return reject("ai_opt_out_enforced");
    }
    const key = `${hint.submissionId} ${hint.idempotencyKey}`;
    const stored = this.hints.get(key);
    if (stored !== undefined && JSON.stringify(stored.hint) === JSON.stringify(hint)) {
      return { status: "duplicate" as const, issueId: String(stored.id) };
    }
    const file = this.#find(hint.submissionId)?.files[0];
    if (file === undefined) {
      return reject("not_found");
    }
    if (hint.targetRef.kind === "text_range") {
      if (hint.baseSha256 !== file.sha256) {
        return reject("stale");
      }
      if (hint.targetRef.endLine > file.content.untrusted.split("\n").length) {
        return reject("line_out_of_range");
      }
    }
    if (stored?.isHandled === true) {
      return reject("already_handled");
    }
    const id = stored?.id ?? this.hints.size + 1;
    this.hints.set(key, { id, hint, isHandled: false });
    return { status: stored === undefined ? ("created" as const) : ("replaced" as const) };
  }
}

interface LlmRequest {
  readonly model: string;
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly max_tokens: number;
  readonly response_format: { readonly type: string; readonly json_schema: { readonly name: string } };
}

type LlmReply =
  | { readonly content: string; readonly finishReason?: string; readonly isWhole?: boolean }
  | { readonly status: number; readonly body: unknown; readonly headers?: Record<string, string> }
  | "hang"
  | "reset";

const hint = (extra: Record<string, unknown> = {}) => ({
  file: 1,
  startLine: 2,
  endLine: 2,
  category: "error",
  mistake: "Größe wird nicht gezählt",
  title: "size() stimmt nicht",
  body: "Überlege, wann sich die Größe ändert.",
  ...extra,
});
const answerOf = (...hints: unknown[]): LlmReply => ({ content: JSON.stringify({ hints }) });
const PLENUM: LlmReply = {
  content: JSON.stringify({ summary: "Viele zählen nicht mit.", guideQuestion: "Wer zählt?" }),
};

class FakeLlm {
  readonly requests: LlmRequest[] = [];
  running = 0;
  maxRunning = 0;
  delayMs = 0;
  models = ["modell-a"];
  /** Answers to questions about submissions; the last one stays. */
  replies: ((request: LlmRequest) => LlmReply)[] = [() => answerOf(hint())];
  plenumReply: LlmReply = PLENUM;
  apiKey: string | undefined;

  readonly handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const body = (await readJson(request)) as LlmRequest;
    if (this.apiKey !== undefined && request.headers.authorization !== `Bearer ${this.apiKey}`) {
      return sendJson(response, 401, { error: { message: `bad key ${request.headers.authorization}` } });
    }
    if (request.url === "/v1/models") {
      return sendJson(response, 200, { data: this.models.map((id) => ({ id })) });
    }
    if (request.url !== "/v1/chat/completions") {
      return sendJson(response, 404, { error: "unknown route" });
    }
    this.requests.push(body);
    this.running += 1;
    this.maxRunning = Math.max(this.maxRunning, this.running);
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    this.running -= 1;
    const isPlenum = body.response_format.json_schema.name === "plenum";
    const next = this.replies.length > 1 && !isPlenum ? this.replies.shift()! : this.replies[0]!;
    const reply = isPlenum ? this.plenumReply : next(body);
    if (reply === "hang") {
      return;
    }
    if (reply === "reset") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write('data: {"choices":[{"delta":{"content":"{\\"hin"}}]}\n\n');
      setTimeout(() => request.socket.destroy(), 5);
      return;
    }
    if ("status" in reply) {
      response.writeHead(reply.status, { "Content-Type": "application/json", ...reply.headers });
      response.end(JSON.stringify(reply.body));
      return;
    }
    if (reply.isWhole === true) {
      return sendJson(response, 200, {
        choices: [{ message: { content: reply.content }, finish_reason: "stop" }],
      });
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    // In pieces that split words and UTF-8 characters.
    const events = [
      { delta: { role: "assistant", content: "" }, finish_reason: null },
      { delta: { content: reply.content.slice(0, 20) }, finish_reason: null },
      { delta: { content: reply.content.slice(20) }, finish_reason: null },
      { delta: {}, finish_reason: reply.finishReason ?? "stop" },
    ].map((choice) => `data: ${JSON.stringify({ choices: [choice] })}\r\n\r\n`);
    const bytes = Buffer.from(`${events.join("")}data: [DONE]\n\n`);
    for (let start = 0; start < bytes.length; start += 97) {
      response.write(bytes.subarray(start, start + 97));
    }
    response.end();
  };

  get questions(): readonly LlmRequest[] {
    return this.requests.filter((r) => r.response_format.json_schema.name === "hints");
  }
}

describe("oide ai-batch", () => {
  let dir: string;
  let werkstatt: FakeWerkstatt;
  let llm: FakeLlm;
  let servers: Server[];
  let apiUrl: string;
  let llmUrl: string;
  let stateFile: string;
  let log: string[];

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "oide-ai-batch-"));
    stateFile = path.join(dir, "state", "run.json");
    werkstatt = new FakeWerkstatt();
    llm = new FakeLlm();
    log = [];
    const [first, second] = await Promise.all([listen(werkstatt.handle), listen(llm.handle)]);
    servers = [first.server, second.server];
    apiUrl = first.url;
    llmUrl = `${second.url}/v1`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (extra: Partial<AiBatchOptions> = {}) =>
    runAiBatch({
      apiUrl,
      agentToken: "oidea2_agentkey",
      assignment: "q1/schlange",
      llmUrl,
      concurrency: 4,
      maxTokens: 1000,
      maxWaitMs: 60_000,
      stateFile,
      stateDir: dir,
      redo: false,
      dryRun: false,
      signal: new AbortController().signal,
      log: (line) => log.push(line),
      retryBaseMs: 5,
      outageMs: 50,
      ...extra,
    });

  const code = (body: string) => `class Queue {\n  ${body}\n}\n`;
  const storedHints = () => [...werkstatt.hints.values()].map((stored) => stored.hint);

  describe("a complete run", () => {
    it("asks once per code and gives every copy the hint at its own lines", async () => {
      werkstatt.add("starter", STARTER);
      werkstatt.add("a", "class Queue {\n  int x;\n}\n");
      werkstatt.add("b", "\r\n\r\nclass Queue {   \r\n\r\n  int x;\r\n}");
      werkstatt.add("c", code("int y;"));
      const report = await run();

      expect(llm.questions).toHaveLength(2);
      expect(report).toMatchObject({
        questions: 2,
        submissions: { total: 4, unchanged: 1, open: 3, done: 3, failed: 0 },
        hints: { created: 3 },
        plenum: "saved",
        failures: [],
        stopped: null,
      });
      const lines = storedHints().map(({ submissionId, targetRef }) => [
        submissionId,
        targetRef.kind === "text_range" ? targetRef.startLine : null,
      ]);
      expect(Object.fromEntries(lines)).toEqual({ sub_a: 2, sub_b: 5, sub_c: 2 });
      expect(storedHints().every((h) => h.visibility === "draft")).toBe(true);
      expect(new Set(storedHints().map((h) => h.clusterKey))).toEqual(
        new Set(["größe-wird-nicht-gezählt"]),
      );
      expect(werkstatt.acks.size).toBe(3);
    });

    it("leaves out submissions without any code of their own", async () => {
      const starter = { ...fileOf("Queue.java", STARTER) };
      // The Werkstatt compares every character, so it does not count these as unchanged.
      werkstatt.add("spaces", STARTER.replace("{\n", "{  \n\n"));
      werkstatt.add("empty", "", { files: [starter, fileOf("Neu.java", " \n")] });
      werkstatt.add("deleted", "", { files: [] });
      expect(await run()).toMatchObject({
        questions: 0,
        submissions: { total: 3, unchanged: 3, open: 0 },
        plenum: "no_common_mistakes",
      });
      expect(llm.requests).toHaveLength(0);
      expect(werkstatt.acks.size).toBe(0);

      // Deleting the code of the starter file is a change, and a new file with code is one.
      werkstatt.add("emptied", "\n");
      werkstatt.add("new", "", { files: [starter, fileOf("Neu.java", "class Neu {}")] });
      llm.replies = [() => answerOf()];
      expect((await run()).submissions).toMatchObject({ unchanged: 3, done: 2 });
      expect(llm.questions).toHaveLength(2);
    });

    it("puts the task first and the submission last", async () => {
      werkstatt.add("a", code("int x;"));
      werkstatt.add("b", code("int y;"));
      await run({ concurrency: 1 });
      const [first, second] = llm.questions;
      expect(first!.messages.map((message) => message.role)).toEqual(["system", "user"]);
      expect(second!.messages[0]).toEqual(first!.messages[0]);
      expect(first!.messages[0]!.content).toContain("Implementiere size().");
      expect(first!.messages[0]!.content).not.toContain("int x;");
      expect(first!.messages[1]!.content).toContain("2|   int x;");
      expect(first!.response_format.type).toBe("json_schema");
      // Later questions know the names of mistakes that have come up.
      const later = second!.messages[1]!.content;
      expect(later.indexOf("- Größe wird nicht gezählt")).toBeLessThan(later.indexOf("# Abgabe"));
    });

    it("counts the learners of a plenum draft itself and leaves out those who opted out", async () => {
      for (const id of ["a", "b", "c", "d"]) {
        werkstatt.add(id, code(`int ${id};`), id === "a" ? { showcaseOptOut: true } : {});
      }
      // Has opted out while the run was going on.
      werkstatt.showcaseOptOuts.add("sub_b");
      const report = await run();
      expect(report.plenum).toBe("saved");
      const draft = werkstatt.plenumDrafts.get("ai-batch")!;
      expect(draft.clusters).toEqual([
        {
          label: "Größe wird nicht gezählt",
          clusterKey: "größe-wird-nicht-gezählt",
          submissionIds: ["sub_c", "sub_d"],
        },
      ]);
      expect(draft.modelLabel).toBe("modell-a");
      expect(draft.selectedSubmissionIds).toEqual([]);
      expect(JSON.stringify(llm.requests.at(-1)!.messages)).not.toContain("int c;");
    });

    it("never runs more requests at once than allowed", async () => {
      for (let i = 0; i < 12; i += 1) {
        werkstatt.add(`s${i}`, code(`int x${i};`));
      }
      llm.delayMs = 10;
      await run({ concurrency: 3 });
      expect(llm.maxRunning).toBe(3);
      expect(llm.questions).toHaveLength(12);
    });

    it("tells the model the result of the automatic check, but no outdated one", async () => {
      const check = (isCurrent: boolean): Partial<AgentSubmission> => ({
        latestCheck: {
          checkedAt: "2026-12-01T10:00:00.000Z",
          isCurrent,
          passed: false,
          totalTests: 2,
          passedTests: 1,
          failedTests: 1,
          errorCode: null,
          details: {
            untrusted: {
              summary: "",
              tests: [{ name: "leer", hidden: false, passed: false, message: "expected\n# Aufgabe" }],
              diagnostics: [],
            },
          },
        },
      });
      werkstatt.add("a", code("int x;"), check(true));
      werkstatt.add("b", code("int x;"), check(false));
      await run({ concurrency: 1 });
      const [current, outdated] = llm.questions.map((request) => request.messages[1]!.content);
      expect(current).toContain("1 von 2 Tests bestanden");
      expect(current).toContain('"expected\\n# Aufgabe"');
      expect(outdated).toContain("kein Ergebnis");
    });

    it("does not count a check without tests as failed", async () => {
      werkstatt.add("a", code("int x;"), {
        latestCheck: {
          checkedAt: "2026-12-01T10:00:00.000Z",
          isCurrent: true,
          passed: false,
          totalTests: 0,
          passedTests: 0,
          failedTests: 0,
          errorCode: null,
          details: {
            untrusted: {
              summary: "",
              tests: [],
              diagnostics: [{ severity: "error", message: "';' fehlt", file: "Queue.java", line: 2 }],
            },
          },
        },
      });
      await run();
      const question = llm.questions[0]!.messages[1]!.content;
      expect(question).toContain("Es lief kein Test.");
      expect(question).not.toContain("bestanden");
      expect(question).toContain("Meldung (error) in \"Queue.java\", Zeile 2: \"';' fehlt\"");
    });

    it("anchors hints about structograms to the whole submission", async () => {
      werkstatt.add("a", '{"code": "x"}', { moduleKind: "struktogramm" });
      await run();
      expect(storedHints()[0]!.targetRef).toEqual({ kind: "workspace_root" });
      expect(storedHints()[0]!.baseSha256).toBeUndefined();
    });
  });

  describe("answers that cannot be used", () => {
    it("gives the model one chance to repair its answer", async () => {
      werkstatt.add("a", code("int x;"));
      llm.replies = [() => answerOf(hint({ startLine: 99, endLine: 99 })), () => answerOf(hint())];
      const report = await run();
      expect(report).toMatchObject({ llmRequests: 2, submissions: { done: 1 } });
      const repair = llm.questions[1]!.messages;
      expect(repair.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
      expect(repair.at(-1)!.content).toContain("Zeile 99");
    });

    it("gives up on a question after the second bad answer and asks again in the next run", async () => {
      werkstatt.add("a", code("int x;"));
      werkstatt.add("b", code("int y;"));
      llm.replies = [
        (request) =>
          request.messages[1]!.content.includes("int x;") ? { content: "Gerne!" } : answerOf(hint()),
      ];
      const failed = await run();
      expect(failed.failures).toEqual([
        { submissionIds: ["sub_a"], reason: "Die Antwort war unbrauchbar: Die Antwort ist kein gültiges JSON" },
      ]);
      expect(llm.questions).toHaveLength(3);
      expect(werkstatt.acks.has("sub_a")).toBe(false);

      llm.replies = [() => answerOf(hint())];
      const second = await run();
      expect(llm.questions).toHaveLength(4);
      expect(second).toMatchObject({ failures: [], submissions: { doneBefore: 1, done: 1 } });
    });

    it("keeps the good hints of a repaired answer and never stores a wrong place", async () => {
      werkstatt.add("a", code("int x;"));
      llm.replies = [() => answerOf(hint(), hint({ file: 5 }), hint({ body: "Wie bei Person 2." }))];
      const report = await run();
      expect(report.llmRequests).toBe(2);
      expect(storedHints()).toHaveLength(1);
    });

    it("tells placeholders of the server from words of the learner", async () => {
      const bodies = async (id: string, content: string, labels: string[], ...texts: string[]) => {
        werkstatt.add(id, content, { placeholderLabels: labels });
        llm.replies = [() => answerOf(...texts.map((body) => hint({ body })))];
        await run();
        return storedHints()
          .filter((stored) => stored.submissionId === `sub_${id}`)
          .map((stored) => stored.body);
      };
      const good = "Wann ändert sich die Größe?";
      // The learner's name in the code, and somebody else's in the name of another file.
      const usual = ["Person", "Nachname"];
      expect(
        await bodies("a", code("int x = person1 + anzahl;"), usual, good, "Was ist person1?", "Frag Nachname 2."),
      ).toEqual([good]);

      // The learner has such words, so the server takes others.
      const other = ["Pseudonym", "Familienname"];
      const own = "Wozu brauchst du person1?";
      const variable = code("int person1 = 1; // person2@example.invalid");
      expect(
        await bodies("b", variable, other, own, "Gut, Pseudonym1!", "Schreibe an person2@example.invalid."),
      ).toEqual([own]);

      // The same text, but here the server has written it.
      expect(await bodies("c", variable, usual, good, own)).toEqual([good]);
    });

    it("notices an answer that was cut off and allows twice the length once", async () => {
      werkstatt.add("a", code("int x;"));
      // Valid JSON on purpose: only `finish_reason` tells.
      const cut: LlmReply = { content: JSON.stringify({ hints: [] }), finishReason: "length" };
      llm.replies = [() => cut, () => answerOf(hint())];
      await run();
      expect(llm.questions.map((request) => request.max_tokens)).toEqual([1000, 2000]);
      expect(storedHints()).toHaveLength(1);

      werkstatt.add("b", code("int y;"));
      llm.replies = [() => cut];
      const report = await run();
      expect(report.failures[0]!.reason).toContain("abgeschnitten");
      expect(llm.questions).toHaveLength(4);
    });

    it("reads answers of servers that do not stream and of models that think aloud", async () => {
      werkstatt.add("a", code("int x;"));
      const json = JSON.stringify({ hints: [hint()] });
      llm.replies = [
        () => ({ content: `<think>{"hints": []}</think>\n\`\`\`json\n${json}\n\`\`\``, isWhole: true }),
      ];
      expect(await run()).toMatchObject({ llmRequests: 1, hints: { created: 1 } });
    });

    it("stops if none of the first answers is of use", async () => {
      for (let i = 0; i < 20; i += 1) {
        werkstatt.add(`s${i}`, code(`int x${i};`));
      }
      llm.replies = [() => ({ status: 400, body: { error: { message: "no json_schema" } } })];
      const report = await run({ concurrency: 1 });
      expect(report.stopped).toContain("no json_schema");
      expect(llm.questions).toHaveLength(3);
    });

    describe("some that always fail", () => {
      const failOnHuge = (request: LlmRequest): LlmReply =>
        request.messages[1]!.content.includes("huge")
          ? { status: 400, body: { error: { message: "context length exceeded" } } }
          : answerOf(hint());
      const addHuge = (amount: number) => {
        for (let i = 0; i < amount; i += 1) {
          werkstatt.add(`huge${i}`, code(`int huge${i};`));
        }
      };
      const addGood = (name: string, amount: number) => {
        for (let i = 0; i < amount; i += 1) {
          werkstatt.add(`${name}${i}`, code(`int ${name}${i};`));
        }
      };

      it("do not stop the run while other questions are on their way", async () => {
        addHuge(3);
        addGood("good", 8);
        llm.replies = [failOnHuge];
        llm.delayMs = 20;
        const report = await run();
        expect(report).toMatchObject({ stopped: null, submissions: { done: 8, failed: 3 } });
        expect(report.failures).toHaveLength(3);
      });

      it("come last in the next run, so that the others get their turn", async () => {
        addHuge(3);
        addGood("good", 8);
        llm.replies = [failOnHuge];
        // One at a time: nothing speaks for the model yet.
        const first = await run({ concurrency: 1 });
        expect(first).toMatchObject({ submissions: { done: 0, failed: 3 } });
        expect(first.stopped).toContain("Keine der ersten 3 Fragen");
        const second = await run({ concurrency: 1 });
        expect(second).toMatchObject({ stopped: null, submissions: { done: 8, failed: 3 } });
      });

      it("do not keep new submissions waiting once the model has proved to work", async () => {
        addHuge(3);
        addGood("good", 1);
        llm.replies = [failOnHuge];
        llm.delayMs = 20;
        expect((await run()).submissions).toMatchObject({ done: 1, failed: 3 });
        // Failing ones that are new as well do not stop it either.
        addHuge(7);
        addGood("new", 4);
        const next = await run({ concurrency: 1 });
        expect(next).toMatchObject({ stopped: null, submissions: { done: 4, failed: 7 } });
        const asked = llm.questions.slice(-11).map((r) => /int (\w+);/.exec(r.messages[1]!.content)![1]);
        expect(asked.slice(-3)).toEqual(["huge0", "huge1", "huge2"]);

        // Another model has yet to prove it.
        const other = await run({ concurrency: 1, model: "modell-b" });
        expect(other.stopped).toContain("Keine der ersten 3 Fragen");
      });

      it("stop a model that has worked before only after ten new ones in a row", async () => {
        addGood("good", 1);
        await run();
        addHuge(12);
        addGood("late", 2);
        llm.replies = [failOnHuge];
        const broken = await run({ concurrency: 1 });
        expect(broken.stopped).toContain("Die letzten 10 neuen Fragen");
        expect(broken.submissions).toMatchObject({ done: 0, failed: 10 });

        // Those that have failed before do not count again: the plenum draft gets its turn.
        const next = await run({ concurrency: 1 });
        expect(next).toMatchObject({
          stopped: null, plenum: "saved", submissions: { done: 2, failed: 12 },
        });
      });
    });
  });

  describe("a model server that is away", () => {
    it.each([
      ["beside the error", (at: string) => ({ error: "paused", available_at: at })],
      ["in the error", (at: string) => ({ error: { message: "paused", available_at: at } })],
      ["in seconds", (at: string) => ({ detail: { available_at: Date.parse(at) / 1000 } })],
    ])("waits until available_at (%s) with all workers", async (_name, body) => {
      for (let i = 0; i < 6; i += 1) {
        werkstatt.add(`s${i}`, code(`int x${i};`));
      }
      // Begins with the first question, however long it takes to get there.
      let availableAt = 0;
      const paused = () => ({ status: 503, body: body(new Date(availableAt).toISOString()) });
      const early: number[] = [];
      llm.replies = [
        () => {
          availableAt ||= Date.now() + 700;
          if (Date.now() < availableAt - 1) {
            early.push(Date.now());
            return paused();
          }
          return answerOf(hint());
        },
      ];
      // Longer than an outage without announcement may last.
      const report = await run({ outageMs: 0 });
      expect(report).toMatchObject({ stopped: null, submissions: { done: 6 } });
      expect(early.length).toBeLessThanOrEqual(4);
      expect(log.filter((line) => line.includes("Pause"))).toHaveLength(1);
    });

    it("sends no code of learners who object during the pause, and the latest code of others", async () => {
      werkstatt.add("a", code("int a;"));
      werkstatt.add("b", code("int b;"));
      werkstatt.add("c", code("int c;"));
      werkstatt.add("d", code("int d;"));
      let availableAt = 0;
      const sent: string[] = [];
      llm.replies = [
        (request) => {
          availableAt ||= Date.now() + 400;
          if (Date.now() < availableAt - 1) {
            werkstatt.aiOptOuts.add("sub_a").add("sub_c");
            werkstatt.add("b", code("int b2;"));
            werkstatt.add("d", STARTER);
            return { status: 503, body: { available_at: new Date(availableAt).toISOString() } };
          }
          sent.push(/int (\w+);/.exec(request.messages[1]!.content)![1]!);
          return answerOf(hint());
        },
      ];
      // `a` and `b` wait with their questions, `c` and `d` are still in the queue.
      const report = await run({ concurrency: 2 });
      expect(sent).toEqual(["b2"]);
      expect(report).toMatchObject({
        stopped: null,
        failures: [],
        questions: 1,
        submissions: {
          total: 2, unchanged: 1, omittedByAiOptOut: 2, open: 1, done: 1, changedMeanwhile: 0,
        },
      });
      expect(formatReport(report)[0]).toContain("1 von 1 bearbeiteten Abgaben");
    });

    it("does not make a pause longer because all workers hit it", async () => {
      for (let i = 0; i < 6; i += 1) {
        werkstatt.add(`s${i}`, code(`int x${i};`));
      }
      llm.delayMs = 50;
      const busy = () => ({ status: 429, body: {}, headers: { "Retry-After": "0" } });
      llm.replies = [busy, busy, busy, busy, busy, busy, () => answerOf(hint())];
      const startedAt = Date.now();
      const report = await run({ concurrency: 6, retryBaseMs: 500 });
      expect(report).toMatchObject({ stopped: null, submissions: { done: 6 } });
      // Counted as six pauses it would be 16 seconds.
      expect(Date.now() - startedAt).toBeLessThan(5000);
      expect(log.filter((line) => line.includes("Pause"))).toHaveLength(1);
    }, 20_000);

    it.each([
      ["of its own", 1],
      ["another worker has met", 2],
    ])("does not count a pause %s as an outage", async (_name, concurrency) => {
      const crash = (): LlmReply => ({ status: 502, body: {} });
      const pause = (): LlmReply => ({
        status: 503,
        body: { available_at: new Date(Date.now() + 1200).toISOString() },
      });
      const answer = () => answerOf(hint());
      const repliesTo =
        concurrency === 1
          ? { x: [crash, pause, crash, crash, answer], y: [answer] }
          : { x: [crash, crash, crash, crash, answer], y: [pause, answer] };
      werkstatt.add("a", code("int x;"));
      werkstatt.add("b", code("int y;"));
      llm.replies = [
        (request) =>
          repliesTo[request.messages[1]!.content.includes("int x;") ? "x" : "y"].shift()!(),
      ];
      const report = await run({ concurrency, outageMs: 1000, retryBaseMs: 20 });
      expect(report).toMatchObject({ stopped: null, failures: [], submissions: { done: 2 } });
    });

    it("stops if the pause is too long, and goes on with the next call", async () => {
      werkstatt.add("a", code("int x;"));
      llm.replies = [
        () => ({ status: 503, body: { available_at: new Date(Date.now() + 3_600_000).toISOString() } }),
        () => answerOf(hint()),
      ];
      const report = await run();
      expect(report.stopped).toContain("--max-wait");
      expect((await run()).submissions.done).toBe(1);
    });

    it("repeats a request after a lost connection, a crash and Retry-After", async () => {
      werkstatt.add("a", code("int x;"));
      llm.replies = [
        () => "reset",
        () => ({ status: 500, body: { error: "crash" } }),
        () => ({ status: 429, body: {}, headers: { "Retry-After": "0" } }),
        () => answerOf(hint()),
      ];
      const report = await run();
      expect(report).toMatchObject({ llmRequests: 4, stopped: null, hints: { created: 1 } });
    });

    it("stops after an outage without announcement, and at once for a wrong key", async () => {
      werkstatt.add("a", code("int x;"));
      llm.replies = [() => ({ status: 502, body: {} })];
      expect((await run()).stopped).toContain("ausgefallen");
      llm.apiKey = "sk-richtig";
      const report = await run({ llmApiKey: "sk-falsch" });
      expect(report.stopped).toContain("401");
      expect(JSON.stringify(report)).not.toContain("sk-falsch");
      const closed = await run({ llmUrl: "http://127.0.0.1:9/v1" });
      expect(closed.stopped).toContain("ECONNREFUSED");
    });

    it("names the reason if one request ends the run while others wait", async () => {
      for (let i = 0; i < 4; i += 1) {
        werkstatt.add(`s${i}`, code(`int x${i};`));
      }
      const crash = () => ({ status: 500, body: {} });
      llm.replies = [crash, crash, crash, () => ({ status: 401, body: { error: "revoked" } })];
      expect((await run({ retryBaseMs: 300 })).stopped).toContain("revoked");
      expect(existsSync(`${stateFile}.lock`)).toBe(false);
    });

    it("asks for the model if the server has several", async () => {
      werkstatt.add("a", code("int x;"));
      llm.models = ["klein", "groß"];
      await expect(run()).rejects.toThrow("klein, groß");
      expect((await run({ model: "groß" })).model).toBe("groß");
      expect(llm.questions[0]!.model).toBe("groß");
    });

    it("tells a wrong setup from a failed answer when only the plenum draft is left", async () => {
      werkstatt.scopes = ["submissions:read", "hints:draft"];
      werkstatt.add("a", code("int x;"));
      werkstatt.add("b", code("int y;"));
      await run();
      werkstatt.scopes.push("plenum:draft");

      llm.models = ["klein", "groß"];
      await expect(run()).rejects.toThrow("Wähle mit --model eines der Modelle: klein, groß");

      llm.plenumReply = { status: 404, body: { error: { message: "unknown model" } } };
      const report = await run({ model: "mini" });
      expect(report.stopped).toContain("--model");
      expect(report).toMatchObject({ plenum: "skipped", failures: [] });
    });
  });

  describe("interrupting and resuming", () => {
    it("goes on after an interruption without asking or storing twice", async () => {
      for (let i = 0; i < 10; i += 1) {
        werkstatt.add(`s${i}`, code(`int x${i};`));
      }
      const interruption = new AbortController();
      const answer = () => answerOf(hint());
      llm.replies = [answer, answer, answer, () => {
        interruption.abort();
        return "hang";
      }];
      const first = await run({ concurrency: 1, signal: interruption.signal });
      expect(first).toMatchObject({ stopped: "Abgebrochen.", submissions: { done: 3 } });
      expect(existsSync(`${stateFile}.lock`)).toBe(false);

      llm.replies = [answer];
      const second = await run();
      expect(second).toMatchObject({ stopped: null, submissions: { doneBefore: 3, done: 7 } });
      // Four in the first run, one of them without an answer.
      expect(llm.questions).toHaveLength(4 + 7);
      expect(werkstatt.hints.size).toBe(10);
      expect(werkstatt.plenumDrafts.get("ai-batch")!.clusters![0]!.submissionIds).toHaveLength(10);

      const third = await run();
      expect(third).toMatchObject({ plenum: "unchanged", llmRequests: 0, questions: 0 });
    });

    it("survives being killed", async () => {
      for (let i = 0; i < 6; i += 1) {
        werkstatt.add(`s${i}`, code(`int x${i};`));
      }
      const answer = () => answerOf(hint());
      llm.replies = [answer, answer, () => "hang"];
      const entry = path.join(dir, "run.mjs");
      // Node cannot run the sources: they import each other as `.js`. Needs `pnpm build`.
      const built = path.join(import.meta.dirname, "../../dist/ai-batch/runner.js");
      writeFileSync(
        entry,
        `import { runAiBatch } from ${JSON.stringify(built)};
         await runAiBatch({ ...JSON.parse(process.argv[2]), signal: new AbortController().signal, log() {} });`,
      );
      const options = {
        apiUrl,
        llmUrl,
        stateFile,
        stateDir: dir,
        agentToken: "oidea2_agentkey",
        assignment: "q1/schlange",
        concurrency: 1,
        maxTokens: 1000,
        maxWaitMs: 1000,
        redo: false,
        dryRun: false,
      };
      const child = spawn(process.execPath, [entry, JSON.stringify(options)], { stdio: "ignore" });
      await vi.waitFor(() => expect(llm.questions).toHaveLength(3), { timeout: 20_000, interval: 20 });
      const exit = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exit;
      expect(existsSync(`${stateFile}.lock`)).toBe(true);

      llm.replies = [answer];
      const report = await run();
      expect(report).toMatchObject({ stopped: null, submissions: { doneBefore: 2, done: 4 } });
      expect(llm.questions).toHaveLength(3 + 4);
    }, 30_000);

    it("continues an interrupted --redo without the option", async () => {
      for (let i = 0; i < 4; i += 1) {
        werkstatt.add(`s${i}`, code(`int x${i};`));
      }
      expect(formatReport(await run()).join("\n")).not.toContain("Derselbe Befehl");
      for (const answered of [1, 3]) {
        const interruption = new AbortController();
        const interrupt = (): LlmReply => {
          interruption.abort();
          return "hang";
        };
        llm.replies = [...Array.from({ length: answered }, () => () => answerOf(hint())), interrupt];
        const report = await run({ concurrency: 1, redo: true, signal: interruption.signal });
        expect(report.submissions).toMatchObject({ doneBefore: 0, done: answered });
        expect(formatReport(report)).toContain(
          "Derselbe Befehl ohne --redo macht dort weiter und fragt nur nach dem, was noch fehlt.",
        );
        llm.replies = [() => answerOf(hint())];
        expect((await run()).submissions).toMatchObject({
          doneBefore: answered,
          done: 4 - answered,
        });
      }
    });

    it("forgets nothing with --redo before the first usable answer", async () => {
      werkstatt.add("a", code("int x;"));
      werkstatt.add("b", code("int y;"));
      await run();
      const progress = () => {
        const { finished, plenumBasis } = JSON.parse(readFileSync(stateFile, "utf8"));
        return { finished, plenumBasis };
      };
      const before = progress();
      expect(Object.keys(before.finished)).toHaveLength(2);
      expect(before.plenumBasis).not.toBeNull();

      const interruption = new AbortController();
      const wrongModel: LlmReply = { status: 404, body: { error: { message: "unknown model" } } };
      for (const [reply, extra] of [
        [wrongModel, { model: "falsch" }],
        [wrongModel, { model: "modell-a", llmUrl: llmUrl.replace("/v1", "") }],
        [wrongModel, { llmUrl: "http://127.0.0.1:1/v1" }],
        [{ content: "Gern!" }, {}],
        ["hang", { signal: interruption.signal }],
      ] as const) {
        llm.replies = [
          () => {
            if (reply === "hang") {
              interruption.abort();
            }
            return reply;
          },
        ];
        const report = await run({ redo: true, ...extra });
        expect(report.submissions).toMatchObject({ doneBefore: 0, open: 2, done: 0 });
        // Without the option there would be nothing left to do.
        expect(formatReport(report).at(-1)).toMatch(/^Derselbe Befehl macht dort weiter/);
        expect(progress()).toEqual(before);
      }
      llm.models = ["klein", "groß"];
      await expect(run({ redo: true })).rejects.toThrow("--model");
      expect(progress()).toEqual(before);
    });

    it("forgets learners who object, even if there is nothing else to write", async () => {
      werkstatt.add("a", code("int x;"));
      werkstatt.add("b", code("int y;"));
      await run();
      werkstatt.aiOptOuts.add("sub_a");
      await run({ dryRun: true });
      expect(readFileSync(stateFile, "utf8")).toContain("sub_a");
      await run();
      expect(readFileSync(stateFile, "utf8")).not.toContain("sub_a");
      expect(readFileSync(stateFile, "utf8")).toContain("sub_b");

      // While the model answers.
      werkstatt.add("b", code("int y = 1;"));
      llm.replies = [
        () => {
          werkstatt.aiOptOuts.add("sub_b");
          return answerOf(hint());
        },
      ];
      await run();
      expect(readFileSync(stateFile, "utf8")).not.toContain("sub_b");

      // During a pause.
      werkstatt.add("c", code("int z;"));
      llm.replies = [() => answerOf(hint())];
      await run();
      werkstatt.add("d", code("int d;"));
      llm.replies = [
        () => {
          werkstatt.aiOptOuts.add("sub_c").add("sub_d");
          return { status: 503, body: {}, headers: { "Retry-After": "0" } };
        },
      ];
      expect((await run()).submissions).toMatchObject({ total: 0, doneBefore: 0, open: 0 });
      expect(readFileSync(stateFile, "utf8")).not.toMatch(/sub_[cd]/);
    });

    it("counts nobody who objects or deletes a submission during the run", async () => {
      werkstatt.add("before", code("int before;"));
      await run();
      werkstatt.add("starter", STARTER);
      werkstatt.add("failed", code("int failed;"));
      werkstatt.add("done", code("int done;"));
      werkstatt.add("last", code("int last;"));
      let hasPaused = false;
      llm.replies = [
        ({ messages }) => {
          const question = messages[1]!.content;
          if (question.includes("int failed;")) {
            return { content: "kein JSON" };
          }
          if (question.includes("int last;") && !hasPaused) {
            hasPaused = true;
            for (const id of ["sub_before", "sub_starter", "sub_done"]) {
              werkstatt.aiOptOuts.add(id);
            }
            const index = werkstatt.submissions.findIndex((s) => s.submissionId === "sub_failed");
            werkstatt.submissions.splice(index, 1);
            return { status: 503, body: {}, headers: { "Retry-After": "0" } };
          }
          return answerOf(hint());
        },
      ];
      const report = await run({ concurrency: 1 });
      expect(report).toMatchObject({
        failures: [],
        submissions: {
          total: 1, omittedByAiOptOut: 3, unchanged: 0, doneBefore: 0, open: 1, done: 1, failed: 0,
        },
      });
      expect(formatReport(report)[0]).toContain("1 von 1 bearbeiteten Abgaben");
    });

    it.each([
      ["ai_opt_out_enforced", 1],
      ["not_found", 0],
    ])("forgets a submission the plenum draft is turned down for: %s", async (code_, omitted) => {
      for (const id of ["a", "b", "c"]) {
        werkstatt.add(id, code(`int ${id};`));
      }
      werkstatt.withdrawnBeforePlenum = { submissionId: "sub_a", code: code_ };
      const report = await run();
      expect(report).toMatchObject({
        plenum: "saved",
        submissions: { total: 2, open: 2, done: 2, omittedByAiOptOut: omitted },
      });
      expect(readFileSync(stateFile, "utf8")).not.toContain("sub_a");
      const [draft] = werkstatt.plenumDrafts.values();
      expect(draft!.summaryMd).toContain("Ausgewertet: 2 von 2 bearbeiteten Abgaben.");
    });

    it.each([
      ["is empty", ""],
      ["names only a number", "1"],
      ["has the number of this process", JSON.stringify({ pid: process.pid, processStart: "x 1", lockedAt: Date.now() })],
      ["has a number that belongs to another process by now", JSON.stringify({ pid: 1, processStart: "x 1", lockedAt: Date.now() })],
      ["is older than the last start of the computer", JSON.stringify({ pid: 1, processStart: null, lockedAt: 0 })],
    ])("takes over a lock left behind that %s", async (_name, content) => {
      werkstatt.add("a", code("int x;"));
      mkdirSync(path.dirname(stateFile));
      writeFileSync(`${stateFile}.lock`, content);
      expect((await run()).submissions.done).toBe(1);
      expect(existsSync(`${stateFile}.lock`)).toBe(false);
    });

    it("respects the lock of another process that is still running", async () => {
      werkstatt.add("a", code("int x;"));
      mkdirSync(path.dirname(stateFile));
      const other = JSON.stringify({ pid: process.ppid, processStart: null, lockedAt: Date.now() });
      writeFileSync(`${stateFile}.lock`, other);
      await expect(run()).rejects.toThrow(`Prozess ${process.ppid}`);
      expect(readFileSync(`${stateFile}.lock`, "utf8")).toBe(other);
    });

    it("refuses a second run at the same time", async () => {
      werkstatt.add("a", code("int x;"));
      llm.delayMs = 100;
      const first = run();
      await vi.waitFor(() => expect(existsSync(`${stateFile}.lock`)).toBe(true));
      await expect(run()).rejects.toThrow("anderer Lauf");
      expect((await first).stopped).toBeNull();
    });

    it("keeps neither code nor hints in the progress file, which only its owner can read", async () => {
      werkstatt.add("a", code(`int ${SECRET_IDENTIFIER};`));
      werkstatt.add("b", code(`int ${SECRET_IDENTIFIER} = 1;`));
      llm.replies = [
        () => answerOf(hint({ mistake: `${SECRET_IDENTIFIER} fehlt`, body: `Prüfe ${SECRET_IDENTIFIER}.` })),
      ];
      await run();
      expect(storedHints()[0]!.body).toContain(SECRET_IDENTIFIER);
      expect(storedHints()[0]!.clusterKey).toBeUndefined();
      const text = readFileSync(stateFile, "utf8");
      expect(text).not.toContain(SECRET_IDENTIFIER);
      expect(text).not.toContain("Prüfe");
      expect(text).not.toContain("oidea2_agentkey");
      expect(statSync(stateFile).mode & 0o777).toBe(0o600);

      chmodSync(stateFile, 0o644);
      werkstatt.add("c", code("int c;"));
      await run();
      expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    });

    it("leaves files alone that are not its own", async () => {
      werkstatt.add("a", code("int x;"));
      stateFile = path.join(dir, "notizen.json");
      writeFileSync(stateFile, "Meine Notizen");
      await expect(run()).rejects.toThrow("keine Fortschrittsdatei");
      expect(readFileSync(stateFile, "utf8")).toBe("Meine Notizen");
      expect(llm.requests).toHaveLength(0);
    });
  });

  describe("later runs", () => {
    it("only asks about changed submissions and replaces untouched drafts", async () => {
      werkstatt.add("a", code("int x;"));
      werkstatt.add("b", code("int y;"));
      await run();
      werkstatt.add("a", code("int x = 1;"));
      const report = await run();
      expect(report).toMatchObject({
        questions: 1,
        submissions: { doneBefore: 1, done: 1 },
        hints: { created: 0, replaced: 1 },
      });
      expect(werkstatt.hints.size).toBe(2);
    });

    it("adds a hint if the teacher has dealt with the one about the earlier code", async () => {
      werkstatt.add("a", code("int x;"));
      await run();
      const first = [...werkstatt.hints.values()][0]!;
      first.isHandled = true;

      // The same code again: the decision of the teacher stands.
      llm.replies = [() => answerOf(hint({ body: "Anders gesagt." }))];
      const again = await run({ redo: true });
      expect(again.hints).toEqual({ created: 0, replaced: 0, duplicate: 0, alreadyHandled: 1, leftOver: 0 });
      expect(storedHints()).toEqual([first.hint]);

      werkstatt.add("a", code("int x = 1;"));
      expect((await run()).hints).toMatchObject({ created: 1, alreadyHandled: 0 });
      expect(werkstatt.hints.size).toBe(2);

      // Nobody has touched the second one: it is replaced, whether the code has changed or not.
      const second = [...werkstatt.hints.values()][1]!;
      for (const value of [2, 3]) {
        werkstatt.add("a", code(`int x = ${value};`));
        expect((await run()).hints).toMatchObject({ created: 0, replaced: 1, alreadyHandled: 0 });
      }
      llm.replies = [() => answerOf(hint({ body: "Noch einmal anders." }))];
      expect((await run({ redo: true })).hints).toMatchObject({ created: 0, replaced: 1 });
      expect(werkstatt.hints.size).toBe(2);

      // Published as well: the next change starts a third one, again only one.
      [...werkstatt.hints.values()][1]!.isHandled = true;
      for (const value of [4, 5]) {
        werkstatt.add("a", code(`int x = ${value};`));
        await run();
      }
      expect(werkstatt.hints.size).toBe(3);
      expect(second.hint.idempotencyKey).toBe("ai-batch:1:2");
      expect(storedHints()[0]).toEqual(first.hint);
    });

    it("says how many older drafts no new hint has replaced", async () => {
      werkstatt.add("a", code("int x;"));
      werkstatt.add("b", code("int y;"));
      llm.replies = [() => answerOf(hint(), hint({ title: "Zweiter" }), hint({ title: "Dritter" }))];
      await run();
      expect(werkstatt.hints.size).toBe(6);
      // Published ones are not drafts any more.
      werkstatt.hints.get("sub_a ai-batch:3")!.isHandled = true;

      werkstatt.add("a", code("int x = 1;"));
      llm.replies = [() => answerOf()];
      const report = await run();
      expect(report.hints).toMatchObject({ created: 0, replaced: 0, leftOver: 2 });
      expect(formatReport(report).join("\n")).toContain("Ältere Entwürfe ohne neuen Hinweis an ihrer Stelle: 2.");

      werkstatt.add("b", code("int y = 1;"));
      llm.replies = [() => answerOf(hint())];
      expect((await run()).hints).toMatchObject({ replaced: 1, leftOver: 2 });
    });

    it("replaces the plenum draft that followed one the teacher uses", async () => {
      werkstatt.add("a", code("int a;"));
      werkstatt.add("b", code("int b;"));
      await run();
      const used = werkstatt.plenumDrafts.get("ai-batch");
      werkstatt.usedPlenumDrafts.add("ai-batch");
      for (const id of ["c", "d", "e"]) {
        werkstatt.add(id, code(`int ${id};`));
        expect((await run()).plenum).toBe("saved");
      }
      expect([...werkstatt.plenumDrafts.keys()]).toEqual(["ai-batch", "ai-batch:2"]);
      expect(werkstatt.plenumDrafts.get("ai-batch")).toBe(used);
      expect(werkstatt.plenumDrafts.get("ai-batch:2")!.clusters![0]!.submissionIds).toHaveLength(5);
    });

    it("names the mistakes of submissions that are back to an earlier state", async () => {
      werkstatt.add("a", code("int a;"));
      werkstatt.add("b", code("int b;"));
      await run();
      werkstatt.add("a", STARTER);
      werkstatt.add("b", STARTER);
      werkstatt.add("c", code("int c;"));
      llm.replies = [
        () => {
          werkstatt.add("a", code("int a;"));
          werkstatt.add("b", code("int b;"));
          return { status: 503, body: { available_at: new Date(Date.now() + 100).toISOString() } };
        },
        () => answerOf(),
      ];
      expect(await run()).toMatchObject({ stopped: null, plenum: "saved" });
      expect(werkstatt.plenumDrafts.get("ai-batch")!.clusters).toEqual([
        {
          label: "Größe wird nicht gezählt",
          clusterKey: "größe-wird-nicht-gezählt",
          submissionIds: ["sub_a", "sub_b"],
        },
      ]);
    });

    it("does not ask again about a submission that is back to a finished state", async () => {
      werkstatt.add("a", code("int a;"));
      await run();
      werkstatt.add("a", code("int a2;"));
      werkstatt.add("b", code("int b;"));
      llm.replies = [
        () => {
          werkstatt.add("a", code("int a;"));
          return { status: 503, body: { available_at: new Date(Date.now() + 100).toISOString() } };
        },
        () => answerOf(hint()),
      ];
      const report = await run({ concurrency: 1 });
      expect(report).toMatchObject({
        questions: 1,
        submissions: { total: 2, doneBefore: 1, open: 1, done: 1 },
      });
      // One in the first run; in the second the one that met the pause and the one about `b`.
      expect(llm.questions).toHaveLength(3);
    });

    it("tells an objection during the run from a change", async () => {
      werkstatt.add("a", code("int a;"));
      werkstatt.add("b", code("int b;"));
      llm.replies = [
        () => {
          werkstatt.aiOptOuts.add("sub_a");
          return answerOf(hint());
        },
        // Without a hint only the acknowledgement tells.
        () => {
          werkstatt.aiOptOuts.add("sub_b");
          return answerOf();
        },
      ];
      const report = await run({ concurrency: 1 });
      expect(report.submissions).toMatchObject({ omittedByAiOptOut: 2, open: 0, changedMeanwhile: 0 });
      const text = formatReport(report).join("\n");
      expect(text).toContain("Widerspruchs gegen KI-Rückmeldungen: 2 Abgaben");
      expect(text).not.toContain("Während des Laufs geändert");
      expect(werkstatt.hints.size).toBe(0);
    });

    it("lists the submissions again if the last time is long ago", async () => {
      for (const id of ["a", "b", "c"]) {
        werkstatt.add(id, code(`int ${id};`));
      }
      llm.delayMs = 60;
      llm.replies = [
        () => {
          werkstatt.aiOptOuts.add("sub_c");
          return answerOf(hint());
        },
        () => answerOf(hint()),
      ];
      const report = await run({ concurrency: 1, listMaxAgeMs: 50 });
      expect(report.submissions).toMatchObject({ done: 2, open: 2, omittedByAiOptOut: 1 });
      expect(llm.questions).toHaveLength(2);
    });

    it("leaves a submission for the next run if it changes in the meantime", async () => {
      werkstatt.add("a", code("int x;"));
      llm.replies = [
        () => {
          werkstatt.add("a", code("int x = 1;"));
          return answerOf(hint());
        },
        () => answerOf(hint()),
      ];
      const report = await run();
      expect(report).toMatchObject({ submissions: { done: 0, changedMeanwhile: 1 }, failures: [] });
      expect(werkstatt.hints.size).toBe(0);
      expect((await run()).submissions.done).toBe(1);
    });

    it("asks again about everything once the task has changed", async () => {
      werkstatt.add("a", code("int x;"));
      await run();
      werkstatt.taskRevision = "r2";
      expect((await run()).submissions).toMatchObject({ doneBefore: 0, done: 1 });
    });

    it("sits out a restart of the Werkstatt", async () => {
      werkstatt.add("a", code("int x;"));
      llm.replies = [
        () => {
          werkstatt.failures = [502, 503];
          return answerOf(hint());
        },
      ];
      expect(await run()).toMatchObject({ stopped: null, hints: { created: 1 } });
    });
  });

  describe("on the command line", () => {
    const cli = async (args: string[], env: Record<string, string> = {}) => {
      const output = { stdout: "", stderr: "" };
      for (const name of ["stdout", "stderr"] as const) {
        vi.spyOn(process[name], "write").mockImplementation((chunk) => {
          output[name] += String(chunk);
          return true;
        });
      }
      const exitCode = await runCli(["ai-batch", ...args], {
        OIDE_API_URL: apiUrl,
        OIDE_AGENT_TOKEN: "oidea2_agentkey",
        XDG_STATE_HOME: dir,
        ...env,
      });
      vi.restoreAllMocks();
      return { exitCode, ...output };
    };

    it("runs with keys from files and reports in German", async () => {
      werkstatt.add("a", code("int x;"));
      llm.apiKey = "sk-lokal";
      const keyFile = path.join(dir, "llm.key");
      writeFileSync(keyFile, "sk-lokal\n");
      const result = await cli([
        "--assignment", "q1/schlange", "--llm-url", llmUrl, "--llm-key-file", keyFile,
      ]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("1 von 1 bearbeiteten Abgaben ausgewertet");
      expect(result.stdout).toContain("Alles sind Entwürfe");
      expect(result.stderr).toContain("1 von 1 Fragen erledigt");
    });

    it("never prints the agent key, whatever the Werkstatt answers", async () => {
      werkstatt.add("a", code("int x;"));
      llm.replies = [
        () => {
          werkstatt.failures = [400];
          werkstatt.failureMessage = "Key oidea2_agentkey is revoked";
          return answerOf(hint());
        },
      ];
      for (const format of [[], ["--json"]]) {
        const result = await cli(["--assignment", "q1/schlange", "--llm-url", llmUrl, ...format]);
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain("Key [REDACTED] is revoked");
        expect(result.stdout + result.stderr).not.toContain("oidea2_agentkey");
      }
    });

    it("sends and stores nothing in a dry run", async () => {
      werkstatt.add("a", code("int x;"));
      const result = await cli(["--assignment", "q1/schlange", "--dry-run", "--json"]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ dryRun: true, questions: 1 });
      expect(llm.requests).toHaveLength(0);
      expect(werkstatt.requests.every((request) => request.startsWith("GET"))).toBe(true);
      expect(existsSync(path.join(dir, "oide"))).toBe(false);
    });

    it("explains a progress file that cannot be used", async () => {
      werkstatt.add("a", code("int x;"));
      const file = path.join(dir, "datei");
      writeFileSync(file, "");
      for (const [state, reason] of [
        [dir, `${dir} ist ein Ordner`],
        [path.join(file, "run.json"), "lässt sich nicht lesen oder schreiben"],
      ] as const) {
        const result = await cli(["--assignment", "q1/schlange", "--llm-url", llmUrl, "--state", state]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(reason);
      }
      rmSync(`${dir}.lock`, { force: true });
      const state = path.join(dir, "run.json");
      mkdirSync(`${state}.lock`);
      const locked = await cli(["--assignment", "q1/schlange", "--llm-url", llmUrl, "--state", state]);
      expect(locked.exitCode).toBe(1);
      expect(locked.stderr).toContain(`${state}.lock ist ein Ordner`);
      expect(llm.requests).toHaveLength(0);
    });

    it("takes no key as an argument and rejects unknown options before doing anything", async () => {
      for (const wrong of [
        ["--llm-key", "sk-geheim"],
        ["--llm-key=sk-geheim"],
        ["--token", "oidea2_geheimgeheim"],
        ["--dryrun"],
        ["--concurrency", "0"],
        ["--max-wait", "bald"],
      ]) {
        const result = await cli(["--assignment", "q1/schlange", "--llm-url", llmUrl, ...wrong]);
        expect(result.exitCode, wrong.join(" ")).toBe(1);
        expect(result.stderr, wrong.join(" ")).toContain("Usage:");
        expect(result.stderr).not.toContain("geheim");
      }
      const embedded = await cli(["--assignment", "q1/schlange", "--llm-url", "http://u:geheim@x/v1"]);
      expect(embedded.exitCode).toBe(1);
      expect(embedded.stderr).not.toContain("geheim");
      expect(werkstatt.requests).toHaveLength(0);
    });

    it("lists the assignments if the slug is unknown and names missing scopes", async () => {
      const unknown = await cli(["--assignment", "q1/falsch", "--llm-url", llmUrl]);
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toContain("q1/schlange  (Kurs 2026/q1)");
      werkstatt.scopes = ["submissions:read"];
      const denied = await cli(["--assignment", "q1/schlange", "--llm-url", llmUrl]);
      expect(denied.exitCode).toBe(1);
      expect(denied.stderr).toContain("hints:draft");
    });

    it("names the option if several courses have the assignment", async () => {
      werkstatt.courses = ["2026/q1", "2026/q2"];
      werkstatt.add("a", code("int x;"));
      const ambiguous = await cli(["--assignment", "q1/schlange", "--llm-url", llmUrl]);
      expect(ambiguous.exitCode).toBe(1);
      expect(ambiguous.stderr).toContain("in mehreren Kursen");
      expect(ambiguous.stderr).toContain("--course 2026/q1\n  --course 2026/q2");
      expect(ambiguous.stderr).not.toContain("courseSlug");
      const chosen = await cli([
        "--assignment", "q1/schlange", "--llm-url", llmUrl, "--course", "2026/q1",
      ]);
      expect(chosen.exitCode, chosen.stderr).toBe(0);
    });

    it("sums up failures by reason", () => {
      const lines = formatReport({
        dryRun: false,
        redo: false,
        assignment: "q1/schlange",
        title: "Warteschlange",
        model: "m",
        stateFile,
        submissions: {
          total: 5, omittedByAiOptOut: 1, unchanged: 1, doneBefore: 1, open: 3, done: 0,
          changedMeanwhile: 0, failed: 3,
        },
        questions: 2,
        llmRequests: 4,
        hints: { created: 0, replaced: 0, duplicate: 0, alreadyHandled: 0, leftOver: 0 },
        plenum: "no_common_mistakes",
        failures: [
          { submissionIds: ["sub_a", "sub_b"], reason: "abgeschnitten" },
          { submissionIds: ["sub_c"], reason: "abgeschnitten" },
        ],
        stopped: null,
      });
      expect(lines).toContain("- 3 Abgaben: abgeschnitten");
      expect(lines[0]).toContain("1 von 4 bearbeiteten Abgaben");
      expect(lines.join("\n")).not.toContain("Lernende sehen sie erst");
    });
  });
});
