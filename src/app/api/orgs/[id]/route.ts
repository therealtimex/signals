import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db/client";
import { getOrgDTO, updateOrg } from "@/lib/db/queries/orgs";
import { getImmutableBirthFieldsError } from "@/lib/db/creation-provenance-input";
import { setOrgArchived } from "@/lib/orgs/archive";
import { OrgFormConflictError, saveOrgForm } from "@/lib/orgs/save-org-form";
import { orgPatchSchema } from "@/lib/orgs/schemas";
import { notFoundResponse, toErrorResponse } from "@/lib/api/errors";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const org = getOrgDTO(id);
  if (!org) {
    return notFoundResponse("Company not found");
  }
  return NextResponse.json(org);
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    const raw = await req.json();
    const immutableError = getImmutableBirthFieldsError(raw);
    if (immutableError) {
      return NextResponse.json(
        { error: immutableError, code: "IMMUTABLE_PROVENANCE" },
        { status: 400 },
      );
    }

    const { updatedVia, archived, archiveReason: reason, openedWith, ...patch } = orgPatchSchema.parse(raw);
    const source = updatedVia === "manual" ? "manual" : "api";
    const tag = updatedVia === "manual" ? "manual:update_org" : "api:update_org";
    const [updated, archive] = db.transaction(() => {
      const org = openedWith && updatedVia === "manual" ? saveOrgForm(id, patch, openedWith, { source, tag }) : updateOrg(id, patch, { source, tag });
      return [org, org && archived !== undefined ? setOrgArchived(id, { archived, reason, showPrivate: updatedVia === "manual" }, { source: tag }) : undefined] as const;
    });
    if (!updated) return notFoundResponse("Company not found");
    return NextResponse.json({ ...getOrgDTO(id), ...(archive ? { archived: archive.archived, linkedPeople: archive.linkedPeople } : {}) });
  } catch (error) {
    if (error instanceof OrgFormConflictError) {
      return NextResponse.json({ error: error.message, code: error.code, details: error.details }, { status: 409 });
    }
    return toErrorResponse(error);
  }
}
