import { NextRequest, NextResponse } from "next/server";
import { getTemplate } from "@/lib/db/queries/workflow-templates";
import { nurtureStartWarnings } from "@/lib/workflows/dispatch-goal-tactic";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

/**
 * GET /api/workflows/templates/[id]/start-warnings?targetId=
 * What to know before this template is started (#516). It only reads. Without `targetId`, the acting
 * profile of the template counts; an empty one means that the run chooses.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const template = getTemplate(id);
  if (!template) {
    return NextResponse.json({ error: "Template not found", errorCode: "not_found" }, { status: 404 });
  }
  const targetId = req.nextUrl.searchParams.get("targetId");
  return NextResponse.json({
    warnings: await nurtureStartWarnings(
      parseTemplateConfig(template.config),
      targetId === null ? {} : { targetId },
    ),
  });
}
