import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeExamReceiptSha256,
  GitObjectStore,
  ImmutableRefError,
  parseResolvedIssues,
} from "./git-object-store.js";

describe("GitObjectStore", () => {
  const tempDirs: string[] = [];

  function createStore(): GitObjectStore {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "oide-git-test-"));
    tempDirs.push(dataDir);
    return new GitObjectStore({
      dataDir,
      pseudonymSecret: "test-server-pseudonym-secret-32b",
    });
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("writes nested trees with Git tree sort order, all 4 refs, and passes real `git fsck --strict`", async () => {
    const store = createStore();
    const wsId = 42;

    // Include tricky Git tree sort names: 'foo-bar.txt' ('-' = 0x2d) MUST sort
    // before directory 'foo/' ('/' = 0x2f) for `git fsck --strict` to pass!
    const baseline = await store.commitSnapshot({
      workspaceId: wsId,
      ref: "refs/oide/baseline",
      files: {
        "README.md": "# Starter\n",
        "foo-bar.txt": "hyphen file\n",
        "foo/baz.txt": "nested file\n",
        "src/Main.java": "public class Main {}\n",
        "src/util/Helper.java": "package util;\npublic class Helper {}\n",
      },
      message: "Initial template baseline",
      author: { kind: "system" },
      timestamp: new Date("2026-12-12T08:00:00Z"),
    });

    expect(baseline.parentOid).toBeNull();
    expect(baseline.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(await store.readRef(wsId, "refs/oide/baseline")).toBe(baseline.oid);

    // refs/oide/baseline is immutable.
    await expect(
      store.commitSnapshot({
        workspaceId: wsId,
        ref: "refs/oide/baseline",
        files: { "README.md": "overwrite" },
        message: "Should fail",
        author: { kind: "system" },
      }),
    ).rejects.toBeInstanceOf(ImmutableRefError);

    // Append-only auto chain.
    const auto1 = await store.commitSnapshot({
      workspaceId: wsId,
      ref: "refs/oide/auto",
      files: {
        "README.md": "# Starter\n",
        "src/Main.java": "public class Main { int a = 1; }\n",
      },
      message: "auto: idle 15s",
      author: { kind: "student", userId: 777 },
      timestamp: new Date("2026-12-12T08:05:00Z"),
    });

    const auto2 = await store.commitSnapshot({
      workspaceId: wsId,
      ref: "refs/oide/auto",
      files: {
        "README.md": "# Starter\n",
        "src/Main.java": "public class Main { int a = 2; }\n",
        "src/Extra.java": "public class Extra {}\n",
      },
      message: "auto: pre-verify",
      author: { kind: "student", userId: 777 },
      timestamp: new Date("2026-12-12T08:06:00Z"),
    });
    expect(auto2.parentOid).toBe(auto1.oid);

    // Manual commit parsing German & English issue references.
    const manual = await store.commitSnapshot({
      workspaceId: wsId,
      ref: "refs/oide/manual",
      files: {
        "src/Main.java": "public class Main { int a = 2; }\n",
      },
      message: "Fixed null check (behebt #3, fixes #12, Behebt #3)",
      author: { kind: "student", userId: 777 },
      timestamp: new Date("2026-12-12T08:10:00Z"),
    });
    expect(manual.resolvedIssues).toEqual([3, 12]);

    // Zero PII in commit headers.
    const rawManualCommit = await store.readCommitRaw(wsId, manual.oid);
    expect(rawManualCommit).toMatch(
      /^author Student <[0-9a-f]{12}@student\.oide\.invalid> \d+ \+0000$/m,
    );
    expect(rawManualCommit).not.toContain("777");

    // Exam-frozen immutable seal with deterministic Oide-Receipt-Sha256 trailer.
    const examFiles = {
      "src/util/Helper.java": "package util;\npublic class Helper {}\n",
      "src/Main.java": "public class Main { int a = 2; }\n",
    };
    const frozen = await store.commitSnapshot({
      workspaceId: wsId,
      ref: "refs/oide/exam-frozen",
      files: examFiles,
      message: "Exam submission sealed",
      author: { kind: "student", userId: 777 },
      timestamp: new Date("2026-12-12T09:00:00Z"),
    });
    expect(frozen.receiptSha256).toMatch(/^[0-9a-f]{64}$/);

    // Receipt SHA-256 is deterministic regardless of key insertion order.
    const expectedReceipt = computeExamReceiptSha256(
      new Map([
        ["src/Main.java", Buffer.from(examFiles["src/Main.java"])],
        ["src/util/Helper.java", Buffer.from(examFiles["src/util/Helper.java"])],
      ]),
    );
    expect(frozen.receiptSha256).toBe(expectedReceipt);

    const rawFrozenCommit = await store.readCommitRaw(wsId, frozen.oid);
    expect(rawFrozenCommit).toContain(
      `Oide-Receipt-Sha256: ${expectedReceipt}`,
    );

    // refs/oide/exam-frozen is immutable.
    await expect(
      store.commitSnapshot({
        workspaceId: wsId,
        ref: "refs/oide/exam-frozen",
        files: examFiles,
        message: "Second seal attempt",
        author: { kind: "student", userId: 777 },
      }),
    ).rejects.toBeInstanceOf(ImmutableRefError);

    // Round-trip readCommitFiles().
    const restored = await store.readCommitFiles(wsId, baseline.oid);
    expect([...restored.keys()].sort()).toEqual([
      "README.md",
      "foo-bar.txt",
      "foo/baz.txt",
      "src/Main.java",
      "src/util/Helper.java",
    ]);
    expect(restored.get("src/util/Helper.java")?.toString("utf8")).toBe(
      "package util;\npublic class Helper {}\n",
    );

    // diffCommits() between auto1 and auto2.
    const diffs = await store.diffCommits(wsId, auto1.oid, auto2.oid);
    expect(diffs.map((d) => ({ path: d.path, status: d.status }))).toEqual([
      { path: "src/Extra.java", status: "added" },
      { path: "src/Main.java", status: "modified" },
    ]);

    // Real `git fsck --strict` verification on the generated bare repo!
    const repoDir = store.getRepoDir(wsId);
    const fsckOut = execFileSync("git", ["--git-dir", repoDir, "fsck", "--strict"], {
      encoding: "utf8",
    });
    expect(fsckOut).not.toContain("error");
    expect(fsckOut).not.toContain("missing");
  });

  it("parses behebt/fixes issue references cleanly", () => {
    expect(parseResolvedIssues("behebt #5 und fixes #2 und BEHEBT #5")).toEqual([
      2, 5,
    ]);
    expect(parseResolvedIssues("no issue refs here")).toEqual([]);
  });

  it("prevents immutable ref TOCTOU races on concurrent exam-frozen commits (single and cross-instance)", async () => {
    const store1 = createStore();
    // Second instance pointing at the same dataDir exercises OS-level link() EEXIST.
    const dataDir = path.dirname(store1.gitRootDir);
    const store2 = new GitObjectStore({
      dataDir,
      pseudonymSecret: "test-server-pseudonym-secret-32b",
    });

    // 1. Same-instance parallel race.
    const sameInstanceResults = await Promise.allSettled([
      store1.commitSnapshot({
        workspaceId: 101,
        ref: "refs/oide/exam-frozen",
        files: { "Main.java": "class Main { int v = 1; }\n" },
        message: "Seal attempt A",
        author: { kind: "student", userId: 10 },
        timestamp: new Date("2026-12-12T09:00:00Z"),
      }),
      store1.commitSnapshot({
        workspaceId: 101,
        ref: "refs/oide/exam-frozen",
        files: { "Main.java": "class Main { int v = 2; }\n" },
        message: "Seal attempt B",
        author: { kind: "student", userId: 10 },
        timestamp: new Date("2026-12-12T09:00:01Z"),
      }),
    ]);

    const fulfilled1 = sameInstanceResults.filter((r) => r.status === "fulfilled");
    const rejected1 = sameInstanceResults.filter((r) => r.status === "rejected");
    expect(fulfilled1).toHaveLength(1);
    expect(rejected1).toHaveLength(1);
    expect(rejected1[0]?.reason).toBeInstanceOf(ImmutableRefError);
    expect(await store1.readRef(101, "refs/oide/exam-frozen")).toBe(
      fulfilled1[0]?.value.oid,
    );

    // 2. Cross-instance parallel race (exercises link() EEXIST without shared in-memory lock).
    const crossInstanceResults = await Promise.allSettled([
      store1.commitSnapshot({
        workspaceId: 102,
        ref: "refs/oide/exam-frozen",
        files: { "Main.java": "class Main { int v = 1; }\n" },
        message: "Cross-instance seal A",
        author: { kind: "student", userId: 11 },
        timestamp: new Date("2026-12-12T09:00:00Z"),
      }),
      store2.commitSnapshot({
        workspaceId: 102,
        ref: "refs/oide/exam-frozen",
        files: { "Main.java": "class Main { int v = 2; }\n" },
        message: "Cross-instance seal B",
        author: { kind: "student", userId: 11 },
        timestamp: new Date("2026-12-12T09:00:01Z"),
      }),
    ]);

    const fulfilled2 = crossInstanceResults.filter((r) => r.status === "fulfilled");
    const rejected2 = crossInstanceResults.filter((r) => r.status === "rejected");
    expect(fulfilled2).toHaveLength(1);
    expect(rejected2).toHaveLength(1);
    expect(rejected2[0]?.reason).toBeInstanceOf(ImmutableRefError);
    expect(await store1.readRef(102, "refs/oide/exam-frozen")).toBe(
      fulfilled2[0]?.value.oid,
    );
  });

  it("serializes concurrent mutable ref commits into a clean linear parent chain", async () => {
    const store = createStore();
    const wsId = 202;

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        store.commitSnapshot({
          workspaceId: wsId,
          ref: "refs/oide/auto",
          files: { "Main.java": `class Main { int step = ${n}; }\n` },
          message: `auto step ${n}`,
          author: { kind: "student", userId: 20 },
          timestamp: new Date(Date.UTC(2026, 11, 12, 10, 0, n)),
        }),
      ),
    );

    // Walk backwards from final ref tip and verify every commit is chained cleanly.
    const tipOid = await store.readRef(wsId, "refs/oide/auto");
    expect(tipOid).not.toBeNull();

    const byOid = new Map(results.map((r) => [r.oid, r]));
    const visited: string[] = [];
    let cursor: string | null = tipOid;
    while (cursor !== null) {
      visited.push(cursor);
      const entry = byOid.get(cursor);
      expect(entry).toBeDefined();
      cursor = entry?.parentOid ?? null;
    }

    expect(visited).toHaveLength(5);
    expect(new Set(visited).size).toBe(5);

    const fsckOut = execFileSync(
      "git",
      ["--git-dir", store.getRepoDir(wsId), "fsck", "--strict"],
      { encoding: "utf8" },
    );
    expect(fsckOut).not.toContain("error");
  });

  it("rejects invalid or path-traversal refs at runtime", async () => {
    const store = createStore();
    const badRefs = [
      "../../etc/passwd",
      "refs/heads/main",
      "refs/oide/../HEAD",
      "refs/oide/unknown",
      "",
    ];

    for (const badRef of badRefs) {
      await expect(
        store.readRef(1, badRef as unknown as "refs/oide/auto"),
      ).rejects.toThrow(/Invalid or disallowed Git snapshot ref/);

      await expect(
        store.commitSnapshot({
          workspaceId: 1,
          ref: badRef as unknown as "refs/oide/auto",
          files: { "Main.java": "class Main {}\n" },
          message: "should reject",
          author: { kind: "system" },
        }),
      ).rejects.toThrow(/Invalid or disallowed Git snapshot ref/);
    }
  });
});
