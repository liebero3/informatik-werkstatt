import { describe, expect, it } from "vitest";
import { HelpHand, LOWERED_HAND, type HelpReport } from "./help-hand.js";

const DRAFT = { topicTag: "logic", note: "Schleife" } as const;
const REPORT: HelpReport = DRAFT;

type Answer = { readonly status: number; readonly body?: unknown } | "offline";

/** Answers in turn and records what was asked. */
function createHand(...answers: Answer[]) {
  const asked: string[] = [];
  const sent: unknown[] = [];
  const hand = new HelpHand({
    courseId: "7",
    onChange: () => {},
    apiFetch: async (path, init) => {
      asked.push(`${init?.method} ${path.replace("/api/v2/courses/7/help-requests", "")}`.trim());
      if (typeof init?.body === "string") {
        sent.push(JSON.parse(init.body));
      }
      const answer = answers.shift();
      if (answer === undefined) {
        throw new Error("unexpected request");
      }
      if (answer === "offline") {
        throw new TypeError("Failed to fetch");
      }
      return Response.json(answer.body ?? {}, { status: answer.status });
    },
  });
  return { hand, asked, sent, answerNext: (...more: Answer[]) => answers.push(...more) };
}

const open = (position: number, id = "a") => ({
  status: 200,
  body: { request: { id, status: "open", topicTag: "logic", note: "Schleife", position } },
});
const accepted = { status: 201, body: { id: "a", status: "open", topicTag: "logic" } };
const claimed = { status: 200, body: { request: { id: "a", status: "claimed", topicTag: "logic" } } };
const gone = { status: 200, body: { request: null } };

