import { notFound } from "next/navigation";
import { isSharedEmployment } from "@/lib/db/queries/contact-employments";
import { getContactById } from "@/lib/db/queries/contacts";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { getTasksByContact } from "@/lib/db/queries/tasks";
import { getSystemTemplateByName, getTemplate } from "@/lib/db/queries/workflow-templates";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { CONTACT_PROFILE_PIPELINE_TEMPLATE_NAME } from "@/lib/db/seed-templates";
import { loadAndProjectContactToArpp } from "@/lib/arpp/load";
import { listContactEvents } from "@/lib/db/queries/events";
import { listRejectedForPage } from "@/lib/orgs/rejected-links";
import { getContactWebResearchState } from "@/lib/contacts/web-research-state";
import { ContactDetailClient } from "./contact-detail-client";

export default async function ContactDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const contact = getContactById(id);

  if (!contact) {
    notFound();
  }

  const tasks = getTasksByContact(id);
  const explore = getContactExploreCard(id);
  if (!explore) {
    notFound();
  }

  const createdTemplateName = contact.createdTemplateId
    ? getTemplate(contact.createdTemplateId)?.name ?? null
    : null;
  const runHref =
    contact.createdWorkflowRunId && getWorkflowRun(contact.createdWorkflowRunId)
      ? `/dashboard/workflows/${contact.createdWorkflowRunId}`
      : null;
  const profilePipelineTemplate = getSystemTemplateByName(CONTACT_PROFILE_PIPELINE_TEMPLATE_NAME);
  const agentProfile = loadAndProjectContactToArpp(id, { visibility: "internal" });
  const contactEvents = listContactEvents(id, { includeLocalOnly: true });
  const research = getContactWebResearchState(id);

  return (
    <ContactDetailClient
      contact={contact}
      privateJobIds={contact.employments.flatMap((job) => (isSharedEmployment(job) ? [] : [job.id]))}
      rejectedCompanies={listRejectedForPage(id)}
      tasks={tasks}
      explore={explore}
      createdTemplateName={createdTemplateName}
      createdWorkflowRunHref={runHref}
      profilePipelineTemplateId={profilePipelineTemplate?.id ?? null}
      agentProfile={agentProfile}
      contactEvents={contactEvents}
      privateSearchRunHref={research.hasPrivateSearch ? `/dashboard/workflows/${research.workflowRunId}` : null}
    />
  );
}
