import {
  COURSE_SYNC_CONFLICT_CODE,
  COURSE_SYNC_EXAM_CODE,
  COURSE_SYNC_FIELD_LABELS_DE,
  type CourseSyncField,
  type CourseSyncResponse,
  type WithheldTaskFileReason,
} from "@oide/contracts";
import type { CourseSyncPlan, ExecuteCourseSyncResult } from "./course-sync.js";

/** Reasons worth a line. Learners read the statement, and nobody misses the manifest. */
const WITHHELD_LABELS_DE: Partial<Record<WithheldTaskFileReason, string>> = {
  solution: "Musterlösung",
  misconception_check: "Beispiele für Fehlvorstellungen",
  exam_variant: "B-Variante",
  unlisted: "nicht in oide.yaml aufgeführt",
};

function fieldLabels(fields: readonly string[]): string {
  return fields
    .map((field) => COURSE_SYNC_FIELD_LABELS_DE[field as CourseSyncField] ?? field)
    .join(", ");
}

/** `a, b, c und 4 weitere` */
function shorten(items: readonly string[], limit = 5): string {
  return items.length <= limit
    ? items.join(", ")
    : `${items.slice(0, limit).join(", ")} und ${items.length - limit} weitere`;
}

function describeRemote(remote: CourseSyncResponse): string[] {
  const lines: string[] = [];
  if (
    remote.course === "unchanged" &&
    !remote.orderChanged &&
    remote.tasks.every(({ action }) => action === "unchanged") &&
    remote.missing.every(({ action }) => action === "kept")
  ) {
    lines.push("Keine Änderungen, der Kurs ist schon auf dem Stand der Dateien.");
  }
  const course = `„${remote.courseTitle}“ (${remote.courseSlug})`;
  const { dryRun } = remote;
  if (remote.course === "created") {
    lines.push(`Der Kurs ${course} ${dryRun ? "würde neu angelegt" : "ist neu angelegt"}.`);
  } else if (remote.course === "updated") {
    lines.push(`Name, Schuljahr oder Stufe des Kurses ${course} ${dryRun ? "würden" : "wurden"} angepasst.`);
  }
  for (const { slug, title, action, changes, overwritten, visibility } of remote.tasks) {
    const notes = [
      ...(action === "created" ? ["neu"] : []),
      ...(action === "updated" ? [`geändert: ${fieldLabels(changes)}`] : []),
      ...(overwritten.length > 0
        ? [`ersetzt Änderungen aus dem Cockpit: ${fieldLabels(overwritten)}`]
        : []),
      ...(visibility === "draft"
        ? ["für Lernende noch nicht sichtbar"]
        : []),
      ...(visibility === "archived"
        ? ["im Cockpit archiviert, stelle sie dort bei Bedarf wieder her"]
        : []),
    ];
    if (notes.length > 0) {
      lines.push(`  ${action === "created" ? "+" : action === "updated" ? "~" : "="} ${slug} „${title}“: ${notes.join("; ")}`);
    }
  }
  const unchanged = remote.tasks.filter(({ action }) => action === "unchanged").length;
  if (unchanged > 0) {
    lines.push(
      unchanged === 1 ? "1 Aufgabe ist unverändert." : `${unchanged} Aufgaben sind unverändert.`,
    );
  }
  if (remote.orderChanged) {
    lines.push(`Die Reihenfolge der Aufgaben ${dryRun ? "würde" : "wurde"} angepasst.`);
  }
  for (const { slug, title, action, synced } of remote.missing) {
    lines.push(
      action === "archived"
        ? `  - ${slug} „${title}“: fehlt im Verzeichnis, ${dryRun ? "würde archiviert" : "ist jetzt archiviert"}`
        : `  - ${slug} „${title}“: fehlt im Verzeichnis und bleibt im Kurs${synced ? " (archivieren mit --archive-missing)" : ", weil sie nicht aus einem Abgleich stammt"}`,
    );
  }
  return lines;
}

