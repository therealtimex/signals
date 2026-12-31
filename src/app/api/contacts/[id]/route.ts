import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ContactGoalStatusError, getContactById, deleteContact } from "@/lib/db/queries/contacts";
import { updateContactWithProfile } from "@/lib/db/queries/contact-profile-writes";
import { channelInputSchema, employmentInputSchema } from "@/lib/agent-tools/schemas";
import { ChannelWriteError } from "@/lib/db/queries/contact-channel-writes";
import { EmploymentGoneError, EmploymentWriteError } from "@/lib/db/queries/contact-employment-writes";
import { getContactEmploymentById } from "@/lib/db/queries/contact-employments";
import {
  getDeprecatedPlatformFieldsError,
  getImmutableBirthFieldsError,
  getUnsupportedIdentityFieldsError,
} from "@/lib/api/contact-route-validation";
import { resolveContactCompanyFields } from "@/lib/contact-org-api";
import { listRejectedForPage } from "@/lib/orgs/rejected-links";
import { releaseRunbookJobsBeforeDelete } from "@/lib/runbook/research-release";

import {
  RELATIONSHIP_GOAL_ENUM,
  RELATIONSHIP_GOAL_STATUS_ENUM,
} from "@/lib/relationship-goals";

/** Both count only from the form, and are ignored otherwise: `scope` of a new job, which brings a removed one back as it was, and `isUnchanged` of a stored one. */
const jobSchema = employmentInputSchema.extend({
  scope: z.enum(["shared", "local_only"]).optional().catch(undefined),
  isUnchanged: z.literal(true).optional().catch(undefined),
});

const updateContactSchema = z.object({
  name: z.string().min(1).optional(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  headline: z.string().optional().nullable(),
  orgId: z.string().optional().nullable(),
  company: z.string().optional().nullable(),
  title: z.string().optional(),
  profileUrl: z.string().optional(),
  avatarUrl: z.string().optional(),
  email: z.string().email().optional().or(z.literal("")),
  phone: z.string().optional(),
  bio: z.string().optional().nullable(),
  location: z.string().optional().nullable(),
  website: z.string().optional().nullable(),
  photoUrl: z.string().optional(),
  tags: z.string().optional(),
  funnelStage: z
    .enum(["prospect", "engaged", "qualified", "opportunity", "customer", "advocate"])
    .optional(),
  relationshipGoal: z.enum(RELATIONSHIP_GOAL_ENUM).optional().nullable(),
  relationshipGoalStatus: z.enum(RELATIONSHIP_GOAL_STATUS_ENUM).optional().nullable(),
  score: z.number().int().min(0).optional(),
  isSelf: z.boolean().optional(),
  channels: z.array(channelInputSchema).optional(),
  employments: z.array(jobSchema).optional(),
  /** Sent by the form: a person's hand brings a rejected company back (#747). */
  updatedVia: z.literal("manual").optional().catch(undefined),
});

/** The contact's page asks with `rejectedCompanies=true` and gets, too, what it shows of the rejected companies. Without the parameter the answer has none of them. */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const contact = getContactById(id);
  if (!contact) {
    return NextResponse.json({ error: "Contact not found" }, { status: 404 });
  }
  const isAsked = new URL(req.url).searchParams.get("rejectedCompanies") === "true";
  return NextResponse.json(isAsked ? { ...contact, rejectedCompanies: listRejectedForPage(id) } : contact);
}

async function updateContactHandler(
  req: NextRequest,
  id: string,
): Promise<NextResponse> {
  let isByHand = false;
  try {
    const body = await req.json();
    const deprecatedError = getDeprecatedPlatformFieldsError(body);
    if (deprecatedError) {
      return NextResponse.json({ error: deprecatedError }, { status: 400 });
    }

    const birthError = getImmutableBirthFieldsError(body);
    if (birthError) {
      return NextResponse.json({ error: birthError }, { status: 400 });
    }

    const identityError = getUnsupportedIdentityFieldsError(body);
    if (identityError) {
      return NextResponse.json({ error: identityError }, { status: 400 });
    }

    const { orgId, company, employments, updatedVia, ...data } = updateContactSchema.parse(body);
    isByHand = updatedVia === "manual";

    const resolvedCompany = resolveContactCompanyFields({ orgId, company });
    if ("error" in resolvedCompany) {
      return NextResponse.json({ error: resolvedCompany.error }, { status: 400 });
    }

    const updates: Record<string, unknown> = { ...data };
    if (employments !== undefined) {
      updates.employments = employments.map(({ scope, isUnchanged, ...job }) => {
        if (!isByHand) return job;
        if (!job.id) return { ...job, scope, isExact: true };
        // The company in the form can be an old one. A job that is gone goes on with it, and is refused.
        return isUnchanged && getContactEmploymentById(job.id)?.contactId === id ? { id: job.id } : job;
      });
    }
    if (resolvedCompany.touched) {
      updates.company = resolvedCompany.company;
      updates.orgId = resolvedCompany.orgId;
    }

    const result = updateContactWithProfile(id, updates, isByHand ? "manual:update_contact" : "api:update_contact", {
      isByHand,
    });

    if (!result) {
      return NextResponse.json({ error: "Contact not found" }, { status: 404 });
    }
    const { contact, notStored } = result;
    return NextResponse.json(notStored.length > 0 ? { ...contact, notStored } : contact);
  } catch (error) {
    if (error instanceof ChannelWriteError || error instanceof ContactGoalStatusError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (isByHand && error instanceof EmploymentGoneError) {
      return NextResponse.json({ error: "a role in this form was deleted or moved to another contact. Nothing was saved. Reload the page and try again." }, { status: 400 });
    }
    if (error instanceof EmploymentWriteError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: error.errors }, { status: 400 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return updateContactHandler(req, id);
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return updateContactHandler(req, id);
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    await releaseRunbookJobsBeforeDelete(id);
    const deleted = deleteContact(id);
    if (!deleted) {
      return NextResponse.json({ error: "Contact not found" }, { status: 404 });
    }
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to delete contact";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
