import { useEffect, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type ReleasedAiHint,
  type ReleasedAiHintsResponse,
} from "@oide/contracts";
import { SafeMarkdown } from "@oide/ui";
import { describePlace, HINT_CATEGORY_LABELS_DE } from "../ai-hint-helpers.js";

type ApiFetch = (path: string, init?: RequestInit) => Promise<Response>;

const NO_HINTS: readonly ReleasedAiHint[] = [];

/**
 * The AI hints a teacher has released for this submission; `null` stands for no submission.
 * `apiFetch` belongs to one account and has to change with it.
 */
export function useReleasedAiHints(
  workspaceId: string | null,
  apiFetch: ApiFetch,
  sessionExpired: boolean,
): readonly ReleasedAiHint[] {
  const [loaded, setLoaded] = useState<{
    readonly workspaceId: string;
    readonly apiFetch: ApiFetch;
    readonly hints: readonly ReleasedAiHint[];
  } | null>(null);

  useEffect(() => {
    if (workspaceId === null) {
      setLoaded(null); // Until the task is opened again, a hint may have been withdrawn.
      return;
    }
    if (sessionExpired) {
      return; // The page keeps what it shows.
    }
    let cancelled = false;
    let lastRequest = 0;
    let lastShown = 0;
    const load = async () => {
      const request = ++lastRequest;
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(workspaceId)}/ai-hints`,
      );
      if (!res.ok && ![403, 404].includes(res.status)) {
        return; // Overloaded, restarting or signed out: what is on display stays.
      }
      const hints = res.ok ? ((await res.json()) as ReleasedAiHintsResponse).hints : NO_HINTS;
      // Answers may overtake each other; an older one could bring back a hint that was withdrawn.
      if (!cancelled && request > lastShown) {
        lastShown = request;
        setLoaded({ workspaceId, apiFetch, hints });
      }
    };
    const reload = () => {
      if (document.visibilityState === "visible") {
        // Without a connection, too, what is on display stays.
        load().catch(() => {});
      }
    };
    reload();
    // The teacher may release hints during the lesson.
    document.addEventListener("visibilitychange", reload);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", reload);
    };
  }, [apiFetch, sessionExpired, workspaceId]);

  // Not one frame of another submission or account.
  return loaded !== null && loaded.workspaceId === workspaceId && loaded.apiFetch === apiFetch
    ? loaded.hints
    : NO_HINTS;
}

/** Shows nothing if there are no hints. */
export function AiHintsPanel({ hints }: { readonly hints: readonly ReleasedAiHint[] }) {
  if (hints.length === 0) {
    return null;
  }
  return (
    <section aria-label="KI-Hinweise" class="oide-card oide-stack" style={{ gap: "10px" }}>
      <div>
        <strong>KI-Hinweise zu deiner Lösung</strong>
        <p style={{ margin: "4px 0 0", fontSize: "12.5px", color: "var(--oide-fg-muted)" }}>
          Eine KI hat diese Hinweise geschrieben. Sie können Fehler enthalten. Frag im Zweifel deine
          Lehrkraft.
        </p>
      </div>
      {hints.map((hint) => (
        <article
          key={hint.issueId}
          style={{ borderTop: "1px solid var(--oide-border)", paddingTop: "8px", minWidth: 0 }}
        >
          <div style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)", overflowWrap: "anywhere" }}>
            KI-Hinweis · {HINT_CATEGORY_LABELS_DE[hint.category]} · {describePlace(hint)}
            {hint.stale === true ? " · Du hast die Datei seitdem geändert." : null}
          </div>
          {hint.title !== null ? <strong>{hint.title}</strong> : null}
          <SafeMarkdown markdown={hint.body} />
        </article>
      ))}
    </section>
  );
}
