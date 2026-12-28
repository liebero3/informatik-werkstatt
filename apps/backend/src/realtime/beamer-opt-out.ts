import type { RealtimeBroker } from "./broker.js";

const BEAMER_OPT_OUT_LINE1_RE = /^(?:\/\/|#|--|<!--)\s*nicht\s+zeigen\b/i;

/**
 * Checks line 1 of a text file for the student `/beamer` opt-out directive:
 * `// nicht zeigen`, `# nicht zeigen`, `-- nicht zeigen`, or `<!-- nicht zeigen`.
 */
export function checkBeamerOptOut(content: string): boolean {
  const newlineIdx = content.indexOf("\n");
  const firstLine = (
    newlineIdx >= 0 ? content.slice(0, newlineIdx) : content
  ).trim();
  return BEAMER_OPT_OUT_LINE1_RE.test(firstLine);
}

export function broadcastBeamerOptOut(
  broker: RealtimeBroker,
  wsId: number,
  courseId: number | null,
  optedOut: boolean,
): void {
  const event = {
    type: "beamer.optout" as const,
    workspaceId: String(wsId),
    optedOut,
  };
  broker.publish(`workspace:${wsId}`, event);
  // Publish ONLY to active beamer:<publicSessionId> topics (never to student-accessible course:<id>).
  if (courseId !== null) {
    broker.publishToCourseBeamers(courseId, event);
  }
}
