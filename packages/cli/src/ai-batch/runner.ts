import { createHash } from "node:crypto";
import path from "node:path";
import type {
  AgentAssignmentContext,
  AgentHintInput,
  AgentHintResult,
  AgentMeResponse,
  AgentSubmission,
} from "@oide/contracts";
import {
  HINTS_SCHEMA,
  PLENUM_SCHEMA,
  clusterKeyOf,
  parseHints,
  parsePlenumText,
  type GroupHint,
} from "./answer.js";
import { Checkpoint, lockCheckpoint } from "./checkpoint.js";
import { AiBatchSetupError, RunStoppedError } from "./errors.js";
import { LlmRequestError, LlmUnavailableError, type ChatMessage } from "./llm-client.js";
import { ModelSession, UnusableAnswerError } from "./model-session.js";
import { buildPlenumMessages, buildSubmissionMessage, buildTaskMessage, hasTextLines } from "./prompt.js";
import {
  groupSubmissions,
  prepareSubmissions,
  type PreparedSubmission,
  type SubmissionGroup,
} from "./submission-group.js";
import { WerkstattClient, WerkstattError } from "./werkstatt-client.js";

export interface AiBatchOptions {
  readonly apiUrl: string;
  readonly agentToken: string;
  /** Slug of the assignment. */
  readonly assignment: string;
  readonly courseSlug?: string | undefined;
  /** Only a dry run works without. */
  readonly llmUrl?: string | undefined;
  readonly llmApiKey?: string | undefined;
  /** Not needed if the server only has one. */
  readonly model?: string | undefined;
  readonly concurrency: number;
  readonly maxTokens: number;
  /** Longest time without an answer while the model server announces when it is back. */
  readonly maxWaitMs: number;
  /** Used as is; otherwise the run picks a file in `stateDir`. */
  readonly stateFile?: string | undefined;
  readonly stateDir: string;
  /** Ask again about submissions that are done. */
  readonly redo: boolean;
  readonly dryRun: boolean;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  /** First waiting time before a request is repeated. */
  readonly retryBaseMs?: number;
  /** How long failures of the model server without an announcement are put up with. */
  readonly outageMs?: number;
  /** Before a question is sent, the submissions are listed again if the last time is longer ago. */
  readonly listMaxAgeMs?: number;
}

export interface AiBatchReport {
  readonly dryRun: boolean;
  /** What was done before is forgotten: with `--redo` the next run would start over again. */
  readonly redo: boolean;
  readonly assignment: string;
  readonly title: string;
  readonly model: string | null;
  readonly stateFile: string;
  readonly submissions: {
    /** Without those that were withdrawn during the run, by an objection or by deleting them. */
    readonly total: number;
    /** Not part of `total`; also those whose learner has objected during the run. */
    readonly omittedByAiOptOut: number;
    /** Nothing but the starter files: nobody has worked on them. */
    readonly unchanged: number;
    /** Done by an earlier run. */
    readonly doneBefore: number;
    /** Left for this run. */
    readonly open: number;
    readonly done: number;
    /** The learner has gone on working. */
    readonly changedMeanwhile: number;
    readonly failed: number;
  };
  /** Submissions with the same code are one question. */
  readonly questions: number;
  readonly llmRequests: number;
  readonly hints: {
    readonly created: number;
    readonly replaced: number;
    readonly duplicate: number;
    /** Published, edited or resolved by the teacher; they stay as they are. */
    readonly alreadyHandled: number;
    /** Open drafts of earlier runs that no new hint has replaced; an agent cannot withdraw them. */
    readonly leftOver: number;
  };
  readonly plenum: "saved" | "unchanged" | "no_common_mistakes" | "not_allowed" | "failed" | "skipped";
  readonly failures: readonly { readonly submissionIds: readonly string[]; readonly reason: string }[];
  /** Why the run ended early; the same command goes on. */
  readonly stopped: string | null;
}

/** If the first questions all fail, the setup is to blame, and the rest is not worth waiting for. */
const MAX_FAILURES_WITHOUT_SUCCESS = 3;
/** The same for a setup that has worked before: single questions may well fail. */
const MAX_FAILURES_IN_A_ROW = 10;
const DEFAULT_LIST_MAX_AGE_MS = 5 * 60_000;
const MAX_KNOWN_MISTAKES = 40;
const MAX_CLUSTERS = 8;
/** Below that a mistake would point at one person. */
const MIN_CLUSTER_SIZE = 2;

