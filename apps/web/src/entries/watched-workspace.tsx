import type { WorkspaceDetail } from "@oide/contracts";
import { EyeIcon } from "@oide/ui";
import { COLLAB_SUPPORTED_MODULES } from "../collab-modules.js";
import type { IdeRoute } from "./ide-router.js";

/**
 * Whether somebody came from the help queue to a module in which only one person can type. What
 * both change there would end in a save conflict, so the helper watches the saved work instead.
 */
export function isWatchedWorkspace(
  route: IdeRoute,
  { id, moduleKind }: Pick<WorkspaceDetail, "id" | "moduleKind">,
): boolean {
  return (
    route.kind === "workspace" &&
    route.workspaceId === id &&
    route.collab === "help" &&
    !COLLAB_SUPPORTED_MODULES.has(moduleKind)
  );
}

/** Makes every file read-only in a watched workspace and returns any other as it is. */
export function lockIfWatched(route: IdeRoute, workspace: WorkspaceDetail): WorkspaceDetail {
  return isWatchedWorkspace(route, workspace)
    ? { ...workspace, files: workspace.files.map((file) => ({ ...file, readOnly: true })) }
    : workspace;
}

export function WatchingNotice() {
  return (
    <div
      role="note"
      aria-label="Ansehen, nicht mitschreiben"
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "6px 10px",
        padding: "6px 12px",
        borderBottom: "1px solid var(--oide-border)",
        background: "var(--oide-surface-raised)",
        color: "var(--oide-fg)",
        fontSize: "12.5px",
      }}
    >
      <EyeIcon size={14} />
      <span style={{ flex: "1 1 220px" }}>
        <strong>Ansehen, nicht mitschreiben:</strong> Du siehst den zuletzt gespeicherten Stand. Neue
        Änderungen erscheinen von selbst.
      </span>
    </div>
  );
}