/** What stays on this computer and why. */
function describePlan(plan: CourseSyncPlan): string[] {
  const lines: string[] = [];
  for (const { taskSlug, withheld, conflicts } of plan.tasks) {
    for (const reason of Object.keys(WITHHELD_LABELS_DE) as WithheldTaskFileReason[]) {
      const paths = withheld.filter((file) => file.reason === reason).map(({ path }) => path);
      if (paths.length > 0) {
        lines.push(`  ${taskSlug}: ${WITHHELD_LABELS_DE[reason]}: ${shorten(paths)}`);
      }
    }
    for (const { keptSource, droppedSource } of conflicts) {
      lines.push(
        `  ${taskSlug}: ${droppedSource} hätte bei Lernenden denselben Platz wie ${keptSource}. Nur ${keptSource} wird übertragen.`,
      );
    }
  }
  const tasksBySetting = new Map<string, string[]>();
  for (const { taskSlug, notTransferred } of plan.tasks) {
    for (const setting of notTransferred) {
      tasksBySetting.set(setting, [...(tasksBySetting.get(setting) ?? []), taskSlug]);
    }
  }
  for (const [setting, slugs] of tasksBySetting) {
    lines.push(`  ${setting}: überträgt „oide sync“ noch nicht. Betrifft ${shorten(slugs)}`);
  }
  for (const setting of plan.notTransferred) {
    lines.push(`  ${setting}: überträgt „oide sync“ noch nicht.`);
  }
  return lines.length > 0 ? ["Nicht übertragen:", ...lines] : [];
}

function describeFailure(result: ExecuteCourseSyncResult): string[] {
  const { problems = [], diagnostics } = result;
  // Exams end at some point; until then the rest of the course can still be synced.
  const skippable = problems.filter(
    ({ slug, code }) =>
      (code === COURSE_SYNC_EXAM_CODE || code === "assignment_exam_running") &&
      result.plan?.tasks.some((task) => task.taskSlug === slug) === true,
  );
  return [
    `[oide sync] Fehlgeschlagen: ${result.errorMessage ?? "Unbekannter Fehler"}`,
    ...(result.errorCode === "SYNC_PLAN_FAILED"
      ? diagnostics.map(
          ({ filePath, message }) => `  - ${filePath !== undefined ? `${filePath}: ` : ""}${message}`,
        )
      : []),
    ...problems.map(({ slug, message }) => `  - ${slug}: ${message}`),
    ...(problems.some(({ code }) => code === COURSE_SYNC_CONFLICT_CODE)
      ? [
          "Übernimm die Änderungen aus dem Cockpit in deine Dateien. Oder ersetze sie mit --overwrite durch den Stand der Dateien.",
        ]
      : []),
    ...(skippable.length > 0
      ? [
          `Aufgaben einer Prüfung kannst du auslassen. Sie bleiben, wie sie sind, und alle anderen werden abgeglichen: ${skippable.map(({ slug }) => `--skip ${slug}`).join(" ")}`,
        ]
      : []),
  ];
}

/** The result of `oide sync` for teachers, line by line. */
export function formatSyncReport(result: ExecuteCourseSyncResult): readonly string[] {
  const { plan, remote, skipped = [] } = result;
  const left = skipped.length > 0 ? [`Ausgelassen: ${skipped.join(", ")}`] : [];
  const lines = !result.ok || plan === undefined
    ? describeFailure(result)
    : remote === undefined
      ? [
          `[oide sync] Nur auf diesem Rechner geprüft, ohne Fehler: ${plan.courseSlug} (${plan.tasks.length} Aufgaben). Mit --api und --token zeigt der Probelauf auch, was sich im Kurs ändern würde.`,
          ...left,
          ...describePlan(plan),
        ]
      : [
          remote.dryRun
            ? `[oide sync] Probelauf für ${remote.courseSlug}. Es wurde nichts geändert.`
            : `[oide sync] Abgleich abgeschlossen: ${remote.courseSlug}`,
          ...describeRemote(remote),
          ...left,
          ...describePlan(plan),
        ];
  // Names and titles come from files and from the server; they must not control the terminal.
  return lines.map((line) => line.replace(/[\u0000-\u001f\u007f-\u009f]/g, " "));
}
