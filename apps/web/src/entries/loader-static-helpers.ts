/**
 * Pure static-mode URL base-path helper for `<oide-embed>` (`loader.ts`).
 *
 * Kept in a separate module so Vite/Rolldown completely tree-shakes it out of the
 * default server `apps/web/dist/loader.js` bundle (`__OIDE_STATIC_MODE__ === false`,
 * preserving the strict <= 5,120 B raw / <= 2,100 B gz budget) while bundling it into
 * `apps/web/dist-static/loader.js` (`OIDE_STATIC_MODE=1`).
 */
export function normalizeEmbedBaseUrl(
  raw: string | null | undefined,
  fallbackUrl: string,
): string {
  for (const candidate of [(raw ?? "").trim(), fallbackUrl]) {
    if (!candidate) continue;
    try {
      const u = new URL(candidate);
      if (u.protocol === "https:" || u.protocol === "http:") {
        const p = u.pathname.replace(/\/[^/]*\.(?:js|html?)$/i, "/");
        return `${u.origin}${p.endsWith("/") ? p : `${p}/`}`;
      }
    } catch {
      // fall through
    }
  }
  return fallbackUrl;
}
