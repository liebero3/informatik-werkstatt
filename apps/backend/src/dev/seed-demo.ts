import { createHash } from "node:crypto";
import type { ModuleKind, SchoolRole } from "@oide/contracts";
import type { DatabaseManager } from "../db/database-manager.js";
import type { CasBlobStore } from "../storage/cas-blob-store.js";
import { checkBeamerOptOut } from "../realtime/beamer-opt-out.js";

export interface DevSeedOptions {
  readonly allowDevSeed?: boolean;
}

export interface DevSeedSummary {
  readonly schoolId: number;
  readonly schoolSlug: "luisen-dev";
  readonly previewSchoolId: number;
  readonly users: {
    readonly teacherId: number;
    readonly annaId: number;
    readonly benId: number;
    readonly claraId: number;
    readonly demoTeacherId: number;
    readonly demoStudentId: number;
  };
  readonly courses: {
    readonly kl6BlocksId: number;
    readonly diff9PythonWebId: number;
    readonly q1Q2InformatikId: number;
  };
  readonly assignments: {
    readonly q1QueueId: number;
    readonly q1InstahubId: number;
    readonly q2AutomataId: number;
    readonly kl6HexagonId: number;
    readonly diff9PlotId: number;
  };
  readonly workspaces: {
    readonly annaQueueId: number;
    readonly benQueueId: number;
    readonly claraInstahubId: number;
    readonly teacherStarterId: number;
    readonly demoStudentQueueId: number;
  };
  readonly templateId: number;
  readonly exam: {
    readonly id: number;
    readonly startCode: "DEMO26";
    readonly state: "preparing";
  };
}

export const DEV_PREVIEW_ACCOUNTS = [
  {
    username: "lehrkraft@preview.local",
    displayName: "Frau Informatik",
    firstName: "Frau",
    lastName: "Informatik",
    email: "lehrkraft@preview.local",
    schoolRole: "teacher" as SchoolRole,
  },
  {
    username: "anna@preview.local",
    displayName: "Anna A.",
    firstName: "Anna",
    lastName: "A.",
    email: "anna@preview.local",
    schoolRole: "student" as SchoolRole,
  },
  {
    username: "ben@preview.local",
    displayName: "Ben B.",
    firstName: "Ben",
    lastName: "B.",
    email: "ben@preview.local",
    schoolRole: "student" as SchoolRole,
  },
  {
    username: "clara@preview.local",
    displayName: "Clara C.",
    firstName: "Clara",
    lastName: "C.",
    email: "clara@preview.local",
    schoolRole: "student" as SchoolRole,
  },
  {
    username: "demo-teacher",
    displayName: "Frau Demo (Lehrkraft)",
    firstName: "Frau",
    lastName: "Demo",
    email: "demo-teacher@preview.local",
    schoolRole: "teacher" as SchoolRole,
  },
  {
    username: "demo-student",
    displayName: "Max Demo (Lernender)",
    firstName: "Max",
    lastName: "Demo",
    email: "demo-student@preview.local",
    schoolRole: "student" as SchoolRole,
  },
] as const;

const ANNA_JAVA_QUEUE_SOURCE = `// Saubere NRW Queue<String>-Lösung (Druckerwarteschlange)
public class Warteschlange {
  public static void main(String[] args) {
    Queue<String> drucker = new Queue<String>();
    drucker.enqueue("Arbeitsblatt_1.pdf");
    drucker.enqueue("Klausur_Muster.pdf");
    drucker.enqueue("Hausaufgabe_Q1.pdf");

    while (!drucker.isEmpty()) {
      System.out.println("Drucke: " + drucker.front());
      drucker.dequeue();
    }
  }
}
`;

const BEN_JAVA_QUEUE_SOURCE = `// nicht zeigen
// Arbeitsentwurf (Beamer-Opt-out aktiv)
public class Warteschlange {
  public static void main(String[] args) {
    Queue<String> warte = new Queue<String>();
    warte.enqueue("Auftrag A");
    // TODO: Schleife zum Abarbeiten ergänzen
    System.out.println(warte.front());
  }
}
`;

