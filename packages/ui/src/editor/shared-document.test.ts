import { ChangeSet, EditorState, type TransactionSpec } from "@codemirror/state";
import type { CollabSerializedUpdate } from "@oide/contracts";
import { describe, expect, it, vi } from "vitest";
import { SharedDocument, type SharedDocumentOptions } from "./shared-document.js";

const create = (content: string, options: Partial<SharedDocumentOptions> = {}) =>
  new SharedDocument({
    origin: { clientSessionId: "own", clientSeq: 0 },
    version: 1,
    content,
    ...options,
  });
const page = (clientSessionId: string, clientSeq = 0) => ({ clientSessionId, clientSeq });

const insert = (document: SharedDocument, at: number, text: string) =>
  document.recordEdit(ChangeSet.of({ from: at, insert: text }, document.text.length));

const fromPage = (clientId: string, changes: CollabSerializedUpdate["changes"]) => [
  { clientId, changes },
];
const fromPartner = (...changes: CollabSerializedUpdate["changes"][]) =>
  changes.map((change) => ({ clientId: "partner", changes: change }));

function createView(doc: string) {
  const view = {
    state: EditorState.create({ doc }),
    dispatch: (spec: TransactionSpec) => {
      view.state = view.state.update(spec).state;
    },
  };
  return view;
}

