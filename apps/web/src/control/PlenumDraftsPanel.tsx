import { useEffect, useRef, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type PlenumDraft,
  type PlenumDraftPatch,
  type PlenumDraftsResponse,
  type PlenumSolution,
} from "@oide/contracts";
import { EyeIcon, SafeMarkdown } from "@oide/ui";

export interface PlenumDraftsPanelProps {
  readonly assignmentId: string;
  /** Signing in again loads what could not be loaded meanwhile. */
  readonly sessionExpired: boolean;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** What the running beamer session may show. */
  readonly candidates: readonly { readonly workspaceId: string; readonly anonymousLabel: string }[];
  readonly onShow: (workspaceId: string) => void;
}

/**
 * What an AI suggests to discuss in class. Mount it anew for every assignment; without suggestions
 * it stays out of the way.
 */
export function PlenumDraftsPanel({
  assignmentId,
  sessionExpired,
  apiFetch,
  candidates,
  onShow,
}: PlenumDraftsPanelProps) {
  const [data, setData] = useState<PlenumDraftsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const url = `${OIDE_API_PREFIX}/assignments/${encodeURIComponent(assignmentId)}/plenum-drafts`;

  // One after the other: whoever shows a solution and then hides the suggestion wants it hidden.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const send = (path: string, init?: RequestInit) => {
    queue.current = queue.current.then(() => sendNow(path, init));
  };
  const sendNow = async (path: string, init?: RequestInit) => {
    setError(null);
    try {
      const res = await apiFetch(path, init);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      setData((await res.json()) as PlenumDraftsResponse);
    } catch {
      setError(
        init === undefined
          ? "Die Plenumsvorschläge konnten nicht geladen werden."
          : "Die Änderung wurde nicht gespeichert.",
      );
    }
  };
  useEffect(() => {
    if (!sessionExpired) {
      send(url);
    }
    // The component is mounted anew for every assignment.
  }, [sessionExpired]);

  const setStatus = (draft: PlenumDraft, status: PlenumDraftPatch["status"]) =>
    send(`${url}/${encodeURIComponent(draft.briefingId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status } satisfies PlenumDraftPatch),
    });

  const labels = new Map(candidates.map((c) => [c.workspaceId, c.anonymousLabel]));

  const show = (draft: PlenumDraft, workspaceId: string) => {
    onShow(workspaceId);
    // From now on it is in use, and the next run must not replace it.
    if (draft.status === "draft") {
      setStatus(draft, "active");
    }
  };

  const renderShowButton = (draft: PlenumDraft, { workspaceId }: PlenumSolution, text: string) => (
    <button
      key={workspaceId}
      type="button"
      class="oide-btn oide-ctrl-touch-btn"
      aria-label={`${labels.get(workspaceId)} zeigen`}
      onClick={() => show(draft, workspaceId)}
    >
      <EyeIcon size={15} />
      <span>{text}</span>
    </button>
  );

  const renderDraft = (draft: PlenumDraft) => {
    const canShow = ({ workspaceId }: PlenumSolution) => labels.has(workspaceId);
    const all = [...draft.solutions, ...draft.clusters.flatMap(({ solutions }) => solutions)];
    return (
      <section key={draft.briefingId} class="oide-ctrl-card" aria-label="Plenumsvorschlag">
        <div class="oide-ctrl-row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3 class="oide-ctrl-subheading">Plenumsvorschlag der KI</h3>
            <p class="oide-ctrl-subtitle">
              {new Date(draft.createdAt).toLocaleString("de-DE", {
                dateStyle: "medium",
                timeStyle: "short",
              })}{" "}
              · {draft.modelLabel} · Nur du siehst diesen Text, der Beamer zeigt die Lösungen.
            </p>
          </div>
          <button
            type="button"
            class="oide-btn oide-ctrl-touch-btn"
            onClick={() => setStatus(draft, "archived")}
          >
            Ausblenden
          </button>
        </div>
        {draft.guideQuestion !== null ? (
          <p class="oide-ctrl-ai-question">
            <strong>Leitfrage:</strong> {draft.guideQuestion}
          </p>
        ) : null}
        <SafeMarkdown markdown={draft.summaryMarkdown} />

        {data?.examLocked === true ? (
          <p class="oide-ctrl-subtitle">
            Die Aufgabe gehört zu einer Prüfung, die noch nicht abgeschlossen ist. Lösungen lassen sich
            erst danach zeigen.
          </p>
        ) : all.length > 0 && !all.some(canShow) ? (
          <p class="oide-ctrl-subtitle">
            Starte eine Beamer-Sitzung zu dieser Aufgabe, um die Lösungen zu zeigen.
          </p>
        ) : null}

        <ul class="oide-ctrl-list">
          {draft.solutions.map((solution) => (
            <li key={solution.workspaceId} class="oide-ctrl-list-item">
              <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                <strong>
                  {solution.label ?? labels.get(solution.workspaceId) ?? "Ausgewählte Lösung"}
                </strong>
                {solution.note !== null ? <p class="oide-ctrl-subtitle">{solution.note}</p> : null}
              </div>
              {canShow(solution) ? renderShowButton(draft, solution, "Zeigen") : null}
            </li>
          ))}
          {draft.clusters.map((cluster, index) => (
            <li key={`cluster-${index}`} class="oide-ctrl-list-item">
              <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                <strong>{cluster.label}</strong>
                <p class="oide-ctrl-subtitle">
                  Bei {cluster.count === 1 ? "1 Person" : `${cluster.count} Personen`}
                  {cluster.description !== null ? ` · ${cluster.description}` : ""}
                </p>
              </div>
              <div class="oide-ctrl-row">
                {cluster.solutions
                  .filter(canShow)
                  .map((solution) =>
                    renderShowButton(draft, solution, `${labels.get(solution.workspaceId)} zeigen`),
                  )}
              </div>
            </li>
          ))}
        </ul>
      </section>
    );
  };

  const archived = data?.drafts.filter(({ status }) => status === "archived") ?? [];
  return (
    <>
      {error !== null ? (
        <div role="alert" class="oide-ctrl-banner oide-ctrl-banner--error">
          {error}
        </div>
      ) : null}
      {data?.drafts.filter(({ status }) => status !== "archived").map(renderDraft)}
      {archived.length > 0 ? (
        <details class="oide-ctrl-details">
          <summary class="oide-ctrl-details-summary">
            Ausgeblendete Plenumsvorschläge ({archived.length})
          </summary>
          <ul class="oide-ctrl-list" style={{ marginTop: "10px" }}>
            {archived.map((draft) => (
              <li key={draft.briefingId} class="oide-ctrl-list-item">
                <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                  {draft.guideQuestion ?? draft.summaryMarkdown.slice(0, 160)}
                </div>
                <button
                  type="button"
                  class="oide-btn oide-ctrl-touch-btn"
                  onClick={() => setStatus(draft, "active")}
                >
                  Wieder einblenden
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}
