import { isHtmlPath } from "@oide/contracts";
import type { WebProjectFile } from "./web-doc.js";

/** An address used by the previewed page that cannot be loaded or opened. */
export interface PreviewAddress {
  /** As written in the page. */
  readonly address: string;
  /** Path within the project; `null` for other addresses such as `https://…`. */
  readonly path: string | null;
}

/** Number of characters left between the common start and the common end of two file names. */
function nameDifference(pathA: string, pathB: string): number {
  const [a, b] = [pathA, pathB].map((p) => p.slice(p.lastIndexOf("/") + 1).toLowerCase()) as [
    string,
    string,
  ];
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) {
    start += 1;
  }
  let end = 0;
  while (end < shorter - start && a.at(-1 - end) === b.at(-1 - end)) {
    end += 1;
  }
  return Math.max(a.length, b.length) - start - end;
}

function describeMissingFile(path: string, files: readonly WebProjectFile[]): string {
  const similar = files
    .map((f) => ({ path: f.path, difference: nameDifference(f.path, path) }))
    .filter((f) => f.difference <= 2)
    .sort((a, b) => a.difference - b.difference)[0];
  return `Die Datei „${path}“ gibt es im Projekt nicht.${
    similar !== undefined ? ` Meinst du „${similar.path}“?` : ""
  }`;
}

/** Explains why an image, script, style sheet or other content is missing in the preview. */
export function describeLoadProblem(
  { address, path }: PreviewAddress,
  directive: string,
  files: readonly WebProjectFile[],
): string {
  if (directive === "form-action") {
    return "Das Formular wird in der Vorschau nicht abgeschickt. Verarbeite die Eingaben mit JavaScript und rufe event.preventDefault() auf.";
  }
  if (directive === "connect-src") {
    return `JavaScript kann in der Vorschau keine Daten nachladen: ${address}`;
  }
  if (directive === "frame-src") {
    return "Die Vorschau kann keine anderen Seiten einbetten (<iframe>).";
  }
  if (path === null) {
    return `Inhalte aus dem Internet sind in der Vorschau gesperrt: ${address}`;
  }
  if (!files.some((f) => f.path === path)) {
    return describeMissingFile(path || address || "./", files);
  }
  const isScript = /\.m?js$/i.test(path);
  if (!isScript && directive.startsWith("script-src")) {
    return `JavaScript kann nur JavaScript-Dateien importieren, nicht „${path}“.`;
  }
  return isScript
    ? `Die Datei „${path}“ gibt es im Projekt, aber die Vorschau kann sie an dieser Stelle nicht laden. Binde sie direkt in der HTML-Datei ein.`
    : `Die Datei „${path}“ gibt es im Projekt. Die Vorschau findet sie aber nur, wenn ihr Name direkt hinter src= oder href= steht, zum Beispiel src="${address}".`;
}

/** Explains why a click on a link does not open anything. */
export function describeDeadLink(
  { address, path }: PreviewAddress,
  files: readonly WebProjectFile[],
): string {
  if (path === null) {
    return `Dieser Link lässt sich in der Vorschau nicht öffnen: ${address}`;
  }
  return files.some((f) => f.path === path)
    ? `Die Vorschau kann nur HTML-Dateien öffnen, nicht „${path}“.`
    : describeMissingFile(path, files.filter((f) => isHtmlPath(f.path)));
}
