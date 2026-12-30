import type { AssignmentDetail } from "@oide/contracts";
import { describe, expect, it } from "vitest";
import {
  buildAssignmentChanges,
  createAssignmentForm,
  describeAllowedModules,
  describeConflict,
  describeDeletion,
  describeExamEnd,
  describeFileMode,
  describeHints,
  describeLoadProblem,
  describeRequestProblem,
  describeStarterFiles,
  isRequestTooLarge,
  listUnlockOptions,
  getAssignmentOptionLabel,
  getVisibleExtraModules,
  normalizeExtraModules,
  rebaseAssignmentForm,
  sortArchivedLast,
  toLocalInputValue,
  toggleExtraModule,
  validateAssignmentChanges,
} from "./assignment-editor-helpers.js";

const DETAIL: AssignmentDetail = {
  id: "7",
  courseId: "1",
  slug: "q1/schlange",
  title: "Warteschlange",
  moduleKind: "java",
  preset: "practice",
  dueAt: "2027-01-31T10:00:30.500Z",
  instructionsMarkdown: "Auftrag",
  visibility: "visible",
  starterFiles: [{ path: "Main.java", content: "class Main {}\r\n" }],
  hints: [],
  workspaceCount: 0,
  briefingCount: 0,
  examLocked: false,
  updatedAt: "2026-12-26T10:00:00.000Z",
};

