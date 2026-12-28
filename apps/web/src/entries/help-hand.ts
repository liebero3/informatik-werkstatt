import { OIDE_API_PREFIX } from "@oide/contracts";
import { POLL_REQUEST_TIMEOUT_MS } from "../use-polling.js";

export type HelpTopicTag = "syntax" | "logic" | "pointers" | "sql" | "understanding" | "other";

export interface HelpReport {
  readonly topicTag: HelpTopicTag;
  readonly note?: string;
  readonly workspaceId?: string;
}

/** What stands in the help bar. */
export interface HelpDraft {
  readonly topicTag: HelpTopicTag;
  readonly note: string;
}

/** `unsent`: the learner wants help, but the server does not know about it yet. */
export type HelpHandStatus = "lowered" | "unsent" | "open" | "claimed";

export interface HelpHandState {
  readonly status: HelpHandStatus;
  readonly messageDe: string | null;
  /** What the learner reported, also before the page was reloaded. */
  readonly report: HelpReport | null;
  /** Belongs to the hand, so that it is gone together with the account. */
  readonly draft: HelpDraft;
}

interface OwnHelpRequest {
  readonly id: string;
  readonly status: "open" | "claimed";
  readonly topicTag: HelpTopicTag;
  readonly note?: string;
  readonly position?: number;
}

export interface HelpHandOptions {
  readonly courseId: string;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly onChange: () => void;
}

const EMPTY_DRAFT: HelpDraft = { topicTag: "understanding", note: "" };
export const LOWERED_HAND: HelpHandState = {
  status: "lowered",
  messageDe: null,
  report: null,
  draft: EMPTY_DRAFT,
};

const UNSENT_DE =
  "Noch nicht gesendet. Deine Meldung geht von selbst raus, sobald die Verbindung wieder da ist.";
const NOT_WITHDRAWN_DE =
  "Noch nicht zurückgezogen. Das passiert von selbst, sobald die Verbindung wieder da ist.";
const SIGNED_OUT_DE = "Deine Anmeldung ist abgelaufen. Bitte melde dich neu an.";

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** Trying again would not help. */
function isRefused(answer: Answer | null): boolean {
  return (
    answer !== null &&
    answer.status >= 400 &&
    answer.status < 500 &&
    answer.status !== 401 &&
    answer.status !== 429
  );
}

function describeRequest({ status, position }: OwnHelpRequest): string {
  if (status === "claimed") {
    return "Übernommen: Deine Lehrkraft kümmert sich um deine Frage.";
  }
  if (position === undefined) {
    return "Gemeldet.";
  }
  return position === 1
    ? "Gemeldet. Du bist als Nächstes dran."
    : `Gemeldet. Du bist Nr. ${position} in der Reihe.`;
}

/**
 * The raised hand of the signed-in learner in one course, kept in RAM only. It counts as raised
 * once the server has confirmed it, and as withdrawn likewise; until then `sync` tries again.
 */
export class HelpHand {
  state: HelpHandState = LOWERED_HAND;
  private readonly options: HelpHandOptions;
  /** The request the server has confirmed. */
  private requestId: string | null = null;
  private shownRequest: string | null = null;
  private isWithdrawing = false;
  /** Whether the server has said if a request is open, for example one from before a reload. */
  private hasAnswer = false;
  private queue: Promise<void> = Promise.resolve();
  private isDisposed = false;

  constructor(options: HelpHandOptions) {
    this.options = options;
  }

  /** Whether the server still has to be asked again and again. */
  get needsSync(): boolean {
    return this.state.status !== "lowered" || !this.hasAnswer;
  }

  setDraft(change: Partial<HelpDraft>): void {
    this.show({ ...this.state, draft: { ...this.state.draft, ...change } });
  }

  raise(report: HelpReport): Promise<void> {
    return this.enqueue(() => this.send(report));
  }

  lower(): Promise<void> {
    return this.enqueue(() => this.withdraw());
  }

  /** Finishes what the server has not confirmed yet, otherwise asks how the request is doing. */
  sync(): Promise<void> {
    return this.enqueue(() => {
      if (this.isWithdrawing) {
        return this.withdraw();
      }
      const { status, report } = this.state;
      return status === "unsent" && report !== null ? this.send(report) : this.load();
    });
  }

