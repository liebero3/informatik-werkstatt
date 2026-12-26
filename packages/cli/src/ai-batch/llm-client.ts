import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface ChatRequest {
  readonly messages: readonly ChatMessage[];
  readonly schemaName: string;
  readonly schema: Readonly<Record<string, unknown>>;
  readonly maxTokens: number;
}

export interface ChatAnswer {
  readonly content: string;
  /** `finish_reason` was `length`: the answer ends in the middle. */
  readonly truncated: boolean;
}

/** The same request may succeed later. */
export class LlmUnavailableError extends Error {
  override readonly name = "LlmUnavailableError";
  /** When the server wants to be back, as a point in time; `null` if it did not say. */
  readonly retryAt: number | null;

  constructor(message: string, retryAt: number | null = null) {
    super(message);
    this.retryAt = retryAt;
  }
}

/** The server has turned this request down. */
export class LlmRequestError extends Error {
  override readonly name = "LlmRequestError";
  /** Address, key or model are wrong: other requests would fail as well. */
  readonly isSetupError: boolean;

  constructor(message: string, isSetupError: boolean) {
    super(message);
    this.isSetupError = isSetupError;
  }
}

export interface LlmClientOptions {
  /** Base address of the OpenAI-compatible interface, usually ending in `/v1`. */
  readonly url: string;
  readonly apiKey: string | undefined;
  /** Longest silence of the server; a busy one queues requests without a sign of life. */
  readonly silenceTimeoutMs?: number;
}

const DEFAULT_SILENCE_TIMEOUT_MS = 20 * 60_000;
const UNAVAILABLE_STATUS: readonly number[] = [408, 425, 429, 500, 502, 503, 504];
const SETUP_ERROR_STATUS: readonly number[] = [401, 403, 404, 405];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** ISO time, or seconds or milliseconds since 1970. */
function parsePointInTime(value: unknown): number | null {
  const numeric = typeof value === "number" ? value : Number(value || Number.NaN);
  if (Number.isFinite(numeric)) {
    return numeric > 1e11 ? numeric : numeric * 1000;
  }
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? null : parsed;
}

function parseRetryAfter(header: string | undefined): number | null {
  if (header === undefined) {
    return null;
  }
  return /^\d+$/.test(header.trim())
    ? Date.now() + Number(header) * 1000
    : parsePointInTime(header);
}

/** Servers put it beside the error, into it, or into `detail`. */
function findAvailableAt(body: unknown): number | null {
  if (!isRecord(body)) {
    return null;
  }
  for (const holder of [body, body["error"], body["detail"]]) {
    if (isRecord(holder) && holder["available_at"] !== undefined) {
      return parsePointInTime(holder["available_at"]);
    }
  }
  return null;
}

function describeBody(body: unknown, text: string): string {
  const error = isRecord(body) ? (body["error"] ?? body["detail"] ?? body["message"]) : undefined;
  const message = isRecord(error) ? error["message"] : error;
  return (typeof message === "string" ? message : text).replace(/\s+/g, " ").trim().slice(0, 300);
}

async function readText(response: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of response) {
    text += chunk as string;
  }
  return text;
}

/**
 * Client for `/chat/completions` and `/models` of an OpenAI-compatible server. It streams, so that
 * a slow answer can be told from a dead connection, and uses `node:http`, because `fetch` gives up
 * after five minutes without a response while a local model still works on earlier requests.
 */
export class LlmClient {
  readonly #baseUrl: string;
  readonly #apiKey: string | undefined;
  readonly #silenceTimeoutMs: number;

  constructor(options: LlmClientOptions) {
    this.#baseUrl = options.url.replace(/\/+$/, "");
    this.#apiKey = options.apiKey;
    this.#silenceTimeoutMs = options.silenceTimeoutMs ?? DEFAULT_SILENCE_TIMEOUT_MS;
  }