describe("SharedDocument", () => {
  it("brings two people who type at the same time to the same text", () => {
    const anna = create("hello world", { origin: page("anna") });
    const ben = create("hello world", { origin: page("ben") });
    insert(anna, 11, "!");
    insert(ben, 0, "Oh, ");

    // The server accepts Ben first.
    const log = [ben.nextUpdate()];
    expect(ben.receive(2, log)).toBe("applied");
    expect(anna.receive(2, log)).toBe("applied");
    expect(anna.text).toBe("Oh, hello world!");
    expect(anna.hasUnsentText).toBe(true);

    log.push(anna.nextUpdate());
    expect(anna.receive(3, log)).toBe("applied");
    expect(ben.receive(3, log)).toBe("applied");
    for (const document of [anna, ben]) {
      expect(document.text).toBe("Oh, hello world!");
      expect(document.confirmedText).toBe(document.text);
      expect(document.version).toBe(3);
      expect(document.hasUnsentText).toBe(false);
    }
  });

  it("notices missing updates and ignores known ones", () => {
    const document = create("a");
    expect(document.receive(3, fromPartner([1, [0, "c"]]))).toBe("gap");
    expect(document.receive(2, fromPartner([1, [0, "b"]]))).toBe("applied");
    expect(document.receive(2, fromPartner([1, [0, "b"]]))).toBe("already_known");
    expect(document.text).toBe("ab");
  });

  it("changes nothing if an update does not fit", () => {
    const document = create("abc");
    insert(document, 3, "!");
    expect(() => document.receive(2, fromPartner([99, [0, "x"]]))).toThrow();
    expect(() => document.receive(2, fromPartner(["bad" as unknown as number]))).toThrow();
    expect(document.text).toBe("abc!");
    expect(document.version).toBe(1);
    expect(document.hasUnsentText).toBe(true);
  });

  it("keeps unsent text if only the whole text of the server is known", () => {
    const document = create("eins\nzwei");
    insert(document, 9, " drei");
    document.receiveText(40, "null\neins\nzwei");
    expect(document.text).toBe("null\neins\nzwei drei");
    expect(document.version).toBe(40);
    expect(document.confirmedText).toBe("null\neins\nzwei");
    expect(document.receive(41, fromPartner([14, [0, "?"]]))).toBe("applied");
    expect(document.confirmedText).toBe("null\neins\nzwei?");
  });

  it("combines everything that is unsent, so that text deleted again is not sent", () => {
    const document = create("eins\nzwei");
    insert(document, 9, "x".repeat(1_000));
    document.setText("eins\nzwei");
    insert(document, 4, "!");
    document.receiveText(7, "null\neins\nzwei");
    expect(document.nextUpdate()).toEqual({ clientId: "own-3", changes: [9, [0, "!"], 5] });

    // The partner was faster; both changes are kept.
    document.receive(8, fromPartner([14, [0, "?"]]));
    document.receive(9, [document.nextUpdate()]);
    expect(document.confirmedText).toBe("null\neins!\nzwei?");
    expect(document.hasUnsentText).toBe(false);
  });

  it("a change that was taken back counts as unsent as long as the server may have it", () => {
    const document = create("a");
    insert(document, 1, "b");
    const lost = document.nextUpdate();
    document.setText("a");
    expect(document.hasUnsentText).toBe(true);
    document.receive(2, [lost]);
    expect(document.text).toBe("a");
    document.receive(3, [document.nextUpdate()]);
    expect(document.confirmedText).toBe("a");
    expect(document.hasUnsentText).toBe(false);
  });

  describe("recognizes what it has sent, although no answer arrived", () => {
    it.each([
      ["an update of the session", (document: SharedDocument) => [document.nextUpdate()]],
      ["a normal save of an earlier edit", () => fromPage("own-1", [1, [0, "b"]])],
    ])("%s", (_case, send) => {
      const document = create("a");
      insert(document, 1, "b");
      const log = send(document);
      insert(document, 2, "c");
      // Meanwhile the partner has typed at the same place.
      log.push(...fromPartner([2, [0, "B"]]));
      expect(document.receive(3, log)).toBe("applied");
      expect([...document.text].sort().join("")).toBe("Babc");
      expect(document.confirmedText).toBe("abB");
      document.receive(4, [document.nextUpdate()]);
      expect(document.confirmedText).toBe(document.text);
    });

    it("text of an earlier page that was still unsent there", () => {
      const reopen = () =>
        create("a", {
          unsavedText: "abc",
          formerOrigins: [page("closed", 2), page("older", 7)],
        });
      for (const clientId of ["closed-1", "older-7"]) {
        const document = reopen();
        document.receive(3, [...fromPage(clientId, [1, [0, "b"]]), ...fromPartner([2, [0, "!"]])]);
        expect([...document.text].sort().join("")).toBe("!abc");
      }
      // The other tab is still open and somebody goes on typing there.
      const document = reopen();
      document.receive(2, fromPage("closed-3", [1, [0, "xyz"]]));
      expect([...document.text].sort().join("")).toBe("abcxyz");
    });

    it("a save from before the session, with which the memory of the server begins", () => {
      const document = create("a", { origin: page("own", 4), unsavedText: "abc" });
      document.recognize({ clientId: "own-3", version: 2, content: "ab" });
      expect(document.text).toBe("abc");
      document.receive(3, fromPartner([2, [0, "!"]]));
      expect([...document.text].sort().join("")).toBe("!abc");

      const other = create("a", { unsavedText: "ab" });
      other.recognize({ clientId: "partner-1", version: 2, content: "ab" });
      expect(other).toMatchObject({ version: 1, confirmedText: "a" });
    });

    it("parts of it in the whole text, if the server has restarted", () => {
      const document = create("a");
      insert(document, 1, "b");
      insert(document, 2, "c");
      document.nextUpdate();
      document.receiveText(2, "ab");
      expect(document.text).toBe("abc");
      document.nextUpdate();
      document.receiveText(3, "abc");
      expect(document.text).toBe("abc");
      expect(document.hasUnsentText).toBe(false);
    });
  });

  it("merges text typed before the session with the text of the server", () => {
    const document = create("a\nb\nc", { unsavedText: "a\nb?\nc" });
    expect(document).toMatchObject({ text: "a\nb?\nc", hasUnsentText: true });
    document.receive(2, fromPartner([5, [0, "!"]]));
    expect(document.text).toBe("a\nb?\nc!");
    expect(document.confirmedText).toBe("a\nb\nc!");
  });

  it("shows changes in the connected editor and reports them otherwise", () => {
    const onTextChange = vi.fn();
    const document = create("abc", { onTextChange });
    const view = createView("abc");
    document.connectView(view);
    document.setText("abcd");
    document.receive(2, fromPartner([[0, "> "], 3]));
    expect(view.state.doc.toString()).toBe("> abcd");
    expect(onTextChange).not.toHaveBeenCalled();

    document.disconnectView(view);
    expect(onTextChange).toHaveBeenLastCalledWith("> abcd");
    document.receive(3, fromPartner([5, [0, "."]]));
    expect(onTextChange).toHaveBeenLastCalledWith("> abc.d");
    expect(view.state.doc.toString()).toBe("> abcd");
  });

  it("no filter of the editor can keep a change of the partner out", () => {
    const document = create("abc");
    const view = {
      ...createView("abc"),
      state: EditorState.create({
        doc: "abc",
        extensions: [EditorState.transactionFilter.of(() => [])],
      }),
      dispatch: (spec: TransactionSpec) => {
        view.state = view.state.update(spec).state;
      },
    };
    document.connectView(view);
    document.receive(2, fromPartner([3, [0, "d"]]));
    expect(view.state.doc.toString()).toBe("abcd");
  });
});

it.each([
  ["all of it", "a = 1 # neu\nb = 2 # Tipp\n", "a = 1 # neu\nb = 2 # Tipp\n"],
  ["the beginning", "a = 1 # n\nb = 2 # Tipp\n", "a = 1 # neu\nb = 2 # Tipp\n"],
  ["nothing", "a = 1\nb = 2 # Tipp\n", "a = 1 # neu\nb = 2 # Tipp\n"],
  ["other text at the same place", "a = 1 # Tipp\nb = 2\n", "a = 1 # Tipp # neu\nb = 2\n"],
])("does not repeat text the server had received before its restart: %s", (_case, content, expected) => {
  const document = create("a = 1\nb = 2\n", { unsavedText: "a = 1 # neu\nb = 2\n" });
  document.receiveText(9, content);
  expect(document.text).toBe(expected);
  expect(document.confirmedText).toBe(content);
  expect(document.hasUnsentText).toBe(expected !== content);
});
