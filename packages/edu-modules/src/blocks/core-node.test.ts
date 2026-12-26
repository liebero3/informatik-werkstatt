import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);

/** Resolves packages the way the grader worker does. */
const BACKEND_DIR = fileURLToPath(new URL("../../../../apps/backend/", import.meta.url));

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
  it("loads and runs a program in plain Node without CSS, DOM, Preact or UI code", async () => {
    const { loaded, hasDom, result } = await importInNode(
      "@oide/edu-modules/blocks/core",
      `mod.runBlocksProgram(mod.getBlocksPreset("maze").document).gridState.isOnGoal`,
    );
    expect(hasDom).toBe(false);
    expect(result).toBe(true);
    expect(loaded.some((url) => url.endsWith("/blocks/core.js"))).toBe(true);
    expect(
      loaded.filter((url) =>
        /\.css$|\/preact|\/packages\/ui\/|\/blocks\/(?:Block|block-icons|use-)/.test(url),
      ),
    ).toEqual([]);
  });
});
