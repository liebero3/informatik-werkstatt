import {
  normalizeJavaRunLimits,
  type JavaRunLimits,
} from "@oide/contracts";
import { parseAssignmentConfig } from "./assignment-files.js";

/**
 * Reads per-task Java browser run limits from `assignments.config_json` (#185).
 * Returns `undefined` when defaults apply or stored data is absent/invalid.
 *
 * SECURITY INVARIANT: Server-side grading (`apps/backend/src/grader/`) MUST NEVER
 * read these values; they apply exclusively to browser "Ausführen" runs.
 */
export function readAssignmentJavaRunLimits(row: {
  readonly config_json: string;
}): JavaRunLimits | undefined {
  const raw = parseAssignmentConfig(row.config_json)["javaRunLimits"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  return normalizeJavaRunLimits(raw as JavaRunLimits);
}
