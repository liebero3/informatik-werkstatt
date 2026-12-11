import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/**
 * Core permissive SPDX license identifiers allowed across both production and
 * development dependencies (per AGENTS.md clean-room policy).
 */
export const CORE_ALLOWED_LICENSES: ReadonlySet<string> = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "CC0-1.0",
  "OFL-1.1",
  "Unlicense",
]);

/**
 * Benign SPDX license exceptions that may be paired with an allowed base license
 * via the `WITH` operator (e.g. `Apache-2.0 WITH LLVM-exception`).
 */
export const ALLOWED_SPDX_EXCEPTIONS: ReadonlySet<string> = new Set([
  "LLVM-exception",
]);

/**
 * Explicitly allowlisted third-party unmodified WASM runtime asset packages
 * permitted under MPL-2.0 in production and development.
 */
export const DEFAULT_MPL2_PROD_PACKAGES: ReadonlySet<string> = new Set([
  "pyodide",
]);

/**
 * Explicitly allowlisted dev-only build tooling packages permitted under MPL-2.0
 * (never shipped in production bundles or containers).
 * Vite 8 / Vitest 5 pulls in `lightningcss` and its platform-specific native
 * binding packages (`lightningcss-<os>-<arch>`).
 */
export const DEFAULT_MPL2_DEV_ONLY_PATTERNS: readonly RegExp[] = [
  /^lightningcss(?:-(?:linux|darwin|win32|freebsd|android)-(?:x64|arm64|arm|ia32)(?:-(?:gnu|musl|msvc|eabi))?)?$/,
];

/**
 * Explicitly allowlisted dev-only oracle/test tooling packages permitted under
 * EPL-2.0 (never shipped in production bundles or containers).
 */
export const DEFAULT_EPL2_DEV_ONLY_PACKAGES: ReadonlySet<string> = new Set([]);

export interface LicensePolicy {
  readonly coreAllowedLicenses: ReadonlySet<string>;
  readonly allowedExceptions: ReadonlySet<string>;
  readonly mpl2ProdPackages: ReadonlySet<string>;
  readonly mpl2DevOnlyPatterns: readonly RegExp[];
  readonly epl2DevOnlyPackages: ReadonlySet<string>;
}

export const DEFAULT_LICENSE_POLICY: LicensePolicy = {
  coreAllowedLicenses: CORE_ALLOWED_LICENSES,
  allowedExceptions: ALLOWED_SPDX_EXCEPTIONS,
  mpl2ProdPackages: DEFAULT_MPL2_PROD_PACKAGES,
  mpl2DevOnlyPatterns: DEFAULT_MPL2_DEV_ONLY_PATTERNS,
  epl2DevOnlyPackages: DEFAULT_EPL2_DEV_ONLY_PACKAGES,
};

export interface PnpmLicenseEntry {
  readonly name: string;
  readonly versions?: readonly string[];
  readonly license?: string;
  readonly paths?: readonly string[];
}

export type PnpmLicensesJson = Record<string, readonly PnpmLicenseEntry[]>;

export interface PackageLicenseRecord {
  readonly name: string;
  readonly versions: readonly string[];
  readonly license: string;
  readonly isProd: boolean;
}

export interface LicenseViolation {
  readonly name: string;
  readonly versions: readonly string[];
  readonly license: string;
  readonly isProd: boolean;
  readonly reason: string;
}

export interface LicenseAuditResult {
  readonly checkedCount: number;
  readonly prodCount: number;
  readonly devOnlyCount: number;
  readonly violations: readonly LicenseViolation[];
  readonly licenseCounts: Readonly<Record<string, number>>;
}

type Token =
  | { readonly kind: "LPAREN" }
  | { readonly kind: "RPAREN" }
  | { readonly kind: "AND" }
  | { readonly kind: "OR" }
  | { readonly kind: "WITH" }
  | { readonly kind: "ID"; readonly value: string };

const SPDX_ID_CHAR = /^[A-Za-z0-9.+-]$/;

