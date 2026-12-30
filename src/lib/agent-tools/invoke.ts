import { ContactGoalStatusError } from "@/lib/db/queries/contacts";
import { describeExecutionError } from "@/lib/agent-tools/private-data";
import { ignoredKeysOf, withIgnoredKeys } from "@/lib/agent-tools/ignored-keys";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { AgentToolError, type AgentToolContext } from "@/lib/agent-tools/types";
import { ExternalEffectDeniedError } from "@/lib/instance/guard";
import { getImmutableBirthFieldsError } from "@/lib/api/contact-route-validation";

export const CONTACT_IMPORT_TOOL_NAMES = [
  "query_contacts",
  "resolve_platform_claim",
  "create_contact",
  "enrich_contact",
  "upsert_contact_identity",
  "record_workflow_run_contacts",
] as const;

const CONTACT_IMPORT_TOOLS = new Set<string>(CONTACT_IMPORT_TOOL_NAMES);

/** Name the accepted shapes for update_contact.tags (#583), instead of a bare schema error. */
function updateContactTagsShapeError(input: unknown): string | null {
  if (!input || typeof input !== "object" || !("tags" in input)) return null;
  const tags = (input as { tags: unknown }).tags;
  // Any string is accepted, as on main; update_contact stores it readably (readTagsString).
  if (tags === undefined || typeof tags === "string") return null;
  if (isNonEmptyStringArray(tags)) return null;
  return tagsShapeMessage(
    Array.isArray(tags) ? "an array with a non-string or empty entry" : tags === null ? "null" : typeof tags,
  );
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((tag) => typeof tag === "string" && tag.trim() !== "");
}

function tagsShapeMessage(got: string): string {
  return `tags must be an array of non-empty strings, e.g. ["gtm","cohort-4"], or a JSON-encoded string array such as "[\"gtm\"]"; got ${got}`;
}

function hasLegacyErrorResult(result: unknown): result is { error: unknown } {
  return (
    typeof result === "object" &&
    result !== null &&
    !Array.isArray(result) &&
    Object.prototype.hasOwnProperty.call(result, "error")
  );
}

export async function invokeAgentTool(tool: string, input: unknown, context?: AgentToolContext) {
  const definition = AGENT_TOOLS[tool];
  if (!definition) {
    throw new AgentToolError("TOOL_NOT_FOUND", `Unknown tool: ${tool}`);
  }

  if (tool === "update_contact") {
    const birthError = getImmutableBirthFieldsError(input);
    if (birthError) {
      throw new AgentToolError("VALIDATION_ERROR", birthError);
    }
    const tagsError = updateContactTagsShapeError(input);
    if (tagsError) {
      throw new AgentToolError("VALIDATION_ERROR", tagsError, { field: "tags" });
    }
  }

  const parsed = definition.schema.safeParse(input ?? {});
  if (!parsed.success) {
    throw new AgentToolError("VALIDATION_ERROR", "Invalid tool input", parsed.error.flatten());
  }

  try {
    const result = await definition.execute(parsed.data, context);
    if (CONTACT_IMPORT_TOOLS.has(tool) && hasLegacyErrorResult(result)) {
      const message =
        typeof result.error === "string" && result.error.trim()
          ? result.error
          : `${tool} returned an invalid legacy error result`;
      throw new AgentToolError("EXECUTION_ERROR", message, { tool });
    }
    return withIgnoredKeys(result, ignoredKeysOf(definition.schema, input));
  } catch (error) {
    if (error instanceof ContactGoalStatusError) {
      throw new AgentToolError("VALIDATION_ERROR", error.message);
    }
    if (error instanceof AgentToolError) {
      throw error;
    }
    if (error instanceof ExternalEffectDeniedError) {
      throw new AgentToolError(error.code, error.message, { effect: error.effect });
    }
    const { message, details } = describeExecutionError(tool, error);
    throw new AgentToolError("EXECUTION_ERROR", message, details);
  }
}