export function count(amount: number, one: string, many: string): string {
  return `${amount} ${amount === 1 ? one : many}`;
}

/** Other questions may well be answered; everything else ends the run. */
function isAboutOneQuestion(
  err: unknown,
): err is UnusableAnswerError | LlmUnavailableError | LlmRequestError {
  return (
    err instanceof UnusableAnswerError ||
    err instanceof LlmUnavailableError ||
    (err instanceof LlmRequestError && !err.isSetupError)
  );
}

/**
 * Asks a language model about all submissions of an assignment and stores the answers as drafts
 * for the teacher. What is done is noted after every submission: after an interruption the same
 * call goes on where it was.
 */
export async function runAiBatch(options: AiBatchOptions): Promise<AiBatchReport> {
  const werkstatt = new WerkstattClient({
    apiUrl: options.apiUrl,
    agentToken: options.agentToken,
    signal: options.signal,
    retryBaseMs: options.retryBaseMs ?? 1000,
  });
  const me = await werkstatt.whoAmI();
  for (const scope of ["submissions:read", "hints:draft"] as const) {
    if (!me.scopes.includes(scope)) {
      throw new AiBatchSetupError(`Dem Agent-Schlüssel fehlt die Berechtigung ${scope}`);
    }
  }
  const context = await findAssignment(werkstatt, options);
  const listedAt = Date.now();
  const { submissions, omittedByAiOptOut } = await werkstatt.listSubmissions(context.assignmentId);

  const scope = {
    apiUrl: options.apiUrl,
    keyId: me.keyId,
    assignmentId: context.assignmentId,
  };
  const stateFile =
    options.stateFile ??
    path.join(options.stateDir, `${sha256(JSON.stringify(scope)).slice(0, 16)}.json`);
  const unlock = options.dryRun ? () => {} : await lockCheckpoint(stateFile);
  try {
    const checkpoint = Checkpoint.open(stateFile, scope, options.redo);
    const run = new AiBatchRun({
      options,
      werkstatt,
      me,
      context,
      submissions,
      omittedByAiOptOut,
      listedAt,
      checkpoint,
      stateFile,
    });
    return await run.execute();
  } finally {
    unlock();
  }
}

