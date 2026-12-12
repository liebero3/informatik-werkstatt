#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { verifyPath } from "./verify/task-verifier.js";
import { McpStdioServer } from "./mcp/stdio-server.js";

function printUsage(): void {
  process.stderr.write(
    [
      "Usage:",
      "  oide verify <path>   Validate an oide.yaml task or oide-course.yaml course directory",
      "  oide mcp             Start the thin stdio JSON-RPC 2.0 MCP adapter (requires OIDE_API_URL and OIDE_AGENT_TOKEN)",
      "",
    ].join("\n"),
  );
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
