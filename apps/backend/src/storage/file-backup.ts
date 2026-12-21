import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CasBlobStore } from "./cas-blob-store.js";
import type { GitObjectStore } from "./git-object-store.js";

export interface BlobBackupResult {
  readonly copiedBlobs: number;
  /** Blobs listed in the database whose live file is missing or corrupted. */
  readonly unreadableBlobs: readonly string[];
}

export interface GitBackupResult {
  readonly updatedRepos: number;
}

function isEnoent(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

async function readDirIfExists(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return [];
    }
    throw err;
  }
}

/** Publishes `target` through a temporary file, so an existing target is always complete. */
async function writeAtomically(
  target: string,
  write: (tmpPath: string) => Promise<void>,
): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const tmpPath = `${target}.tmp.${randomBytes(8).toString("hex")}`;
  try {
    await write(tmpPath);
    const fh = await open(tmpPath, "r");
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmpPath, target);
  } catch (err: unknown) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function copyAtomically(source: string, target: string): Promise<void> {
  // FICLONE shares disk space where the file system supports it and copies otherwise.
  return writeAtomically(target, (tmpPath) =>
    copyFile(source, tmpPath, constants.COPYFILE_FICLONE),
  );
}

function backupBlobRoot(backupDir: string): string {
  return path.join(backupDir, "blobs", "sha256");
}

/** Maps every blob listed in the database copy to its file size. */
function readListedBlobs(databaseCopyPath: string): Map<string, number> {
  const db = new DatabaseSync(databaseCopyPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT sha256, size_bytes FROM blobs").all() as Array<{
      sha256: string;
      size_bytes: number;
    }>;
    return new Map(rows.map((row) => [row.sha256, row.size_bytes]));
  } finally {
    db.close();
  }
}

/** Copies the integrity-checked blobs listed in the database copy that the backup lacks. */
export async function backupBlobs(options: {
  readonly casStore: CasBlobStore;
  readonly databaseCopyPath: string;
  readonly backupDir: string;
  readonly signal: AbortSignal;
}): Promise<BlobBackupResult> {
  const { casStore, signal } = options;
  const backupRoot = backupBlobRoot(options.backupDir);

  let copiedBlobs = 0;
  const unreadableBlobs: string[] = [];
  for (const [sha256, sizeBytes] of readListedBlobs(options.databaseCopyPath)) {
    signal.throwIfAborted();
    const target = path.join(backupRoot, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
    const existing = await stat(target).catch(() => null);
    if (existing?.size === sizeBytes) {
      continue;
    }
    try {
      await casStore.get(sha256);
    } catch {
      unreadableBlobs.push(sha256);
      continue;
    }
    await copyAtomically(casStore.getBlobPath(sha256), target);
    copiedBlobs += 1;
  }
  return { copiedBlobs, unreadableBlobs };
}

/** Removes backup files that the published database copy no longer lists. */
export async function pruneBackupBlobs(options: {
  readonly databaseCopyPath: string;
  readonly backupDir: string;
  readonly signal: AbortSignal;
}): Promise<{ readonly removedBlobs: number }> {
  const backupRoot = backupBlobRoot(options.backupDir);
  const listed = readListedBlobs(options.databaseCopyPath);

  let removedBlobs = 0;
  for (const aa of await readDirIfExists(backupRoot)) {
    for (const bb of await readDirIfExists(path.join(backupRoot, aa))) {
      for (const name of await readDirIfExists(path.join(backupRoot, aa, bb))) {
        options.signal.throwIfAborted();
        if (!listed.has(name)) {
          await rm(path.join(backupRoot, aa, bb, name), { force: true });
          removedBlobs += 1;
        }
      }
    }
  }
  return { removedBlobs };
}

/**
 * Copies new Git objects and refs to `<backupDir>/git`. Refs are read before and written after
 * the objects: objects are immutable and never deleted, so every copied ref stays complete
 * even while students keep saving.
 */
export async function backupGitRepos(options: {
  readonly gitStore: GitObjectStore;
  readonly backupDir: string;
  readonly signal: AbortSignal;
}): Promise<GitBackupResult> {
  const sourceRoot = options.gitStore.gitRootDir;
  const backupRoot = path.join(options.backupDir, "git");

  let updatedRepos = 0;
  for (const shard of await readDirIfExists(sourceRoot)) {
    for (const repo of await readDirIfExists(path.join(sourceRoot, shard))) {
      const source = path.join(sourceRoot, shard, repo);
      const target = path.join(backupRoot, shard, repo);

      const changed = new Map<string, Buffer>();
      const refNames = (await readDirIfExists(path.join(source, "refs", "oide")))
        .filter((name) => !name.includes(".tmp."))
        .map((name) => path.join("refs", "oide", name));
      for (const name of ["HEAD", "config", ...refNames]) {
        const content = await readFile(path.join(source, name)).catch((err: unknown) => {
          if (isEnoent(err)) {
            return null; // The repository is being created right now.
          }
          throw err;
        });
        const saved = await readFile(path.join(target, name)).catch(() => null);
        if (content !== null && saved?.equals(content) !== true) {
          changed.set(name, content);
        }
      }
      if (changed.size === 0) {
        continue;
      }

      for (const fanout of await readDirIfExists(path.join(source, "objects"))) {
        options.signal.throwIfAborted();
        const saved = new Set(await readDirIfExists(path.join(target, "objects", fanout)));
        for (const name of await readDirIfExists(path.join(source, "objects", fanout))) {
          if (!saved.has(name) && !name.includes(".tmp.")) {
            await copyAtomically(
              path.join(source, "objects", fanout, name),
              path.join(target, "objects", fanout, name),
            );
          }
        }
      }
      for (const [name, content] of changed) {
        await writeAtomically(path.join(target, name), async (tmpPath) => {
          const fh = await open(tmpPath, "wx", 0o600);
          try {
            await fh.writeFile(content);
          } finally {
            await fh.close();
          }
        });
      }
      updatedRepos += 1;
    }
  }
  return { updatedRepos };
}
