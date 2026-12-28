import type { WorkspaceDetail } from "@oide/contracts";
import { describe, expect, it } from "vitest";
import type { IdeRoute } from "./ide-router.js";
import { isWatchedWorkspace, lockIfWatched } from "./watched-workspace.js";

const HELP: IdeRoute = { kind: "workspace", workspaceId: "5", collab: "help" };
const BLOCKS = {
  id: "5",
  title: "Sechseck",
  moduleKind: "blocks",
  showcaseOptOut: false,
  frozen: false,
  updatedAt: "2026-12-28T10:00:00.000Z",
  files: [{ id: "9", path: "blocks.json", content: "{}", version: 1 }],
} as unknown as WorkspaceDetail;

describe("watched workspaces", () => {
  it("locks all files for helpers in modules without shared typing", () => {
    expect(isWatchedWorkspace(HELP, BLOCKS)).toBe(true);
    expect(lockIfWatched(HELP, BLOCKS).files).toMatchObject([{ id: "9", readOnly: true }]);
  });

  it("locks older web projects, whose pages are all in one file", () => {
    const [file] = BLOCKS.files;
    const content = '{"schema":"oide.web.v1","files":[]}';
    const web = { ...BLOCKS, moduleKind: "web" as const, files: [{ ...file!, content }] };
    expect(lockIfWatched(HELP, web).files).toMatchObject([{ readOnly: true }]);
  });

  it.each<[string, IdeRoute, Partial<WorkspaceDetail>]>([
    ["modules with shared typing", HELP, { moduleKind: "python" }],
    ["web projects with a file for each page", HELP, { moduleKind: "web" }],
    ["the learner's own view", { kind: "workspace", workspaceId: "5" }, {}],
    ["another workspace", { ...HELP, workspaceId: "6" }, {}],
  ])("leaves %s alone", (_, route, change) => {
    const workspace = { ...BLOCKS, ...change };
    expect(lockIfWatched(route, workspace)).toBe(workspace);
  });
});
