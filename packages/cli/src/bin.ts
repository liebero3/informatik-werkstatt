#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { verifyPath } from "./verify/task-verifier.js";
import { McpStdioServer } from "./mcp/stdio-server.js";
import { describeImportWarnings, importLegacyDatabase } from "./importer/legacy-importer.js";
import { executeCourseSync, redactToken } from "./sync/course-sync.js";
import { formatSyncReport } from "./sync/report.js";

function printUsage(): void {
  process.stderr.write(
    [
      "Usage:",
      "  oide verify <path>   Validate an oide.yaml task or oide-course.yaml course directory",
      "  oide sync --dir <courseDir> --api <url> [--token <oidea2_...>] [--course <slug>] [--dry-run]",
      "            [--skip <task-slug>]... [--overwrite] [--archive-missing] [--json]",
      "                       Create or update a course from an oide-course.yaml directory",
      "                       --token            Agent key with scope templates:sync; better pass it as OIDE_AGENT_TOKEN",
      "                       --course           Fill this existing course instead of the one in oide-course.yaml",
      "                       --dry-run          Only report what would change",
      "                       --skip             Leave out this task of the directory, e.g. one that belongs to an exam",
      "                       --overwrite        Replace changes made in the cockpit since the last sync",
      "                       --archive-missing  Archive synced assignments that are no longer in the directory",
      "  oide mcp             Start the thin stdio JSON-RPC 2.0 MCP adapter (requires OIDE_API_URL and OIDE_AGENT_TOKEN)",
      "  oide import-legacy-db --source <legacy.db> --target <target.db> [--data-dir <legacy-data>] [--target-data-dir <new-data>] [--same-source] [--fallback-school <school>] [--dry-run] [--json]",
      "                       --same-source      Repeat an import although no commit-pseudonym proves that the target came from this legacy database",
      "                       --fallback-school  Name or slug of the school for rows that name none, if there are several schools",
      "                       --dry-run          Only report what would change",
      "",
    ].join("\n"),
  );
}

/** Unknown options are an error: `--dryrun` must never start a real sync. */
function parseSyncArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    options: {
      dir: { type: "string", default: "." },
      api: { type: "string" },
      token: { type: "string" },
      course: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      skip: { type: "string", multiple: true, default: [] },
      overwrite: { type: "boolean", default: false },
      "archive-missing": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  }).values;
}

/** Unknown options are an error: `--dryrun` must never start a real import. */
function parseImportArgs(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    options: {
      source: { type: "string" },
      target: { type: "string" },
      "data-dir": { type: "string" },
      "target-data-dir": { type: "string" },
      "same-source": { type: "boolean", default: false },
      "fallback-school": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  }).values;
}

export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const [command, ...rest] = argv;

  if (command === "verify") {
    const target = rest[0] ?? ".";
    const result = verifyPath(target);
    if (result.ok) {
      process.stdout.write(
        `[oide verify] PASSED (${result.kind}): ${result.dirPath}\n`,
      );
      return 0;
    }
    process.stderr.write(
      `[oide verify] FAILED (${result.kind}): ${result.dirPath}\n`,
    );
    for (const d of result.diagnostics) {
      const loc = d.filePath !== undefined ? ` (${d.filePath})` : "";
      process.stderr.write(`  - [${d.code}]${loc}: ${d.message}\n`);
    }
    return 1;
  }

  if (command === "sync") {
    let parsed: ReturnType<typeof parseSyncArgs>;
    try {
      parsed = parseSyncArgs(rest);
    } catch (err: unknown) {
      process.stderr.write(
        `[oide sync] ${redactToken(err instanceof Error ? err.message : String(err))}\n`,
      );
      printUsage();
      return 1;
    }
    const apiUrl = parsed.api ?? env["OIDE_API_URL"]?.trim();
    const agentToken = parsed.token ?? env["OIDE_AGENT_TOKEN"]?.trim();

    const result = await executeCourseSync({
      courseDir: parsed.dir,
      ...(parsed.course !== undefined ? { courseSlug: parsed.course } : {}),
      ...(apiUrl !== undefined ? { apiUrl } : {}),
      ...(agentToken !== undefined ? { agentToken } : {}),
      dryRun: parsed["dry-run"],
      skip: parsed.skip,
      overwrite: parsed.overwrite,
      archiveMissing: parsed["archive-missing"],
    });

    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      (result.ok ? process.stdout : process.stderr).write(
        `${formatSyncReport(result).join("\n")}\n`,
      );
    }
    return result.ok ? 0 : 1;
  }

  if (command === "mcp") {
    const apiUrl = env["OIDE_API_URL"]?.trim();
    const agentToken = env["OIDE_AGENT_TOKEN"]?.trim();
    if (!apiUrl || !agentToken) {
      process.stderr.write(
        "[oide mcp] Missing required environment variables OIDE_API_URL and OIDE_AGENT_TOKEN.\n",
      );
      return 1;
    }
    const server = new McpStdioServer({ apiUrl, agentToken });
    await server.runStdio();
    return 0;
  }

  if (command === "import-legacy-db") {
    let parsed: ReturnType<typeof parseImportArgs>;
    try {
      parsed = parseImportArgs(rest);
    } catch (err: unknown) {
      process.stderr.write(
        `[oide import-legacy-db] ${err instanceof Error ? err.message : String(err)}\n`,
      );
      printUsage();
      return 1;
    }
    const dataDir = parsed["data-dir"];
    const targetDataDir = parsed["target-data-dir"];
    const fallbackSchool = parsed["fallback-school"];
    if (!parsed.source || !parsed.target) {
      process.stderr.write(
        "[oide import-legacy-db] Missing required --source <legacy.db> and --target <target.db> arguments.\n",
      );
      return 1;
    }
    const report = importLegacyDatabase({
      sourcePath: parsed.source,
      targetPath: parsed.target,
      ...(dataDir !== undefined ? { dataDir } : {}),
      ...(targetDataDir !== undefined ? { targetDataDir } : {}),
      ...(fallbackSchool !== undefined ? { fallbackSchool } : {}),
      sameSource: parsed["same-source"],
      dryRun: parsed["dry-run"],
    });

    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (report.ok) {
      process.stdout.write(
        `[oide import-legacy-db] ${report.dryRun ? "DRY-RUN OK" : "IMPORT OK"}: ${report.detectedLegacyTables.length} legacy table(s) inspected.\n`,
      );
      for (const warning of describeImportWarnings(report)) {
        process.stderr.write(`  - ${warning}\n`);
      }
    } else {
      process.stderr.write(
        `[oide import-legacy-db] FAILED (${report.errorCode ?? "error"}): ${report.errorMessage ?? "Unknown error"}\n`,
      );
    }
    return report.exitCode;
  }

  printUsage();
  return command === "--help" || command === "-h" ? 0 : 1;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `[oide] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}
