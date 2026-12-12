import { describe, expect, it } from "vitest";
import { buildSandboxConsoleBridgeScript } from "./sandbox.js";

describe("Zone-4 sandbox console & error bridge (#123)", () => {
  it("builds a compact, bounded console/error bridge without eval or innerHTML", () => {
    const script = buildSandboxConsoleBridgeScript(7);
    expect(script.startsWith("<script>")).toBe(true);
    expect(script.endsWith("</script>")).toBe(true);
    expect(script).toContain("r:7");
    expect(script).toContain(">100");
    expect(script).toContain(".slice(0,1e3)");
    expect(script).toContain("onerror=");
    expect(script).toContain("onunhandledrejection=");
    expect(script).not.toContain("eval(");
    expect(script).not.toContain("innerHTML");
  });
});
