import type { Platform } from "@/lib/db/platforms";
import { PLATFORM_DISPLAY_NAMES, PLATFORM_SHORT_LABELS } from "@/lib/platforms/capabilities";

/** The name of a platform for people. One that Signals doesn't know keeps its own name. */
export function platformLabel(platform: string): string {
  const known = platform.toLowerCase() as Platform;
  return PLATFORM_DISPLAY_NAMES[known] ?? PLATFORM_SHORT_LABELS[known] ?? platform;
}