  /** After signing out nothing may be sent any more: the next person has another account. */
  dispose(): void {
    this.isDisposed = true;
  }

  /** One request after the other, so that no late answer replaces a newer one. */
  private enqueue(job: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(job);
    return this.queue;
  }

  /** Also asks for a request without an answer: it may have reached the server nevertheless. */
  private async withdraw(): Promise<void> {
    const answer = await this.request("DELETE", "/mine");
    if (answer?.status === 200 || answer?.status === 404) {
      this.isWithdrawing = false;
      this.requestId = null;
      this.show({ ...LOWERED_HAND, messageDe: "Meldung zurückgezogen." });
      return;
    }
    this.isWithdrawing = !isRefused(answer);
    this.show({
      ...this.state,
      messageDe: isRefused(answer)
        ? `Zurückziehen fehlgeschlagen (HTTP ${answer?.status}).`
        : answer?.status === 401
          ? `Noch nicht zurückgezogen. ${SIGNED_OUT_DE}`
          : NOT_WITHDRAWN_DE,
    });
  }

  private async send(report: HelpReport): Promise<void> {
    this.isWithdrawing = false;
    const answer = await this.request("POST", "", report);
    this.shownRequest = null;
    if (answer !== null && (answer.status === 200 || answer.status === 201)) {
      const request = answer.body as OwnHelpRequest;
      this.requestId = request.id;
      this.show({
        ...this.state,
        status: request.status,
        messageDe: describeRequest(request),
        report,
      });
      await this.load();
      return;
    }
    if (isRefused(answer)) {
      this.show({
        ...this.state,
        status: this.requestId === null ? "lowered" : "open",
        messageDe: `Meldung fehlgeschlagen (HTTP ${answer?.status}).`,
        report,
      });
      return;
    }
    this.show({
      ...this.state,
      status: "unsent",
      messageDe: answer?.status === 401 ? `Noch nicht gesendet. ${SIGNED_OUT_DE}` : UNSENT_DE,
      report,
    });
  }

  private async load(): Promise<void> {
    const answer = await this.request("GET", "/mine");
    if (!this.hasAnswer && (answer?.status === 200 || isRefused(answer))) {
      this.hasAnswer = true;
      this.show(this.state);
    }
    if (answer?.status !== 200) {
      return;
    }
    const { request } = answer.body as { readonly request: OwnHelpRequest | null };
    if (request === null) {
      if (this.requestId !== null) {
        this.requestId = null;
        this.shownRequest = null;
        const { draft, report } = this.state;
        const isDraftSent =
          draft.topicTag === report?.topicTag && draft.note.trim() === (report.note ?? "");
        this.show({
          ...LOWERED_HAND,
          draft: isDraftSent ? EMPTY_DRAFT : draft,
          messageDe:
            "Erledigt: Deine Meldung ist nicht mehr offen. Brauchst du noch Hilfe? Dann hebe die Hand noch einmal.",
        });
      }
      return;
    }
    // Without news the last message stays, for example that lowering the hand has failed.
    const shownRequest = `${request.id}:${request.status}:${request.position}`;
    if (shownRequest === this.shownRequest) {
      return;
    }
    this.shownRequest = shownRequest;
    const isKnown = request.id === this.requestId;
    this.requestId = request.id;
    const { topicTag, note } = request;
    this.show({
      ...this.state,
      status: request.status,
      messageDe: describeRequest(request),
      ...(isKnown ? {} : { report: { topicTag, ...(note !== undefined ? { note } : {}) } }),
      // Never replaces what the learner has typed.
      ...(this.state.draft === EMPTY_DRAFT ? { draft: { topicTag, note: note ?? "" } } : {}),
    });
  }

  /** `null`: no answer. */
  private async request(
    method: "GET" | "POST" | "DELETE",
    path: "" | "/mine",
    body?: object,
  ): Promise<Answer | null> {
    if (this.isDisposed) {
      return null;
    }
    const { apiFetch, courseId } = this.options;
    try {
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/help-requests${path}`,
        {
          method,
          signal: AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS),
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
      );
      return { status: res.status, body: res.ok ? await res.json() : null };
    } catch {
      return null;
    }
  }

  private show(state: HelpHandState): void {
    if (!this.isDisposed) {
      this.state = state;
      this.options.onChange();
    }
  }
}
