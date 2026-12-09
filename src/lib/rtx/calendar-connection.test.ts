import { afterEach, describe, expect, it, vi } from "vitest";
import { calendarConnectionBinding, connectCalendarTasks } from "./calendar-connection";
const env = { REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "private-test-sentinel", REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3101" };
afterEach(() => vi.useRealTimers());
describe("private Calendar protocol announcement", () => {
  it("uses only the dedicated credential and trusted loopback endpoint", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true });
    expect(await connectCalendarTasks(env, fetchImpl)).toBe(true);
    expect(String(fetchImpl.mock.calls[0][0])).toBe("http://127.0.0.1:3101/api/calendar-agent-submissions/connect");
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ headers: { authorization: "RealtimeX-Local-App private-test-sentinel" }, body: '{"protocolVersion":1}' });
    expect(await connectCalendarTasks({}, fetchImpl)).toBe(false);
    expect(await connectCalendarTasks({ ...env, REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "https://outside.invalid" }, fetchImpl)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("allows pending activation to settle without making a second credential", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce({ ok: true });
    const pending = connectCalendarTasks(env, fetchImpl); await vi.runAllTimersAsync();
    expect(await pending).toBe(true); expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][1].headers).toEqual(fetchImpl.mock.calls[0][1].headers);
  });
  it("logs one line, without request details, when RealTimeX keeps answering 503 (#649)", async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    // Serialize structured arguments so a logged { token, url, response } object is checked too.
    const show = (arg: unknown): string => {
      if (typeof arg === "string") return arg;
      if (arg instanceof Error) return `${arg.name}: ${arg.message} ${JSON.stringify(arg)}`;
      try { return JSON.stringify(arg) ?? String(arg); } catch { return String(arg); }
    };
    const record = (...args: unknown[]) => { lines.push(args.map(show).join(" ")); };
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(record));
    try {
      const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({ detail: "private-body-sentinel" }) });
      const pending = connectCalendarTasks(env, fetchImpl); await vi.runAllTimersAsync();
      expect(await pending).toBe(false); expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/Calendar/); expect(lines[0]).toMatch(/503/);
      for (const secret of ["private-test-sentinel", "private-body-sentinel", "127.0.0.1", "3101", "http"]) expect(lines[0]).not.toContain(secret);
    } finally { for (const spy of spies) spy.mockRestore(); }
  });
  it("logs nothing when RealTimeX answers at once", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    try {
      expect(await connectCalendarTasks(env, vi.fn().mockResolvedValue({ ok: true }))).toBe(true);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally { for (const spy of spies) spy.mockRestore(); }
  });
  it("returns a bounded failure without exposing request details", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("request retained a private-test-sentinel"));
    expect(await connectCalendarTasks(env, fetchImpl)).toBe(false);
  });
  it("retains only bounded host-confirmed identity for this credential and origin", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ producerId: "producer-a", installationRef: "installation-a" })));
    expect(await connectCalendarTasks(env, fetchImpl)).toBe(true);
    expect(calendarConnectionBinding(env)).toEqual({ producerId: "producer-a", installationRef: "installation-a" });
    expect(calendarConnectionBinding({ ...env, REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "another-credential" })).toBeNull();
    expect(calendarConnectionBinding({ ...env, REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: "http://127.0.0.1:3102" })).toBeNull();
    fetchImpl.mockResolvedValue(new Response(JSON.stringify({ producerId: "producer-a", installationRef: "" })));
    expect(await connectCalendarTasks(env, fetchImpl)).toBe(true);
    expect(calendarConnectionBinding(env)).toBeNull();
  });
});
