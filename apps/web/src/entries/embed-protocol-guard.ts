import type { ThemeId } from "@oide/contracts/common";
import type { EmbedHostToFrameMessage } from "@oide/contracts/embed-protocol";

export const EMBED_PROTOCOL_VERSION = 1 as const;

const VALID_THEMES: ReadonlySet<string> = new Set<ThemeId>([
  "light",
  "dark",
  "hc-light",
  "hc-dark",
]);

/**
 * Validates that a `MessageEvent` originated strictly from `currentWindow.parent`
 * (when embedded) and matches the resolved `allowedOrigin`.
 */
export function isValidEmbedParentMessageEvent(
  event: { readonly source: unknown; readonly origin: string },
  currentWindow: { readonly parent: unknown },
  allowedOrigin: string | null,
): boolean {
  return (
    currentWindow.parent !== currentWindow &&
    event.source === currentWindow.parent &&
    allowedOrigin !== null &&
    event.origin === allowedOrigin
  );
}

/**
 * Exhaustive strict runtime validator matching every variant and field of
 * `EmbedHostToFrameMessageSchema` without pulling TypeBox into the Zone 3 embed bundle.
 */
export function isEmbedHostToFrameMessage(
  data: unknown,
): data is EmbedHostToFrameMessage {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const obj = data as Record<string, unknown>;
  if (obj["protocolVersion"] !== EMBED_PROTOCOL_VERSION) {
    return false;
  }

  switch (obj["type"]) {
    case "oide:set-theme":
      return typeof obj["theme"] === "string" && VALID_THEMES.has(obj["theme"]);

    case "oide:set-files": {
      if (!Array.isArray(obj["files"])) {
        return false;
      }
      for (const item of obj["files"]) {
        if (typeof item !== "object" || item === null) {
          return false;
        }
        const f = item as Record<string, unknown>;
        if (
          typeof f["path"] !== "string" ||
          f["path"].length === 0 ||
          typeof f["content"] !== "string"
        ) {
          return false;
        }
      }
      return true;
    }

    case "oide:run":
      return obj["stdin"] === undefined || typeof obj["stdin"] === "string";

    case "oide:run-tests":
    case "oide:request-snapshot":
      return true;

    default:
      return false;
  }
}
