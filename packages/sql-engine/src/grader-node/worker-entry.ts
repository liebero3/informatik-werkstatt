import { gradeSqlEquivalence, type SqlEquivalenceRequest } from "../equivalence/grader.js";
import { signalStart } from "./signal-start.js";

function safeJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) =>
    typeof val === "bigint" ? val.toString() : val,
  );
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  try {
    const rawInput = await readAllStdin();
    const request = JSON.parse(rawInput) as SqlEquivalenceRequest;
    await signalStart();
    const report = gradeSqlEquivalence(request);
    process.stdout.write(`${safeJsonStringify({ ok: true, report })}\n`);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    process.stdout.write(
      `${safeJsonStringify({ ok: false, errorCode: "crashed", message })}\n`,
    );
    process.exitCode = 1;
  }
}

void main();
