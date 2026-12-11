import { describe, expect, it } from "vitest";
import {
  DEFAULT_LICENSE_POLICY,
  auditPackageLicenses,
  collectPackageRecords,
  evaluateSpdxExpression,
  type LicensePolicy,
  type PnpmLicensesJson,
} from "./check-licenses.js";

describe("evaluateSpdxExpression", () => {
  it("allows every core permissive license in prod and dev", () => {
    const core = [
      "MIT",
      "Apache-2.0",
      "BSD-2-Clause",
      "BSD-3-Clause",
      "ISC",
      "0BSD",
      "CC0-1.0",
      "OFL-1.1",
      "Unlicense",
    ];
    for (const lic of core) {
      expect(evaluateSpdxExpression(lic, "some-pkg", true).allowed).toBe(true);
      expect(evaluateSpdxExpression(lic, "some-pkg", false).allowed).toBe(true);
    }
  });

  it("evaluates OR, AND, parentheses, and WITH exceptions properly", () => {
    expect(evaluateSpdxExpression("MIT OR Apache-2.0", "pkg", true).allowed).toBe(true);
    expect(evaluateSpdxExpression("GPL-3.0-only OR MIT", "pkg", true).allowed).toBe(true);
    expect(evaluateSpdxExpression("(MIT OR GPL-3.0-only) AND BSD-3-Clause", "pkg", true).allowed).toBe(true);
    expect(evaluateSpdxExpression("MIT AND Apache-2.0", "pkg", true).allowed).toBe(true);
    expect(evaluateSpdxExpression("Apache-2.0 WITH LLVM-exception", "pkg", true).allowed).toBe(true);
    expect(evaluateSpdxExpression("(Apache-2.0 WITH LLVM-exception) OR MIT", "pkg", true).allowed).toBe(true);

    // AND fails if either branch is disallowed
    expect(evaluateSpdxExpression("MIT AND GPL-3.0-only", "pkg", true).allowed).toBe(false);
    expect(evaluateSpdxExpression("(MIT OR ISC) AND LGPL-2.1-only", "pkg", true).allowed).toBe(false);

    // Operator precedence: AND binds tighter than OR
    // `MIT OR (GPL-3.0-only AND Apache-2.0)` => true
    expect(evaluateSpdxExpression("MIT OR GPL-3.0-only AND Apache-2.0", "pkg", true).allowed).toBe(true);
    // `(GPL-3.0-only AND MIT) OR LGPL-3.0-only` => false
    expect(evaluateSpdxExpression("GPL-3.0-only AND MIT OR LGPL-3.0-only", "pkg", true).allowed).toBe(false);

    // Unknown WITH exception is rejected
    expect(evaluateSpdxExpression("Apache-2.0 WITH Classpath-exception-2.0", "pkg", true).allowed).toBe(false);
  });

  it("rejects copyleft, unknown, empty, and malformed expressions", () => {
    const rejected = [
      "GPL-2.0",
      "GPL-3.0-only",
      "GPL-3.0-or-later",
      "GPL-3.0+",
      "LGPL-2.1-only",
      "LGPL-3.0-or-later",
      "AGPL-3.0-only",
      "SSPL-1.0",
      "UNKNOWN",
      "UNLICENSED",
      "",
      "   ",
      "(MIT",
      "MIT)",
      "MIT OR",
      "AND MIT",
      "MIT WITH",
      "mit",
      "MIT or Apache-2.0",
      "MIT & Apache-2.0",
    ];
    for (const expr of rejected) {
      expect(evaluateSpdxExpression(expr, "bad-pkg", false).allowed, `expected reject: ${expr}`).toBe(false);
      expect(evaluateSpdxExpression(expr, "bad-pkg", true).allowed, `expected reject: ${expr}`).toBe(false);
    }
  });

  it("restricts MPL-2.0 to explicitly allowlisted packages and scopes", () => {
    // pyodide is allowlisted as unmodified third-party WASM runtime asset
    expect(evaluateSpdxExpression("MPL-2.0", "pyodide", true).allowed).toBe(true);
    expect(evaluateSpdxExpression("MPL-2.0", "pyodide", false).allowed).toBe(true);

    // lightningcss is allowlisted ONLY as dev-only build tooling (Vite 8 / Vitest 5)
    expect(evaluateSpdxExpression("MPL-2.0", "lightningcss", false).allowed).toBe(true);
    expect(evaluateSpdxExpression("MPL-2.0", "lightningcss-linux-x64-gnu", false).allowed).toBe(true);
    expect(evaluateSpdxExpression("MPL-2.0", "lightningcss-darwin-arm64", false).allowed).toBe(true);
    expect(evaluateSpdxExpression("MPL-2.0", "lightningcss-win32-x64-msvc", false).allowed).toBe(true);
    expect(evaluateSpdxExpression("MPL-2.0", "lightningcss", true).allowed).toBe(false);
    expect(evaluateSpdxExpression("MPL-2.0", "lightningcss-linux-x64-gnu", true).allowed).toBe(false);
    // Arbitrary lightningcss-* package names are rejected
    expect(evaluateSpdxExpression("MPL-2.0", "lightningcss-evil-fork", false).allowed).toBe(false);
    expect(evaluateSpdxExpression("MPL-2.0", "lightningcss-plugin-foo", false).allowed).toBe(false);

    // Any other package under MPL-2.0 is rejected in both prod and dev
    expect(evaluateSpdxExpression("MPL-2.0", "random-mpl-pkg", false).allowed).toBe(false);
    expect(evaluateSpdxExpression("MPL-2.0", "random-mpl-pkg", true).allowed).toBe(false);
  });

  it("restricts EPL-2.0 strictly to explicitly allowlisted dev-only packages", () => {
    const policyWithOracle: LicensePolicy = {
      ...DEFAULT_LICENSE_POLICY,
      epl2DevOnlyPackages: new Set(["junit-oracle-wrapper"]),
    };

    expect(
      evaluateSpdxExpression("EPL-2.0", "junit-oracle-wrapper", false, policyWithOracle).allowed,
    ).toBe(true);
    // Forbidden in production even if allowlisted for dev
    expect(
      evaluateSpdxExpression("EPL-2.0", "junit-oracle-wrapper", true, policyWithOracle).allowed,
    ).toBe(false);
    // Forbidden for any non-allowlisted package even in dev
    expect(
      evaluateSpdxExpression("EPL-2.0", "other-epl-pkg", false, policyWithOracle).allowed,
    ).toBe(false);
  });
});

