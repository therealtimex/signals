import { afterAll, afterEach } from "vitest";
import { refuseNetwork } from "./refuse-network";

// A unit test gets the same answers with and without a network. A test fails when something asked for
// one while it ran, which can also be what the test before it left running, so look there, too. A
// question in a hook after the last test fails the file. A later one, for example from a timer that
// still runs, may go unnoticed.
const { check, restore } = refuseNetwork();
afterEach(check);
afterAll(() => {
  restore();
  check();
});
