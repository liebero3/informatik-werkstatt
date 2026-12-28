import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { access, link, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

export const GIT_SNAPSHOT_REFS = [
  "refs/oide/baseline",
  "refs/oide/auto",
  "refs/oide/manual",
  "refs/oide/exam-frozen",
] as const;

export type GitSnapshotRef = (typeof GIT_SNAPSHOT_REFS)[number];

export type GitAuthorSpec =
  | { readonly kind: "student"; readonly userId: number }
  | { readonly kind: "teacher"; readonly userId: number }
  | { readonly kind: "system" };

export type SnapshotFileInput =
  | ReadonlyMap<string, string | Uint8Array | Buffer>
  | Readonly<Record<string, string | Uint8Array | Buffer>>;

export interface CommitSnapshotOptions {
  readonly workspaceId: number;
  readonly ref: GitSnapshotRef;
  readonly files: SnapshotFileInput;
  readonly message: string;
  readonly author: GitAuthorSpec;
  readonly timestamp?: Date;
  readonly parentOid?: string | null;
}

export interface CommitSnapshotResult {
  readonly oid: string;
  readonly treeOid: string;
  readonly parentOid: string | null;
  readonly receiptSha256?: string;
  readonly resolvedIssues: readonly number[];
}

export interface GitDiffEntry {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted";
  readonly oldSha256?: string;
  readonly newSha256?: string;
}

export class ImmutableRefError extends Error {
  readonly workspaceId: number;
  readonly ref: GitSnapshotRef;

  constructor(workspaceId: number, ref: GitSnapshotRef) {
    super(
      `Ref '${ref}' is immutable and already exists for workspace ${workspaceId}.`,
    );
    this.name = "ImmutableRefError";
    this.workspaceId = workspaceId;
    this.ref = ref;
  }
}

const ALLOWED_REFS: ReadonlySet<string> = new Set(GIT_SNAPSHOT_REFS);

const IMMUTABLE_REFS: ReadonlySet<GitSnapshotRef> = new Set([
  "refs/oide/baseline",
  "refs/oide/exam-frozen",
]);

const OID_RE = /^[0-9a-f]{40}$/;
const ISSUE_REF_RE = /\b(?:behebt|fixes)\s+#([1-9]\d*)\b/gi;

type GitObjectType = "blob" | "tree" | "commit";

interface TreeNode {
  readonly files: Map<string, Buffer>;
  readonly dirs: Map<string, TreeNode>;
}

interface ParsedTreeEntry {
  readonly mode: string;
  readonly name: string;
  readonly oid: string;
  readonly isTree: boolean;
}

function createEmptyTreeNode(): TreeNode {
  return {
    files: new Map<string, Buffer>(),
    dirs: new Map<string, TreeNode>(),
  };
}

function assertValidWorkspaceId(workspaceId: number): void {
  if (!Number.isSafeInteger(workspaceId) || workspaceId < 0) {
    throw new Error(`Invalid workspaceId: ${workspaceId}`);
  }
}

function assertValidOid(oid: string): void {
  if (!OID_RE.test(oid)) {
    throw new Error(`Invalid Git OID: '${oid}'`);
  }
}

function assertValidRef(ref: string): asserts ref is GitSnapshotRef {
  if (!ALLOWED_REFS.has(ref)) {
    throw new Error(`Invalid or disallowed Git snapshot ref: '${ref}'`);
  }
}

function isErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function isEnoent(err: unknown): boolean {
  return isErrorCode(err, "ENOENT");
}

function normalizeFileMap(files: SnapshotFileInput): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  const entries: Iterable<[string, string | Uint8Array | Buffer]> =
    files instanceof Map ? files.entries() : Object.entries(files);

  for (const [rawPath, content] of entries) {
    validateRelativePath(rawPath);
    const buf =
      typeof content === "string"
        ? Buffer.from(content, "utf8")
        : Buffer.isBuffer(content)
          ? content
          : Buffer.from(content);
    result.set(rawPath, buf);
  }
  return result;
}

