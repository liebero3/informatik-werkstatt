import type { VerifyDiagnostic } from "./task-loader.js";

/** One line per problem, as `oide verify` and `oide sync` show it; errors come first. */
export function formatDiagnostics(diagnostics: readonly VerifyDiagnostic[]): readonly string[] {
  const line = ({ severity, code, message, filePath }: VerifyDiagnostic): string =>
    `  - ${severity === "warning" ? "Hinweis: " : ""}${filePath !== undefined ? `${filePath}: ` : ""}${message} [${code}]`;
  return (["error", "warning"] as const)
    .flatMap((severity) => diagnostics.filter((d) => d.severity === severity).map(line))
    // Names and messages come from files; they must not control the terminal.
    .map((text) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " "));
}
