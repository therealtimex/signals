import { afterAll, beforeAll, expect } from "vitest";
import { refuseLocalTime } from "./refuse-local-time";

const { used, refuseLocalDates } = refuseLocalTime();
beforeAll(refuseLocalDates);
// Also when the code under test caught the error.
afterAll(() => expect(used, "calls that depend on the time zone").toEqual([]));
