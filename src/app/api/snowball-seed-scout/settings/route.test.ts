import { describe, expect, it, vi } from "vitest";
import { saveSnowballSeedScoutSettings } from "@/lib/rtx/deploy-snowball-seed-scout";
import { buildSnowballSeedScoutTemplateConfig } from "@/lib/workflows/snowball-seed-scout";
import { PUT } from "./route";

vi.mock("@/lib/rtx/deploy-snowball-seed-scout", () => ({ saveSnowballSeedScoutSettings: vi.fn() }));

describe("saving the scout's settings", () => {
  it.each([
    ["unsupported_heartbeat", 422],
    ["not_deployed", 409],
    [undefined, 500],
  ] as const)("answers %s with %i and the reason", async (errorCode, status) => {
    const error = "The settings were not saved. There is a mistake at or above line 9.";
    vi.mocked(saveSnowballSeedScoutSettings).mockResolvedValue({ success: false, error, errorCode });
    const response = await PUT(
      new Request("http://127.0.0.1/api/snowball-seed-scout/settings", {
        method: "PUT",
        body: JSON.stringify({ templateId: "tpl-1", config: buildSnowballSeedScoutTemplateConfig() }),
      }) as Parameters<typeof PUT>[0],
    );
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error, ...(errorCode && { errorCode }) });
  });
});