describe("HelpHand", () => {
  it("shows the place in line, that somebody comes, and lowers the hand when it is settled", async () => {
    const { hand, asked } = createHand(accepted, open(3), open(1), claimed, gone);
    await hand.raise(REPORT);
    expect(hand.state.status).toBe("open");
    expect(hand.state.messageDe).toContain("Nr. 3");
    await hand.sync();
    expect(hand.state.messageDe).toContain("als Nächstes dran");
    await hand.sync();
    expect(hand.state.status).toBe("claimed");
    expect(hand.state.messageDe).toContain("Übernommen");
    await hand.sync();
    expect(hand.state.status).toBe("lowered");
    expect(hand.state.messageDe).toContain("Erledigt");
    expect(asked).toEqual(["POST", "GET /mine", "GET /mine", "GET /mine", "GET /mine"]);
  });

  it.each<Answer>(["offline", { status: 503 }, { status: 429 }, { status: 401 }])(
    "does not count as raised after %o and is sent later",
    async (failure) => {
      const { hand, asked, sent, answerNext } = createHand(failure);
      await hand.raise(REPORT);
      expect(hand.state.status).toBe("unsent");
      expect(hand.state.messageDe).toContain("Noch nicht gesendet");
      answerNext("offline");
      await hand.sync();
      expect(hand.state.status).toBe("unsent");
      answerNext(accepted, open(1));
      await hand.sync();
      expect(hand.state.status).toBe("open");
      expect(asked).toEqual(["POST", "POST", "POST", "GET /mine"]);
      expect(sent).toEqual([REPORT, REPORT, REPORT]);
    },
  );

  it("does not repeat what the server refuses", async () => {
    const { hand, asked } = createHand({ status: 403 }, gone);
    await hand.raise(REPORT);
    await hand.sync();
    expect(asked).toEqual(["POST", "GET /mine"]);
    expect(hand.state).toMatchObject({
      status: "lowered",
      messageDe: "Meldung fehlgeschlagen (HTTP 403).",
    });
  });

  it("keeps the request as it was if the server refuses a change", async () => {
    const { hand, answerNext } = createHand(accepted, claimed, { status: 403 }, claimed);
    await hand.raise(REPORT);
    hand.setDraft({ note: "Noch etwas" });
    await hand.raise({ topicTag: "logic", note: "Noch etwas" });
    await hand.sync();
    expect(hand.state).toMatchObject({
      status: "claimed",
      messageDe: "Meldung fehlgeschlagen (HTTP 403).",
    });
    answerNext("offline", { status: 403 });
    await hand.raise({ topicTag: "logic", note: "Noch etwas" });
    expect(hand.state.status).toBe("unsent");
    await hand.sync();
    expect(hand.state.status).toBe("claimed");
    answerNext(gone);
    await hand.sync();
    expect(hand.state).toMatchObject({ status: "lowered", draft: { note: "Noch etwas" } });
  });

  it("finds the request again after a reload", async () => {
    const { hand } = createHand(open(2));
    await hand.sync();
    expect(hand.state).toMatchObject({ status: "open", draft: DRAFT });
  });

  it.each<Answer>(["offline", { status: 500 }, { status: 401 }])(
    "stays raised when lowering fails with %o, and is lowered later",
    async (failure) => {
      const { hand, asked } = createHand(accepted, open(1), failure, failure, { status: 200 });
      await hand.raise(REPORT);
      await hand.lower();
      await hand.sync();
      expect(hand.state.status).toBe("open");
      expect(hand.state.messageDe).toContain("Noch nicht zurückgezogen");
      await hand.sync();
      expect(hand.state).toEqual({ ...LOWERED_HAND, messageDe: "Meldung zurückgezogen." });
      expect(asked.slice(2)).toEqual(["DELETE /mine", "DELETE /mine", "DELETE /mine"]);
    },
  );

  it("does not claim to have withdrawn a request whose answer was lost", async () => {
    const { hand, asked } = createHand("offline", "offline", { status: 200 });
    await hand.raise(REPORT);
    await hand.lower();
    expect(hand.state.status).toBe("unsent");
    expect(hand.state.messageDe).toContain("Noch nicht zurückgezogen");
    await hand.sync();
    expect(hand.state.messageDe).toBe("Meldung zurückgezogen.");
    expect(asked).toEqual(["POST", "DELETE /mine", "DELETE /mine"]);
  });

  it("raises the hand again if the learner does not want to withdraw any more", async () => {
    const { hand, asked } = createHand("offline", "offline", accepted, open(1), open(1));
    await hand.raise(REPORT);
    await hand.lower();
    await hand.raise(REPORT);
    await hand.sync();
    expect(hand.state.status).toBe("open");
    expect(asked).toEqual(["POST", "DELETE /mine", "POST", "GET /mine", "GET /mine"]);
  });

  it("does not repeat a withdrawal the server refuses", async () => {
    const { hand, asked } = createHand(accepted, open(1), { status: 403 }, open(1));
    await hand.raise(REPORT);
    await hand.lower();
    expect(hand.state.messageDe).toBe("Zurückziehen fehlgeschlagen (HTTP 403).");
    await hand.sync();
    expect(hand.state.status).toBe("open");
    expect(asked.at(-1)).toBe("GET /mine");
  });

  it("does not send any more what the learner wanted to withdraw", async () => {
    const { hand, asked } = createHand("offline", { status: 403 }, gone);
    await hand.raise(REPORT);
    await hand.lower();
    await hand.sync();
    expect(asked).toEqual(["POST", "DELETE /mine", "GET /mine"]);
    expect(hand.state).toMatchObject({
      status: "lowered",
      messageDe: "Zurückziehen fehlgeschlagen (HTTP 403).",
    });
  });

  it("asks until it knows whether a request from before a reload is open", async () => {
    const { hand } = createHand("offline", { status: 503 }, open(1), gone);
    await hand.sync();
    await hand.sync();
    expect(hand.needsSync).toBe(true);
    await hand.sync();
    expect(hand.state.status).toBe("open");
    await hand.sync();
    expect(hand.needsSync).toBe(false);
  });

  it.each<Answer>([gone, { status: 403 }])("asks only once after %o", async (answer) => {
    const { hand } = createHand(answer);
    expect(hand.needsSync).toBe(true);
    await hand.sync();
    expect(hand.needsSync).toBe(false);
  });

  it("keeps what the learner types meanwhile, and clears it once it is settled", async () => {
    const { hand, answerNext } = createHand(accepted, open(1), claimed, gone);
    hand.setDraft(DRAFT);
    const raising = hand.raise(REPORT);
    hand.setDraft({ note: "Schleife und Liste" });
    await raising;
    await hand.sync();
    await hand.sync();
    expect(hand.state).toMatchObject({
      status: "lowered",
      draft: { topicTag: "logic", note: "Schleife und Liste" },
    });

    const request = { id: "b", status: "open", topicTag: "logic", note: "Schleife und Liste" };
    answerNext({ status: 201, body: request }, { status: 200, body: { request } }, gone);
    await hand.raise({ topicTag: "logic", note: "Schleife und Liste" });
    await hand.sync();
    expect(hand.state.draft).toEqual(LOWERED_HAND.draft);
  });

  it("does not replace typed text with a request from before a reload", async () => {
    const { hand } = createHand(open(1));
    const loading = hand.sync();
    hand.setDraft({ note: "Neu" });
    await loading;
    expect(hand.state).toMatchObject({ status: "open", draft: { note: "Neu" } });
  });

  it("sends nothing more after signing out", async () => {
    const { hand, asked } = createHand("offline");
    await hand.raise(REPORT);
    hand.dispose();
    await hand.sync();
    expect(asked).toEqual(["POST"]);
  });
});
