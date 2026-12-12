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
});
