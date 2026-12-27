import type { ModuleKind, ThemeId } from "@oide/contracts/common";
import type { EmbedFile } from "@oide/contracts/embed-protocol";

/**
 * Pure Zone-3 embed helpers.
 * Strictly decoupled from Zone-1 grader, auth, cockpit, and exam code.
 */

export type EmbedViewMode = "sql" | "stage" | "code";

export const EMBED_STAGE_DEMO_PARAMS = [
  "turtle",
  "grid",
  "sprite",
  "plot",
] as const;

export type EmbedStageDemoParam = (typeof EMBED_STAGE_DEMO_PARAMS)[number];

export type EmbedStageDemoId = "koch" | "grid-maze" | "sprite-2d" | "plot-demo";

const EMBED_STAGE_DEMO_MAP: Readonly<Record<EmbedStageDemoParam, EmbedStageDemoId>> = {
  turtle: "koch",
  grid: "grid-maze",
  sprite: "sprite-2d",
  plot: "plot-demo",
};

const VALID_MODULE_KINDS: ReadonlySet<string> = new Set<ModuleKind>([
  "java",
  "sql",
  "struktogramm",
  "automata",
  "python",
  "web",
  "blocks",
]);

export const DEFAULT_EMBED_SQL = `-- Instahub Q1 SQL-Sandbox (cookieless Embed)
SELECT u.username, COUNT(l.post_id) AS likes
FROM users u
JOIN posts p ON p.user_id = u.id
LEFT JOIN likes l ON l.post_id = p.id
WHERE u.grade_level = 'Q1'
GROUP BY u.username
ORDER BY likes DESC;
`;

export const EMBED_UNSUPPORTED_RUN_MESSAGE_DE =
  "Direkte Ausführung ist für diese Sprache in der Einbettung nicht verfügbar — bitte in der Werkbank öffnen.";

export const EMBED_UNSUPPORTED_TESTS_MESSAGE_DE =
  "Automatische Tests sind in der Einbettung nicht verfügbar — bitte in der Werkbank öffnen.";

/** Modules whose files are diagrams or blocks; the embed can only show their raw JSON. */
const VISUAL_MODULE_LABELS_DE: Readonly<Partial<Record<ModuleKind, string>>> = {
  blocks: "Blockprogramme",
  struktogramm: "Struktogramme",
  automata: "Automaten",
};

/**
 * Resolves the `?template=...` slug requested by the host page. The embed has no public
 * template source, so the slug only serves to name what could not be loaded.
 */
export function resolveEmbedTemplate(search: string): string | null {
  const slug = new URLSearchParams(search).get("template")?.trim() ?? "";
  return slug.length > 0 ? slug.slice(0, 120) : null;
}

/**
 * Explains why the embed cannot show the requested content, or `null` if it can.
 * Kept short for low embeds; the workbench link always stands next to it.
 */
export function embedNoticeDe(
  template: string | null,
  viewMode: EmbedViewMode,
  moduleKind: ModuleKind,
  hasHostFiles: boolean,
): string | null {
  if (template !== null) {
    return `Die Vorlage „${template}“ ist in der Einbettung nicht verfügbar.`;
  }
  if (viewMode === "stage") {
    return hasHostFiles ? "Die eingebettete Bühne kann eigenen Code nicht ausführen." : null;
  }
  const visualLabel = viewMode === "code" ? VISUAL_MODULE_LABELS_DE[moduleKind] : undefined;
  return visualLabel !== undefined
    ? `${visualLabel} lassen sich in der Einbettung nicht grafisch anzeigen.`
    : null;
}

/**
 * Link into the workbench. The backend redirects it to the IDE origin, which the
 * cookieless embed origin does not know. Templates belong to courses, so they lead
 * to the start page instead of an empty workshop.
 */
export function embedWorkbenchHref(template: string | null, moduleKind: ModuleKind): string {
  return template !== null ? "/e/werkbank" : `/e/werkbank/${moduleKind}`;
}

