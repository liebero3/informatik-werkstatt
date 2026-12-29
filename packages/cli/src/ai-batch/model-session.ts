import { setTimeout as delay } from "node:timers/promises";
import { InvalidAnswerError, type ParsedAnswer } from "./answer.js";
import { AiBatchSetupError, RunStoppedError } from "./errors.js";
import {
  LlmClient,
  LlmRequestError,
  LlmUnavailableError,
  type ChatRequest,
} from "./llm-client.js";

export interface ModelSessionOptions {
  readonly llmUrl?: string | undefined;
  readonly llmApiKey?: string | undefined;
  readonly model?: string | undefined;
  readonly maxTokens: number;
  readonly maxWaitMs: number;
  readonly retryBaseMs?: number;
  readonly outageMs?: number;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

/** The model has answered, but even the second try is of no use. */
export class UnusableAnswerError extends Error {
  override readonly name = "UnusableAnswerError";
}

const MAX_DELAY_MS = 60_000;
const DEFAULT_OUTAGE_MS = 10 * 60_000;

function formatTime(time: number): string {
  return new Date(time).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
}

/** Questions of all workers to one model server: sits out pauses and insists on usable answers. */
export class ModelSession {
  readonly #options: ModelSessionOptions;
  #llm: LlmClient | undefined;
  #name: string | null;
  #requestCount = 0;
  #answerTimeMs = 0;
  /** The server has announced to be back then. */
  #pausedUntil = 0;
  /** Announced pauses since the last answer. */
  #pauses = 0;
  #lastAnswerAt = Date.now();

  constructor(options: ModelSessionOptions) {
    this.#options = options;
    this.#name = options.model ?? null;
  }

  /** `null` until it is known. */
  get name(): string | null {
    return this.#name;
  }

  get requestCount(): number {
    return this.#requestCount;
  }

  /** Of all answers together, without pauses. */
  get answerTimeMs(): number {
    return this.#answerTimeMs;
  }

  /** End of the last announced pause, as a point in time; 0 if there was none. */
  get pausedUntil(): number {
    return this.#pausedUntil;
  }

  /** Checks address and key, and finds the model if there is only one. */
  async connect(): Promise<LlmClient> {
    if (this.#llm !== undefined) {
      return this.#llm;
    }
    const { llmUrl, llmApiKey, signal } = this.#options;
    if (llmUrl === undefined) {
      throw new AiBatchSetupError("--llm-url fehlt");
    }
    const llm = new LlmClient({ url: llmUrl, apiKey: llmApiKey });
    let models: readonly string[] | null;
    try {
      // A wrong address should show soon.
      models = await this.#patiently(() => llm.listModels(signal), 0);
    } catch (err: unknown) {
      throw err instanceof LlmRequestError || err instanceof LlmUnavailableError
        ? new RunStoppedError(
            `Der KI-Server unter ${llmUrl} antwortet nicht wie erwartet: ${err.message}`,
          )
        : err;
    }
    if (this.#name === null) {
      if (models?.length !== 1) {
        throw new AiBatchSetupError(
          models === null || models.length === 0
            ? "Der KI-Server nennt kein Modell. Gib es mit --model an."
            : `Wähle mit --model eines der Modelle: ${models.join(", ")}`,
        );
      }
      this.#name = models[0]!;
    }
    this.#llm = llm;
    return llm;
  }

  /**
   * Asks until there is a usable answer: once more with twice the length if it was cut off, and
   * once more with the problems if it does not have the expected form. `beforeSend` runs right
   * before every request, after any pause; if it throws, nothing is sent.
   */
  async ask<T>(
    request: Omit<ChatRequest, "maxTokens">,
    parse: (content: string) => ParsedAnswer<T>,
    beforeSend?: () => Promise<void>,
  ): Promise<T> {
    const llm = await this.connect();
    let { messages } = request;
    let { maxTokens } = this.#options;
    let isRepair = false;
    for (;;) {
      const answer = await this.#patiently(async () => {
        await beforeSend?.();
        this.#requestCount += 1;
        const startedAt = Date.now();
        const received = await llm.chat(
          this.#name!,
          { ...request, messages, maxTokens },
          this.#options.signal,
        );
        this.#answerTimeMs += Date.now() - startedAt;
        return received;
      });
      if (answer.truncated) {
        if (maxTokens > this.#options.maxTokens) {
          throw new UnusableAnswerError(
            `Die Antwort war auch mit ${maxTokens} Token abgeschnitten; ein größerer Wert für --max-tokens hilft vielleicht`,
          );
        }
        maxTokens *= 2;
        continue;
      }

