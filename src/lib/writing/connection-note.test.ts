import { describe, expect, it } from "vitest";
import {
  disallowedBlankUnitIndex,
  isConnectionNote,
  isEmptyConnectionNote,
} from "@/lib/writing/connection-note";

describe("connection note (#644)", () => {
  it("is a LinkedIn direct message under a connect goal, and nothing else", () => {
    expect(isConnectionNote({ surface: "linkedin/direct_message", relationshipGoal: "connect" })).toBe(true);
    expect(isConnectionNote({ surface: "linkedin/direct_message", relationshipGoal: "warm_conversation" })).toBe(false);
    expect(isConnectionNote({ surface: "linkedin/direct_message" })).toBe(false);
    expect(isConnectionNote({ surface: "linkedin/comment", relationshipGoal: "connect" })).toBe(false);
    expect(isConnectionNote({ surface: "x/direct_message", relationshipGoal: "connect" })).toBe(false);
  });

  it("allows only one exact empty unit as \"no note\"", () => {
    const note = { surface: "linkedin/direct_message", relationshipGoal: "connect" };
    expect(isEmptyConnectionNote({ ...note, texts: [""] })).toBe(true);
    expect(isEmptyConnectionNote({ ...note, texts: [" "] })).toBe(false);
    expect(isEmptyConnectionNote({ ...note, texts: ["", ""] })).toBe(false);
    expect(disallowedBlankUnitIndex({ ...note, texts: [""] })).toBe(-1);
    expect(disallowedBlankUnitIndex({ ...note, texts: ["Hi"] })).toBe(-1);
    expect(disallowedBlankUnitIndex({ ...note, texts: ["\t"] })).toBe(0);
    expect(disallowedBlankUnitIndex({ surface: "linkedin/direct_message", texts: [""] })).toBe(0);
    expect(disallowedBlankUnitIndex({ surface: "x/thread", texts: ["One", "Two", " "] })).toBe(2);
    expect(disallowedBlankUnitIndex({ surface: "x/post", texts: ["Text"] })).toBe(-1);
  });
});
