import { describe, expect, it } from "vitest";
import { setModuleOptOut } from "../meta/index.js";
import {
  MAX_STRUKTOGRAMM_PATH_LENGTH,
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

  it("reads a starter that only carries the opt-out flag", () => {
    const optedOut = setModuleOptOut("struktogramm", "{}", true);
    for (const [raw, optOut] of [
      [optedOut, true],
      ['{"showcaseOptOut": false}', undefined],
      [`// nicht zeigen\n{}`, true],
    ] as const) {
      const result = parseStruktogrammDocument(raw);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.doc.model).toEqual(createDefaultStruktogrammDocument().model);
        expect(result.doc.showcaseOptOut).toBe(optOut);
      }
    }
    expect(parseStruktogrammDocument('{"showcaseOptOut": true, "foo": 1}').ok).toBe(false);
  });

  it("keeps the content of unreadable files when toggling the opt-out", () => {
    const note = "# Hinweise der Lehrkraft\n";
    const optedOut = setStruktogrammOptOut(note, true);
    expect(optedOut).toBe(`// nicht zeigen\n${note}`);
    expect(hasStruktogrammOptOut(optedOut)).toBe(true);
    expect(setStruktogrammOptOut(optedOut, false)).toBe(note);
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

  it("accepts long sequences up to the path length limit", () => {
    const sequence = (length: number) => {
      let node: Record<string, unknown> | null = null;
      for (let i = length; i > 0; i -= 1) {
        node = { type: "TaskNode", text: `schritt ${i}`, followElement: node };
      }
      return JSON.stringify({ version: 2, model: node });
    };

    for (const length of [130, MAX_STRUKTOGRAMM_PATH_LENGTH]) {
      const res = parseStruktogrammDocument(sequence(length));
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(extractStruktogrammPseudocode(res.doc)).toContain(`schritt ${length}`);
      }
    }

    const tooLong = parseStruktogrammDocument(sequence(MAX_STRUKTOGRAMM_PATH_LENGTH + 1));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.error).toContain("path length");
    }
  });

  it("rejects deeply nested AST trees (> 128 levels) fail-closed", () => {
    let node: Record<string, unknown> = { type: "TaskNode", text: "leaf" };
    for (let i = 0; i < 135; i += 1) {
      node = { type: "HeadLoopNode", text: `n${i}`, child: node };
    }
    const res = parseStruktogrammDocument(JSON.stringify({ version: 2, model: node }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("depth");
      expect(res.fallback.model).not.toBeNull();
    }
  });

  describe("CaseNode branches", () => {
    type RawNode = Record<string, unknown>;
    const parseCase = (caseNode: RawNode) =>
      parseStruktogrammDocument(
        JSON.stringify({ version: 2, model: { type: "CaseNode", text: "note", ...caseNode } }),
      );
    const branch = (text: unknown, body: RawNode | null = null) => ({
      type: "InsertCase",
      text,
      followElement: body,
    });
    const repeat = (count: number, wrap: (inner: RawNode | null) => RawNode) => {
      let node: RawNode | null = null;
      for (let i = 0; i < count; i += 1) {
        node = wrap(node);
      }
      return node;
    };
    const sequence = (count: number) =>
      repeat(count, (next) => ({ type: "TaskNode", text: "a", followElement: next }));
    const loops = (count: number) =>
      repeat(count, (inner) => ({ type: "HeadLoopNode", text: "x", child: inner }));

    it("accepts branches within the limits", () => {
      const res = parseCase({
        cases: [branch("1", sequence(200)), branch("2", loops(100))],
        defaultOn: true,
        defaultNode: branch("sonst", sequence(200)),
      });
      expect(res).toMatchObject({ ok: true });
    });

    it.each([
      ["too long", { cases: [branch("1", sequence(MAX_STRUKTOGRAMM_PATH_LENGTH))] }, "path length"],
      ["too deep", { cases: [branch("1", loops(135))] }, "depth"],
      ["an invalid node", { cases: [branch("1", { type: 123 })] }, "type"],
      ["a label that is not text", { cases: [branch(5)] }, "text"],
      ["no list of cases", {}, "cases"],
    ])("rejects %s", (_name, caseNode, error) => {
      const res = parseCase(caseNode);
      expect(res.ok).toBe(false);
      expect(res.ok ? "" : res.error).toContain(error);
    });
  });
});