      let problems: readonly string[];
      try {
        const parsed = parse(answer.content);
        if (parsed.problems.length === 0 || isRepair) {
          return parsed.value;
        }
        ({ problems } = parsed);
      } catch (err: unknown) {
        if (!(err instanceof InvalidAnswerError)) {
          throw err;
        }
        if (isRepair) {
          throw new UnusableAnswerError(`Die Antwort war unbrauchbar: ${err.message}`);
        }
        ({ problems } = err);
      }
      isRepair = true;
      messages = [
        ...request.messages,
        { role: "assistant", content: answer.content || "(leer)" },
        {
          role: "user",
          content: `Diese Antwort lässt sich nicht verwenden:\n${problems.map((problem) => `- ${problem}`).join("\n")}\nSchicke die vollständige, berichtigte Antwort und nichts als das JSON.`,
        },
      ];
    }
  }

  /**
   * Repeats a request while the server is away. Announced pauses hold for all workers and may last
   * for hours; other failures are only put up with for `outageMs`, in which pauses do not count.
   */
  async #patiently<T>(
    send: () => Promise<T>,
    outageMs = this.#options.outageMs ?? DEFAULT_OUTAGE_MS,
  ): Promise<T> {
    let firstFailureAt: number | null = null;
    let failures = 0;
    let pausedMs = 0;
    for (;;) {
      const pausedFrom = Date.now();
      await this.#sleepUntil(() => this.#pausedUntil);
      if (firstFailureAt !== null) {
        pausedMs += Date.now() - pausedFrom;
      }
      const lastPause = this.#pausedUntil;
      try {
        const result = await send();
        this.#lastAnswerAt = Date.now();
        this.#pauses = 0;
        return result;
      } catch (err: unknown) {
        if (!(err instanceof LlmUnavailableError)) {
          throw err;
        }
        const now = Date.now();
        if (err.retryAt !== null) {
          // Otherwise another worker has met this pause first.
          if (this.#pausedUntil === lastPause) {
            this.#pauses += 1;
          }
          this.#pause(Math.max(err.retryAt, now + this.#delayAfter(this.#pauses)));
          continue;
        }
        failures += 1;
        firstFailureAt ??= now;
        if (failures >= 3 && now - firstFailureAt - pausedMs >= outageMs) {
          // If the others get answers, it is only this question that fails.
          throw this.#lastAnswerAt > firstFailureAt || outageMs === 0
            ? err
            : new RunStoppedError(`Der KI-Server ist ausgefallen: ${err.message}`);
        }
        const retryAt = now + this.#delayAfter(failures);
        await this.#sleepUntil(() => retryAt);
      }
    }
  }

  #delayAfter(failures: number): number {
    return Math.min((this.#options.retryBaseMs ?? 1000) * 2 ** (failures - 1), MAX_DELAY_MS);
  }

  #pause(until: number): void {
    const { maxWaitMs, log } = this.#options;
    if (until - this.#lastAnswerAt > maxWaitMs) {
      throw new RunStoppedError(
        `Der KI-Server ist erst ab ${formatTime(until)} wieder verfügbar. So lange wartet der Lauf nicht (--max-wait).`,
      );
    }
    if (until > this.#pausedUntil) {
      // All workers hit the same pause; one line is enough.
      if (until - this.#pausedUntil > 1000) {
        log(`Der KI-Server macht Pause. Es geht weiter ab ${formatTime(until)}.`);
      }
      this.#pausedUntil = until;
    }
  }

  /** In short steps: the computer may sleep in between, and the pause may be extended. */
  async #sleepUntil(time: () => number): Promise<void> {
    const { signal } = this.#options;
    for (let left = time() - Date.now(); left > 0; left = time() - Date.now()) {
      await delay(Math.min(left, MAX_DELAY_MS), undefined, { signal });
    }
    signal.throwIfAborted();
  }
}