describe("Assignment editor helpers (#181)", () => {
  it("sends nothing for an untouched form, not even a rounded due date", () => {
    expect(buildAssignmentChanges(DETAIL, createAssignmentForm(DETAIL))).toEqual({});
  });

  it("sends only changed fields and clears the due date with null", () => {
    const form = createAssignmentForm(DETAIL);
    expect(
      buildAssignmentChanges(DETAIL, { ...form, title: " Neu ", dueLocal: "" }),
    ).toEqual({ title: "Neu", dueAt: null });
    expect(buildAssignmentChanges(DETAIL, { ...form, instructions: "" })).toEqual({
      instructionsMarkdown: "",
    });
  });

  it("converts the due date between UTC and the local input value", () => {
    const local = toLocalInputValue("2027-03-28T10:15:00.000Z");
    expect(local).toMatch(/^2027-03-2[789]T\d{2}:\d{2}$/);
    const { dueAt: _dueAt, ...withoutDue } = DETAIL;
    expect(
      buildAssignmentChanges(withoutDue, {
        ...createAssignmentForm(withoutDue),
        dueLocal: local,
      }),
    ).toEqual({ dueAt: "2027-03-28T10:15:00.000Z" });
  });

  it("ignores empty file rows and asks for missing names", () => {
    const form = createAssignmentForm(DETAIL);
    expect(
      buildAssignmentChanges(DETAIL, {
        ...form,
        files: [...form.files, { path: " ", content: "" }],
      }),
    ).toEqual({});
    const unnamed = buildAssignmentChanges(DETAIL, {
      ...form,
      files: [{ path: "", content: "class A {}" }],
    });
    expect(validateAssignmentChanges(unnamed, form)).toMatch(/Namen/);
    expect(validateAssignmentChanges({ title: "" }, form)).toMatch(/Titel/);
    expect(validateAssignmentChanges({ starterFiles: [] }, form)).toBeNull();
  });

  it("sends how learners may use a file, and „Bearbeitbar“ counts as unchanged (#186)", () => {
    const form = createAssignmentForm(DETAIL);
    const [file] = form.files;
    expect(
      buildAssignmentChanges(DETAIL, { ...form, files: [{ ...file!, mode: "editable" }] }),
    ).toEqual({});
    const locked = { ...file!, mode: "readonly" as const };
    expect(buildAssignmentChanges(DETAIL, { ...form, files: [locked] })).toEqual({
      starterFiles: [locked],
    });
    expect(
      describeConflict(DETAIL, { ...DETAIL, starterFiles: [locked] }, form),
    ).toMatchObject([
      {
        label: "Startdateien",
        current: expect.stringContaining("Main.java (Schreibgeschützt)") as string,
      },
    ]);
  });

  it("explains who gets changed files (#186)", () => {
    const own = { path: "Main.java", content: "" };
    const locked = { path: "MainTest.java", content: "", mode: "readonly" as const };
    expect(describeStarterFiles(DETAIL, "java", [])).toContain("Standardvorlage");
    expect(describeStarterFiles(DETAIL, "java", [own, locked])).toContain("beim ersten Öffnen");
    expect(describeStarterFiles(DETAIL, "java", [locked])).toContain("zusätzlich die Standardvorlage");
    const used = { ...DETAIL, workspaceCount: 3 };
    expect(describeStarterFiles(used, "java", [own])).toContain("bei allen aktualisiert");
    expect(describeStarterFiles({ ...used, preset: "exam" }, "java", [own])).toContain("Klausuren bleiben");
    expect(describeFileMode("hidden", "java")).toContain("JUnit");
    expect(describeFileMode("hidden", "web")).toContain("ohne Wirkung");
  });

  it("says before saving that learners would have nothing to edit (#186)", () => {
    const locked = { path: "main.PY", content: "", mode: "readonly" as const };
    const form = { ...createAssignmentForm(DETAIL), moduleKind: "python" as const, files: [locked] };
    expect(validateAssignmentChanges({ starterFiles: [locked] }, form)).toContain("„main.PY“");
    expect(validateAssignmentChanges({ moduleKind: "python" }, form)).toContain("„main.PY“");
    // An old problem does not stop other changes.
    expect(validateAssignmentChanges({ title: "Neu" }, form)).toBeNull();
    for (const workspaceCount of [0, 3]) {
      const hint = describeStarterFiles({ ...DETAIL, workspaceCount }, "python", [locked]);
      expect(hint).toContain("„main.PY“");
      expect(hint).toContain("„Bearbeitbar“");
      // A text file does not help; the hint names the kind of file that does.
      const text = { path: "notiz.txt", content: "" };
      const withText = describeStarterFiles({ ...DETAIL, workspaceCount }, "python", [locked, text]);
      expect(withText).toContain(".py-Datei");
    }
    expect(describeStarterFiles(DETAIL, "java", [locked])).toContain("zusätzlich");
  });

  it("sends hints in the order of the form and ignores empty rows (#188)", () => {
    const saved = [{ level: 1, title: "Tipp", body: "Lies genau." }];
    const detail = { ...DETAIL, hints: saved };
    const form = createAssignmentForm(detail);
    const blank = { level: 2, title: " ", body: "", unlockAfterFailedRuns: 3 };
    expect(buildAssignmentChanges(detail, { ...form, hints: [blank, ...saved] })).toEqual({});
    const second = { level: 2, title: "Mehr", body: "x", unlockAfterFailedRuns: 0 };
    expect(buildAssignmentChanges(detail, { ...form, hints: [second, ...saved] })).toEqual({
      hints: [
        { level: 1, title: "Mehr", body: "x" },
        { level: 2, title: "Tipp", body: "Lies genau." },
      ],
    });
    expect(buildAssignmentChanges(detail, { ...form, hints: [] })).toEqual({ hints: [] });
    for (const incomplete of [{ title: "" }, { body: " " }]) {
      const hints = [{ ...saved[0]!, ...incomplete }];
      const changes = buildAssignmentChanges(detail, { ...form, hints });
      expect(validateAssignmentChanges(changes, form)).toMatch(/Titel und einen Text/);
    }
  });

  it("shows changed hints in a conflict and keeps the own ones (#188)", () => {
    const hint = { level: 1, title: "Tipp", body: "Lies genau.", unlockAfterFailedRuns: 2 };
    const latest = { ...DETAIL, hints: [hint] };
    const own = { ...createAssignmentForm(DETAIL), hints: [{ ...hint, title: "Von mir" }] };
    expect(describeConflict(DETAIL, latest, own)).toEqual([
      {
        label: "Hilfen",
        current: "1. Tipp (Nach 2-mal „Prüfen“ ohne Erfolg)\nLies genau.",
        own: "1. Von mir (Nach 2-mal „Prüfen“ ohne Erfolg)\nLies genau.",
      },
    ]);
    expect(rebaseAssignmentForm(DETAIL, latest, own).hints).toEqual(own.hints);
    expect(rebaseAssignmentForm(DETAIL, latest, createAssignmentForm(DETAIL)).hints).toEqual([
      hint,
    ]);
  });

  it("shows own hints in a conflict as they would be saved (#188)", () => {
    const latest = { ...DETAIL, hints: [{ level: 1, title: "Neu", body: "n" }] };
    const form = createAssignmentForm(DETAIL);
    // Two hints removed, one added: the levels in the form are out of date.
    const reordered = [
      { level: 3, title: "C", body: "c" },
      { level: 2, title: "D", body: "d" },
    ];
    expect(describeConflict(DETAIL, latest, { ...form, hints: reordered })[0]!.own).toBe(
      "1. C (Sofort verfügbar)\nc\n\n2. D (Sofort verfügbar)\nd",
    );
    const blank = { level: 1, title: "", body: " " };
    expect(describeConflict(DETAIL, latest, { ...form, hints: [blank] })[0]!.own).toBeNull();
  });

  it("tells teachers when hints open, and when their choice has no effect (#188)", () => {
    const form = createAssignmentForm(DETAIL);
    const hints = [{ level: 1, title: "Tipp", body: "x", unlockAfterFailedRuns: 1 }];
    const test = { path: "GeheimTest.java", content: "@Test", mode: "hidden" as const };
    expect(describeHints(form)).toContain("fällt der Bereich");
    expect(describeHints({ ...form, hints: [{ ...hints[0]!, unlockAfterFailedRuns: 0 }] })).toBe(
      "Lernende öffnen eine Hilfe nach der anderen.",
    );
    expect(describeHints({ ...form, hints })).toContain("Ohne Test");
    expect(describeHints({ ...form, hints, files: [test] })).toContain("werden frei");
    expect(describeHints({ ...form, hints, files: [test], moduleKind: "web" })).toContain("Ohne Test");
    expect(describeHints({ ...form, hints, files: [test], preset: "exam" })).toContain("In Klausuren");
    // Judged by what is saved: blank rows are dropped, names trimmed.
    const blankTest = { path: " ", content: "", mode: "hidden" as const };
    const readable = { path: "MainTest.java ", content: "class T { @Test void a() {} }" };
    expect(describeHints({ ...form, hints, files: [blankTest] })).toContain("Ohne Test");
    expect(describeHints({ ...form, hints, files: [readable] })).toContain("werden frei");
    const blankHint = { level: 1, title: " ", body: "", unlockAfterFailedRuns: 1 };
    expect(describeHints({ ...form, hints: [blankHint] })).toContain("fällt der Bereich");
    expect(listUnlockOptions(7).map((option) => option.value)).toEqual([0, 1, 2, 3, 4, 5, 7, 10]);
  });

  it("keeps archived assignments selectable but last and labelled", () => {
    const { starterFiles: _files, workspaceCount: _count, updatedAt: _at, ...summary } = DETAIL;
    const archived = { ...summary, id: "1", visibility: "archived" as const };
    const sorted = sortArchivedLast([archived, summary]);
    expect(sorted.map((a) => a.id)).toEqual(["7", "1"]);
    expect(sorted.map(getAssignmentOptionLabel)).toEqual([
      "Warteschlange",
      "Warteschlange (archiviert)",
    ]);
  });

  it("treats a stored title with surrounding spaces as unchanged", () => {
    const padded = { ...DETAIL, title: " Warteschlange " };
    expect(buildAssignmentChanges(padded, createAssignmentForm(padded))).toEqual({});
  });

  it("explains a failed load without talking about input or saving", () => {
    for (const status of [401, 429, 500, 503]) {
      const { message, canRetry } = describeLoadProblem(status, {
        code: "internal_error",
        message: "Internal server error",
      });
      expect(message).not.toMatch(/Eingaben|gespeichert|Internal/);
      expect(canRetry).toBe(status !== 401);
    }
    expect(describeLoadProblem(404, null)).toEqual({
      message: "Diese Aufgabe gibt es nicht mehr.",
      canRetry: false,
    });
  });

  it("shows after a conflict what changed meanwhile, next to the own input", () => {
    const latest: AssignmentDetail = {
      ...DETAIL,
      title: "Vom Kollegen",
      visibility: "archived",
      starterFiles: [],
      updatedAt: "2026-12-26T11:00:00.000Z",
    };
    const form = {
      ...createAssignmentForm(DETAIL),
      title: "Von mir",
      instructions: "Mein Auftrag",
    };
    expect(describeConflict(DETAIL, latest, form)).toEqual([
      { label: "Titel", current: "Vom Kollegen", own: "Von mir" },
      { label: "Startdateien", current: "", own: null },
      { label: "Sichtbarkeit", current: "Archiviert", own: null },
    ]);
  });

  it("keeps the own input on top of the latest state", () => {
    const latest: AssignmentDetail = {
      ...DETAIL,
      title: "Vom Kollegen",
      preset: "abitur_training",
      workspaceCount: 1,
    };
    const rebased = rebaseAssignmentForm(DETAIL, latest, {
      ...createAssignmentForm(DETAIL),
      instructions: "Mein Auftrag",
      moduleKind: "python",
    });
    // The module is fixed as soon as somebody opened the assignment.
    expect(buildAssignmentChanges(latest, rebased)).toEqual({
      instructionsMarkdown: "Mein Auftrag",
    });
  });

  it("asks before a change ends a running 'Klausur'", () => {
    const now = Date.parse("2027-01-31T09:00:00.000Z");
    const exam: AssignmentDetail = {
      ...DETAIL,
      preset: "exam",
      dueAt: "2027-01-31T10:00:00.000Z",
      examLocked: true,
    };
    expect(describeExamEnd(exam, { visibility: "archived" }, now)).toMatch(/beendet/);
    expect(describeExamEnd(exam, { dueAt: "2027-01-31T08:59:00.000Z" }, now)).toMatch(
      /beendet/,
    );
    expect(describeExamEnd(exam, { dueAt: "2027-01-31T09:30:00.000Z" }, now)).toMatch(
      /früher/,
    );
    // Nobody had opened it when the editor was loaded; that may have changed since.
    expect(
      describeExamEnd({ ...exam, examLocked: false }, { visibility: "archived" }, now),
    ).toMatch(/beendet/);

    expect(describeExamEnd(exam, { dueAt: "2027-01-31T11:00:00.000Z" }, now)).toBeNull();
    expect(describeExamEnd(exam, { title: "Neu" }, now)).toBeNull();
    expect(describeExamEnd(exam, { visibility: "archived" }, now + 7_200_000)).toBeNull();
    expect(describeExamEnd(DETAIL, { visibility: "archived" }, now)).toBeNull();
  });

  it("explains rejected requests in German, whatever the server wrote", () => {
    const english = { code: "x", message: "Request body is too large" };
    expect(describeRequestProblem(401, { code: "unauthorized", message: "No session" })).toMatch(
      /Anmeldung ist abgelaufen/,
    );
    expect(describeRequestProblem(413, english)).toMatch(/zusammen zu groß/);
    expect(
      describeRequestProblem(400, { code: "validation_error", message: "body/title must" }),
    ).toMatch(/nicht angenommen/);
    expect(describeRequestProblem(500, english)).toMatch(/Server/);
    for (const status of [400, 401, 403, 404, 413, 418, 429, 500, 503]) {
      expect(describeRequestProblem(status, english)).not.toContain(english.message);
      expect(describeRequestProblem(status, null)).not.toBe("");
    }
    expect(
      describeRequestProblem(409, { code: "assignment_has_work", message: "Geht nicht." }),
    ).toBe("Geht nicht.");
  });

  it("measures the size of a request in bytes, as the backend does", () => {
    expect(isRequestTooLarge("a".repeat(1_048_576))).toBe(false);
    expect(isRequestTooLarge("a".repeat(1_048_577))).toBe(true);
    expect(isRequestTooLarge("ä".repeat(524_289))).toBe(true);
  });

  it("mentions plenum drafts before deleting", () => {
    expect(describeDeletion(DETAIL)).not.toMatch(/Plenum/);
    expect(describeDeletion({ ...DETAIL, briefingCount: 1 })).toMatch(/ein Plenums-Entwurf/);
    expect(describeDeletion({ ...DETAIL, briefingCount: 3 })).toMatch(/3 Plenums-Entwürfe/);
  });

  it("manages optional extra allowedModules (+ SQL) for topic focus cleanly (#162)", () => {
    const defaultForm = createAssignmentForm(DETAIL);
    expect(defaultForm.extraModules).toEqual([]);
    expect(describeAllowedModules(defaultForm)).toContain("nur Java 21");

    // Adding + SQL sends normalized ["java", "sql"]
    const withSql = {
      ...defaultForm,
      extraModules: toggleExtraModule(defaultForm.extraModules, "java", "sql"),
    };
    expect(withSql.extraModules).toEqual(["sql"]);
    expect(buildAssignmentChanges(DETAIL, withSql)).toEqual({
      allowedModules: ["java", "sql"],
    });
    expect(describeAllowedModules(withSql)).toContain("SQL (SQLite)");

    // Toggling primary module is a no-op; toggling SQL again removes it
    expect(toggleExtraModule(withSql.extraModules, "java", "java")).toEqual(["sql"]);
    const withoutSql = toggleExtraModule(withSql.extraModules, "java", "sql");
    expect(withoutSql).toEqual([]);
    expect(buildAssignmentChanges(DETAIL, { ...defaultForm, extraModules: withoutSql })).toEqual(
      {},
    );

    // Loaded assignment with ["java", "sql"] sends ["java"] when SQL is unchecked
    const javaSqlDetail: AssignmentDetail = {
      ...DETAIL,
      allowedModules: ["java", "sql"],
    };
    const javaSqlForm = createAssignmentForm(javaSqlDetail);
    expect(javaSqlForm.extraModules).toEqual(["sql"]);
    expect(buildAssignmentChanges(javaSqlDetail, javaSqlForm)).toEqual({});
    expect(buildAssignmentChanges(javaSqlDetail, { ...javaSqlForm, extraModules: [] })).toEqual({
      allowedModules: ["java"],
    });

    // Exam preset explains that exam rules override additional workshops
    expect(describeAllowedModules({ ...withSql, preset: "exam" })).toContain("In Klausuren");

    // Cockpit badges show extra modules for practice/abitur_training, NEVER for exams (#162)
    expect(
      getVisibleExtraModules({
        moduleKind: "java",
        preset: "practice",
        allowedModules: ["java", "sql"],
      }),
    ).toEqual(["sql"]);
    expect(
      getVisibleExtraModules({
        moduleKind: "java",
        preset: "abitur_training",
        allowedModules: ["java", "sql"],
      }),
    ).toEqual(["sql"]);
    expect(
      getVisibleExtraModules({
        moduleKind: "java",
        preset: "exam",
        allowedModules: ["java", "sql"],
      }),
    ).toEqual([]);

    // Conflict detection and rebasing preserve teacher's own extraModules edits
    const latestWithPython: AssignmentDetail = {
      ...DETAIL,
      allowedModules: ["java", "python"],
    };
    expect(describeConflict(DETAIL, latestWithPython, withSql)).toEqual([
      {
        label: "Weitere Werkstätten",
        current: "Python",
        own: "SQL (SQLite)",
      },
    ]);
    const rebased = rebaseAssignmentForm(DETAIL, latestWithPython, withSql);
    expect(normalizeExtraModules("java", rebased.extraModules)).toEqual(["sql"]);

    // Conflict case 1: teacher tried to switch module java -> sql (clearing sql from extraModules
    // as a UI side effect), while server locked the module (workspaceCount > 0).
    // Rebasing must keep the saved extraModules (["sql"]) instead of wiping them.
    const latestWithWork: AssignmentDetail = {
      ...javaSqlDetail,
      title: "Vom Kollegen",
      workspaceCount: 1,
    };
    const switchedToSqlForm = {
      ...javaSqlForm,
      moduleKind: "sql" as const,
      extraModules: normalizeExtraModules("sql", javaSqlForm.extraModules),
    };
    expect(switchedToSqlForm.extraModules).toEqual([]);
    const rebasedRejectedSwitch = rebaseAssignmentForm(
      javaSqlDetail,
      latestWithWork,
      switchedToSqlForm,
    );
    expect(rebasedRejectedSwitch.moduleKind).toBe("java");
    expect(rebasedRejectedSwitch.extraModules).toEqual(["sql"]);
    expect(buildAssignmentChanges(latestWithWork, rebasedRejectedSwitch)).toEqual({});

    // Conflict case 1b: rejected module switch java -> sql PLUS explicit addition of python
    // restores sql and keeps python.
    const rebasedRejectedSwitchWithExtra = rebaseAssignmentForm(javaSqlDetail, latestWithWork, {
      ...switchedToSqlForm,
      extraModules: ["python"],
    });
    expect(rebasedRejectedSwitchWithExtra.moduleKind).toBe("java");
    expect(rebasedRejectedSwitchWithExtra.extraModules).toEqual(["python", "sql"]);

    // Conflict case 2: server changed primary module java -> sql while teacher added sql (+ python)
    // to extraModules. Rebasing adopts moduleKind "sql" and strips "sql" from extraModules.
    const latestSwitchedToSql: AssignmentDetail = {
      ...DETAIL,
      moduleKind: "sql",
      allowedModules: ["sql"],
    };
    const rebasedServerModuleChange = rebaseAssignmentForm(DETAIL, latestSwitchedToSql, {
      ...defaultForm,
      extraModules: ["sql", "python"],
    });
    expect(rebasedServerModuleChange.moduleKind).toBe("sql");
    expect(rebasedServerModuleChange.extraModules).toEqual(["python"]);

    const rebasedServerModuleChangeSingle = rebaseAssignmentForm(DETAIL, latestSwitchedToSql, {
      ...defaultForm,
      extraModules: ["sql"],
    });
    expect(rebasedServerModuleChangeSingle.moduleKind).toBe("sql");
    expect(rebasedServerModuleChangeSingle.extraModules).toEqual([]);
  });
});