function parseValidModuleKind(raw: string | null | undefined): ModuleKind | null {
  const normalized = (raw ?? "").trim().toLowerCase();
  return VALID_MODULE_KINDS.has(normalized) ? (normalized as ModuleKind) : null;
}

/**
 * Resolves the Zone-3 embed view mode from pathname (`/e/sql`, `/e/stage`, `/e/java`, ...)
 * or `?module=...` query parameter.
 */
export function resolveEmbedViewMode(pathname: string, search: string): EmbedViewMode {
  const path = pathname.toLowerCase();
  if (path === "/e/sql" || path.startsWith("/e/sql/")) {
    return "sql";
  }
  if (path === "/e/stage" || path.startsWith("/e/stage/")) {
    return "stage";
  }
  const params = new URLSearchParams(search);
  const modParam = params.get("module")?.trim().toLowerCase();
  if (modParam === "sql") {
    return "sql";
  }
  if (modParam === "stage") {
    return "stage";
  }
  return "code";
}

/**
 * Resolves the canonical `ModuleKind` for Zone-3 embeds from `/e/:module` pathname
 * or `?module=...` query parameter, falling back to `"python"` only when unspecified.
 */
export function resolveEmbedModuleKind(pathname: string, search: string): ModuleKind {
  const match = /^\/e\/([a-z0-9_-]+)(?:\/|$)/i.exec(pathname.trim());
  const fromPath = parseValidModuleKind(match?.[1]);
  if (fromPath !== null) {
    return fromPath;
  }
  const params = new URLSearchParams(search);
  const fromQuery = parseValidModuleKind(params.get("module"));
  if (fromQuery !== null) {
    return fromQuery;
  }
  return "python";
}

/**
 * Resolves an initial embed theme from `?theme=...`, accepting both canonical `ThemeId`
 * values and the legacy `"high-contrast"` alias.
 */
export function resolveInitialEmbedTheme(search: string): ThemeId {
  const params = new URLSearchParams(search);
  const raw = params.get("theme")?.trim().toLowerCase();
  if (raw === "dark" || raw === "hc-light" || raw === "hc-dark" || raw === "light") {
    return raw;
  }
  if (raw === "high-contrast") {
    return "hc-light";
  }
  return "light";
}

/**
 * Returns the canonical default filename for each `ModuleKind`.
 */
export function defaultEmbedFilePathForModule(moduleKind: ModuleKind): string {
  switch (moduleKind) {
    case "java":
      return "Main.java";
    case "sql":
      return "query.sql";
    case "web":
      return "index.html";
    case "struktogramm":
      return "diagram.json";
    case "automata":
      return "automaton.json";
    case "blocks":
      return "blocks.json";
    case "python":
      return "main.py";
  }
}

/**
 * Returns a language-accurate default starter file for a Zone-3 embed module.
 */
export function defaultEmbedFileForModule(moduleKind: ModuleKind): EmbedFile {
  switch (moduleKind) {
    case "java":
      return {
        path: "Main.java",
        content:
          'public class Main {\n  public static void main(String[] args) {\n    System.out.println("Hallo Embed!");\n  }\n}\n',
      };
    case "sql":
      return {
        path: "query.sql",
        content: DEFAULT_EMBED_SQL,
      };
    case "web":
      return {
        path: "index.html",
        content:
          '<!doctype html>\n<html lang="de">\n<body>\n  <h1>Hallo Embed!</h1>\n</body>\n</html>\n',
      };
    case "struktogramm":
      return { path: "diagram.json", content: "{}\n" };
    case "automata":
      return { path: "automaton.json", content: "{}\n" };
    case "blocks":
      return { path: "blocks.json", content: "{}\n" };
    case "python":
      return { path: "main.py", content: 'print("Hallo Embed!")\n' };
  }
}

export interface DecodedEmbedHashState {
  readonly moduleKind?: ModuleKind;
  readonly files: readonly EmbedFile[];
}

