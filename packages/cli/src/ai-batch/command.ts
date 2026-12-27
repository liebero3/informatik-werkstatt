import os from "node:os";
import path from "node:path";
import { UsageError, parseOptions, readKeyFile } from "../options.js";
import { redactToken, validateApiUrl } from "../sync/course-sync.js";
import { CheckpointError } from "./checkpoint.js";
import { AiBatchSetupError } from "./errors.js";
import { count, runAiBatch, type AiBatchReport } from "./runner.js";
import { WerkstattError } from "./werkstatt-client.js";

export const AI_BATCH_USAGE: readonly string[] = [
  "  oide ai-batch --assignment <slug> --llm-url <url> [--course <slug>] [--model <name>]",
  "            [--api <url>] [--token-file <file>] [--llm-key-file <file>] [--concurrency <n>]",
  "            [--max-tokens <n>] [--max-wait <hours>] [--state <file>] [--redo] [--dry-run] [--json]",
  "                       Let a language model draft hints on all submissions of an assignment",
  "                       --llm-url       OpenAI-compatible server, e.g. http://localhost:8080/v1 (or OIDE_LLM_URL)",
  "                       --llm-key-file  File with the key of that server (or OIDE_LLM_API_KEY)",
  "                       --token-file    File with the agent key (or OIDE_AGENT_TOKEN)",
  "                       --model         Needed if the server has several models",
  "                       --concurrency   Requests at the same time (default 4)",
  "                       --max-tokens    Longest answer, reasoning included (default 4096)",
  "                       --max-wait      Longest announced pause of the model server to sit out (default 12)",
  "                       --state         Progress file; by default one per assignment in ~/.local/state/oide",
  "                       --redo          Ask again about submissions that are done",
  "                       --dry-run       Only show what would be asked; the model is not contacted",
];

const MS_PER_HOUR = 3_600_000;