  /** `null` if the server does not list its models. */
  async listModels(signal: AbortSignal): Promise<readonly string[] | null> {
    const body = await this.#exchange(
      "GET",
      "/models",
      undefined,
      signal,
      async (response) => parseJson(await readText(response)),
      [404, 405],
    );
    const models = isRecord(body) ? body["data"] : undefined;
    return Array.isArray(models)
      ? models.flatMap((model: unknown) =>
          isRecord(model) && typeof model["id"] === "string" ? [model["id"]] : [],
        )
      : null;
  }

  async chat(model: string, request: ChatRequest, signal: AbortSignal): Promise<ChatAnswer> {
    const payload = {
      model,
      messages: request.messages,
      response_format: {
        type: "json_schema",
        json_schema: { name: request.schemaName, strict: true, schema: request.schema },
      },
      max_tokens: request.maxTokens,
      temperature: 0.2,
      stream: true,
    };
    return this.#exchange("POST", "/chat/completions", payload, signal, async (response) => {
      if (response.headers["content-type"]?.includes("text/event-stream")) {
        return this.#readStream(response);
      }
      // Some servers ignore `stream`.
      const text = await readText(response);
      const body = parseJson(text);
      const choice = firstChoice(body);
      const message = choice?.["message"];
      if (choice === undefined || !isRecord(message)) {
        throw this.#failure(500, body, text);
      }
      return {
        content: typeof message["content"] === "string" ? message["content"] : "",
        truncated: choice["finish_reason"] === "length",
      };
    });
  }

  async #readStream(response: IncomingMessage): Promise<ChatAnswer> {
    let content = "";
    let finishReason: unknown = null;
    let pending = "";
    for await (const chunk of response) {
      pending += chunk as string;
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith("data:")) {
          continue;
        }
        const data = line.slice("data:".length).trim();
        if (data === "[DONE]") {
          finishReason ??= "stop";
          continue;
        }
        const event = parseJson(data);
        if (isRecord(event) && isRecord(event["error"])) {
          throw this.#failure(500, event, data);
        }
        const choice = firstChoice(event);
        const delta = choice?.["delta"];
        if (isRecord(delta) && typeof delta["content"] === "string") {
          content += delta["content"];
        }
        finishReason = choice?.["finish_reason"] ?? finishReason;
      }
    }
    if (finishReason === null) {
      throw new LlmUnavailableError("Die Verbindung brach mitten in der Antwort ab");
    }
    return { content, truncated: finishReason === "length" };
  }

  #failure(status: number, body: unknown, text: string, retryAfter?: string): Error {
    const message = this.#redact(`HTTP ${status}: ${describeBody(body, text)}`);
    if (UNAVAILABLE_STATUS.includes(status)) {
      return new LlmUnavailableError(message, findAvailableAt(body) ?? parseRetryAfter(retryAfter));
    }
    return new LlmRequestError(message, SETUP_ERROR_STATUS.includes(status));
  }

  #redact(text: string): string {
    return this.#apiKey === undefined ? text : text.replaceAll(this.#apiKey, "[REDACTED]");
  }

  async #exchange<T>(
    method: "GET" | "POST",
    route: string,
    payload: unknown,
    signal: AbortSignal,
    read: (response: IncomingMessage) => Promise<T>,
    acceptedStatus: readonly number[] = [],
  ): Promise<T> {
    try {
      const response = await this.#send(method, route, payload, signal);
      response.setEncoding("utf8");
      const status = response.statusCode!;
      if (status !== 200 && !acceptedStatus.includes(status)) {
        const text = await readText(response);
        throw this.#failure(status, parseJson(text), text, response.headers["retry-after"]);
      }
      return await read(response);
    } catch (err: unknown) {
      signal.throwIfAborted();
      if (err instanceof LlmUnavailableError || err instanceof LlmRequestError) {
        throw err;
      }
      // Refused, reset or silent connection.
      const { code, message } = err as NodeJS.ErrnoException;
      throw new LlmUnavailableError(this.#redact(message || code || String(err)));
    }
  }

  #send(
    method: "GET" | "POST",
    route: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<IncomingMessage> {
    const url = new URL(`${this.#baseUrl}${route}`);
    const body = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          method,
          signal,
          headers: {
            Accept: "application/json, text/event-stream",
            ...(this.#apiKey !== undefined ? { Authorization: `Bearer ${this.#apiKey}` } : {}),
            ...(body !== undefined
              ? { "Content-Type": "application/json", "Content-Length": body.byteLength }
              : {}),
          },
        },
        resolve,
      );
      request.setTimeout(this.#silenceTimeoutMs, () => {
        request.destroy(new Error("Der KI-Server antwortet nicht mehr"));
      });
      request.on("error", reject);
      request.end(body);
    });
  }
}

function firstChoice(body: unknown): Record<string, unknown> | undefined {
  const choices = isRecord(body) ? body["choices"] : undefined;
  const choice: unknown = Array.isArray(choices) ? choices[0] : undefined;
  return isRecord(choice) ? choice : undefined;
}
