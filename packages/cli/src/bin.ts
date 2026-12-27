#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { verifyPath, type VerifyDiagnostic } from "./verify/task-verifier.js";
import { McpStdioServer } from "./mcp/stdio-server.js";
import { importLegacyDatabase } from "./importer/legacy-importer.js";
import { executeCoursePull, executeCourseSync } from "./sync/course-sync.js";

function printUsage(): void {
  process.stderr.write(
    [
      "Usage:",
      "  oide verify <path>   Validate an oide.yaml task or oide-course.yaml course directory",
      "  oide sync --dir <courseDir> --api <url> --token <oidea2_...> [--dry-run] [--json]",
      "  oide pull --course <slug> --out <dir> --api <url> --token <oidea2_...> [--json]",
      "  oide mcp             Start the thin stdio JSON-RPC 2.0 MCP adapter (requires OIDE_API_URL and OIDE_AGENT_TOKEN)",
      "  oide import-legacy-db --source <legacy.db> --target <target.db> [--data-dir <legacy-data>] [--target-data-dir <new-data>] [--dry-run] [--json]",
      "",
    ].join("\n"),
  );
}

function writeDiagnostics(
  out: NodeJS.WritableStream,
  diagnostics: readonly VerifyDiagnostic[],
): void {
  for (const d of diagnostics) {
    const loc = d.filePath !== undefined ? ` (${d.filePath})` : "";
    const label = d.severity === "warning" ? "warning: " : "";
    out.write(`  - ${label}[${d.code}]${loc}: ${d.message}\n`);
  }
}

function parseSyncArgs(args: readonly string[]): {
  dir?: string;
  api?: string;
  token?: string;
  dryRun: boolean;
  json: boolean;
} {
  let dir: string | undefined;
  let api: string | undefined;
  let token: string | undefined;
  let dryRun = false;
  let json = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--dir" && i + 1 < args.length) {
      dir = args[++i];
    } else if (arg === "--api" && i + 1 < args.length) {
      api = args[++i];
    } else if (arg === "--token" && i + 1 < args.length) {
      token = args[++i];
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    }
  }

  return {
    ...(dir !== undefined ? { dir } : {}),
    ...(api !== undefined ? { api } : {}),
    ...(token !== undefined ? { token } : {}),
    dryRun,
    json,
  };
}

function parsePullArgs(args: readonly string[]): {
  course?: string;
  out?: string;
  api?: string;
  token?: string;
  json: boolean;
} {
  let course: string | undefined;
  let out: string | undefined;
  let api: string | undefined;
  let token: string | undefined;
  let json = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--course" && i + 1 < args.length) {
      course = args[++i];
    } else if (arg === "--out" && i + 1 < args.length) {
      out = args[++i];
    } else if (arg === "--api" && i + 1 < args.length) {
      api = args[++i];
    } else if (arg === "--token" && i + 1 < args.length) {
      token = args[++i];
    } else if (arg === "--json") {
      json = true;
    }
  }

  return {
    ...(course !== undefined ? { course } : {}),
    ...(out !== undefined ? { out } : {}),
    ...(api !== undefined ? { api } : {}),
    ...(token !== undefined ? { token } : {}),
    json,
  };
}

function parseImportArgs(args: readonly string[]): {
  source?: string;
  target?: string;
  dataDir?: string;
  targetDataDir?: string;
  dryRun: boolean;
  json: boolean;
} {
  let source: string | undefined;
  let target: string | undefined;
  let dataDir: string | undefined;
  let targetDataDir: string | undefined;
  let dryRun = false;
  let json = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--source" && i + 1 < args.length) {
      source = args[++i];
    } else if (arg === "--target" && i + 1 < args.length) {
      target = args[++i];
    } else if (arg === "--data-dir" && i + 1 < args.length) {
      dataDir = args[++i];
    } else if (arg === "--target-data-dir" && i + 1 < args.length) {
      targetDataDir = args[++i];
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    }
  }

  return {
    ...(source !== undefined ? { source } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(targetDataDir !== undefined ? { targetDataDir } : {}),
    dryRun,
    json,
  };
}

export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const [command, ...rest] = argv;

  if (command === "verify") {
    const target = rest[0] ?? ".";
    const result = verifyPath(target);
    const out = result.ok ? process.stdout : process.stderr;
    out.write(
      `[oide verify] ${result.ok ? "PASSED" : "FAILED"} (${result.kind}): ${result.dirPath}\n`,
    );
    writeDiagnostics(out, result.diagnostics);
    return result.ok ? 0 : 1;
  }

  if (command === "sync") {
    const parsed = parseSyncArgs(rest);
    const courseDir = parsed.dir ?? ".";
    const apiUrl = parsed.api ?? env["OIDE_API_URL"]?.trim();
    const agentToken = parsed.token ?? env["OIDE_AGENT_TOKEN"]?.trim();

    const result = await executeCourseSync({
      courseDir,
      ...(apiUrl !== undefined ? { apiUrl } : {}),
      ...(agentToken !== undefined ? { agentToken } : {}),
      dryRun: parsed.dryRun,
    });

    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      process.stdout.write(
        `[oide sync] ${result.dryRun ? "DRY-RUN OK" : "SYNC OK"}: ${result.plan?.courseSlug ?? courseDir} (${result.syncedTaskCount} task(s), sha256=${result.plan?.planSha256.slice(0, 12) ?? "n/a"})\n`,
      );
      writeDiagnostics(process.stdout, result.diagnostics);
    } else {
      process.stderr.write(
        `[oide sync] FAILED (${result.errorCode ?? "error"}): ${result.errorMessage ?? "Unknown error"}\n`,
      );
      writeDiagnostics(process.stderr, result.diagnostics);
    }
    return result.ok ? 0 : 1;
  }

  if (command === "pull") {
    const parsed = parsePullArgs(rest);
    const apiUrl = parsed.api ?? env["OIDE_API_URL"]?.trim();
    const agentToken = parsed.token ?? env["OIDE_AGENT_TOKEN"]?.trim();
    if (!parsed.course || !parsed.out || !apiUrl || !agentToken) {
      process.stderr.write(
        "[oide pull] Missing required --course <slug>, --out <dir>, --api <url>, and --token <oidea2_...> arguments.\n",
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
      ...(parsed.dataDir !== undefined ? { dataDir: parsed.dataDir } : {}),
      ...(parsed.targetDataDir !== undefined
        ? { targetDataDir: parsed.targetDataDir }
        : {}),
      dryRun: parsed.dryRun,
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
