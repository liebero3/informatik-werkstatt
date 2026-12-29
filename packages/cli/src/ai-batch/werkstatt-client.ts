import { setTimeout as delay } from "node:timers/promises";
import type {
  AgentAckResult,
  AgentAcksRequest,
  AgentAcksResponse,
  AgentAssignmentContext,
  AgentAssignmentListResponse,
  AgentAssignmentSummary,
  AgentHintInput,
  AgentHintResult,
  AgentOwnHint,
  AgentOwnHintsResponse,
  AgentSubmission,
  AgentSubmissionsResponse,
  CreateAgentHintsResponse,
  CreatePlenumDraftRequest,
} from "@oide/contracts";
import { AgentMeResponseSchema, Value, type AgentMeResponse } from "@oide/contracts";

/** The Werkstatt has turned a request down, or stays out of reach (`status` 0). */
export class WerkstattError extends Error {
  override readonly name = "WerkstattError";
  readonly status: number;
  readonly code: string;
  /** The submission the request was turned down for. */
  readonly submissionId: string | undefined;

  constructor(status: number, code: string, message: string, submissionId?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.submissionId = submissionId;
  }
}

export interface WerkstattClientOptions {
  readonly apiUrl: string;
  readonly agentToken: string;
  readonly signal: AbortSignal;
  /** First waiting time before a request is repeated. */
  readonly retryBaseMs: number;
}

const REQUEST_TIMEOUT_MS = 60_000;
/** With one second as the first waiting time a restart of the server of two minutes is no problem. */
const MAX_ATTEMPTS = 8;

/** Agent-API of the Werkstatt. All requests may be repeated: hints and drafts have keys. */
export class WerkstattClient {
  readonly #options: WerkstattClientOptions;

  constructor(options: WerkstattClientOptions) {
    this.#options = options;
  }

  async whoAmI(): Promise<AgentMeResponse> {
    // The first request: a wrong address should show soon.
    const me = await this.#call("GET", "/me", undefined, 3);
    if (!Value.Check(AgentMeResponseSchema, me)) {
      throw new WerkstattError(200, "invalid_response", "Unter --api antwortet keine Werkstatt");
    }
    return me;
  }

  async listAssignments(): Promise<readonly AgentAssignmentSummary[]> {
    const assignments: AgentAssignmentSummary[] = [];
    for (let cursor: string | null = null; ; ) {
      const query = new URLSearchParams({ limit: "100", ...(cursor === null ? {} : { cursor }) });
      const page = (await this.#call(
        "GET",
        `/assignments?${query}`,
      )) as AgentAssignmentListResponse;
      assignments.push(...page.assignments);
      cursor = page.nextCursor;
      if (cursor === null) {
        return assignments;
      }
    }
  }

  async readContext(slug: string, courseSlug?: string): Promise<AgentAssignmentContext> {
    const query = courseSlug === undefined ? "" : `?${new URLSearchParams({ courseSlug })}`;
    return (await this.#call(
      "GET",
      `/assignments/${encodeURIComponent(slug)}/context${query}`,
    )) as AgentAssignmentContext;
  }

  async listSubmissions(assignmentId: string): Promise<{
    readonly submissions: readonly AgentSubmission[];
    readonly omittedByAiOptOut: number;
  }> {
    const submissions: AgentSubmission[] = [];
    for (let cursor: string | null = null; ; ) {
      const query = cursor === null ? "" : `?${new URLSearchParams({ cursor })}`;
      const page = (await this.#call(
        "GET",
        `/assignments/${assignmentId}/submissions${query}`,
      )) as AgentSubmissionsResponse;
      submissions.push(...page.submissions);
      cursor = page.nextCursor;
      if (cursor === null) {
        return { submissions, omittedByAiOptOut: page.omittedByAiOptOut };
      }
    }
  }

  /** Those of this key. */
  async listHints(assignmentId: string): Promise<readonly AgentOwnHint[]> {
    const response = (await this.#call(
      "GET",
      `/assignments/${assignmentId}/hints`,
    )) as AgentOwnHintsResponse;
    return response.hints;
  }

  async createHints(
    assignmentId: string,
    hints: readonly AgentHintInput[],
  ): Promise<readonly AgentHintResult[]> {
    const response = (await this.#call("POST", `/assignments/${assignmentId}/hints`, {
      hints,
    })) as CreateAgentHintsResponse;
    return response.results;
  }

  async acknowledge(
    assignmentId: string,
    ack: AgentAcksRequest["acks"][number],
  ): Promise<AgentAckResult> {
    const response = (await this.#call("POST", `/assignments/${assignmentId}/acks`, {
      acks: [ack],
    })) as AgentAcksResponse;
    return response.results[0]!;
  }

  async savePlenumDraft(assignmentId: string, draft: CreatePlenumDraftRequest): Promise<void> {
    await this.#call("POST", `/assignments/${assignmentId}/plenum-drafts`, draft);
  }

  async #call(
    method: "GET" | "POST",
    route: string,
    payload?: unknown,
    maxAttempts = MAX_ATTEMPTS,
  ): Promise<unknown> {
    const { signal, retryBaseMs } = this.#options;
    for (let attempt = 1; ; attempt += 1) {
      let failure: WerkstattError;
      try {
        const response = await this.#send(method, route, payload);
        const text = await response.text();
        const body = parseBody(text);
        // 422 with `results`: every entry was turned down, and each says why.
        if (response.ok || (response.status === 422 && Array.isArray(body["results"]))) {
          return body;
        }
        failure = new WerkstattError(
          response.status,
          typeof body["code"] === "string" ? body["code"] : `http_${response.status}`,
          typeof body["message"] === "string" ? body["message"] : `HTTP ${response.status}`,
          typeof body["submissionId"] === "string" ? body["submissionId"] : undefined,
        );
      } catch (err: unknown) {
        signal.throwIfAborted();
        const { cause, message } = err as Error;
        failure = new WerkstattError(
          0,
          "unreachable",
          `Die Werkstatt ist nicht erreichbar: ${cause instanceof Error && cause.message !== "" ? cause.message : message}`,
        );
      }
      const mayRecover = failure.status === 0 || failure.status === 429 || failure.status >= 500;
      if (!mayRecover || attempt >= maxAttempts) {
        throw failure;
      }
      await delay(Math.min(retryBaseMs * 2 ** (attempt - 1), 30_000), undefined, { signal });
    }
  }

  #send(method: "GET" | "POST", route: string, payload: unknown): Promise<Response> {
    const { apiUrl, agentToken, signal } = this.#options;
    return fetch(`${apiUrl}/api/v2/agent${route}`, {
      method,
      // A redirect would turn POST into GET.
      redirect: "error",
      headers: {
        Authorization: `Bearer ${agentToken}`,
        Accept: "application/json",
        ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  }
}

function parseBody(text: string): Record<string, unknown> {
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