async function findAssignment(
  werkstatt: WerkstattClient,
  { assignment, courseSlug }: AiBatchOptions,
): Promise<AgentAssignmentContext> {
  try {
    return await werkstatt.readContext(assignment, courseSlug);
  } catch (err: unknown) {
    if (!(err instanceof WerkstattError)) {
      throw err;
    }
    if (err.code === "ambiguous_assignment") {
      const courses = (await werkstatt.listAssignments())
        .filter((entry) => entry.slug === assignment)
        .map((entry) => `  --course ${entry.courseSlug}`);
      throw new AiBatchSetupError(
        [`Die Aufgabe „${assignment}“ gibt es in mehreren Kursen. Wähle einen davon:`, ...courses].join(
          "\n",
        ),
      );
    }
    if (err.status !== 404) {
      throw err;
    }
    const known = (await werkstatt.listAssignments()).map(
      (entry) => `  ${entry.slug}  (Kurs ${entry.courseSlug})`,
    );
    throw new AiBatchSetupError(
      [
        `Die Aufgabe „${assignment}“ gibt es nicht, oder sie ist eine laufende Klausur.`,
        ...(known.length > 0 ? ["Dieser Schlüssel darf lesen:", ...known] : []),
      ].join("\n"),
    );
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Somebody has changed or withdrawn a submission of this question; it has not been sent. */
class OutdatedQuestionError extends Error {
  override readonly name = "OutdatedQuestionError";
}

function isWithdrawn(code: string): boolean {
  return (
    code === "ai_opt_out_enforced" || code === "not_found" || code === "invalid_submission_id"
  );
}

/** `ai-batch:<hint>`, and `ai-batch:<hint>:<round>` from the second round on. */
function toHintKey(hint: number, round: number): string {
  return round === 1 ? `ai-batch:${hint}` : `ai-batch:${hint}:${round}`;
}

interface MistakeCluster {
  readonly label: string;
  readonly clusterKey: string;
  readonly submissionIds: string[];
}

/**
 * `unchanged` has nothing but the starter files, `doneBefore` was done by an earlier run. The others
 * were left for this run: `changed` ones have been edited in the meantime.
 */
type SubmissionState = "unchanged" | "doneBefore" | "open" | "done" | "changed" | "failed";

interface RunInput {
  readonly options: AiBatchOptions;
  readonly werkstatt: WerkstattClient;
  readonly me: AgentMeResponse;
  readonly context: AgentAssignmentContext;
  readonly submissions: readonly AgentSubmission[];
  readonly omittedByAiOptOut: number;
  /** When `submissions` was requested. */
  readonly listedAt: number;
  readonly checkpoint: Checkpoint;
  readonly stateFile: string;
}

class AiBatchRun {
  readonly #input: RunInput;
  readonly #options: AiBatchOptions;
  readonly #taskMessage: ChatMessage;
  /** By ID, as listed the last time; without `prepared` nobody has worked on them. */
  #listed: Map<string, { readonly prepared: PreparedSubmission | undefined }>;
  #listedAt: number;
  #refreshing: Promise<void> | undefined;
  /** Questions nobody works on yet. */
  #queue: SubmissionGroup[];
  /** Latest round by submission and hint, from the keys of the stored hints. */
  readonly #hintRounds = new Map<string, number>();
  /** Labels by `clusterKey`, in the order in which they came up. */
  readonly #mistakes = new Map<string, string>();
  readonly #failures: { submissionIds: string[]; reason: string }[] = [];
  /** Numbers of the hints that were open drafts when the run began, by submission. */
  readonly #openDrafts = new Map<string, number[]>();
  readonly #hints = { created: 0, replaced: 0, duplicate: 0, alreadyHandled: 0, leftOver: 0 };
  /** Since the last usable answer, without questions that have failed in an earlier run too. */
  #newFailuresInARow = 0;
  /** Ends requests of the other workers once one of them has given up. */
  readonly #stop = new AbortController();
  readonly #model: ModelSession;

  #plenum: AiBatchReport["plenum"] = "skipped";
  #stopped: string | null = null;
  #omittedByAiOptOut: number;
  /** By ID, for the report; without those that are withdrawn or were handed in during the run. */
  readonly #states: Map<string, SubmissionState>;
  #questionCount: number;
  #answeredGroups = 0;

  constructor(input: RunInput) {
    const { options, context, submissions } = input;
    this.#listedAt = input.listedAt;
    this.#omittedByAiOptOut = input.omittedByAiOptOut;
    this.#input = input;
    this.#options = options;
    this.#model = new ModelSession({
      ...options,
      signal: AbortSignal.any([options.signal, this.#stop.signal]),
    });
    this.#taskMessage = buildTaskMessage(context);
    this.#listed = this.#index(submissions);
    this.#rememberFinished();
    const workedOn = this.#listWorkedOn();
    const open = workedOn.filter(({ submission }) => this.#findFinished(submission) === undefined);
    this.#states = new Map([
      ...submissions.map(({ submissionId }) => [submissionId, "unchanged"] as const),
      ...workedOn.map(({ submission }) => [submission.submissionId, "doneBefore"] as const),
      ...open.map(({ submission }) => [submission.submissionId, "open"] as const),
    ]);
    this.#queue = this.#toQuestions(open);
    this.#questionCount = this.#queue.length;
  }

  #index(submissions: readonly AgentSubmission[]) {
    const prepared = new Map(
      prepareSubmissions(this.#input.context, submissions).map((entry) => [
        entry.submission.submissionId,
        entry,
      ]),
    );
    return new Map(
      submissions.map(({ submissionId }) => [
        submissionId,
        { prepared: prepared.get(submissionId) },
      ]),
    );
  }

  #countStates(...states: readonly SubmissionState[]): number {
    return [...this.#states.values()].filter((state) => states.includes(state)).length;
  }

  /** What was left for this run, whatever has become of it. */
  get #openCount(): number {
    return this.#countStates("open", "done", "changed", "failed");
  }

  #setState(submissionId: string, state: SubmissionState): void {
    // It may have been withdrawn in the meantime.
    if (this.#states.has(submissionId)) {
      this.#states.set(submissionId, state);
    }
  }

  #listWorkedOn(): readonly PreparedSubmission[] {
    return [...this.#listed.values()].flatMap(({ prepared }) => prepared ?? []);
  }

  /** What has failed before comes last: it may fail again and must not keep the others waiting. */
  #toQuestions(submissions: readonly PreparedSubmission[]): SubmissionGroup[] {
    const { checkpoint } = this.#input;
    const rankOf = (group: SubmissionGroup) =>
      Math.max(...group.members.map((m) => checkpoint.failureRank(m.submission.submissionId)));
    return groupSubmissions(submissions).toSorted((a, b) => rankOf(a) - rankOf(b));
  }

  async execute(): Promise<AiBatchReport> {
    const { options } = this.#input;
    this.#logPlan();
    if (options.dryRun) {
      return this.#report();
    }
    try {
      this.#forgetWithdrawn();
      if (this.#queue.length > 0) {
        await this.#answerGroups();
      }
      await this.#preparePlenum();
    } catch (err: unknown) {
      if (options.signal.aborted) {
        this.#stopped = "Abgebrochen.";
      } else if (err instanceof RunStoppedError) {
        this.#stopped = err.message;
      } else if (err instanceof LlmRequestError) {
        this.#stopped = `Der KI-Server lehnt die Anfrage ab (${err.message}). Stimmen --llm-url (meist mit /v1 am Ende), --model und der Schlüssel?`;
      } else if (err instanceof WerkstattError) {
        this.#stopped = `Die Werkstatt hat eine Anfrage abgelehnt oder nicht beantwortet: ${err.message}`;
      } else {
        throw err;
      }
    }
    return this.#report();
  }

  /** Drops submissions that are deleted or whose learner objects by now, and saves the progress. */
  #forgetWithdrawn(): void {
    for (const submissionId of this.#states.keys()) {
      if (!this.#listed.has(submissionId)) {
        this.#states.delete(submissionId);
      }
    }
    this.#input.checkpoint.retainOnly(new Set(this.#listed.keys()));
  }

  #findFinished({ submissionId, contentRevision }: AgentSubmission) {
    const { checkpoint, context } = this.#input;
    return checkpoint.find(submissionId, contentRevision, context.revision);
  }

  /** After every listing: a submission may be back to a state an earlier run has finished. */
  #rememberFinished(): void {
    for (const { submission } of this.#listWorkedOn()) {
      this.#rememberMistakes(this.#findFinished(submission)?.mistakes ?? []);
    }
  }

  #rememberMistakes(labels: readonly string[]): void {
    for (const label of labels) {
      const key = clusterKeyOf(label);
      if (!this.#mistakes.has(key)) {
        this.#mistakes.set(key, label);
      }
    }
  }

  #logPlan(): void {
    const { log, llmUrl } = this.#options;
    const { context, submissions } = this.#input;
    log(`Aufgabe „${context.title}“ (${context.slug}, Kurs ${context.courseSlug})`);
    log(
      `${count(submissions.length, "Abgabe", "Abgaben")}: ${this.#countStates("unchanged")} unbearbeitet, ${this.#countStates("doneBefore")} schon ausgewertet, ${this.#openCount} offen.`,
    );
    if (this.#openCount > 0) {
      log(`Gleicher Code zählt einmal: ${count(this.#questionCount, "Frage", "Fragen")} an das KI-Modell.`);
      if (llmUrl !== undefined) {
        log(
          `Der Code geht mit Platzhaltern statt bekannter Namen an ${new URL(llmUrl).host}. Andere persönliche Angaben können noch darin stehen.`,
        );
      }
    }
  }

  // ---- Questions about submissions -------------------------------------------------------------

  async #answerGroups(): Promise<void> {
    await this.#model.connect();
    await this.#readStoredHints();
    const { signal } = this.#stop;
    const running = new Set<Promise<void>>();
    const work = async () => {
      for (let group; !signal.aborted && (group = this.#queue.shift()) !== undefined; ) {
        const answer = this.#answerGroup(group).then(
          () => this.#logProgress(),
          (err: unknown) => {
            // Only the first one counts: the others fail because they are stopped.
            this.#stop.abort(err);
          },
        );
        running.add(answer);
        await answer;
        running.delete(answer);
        if (this.#seemsUseless()) {
          // One good answer to the questions on the way is enough to go on.
          await Promise.all(running);
        }
        if (this.#seemsUseless()) {
          const what = this.#isProven
            ? `Die letzten ${this.#newFailuresInARow} neuen Fragen wurden nicht brauchbar beantwortet.`
            : `Keine der ersten ${this.#failures.length} Fragen wurde brauchbar beantwortet.`;
          this.#stop.abort(
            new RunStoppedError(`${what} Zuletzt: ${this.#failures.at(-1)!.reason}`),
          );
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(this.#options.concurrency, this.#queue.length) }, work),
    );
    signal.throwIfAborted();
  }

  /** Only failures so far, or too many in a row if this model has given usable answers before. */
  #seemsUseless(): boolean {
    return this.#isProven
      ? this.#newFailuresInARow >= MAX_FAILURES_IN_A_ROW
      : this.#failures.length >= MAX_FAILURES_WITHOUT_SUCCESS;
  }

  get #isProven(): boolean {
    return this.#input.checkpoint.workingSetup === this.#setup;
  }

  get #setup(): string {
    return sha256(JSON.stringify([this.#options.llmUrl, this.#model.name]));
  }

  /**
   * Runs right before a question is sent, which may be hours after the submissions were listed:
   * code of learners who object by now must not be sent, and outdated code is not worth a question.
   */
  async #checkUpToDate({ members }: SubmissionGroup): Promise<void> {
    const maxAge = this.#options.listMaxAgeMs ?? DEFAULT_LIST_MAX_AGE_MS;
    if (this.#listedAt < Math.max(this.#model.pausedUntil, Date.now() - maxAge)) {
      this.#refreshing ??= this.#refresh().finally(() => {
        this.#refreshing = undefined;
      });
      await this.#refreshing;
    }
    const isCurrent = ({ submission }: PreparedSubmission) =>
      this.#listed.get(submission.submissionId)?.prepared?.submission.contentRevision ===
      submission.contentRevision;
    if (!members.every(isCurrent)) {
      throw new OutdatedQuestionError();
    }
  }

  async #refresh(): Promise<void> {
    const { werkstatt, context } = this.#input;
    const listedAt = Date.now();
    const { submissions, omittedByAiOptOut } = await werkstatt.listSubmissions(
      context.assignmentId,
    );
    this.#listed = this.#index(submissions);
    this.#listedAt = listedAt;
    this.#omittedByAiOptOut = omittedByAiOptOut;
    this.#forgetWithdrawn();
    this.#rememberFinished();
    const queue = this.#queue;
    this.#queue = this.#updateQuestions(queue);
    this.#questionCount += this.#queue.length - queue.length;
  }

  /** The same submissions as they are now, without those that are withdrawn, reset or done. */
  #updateQuestions(groups: readonly SubmissionGroup[]): SubmissionGroup[] {
    const current = groups
      .flatMap((group) => group.members)
      .flatMap(({ submission }) => {
        const { submissionId } = submission;
        const prepared = this.#listed.get(submissionId)?.prepared;
        if (prepared === undefined) {
          this.#setState(submissionId, "unchanged");
          return [];
        }
        if (this.#findFinished(prepared.submission) !== undefined) {
          this.#setState(submissionId, "doneBefore");
          return [];
        }
        return prepared;
      });
    return this.#toQuestions(current);
  }

  async #answerGroup(group: SubmissionGroup): Promise<void> {
    const shown = group.members[0]!;
    let hints: readonly GroupHint[];
    try {
      hints = await this.#model.ask(
        {
          schemaName: "hints",
          schema: HINTS_SCHEMA,
          messages: [
            this.#taskMessage,
            buildSubmissionMessage(shown, [...this.#mistakes.values()].slice(0, MAX_KNOWN_MISTAKES)),
          ],
        },
        (content) =>
          parseHints(content, shown, hasTextLines(shown.submission.moduleKind)),
        () => this.#checkUpToDate(group),
      );
    } catch (err: unknown) {
      if (err instanceof OutdatedQuestionError) {
        const updated = this.#updateQuestions([group]);
        this.#queue.unshift(...updated);
        this.#questionCount += updated.length - 1;
        return;
      }
      this.#noteFailure(group, err);
      return;
    }
    this.#input.checkpoint.noteUsableAnswer(this.#setup);
    this.#newFailuresInARow = 0;
    this.#rememberMistakes(hints.flatMap((hint) => hint.mistake ?? []));
    for (const member of group.members) {
      await this.#deliver(member, hints);
    }
    this.#answeredGroups += 1;
  }

  /** Throws `err` again unless it is only about this question. */
  #noteFailure(group: SubmissionGroup, err: unknown): void {
    if (!isAboutOneQuestion(err)) {
      throw err;
    }
    const submissionIds = group.members.map((member) => member.submission.submissionId);
    const { checkpoint } = this.#input;
    if (submissionIds.every((id) => checkpoint.failureRank(id) === -1)) {
      this.#newFailuresInARow += 1;
    }
    this.#failures.push({ submissionIds, reason: err.message });
    for (const submissionId of submissionIds) {
      this.#setState(submissionId, "failed");
    }
    checkpoint.noteFailure(submissionIds);
  }

  #logProgress(): void {
    const settled = this.#answeredGroups + this.#failures.length;
    const remaining = this.#questionCount - settled;
    const minutes = Math.ceil(
      (remaining * this.#model.answerTimeMs) /
        Math.max(1, this.#answeredGroups) /
        this.#options.concurrency /
        60_000,
    );
    this.#options.log(
      [
        `${settled} von ${this.#questionCount} Fragen erledigt`,
        `${this.#countStates("done")} von ${this.#openCount} Abgaben fertig`,
        ...(this.#failures.length > 0 ? [`${this.#failures.length} fehlgeschlagen`] : []),
        ...(remaining > 0 && this.#answeredGroups > 0
          ? [`noch etwa ${count(minutes, "Minute", "Minuten")}`]
          : []),
      ].join(", "),
    );
  }

  // ---- Drafts ----------------------------------------------------------------------------------

  async #deliver(member: PreparedSubmission, hints: readonly GroupHint[]): Promise<void> {
    const { werkstatt, context, checkpoint } = this.#input;
    const { submissionId, contentRevision } = member.submission;
    const results = await this.#storeHints(member, hints);

    let isChanged = false;
    for (const result of results) {
      if (result.status !== "rejected") {
        this.#hints[result.status] += 1;
      } else if (result.code === "already_handled") {
        this.#hints.alreadyHandled += 1;
      } else if (result.code === "invalid_hint" || result.code === "idempotency_key_reused") {
        throw new RunStoppedError(`Die Werkstatt nimmt einen Hinweis nicht an: ${result.message}`);
      } else if (isWithdrawn(result.code)) {
        this.#noteWithdrawal(submissionId, result.code);
        return;
      } else {
        isChanged = true;
      }
    }
    if (!isChanged) {
      const ack = await werkstatt.acknowledge(context.assignmentId, {
        submissionId,
        contentRevision,
      });
      if (ack.status === "rejected") {
        this.#noteWithdrawal(submissionId, ack.code);
        return;
      }
      isChanged = !ack.isCurrent;
    }
    if (isChanged) {
      this.#setState(submissionId, "changed");
      return;
    }
    checkpoint.finish(submissionId, {
      contentRevision,
      taskRevision: context.revision,
      mistakes: [...new Set(hints.flatMap((hint) => hint.mistake ?? []))],
    });
    this.#setState(submissionId, "done");
    this.#hints.leftOver += (this.#openDrafts.get(submissionId) ?? []).filter(
      (number) => number > hints.length,
    ).length;
  }

  /** The learner objects by now, or the submission is deleted: it does not count any more. */
  #noteWithdrawal(submissionId: string, code: string): void {
    // If it is not listed any more, `omittedByAiOptOut` of that listing has it already.
    if (this.#listed.delete(submissionId) && code === "ai_opt_out_enforced") {
      this.#omittedByAiOptOut += 1;
    }
    this.#forgetWithdrawn();
  }

  async #readStoredHints(): Promise<void> {
    const { werkstatt, context } = this.#input;
    for (const stored of await werkstatt.listHints(context.assignmentId)) {
      const { submissionId, idempotencyKey } = stored;
      const [, hint, round = "1"] = /^ai-batch:(\d+)(?::(\d+))?$/.exec(idempotencyKey ?? "") ?? [];
      if (hint !== undefined) {
        const place = `${submissionId} ${hint}`;
        this.#hintRounds.set(place, Math.max(Number(round), this.#hintRounds.get(place) ?? 1));
        if (stored.visibility === "draft" && stored.status === "open") {
          const numbers = this.#openDrafts.get(submissionId) ?? [];
          this.#openDrafts.set(submissionId, [...numbers, Number(hint)]);
        }
      }
    }
  }

  /**
   * The keys count the hints of a submission: a draft nobody has touched is replaced when the
   * learner has gone on working. If the teacher has dealt with it, the next hint starts a new round
   * and is replaced in turn, but there is no new round for the same code.
   */
  async #storeHints(
    member: PreparedSubmission,
    hints: readonly GroupHint[],
  ): Promise<readonly AgentHintResult[]> {
    if (hints.length === 0) {
      return [];
    }
    const { werkstatt, context } = this.#input;
    const { submissionId, pending } = member.submission;
    const settled: AgentHintResult[] = [];
    let waiting = hints.map((hint, index) => ({
      hint,
      number: index + 1,
      round: this.#hintRounds.get(`${submissionId} ${index + 1}`) ?? 1,
    }));
    while (waiting.length > 0) {
      const results = await werkstatt.createHints(
        context.assignmentId,
        waiting.map(({ hint, number, round }) =>
          this.#toInput(member, hint, toHintKey(number, round)),
        ),
      );
      const isHandled = (result: AgentHintResult) =>
        pending && result.status === "rejected" && result.code === "already_handled";
      settled.push(...results.filter((result) => !isHandled(result)));
      waiting = waiting
        .filter((_entry, index) => isHandled(results[index]!))
        .map((entry) => ({ ...entry, round: entry.round + 1 }));
    }
    return settled;
  }

  #toInput(
    { submission, files }: PreparedSubmission,
    { anchor, category, mistake, title, body }: GroupHint,
    idempotencyKey: string,
  ): AgentHintInput {
    const file = anchor === null ? undefined : files[anchor.fileIndex]!;
    let target: Pick<AgentHintInput, "targetRef" | "baseSha256"> = {
      targetRef: { kind: "workspace_root" },
    };
    if (anchor !== null && file !== undefined) {
      const endLine = file.codeLines[anchor.lastCodeLine]!;
      target = {
        targetRef: {
          kind: "text_range",
          filePath: file.path,
          startLine: file.codeLines[anchor.firstCodeLine]!,
          startCol: 1,
          endLine,
          endCol: file.lines[endLine - 1]!.length + 1,
        },
        baseSha256: file.sha256,
      };
    }
    return {
      submissionId: submission.submissionId,
      ...target,
      idempotencyKey,
      visibility: "draft",
      category,
      ...(mistake !== null ? { clusterKey: clusterKeyOf(mistake) } : {}),
      title,
      body,
    };
  }

  // ---- Plenum ----------------------------------------------------------------------------------

  async #preparePlenum(): Promise<void> {
    const { me, context, checkpoint } = this.#input;
    if (!me.scopes.includes("plenum:draft")) {
      this.#plenum = "not_allowed";
      return;
    }
    // Learners may have opted out since the submissions were listed; the Werkstatt names them.
    const excluded = new Set<string>();
    for (;;) {
      const workedOn = this.#listWorkedOn().map(({ submission }) => submission);
      const evaluated = workedOn.filter(
        (submission) =>
          !submission.showcaseOptOut &&
          !excluded.has(submission.submissionId) &&
          this.#findFinished(submission) !== undefined,
      );
      const clusters = this.#findClusters(evaluated);
      if (clusters.length === 0) {
        this.#plenum = "no_common_mistakes";
        return;
      }
      const basis = sha256(JSON.stringify([context.revision, evaluated.length, clusters]));
      if (basis === checkpoint.plenumBasis) {
        this.#plenum = "unchanged";
        return;
      }
      try {
        await this.#savePlenumDraft(evaluated.length, workedOn.length, clusters);
      } catch (err: unknown) {
        if (err instanceof WerkstattError && err.submissionId !== undefined) {
          excluded.add(err.submissionId);
          if (isWithdrawn(err.code)) {
            this.#noteWithdrawal(err.submissionId, err.code);
          }
          continue;
        }
        if (this.#options.signal.aborted || !isAboutOneQuestion(err)) {
          throw err;
        }
        this.#plenum = "failed";
        this.#failures.push({ submissionIds: [], reason: `Plenums-Entwurf: ${err.message}` });
        return;
      }
      checkpoint.finishPlenum(basis);
      this.#plenum = "saved";
      return;
    }
  }

  #findClusters(evaluated: readonly AgentSubmission[]): MistakeCluster[] {
    const submissionIds = new Map<string, string[]>();
    for (const submission of evaluated) {
      const labels = this.#findFinished(submission)?.mistakes ?? [];
      for (const clusterKey of new Set(labels.map(clusterKeyOf))) {
        const ids = submissionIds.get(clusterKey) ?? [];
        ids.push(submission.submissionId);
        submissionIds.set(clusterKey, ids);
      }
    }
    return [...submissionIds]
      .filter(([, ids]) => ids.length >= MIN_CLUSTER_SIZE)
      .sort(([, a], [, b]) => b.length - a.length)
      .slice(0, MAX_CLUSTERS)
      .map(([clusterKey, ids]) => ({
        label: this.#mistakes.get(clusterKey)!,
        clusterKey,
        submissionIds: ids,
      }));
  }

  async #savePlenumDraft(
    evaluatedCount: number,
    workedOnCount: number,
    clusters: MistakeCluster[],
  ): Promise<void> {
    const { werkstatt, context } = this.#input;
    const text = await this.#model.ask(
      {
        schemaName: "plenum",
        schema: PLENUM_SCHEMA,
        messages: buildPlenumMessages(
          context,
          evaluatedCount,
          clusters.map(({ label, submissionIds }) => ({ label, count: submissionIds.length })),
        ),
      },
      parsePlenumText,
    );
    const draft = {
      modelLabel: this.#model.name!.slice(0, 120),
      summaryMd: `Ausgewertet: ${evaluatedCount} von ${workedOnCount} bearbeiteten Abgaben.\n\n${text.summary}`,
      guideQuestion: text.guideQuestion,
      // Which solutions to show is up to the teacher.
      selectedSubmissionIds: [],
      clusters,
    };
    for (let round = 1; ; round += 1) {
      const idempotencyKey = round === 1 ? "ai-batch" : `ai-batch:${round}`;
      try {
        await werkstatt.savePlenumDraft(context.assignmentId, { ...draft, idempotencyKey });
        return;
      } catch (err: unknown) {
        // The teacher uses that draft; it stays as it is.
        if (!(err instanceof WerkstattError) || err.code !== "already_handled") {
          throw err;
        }
      }
    }
  }

  #report(): AiBatchReport {
    const { context, stateFile, checkpoint } = this.#input;
    // Those of withdrawn submissions concern nobody any more; the plenum draft names none.
    const isCounted = (submissionId: string) => this.#states.has(submissionId);
    const failures = this.#failures
      .filter(({ submissionIds }) => submissionIds.length === 0 || submissionIds.some(isCounted))
      .map((failure) => ({ ...failure, submissionIds: failure.submissionIds.filter(isCounted) }));
    return {
      dryRun: this.#options.dryRun,
      redo: this.#options.redo && !checkpoint.isAboutToRestart,
      assignment: context.slug,
      title: context.title,
      model: this.#model.name,
      stateFile,
      submissions: {
        total: this.#states.size,
        omittedByAiOptOut: this.#omittedByAiOptOut,
        unchanged: this.#countStates("unchanged"),
        doneBefore: this.#countStates("doneBefore"),
        open: this.#openCount,
        done: this.#countStates("done"),
        changedMeanwhile: this.#countStates("changed"),
        failed: this.#countStates("failed"),
      },
      questions: this.#questionCount,
      llmRequests: this.#model.requestCount,
      hints: { ...this.#hints },
      plenum: this.#plenum,
      failures,
      stopped: this.#stopped,
    };
  }
}
