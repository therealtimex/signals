/** The rules for the next step of a nurture run (#550): which steps are open, for which facts. */
import { describe, expect, it } from "vitest";
import {
  NURTURE_RULED_OUT_CODES,
  describeRuledOut,
  evaluateNurtureNextStep,
  nurtureNextStepsStamp,
  type NurtureNextStepRecord,
  type NurtureObservation,
  type NurtureTouch,
} from "@/lib/workflows/nurture-next-step";

const DAY = 86_400;
const NOW = 1_800_000_000;

function touch(type: string, daysAgo: number, extra: Partial<NurtureTouch> = {}): NurtureTouch {
  return {
    interactionId: `${type}-${daysAgo}`, type, platform: "linkedin", direction: "outbound",
    occurredAt: NOW - daysAgo * DAY, synced: false, ...extra,
  };
}

function record(extra: Partial<NurtureNextStepRecord> = {}): NurtureNextStepRecord {
  return {
    platform: "linkedin", goal: "mutual_engagement", waitDays: 5, touches: [], connected: false, connectedAt: null, followsUs: false,
    surfaces: { comment: "linkedin/comment", direct_message: "linkedin/direct_message" }, ...extra,
  };
}

function open(facts: NurtureNextStepRecord, observed: NurtureObservation[] = []) {
  return evaluateNurtureNextStep(facts, observed, NOW).options
    .filter((option) => option.ruledOut === null).map((option) => option.step);
}

const says = (fact: NurtureObservation["fact"], daysAgo?: number): NurtureObservation => {
  const at = daysAgo === undefined ? null : NOW - daysAgo * DAY;
  return { fact, at, until: at, basis: "Seen on the page." };
};
/** The same without a time: a day that began `daysAgo` days before now. */
const saysDay = (fact: NurtureObservation["fact"], daysAgo: number): NurtureObservation => ({
  fact, at: NOW - daysAgo * DAY, until: Math.min(NOW, NOW - (daysAgo - 1) * DAY - 1), basis: "Seen on the page.",
});

describe("the waiting time", () => {
  it.each(["email", "message", "dm", "comment", "reply", "call", "quote", "connection_request", "intro"])(
    "after a recent %s leaves only waiting, on every channel", (type) => {
      for (const platform of ["gmail", "x", "linkedin", null] as const) {
        expect(open(record({ touches: [touch(type, 1, { platform })] }))).toEqual(["wait"]);
      }
    },
  );

  it("ends after the set number of days, to the second", () => {
    const at = (occurredAt: number) => record({ touches: [touch("email", 0, { occurredAt })] });
    expect(open(at(NOW - 5 * DAY + 1))).toEqual(["wait"]);
    expect(open(at(NOW - 5 * DAY))).toEqual(["wait", "public_comment", "private_message"]);
  });

  it("is off when set to 0", () => {
    expect(open(record({ waitDays: 0, touches: [touch("email", 0)] }))).toContain("private_message");
  });

  it("does not start with an entry that names no direction, nor with one of theirs", () => {
    for (const direction of [null, "inbound"] as const) {
      const state = evaluateNurtureNextStep(record({ touches: [touch("email", 1, { direction })] }), [], NOW);
      expect(state.waitUntil).toBeNull();
      expect(state.lastTouch).toBeNull();
    }
  });
});

describe("answers", () => {
  it("open the conversation again inside the waiting time", () => {
    const facts = record({ touches: [touch("dm", 1, { direction: "inbound" }), touch("dm", 2)] });
    const state = evaluateNurtureNextStep(facts, [], NOW);
    expect(state).toMatchObject({ reply: "yes", replySource: "record", waitUntil: null });
    expect(state.options[1]).toEqual({ step: "continue_conversation", ruledOut: null, surface: "linkedin/direct_message" });
  });

  it("count a meeting of both sides as its own answer", () => {
    expect(evaluateNurtureNextStep(record({ touches: [touch("meeting", 1, { direction: "mutual" })] }), [], NOW))
      .toMatchObject({ reply: "yes", waitUntil: null });
  });

  it("stay unknown when nothing is recorded, and an older message of theirs is no answer", () => {
    const facts = record({ touches: [touch("dm", 1), touch("dm", 9, { direction: "inbound" })] });
    expect(evaluateNurtureNextStep(facts, [], NOW)).toMatchObject({ reply: "unknown", replySource: null });
    expect(open(facts)).toEqual(["wait"]);
  });

  it("are not in the same second as the message", () => {
    expect(open(record({ touches: [touch("dm", 1, { direction: "inbound" }), touch("dm", 1)] }))).toEqual(["wait"]);
  });

  it("are not a like or a follow", () => {
    for (const type of ["like", "follow"]) {
      expect(open(record({ touches: [touch(type, 0, { direction: "inbound" }), touch("dm", 1)] }))).toEqual(["wait"]);
    }
  });

  it.each([
    ["dm", "linkedin", "linkedin/direct_message"],
    ["comment", "linkedin", "linkedin/comment"],
    ["dm", "x", null],
    ["email", "gmail", null],
    ["email", null, null],
    ["call", "linkedin", null],
  ] as const)("in a %s on %s continue on %s", (type, platform, surface) => {
    const facts = record({ touches: [touch(type, 20, { platform, direction: "inbound" })] });
    expect(evaluateNurtureNextStep(facts, [], NOW).options[1]).toEqual({
      step: "continue_conversation", ruledOut: null, surface,
    });
  });

  it("never draft a message for the connect goal, where a private draft is a connection request", () => {
    const facts = record({ goal: "connect", touches: [touch("dm", 20, { direction: "inbound" })] });
    expect(evaluateNurtureNextStep(facts, [], NOW).options[1]).toMatchObject({ ruledOut: null, surface: null });
  });
});

