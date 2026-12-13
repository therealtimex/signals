import { describe, expect, it } from "vitest";
import { isConnectionNote } from "@/lib/writing/connection-note";

describe("connection note (#644)", () => {
  it("is a LinkedIn direct message under a connect goal, and nothing else", () => {
    expect(isConnectionNote({ surface: "linkedin/direct_message", relationshipGoal: "connect" })).toBe(true);
    expect(isConnectionNote({ surface: "linkedin/direct_message", relationshipGoal: "warm_conversation" })).toBe(false);
    expect(isConnectionNote({ surface: "linkedin/direct_message" })).toBe(false);
    expect(isConnectionNote({ surface: "linkedin/comment", relationshipGoal: "connect" })).toBe(false);
    expect(isConnectionNote({ surface: "x/direct_message", relationshipGoal: "connect" })).toBe(false);
  });
});