const CLARA_SQL_INSTAHUB_SOURCE = `-- InstaHub: Anzahl der Beiträge pro Account
SELECT u.username, COUNT(p.id) AS post_count
FROM users u
LEFT JOIN posts p ON p.user_id = u.id
GROUP BY u.id, u.username
ORDER BY post_count DESC, u.username ASC;
`;

const TEACHER_STARTER_JAVA_SOURCE = `// Starter-Vorlage — NRW Q1 Queue<String>
public class Warteschlange {
  public static void main(String[] args) {
    Queue<String> drucker = new Queue<String>();
    // TODO: Druckaufträge einfügen und der Reihe nach ausgeben
  }
}
`;

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Idempotently seeds realistic, didactic demo data for local Dev-Preview.
 *
 * Hard Production Safety Guard: strictly refuses to run when
 * `process.env.NODE_ENV === "production"` or `options?.allowDevSeed !== true`.
 *
 * Note on school binding: `POST /api/v2/auth/dev-login` resolves demo accounts
 * through `SessionService.ensureDefaultSchool()` (`schools.slug = 'default'`).
 * We therefore brand the `default` school as "Luisen-Gymnasium (Dev Preview)"
 * (and also keep a `luisen-dev` school record) so dev-login accounts bind
 * directly to the seeded courses, workspaces, SpeedGrader, and Beamer routes.
 */