describe("collectPackageRecords & auditPackageLicenses", () => {
  it("distinguishes prod vs dev-only dependencies from pnpm licenses JSON", () => {
    const allJson: PnpmLicensesJson = {
      MIT: [
        { name: "typebox", versions: ["1.4.9"], license: "MIT" },
        { name: "vitest", versions: ["5.1.2"], license: "MIT" },
      ],
      "MPL-2.0": [
        { name: "lightningcss", versions: ["1.33.0"], license: "MPL-2.0" },
      ],
    };
    const prodJson: PnpmLicensesJson = {
      MIT: [{ name: "typebox", versions: ["1.4.9"], license: "MIT" }],
    };

    const records = collectPackageRecords(allJson, prodJson);
    const audit = auditPackageLicenses(records);

    expect(audit.checkedCount).toBe(3);
    expect(audit.prodCount).toBe(1);
    expect(audit.devOnlyCount).toBe(2);
    expect(audit.violations).toEqual([]);
  });

  it("reports violations when a dev-only MPL-2.0 package leaks into prod or a GPL package appears", () => {
    const allJson: PnpmLicensesJson = {
      "MPL-2.0": [
        { name: "lightningcss", versions: ["1.33.0"], license: "MPL-2.0" },
      ],
      "GPL-3.0-only": [
        { name: "copyleft-lib", versions: ["1.0.0"], license: "GPL-3.0-only" },
      ],
    };
    const prodJson: PnpmLicensesJson = {
      "MPL-2.0": [
        { name: "lightningcss", versions: ["1.33.0"], license: "MPL-2.0" },
      ],
    };

    const records = collectPackageRecords(allJson, prodJson);
    const audit = auditPackageLicenses(records);

    expect(audit.violations).toHaveLength(2);
    expect(audit.violations.map((v) => v.name).sort()).toEqual([
      "copyleft-lib",
      "lightningcss",
    ]);
  });

  it("defensively keeps a package marked as prod even if versions differ between --prod and full output", () => {
    const allJson: PnpmLicensesJson = {
      "MPL-2.0": [
        { name: "lightningcss", versions: ["1.33.1"], license: "MPL-2.0" },
      ],
    };
    const prodJson: PnpmLicensesJson = {
      "MPL-2.0": [
        { name: "lightningcss", versions: ["1.33.0"], license: "MPL-2.0" },
      ],
    };

    const records = collectPackageRecords(allJson, prodJson);
    const audit = auditPackageLicenses(records);

    expect(records[0]?.isProd).toBe(true);
    expect(audit.violations).toHaveLength(1);
    expect(audit.violations[0]?.name).toBe("lightningcss");
  });
});