describe("a stale touch", () => {
  it("leaves the choice open, without a conversation that never was", () => {
    const state = evaluateNurtureNextStep(record({ touches: [touch("email", 60)] }), [], NOW);
    expect(state.options.map((option) => option.ruledOut)).toEqual([null, "no_conversation", null, null]);
    expect(state.reply).toBe("unknown");
  });
});

describe("a missing history", () => {
  it("is not read as a refusal, and waiting stays possible", () => {
    const state = evaluateNurtureNextStep(record(), [], NOW);
    expect(state).toMatchObject({
      lastTouch: null, lastInbound: null, reply: "unknown", connection: "unknown", followsUs: "unknown", waitUntil: null,
    });
    expect(open(record())).toEqual(["wait", "public_comment", "private_message"]);
  });
});

describe("an existing connection", () => {
  it.each([
    ["connect", "linkedin", true, false, "already_connected"],
    ["follow_back", "linkedin", true, false, "already_connected"],
    ["follow_back", "x", false, true, "already_follows"],
    ["connect", "linkedin", false, true, null],
    ["warm_conversation", "linkedin", true, true, null],
    ["partnership", "x", false, true, null],
  ] as const)("for %s on %s (connected %s, follows %s) rules out: %s", (goal, platform, connected, followsUs, code) => {
    const { options } = evaluateNurtureNextStep(record({ goal, platform, connected, followsUs }), [], NOW);
    expect(options.slice(2).map((option) => option.ruledOut)).toEqual([code, code]);
  });

  it("on LinkedIn says nothing about X", () => {
    expect(evaluateNurtureNextStep(record({ goal: "follow_back", platform: "x" }), [says("connected")], NOW))
      .toMatchObject({ connection: "unknown", connectionSource: null });
    expect(open(record({ goal: "follow_back", platform: "x" }), [says("connected")])).toContain("public_comment");
  });

  it("ends the wait for an accepted connection request", () => {
    for (const request of [touch("connection_request", 1), touch("intro", 1, { synced: true })]) {
      expect(open(record({ connected: true, touches: [request] }))).toContain("private_message");
      expect(open(record({ connected: true, connectedAt: NOW - DAY / 2, touches: [request] }))).toContain("private_message");
      expect(open(record({ touches: [request] }), [says("connected", 0.5)])).toContain("private_message");
      expect(open(record({ touches: [request] }), [says("connected")])).toContain("private_message");
      expect(open(record({ touches: [request] }))).toEqual(["wait"]);
    }
    // Written to by email, too: that touch still counts.
    expect(open(record({ connected: true, touches: [touch("email", 1), touch("connection_request", 2)] }))).toEqual(["wait"]);
  });
});

describe("a connection that no request brought about", () => {
  const requests = [touch("connection_request", 1), touch("intro", 1, { synced: true })];

  it("leaves the wait after an introduction", () => {
    for (const connectedAt of [null, NOW - 400 * DAY, NOW - DAY / 2]) {
      expect(open(record({ connected: true, connectedAt, touches: [touch("intro", 1)] }))).toEqual(["wait"]);
    }
    expect(open(record({ touches: [touch("intro", 1)] }), [says("connected", 0.5)])).toEqual(["wait"]);
    expect(open(record({ connected: true, touches: [touch("intro", 1, { synced: true, platform: "x" })] }))).toEqual(["wait"]);
  });

  it.each(requests)("leaves the wait when it is older than the request: $type", (request) => {
    const touches = [request];
    expect(open(record({ connected: true, connectedAt: NOW - 400 * DAY, touches }))).toEqual(["wait"]);
    expect(open(record({ touches }), [says("connected", 400)])).toEqual(["wait"]);
    // On record without a date, and the agent knows the date.
    expect(open(record({ connected: true, touches }), [says("connected", 400)])).toEqual(["wait"]);
    // A report doesn't outdo the entry, and a later one without a date doesn't take the date away.
    expect(open(record({ connected: true, connectedAt: NOW - 400 * DAY, touches }), [says("connected", 0.5)])).toEqual(["wait"]);
    expect(open(record({ touches }), [says("connected", 400), says("connected")])).toEqual(["wait"]);
  });

  it("goes on waiting when it is reported for the day of the request without a time", () => {
    expect(open(record({ touches: requests.slice(0, 1) }), [saysDay("connected", 1.5)])).toEqual(["wait"]);
    expect(open(record({ touches: requests.slice(0, 1) }), [saysDay("connected", 0.9)])).toContain("private_message");
  });
});

