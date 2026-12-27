/**
 * Clean-Room MIT Pure-Java Implementation of `java.io.InputStream` & `java.util.Scanner`
 * (`@oide/java-engine/stdlib`).
 *
 * Implemented strictly from the public Java SE API specification.
 * Delegates only lazy stdin chunk reads, token validation, and standard exception traps
 * to leaf `OideInput.*` host intrinsics (zero JS re-entrancy, zero `SharedArrayBuffer`,
 * zero DOM, zero `node:*`, zero external dependencies).
 */

import type { SourceFileInput } from "../semantics/index.js";
import { extractDeclaredTypeNames } from "./source-scan.js";

export const INPUT_STREAM_JAVA_SOURCE = `public class InputStream {
  public InputStream() {
  }
}
`;

export const SCANNER_JAVA_SOURCE = `public final class Scanner {
  private String buf;
  private int pos;
  private boolean isStream;
  private boolean eof;
  private boolean closed;
  private int tokenStart;
  private int tokenEnd;

  public Scanner(java.io.InputStream source) {
    if (source == null) {
      OideInput.throwNullPointer("source");
    }
    this.buf = "";
    this.pos = 0;
    this.isStream = true;
    this.eof = false;
    this.closed = false;
    this.tokenStart = 0;
    this.tokenEnd = 0;
  }

  public Scanner(String source) {
    if (source == null) {
      OideInput.throwNullPointer("source");
    }
    this.buf = source;
    this.pos = 0;
    this.isStream = false;
    this.eof = true;
    this.closed = false;
    this.tokenStart = 0;
    this.tokenEnd = 0;
  }

  private void ensureOpen() {
    if (this.closed) {
      OideInput.throwIllegalState("Scanner closed");
    }
  }

  private boolean isWs(char c) {
    return c == ' ' || c == '\\t' || c == '\\n' || c == '\\r' || c == '\\f' || c == 11;
  }

  private boolean fillMore() {
    if (this.eof || !this.isStream) {
      return false;
    }
    while (true) {
      String chunk = OideInput.readChunk();
      if (chunk == null) {
        this.eof = true;
        return false;
      }
      if (chunk.length() > 0) {
        this.buf = this.buf + chunk;
        return true;
      }
    }
  }

  private boolean findNextToken() {
    int i = this.pos;
    while (true) {
      while (i < this.buf.length() && this.isWs(this.buf.charAt(i))) {
        i = i + 1;
      }
      if (i < this.buf.length()) {
        break;
      }
      if (!this.fillMore()) {
        return false;
      }
    }
    int start = i;
    while (true) {
      while (i < this.buf.length() && !this.isWs(this.buf.charAt(i))) {
        i = i + 1;
      }
      if (i < this.buf.length()) {
        break;
      }
      if (!this.fillMore()) {
        break;
      }
    }
    this.tokenStart = start;
    this.tokenEnd = i;
    return true;
  }

  public boolean hasNext() {
    this.ensureOpen();
    return this.findNextToken();
  }

  public boolean hasNextLine() {
    this.ensureOpen();
    if (this.pos < this.buf.length()) {
      return true;
    }
    if (!this.fillMore()) {
      return false;
    }
    return this.pos < this.buf.length();
  }

  public boolean hasNextInt() {
    this.ensureOpen();
    if (!this.findNextToken()) {
      return false;
    }
    return OideInput.isValidInt(this.buf.substring(this.tokenStart, this.tokenEnd));
  }

  public boolean hasNextDouble() {
    this.ensureOpen();
    if (!this.findNextToken()) {
      return false;
    }
    return OideInput.isValidDouble(this.buf.substring(this.tokenStart, this.tokenEnd));
  }

  public boolean hasNextBoolean() {
    this.ensureOpen();
    if (!this.findNextToken()) {
      return false;
    }
    String lower = this.buf.substring(this.tokenStart, this.tokenEnd).toLowerCase();
    return lower.equals("true") || lower.equals("false");
  }

  public String next() {
    this.ensureOpen();
    if (!this.findNextToken()) {
      OideInput.throwNoSuchElement("No more tokens");
    }
    String tok = this.buf.substring(this.tokenStart, this.tokenEnd);
    this.pos = this.tokenEnd;
    return tok;
  }

  public String nextLine() {
    this.ensureOpen();
    if (this.pos >= this.buf.length()) {
      if (!this.fillMore() || this.pos >= this.buf.length()) {
        OideInput.throwNoSuchElement("No line found");
      }
    }
    int i = this.pos;
    while (true) {
      while (i < this.buf.length()) {
        char c = this.buf.charAt(i);
        if (c == '\\n') {
          String line = this.buf.substring(this.pos, i);
          this.pos = i + 1;
          return line;
        }
        if (c == '\\r') {
          if (i + 1 == this.buf.length() && !this.eof) {
            this.fillMore();
          }
          String line = this.buf.substring(this.pos, i);
          if (i + 1 < this.buf.length() && this.buf.charAt(i + 1) == '\\n') {
            this.pos = i + 2;
          } else {
            this.pos = i + 1;
          }
          return line;
        }
        i = i + 1;
      }
      if (!this.fillMore()) {
        String line = this.buf.substring(this.pos, i);
        this.pos = i;
        return line;
      }
    }
  }

  public int nextInt() {
    this.ensureOpen();
    if (!this.findNextToken()) {
      OideInput.throwNoSuchElement("No more tokens");
    }
    String tok = this.buf.substring(this.tokenStart, this.tokenEnd);
    if (!OideInput.isValidInt(tok)) {
      OideInput.throwInputMismatch("For input string: \\"" + tok + "\\"");
    }
    this.pos = this.tokenEnd;
    return Integer.parseInt(tok);
  }

  public double nextDouble() {
    this.ensureOpen();
    if (!this.findNextToken()) {
      OideInput.throwNoSuchElement("No more tokens");
    }
    String tok = this.buf.substring(this.tokenStart, this.tokenEnd);
    if (!OideInput.isValidDouble(tok)) {
      OideInput.throwInputMismatch("For input string: \\"" + tok + "\\"");
    }
    this.pos = this.tokenEnd;
    return Double.parseDouble(tok);
  }

  public boolean nextBoolean() {
    this.ensureOpen();
    if (!this.findNextToken()) {
      OideInput.throwNoSuchElement("No more tokens");
    }
    String tok = this.buf.substring(this.tokenStart, this.tokenEnd);
    String lower = tok.toLowerCase();
    if (lower.equals("true")) {
      this.pos = this.tokenEnd;
      return true;
    }
    if (lower.equals("false")) {
      this.pos = this.tokenEnd;
      return false;
    }
    OideInput.throwInputMismatch("For input string: \\"" + tok + "\\"");
    return false;
  }

  public void close() {
    this.closed = true;
  }
}
`;

export function getScannerStdlibSources(
  userFiles: readonly SourceFileInput[] = [],
): readonly SourceFileInput[] {
  const declaredTypes = extractDeclaredTypeNames(userFiles);
  const sources: SourceFileInput[] = [];
  if (!declaredTypes.has("InputStream")) {
    sources.push({
      uri: "stdlib:///io/InputStream.java",
      source: INPUT_STREAM_JAVA_SOURCE,
    });
  }
  if (!declaredTypes.has("Scanner")) {
    sources.push({
      uri: "stdlib:///util/Scanner.java",
      source: SCANNER_JAVA_SOURCE,
    });
  }
  return sources;
}