function tokenizeSpdx(expression: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < expression.length) {
    const ch = expression[i];
    if (ch === undefined) {
      break;
    }

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }

    if (ch === "(") {
      tokens.push({ kind: "LPAREN" });
      i += 1;
      continue;
    }

    if (ch === ")") {
      tokens.push({ kind: "RPAREN" });
      i += 1;
      continue;
    }

    if (SPDX_ID_CHAR.test(ch)) {
      const start = i;
      while (i < expression.length && SPDX_ID_CHAR.test(expression[i] ?? "")) {
        i += 1;
      }
      const word = expression.slice(start, i);
      if (word === "AND") {
        tokens.push({ kind: "AND" });
      } else if (word === "OR") {
        tokens.push({ kind: "OR" });
      } else if (word === "WITH") {
        tokens.push({ kind: "WITH" });
      } else {
        tokens.push({ kind: "ID", value: word });
      }
      continue;
    }

    throw new Error(`Unexpected character '${ch}' in SPDX expression`);
  }

  return tokens;
}

function isSimpleLicenseAllowed(
  licenseId: string,
  packageName: string,
  isProd: boolean,
  policy: LicensePolicy,
): boolean {
  if (policy.coreAllowedLicenses.has(licenseId)) {
    return true;
  }

  if (licenseId === "MPL-2.0") {
    if (policy.mpl2ProdPackages.has(packageName)) {
      return true;
    }
    if (!isProd && policy.mpl2DevOnlyPatterns.some((re) => re.test(packageName))) {
      return true;
    }
    return false;
  }

  if (licenseId === "EPL-2.0") {
    return !isProd && policy.epl2DevOnlyPackages.has(packageName);
  }

  return false;
}

/**
 * Evaluates a strict SPDX license expression (supporting parentheses, `OR`,
 * `AND`, and `WITH` exceptions) against the clean-room license policy.
 */
export function evaluateSpdxExpression(
  expression: string,
  packageName: string,
  isProd: boolean,
  policy: LicensePolicy = DEFAULT_LICENSE_POLICY,
): { readonly allowed: boolean; readonly reason?: string } {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    return { allowed: false, reason: "Empty license expression" };
  }

  if (trimmed.toUpperCase() === "UNKNOWN" || trimmed.toUpperCase() === "UNLICENSED") {
    return { allowed: false, reason: `Disallowed license '${trimmed}'` };
  }

  let tokens: Token[];
  try {
    tokens = tokenizeSpdx(trimmed);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { allowed: false, reason: message };
  }

  if (tokens.length === 0) {
    return { allowed: false, reason: "Empty license expression" };
  }

  let pos = 0;

  function peek(): Token | undefined {
    return tokens[pos];
  }

  function consume(): Token | undefined {
    const tok = tokens[pos];
    pos += 1;
    return tok;
  }

  function parseOr(): boolean {
    let result = parseAnd();
    while (peek()?.kind === "OR") {
      consume();
      const right = parseAnd();
      result = result || right;
    }
    return result;
  }

  function parseAnd(): boolean {
    let result = parsePrimary();
    while (peek()?.kind === "AND") {
      consume();
      const right = parsePrimary();
      result = result && right;
    }
    return result;
  }

  function parsePrimary(): boolean {
    const tok = peek();
    if (tok === undefined) {
      throw new Error("Unexpected end of SPDX expression");
    }

    if (tok.kind === "LPAREN") {
      consume();
      const inner = parseOr();
      const close = consume();
      if (close?.kind !== "RPAREN") {
        throw new Error("Unclosed parenthesis in SPDX expression");
      }
      return inner;
    }

    if (tok.kind === "ID") {
      consume();
      const baseAllowed = isSimpleLicenseAllowed(tok.value, packageName, isProd, policy);

      if (peek()?.kind === "WITH") {
        consume();
        const excTok = consume();
        if (excTok?.kind !== "ID") {
          throw new Error("Expected exception identifier after WITH");
        }
        return baseAllowed && policy.allowedExceptions.has(excTok.value);
      }

      return baseAllowed;
    }

    throw new Error(`Unexpected token '${tok.kind}' in SPDX expression`);
  }

  let allowed: boolean;
  try {
    allowed = parseOr();
    if (pos !== tokens.length) {
      const leftover = tokens[pos];
      throw new Error(
        `Unexpected trailing token '${leftover?.kind === "ID" ? leftover.value : leftover?.kind}'`,
      );
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { allowed: false, reason: `Invalid SPDX expression '${trimmed}': ${message}` };
  }

  if (!allowed) {
    const scope = isProd ? "production" : "development";
    return {
      allowed: false,
      reason: `License '${trimmed}' is not allowlisted for ${scope} package '${packageName}'`,
    };
  }

  return { allowed: true };
}

