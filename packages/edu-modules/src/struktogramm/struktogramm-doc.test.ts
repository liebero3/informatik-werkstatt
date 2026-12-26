import { describe, expect, it } from "vitest";
import {
  createDefaultStruktogrammDocument,
  extractStruktogrammPseudocode,
  hasStruktogrammOptOut,
  isUntouchedStruktogramm,
  parseStruktogrammDocument,
  serializeStruktogrammDocument,
  setStruktogrammOptOut,
  type StruktogrammDocument,
} from "./struktogramm-doc.js";

describe("isUntouchedStruktogramm", () => {
  /** Like the editor: it numbers all nodes and removes the numbers again when it saves. */
  const save = (raw: string, change: Partial<StruktogrammDocument> = {}) => {
    const parsed = parseStruktogrammDocument(raw);
    const doc = parsed.ok ? parsed.doc : parsed.fallback;
    return serializeStruktogrammDocument({ ...doc, ...change });
  };
  const output = { type: "OutputNode", text: "1", followElement: null };
  const diagram = {
    id: "n1",
    type: "BranchNode",
    text: "n > 0",
    trueChild: { id: "n2", type: "TaskNode", text: "x = 1" },
    falseChild: null,
  };
  const settings = createDefaultStruktogrammDocument().settings;

  it.each(["", "{}\n", "{kaputt", JSON.stringify(diagram), JSON.stringify({ model: diagram })])(
    "sees no work in %j after the editor has saved it",
    (starter) => {
      expect(isUntouchedStruktogramm(starter, starter)).toBe(true);
      expect(save(starter)).not.toBe(starter);
      expect(isUntouchedStruktogramm(starter, save(starter))).toBe(true);
      // On a phone the code pane is hidden.
      const hidden = save(starter, { settings: { ...settings, hideCode: true, colorMode: "bw" } });
      expect(isUntouchedStruktogramm(starter, hidden)).toBe(true);
      expect(isUntouchedStruktogramm(starter, save(starter, { model: output }))).toBe(false);
      expect(isUntouchedStruktogramm(starter, save(starter, { model: null }))).toBe(false);
      expect(isUntouchedStruktogramm(starter, "{verloren")).toBe(false);
    },
  );

  it("counts code only if the diagram does not give it by itself", () => {
    const starter = JSON.stringify({ model: output });
    const withCode = (text: string) => save(starter, { code: { lang: "java", text } });
    expect(isUntouchedStruktogramm(starter, withCode("IO.println(1);"))).toBe(true);
    const commented = withCode("// Meine Idee\nIO.println(1);\n");
    expect(isUntouchedStruktogramm(starter, commented)).toBe(false);
    expect(isUntouchedStruktogramm(commented, save(commented))).toBe(true);
  });

  it.each(["IO.println(1", "// Erkläre hier\nIO.println(1);"])(
    "sees work when code of the teacher (%j) becomes what the diagram gives",
    (text) => {
      const starter = JSON.stringify({ model: output, code: { lang: "java", text } });
      const withCode = (lang: string, code: string) => save(starter, { code: { lang, text: code } });
      expect(isUntouchedStruktogramm(starter, save(starter))).toBe(true);
      expect(isUntouchedStruktogramm(starter, withCode("java", "IO.println(1);"))).toBe(false);
      // Opening alone saves no code or exactly the generated text.
      expect(isUntouchedStruktogramm(starter, JSON.stringify({ model: output }))).toBe(true);
      expect(isUntouchedStruktogramm(starter, withCode("java", "IO.println(1);\n"))).toBe(true);
      expect(isUntouchedStruktogramm(starter, withCode("python", "print(1)\n"))).toBe(true);
    },
  );
});