function validateRelativePath(filePath: string): void {
  if (
    filePath.length === 0 ||
    filePath.startsWith("/") ||
    filePath.endsWith("/") ||
    filePath.includes("\0") ||
    filePath.includes("\\")
  ) {
    throw new Error(`Invalid snapshot file path: '${filePath}'`);
  }
  const segments = filePath.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.toLowerCase() === ".git"
    ) {
      throw new Error(`Invalid path segment '${segment}' in '${filePath}'`);
    }
  }
}

function buildTreeHierarchy(files: ReadonlyMap<string, Buffer>): TreeNode {
  const root = createEmptyTreeNode();

  for (const [filePath, content] of files.entries()) {
    const segments = filePath.split("/");
    let current = root;

    for (let i = 0; i < segments.length - 1; i += 1) {
      const dirName = segments[i]!;
      if (current.files.has(dirName)) {
        throw new Error(
          `Path conflict: '${dirName}' is both a file and a directory.`,
        );
      }
      let child = current.dirs.get(dirName);
      if (child === undefined) {
        child = createEmptyTreeNode();
        current.dirs.set(dirName, child);
      }
      current = child;
    }

    const fileName = segments[segments.length - 1]!;
    if (current.dirs.has(fileName)) {
      throw new Error(
        `Path conflict: '${fileName}' is both a directory and a file.`,
      );
    }
    current.files.set(fileName, content);
  }

  return root;
}

function computeSha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Computes the deterministic exam receipt SHA-256 over canonical UTF-8 sorted
 * `path\0sha256\n` lines.
 */
export function computeExamReceiptSha256(
  files: ReadonlyMap<string, Buffer>,
): string {
  const sortedPaths = [...files.keys()].sort((a, b) =>
    Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")),
  );
  const hash = createHash("sha256");
  for (const filePath of sortedPaths) {
    const content = files.get(filePath)!;
    const fileSha = computeSha256Hex(content);
    hash.update(filePath, "utf8");
    hash.update("\0");
    hash.update(fileSha, "ascii");
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * Extracts unique sorted issue numbers referenced via `behebt #<n>` or
 * `fixes #<n>` in a commit message.
 */
export function parseResolvedIssues(message: string): number[] {
  const found = new Set<number>();
  ISSUE_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ISSUE_REF_RE.exec(message)) !== null) {
    const num = Number.parseInt(match[1] ?? "", 10);
    if (Number.isSafeInteger(num) && num >= 1) {
      found.add(num);
    }
  }
  return [...found].sort((a, b) => a - b);
}

async function atomicWriteFile(filePath: string, data: Buffer): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${randomBytes(8).toString("hex")}`;
  try {
    const fh = await open(tmpPath, "wx", 0o600);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmpPath, filePath);
  } catch (err: unknown) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Atomically creates a new file ONLY if `filePath` does not already exist
 * (`tmp -> fsync -> link(tmp, filePath)`). Returns `false` on `EEXIST`.
 */
async function atomicCreateExclusiveFile(
  filePath: string,
  data: Buffer,
): Promise<boolean> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${randomBytes(8).toString("hex")}`;
  try {
    const fh = await open(tmpPath, "wx", 0o600);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await link(tmpPath, filePath);
      return true;
    } catch (err: unknown) {
      if (isErrorCode(err, "EEXIST")) {
        return false;
      }
      throw err;
    }
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Zero-dependency 4-Ref bare Git object store (`node:crypto` SHA-1 + `node:zlib`).
 *
 * Compatible with `git fsck --strict` and enforces zero PII in commit headers.
 */
export class GitObjectStore {
  readonly gitRootDir: string;
  private readonly pseudonymSecret: Buffer;
  private readonly refLocks = new Map<string, Promise<void>>();

