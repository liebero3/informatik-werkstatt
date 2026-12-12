import {
  AGENT_KEY_PREFIX,
  BEAMER_TOKEN_PREFIX,
  BEARER_SESSION_PREFIX,
  REALTIME_TOPIC_PATTERN,
} from "@oide/contracts";

export interface BeamerFragmentCredentials {
  readonly token: string;
  readonly topic: string;
}

const TOPIC_RE = new RegExp(REALTIME_TOPIC_PATTERN);
const SECRET_PREFIXES = [
  BEARER_SESSION_PREFIX,
  BEAMER_TOKEN_PREFIX,
  AGENT_KEY_PREFIX,
] as const;

function isValidBeamerToken(token: string): boolean {
  if (!token.startsWith(BEAMER_TOKEN_PREFIX)) {
    return false;
  }
  if (token.length < 16 || token.length > 256) {
    return false;
  }
  return /^[A-Za-z0-9._~-]+$/.test(token);
}

function isValidBeamerTopic(topic: string): boolean {
  if (!topic.startsWith("beamer:")) {
    return false;
  }
  if (!TOPIC_RE.test(topic)) {
    return false;
  }
  return !SECRET_PREFIXES.some((prefix) => topic.includes(prefix));
}

/**
 * Parses and validates `#token=oideb_...&topic=beamer:...` from `window.location.hash`.
 * Fails closed (`null`) on any missing, malformed, or non-beamer parameter.
 */
export function parseBeamerFragment(hash: string): BeamerFragmentCredentials | null {
  if (typeof hash !== "string" || hash.length === 0) {
    return null;
  }

  const trimmed = hash.startsWith("#") ? hash.slice(1) : hash;
  if (trimmed.length === 0) {
    return null;
  }

  const params = new URLSearchParams(trimmed);
  const token = params.get("token")?.trim() ?? "";
  const topic = params.get("topic")?.trim() ?? "";

  if (!isValidBeamerToken(token) || !isValidBeamerTopic(topic)) {
    return null;
  }

  return { token, topic };
}

/**
 * Builds a `/beamer` pairing URL placing the room-paired `oideb_` token STRICTLY in the
 * URL fragment (`#token=...&topic=...`), NEVER in query parameters.
 */
export function buildBeamerUrl(
  token: string,
  topic: string,
  origin?: string,
): string {
  if (!isValidBeamerToken(token)) {
    throw new Error("Invalid beamer token: must start with 'oideb_'");
  }
  if (!isValidBeamerTopic(topic)) {
    throw new Error("Invalid beamer topic: must match 'beamer:<sessionId>'");
  }

  const base = origin ? origin.replace(/\/+$/, "") : "";
  const fragment = `token=${encodeURIComponent(token)}&topic=${encodeURIComponent(topic)}`;
  return `${base}/beamer#${fragment}`;
}