describe("struktogramm-doc", () => {
  it("builds a valid German starter template with pseudocode roundtrip", () => {
    const doc = createDefaultStruktogrammDocument();
    expect(doc.version).toBe(2);
    expect(doc.settings.lang).toBe("de");
    expect(doc.model).not.toBeNull();

    const pseudocode = extractStruktogrammPseudocode(doc);
    expect(pseudocode).toContain('eingabe("Zahl n")');
    expect(pseudocode).toContain("falls n >= 0:");
    expect(pseudocode).toContain("sonst:");
  });

  it("normalizes empty strings and '{}' starter JSON to the default template", () => {
    for (const raw of ["", "   \n", "{}", "{}\n"]) {
      const result = parseStruktogrammDocument(raw);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.doc.model).not.toBeNull();
        expect(result.doc.settings.lang).toBe("de");
        expect(result.doc.showcaseOptOut).toBeUndefined();
      }
    }
  });

  it("upgrades a bare StruktoLab node tree into a normalized v2 document", () => {
    const bare = JSON.stringify({ type: "TaskNode", text: "summe = 0" });
    const result = parseStruktogrammDocument(bare);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.doc.version).toBe(2);
      expect(result.doc.model?.type).toBe("TaskNode");
      expect(result.doc.model?.text).toBe("summe = 0");
      expect(result.doc.settings.codeMode).toBe("pseudocode");
    }
  });

  it("round-trips serialized documents cleanly", () => {
    const original = createDefaultStruktogrammDocument();
    const json = serializeStruktogrammDocument(original);
    const parsed = parseStruktogrammDocument(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.doc.version).toBe(original.version);
      expect(extractStruktogrammPseudocode(parsed.doc)).toBe(
        extractStruktogrammPseudocode(original),
      );
    }
  });

  it("detects and toggles both line-1 '// nicht zeigen' and JSON showcaseOptOut flag", () => {
    const starterJson = serializeStruktogrammDocument(createDefaultStruktogrammDocument());
    expect(hasStruktogrammOptOut(starterJson)).toBe(false);

    const withHeader = `// nicht zeigen\n${starterJson}`;
    expect(hasStruktogrammOptOut(withHeader)).toBe(true);
    const parsedHeader = parseStruktogrammDocument(withHeader);
    expect(parsedHeader.ok).toBe(true);
    if (parsedHeader.ok) {
      expect(parsedHeader.doc.showcaseOptOut).toBe(true);
    }

    const optedOut = setStruktogrammOptOut(starterJson, true);
    expect(hasStruktogrammOptOut(optedOut)).toBe(true);
    expect(optedOut).toContain('"showcaseOptOut": true');

    const optedBackIn = setStruktogrammOptOut(optedOut, false);
    expect(hasStruktogrammOptOut(optedBackIn)).toBe(false);
    expect(optedBackIn).not.toContain("showcaseOptOut");
  });

  it("fails closed on invalid JSON while providing a usable fallback", () => {
    const bad = parseStruktogrammDocument("{not valid json");
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.length).toBeGreaterThan(0);
      expect(bad.fallback.model).not.toBeNull();
    }

    const wrongShape = parseStruktogrammDocument(JSON.stringify({ foo: "bar" }));
    expect(wrongShape.ok).toBe(false);
  });

  it("rejects malformed AST child fields and SwitchNode cases without throwing", () => {
    const badCases = parseStruktogrammDocument(
      JSON.stringify({ version: 2, model: { type: "SwitchNode", cases: "boom" } }),
    );
    expect(badCases.ok).toBe(false);
    if (!badCases.ok) {
      expect(badCases.error).toContain("cases");
      expect(badCases.fallback.model).not.toBeNull();
    }

    const badFollow = parseStruktogrammDocument(
      JSON.stringify({ version: 2, model: { type: "TaskNode", followElement: "bad" } }),
    );
    expect(badFollow.ok).toBe(false);
    if (!badFollow.ok) {
      expect(badFollow.error).toContain("followElement");
      expect(badFollow.fallback.model).not.toBeNull();
    }

    const badCaseChild = parseStruktogrammDocument(
      JSON.stringify({
        version: 2,
        model: { type: "SwitchNode", cases: [{ header: "1", child: 42 }] },
      }),
    );
    expect(badCaseChild.ok).toBe(false);
  });

  it("rejects deeply nested AST trees (> 128 levels) fail-closed", () => {
    let node: Record<string, unknown> = { type: "TaskNode", text: "leaf" };
    for (let i = 0; i < 135; i += 1) {
      node = { type: "TaskNode", text: `n${i}`, followElement: node };
    }
    const res = parseStruktogrammDocument(JSON.stringify({ version: 2, model: node }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("depth");
      expect(res.fallback.model).not.toBeNull();
    }
  });
});
