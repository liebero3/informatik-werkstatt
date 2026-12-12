import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseManager } from "../db/database-manager.js";
import {
  CasBlobNotFoundError,
  CasBlobStore,
  CasIntegrityError,
} from "./cas-blob-store.js";

describe("CasBlobStore", () => {
  const tempDirs: string[] = [];
  const managers: DatabaseManager[] = [];

  function setup(): {
    dataDir: string;
    dbManager: DatabaseManager;
    store: CasBlobStore;
  } {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "oide-cas-test-"));
    tempDirs.push(dataDir);
    const dbManager = new DatabaseManager({
      dbPath: path.join(dataDir, "onlineide.db"),
    });
    dbManager.migrate();
    managers.push(dbManager);
    const store = new CasBlobStore({ dataDir, dbManager });
    return { dataDir, dbManager, store };
  }

  afterEach(() => {
    while (managers.length > 0) {
      managers.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("round-trips small uncompressed and large (>4KiB) zstd-compressed blobs and deduplicates", async () => {
    const { store } = setup();

    const smallPayload = Buffer.from("hello clean-room world", "utf8");
    const smallMeta = await store.put(smallPayload, {
      mimeType: "text/plain; charset=utf-8",
    });
    expect(smallMeta.compression).toBe("none");
    expect(smallMeta.uncompressedBytes).toBe(smallPayload.byteLength);
    expect(smallMeta.sizeBytes).toBe(smallPayload.byteLength);
    expect(existsSync(store.getBlobPath(smallMeta.sha256))).toBe(true);

    const smallRead = await store.get(smallMeta.sha256);
    expect(smallRead.data.equals(smallPayload)).toBe(true);

    // Large compressible payload (> 4096 bytes) should use zstd and shrink.
    const largePayload = Buffer.from("public class Main {}\n".repeat(400), "utf8");
    expect(largePayload.byteLength).toBeGreaterThan(4096);
    const largeMeta = await store.put(largePayload, {
      mimeType: "text/plain; charset=utf-8",
    });
    expect(largeMeta.compression).toBe("zstd");
    expect(largeMeta.uncompressedBytes).toBe(largePayload.byteLength);
    expect(largeMeta.sizeBytes).toBeLessThan(largePayload.byteLength);

    const largeRead = await store.get(largeMeta.sha256);
    expect(largeRead.data.equals(largePayload)).toBe(true);

    // Deduplication: putting identical payload returns the same sha256.
    const dedupMeta = await store.put(largePayload, {
      mimeType: "text/plain; charset=utf-8",
    });
    expect(dedupMeta.sha256).toBe(largeMeta.sha256);

    // Already-compressed MIME types remain uncompressed even when > 4096 bytes.
    const pngPayload = Buffer.alloc(6000, 0x89);
    const pngMeta = await store.put(pngPayload, { mimeType: "image/png" });
    expect(pngMeta.compression).toBe("none");
  });

  it("detects SHA-256 integrity corruption and missing blobs on get()", async () => {
    const { store } = setup();

    const payload = Buffer.from("integrity check payload", "utf8");
    const meta = await store.put(payload, { mimeType: "text/plain" });

    // Corrupt file on disk.
    writeFileSync(store.getBlobPath(meta.sha256), Buffer.from("corrupted!!"));

    await expect(store.get(meta.sha256)).rejects.toBeInstanceOf(
      CasIntegrityError,
    );

    // Re-putting the canonical payload heals the corrupted file atomically.
    await store.put(payload, { mimeType: "text/plain" });
    const healed = await store.get(meta.sha256);
    expect(healed.data.equals(payload)).toBe(true);

    // Missing blob throws CasBlobNotFoundError.
    await expect(store.get("0".repeat(64))).rejects.toBeInstanceOf(
      CasBlobNotFoundError,
    );
  });

  it("performs 2-phase mark-and-sweep GC across all 6 reference columns with grace period & re-reference cancellation", async () => {
    const { dbManager, store } = setup();

    // Put 7 blobs: 6 referenced (one per canonical reference column) + 1 orphan.
    const bTemplate = await store.put(Buffer.from("template-bundle"), {
      mimeType: "application/octet-stream",
    });
    const bArtifact = await store.put(Buffer.from("workspace-artifact"), {
      mimeType: "application/octet-stream",
    });
    const bExamExport = await store.put(Buffer.from("exam-export"), {
      mimeType: "application/zip",
    });
    const bVerifOut = await store.put(Buffer.from("verif-output"), {
      mimeType: "text/plain",
    });
    const bBugReport = await store.put(Buffer.from("bug-report"), {
      mimeType: "application/json",
    });
    const bBugCluster = await store.put(Buffer.from("bug-cluster-min"), {
      mimeType: "text/plain",
    });
    const bOrphan = await store.put(Buffer.from("orphan-blob"), {
      mimeType: "text/plain",
    });
    const bReref = await store.put(Buffer.from("re-referenced-later"), {
      mimeType: "text/plain",
    });

    const fixtureIds = dbManager.writeTx((db) => {
      const schoolId = Number(
        db
          .prepare("INSERT INTO schools (slug, name) VALUES ('s', 'School')")
          .run().lastInsertRowid,
      );
      const userId = Number(
        db
          .prepare("INSERT INTO users (school_id, username) VALUES (?, 'u1')")
          .run(schoolId).lastInsertRowid,
      );
      const courseId = Number(
        db
          .prepare(
            "INSERT INTO courses (school_id, slug, title, school_year) VALUES (?, 'c1', 'C1', '2026/27')",
          )
          .run(schoolId).lastInsertRowid,
      );
      const templateId = Number(
        db
          .prepare(
            "INSERT INTO templates (school_id, slug, title, kind) VALUES (?, 't1', 'T1', 'java')",
          )
          .run(schoolId).lastInsertRowid,
      );
      // 1. template_revisions.bundle_blob_sha256
      db.prepare(
        `INSERT INTO template_revisions (template_id, revision_no, content_sha256, bundle_blob_sha256)
         VALUES (?, 1, ?, ?)`,
      ).run(templateId, bTemplate.sha256, bTemplate.sha256);

      const wsId = Number(
        db
          .prepare(
            "INSERT INTO workspaces (owner_id, kind, name) VALUES (?, 'java', 'WS')",
          )
          .run(userId).lastInsertRowid,
      );
      // 2. workspace_artifacts.blob_sha256
      db.prepare(
        `INSERT INTO workspace_artifacts (workspace_id, role, path, blob_sha256, mime_type, size_bytes)
         VALUES (?, 'plot', 'p.bin', ?, 'application/octet-stream', 18)`,
      ).run(wsId, bArtifact.sha256);

      const examId = Number(
        db
          .prepare(
            "INSERT INTO exams (school_id, course_id, title, kind, duration_minutes) VALUES (?, ?, 'E', 'java', 45)",
          )
          .run(schoolId, courseId).lastInsertRowid,
      );
      // 3. exam_exports.blob_sha256
      db.prepare(
        `INSERT INTO exam_exports (exam_id, export_kind, blob_sha256, manifest_sha256, signature_ed25519, attempt_count)
         VALUES (?, 'archive_zip', ?, ?, 'sig', 0)`,
      ).run(examId, bExamExport.sha256, bExamExport.sha256);

      // 4. verification_runs.output_blob_sha256
      db.prepare(
        `INSERT INTO verification_runs (workspace_id, user_id, kind, source, output_blob_sha256)
         VALUES (?, ?, 'java', 'server_grader', ?)`,
      ).run(wsId, userId, bVerifOut.sha256);

      // 6. bug_clusters.minimized_blob_sha256
      const clusterId = Number(
        db
          .prepare(
            `INSERT INTO bug_clusters
               (fingerprint_hash, fingerprint_kind, module_kind, title, first_seen_build_sha, last_seen_build_sha, minimized_blob_sha256)
             VALUES (?, 'ice', 'java', 'Cluster', 'abc', 'abc', ?)`,
          )
          .run(bBugCluster.sha256, bBugCluster.sha256).lastInsertRowid,
      );

      // 5. bug_reports.bundle_blob_sha256
      db.prepare(
        `INSERT INTO bug_reports
           (public_id, cluster_id, category, module_kind, app_build_sha, env_summary_json,
            bundle_blob_sha256, bundle_uncompressed_bytes, code_attached)
         VALUES ('BR-1', ?, 'auto_ice', 'java', 'abc', '{}', ?, 10, 0)`,
      ).run(clusterId, bBugReport.sha256);

      return { wsId };
    });

    const t0 = new Date("2026-12-01T03:15:00.000Z");
    const mark1 = store.markUnreferencedBlobs({ now: t0, graceDays: 7 });
    // Exactly bOrphan and bReref should be marked.
    expect(mark1.markedCount).toBe(2);
    expect(mark1.unmarkedCount).toBe(0);

    // Before grace period expires (day 6): nothing is swept.
    const tDay6 = new Date("2026-12-07T03:15:00.000Z");
    const earlySweep = await store.sweepEligibleBlobs({ now: tDay6 });
    expect(earlySweep.sweptCount).toBe(0);
    expect(store.has(bOrphan.sha256)).toBe(true);

    // Re-reference bReref before sweep!
    dbManager.writeTx((db) => {
      db.prepare(
        `INSERT INTO workspace_artifacts (workspace_id, role, path, blob_sha256, mime_type, size_bytes)
         VALUES (?, 'dataset', 're.bin', ?, 'text/plain', 19)`,
      ).run(fixtureIds.wsId, bReref.sha256);
    });

    // Running mark again clears gc_eligible_at on bReref.
    const mark2 = store.markUnreferencedBlobs({ now: tDay6, graceDays: 7 });
    expect(mark2.unmarkedCount).toBe(1);
    expect(mark2.markedCount).toBe(0);

    // After grace period expires (day 8): ONLY bOrphan is swept and unlinked.
    const tDay8 = new Date("2026-12-09T03:15:00.000Z");
    const sweep = await store.sweepEligibleBlobs({ now: tDay8 });
    expect(sweep.sweptCount).toBe(1);
    expect(sweep.sweptSha256s).toEqual([bOrphan.sha256]);
    expect(store.has(bOrphan.sha256)).toBe(false);
    expect(existsSync(store.getBlobPath(bOrphan.sha256))).toBe(false);

    // All 6 referenced blobs + re-referenced blob remain intact and readable.
    for (const kept of [
      bTemplate,
      bArtifact,
      bExamExport,
      bVerifOut,
      bBugReport,
      bBugCluster,
      bReref,
    ]) {
      expect(store.has(kept.sha256)).toBe(true);
      expect(existsSync(store.getBlobPath(kept.sha256))).toBe(true);
    }
  });

  it("serializes concurrent sweepEligibleBlobs() and put() for the same sha256 without data loss", async () => {
    const { store } = setup();

    // Exercise both scheduling orders and repeated iterations to stress the race.
    for (let i = 0; i < 10; i += 1) {
      const payload = Buffer.from(`concurrent-gc-put-payload-${i}-`.repeat(200), "utf8");
      const initial = await store.put(payload, { mimeType: "text/plain" });

      const t0 = new Date("2026-12-01T00:00:00.000Z");
      store.markUnreferencedBlobs({ now: t0, graceDays: 7 });
      const pastGrace = new Date("2026-12-10T00:00:00.000Z");

      if (i % 2 === 0) {
        await Promise.all([
          store.sweepEligibleBlobs({ now: pastGrace }),
          store.put(payload, { mimeType: "text/plain" }),
        ]);
      } else {
        await Promise.all([
          store.put(payload, { mimeType: "text/plain" }),
          store.sweepEligibleBlobs({ now: pastGrace }),
        ]);
      }

      // Regardless of lock acquisition order, put() guarantees an intact blob.
      const loaded = await store.get(initial.sha256);
      expect(loaded.data.equals(payload)).toBe(true);
    }

    // Parallel put() calls with different compression hints must not corrupt metadata vs disk.
    const mixedPayload = Buffer.from("parallel-compression-race-".repeat(300), "utf8");
    const [r1, r2, r3] = await Promise.all([
      store.put(mixedPayload, { mimeType: "text/plain", compression: "none" }),
      store.put(mixedPayload, { mimeType: "text/plain", compression: "zstd" }),
      store.put(mixedPayload, { mimeType: "text/plain", compression: "gzip" }),
    ]);
    expect(r1.sha256).toBe(r2.sha256);
    expect(r2.sha256).toBe(r3.sha256);
    const verified = await store.get(r1.sha256);
    expect(verified.data.equals(mixedPayload)).toBe(true);
  });
});
