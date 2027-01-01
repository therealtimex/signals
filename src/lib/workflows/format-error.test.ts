import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, it, expect } from "vitest";
import { NO_TERMINAL_AGENT_MESSAGE } from "@/lib/rtx/runtime-sessions";
import { formatWorkflowError } from "@/lib/workflows/format-error";

describe("formatWorkflowError", () => {
  beforeAll(() => {
    expect(existsSync(join(process.env.SIGNALS_DATA_DIR!, "data.db")), "DB-free setup").toBe(false);
  });

  it("says in words that a search had the contact's own number or address (#743)", () => {
    const { title, detail, category } = formatWorkflowError("private_identifier_in_search");
    expect(category).toBe("private_search");
    expect(title).toBe("The agent used a phone number or email address of this contact in a web search or to open a WhatsApp or Telegram page");
    expect(detail).toContain("took it out");
  });

  it("formats browser enrichment unavailable", () => {
    const raw =
      "BROWSER_ENRICHMENT_UNAVAILABLE: In-process Playwright profile enrichment was removed from Signals.";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("browser_enrichment");
    expect(result.title).toBe("Profile enrichment moved to RealTimeX Browser");
  });

  it("formats agent orchestration unavailable", () => {
    const raw =
      "AGENT_ORCHESTRATION_UNAVAILABLE: In-process agent orchestration was removed from Signals.";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("agent_orchestration");
    expect(result.title).toBe("Agent orchestration moved to RealTimeX");
  });

  it("formats RTX Browser guardrail denials", () => {
    const result = formatWorkflowError(
      "The RealTimeX Browser session is locked to https://x.com."
    );
    expect(result.category).toBe("session");
    expect(result.title).toBe("RealTimeX Browser session is origin-locked");
    expect(result.detail).toContain("Platform Connections");
  });

  it("formats a website the session isn't allowed to open, with its origin (#547)", () => {
    const raw = "The RealTimeX Browser session does not allow https://lnkd.in.";

    expect(formatWorkflowError(raw)).toEqual({
      title: "Website not allowed",
      detail: "This browser session can't open https://lnkd.in.",
      category: "navigation_blocked",
      recovery: { kind: "allow_origin", origin: "https://lnkd.in" },
    });
    expect(
      formatWorkflowError(raw, { navigation: { sessionName: "signals-publish", managed: true } })
        .detail,
    ).toBe("signals-publish can't open https://lnkd.in.");
    expect(
      formatWorkflowError(raw, { navigation: { sessionName: "signals-scout-1", managed: false } })
        .detail,
    ).toBe(
      "signals-scout-1 can't open https://lnkd.in. This browser session isn't managed in Signals settings.",
    );
  });

  it("formats the canonical RTX_NAVIGATION_BLOCKED error the same way", () => {
    const raw = `RTX_NAVIGATION_BLOCKED:${JSON.stringify({
      reason: "guardrail-origin-not-allowed",
      sessionName: "brand-x",
      deniedOrigin: "https://www.eventbrite.com",
      requestedUrl: "https://www.eventbrite.com/e/1",
    })}`;

    expect(formatWorkflowError(raw)).toMatchObject({
      title: "Website not allowed",
      detail: "brand-x can't open https://www.eventbrite.com.",
      category: "navigation_blocked",
      recovery: { kind: "allow_origin", origin: "https://www.eventbrite.com" },
    });
  });

  it("keeps the origin-lock text for blocks and anchored sessions", () => {
    expect(formatWorkflowError("The RealTimeX Browser session blocks https://x.com.")).toMatchObject({
      category: "session",
      title: "RealTimeX Browser session is origin-locked",
    });
    expect(formatWorkflowError("The RealTimeX Browser session only allows specific origins.").category).toBe(
      "session",
    );
  });

  it("formats rate limit with seconds→minutes conversion", () => {
    const raw =
      'Rate limited on /users/123/tweets?tweet.fields=created_at%2Cpublic_metrics&max_results=10&pagination_token=7140dibdnow9c7btw4. Retry after 899s';
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("rate_limit");
    expect(result.title).toBe("Rate limited — try again in 15 minutes");
    expect(result.detail).toBeUndefined();
  });

  it("formats rate limit with short duration", () => {
    const raw = "Rate limited on /users/123/likes. Retry after 30s";
    const result = formatWorkflowError(raw);
    expect(result.title).toBe("Rate limited — try again in 30 seconds");
  });

  it("formats rate limit with hours", () => {
    const raw = "Rate limited on /endpoint. Retry after 3660s";
    const result = formatWorkflowError(raw);
    expect(result.title).toBe("Rate limited — try again in 1h 1m");
  });

  it("formats X API tier restriction", () => {
    const raw =
      "Endpoint /tweets/search/recent requires a higher X API tier. This endpoint requires Basic access or above.";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("tier");
    expect(result.title).toBe("X API tier too low for this feature");
  });

  it("formats batch limit (enrichment)", () => {
    const raw =
      "Batch limit reached after 15 profiles. Remaining contacts will be enriched in the next batch.";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("batch_limit");
    expect(result.title).toBe("Batch limit reached (15 profiles processed)");
  });

  it("formats batch limit (scraper)", () => {
    const raw =
      "Batch limit of 15 profiles reached. Wait 30 minutes before the next batch.";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("batch_limit");
    expect(result.title).toBe("Batch limit reached (15 profile max)");
  });

  it("formats CAPTCHA/challenge detection", () => {
    const raw = "Challenge/CAPTCHA detected while loading @someuser. Stopping batch.";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("challenge");
    expect(result.title).toBe("CAPTCHA or verification detected");
  });

  it("formats batch stop due to challenge", () => {
    const raw = "Stopping batch due to challenge detection.";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("challenge");
    expect(result.title).toBe("CAPTCHA or verification detected");
  });

  it("formats browser session expired", () => {
    const raw =
      "X browser session is invalid or expired. Please re-authenticate in Settings.";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("session");
    expect(result.title).toBe("Browser session expired — re-authenticate in Settings");
  });

  it("formats no credentials", () => {
    const raw = "No credentials found for account";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("credentials");
    expect(result.title).toBe("Account not connected");
  });

  it("formats per-item @handle error with nested rate limit", () => {
    const raw =
      "Failed to enrich @testuser: Rate limited on /users/123/tweets. Retry after 900s";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("item_error");
    expect(result.title).toBe("Failed to process @testuser");
    expect(result.detail).toBe("Rate limited — try again in 15 minutes");
  });

  it("formats per-item @handle error with simple message", () => {
    const raw = "Failed to process @someuser: Something went wrong";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("item_error");
    expect(result.title).toBe("Failed to process @someuser");
    expect(result.detail).toBe("Something went wrong");
  });

  it("formats per-item metadata sync error", () => {
    const raw =
      "Failed to sync metadata for John Doe (john@example.com): fetch failed";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("item_error");
    expect(result.title).toBe("Failed to sync metadata for John Doe");
    expect(result.detail).toBe("Network error — check your connection");
  });

  it("formats per-item name error", () => {
    const raw = "Failed to process Jane Smith: No credentials found for account";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("item_error");
    expect(result.title).toBe("Failed to process Jane Smith");
    expect(result.detail).toBe("Account not connected");
  });

  it("formats sync wrapper with nested error", () => {
    const raw =
      "Tweet sync failed: Rate limited on /users/123/tweets?tweet.fields=created_at. Retry after 450s";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("sync_error");
    expect(result.title).toBe("Tweet sync encountered an error");
    expect(result.detail).toBe("Rate limited — try again in 8 minutes");
  });

  it("formats mention sync wrapper", () => {
    const raw = "Mention sync failed: fetch failed";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("sync_error");
    expect(result.title).toBe("Mention sync encountered an error");
    expect(result.detail).toBe("Network error — check your connection");
  });

  it("formats metadata sync wrapper", () => {
    const raw = "Metadata sync failed: ETIMEDOUT";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("sync_error");
    expect(result.title).toBe("Metadata sync encountered an error");
    expect(result.detail).toBe("Network error — check your connection");
  });

  it("formats profile enrichment wrapper", () => {
    const raw = "Profile enrichment failed: No credentials found for account";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("sync_error");
    expect(result.title).toBe("Profile enrichment encountered an error");
    expect(result.detail).toBe("Account not connected");
  });

  it("keeps what to do when no terminal agent took the job (#127)", () => {
    const result = formatWorkflowError(NO_TERMINAL_AGENT_MESSAGE);
    expect(result.category).toBe("terminal_agent");
    expect(result.title).toBe("No terminal agent took this job");
    expect(`${result.title}. ${result.detail}`).toBe(NO_TERMINAL_AGENT_MESSAGE);
  });

  it("formats network errors", () => {
    expect(formatWorkflowError("fetch failed").category).toBe("network");
    expect(formatWorkflowError("ECONNREFUSED").category).toBe("network");
    expect(formatWorkflowError("ETIMEDOUT").category).toBe("network");
    expect(formatWorkflowError("Connection timeout occurred").category).toBe("network");
  });

  it("keeps the text of a longer message that has such a word in it (#816)", () => {
    const long = "The agent's answer didn't arrive within the timeout of 300 seconds. To go on, open the thread and send the job again.";
    const title = "Network error — check your connection";
    expect(formatWorkflowError(long)).toEqual({ title, detail: long, category: "network" });
    expect(formatWorkflowError(`Mention sync failed: ${long}`).detail).toBe(`${title}. ${long}`);
    for (const bare of ["fetch failed", "TypeError: fetch failed", "ETIMEDOUT", "Timeout."]) {
      expect(formatWorkflowError(bare)).toEqual({ title, category: "network" });
    }
  });

  it("keeps a long unknown error whole, with its line breaks (#816)", () => {
    const long = `The export stopped at row 17 of 240. ${"Some context. ".repeat(20)}\nTo go on, free some space.`;
    expect(formatWorkflowError(long)).toEqual({ title: long, category: "unknown" });
  });

  it.each([
    ["a persona", "Set one in RealTimeX → workspace settings, or switch persona generation to Structured workflow."],
    ["a runbook", "Set one in RealTimeX → workspace settings."],
  ])("says where to set the missing default agent of %s (#816)", (_what, remedy) => {
    expect(formatWorkflowError(`No default terminal agent for the Signals workspace. ${remedy}`)).toEqual({
      title: "No default terminal agent for the Signals workspace", detail: remedy, category: "terminal_agent",
    });
  });

  it.each([
    "Failed to process @probe", "Failed to process tweet 123", "Failed to process Ada Probe",
    "Failed to sync metadata for Ada Probe (ada@example.com)", "Tweet sync failed",
  ])("keeps the remedy of a message inside %j (#816)", (outer) => {
    const long = `${"Some context. ".repeat(10)}\nTo go on, free some space.`;
    expect(formatWorkflowError(`${outer}: ${long}`).detail).toBe(long);
    expect(formatWorkflowError(`${outer}: No default terminal agent for the Signals workspace. Set one there.`).detail)
      .toBe("No default terminal agent for the Signals workspace. Set one there.");
    expect(formatWorkflowError(
      `${outer}: The RealTimeX Browser session does not allow https://lnkd.in.`,
      { navigation: { sessionName: "signals-publish", managed: true } },
    ).detail).toBe("Website not allowed. signals-publish can't open https://lnkd.in.");
  });

  it("passes through short unknown errors unchanged", () => {
    const short = "Something unexpected happened";
    const result = formatWorkflowError(short);
    expect(result.category).toBe("unknown");
    expect(result.title).toBe(short);
  });

  it("handles deeply nested errors (wrapper → per-item → rate limit)", () => {
    const raw =
      "Sync failed: Failed to process @deep: Rate limited on /endpoint. Retry after 60s";
    const result = formatWorkflowError(raw);
    expect(result.category).toBe("sync_error");
    expect(result.title).toBe("Sync encountered an error");
    expect(result.detail).toBe("Failed to process @deep. Rate limited — try again in 1 minute");
  });
});