/**
 * Normalizes `pnpm licenses list --json` output into a flat list of package
 * license records, tagging each package as production or dev-only using the
 * `--prod` output.
 */
export function collectPackageRecords(
  allLicensesJson: PnpmLicensesJson,
  prodLicensesJson: PnpmLicensesJson,
): PackageLicenseRecord[] {
  const prodKeys = new Set<string>();
  const prodNames = new Set<string>();
  for (const entries of Object.values(prodLicensesJson)) {
    for (const entry of entries) {
      prodNames.add(entry.name);
      const versions = entry.versions ?? [];
      if (versions.length === 0) {
        prodKeys.add(entry.name);
      } else {
        for (const v of versions) {
          prodKeys.add(`${entry.name}@${v}`);
        }
      }
    }
  }

  const records: PackageLicenseRecord[] = [];
  for (const [licenseKey, entries] of Object.entries(allLicensesJson)) {
    for (const entry of entries) {
      const versions = entry.versions ?? [];
      const license = (entry.license ?? licenseKey).trim();
      const isProd =
        prodNames.has(entry.name) ||
        (versions.length === 0
          ? prodKeys.has(entry.name)
          : versions.some((v) => prodKeys.has(`${entry.name}@${v}`)));
      records.push({
        name: entry.name,
        versions,
        license,
        isProd,
      });
    }
  }

  return records;
}

export function auditPackageLicenses(
  records: readonly PackageLicenseRecord[],
  policy: LicensePolicy = DEFAULT_LICENSE_POLICY,
): LicenseAuditResult {
  const violations: LicenseViolation[] = [];
  const licenseCounts: Record<string, number> = {};
  let prodCount = 0;
  let devOnlyCount = 0;

  for (const record of records) {
    if (record.isProd) {
      prodCount += 1;
    } else {
      devOnlyCount += 1;
    }

    const label = record.license.length > 0 ? record.license : "(empty)";
    licenseCounts[label] = (licenseCounts[label] ?? 0) + 1;

    const result = evaluateSpdxExpression(
      record.license,
      record.name,
      record.isProd,
      policy,
    );
    if (!result.allowed) {
      violations.push({
        name: record.name,
        versions: record.versions,
        license: record.license,
        isProd: record.isProd,
        reason: result.reason ?? "License not allowlisted",
      });
    }
  }

  return {
    checkedCount: records.length,
    prodCount,
    devOnlyCount,
    violations,
    licenseCounts,
  };
}

function runPnpmLicenses(args: readonly string[]): PnpmLicensesJson {
  const stdout = execFileSync("pnpm", ["licenses", "list", ...args, "--json"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return {};
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Unexpected JSON structure from 'pnpm licenses list --json'");
  }
  return parsed as PnpmLicensesJson;
}

function main(): void {
  const allJson = runPnpmLicenses([]);
  const prodJson = runPnpmLicenses(["--prod"]);
  const records = collectPackageRecords(allJson, prodJson);
  const audit = auditPackageLicenses(records);

  const summary = Object.entries(audit.licenseCounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([lic, count]) => `${lic}=${count}`)
    .join(", ");

  if (audit.checkedCount === 0) {
    console.error(
      "[license-gate] FAILED: 0 packages were inspected from 'pnpm licenses list --json' (fail-closed).",
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `[license-gate] Checked ${audit.checkedCount} packages (${audit.prodCount} prod, ${audit.devOnlyCount} dev-only): ${summary}`,
  );

  if (audit.violations.length > 0) {
    console.error(
      `[license-gate] FAILED with ${audit.violations.length} violation(s):`,
    );
    for (const v of audit.violations) {
      const ver = v.versions.length > 0 ? `@${v.versions.join(",")}` : "";
      const scope = v.isProd ? "prod" : "dev";
      console.error(`  - ${v.name}${ver} [${scope}]: ${v.reason}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log("[license-gate] PASSED (0 violations).");
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
