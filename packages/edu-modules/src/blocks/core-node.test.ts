import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);

/** Resolves packages the way the grader worker does. */
const BACKEND_DIR = fileURLToPath(new URL("../../../../apps/backend/", import.meta.url));

const BUILT_CORE = fileURLToPath(new URL("../../dist/blocks/core.js", import.meta.url));

/** Imports the built package in a bare Node process and reports every module it pulls in. */
async function importInNode(specifier: string, expression: string) {
  const script = `
    import { registerHooks } from "node:module";
    const loaded = [];
    registerHooks({
      load(url, context, nextLoad) {
        loaded.push(url);
        return nextLoad(url, context);
      },
    });
    const mod = await import(${JSON.stringify(specifier)});
    console.log(JSON.stringify({
      loaded,
      hasDom: "document" in globalThis || "window" in globalThis,
      result: ${expression},
    }));
  `;
  const { stdout } = await run(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: BACKEND_DIR,
  });
  return JSON.parse(stdout) as {
    readonly loaded: readonly string[];
    readonly hasDom: boolean;
    readonly result: unknown;
  };
}

describe("@oide/edu-modules/blocks/core", () => {
  beforeAll(() => {
    if (!existsSync(BUILT_CORE)) {
      throw new Error("This test imports the built package. Run `pnpm build` first.");
    }
  });

  it("is the only blocks entry the backend imports", () => {
    const srcDir = `${BACKEND_DIR}src/`;
    const importsOf = (file: string) =>
      [...readFileSync(srcDir + file, "utf8").matchAll(/["'](@oide\/edu-modules\/blocks[^"']*)["']/g)].map(
        ([, specifier]) => specifier,
      );
    expect(importsOf("grader/worker-entry.ts")).toEqual(["@oide/edu-modules/blocks/core"]);
    const all = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .flatMap(importsOf);
    expect(new Set(all)).toEqual(new Set(["@oide/edu-modules/blocks/core"]));
  });

  it("loads and runs a program in plain Node without CSS, DOM, Preact or UI code", async () => {
    const { loaded, hasDom, result } = await importInNode(
      "@oide/edu-modules/blocks/core",
      `({
        onGoal: mod.runBlocksProgram(mod.getBlocksPreset("maze").document).gridState.isOnGoal,
        vars: mod.listProgramVariables(mod.getBlocksPreset("spiral").document),
        renamedVars: mod.listProgramVariables(
          mod.renameVariable(mod.getBlocksPreset("spiral").document, "laenge", "seite"),
        ),
        hint: mod.validateExprForSlot({ kind: "boolean", value: true }, "number").hintDe,
      })`,
    );
    expect(hasDom).toBe(false);
    expect(result).toEqual({
      onGoal: true,
      vars: ["laenge"],
      renamedVars: ["seite"],
      hint: "Hier brauchst du eine Zahl.",
    });
    expect(loaded.some((url) => url.endsWith("/blocks/core.js"))).toBe(true);
    expect(
      loaded.filter((url) =>
        /\.css$|\/preact|\/packages\/ui\/|\/blocks\/(?:Block|block-icons|use-|VariableManager|ExprSlot|ExprBuilder|SlotPopover)/.test(
          url,
        ),
      ),
    ).toEqual([]);
  });
});