  constructor(options: {
    readonly dataDir: string;
    readonly pseudonymSecret: string | Buffer;
  }) {
    if (
      (typeof options.pseudonymSecret === "string" &&
        options.pseudonymSecret.length === 0) ||
      (Buffer.isBuffer(options.pseudonymSecret) &&
        options.pseudonymSecret.byteLength === 0)
    ) {
      throw new Error("GitObjectStore requires a non-empty pseudonymSecret.");
    }
    this.gitRootDir = path.join(path.resolve(options.dataDir), "git");
    this.pseudonymSecret = Buffer.isBuffer(options.pseudonymSecret)
      ? options.pseudonymSecret
      : Buffer.from(options.pseudonymSecret, "utf8");
  }

  private async withRefLock<T>(
    workspaceId: number,
    ref: GitSnapshotRef,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${workspaceId}:${ref}`;
    const previous = this.refLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.refLocks.set(key, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.refLocks.get(key) === tail) {
        this.refLocks.delete(key);
      }
    }
  }

  /** The highest workspace id that has a Git folder, or 0. */
  highestWorkspaceId(): number {
    if (!existsSync(this.gitRootDir)) {
      return 0;
    }
    let highest = 0;
    for (const shard of readdirSync(this.gitRootDir, { withFileTypes: true })) {
      if (!shard.isDirectory()) {
        continue;
      }
      for (const name of readdirSync(path.join(this.gitRootDir, shard.name))) {
        highest = Math.max(highest, Number(/^(\d+)\.git$/.exec(name)?.[1] ?? 0));
      }
    }
    return highest;
  }

  getRepoDir(workspaceId: number): string {
    assertValidWorkspaceId(workspaceId);
    const shard2Hex = (workspaceId & 0xff).toString(16).padStart(2, "0");
    return path.join(this.gitRootDir, shard2Hex, `${workspaceId}.git`);
  }

  private getObjectPath(repoDir: string, oid: string): string {
    assertValidOid(oid);
    return path.join(repoDir, "objects", oid.slice(0, 2), oid.slice(2));
  }

  private getRefPath(repoDir: string, ref: GitSnapshotRef): string {
    assertValidRef(ref);
    return path.join(repoDir, ...ref.split("/"));
  }

  formatIdentity(author: GitAuthorSpec): string {
    if (author.kind === "system") {
      return "System <system@oide.invalid>";
    }
    const hmac12 = createHmac("sha256", this.pseudonymSecret)
      .update(`${author.kind}:${author.userId}`)
      .digest("hex")
      .slice(0, 12);
    if (author.kind === "teacher") {
      return `Teacher <${hmac12}@teacher.oide.invalid>`;
    }
    return `Student <${hmac12}@student.oide.invalid>`;
  }

  /**
   * Ensures a valid bare Git repository exists for the given workspace.
   */
  async ensureRepo(workspaceId: number): Promise<string> {
    const repoDir = this.getRepoDir(workspaceId);
    await mkdir(path.join(repoDir, "objects"), { recursive: true });
    await mkdir(path.join(repoDir, "refs", "heads"), { recursive: true });
    await mkdir(path.join(repoDir, "refs", "oide"), { recursive: true });

    const headPath = path.join(repoDir, "HEAD");
    if (!(await fileExists(headPath))) {
      await atomicWriteFile(headPath, Buffer.from("ref: refs/heads/main\n", "utf8"));
    }

    const configPath = path.join(repoDir, "config");
    if (!(await fileExists(configPath))) {
      const configBody = [
        "[core]",
        "\trepositoryformatversion = 0",
        "\tfilemode = true",
        "\tbare = true",
        "",
      ].join("\n");
      await atomicWriteFile(configPath, Buffer.from(configBody, "utf8"));
    }

    return repoDir;
  }

  private async writeObject(
    repoDir: string,
    type: GitObjectType,
    body: Buffer,
  ): Promise<string> {
    const header = Buffer.from(`${type} ${body.byteLength}\0`, "utf8");
    const raw = Buffer.concat([header, body]);
    const oid = createHash("sha1").update(raw).digest("hex");
    const objPath = this.getObjectPath(repoDir, oid);

    if (await fileExists(objPath)) {
      return oid;
    }

    const compressed = deflateSync(raw);
    await atomicWriteFile(objPath, compressed);
    return oid;
  }

  private async readObject(
    repoDir: string,
    oid: string,
  ): Promise<{ readonly type: GitObjectType; readonly body: Buffer }> {
    const objPath = this.getObjectPath(repoDir, oid);
    const compressed = await readFile(objPath);
    const raw = inflateSync(compressed);

    const nulIdx = raw.indexOf(0);
    if (nulIdx < 0) {
      throw new Error(`Malformed Git object ${oid}: missing header NUL byte.`);
    }
    const headerStr = raw.subarray(0, nulIdx).toString("utf8");
    const spaceIdx = headerStr.indexOf(" ");
    if (spaceIdx < 0) {
      throw new Error(`Malformed Git object ${oid}: invalid header '${headerStr}'.`);
    }
    const type = headerStr.slice(0, spaceIdx) as GitObjectType;
    const expectedLen = Number.parseInt(headerStr.slice(spaceIdx + 1), 10);
    const body = raw.subarray(nulIdx + 1);
    if (body.byteLength !== expectedLen) {
      throw new Error(
        `Corrupted Git object ${oid}: expected ${expectedLen} bytes, got ${body.byteLength}.`,
      );
    }

    return { type, body };
  }

  private async writeTreeNode(
    repoDir: string,
    node: TreeNode,
  ): Promise<string> {
    interface PendingEntry {
      readonly mode: "100644" | "40000";
      readonly name: string;
      readonly sortKey: Buffer;
      readonly oidHex: string;
    }

    const entries: PendingEntry[] = [];

    for (const [name, content] of node.files.entries()) {
      const oidHex = await this.writeObject(repoDir, "blob", content);
      entries.push({
        mode: "100644",
        name,
        sortKey: Buffer.from(name, "utf8"),
        oidHex,
      });
    }

    for (const [dirName, childNode] of node.dirs.entries()) {
      const oidHex = await this.writeTreeNode(repoDir, childNode);
      entries.push({
        mode: "40000",
        name: dirName,
        // Per Git tree sorting rules, directory names sort as if followed by '/'.
        sortKey: Buffer.from(`${dirName}/`, "utf8"),
        oidHex,
      });
    }

    entries.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));

    const chunks: Buffer[] = [];
    for (const entry of entries) {
      chunks.push(Buffer.from(`${entry.mode} ${entry.name}\0`, "utf8"));
      chunks.push(Buffer.from(entry.oidHex, "hex"));
    }

    return this.writeObject(repoDir, "tree", Buffer.concat(chunks));
  }

  private parseTreeBody(body: Buffer): ParsedTreeEntry[] {
    const entries: ParsedTreeEntry[] = [];
    let offset = 0;

    while (offset < body.byteLength) {
      const spaceIdx = body.indexOf(0x20, offset);
      if (spaceIdx < 0) {
        throw new Error("Malformed Git tree entry: missing mode separator.");
      }
      const mode = body.subarray(offset, spaceIdx).toString("ascii");

      const nulIdx = body.indexOf(0x00, spaceIdx + 1);
      if (nulIdx < 0 || nulIdx + 21 > body.byteLength) {
        throw new Error("Malformed Git tree entry: truncated entry.");
      }
      const name = body.subarray(spaceIdx + 1, nulIdx).toString("utf8");
      const oid = body.subarray(nulIdx + 1, nulIdx + 21).toString("hex");
      entries.push({
        mode,
        name,
        oid,
        isTree: mode === "40000" || mode === "040000",
      });
      offset = nulIdx + 21;
    }

    return entries;
  }

  /**
   * Reads a ref's current 40-char hex commit OID, or `null` if it does not exist.
   */
  async readRef(
    workspaceId: number,
    ref: GitSnapshotRef,
  ): Promise<string | null> {
    assertValidRef(ref);
    const repoDir = this.getRepoDir(workspaceId);
    const refPath = this.getRefPath(repoDir, ref);
    try {
      const content = (await readFile(refPath, "utf8")).trim();
      if (content.length === 0) {
        return null;
      }
      assertValidOid(content);
      return content;
    } catch (err: unknown) {
      if (isEnoent(err)) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Writes all blobs, nested trees, and a commit object, then atomically updates
   * the target ref. Enforces immutability for `refs/oide/baseline` and
   * `refs/oide/exam-frozen`, computes `Oide-Receipt-Sha256` for exam seals, and
   * parses `behebt #<n>` / `fixes #<n>` for `refs/oide/manual`.
   */
  async commitSnapshot(
    options: CommitSnapshotOptions,
  ): Promise<CommitSnapshotResult> {
    assertValidWorkspaceId(options.workspaceId);
    assertValidRef(options.ref);

    return this.withRefLock(options.workspaceId, options.ref, async () => {
      const repoDir = await this.ensureRepo(options.workspaceId);
      const existingRefOid = await this.readRef(options.workspaceId, options.ref);

      if (IMMUTABLE_REFS.has(options.ref) && existingRefOid !== null) {
        throw new ImmutableRefError(options.workspaceId, options.ref);
      }

      const fileMap = normalizeFileMap(options.files);
      const treeHierarchy = buildTreeHierarchy(fileMap);
      const treeOid = await this.writeTreeNode(repoDir, treeHierarchy);

      const parentOid =
        options.parentOid !== undefined ? options.parentOid : existingRefOid;
      if (parentOid !== null) {
        assertValidOid(parentOid);
      }

      const identity = this.formatIdentity(options.author);
      const unixSec = Math.floor(
        (options.timestamp ?? new Date()).getTime() / 1000,
      );

      let finalMessage = options.message.replace(/\r\n/g, "\n").trimEnd();
      let receiptSha256: string | undefined;

      if (options.ref === "refs/oide/exam-frozen") {
        receiptSha256 = computeExamReceiptSha256(fileMap);
        const trailer = `Oide-Receipt-Sha256: ${receiptSha256}`;
        finalMessage =
          finalMessage.length > 0 ? `${finalMessage}\n\n${trailer}` : trailer;
      }

      const resolvedIssues =
        options.ref === "refs/oide/manual"
          ? parseResolvedIssues(finalMessage)
          : [];

      const commitLines: string[] = [`tree ${treeOid}`];
      if (parentOid !== null) {
        commitLines.push(`parent ${parentOid}`);
      }
      commitLines.push(`author ${identity} ${unixSec} +0000`);
      commitLines.push(`committer ${identity} ${unixSec} +0000`);
      commitLines.push("");
      commitLines.push(finalMessage);

      const commitBody = Buffer.from(`${commitLines.join("\n")}\n`, "utf8");
      const oid = await this.writeObject(repoDir, "commit", commitBody);

      const refPath = this.getRefPath(repoDir, options.ref);
      const refData = Buffer.from(`${oid}\n`, "utf8");
      if (IMMUTABLE_REFS.has(options.ref)) {
        const created = await atomicCreateExclusiveFile(refPath, refData);
        if (!created) {
          throw new ImmutableRefError(options.workspaceId, options.ref);
        }
      } else {
        await atomicWriteFile(refPath, refData);
      }

      if (receiptSha256 !== undefined) {
        return {
          oid,
          treeOid,
          parentOid,
          receiptSha256,
          resolvedIssues,
        };
      }

      return {
        oid,
        treeOid,
        parentOid,
        resolvedIssues,
      };
    });
  }

  /**
   * Reconstructs the complete file map (`relativePath -> Buffer`) for any commit OID.
   */
  async readCommitFiles(
    workspaceId: number,
    commitOid: string,
  ): Promise<Map<string, Buffer>> {
    assertValidOid(commitOid);
    const repoDir = this.getRepoDir(workspaceId);
    const commitObj = await this.readObject(repoDir, commitOid);
    if (commitObj.type !== "commit") {
      throw new Error(
        `Expected commit object for ${commitOid}, got '${commitObj.type}'.`,
      );
    }

    const commitText = commitObj.body.toString("utf8");
    const treeMatch = /^tree ([0-9a-f]{40})$/m.exec(commitText);
    if (treeMatch === null || treeMatch[1] === undefined) {
      throw new Error(`Commit ${commitOid} is missing a valid tree header.`);
    }

    const files = new Map<string, Buffer>();
    await this.collectTreeFiles(repoDir, treeMatch[1], "", files);
    return files;
  }

  private async collectTreeFiles(
    repoDir: string,
    treeOid: string,
    prefix: string,
    out: Map<string, Buffer>,
  ): Promise<void> {
    const treeObj = await this.readObject(repoDir, treeOid);
    if (treeObj.type !== "tree") {
      throw new Error(`Expected tree object for ${treeOid}, got '${treeObj.type}'.`);
    }

    const entries = this.parseTreeBody(treeObj.body);
    for (const entry of entries) {
      const fullPath = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isTree) {
        await this.collectTreeFiles(repoDir, entry.oid, fullPath, out);
      } else {
        const blobObj = await this.readObject(repoDir, entry.oid);
        if (blobObj.type !== "blob") {
          throw new Error(
            `Expected blob object for ${entry.oid}, got '${blobObj.type}'.`,
          );
        }
        out.set(fullPath, Buffer.from(blobObj.body));
      }
    }
  }