describe("an unsupported channel", () => {
  it("rules out what can't be drafted, and nothing else", () => {
    const none = { comment: null, direct_message: null };
    const facts = record({ platform: "instagram", surfaces: none, touches: [touch("email", 30, { direction: "inbound", platform: null })] });
    expect(evaluateNurtureNextStep(facts, [], NOW).options.map((option) => option.ruledOut))
      .toEqual([null, null, "no_surface", "no_surface"]);
    expect(evaluateNurtureNextStep(record({ surfaces: { ...none, comment: "linkedin/comment" } }), [], NOW).options.map((option) => option.ruledOut))
      .toEqual([null, "no_conversation", null, "no_surface"]);
    expect(evaluateNurtureNextStep(record({ platform: null, surfaces: none }), [], NOW).options.map((option) => option.ruledOut))
      .toEqual([null, "no_conversation", "platform_unknown", "platform_unknown"]);
    expect(evaluateNurtureNextStep(record({ goal: "connect", platform: "x" }), [], NOW).options.map((option) => option.ruledOut))
      .toEqual([null, "no_conversation", "linkedin_only", "linkedin_only"]);
  });
});

describe("what the agent reports", () => {
  it("can start the waiting time and never shorten it", () => {
    expect(open(record(), [says("last_outbound_touch", 2)])).toEqual(["wait"]);
    const facts = record({ touches: [touch("email", 1)] });
    const state = evaluateNurtureNextStep(facts, [says("last_outbound_touch", 30)], NOW);
    expect(state.lastTouch).toMatchObject({ source: "record", type: "email" });
    expect(state.waitUntil).toBe(NOW + 4 * DAY);
  });

  it("can open steps with an answer, marked as the agent's report", () => {
    const facts = record({ touches: [touch("dm", 2)] });
    for (const at of [1, 2]) {
      const state = evaluateNurtureNextStep(facts, [says("reply_yes", at)], NOW);
      expect(state).toMatchObject({ reply: "yes", replySource: "agent", answerUnclear: null, waitUntil: null });
      expect(state.options[1]!.surface).toBe("linkedin/direct_message");
    }
  });

  it("counts no answer from before the last message, only the conversation", () => {
    const facts = record({ touches: [touch("dm", 1)] });
    const old = evaluateNurtureNextStep(facts, [says("reply_yes", 40)], NOW);
    expect(old).toMatchObject({ reply: "unknown", replySource: null, answerUnclear: null });
    expect(old.waitUntil).not.toBeNull();
    expect(evaluateNurtureNextStep(facts, [saysDay("reply_yes", 40)], NOW)).toMatchObject({ reply: "unknown", answerUnclear: null });
    const stale = record({ touches: [touch("dm", 20)] });
    expect(evaluateNurtureNextStep(stale, [says("reply_yes", 40)], NOW).options[1]).toEqual({
      step: "continue_conversation", ruledOut: null, surface: "linkedin/direct_message",
    });
  });

  it("needs the date of an answer, and says so", () => {
    const state = evaluateNurtureNextStep(record({ touches: [touch("dm", 1)] }), [says("reply_yes")], NOW);
    expect(state).toMatchObject({ reply: "unknown", replySource: null, answerUnclear: "date" });
    expect(describeRuledOut("waiting_time", { ...state, waitDays: 5 })).toContain("isn't clear without the date");
    expect(evaluateNurtureNextStep(record(), [says("reply_yes")], NOW)).toMatchObject({ reply: "unknown", answerUnclear: null });
  });

  it("counts a day without a time to its end for the last message", () => {
    const facts = record({ waitDays: 1 });
    // The day began 1.5 days ago and ended half a day ago.
    const state = evaluateNurtureNextStep(facts, [saysDay("last_outbound_touch", 1.5)], NOW);
    expect(state.waitUntil).toBe(NOW + DAY / 2 - 1);
    // Today: not later than now.
    expect(evaluateNurtureNextStep(facts, [saysDay("last_outbound_touch", 0.5)], NOW).lastTouch!.at).toBe(NOW);
  });

  it("goes on waiting when both wrote on one day and a time is missing", () => {
    const theirs = record({ touches: [touch("dm", 1.2, { direction: "inbound" })] });
    const unclear = evaluateNurtureNextStep(theirs, [saysDay("last_outbound_touch", 1.5)], NOW);
    expect(unclear).toMatchObject({ reply: "unknown", answerUnclear: "time" });
    expect(unclear.waitUntil).not.toBeNull();
    expect(describeRuledOut("waiting_time", { ...unclear, waitDays: 5 })).toContain("isn't clear without the time of both");
    // With the time, the order is known, either way.
    expect(evaluateNurtureNextStep(theirs, [says("last_outbound_touch", 1.3)], NOW)).toMatchObject({ reply: "yes", waitUntil: null });
    expect(evaluateNurtureNextStep(theirs, [says("last_outbound_touch", 1.1)], NOW)).toMatchObject({ reply: "unknown", answerUnclear: null });
    // The answer has only its day, the message its time.
    const ours = record({ touches: [touch("dm", 1.2)] });
    expect(evaluateNurtureNextStep(ours, [saysDay("reply_yes", 1.5)], NOW)).toMatchObject({ reply: "unknown", answerUnclear: "time" });
    expect(evaluateNurtureNextStep(ours, [saysDay("reply_yes", 1)], NOW)).toMatchObject({ reply: "yes", waitUntil: null });
    // They wrote before the message on record, so that day's order is known.
    const known = record({ touches: [touch("dm", 1.1), touch("dm", 1.2, { direction: "inbound" })] });
    expect(evaluateNurtureNextStep(known, [saysDay("last_outbound_touch", 1.5)], NOW)).toMatchObject({ reply: "unknown", answerUnclear: null });
  });

  it("starts the waiting time after a later message, also when the last entry is a meeting", () => {
    const facts = record({ touches: [touch("meeting", 3, { direction: "mutual" })] });
    expect(open(facts)).toContain("private_message");
    expect(open(facts, [says("last_outbound_touch", 1)])).toEqual(["wait"]);
  });

  it("keeps waiting when they have not answered", () => {
    expect(evaluateNurtureNextStep(record({ touches: [touch("dm", 1)] }), [says("reply_no")], NOW).reply).toBe("no");
    expect(open(record({ touches: [touch("dm", 1)] }), [says("reply_no")])).toEqual(["wait"]);
  });

  it("cannot undo an answer on record, and its last word counts", () => {
    const answered = record({ touches: [touch("dm", 1, { direction: "inbound" }), touch("dm", 2)] });
    expect(evaluateNurtureNextStep(answered, [says("reply_no")], NOW)).toMatchObject({ reply: "yes", replySource: "record" });
    expect(evaluateNurtureNextStep(record({ touches: [touch("dm", 1)] }), [says("reply_yes", 0), says("reply_no")], NOW).reply).toBe("no");
  });

  it.each([
    ["conversation_public", "linkedin/comment"],
    ["conversation_private", "linkedin/direct_message"],
    ["conversation_elsewhere", null],
  ] as const)("%s opens that conversation", (fact, surface) => {
    expect(evaluateNurtureNextStep(record(), [says(fact)], NOW).options[1]).toEqual({
      step: "continue_conversation", ruledOut: null, surface,
    });
  });
});

