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
  /** The open request as the server knows it. */
  private request: OwnHelpRequest | null = null;
  /** What the server does not know about yet. */
  private unsentReport: HelpReport | null = null;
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
      return this.unsentReport !== null ? this.send(this.unsentReport) : this.load();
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
    const answer = await this.ask("DELETE", "/mine");
    if (answer?.status === 200 || answer?.status === 404) {
      this.isWithdrawing = false;
      this.unsentReport = null;
      this.request = null;
      this.show({ ...LOWERED_HAND, messageDe: "Meldung zurückgezogen." });
      return;
    }
    if (isRefused(answer)) {
      this.giveUp(`Zurückziehen fehlgeschlagen (HTTP ${answer?.status}).`);
      return;
    }
    this.isWithdrawing = true;
    this.show({
      ...this.state,
      messageDe:
        answer?.status === 401 ? `Noch nicht zurückgezogen. ${SIGNED_OUT_DE}` : NOT_WITHDRAWN_DE,
    });
  }

  private async send(report: HelpReport): Promise<void> {
    this.isWithdrawing = false;
    const answer = await this.ask("POST", "", report);
    if (answer !== null && (answer.status === 200 || answer.status === 201)) {
      this.unsentReport = null;
      this.request = answer.body as OwnHelpRequest;
      this.shownRequest = null;
      this.show({
        ...this.state,
        status: this.request.status,
        messageDe: describeRequest(this.request),
      });
      await this.load();
      return;
    }
    if (isRefused(answer)) {
      this.giveUp(`Meldung fehlgeschlagen (HTTP ${answer?.status}).`);
      return;
    }
    this.unsentReport = report;
    this.show({
      ...this.state,
      status: "unsent",
      messageDe: answer?.status === 401 ? `Noch nicht gesendet. ${SIGNED_OUT_DE}` : UNSENT_DE,
    });
  }

  /** The server has refused: nothing is left to repeat, and its own request counts again. */
  private giveUp(messageDe: string): void {
    this.isWithdrawing = false;
    this.unsentReport = null;
    this.show({ ...this.state, status: this.request?.status ?? "lowered", messageDe });
  }

  private async load(): Promise<void> {
    const answer = await this.ask("GET", "/mine");
    if (!this.hasAnswer && (answer?.status === 200 || isRefused(answer))) {
      this.hasAnswer = true;
      this.show(this.state);
    }
    if (answer?.status !== 200) {
      return;
    }
    const { request } = answer.body as { readonly request: OwnHelpRequest | null };
    if (request === null) {
      if (this.request !== null) {
        const { topicTag, note = "" } = this.request;
        this.request = null;
        this.shownRequest = null;
        const { draft } = this.state;
        const isDraftSent = draft.topicTag === topicTag && draft.note.trim() === note;
        this.show({
          ...LOWERED_HAND,
          draft: isDraftSent ? EMPTY_DRAFT : draft,
          messageDe:
            "Erledigt: Deine Meldung ist nicht mehr offen. Brauchst du noch Hilfe? Dann hebe die Hand noch einmal.",
        });
      }
      return;
    }
    this.request = request;
    // Without news the last message stays, for example that lowering the hand has failed.
    const shownRequest = `${request.id}:${request.status}:${request.position}`;
    if (shownRequest === this.shownRequest) {
      return;
    }
    this.shownRequest = shownRequest;
    const { topicTag, note = "" } = request;
    this.show({
      ...this.state,
      status: request.status,
      messageDe: describeRequest(request),
      // Never replaces what the learner has typed.
      ...(this.state.draft === EMPTY_DRAFT ? { draft: { topicTag, note } } : {}),
    });
  }

  /** `null`: no answer. */
  private async ask(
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