  /**
   * Reads the raw UTF-8 commit payload for inspection/auditing.
   */
  async readCommitRaw(workspaceId: number, commitOid: string): Promise<string> {
    assertValidOid(commitOid);
    const repoDir = this.getRepoDir(workspaceId);
    const obj = await this.readObject(repoDir, commitOid);
    if (obj.type !== "commit") {
      throw new Error(`Expected commit object for ${commitOid}, got '${obj.type}'.`);
    }
    return obj.body.toString("utf8");
  }

  /**
   * Computes a deterministic file-level diff between two commits (`fromOid` may
   * be `null` to diff against an empty tree).
   */
  async diffCommits(
    workspaceId: number,
    fromOid: string | null,
    toOid: string,
  ): Promise<GitDiffEntry[]> {
    const fromFiles =
      fromOid !== null
        ? await this.readCommitFiles(workspaceId, fromOid)
        : new Map<string, Buffer>();
    const toFiles = await this.readCommitFiles(workspaceId, toOid);

    const allPaths = new Set<string>([...fromFiles.keys(), ...toFiles.keys()]);
    const sortedPaths = [...allPaths].sort((a, b) => a.localeCompare(b));
    const diffs: GitDiffEntry[] = [];

    for (const filePath of sortedPaths) {
      const oldBuf = fromFiles.get(filePath);
      const newBuf = toFiles.get(filePath);

      if (oldBuf === undefined && newBuf !== undefined) {
        diffs.push({
          path: filePath,
          status: "added",
          newSha256: computeSha256Hex(newBuf),
        });
      } else if (oldBuf !== undefined && newBuf === undefined) {
        diffs.push({
          path: filePath,
          status: "deleted",
          oldSha256: computeSha256Hex(oldBuf),
        });
      } else if (oldBuf !== undefined && newBuf !== undefined) {
        const oldSha256 = computeSha256Hex(oldBuf);
        const newSha256 = computeSha256Hex(newBuf);
        if (oldSha256 !== newSha256) {
          diffs.push({
            path: filePath,
            status: "modified",
            oldSha256,
            newSha256,
          });
        }
      }
    }

    return diffs;
  }
}