/**
 * Decodes `#s=v1.<base64url>` inline code state emitted by `<oide-embed>` (`loader.ts`).
 * Returns `null` on missing or malformed payloads.
 */
export function decodeEmbedHashState(hash: string): DecodedEmbedHashState | null {
  const cleaned = hash.startsWith("#") ? hash.slice(1) : hash;
  if (cleaned.length === 0) {
    return null;
  }
  const params = new URLSearchParams(cleaned);
  const encoded = params.get("s");
  if (!encoded || !encoded.startsWith("v1.")) {
    return null;
  }
  const b64url = encoded.slice(3);
  if (b64url.length === 0 || b64url.length > 64_000) {
    return null;
  }
  try {
    const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const bin = atob(`${b64}${pad}`);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const text = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const moduleKind = parseValidModuleKind(
      typeof obj["m"] === "string" ? obj["m"] : undefined,
    );
    const rawFiles = obj["f"];
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      return null;
    }
    const files: EmbedFile[] = [];
    for (const item of rawFiles) {
      if (typeof item !== "object" || item === null) {
        return null;
      }
      const entry = item as Record<string, unknown>;
      const path = entry["p"];
      const content = entry["c"];
      if (typeof path !== "string" || path.trim().length === 0 || typeof content !== "string") {
        return null;
      }
      files.push({ path: path.trim(), content });
    }
    return {
      ...(moduleKind !== null ? { moduleKind } : {}),
      files,
    };
  } catch {
    return null;
  }
}

function parseEmbedStageDemoParam(raw: string | null | undefined): EmbedStageDemoParam | null {
  const normalized = (raw ?? "").trim().toLowerCase();
  return EMBED_STAGE_DEMO_PARAMS.find((param) => param === normalized) ?? null;
}

/** Whether `?demo=...` names a built-in demo, as opposed to being missing, blank or unknown. */
export function isEmbedStageDemoParam(raw: string | null | undefined): boolean {
  return parseEmbedStageDemoParam(raw) !== null;
}

/**
 * Validates the `/e/stage?demo=...` query parameter against the strict allowlist
 * (`turtle`, `grid`, `sprite`, `plot`) and maps it to a `<StageViewport>` demo ID.
 * Falls back safely to `"koch"` (Turtle) for missing or unrecognized values.
 */
export function resolveEmbedStageDemo(
  rawDemo: string | null | undefined,
): EmbedStageDemoId {
  const demo = parseEmbedStageDemoParam(rawDemo);
  return demo !== null ? EMBED_STAGE_DEMO_MAP[demo] : "koch";
}

export const COMPACT_EMBED_MAX_HEIGHT_PX = 460;

/** Up to this height the frame bar drops its file label so that content stays visible on phones. */
export const LOW_EMBED_MAX_HEIGHT_PX = 240;

/**
 * Returns `true` when an embedded iframe has tight vertical space (e.g. `360 x 320`
 * or `420 px` default embed height) and should switch cleanly between Editor and Result (#130).
 */
export function isCompactEmbedHeight(heightPx: number): boolean {
  return Number.isFinite(heightPx) && heightPx > 0 && heightPx <= COMPACT_EMBED_MAX_HEIGHT_PX;
}

/**
 * Computes a target expanded iframe height for `oide:resize` when the user clicks
 * "Arbeitsfläche vergrößern" inside a compact embed (#130).
 */
export function computeExpandedEmbedHeightPx(
  currentHeightPx: number,
  screenHeightPx?: number,
): number {
  const base = Number.isFinite(currentHeightPx) && currentHeightPx > 0 ? currentHeightPx : 420;
  const fromScreen =
    screenHeightPx !== undefined && Number.isFinite(screenHeightPx) && screenHeightPx > 0
      ? Math.round(screenHeightPx * 0.78)
      : 680;
  return Math.min(960, Math.max(560, fromScreen, base + 240));
}