it("has words for every reason, and none of them claims a mood", () => {
  for (const code of NURTURE_RULED_OUT_CODES) {
    const text = describeRuledOut(code, { waitDays: 1, waitUntil: NOW, answerUnclear: "time" });
    expect(text).toMatch(/^[A-Z].*\.$/);
    expect(text).not.toMatch(/interest|refus|ignor|trick|urgen/i);
  }
  expect(describeRuledOut("waiting_time", { waitDays: 1, waitUntil: NOW, answerUnclear: null }))
    .toMatch(/^There is a waiting time of 1 day after the last contact from your side, until \d+ \w+ 2027\.$/);
});

it("changes its stamp for a decision, a draft and the end of the run, and for nothing else", () => {
  const stamp = (result: unknown, drafts = 0, finished = false) =>
    nurtureNextStepsStamp({ result: result === null ? null : JSON.stringify(result), drafts, finished });
  expect(stamp(null)).toBe(stamp({ summary: "still at it" }));
  const stamps = [stamp({}), stamp({ nurtureDecisions: [{ step: "wait" }] }), stamp({ nurtureDecisions: [{ step: "public_comment" }] }), stamp({}, 1), stamp({}, 0, true)];
  expect(new Set(stamps).size).toBe(stamps.length);
  expect(nurtureNextStepsStamp({ result: "not json", drafts: 0, finished: false })).toBe(stamp({}));
});
