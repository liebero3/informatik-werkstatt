/** Letters the Java lexer accepts in names, limited to the Latin script (ä, ß, é, ẞ, but not × or ÷). */
const LETTER = "A-Za-z_\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02AF\\u1E00-\\u1EFF";

/** A class name, with or without the `.java` extension. */
export const JAVA_FILE_NAME_RE = new RegExp(`^[${LETTER}][${LETTER}0-9]*(\\.java)?$`);

/** Starter content for a new file whose name matches `JAVA_FILE_NAME_RE`. */
export function createDefaultJavaClassContent(filePath: string): string {
  return `public class ${filePath.replace(/\.java$/i, "")} {\n\n}\n`;
}
