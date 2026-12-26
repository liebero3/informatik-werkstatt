#!/usr/bin/env node
import { verifyPath } from "./verify/task-verifier.js";
import { McpStdioServer } from "./mcp/stdio-server.js";
import { importLegacyDatabase } from "./importer/legacy-importer.js";
import { executeCoursePull, executeCourseSync, redactToken } from "./sync/course-sync.js";
import { AI_BATCH_USAGE, runAiBatchCommand } from "./ai-batch/command.js";
import { UsageError, parseOptions, readKeyFile } from "./options.js";

function printUsage(): void {
  process.stderr.write(
    [
      "Usage:",
      "  oide verify <path>   Validate an oide.yaml task or oide-course.yaml course directory",
      "  oide sync --dir <courseDir> --api <url> (--token-file <file> | --token <oidea2_...>) [--dry-run] [--json]",
      "  oide pull --course <slug> --out <dir> --api <url> (--token-file <file> | --token <oidea2_...>) [--json]",
      ...AI_BATCH_USAGE,
      "  oide mcp             Start the thin stdio JSON-RPC 2.0 MCP adapter (requires OIDE_API_URL and OIDE_AGENT_TOKEN)",
      "  oide import-legacy-db --source <legacy.db> --target <target.db> [--data-dir <legacy-data>] [--target-data-dir <new-data>] [--dry-run] [--json]",
      "",
    ].join("\n"),
  );
}

const CREDENTIAL_OPTIONS = {
  api: { type: "string" },
  token: { type: "string" },
  "token-file": { type: "string" },
} as const;

function parseSyncArgs(args: readonly string[]) {
  return parseOptions(args, {
    ...CREDENTIAL_OPTIONS,
    dir: { type: "string", default: "." },
    "dry-run": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  }).values;
}

function parsePullArgs(args: readonly string[]) {
  return parseOptions(args, {
    ...CREDENTIAL_OPTIONS,
    course: { type: "string" },
    out: { type: "string" },
    json: { type: "boolean", default: false },
  }).values;
}

function parseImportArgs(args: readonly string[]) {
  return parseOptions(args, {
    source: { type: "string" },
    target: { type: "string" },
    "data-dir": { type: "string" },
    "target-data-dir": { type: "string" },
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

/** Exit code 2 stands for a wrong command line: nothing has been done then. */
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
    return 2;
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
    const parsed = parseSyncArgs(rest);
    const courseDir = parsed.dir;
    const apiUrl = parsed.api ?? env["OIDE_API_URL"]?.trim();
    const agentToken = agentTokenOf(parsed, env);

    const result = await executeCourseSync({
      courseDir,
      ...(apiUrl !== undefined ? { apiUrl } : {}),
      ...(agentToken !== undefined ? { agentToken } : {}),
      dryRun: parsed["dry-run"],
    });

    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      process.stdout.write(
        `[oide sync] ${result.dryRun ? "DRY-RUN OK" : "SYNC OK"}: ${result.plan?.courseSlug ?? courseDir} (${result.syncedTaskCount} task(s), sha256=${result.plan?.planSha256.slice(0, 12) ?? "n/a"})\n`,
      );
    } else {
      process.stderr.write(
        `[oide sync] FAILED (${result.errorCode ?? "error"}): ${result.errorMessage ?? "Unknown error"}\n`,
      );
    }
    return result.ok ? 0 : 1;
  }

  if (command === "pull") {
    const parsed = parsePullArgs(rest);
    const apiUrl = parsed.api ?? env["OIDE_API_URL"]?.trim();
    const agentToken = agentTokenOf(parsed, env);
    if (!parsed.course || !parsed.out || !apiUrl || !agentToken) {
      process.stderr.write(
        "[oide pull] Missing required --course <slug>, --out <dir>, --api <url>, and --token-file <file> arguments.\n",
      );
      return 1;
    }

    const result = await executeCoursePull({
      courseSlug: parsed.course,
      outDir: parsed.out,
      apiUrl,
      agentToken,
    });

    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      process.stdout.write(
        `[oide pull] OK: ${result.courseSlug} -> ${result.outDir} (${result.writtenFiles.length} file(s))\n`,
      );
    } else {
      process.stderr.write(
        `[oide pull] FAILED (${result.errorCode ?? "error"}): ${result.errorMessage ?? "Unknown error"}\n`,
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
    if (!parsed.source || !parsed.target) {
      process.stderr.write(
        "[oide import-legacy-db] Missing required --source <legacy.db> and --target <target.db> arguments.\n",
      );
      return 1;
    }
    const report = importLegacyDatabase({
      sourcePath: parsed.source,
      targetPath: parsed.target,
      ...(parsed["data-dir"] !== undefined ? { dataDir: parsed["data-dir"] } : {}),
      ...(parsed["target-data-dir"] !== undefined
        ? { targetDataDir: parsed["target-data-dir"] }
        : {}),
      dryRun: parsed["dry-run"],
    });

    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (report.ok) {
      process.stdout.write(
        `[oide import-legacy-db] ${report.dryRun ? "DRY-RUN OK" : "IMPORT OK"}: ${report.detectedLegacyTables.length} legacy table(s) inspected.\n`,
      );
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
