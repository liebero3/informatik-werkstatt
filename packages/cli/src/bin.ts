#!/usr/bin/env node
import { formatDiagnostics } from "./verify/report.js";
import { verifyPath } from "./verify/task-verifier.js";
import { McpStdioServer } from "./mcp/stdio-server.js";
import { describeImportWarnings, importLegacyDatabase } from "./importer/legacy-importer.js";
import { executeCourseSync, redactToken } from "./sync/course-sync.js";
import { formatSyncReport } from "./sync/report.js";
import { AI_BATCH_USAGE, runAiBatchCommand } from "./ai-batch/command.js";
import { UsageError, parseOptions, readKeyFile } from "./options.js";

function printUsage(): void {
  process.stderr.write(
    [
      "Usage:",
      "  oide verify <path>   Validate an oide.yaml task or oide-course.yaml course directory",
      "  oide sync --dir <courseDir> --api <url> [--token-file <file> | --token <oidea2_...>] [--course <slug>]",
      "            [--dry-run] [--skip <task-slug>]... [--overwrite] [--archive-missing] [--json]",
      "                       Create or update a course from an oide-course.yaml directory",
      "                       --token-file       File with an agent key with scope templates:sync (or OIDE_AGENT_TOKEN)",
      "                       --token            The key itself; other users of the computer may see it",
      "                       --course           Fill this existing course instead of the one in oide-course.yaml",
      "                       --dry-run          Only report what would change",
      "                       --skip             Leave out this task of the directory, e.g. one that belongs to an exam",
      "                       --overwrite        Replace changes made in the cockpit since the last sync",
      "                       --archive-missing  Archive synced assignments that are no longer in the directory",
      ...AI_BATCH_USAGE,
      "  oide mcp             Start the thin stdio JSON-RPC 2.0 MCP adapter (requires OIDE_API_URL and OIDE_AGENT_TOKEN)",
      "  oide import-legacy-db --source <legacy.db> --target <target.db> [--data-dir <legacy-data>] [--target-data-dir <new-data>] [--same-source] [--fallback-school <school>] [--dry-run] [--json]",
      "                       --same-source      Repeat an import although no commit-pseudonym proves that the target came from this legacy database",
      "                       --fallback-school  Name or slug of the school for rows that name none, if there are several schools",
      "                       --dry-run          Only report what would change",
      "",
    ].join("\n"),
  );
}

function parseSyncArgs(args: readonly string[]) {
  return parseOptions(args, {
    dir: { type: "string", default: "." },
    api: { type: "string" },
    token: { type: "string" },
    "token-file": { type: "string" },
    course: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    skip: { type: "string", multiple: true, default: [] },
    overwrite: { type: "boolean", default: false },
    "archive-missing": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  }).values;
}

/** Unknown options are an error: `--dryrun` must never start a real import. */
function parseImportArgs(args: readonly string[]) {
  return parseOptions(args, {
    source: { type: "string" },
    target: { type: "string" },
    "data-dir": { type: "string" },
    "target-data-dir": { type: "string" },
    "same-source": { type: "boolean", default: false },
    "fallback-school": { type: "string" },
    "dry-run": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  }).values;
}

function agentTokenOf(
  options: { readonly token?: string | undefined; readonly "token-file"?: string | undefined },
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const file = options["token-file"];
  if (file === undefined) {
    return options.token ?? env["OIDE_AGENT_TOKEN"]?.trim();
  }
  if (options.token !== undefined) {
    throw new UsageError("Use either --token-file or --token");
  }
  return readKeyFile("--token-file", file);
}

export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  try {
    return await runCommand(argv, env);
  } catch (err: unknown) {
    if (!(err instanceof UsageError)) {
      throw err;
    }
    process.stderr.write(`[oide ${argv[0]}] ${redactToken(err.message)}\n`);
    printUsage();
    return 1;
  }
}

async function runCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<number> {
  const [command, ...rest] = argv;

  if (rest.includes("--help") || rest.includes("-h")) {
    printUsage();
    return 0;
  }

  if (command === "verify") {
    const target = parseOptions(rest, {}, 1).positionals[0] ?? ".";
    const result = verifyPath(target);
    const out = result.ok ? process.stdout : process.stderr;
    out.write(
      `[oide verify] ${result.ok ? "PASSED" : "FAILED"} (${result.kind}): ${result.dirPath}\n`,
    );
    out.write(formatDiagnostics(result.diagnostics).map((line) => `${line}\n`).join(""));
    return result.ok ? 0 : 1;
  }

  if (command === "sync") {
    const parsed = parseSyncArgs(rest);
    const apiUrl = parsed.api ?? env["OIDE_API_URL"]?.trim();
    const agentToken = agentTokenOf(parsed, env);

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

  if (command === "ai-batch") {
    return runAiBatchCommand(rest, env);
  }

  if (command === "mcp") {
    parseOptions(rest, {});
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
    const parsed = parseImportArgs(rest);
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

// Also true if started through a symlink, as package managers create them.
if (import.meta.main) {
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
