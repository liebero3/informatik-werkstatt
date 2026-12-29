import type { ModuleKind, WorkspaceFile } from "@oide/contracts";
import { describe, expect, it } from "vitest";
import { canShareFiles } from "../collab-modules.js";
import { isFinalRefusal } from "./collab-session.js";

const file = (id: string, content: string) =>
  ({ id, path: `${id}.py`, content, version: 1 }) as WorkspaceFile;

describe("canShareFiles", () => {
  it.each<[ModuleKind, string, boolean]>([
    ["java", "class Main {}", true],
    ["python", "", true],
    ["sql", "SELECT 1;", true],
    ["web", "<h1>Start</h1>", true],
    ["web", '{"schema":"oide.web.v1","files":[]}', false],
    ["blocks", "{}", false],
    ["automata", "{}", false],
    ["struktogramm", "{}", false],
  ])("%s with %s: %s", (moduleKind, content, expected) => {
    expect(canShareFiles(moduleKind, [file("1", content)])).toBe(expected);
  });
});

it.each([
  [{ status: 403 }, true],
  [{ status: 409 }, true],
  [{ status: 401 }, false],
  [{ status: 503 }, false],
  [new TypeError("Failed to fetch"), false],
])("after %o joining automatically is over: %s", (error, expected) => {
  expect(isFinalRefusal(error)).toBe(expected);
});