export async function seedDevPreviewDatabase(
  dbManager: DatabaseManager,
  casStore: CasBlobStore,
  options?: DevSeedOptions,
): Promise<DevSeedSummary> {
  if (process.env["NODE_ENV"] === "production") {
    throw new Error(
      "Refusing to run dev-preview seeder when NODE_ENV is 'production'.",
    );
  }
  if (options?.allowDevSeed !== true) {
    throw new Error(
      "Refusing to run dev-preview seeder without explicit { allowDevSeed: true }.",
    );
  }

  // Persist a starter template bundle in CAS outside SQLite writeTx (idempotent by SHA-256).
  const templateBundleJson = JSON.stringify(
    {
      schemaVersion: 1,
      slug: "q1-lds/b2-queue-starter",
      kind: "java",
      files: [
        {
          path: "Warteschlange.java",
          content: TEACHER_STARTER_JAVA_SOURCE,
        },
      ],
    },
    null,
    2,
  );
  const templateBundleBuffer = Buffer.from(templateBundleJson, "utf8");
  const templateBlob = await casStore.put(templateBundleBuffer, {
    mimeType: "application/json; charset=utf-8",
  });

  return dbManager.writeTx((db) => {
    const upsertSchool = (
      slug: string,
      name: string,
      shortCode: string,
      settingsJson: string,
    ): number => {
      const existing = db
        .prepare("SELECT id FROM schools WHERE slug = ?")
        .get(slug) as { id: number } | undefined;
      if (existing !== undefined) {
        db.prepare(
          `UPDATE schools
              SET name = ?, short_code = ?, settings_json = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(name, shortCode, settingsJson, existing.id);
        return existing.id;
      }
      const res = db
        .prepare(
          `INSERT INTO schools (slug, name, short_code, settings_json)
           VALUES (?, ?, ?, ?)`,
        )
        .run(slug, name, shortCode, settingsJson);
      return Number(res.lastInsertRowid);
    };

    // Primary active school matching SessionService.ensureDefaultSchool() for dev-login.
    const schoolId = upsertSchool(
      "default",
      "Luisen-Gymnasium (Dev Preview)",
      "LG-DEV",
      JSON.stringify({ devPreview: true, canonicalSlug: "luisen-dev" }),
    );
    // Dedicated canonical slug record for `luisen-dev`.
    const previewSchoolId = upsertSchool(
      "luisen-dev",
      "Luisen-Gymnasium (Dev Preview)",
      "LG-DEV",
      JSON.stringify({ devPreview: true, defaultSchoolId: schoolId }),
    );

    const upsertUser = (account: (typeof DEV_PREVIEW_ACCOUNTS)[number]): number => {
      const existing = db
        .prepare("SELECT id FROM users WHERE school_id = ? AND username = ?")
        .get(schoolId, account.username) as { id: number } | undefined;
      if (existing !== undefined) {
        db.prepare(
          `UPDATE users
              SET display_name = ?, first_name = ?, last_name = ?, email = ?,
                  school_role = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(
          account.displayName,
          account.firstName,
          account.lastName,
          account.email,
          account.schoolRole,
          existing.id,
        );
        return existing.id;
      }
      const res = db
        .prepare(
          `INSERT INTO users (
             school_id, username, display_name, first_name, last_name, email, school_role
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          schoolId,
          account.username,
          account.displayName,
          account.firstName,
          account.lastName,
          account.email,
          account.schoolRole,
        );
      return Number(res.lastInsertRowid);
    };

    const teacherId = upsertUser(DEV_PREVIEW_ACCOUNTS[0]);
    const annaId = upsertUser(DEV_PREVIEW_ACCOUNTS[1]);
    const benId = upsertUser(DEV_PREVIEW_ACCOUNTS[2]);
    const claraId = upsertUser(DEV_PREVIEW_ACCOUNTS[3]);
    const demoTeacherId = upsertUser(DEV_PREVIEW_ACCOUNTS[4]);
    const demoStudentId = upsertUser(DEV_PREVIEW_ACCOUNTS[5]);

    const upsertCourse = (spec: {
      readonly slug: string;
      readonly title: string;
      readonly schoolYear: string;
      readonly gradeBand: "sek1_56" | "sek1_710" | "sek2";
    }): number => {
      const existing = db
        .prepare("SELECT id FROM courses WHERE school_id = ? AND slug = ?")
        .get(schoolId, spec.slug) as { id: number } | undefined;
      if (existing !== undefined) {
        db.prepare(
          `UPDATE courses
              SET title = ?, school_year = ?, grade_band = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(spec.title, spec.schoolYear, spec.gradeBand, existing.id);
        return existing.id;
      }
      const res = db
        .prepare(
          `INSERT INTO courses (school_id, slug, title, school_year, grade_band)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(schoolId, spec.slug, spec.title, spec.schoolYear, spec.gradeBand);
      return Number(res.lastInsertRowid);
    };

    const kl6BlocksId = upsertCourse({
      slug: "2026-27/kl6-blocks",
      title: "Kl. 6 — Informatik spielerisch (Blocks & Turtle)",
      schoolYear: "2026/27",
      gradeBand: "sek1_56",
    });
    const diff9PythonWebId = upsertCourse({
      slug: "2026-27/diff9-python-web",
      title: "Diffkurs 9/10 — Python & Web-Werkstatt",
      schoolYear: "2026/27",
      gradeBand: "sek1_710",
    });
    const q1Q2InformatikId = upsertCourse({
      slug: "2026-27/q1-q2-informatik",
      title: "Q1/Q2 — Java 21, SQL, Automaten & Struktogramm",
      schoolYear: "2026/27",
      gradeBand: "sek2",
    });

    const upsertMembership = db.prepare(
      `INSERT INTO course_memberships (course_id, user_id, role, source)
       VALUES (?, ?, ?, 'manual')
       ON CONFLICT(course_id, user_id) DO UPDATE
          SET role = excluded.role,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    );

    for (const courseId of [kl6BlocksId, diff9PythonWebId, q1Q2InformatikId]) {
      upsertMembership.run(courseId, teacherId, "teacher");
      upsertMembership.run(courseId, annaId, "student");
      upsertMembership.run(courseId, benId, "student");
      upsertMembership.run(courseId, claraId, "student");
      upsertMembership.run(courseId, demoTeacherId, "teacher");
      upsertMembership.run(courseId, demoStudentId, "student");
    }

    // Seed canonical starter template & CAS-backed revision 1.
    const existingTemplate = db
      .prepare(
        "SELECT id FROM templates WHERE school_id = ? AND kind = 'java' AND slug = ?",
      )
      .get(schoolId, "q1-lds/b2-queue-starter") as { id: number } | undefined;

    let templateId: number;
    if (existingTemplate !== undefined) {
      templateId = existingTemplate.id;
    } else {
      const res = db
        .prepare(
          `INSERT INTO templates (
             school_id, owner_id, slug, title, description, kind, visibility, material_scope
           ) VALUES (?, ?, ?, ?, ?, 'java', 'school', 'oer')`,
        )
        .run(
          schoolId,
          teacherId,
          "q1-lds/b2-queue-starter",
          "NRW Queue<String> Starter",
          "Startvorlage für lineare Datenstrukturen in der Q1.",
        );
      templateId = Number(res.lastInsertRowid);
    }

    const existingRev = db
      .prepare(
        "SELECT id FROM template_revisions WHERE template_id = ? AND revision_no = 1",
      )
      .get(templateId) as { id: number } | undefined;

    let templateRevId: number;
    if (existingRev !== undefined) {
      templateRevId = existingRev.id;
    } else {
      const res = db
        .prepare(
          `INSERT INTO template_revisions (
             template_id, revision_no, source, content_sha256, manifest_json,
             bundle_blob_sha256, qa_status, created_by
           ) VALUES (?, 1, 'cockpit', ?, ?, ?, 'verified', ?)`,
        )
        .run(
          templateId,
          templateBlob.sha256,
          JSON.stringify({ entrypoint: "Warteschlange.java" }),
          templateBlob.sha256,
          teacherId,
        );
      templateRevId = Number(res.lastInsertRowid);
    }

    db.prepare(
      `UPDATE templates
          SET current_revision_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ?`,
    ).run(templateRevId, templateId);

    const upsertAssignment = (spec: {
      readonly courseId: number;
      readonly slug: string;
      readonly title: string;
      readonly kind: ModuleKind;
      readonly blockSlug: string;
      readonly position: number;
      readonly instructionsMd: string;
      readonly templateId?: number;
      readonly templateRevId?: number;
      readonly templateSlugRef?: string;
    }): number => {
      const existing = db
        .prepare("SELECT id FROM assignments WHERE course_id = ? AND slug = ?")
        .get(spec.courseId, spec.slug) as { id: number } | undefined;
      if (existing !== undefined) {
        db.prepare(
          `UPDATE assignments
              SET title = ?, kind = ?, block_slug = ?, position = ?,
                  instructions_md = ?, template_id = ?, template_rev_id = ?,
                  template_slug_ref = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(
          spec.title,
          spec.kind,
          spec.blockSlug,
          spec.position,
          spec.instructionsMd,
          spec.templateId ?? null,
          spec.templateRevId ?? null,
          spec.templateSlugRef ?? null,
          existing.id,
        );
        return existing.id;
      }
      const res = db
        .prepare(
          `INSERT INTO assignments (
             school_id, course_id, block_slug, slug, title, kind, layer,
             template_id, template_rev_id, template_slug_ref,
             preset, visibility, position, instructions_md, created_by
           ) VALUES (?, ?, ?, ?, ?, ?, 'core', ?, ?, ?, 'practice', 'visible', ?, ?, ?)`,
        )
        .run(
          schoolId,
          spec.courseId,
          spec.blockSlug,
          spec.slug,
          spec.title,
          spec.kind,
          spec.templateId ?? null,
          spec.templateRevId ?? null,
          spec.templateSlugRef ?? null,
          spec.position,
          spec.instructionsMd,
          teacherId,
        );
      return Number(res.lastInsertRowid);
    };

    const q1QueueId = upsertAssignment({
      courseId: q1Q2InformatikId,
      slug: "q1-lds/b2-queue",
      title: "Warteschlange (NRW Queue<String>)",
      kind: "java",
      blockSlug: "q1-lds",
      position: 1,
      instructionsMd:
        "Implementiere eine Druckerwarteschlange mit der NRW-Klasse `Queue<String>`.",
      templateId,
      templateRevId,
      templateSlugRef: "q1-lds/b2-queue-starter",
    });

    const q1InstahubId = upsertAssignment({
      courseId: q1Q2InformatikId,
      slug: "q1-db/instahub",
      title: "InstaHub — SQL-Abfragen mit JOIN & GROUP BY",
      kind: "sql",
      blockSlug: "q1-db",
      position: 2,
      instructionsMd:
        "Ermittle für jeden InstaHub-Account (`users`) die Anzahl der veröffentlichten Beiträge (`posts`).",
    });

    const q2AutomataId = upsertAssignment({
      courseId: q1Q2InformatikId,
      slug: "q2-auto/gerade-einsen",
      title: "DEA — Gerade Anzahl Einsen",
      kind: "automata",
      blockSlug: "q2-auto",
      position: 3,
      instructionsMd:
        "Entwirf einen deterministischen endlichen Automaten über {0, 1}, der alle Wörter mit gerader Anzahl von Einsen akzeptiert.",
    });

    const kl6HexagonId = upsertAssignment({
      courseId: kl6BlocksId,
      slug: "kl6/buntes-sechseck",
      title: "Buntes Sechseck mit der Turtle",
      kind: "blocks",
      blockSlug: "kl6-turtle",
      position: 1,
      instructionsMd:
        "Zeichne ein buntes Sechseck mit einer Wiederholungsschleife und der Turtle.",
    });

    const diff9PlotId = upsertAssignment({
      courseId: diff9PythonWebId,
      slug: "diff9/python-plot",
      title: "Temperaturkurve mit Python-Plot",
      kind: "python",
      blockSlug: "diff9-python",
      position: 1,
      instructionsMd:
        "Stelle eine wöchentliche Messreihe als Liniendiagramm dar und berechne den Durchschnitt.",
    });

    const upsertWorkspaceWithFile = (spec: {
      readonly ownerId: number;
      readonly courseId: number;
      readonly assignmentId: number;
      readonly kind: ModuleKind;
      readonly name: string;
      readonly filePath: string;
      readonly fileContent: string;
      readonly mimeType: string;
    }): number => {
      const showcaseOptOut = checkBeamerOptOut(spec.fileContent) ? 1 : 0;
      const existingWs = db
        .prepare(
          `SELECT id FROM workspaces
            WHERE owner_id = ? AND course_id = ? AND assignment_id = ? AND name = ?`,
        )
        .get(spec.ownerId, spec.courseId, spec.assignmentId, spec.name) as
        | { id: number }
        | undefined;

      let workspaceId: number;
      if (existingWs !== undefined) {
        workspaceId = existingWs.id;
        db.prepare(
          `UPDATE workspaces
              SET kind = ?, showcase_opt_out = ?,
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(spec.kind, showcaseOptOut, workspaceId);
      } else {
        const res = db
          .prepare(
            `INSERT INTO workspaces (
               owner_id, course_id, assignment_id, kind, name, origin_source, showcase_opt_out
             ) VALUES (?, ?, ?, ?, ?, 'template', ?)`,
          )
          .run(
            spec.ownerId,
            spec.courseId,
            spec.assignmentId,
            spec.kind,
            spec.name,
            showcaseOptOut,
          );
        workspaceId = Number(res.lastInsertRowid);
      }

      const fileName = spec.filePath.split("/").pop() ?? spec.filePath;
      const contentSha = sha256Hex(spec.fileContent);
      const sizeBytes = Buffer.byteLength(spec.fileContent, "utf8");

      const existingFile = db
        .prepare(
          "SELECT id FROM workspace_files WHERE workspace_id = ? AND path = ?",
        )
        .get(workspaceId, spec.filePath) as { id: number } | undefined;

      let fileId: number;
      if (existingFile !== undefined) {
        fileId = existingFile.id;
        db.prepare(
          `UPDATE workspace_files
              SET name = ?, mime_type = ?, content_text = ?, content_sha256 = ?,
                  size_bytes = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
            WHERE id = ?`,
        ).run(
          fileName,
          spec.mimeType,
          spec.fileContent,
          contentSha,
          sizeBytes,
          fileId,
        );
      } else {
        const res = db
          .prepare(
            `INSERT INTO workspace_files (
               workspace_id, path, name, sorting_order, mime_type,
               content_text, content_sha256, size_bytes
             ) VALUES (?, ?, ?, 0, ?, ?, ?, ?)`,
          )
          .run(
            workspaceId,
            spec.filePath,
            fileName,
            spec.mimeType,
            spec.fileContent,
            contentSha,
            sizeBytes,
          );
        fileId = Number(res.lastInsertRowid);
      }

      db.prepare("UPDATE workspaces SET current_file_id = ? WHERE id = ?").run(
        fileId,
        workspaceId,
      );

      return workspaceId;
    };

    const annaQueueId = upsertWorkspaceWithFile({
      ownerId: annaId,
      courseId: q1Q2InformatikId,
      assignmentId: q1QueueId,
      kind: "java",
      name: "Warteschlange — Anna A.",
      filePath: "Warteschlange.java",
      fileContent: ANNA_JAVA_QUEUE_SOURCE,
      mimeType: "text/x-java-source; charset=utf-8",
    });

    const benQueueId = upsertWorkspaceWithFile({
      ownerId: benId,
      courseId: q1Q2InformatikId,
      assignmentId: q1QueueId,
      kind: "java",
      name: "Warteschlange — Ben B.",
      filePath: "Warteschlange.java",
      fileContent: BEN_JAVA_QUEUE_SOURCE,
      mimeType: "text/x-java-source; charset=utf-8",
    });

    const claraInstahubId = upsertWorkspaceWithFile({
      ownerId: claraId,
      courseId: q1Q2InformatikId,
      assignmentId: q1InstahubId,
      kind: "sql",
      name: "InstaHub — Clara C.",
      filePath: "query.sql",
      fileContent: CLARA_SQL_INSTAHUB_SOURCE,
      mimeType: "text/sql; charset=utf-8",
    });

    const teacherStarterId = upsertWorkspaceWithFile({
      ownerId: teacherId,
      courseId: q1Q2InformatikId,
      assignmentId: q1QueueId,
      kind: "java",
      name: "Warteschlange — Vorlage (Lehrkraft)",
      filePath: "Warteschlange.java",
      fileContent: TEACHER_STARTER_JAVA_SOURCE,
      mimeType: "text/x-java-source; charset=utf-8",
    });

    const demoStudentQueueId = upsertWorkspaceWithFile({
      ownerId: demoStudentId,
      courseId: q1Q2InformatikId,
      assignmentId: q1QueueId,
      kind: "java",
      name: "Warteschlange — Starter (Demo)",
      filePath: "Warteschlange.java",
      fileContent: TEACHER_STARTER_JAVA_SOURCE,
      mimeType: "text/x-java-source; charset=utf-8",
    });

    // Seed demo exam in pre-start ('preparing') state with deterministic start code "DEMO26".
    const examTitle = "Q1 Klausur — Lineare Datenstrukturen (Demo)";
    const examStartCode = "DEMO26" as const;
    const existingExam = db
      .prepare("SELECT id FROM exams WHERE course_id = ? AND start_code = ?")
      .get(q1Q2InformatikId, examStartCode) as { id: number } | undefined;

    let examId: number;
    if (existingExam !== undefined) {
      examId = existingExam.id;
      db.prepare(
        `UPDATE exams
            SET title = ?, kind = 'java', exam_mode = 'test', state = 'preparing',
                duration_minutes = 90, template_a_id = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ?`,
      ).run(examTitle, templateId, examId);
    } else {
      const res = db
        .prepare(
          `INSERT INTO exams (
             school_id, course_id, title, kind, exam_mode, state,
             duration_minutes, start_code, template_a_id, proctor_user_ids_json,
             check_allowed, retention_days, settings_json, created_by
           ) VALUES (?, ?, ?, 'java', 'test', 'preparing', 90, ?, ?, ?, 1, 14, ?, ?)`,
        )
        .run(
          schoolId,
          q1Q2InformatikId,
          examTitle,
          examStartCode,
          templateId,
          JSON.stringify([teacherId, demoTeacherId]),
          JSON.stringify({ devPreview: true }),
          teacherId,
        );
      examId = Number(res.lastInsertRowid);
    }

    return {
      schoolId,
      schoolSlug: "luisen-dev",
      previewSchoolId,
      users: {
        teacherId,
        annaId,
        benId,
        claraId,
        demoTeacherId,
        demoStudentId,
      },
      courses: {
        kl6BlocksId,
        diff9PythonWebId,
        q1Q2InformatikId,
      },
      assignments: {
        q1QueueId,
        q1InstahubId,
        q2AutomataId,
        kl6HexagonId,
        diff9PlotId,
      },
      workspaces: {
        annaQueueId,
        benQueueId,
        claraInstahubId,
        teacherStarterId,
        demoStudentQueueId,
      },
      templateId,
      exam: {
        id: examId,
        startCode: examStartCode,
        state: "preparing",
      },
    };
  }, "dev:seed-preview-database");
}