function parseWholeNumber(option: string, text: string, min: number, max: number): number {
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!(value >= min && value <= max)) {
    throw new UsageError(`Option '--${option}' must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function checkUrl(option: string, url: string | undefined): string | undefined {
  if (url === undefined) {
    return undefined;
  }
  const checked = validateApiUrl(url);
  if (!checked.ok) {
    throw new UsageError(checked.reason.replace("--api", option));
  }
  return checked.normalizedBaseUrl;
}

export async function runAiBatchCommand(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<number> {
  const { values } = parseOptions(args, {
    assignment: { type: "string" },
    course: { type: "string" },
    api: { type: "string" },
    "token-file": { type: "string" },
    "llm-url": { type: "string" },
    "llm-key-file": { type: "string" },
    model: { type: "string" },
    concurrency: { type: "string", default: "4" },
    "max-tokens": { type: "string", default: "4096" },
    "max-wait": { type: "string", default: "12" },
    state: { type: "string" },
    redo: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  });
  // An empty variable counts as not set.
  const fromEnv = (name: string) => env[name]?.trim() || undefined;
  const readKey = (option: "token-file" | "llm-key-file", variable: string) => {
    const file = values[option];
    return file === undefined ? fromEnv(variable) : readKeyFile(`--${option}`, file);
  };

  const assignment = values.assignment;
  const apiUrl = checkUrl("--api", values.api ?? fromEnv("OIDE_API_URL"));
  const agentToken = readKey("token-file", "OIDE_AGENT_TOKEN");
  const llmUrl = checkUrl("--llm-url", values["llm-url"] ?? fromEnv("OIDE_LLM_URL"));
  const llmApiKey = readKey("llm-key-file", "OIDE_LLM_API_KEY");
  if (assignment === undefined) {
    throw new UsageError("Missing --assignment <slug>");
  }
  if (apiUrl === undefined) {
    throw new UsageError("Missing --api <url> or OIDE_API_URL");
  }
  if (agentToken === undefined) {
    throw new UsageError("Missing --token-file <file> or OIDE_AGENT_TOKEN");
  }
  if (llmUrl === undefined && !values["dry-run"]) {
    throw new UsageError("Missing --llm-url <url> or OIDE_LLM_URL");
  }

  const interruption = new AbortController();
  const interrupt = () => {
    interruption.abort();
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  // The result goes to stdout, everything on the way there to stderr. Both may quote answers of
  // the Werkstatt.
  const redact = (text: string) => redactToken(text, agentToken);
  const log = (line: string) => {
    process.stderr.write(`[oide ai-batch] ${redact(line)}\n`);
  };
  try {
    const report = await runAiBatch({
      apiUrl,
      agentToken,
      assignment,
      courseSlug: values.course,
      llmUrl,
      llmApiKey,
      model: values.model,
      concurrency: parseWholeNumber("concurrency", values.concurrency, 1, 64),
      maxTokens: parseWholeNumber("max-tokens", values["max-tokens"], 256, 1_000_000),
      maxWaitMs: parseWholeNumber("max-wait", values["max-wait"], 0, 168) * MS_PER_HOUR,
      stateFile: values.state === undefined ? undefined : path.resolve(values.state),
      stateDir: path.join(
        fromEnv("XDG_STATE_HOME") ?? path.join(os.homedir(), ".local", "state"),
        "oide",
        "ai-batch",
      ),
      redo: values.redo,
      dryRun: values["dry-run"],
      signal: interruption.signal,
      log,
    });
    process.stdout.write(
      redact(
        values.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report).join("\n")}\n`,
      ),
    );
    if (interruption.signal.aborted) {
      return 130;
    }
    return report.stopped !== null || report.failures.length > 0 ? 1 : 0;
  } catch (err: unknown) {
    if (interruption.signal.aborted) {
      log("Abgebrochen.");
      return 130;
    }
    if (
      err instanceof AiBatchSetupError ||
      err instanceof CheckpointError ||
      err instanceof WerkstattError
    ) {
      log(err.message);
      return 1;
    }
    throw err;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

const PLENUM_TEXTS: Readonly<Record<AiBatchReport["plenum"], string>> = {
  saved: "Plenums-Entwurf gespeichert.",
  unchanged: "Der Plenums-Entwurf vom letzten Lauf passt noch.",
  no_common_mistakes: "Kein Plenums-Entwurf: Kein Fehler kam in mehreren Abgaben vor.",
  not_allowed: "Kein Plenums-Entwurf: Dem Agent-Schlüssel fehlt die Berechtigung plenum:draft.",
  failed: "Der Plenums-Entwurf ist nicht gelungen.",
  skipped: "",
};

export function formatReport(report: AiBatchReport): readonly string[] {
  const { submissions, hints } = report;
  if (report.dryRun) {
    return [
      `Probelauf: ${count(submissions.open, "offene Abgabe", "offene Abgaben")}, ${count(report.questions, "Frage", "Fragen")} an das KI-Modell. Es wurde nichts gesendet oder gespeichert.`,
    ];
  }
  const doneTotal = submissions.doneBefore + submissions.done;
  const lines = [
    `${doneTotal} von ${doneTotal + submissions.open - submissions.done} bearbeiteten Abgaben ausgewertet, davon ${submissions.done} in diesem Lauf (${count(report.llmRequests, "Anfrage", "Anfragen")} an das KI-Modell).`,
    `Entwürfe für Hinweise: ${hints.created} neu, ${hints.replaced} ersetzt, ${hints.duplicate} schon vorhanden.`,
  ];
  if (hints.alreadyHandled > 0) {
    lines.push(
      `Schon von dir bearbeitet oder freigegeben und deshalb unverändert: ${count(hints.alreadyHandled, "Hinweis", "Hinweise")}.`,
    );
  }
  if (hints.leftOver > 0) {
    lines.push(
      `Ältere Entwürfe ohne neuen Hinweis an ihrer Stelle: ${hints.leftOver}. Sie können überholt sein; prüfe sie, bevor du sie freigibst.`,
    );
  }
  if (submissions.omittedByAiOptOut > 0) {
    lines.push(
      `Ausgelassen wegen Widerspruchs gegen KI-Rückmeldungen: ${count(submissions.omittedByAiOptOut, "Abgabe", "Abgaben")}.`,
    );
  }
  if (submissions.changedMeanwhile > 0) {
    lines.push(
      `Während des Laufs geändert: ${count(submissions.changedMeanwhile, "Abgabe", "Abgaben")}. Der nächste Lauf wertet sie aus.`,
    );
  }
  if (PLENUM_TEXTS[report.plenum] !== "") {
    lines.push(PLENUM_TEXTS[report.plenum]);
  }
  if (report.failures.length > 0) {
    const reasons = new Map<string, number>();
    for (const { reason, submissionIds } of report.failures) {
      reasons.set(reason, (reasons.get(reason) ?? 0) + submissionIds.length);
    }
    lines.push("Fehlgeschlagen:");
    for (const [reason, amount] of reasons) {
      lines.push(amount === 0 ? `- ${reason}` : `- ${count(amount, "Abgabe", "Abgaben")}: ${reason}`);
    }
  }
  if (report.stopped !== null) {
    lines.push(report.stopped);
  }
  if (report.stopped !== null || report.failures.length > 0) {
    // With --redo it would start all over again.
    const command = report.redo ? "Derselbe Befehl ohne --redo" : "Derselbe Befehl";
    lines.push(`${command} macht dort weiter und fragt nur nach dem, was noch fehlt.`);
  }
  if (hints.created + hints.replaced > 0) {
    lines.push("Alles sind Entwürfe. Lernende sehen sie erst, wenn du sie freigibst.");
  }
  return lines;
}
