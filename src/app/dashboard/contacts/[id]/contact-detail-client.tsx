"use client";

import { useEffect, useState, useRef, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { ContactForm } from "@/components/contact-form";
import { AddTaskDialog } from "@/components/add-task-dialog";
import { FunnelStageBadge } from "@/components/funnel-stage-badge";
import { RelationshipGoalSelector } from "@/components/relationship-goal-badge";
import type { RelationshipGoal, RelationshipGoalStatus } from "@/lib/relationship-goals";
import { PriorityBadge } from "@/components/priority-badge";
import { EnrichmentScoreBadge } from "@/components/enrichment-score-badge";
import { IdentitiesSection } from "@/components/identities-section";
import { ContactChannelsSection } from "@/components/contact-channels-section";
import {
  ArrowLeft,
  Trash2,
  Save,
  CheckCircle2,
  Circle,
  Archive,
  RotateCcw,
  Sparkles,
  Pencil,
} from "lucide-react";
import Link from "next/link";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { isContactArchived } from "@/lib/db/contact-archive";
import type { ContactWithIdentities, Task } from "@/lib/db/types";
import type { ContactExploreCard } from "@/lib/db/queries/contact-explore";
import { draftsToSend, initialDrafts, type DraftContactEmployment } from "@/lib/contact-employment-draft";
import { useLinkAgain } from "@/hooks/use-link-again";
import { ContactExploreCardView } from "@/components/contact-explore-card";
import { ContactTimelineTab } from "@/components/contact-timeline-tab";
import { ContactAvatarUpload } from "@/components/contact-avatar-upload";
import { ContactRelationshipSection } from "@/components/contact-relationship-section";
import { ContactSourceLine } from "@/components/contact-source-line";
import { ContactProfileSection } from "@/components/contact-profile-section";
import { ContactRejectedCompanies } from "@/components/contact-rejected-companies";
import { ContactEventsSection } from "@/components/contact-events-section";
import type { ContactEvent } from "@/lib/db/queries/events";
import { AgentProfileView } from "@/components/agent-profile-view";
import { SnowballDialog } from "@/components/snowball-dialog";
import { contactSnowballSeed } from "@/components/snowball-dialog-config";
import { formatWebsiteLabel, hrefForWebsite, isRedundantHeadline } from "@/lib/contact-detail-format";
import type { ArppPersonDocument } from "@/lib/arpp/types";
import { shouldRunWebResearch } from "@/lib/contacts/web-research-router";
import { PRIVATE_SEARCH_TEXT } from "@/lib/privacy/private-search-text";
import { EnrichContactButton } from "./enrich-contact-button";
import { EnrichIdentitiesPrompt } from "./enrich-identities-prompt";
import type { RejectedOnPage } from "@/lib/orgs/rejected-links";
import { isGatewayError } from "@/lib/is-signals-there";
import { addLateNotice, settleLateNotices, startSave } from "@/lib/late-notices";
import { NAME_MISSING, SIGNALS_UNREACHABLE, saveErrorMessage, withoutOldRows } from "@/lib/save-error-message";

const platformLabels: Record<string, string> = {
  x: "X / Twitter",
  linkedin: "LinkedIn",
  gmail: "Gmail",
  substack: "Substack",
};

interface ContactDetailClientProps {
  contact: ContactWithIdentities;
  tasks: Task[];
  explore: ContactExploreCard;
  createdTemplateName?: string | null;
  createdWorkflowRunHref?: string | null;
  profilePipelineTemplateId?: string | null;
  agentProfile?: ArppPersonDocument;
  contactEvents?: { events: ContactEvent[]; total: number };
  privateJobIds?: string[];
  rejectedCompanies?: RejectedOnPage[];
  /** The latest research run, when it reported a web search with the contact's own number or address (#743). */
  privateSearchRunHref?: string | null;
}

const NO_COMPANIES: RejectedOnPage[] = [];

function MetaLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary hover:underline"
    >
      {children}
    </a>
  );
}

export function ContactDetailClient({
  contact,
  tasks,
  explore,
  createdTemplateName,
  createdWorkflowRunHref,
  profilePipelineTemplateId = null,
  agentProfile,
  contactEvents,
  privateJobIds,
  rejectedCompanies = NO_COMPANIES,
  privateSearchRunHref = null,
}: ContactDetailClientProps) {
  const router = useRouter();
  const [tab, setTab] = useState("details");
  const [editOpen, setEditOpen] = useState(false);
  const [snowballOpen, setSnowballOpen] = useState(false);
  /**
   * Whether a save of this contact is running. Opening or closing the form must not reset it: a second
   * save sent before the first has ended can be overwritten by it.
   */
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [notStoredFields, setNotStoredFields] = useState<string[]>([]);
  const [selfSaving, setSelfSaving] = useState(false);
  const linkAgain = useLinkAgain(contact.id);
  const formChanges = useRef<Record<string, string>>({});
  const employmentsData = useRef<DraftContactEmployment[] | null>(null);
  /** The stored roles as the open form knows them: those it opened with, or those of its last save. None when nobody knows what is stored. */
  const knownRoles = useRef<DraftContactEmployment[]>([]);
  /** The contact of the page at the last save that stored roles, or may have. Until the page has a newer one, a form that opens on it knows no role. */
  const outdated = useRef<ContactWithIdentities | null>(null);
  /** Changes whenever the form opens or closes, so a save can tell its own form from a later one. */
  const formNumber = useRef(0);
  /** What the roles in the form still need. */
  const missingInRoles = useRef("");

  // The page can go with its form open. Then nobody sees what the form says.
  useEffect(() => () => {
    formNumber.current += 1;
  }, []);

  async function handleToggleSelf(nextValue: boolean) {
    setSelfSaving(true);
    try {
      const res = await fetch(`/api/contacts/${contact.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isSelf: nextValue }),
      });
      if (res.ok) {
        router.refresh();
      }
    } finally {
      setSelfSaving(false);
    }
  }

  /** The form opens on the stored values, so nothing typed earlier may be left to send. */
  function handleEditOpenChange(open: boolean) {
    formNumber.current += 1;
    setEditOpen(open);
    formChanges.current = {};
    employmentsData.current = null;
    knownRoles.current = contact === outdated.current ? [] : initialDrafts(contact);
    missingInRoles.current = "";
    setNotStoredFields([]);
    setSaveError(null);
    linkAgain.clear();
  }

  /** Opens the form with the jobs as they are stored now: saving it replaces them all. */
  async function handleLinkAgain(rejected: RejectedOnPage) {
    const openedForm = formNumber.current;
    const found = await linkAgain.read(rejected, () => formNumber.current === openedForm);
    if (!found) return;
    handleEditOpenChange(true);
    linkAgain.show(found);
    knownRoles.current = initialDrafts(found.contact);
    employmentsData.current = initialDrafts(found.contact, found.company);
  }

  async function handleSave() {
    const data = formChanges.current;
    const employments = employmentsData.current;
    const hasEmploymentChanges = employments !== null;
    if (Object.keys(data).length === 0 && !hasEmploymentChanges) return;
    // Only a name that was changed is in there.
    const missing = [data.name === "" ? NAME_MISSING : "", missingInRoles.current].filter(Boolean).join(" ");
    if (missing) {
      setSaveError(missing);
      return;
    }

    // Once the form was closed, the answer to this save must leave the next one alone.
    const savedForm = formNumber.current;
    const isStillOpen = () => formNumber.current === savedForm;
    const save = startSave(`changes to ${contact.id}`, [...Object.keys(data), ...(hasEmploymentChanges ? ["employments"] : [])]);
    const say = (text: string, missing = save.fields) => {
      if (isStillOpen()) setSaveError(text);
      else addLateNotice({ about: `Changes to ${contact.name}`, text, save: { ...save, fields: missing } });
    };
    let outcome: "stored" | "refused" | "unclear" = "unclear";
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(`/api/contacts/${contact.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...data,
          ...(hasEmploymentChanges ? { employments: draftsToSend(employments, knownRoles.current), updatedVia: "manual" } : {}),
        }),
      });
      if (isGatewayError(res.status)) throw new Error("No answer from Signals");
      if (res.ok) {
        const saved = (await res.json()) as { notStored?: { field: string }[] };
        outcome = "stored";
        const notStored = new Set(saved.notStored?.map(({ field }) => field));
        settleLateNotices({ ...save, fields: save.fields.filter((field) => !notStored.has(field)) });
        if (!isStillOpen()) {
          // The page behind the form has to follow. The notes under the fields are gone with the form.
          if (notStored.size > 0) say(`Not saved: ${[...notStored].join(", ")}. This contact has no account to keep it on. Add one under Identities & Channels.`, [...notStored]);
        } else if (notStored.size > 0) {
          // The rest is saved. Stay open, holding only what is not, or was typed since.
          formChanges.current = Object.fromEntries(
            Object.entries(formChanges.current).filter(
              ([field, value]) => notStored.has(field) || value !== data[field],
            ),
          );
          if (employmentsData.current === employments) employmentsData.current = null;
          // The company is linked again.
          if (hasEmploymentChanges) linkAgain.clear();
          setNotStoredFields([...notStored]);
        } else {
          handleEditOpenChange(false);
        }
        router.refresh();
      } else {
        if (res.status < 500) outcome = "refused";
        say(saveErrorMessage(await res.json().catch(() => null)));
      }
    } catch {
      say(SIGNALS_UNREACHABLE);
    } finally {
      if (hasEmploymentChanges && outcome !== "refused") {
        outdated.current = contact;
        if (isStillOpen()) knownRoles.current = outcome === "stored" ? employments : [];
      }
      setSaving(false);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/contacts/${contact.id}`, { method: "DELETE" });
      if (res.ok) {
        router.push("/dashboard/contacts");
        router.refresh();
      } else {
        const body = await res.json().catch(() => null);
        setDeleteError(body?.error ?? "Failed to delete contact. Please try again.");
      }
    } finally {
      setDeleting(false);
    }
  }

  async function handleToggleTask(task: Task) {
    const newStatus = task.status === "done" ? "todo" : "done";
    await fetch(`/api/tasks/${task.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: newStatus }),
    });
    router.refresh();
  }

  async function handleDeleteTask(taskId: string) {
    await fetch(`/api/tasks/${taskId}`, { method: "DELETE" });
    router.refresh();
  }

  let tags: string[] = [];
  if (contact.tags) {
    try { tags = JSON.parse(contact.tags); } catch { /* malformed JSON, ignore */ }
  }

  const [restoring, setRestoring] = useState(false);
  let contactArchived = false;
  let archiveReason = "";
  let archivedAt: number | null = null;
  try {
    const meta = JSON.parse(contact.metadata ?? "{}");
    contactArchived = meta.archived === 1;
    archiveReason = meta.archiveReason ?? "";
    archivedAt = meta.archivedAt ?? null;
  } catch { /* ignore */ }

  async function handleRestore() {
    setRestoring(true);
    const res = await fetch(`/api/contacts/${contact.id}/restore`, { method: "POST" });
    if (res.ok) {
      router.refresh();
    }
    setRestoring(false);
  }

  async function handleRelationshipGoalChange(
    goal: RelationshipGoal | null,
    status: RelationshipGoalStatus
  ) {
    await fetch(`/api/contacts/${contact.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        relationshipGoal: goal,
        relationshipGoalStatus: goal ? status : null,
      }),
    });
    router.refresh();
  }

  const primaryIdentity =
    contact.identities.find((id) => id.isPrimary) ?? contact.identities[0];
  const openTaskCount = tasks.filter((task) => task.status !== "done").length;
  const needsWebResearch = shouldRunWebResearch(contact, agentProfile);
  const canEnrich =
    !contactArchived &&
    !contact.isSelf &&
    (needsWebResearch || Boolean(profilePipelineTemplateId));
  const thinProfile = contact.enrichmentScore < 60 && !contact.isSelf;
  const showHeadline = !isRedundantHeadline(contact.headline, contact.title, contact.company);
  const metaItems: { key: string; node: ReactNode }[] = [];
  if (contact.location) metaItems.push({ key: "location", node: contact.location });
  if (contact.email) metaItems.push({ key: "email", node: contact.email });
  if (contact.phone) metaItems.push({ key: "phone", node: contact.phone });
  if (primaryIdentity) {
    metaItems.push({
      key: "platform",
      node: platformLabels[primaryIdentity.platform] ?? primaryIdentity.platform,
    });
  }
  if (contact.website) {
    metaItems.push({
      key: "website",
      node: (
        <MetaLink href={hrefForWebsite(contact.website)}>
          {formatWebsiteLabel(contact.website)}
        </MetaLink>
      ),
    });
  }
  if (contact.profileUrl) {
    metaItems.push({
      key: "profile",
      node: <MetaLink href={contact.profileUrl}>View profile</MetaLink>,
    });
  }
  const identityDetails = [
    showHeadline && contact.headline ? (
      <p key="headline" className="text-sm text-muted-foreground">
        {contact.headline}
      </p>
    ) : null,
    contact.bio ? (
      <p key="bio" className="max-w-2xl text-sm">
        {contact.bio}
      </p>
    ) : null,
    thinProfile ? (
      <p key="thin" className="text-sm text-muted-foreground">
        This profile is still thin. Enrich to pull public details.
      </p>
    ) : null,
    metaItems.length > 0 ? (
      <p key="meta" className="flex flex-wrap text-sm text-muted-foreground">
        {metaItems.map((item) => (
          <span key={item.key} className="after:mx-1.5 after:content-['·'] last:after:hidden">
            {item.node}
          </span>
        ))}
      </p>
    ) : null,
    tags.length > 0 ? (
      <div key="tags" className="flex flex-wrap gap-1">
        {tags.map((tag) => (
          <Badge key={tag} variant="secondary">
            {tag}
          </Badge>
        ))}
      </div>
    ) : null,
  ].filter(Boolean);

  return (
    <div className="space-y-6">
      {contactArchived && (
        <Card className="border-destructive/50 bg-destructive/5">
          <CardContent className="flex items-center justify-between py-3">
            <div className="flex items-center gap-3">
              <Archive className="h-4 w-4 text-destructive" />
              <div>
                <p className="text-sm font-medium">This contact is archived</p>
                {archiveReason && (
                  <p className="text-xs text-muted-foreground">{archiveReason}</p>
                )}
                {archivedAt && (
                  <p className="text-xs text-muted-foreground">
                    Archived {new Date(archivedAt * 1000).toLocaleDateString()}
                  </p>
                )}
              </div>
            </div>
            <Button variant="outline" size="sm" onClick={handleRestore} disabled={restoring}>
              <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
              Restore
            </Button>
          </CardContent>
        </Card>
      )}

      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="flex min-w-0 flex-1 basis-64 items-start gap-2">
          <Link href="/dashboard/contacts" className="-ml-2 mt-1 shrink-0">
            <Button variant="ghost" size="icon">
              <ArrowLeft className="h-4 w-4" />
            </Button>
          </Link>
          <div className="flex min-w-0 flex-1 items-center gap-4">
            <ContactAvatarUpload
              contactId={contact.id}
              currentAvatarUrl={contact.resolvedAvatarUrl ?? contact.avatarUrl}
              name={contact.name}
              firstName={contact.firstName}
              lastName={contact.lastName}
              size="md"
            />
            <div className="min-w-0 flex-1 space-y-2">
              <div>
                <h1 className="text-heading-1 truncate">{contact.name}</h1>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  {contact.currentEmployment ? (
                    <span className="text-muted-foreground">
                      <Link
                        href={`/dashboard/organizations/${contact.currentEmployment.orgId}`}
                        className="text-primary hover:underline"
                      >
                        {contact.currentEmployment.orgName}
                      </Link>
                      {contact.currentEmployment.title ? ` · ${contact.currentEmployment.title}` : ""}
                    </span>
                  ) : (contact.company || contact.title) ? (
                    <span className="text-muted-foreground">
                      {[contact.company, contact.title].filter(Boolean).join(" · ")}
                    </span>
                  ) : null}
                  <FunnelStageBadge stage={contact.funnelStage} />
                  <RelationshipGoalSelector
                    goal={contact.relationshipGoal}
                    status={contact.relationshipGoalStatus}
                    onSelect={handleRelationshipGoalChange}
                    disabled={contactArchived}
                  />
                  <EnrichmentScoreBadge score={contact.enrichmentScore} />
                </div>
                {contact.createdSource ? (
                  <ContactSourceLine
                    createdSource={contact.createdSource}
                    createdSourceDetail={contact.createdSourceDetail}
                    createdWorkflowRunId={contact.createdWorkflowRunId}
                    createdAt={contact.createdAt}
                    createdTemplateName={createdTemplateName}
                    runHref={createdWorkflowRunHref}
                    compact
                  />
                ) : null}
              </div>
              {identityDetails.length > 0 ? identityDetails : null}
            </div>
          </div>
        </div>
        <div
          role="group"
          aria-label="Contact actions"
          className="flex w-full min-w-0 flex-wrap items-center gap-3 sm:w-auto sm:shrink-0"
        >
          {!contactArchived ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <div className="flex items-center gap-2">
                    <Label htmlFor="contact-is-self" className="text-xs text-muted-foreground">
                      This is me
                    </Label>
                    <Switch
                      id="contact-is-self"
                      checked={contact.isSelf}
                      disabled={selfSaving}
                      onCheckedChange={(checked) => void handleToggleSelf(checked)}
                    />
                  </div>
                </TooltipTrigger>
                <TooltipContent>
                  Marks this contact as you. Any previous self contact is cleared.
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : null}
          {!contactArchived ? (
            <Button variant="outline" size="sm" onClick={() => handleEditOpenChange(true)}>
              <Pencil className="h-3.5 w-3.5" />
              Edit
            </Button>
          ) : null}
          {!contactArchived ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setSnowballOpen(true)}
            >
              <Sparkles className="h-3.5 w-3.5 text-primary" />
              Snowball Network
            </Button>
          ) : null}
          {canEnrich ? (
            <EnrichContactButton
              contactId={contact.id}
              needsWebResearch={needsWebResearch}
              profilePipelineTemplateId={profilePipelineTemplateId}
            />
          ) : null}
        </div>
      </div>

      {privateSearchRunHref ? (
        <p className="text-sm text-warning">
          {PRIVATE_SEARCH_TEXT}.{" "}
          <Link className="font-medium underline underline-offset-2" href={privateSearchRunHref}>
            Open the run
          </Link>
        </p>
      ) : null}

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList
          className="max-w-full justify-start overflow-x-auto"
          // Chrome leaves a partly visible focused tab clipped; reveal it for keyboard users.
          onFocus={(event) => {
            if (event.target.getAttribute("role") === "tab") {
              event.target.scrollIntoView({ block: "nearest", inline: "nearest" });
            }
          }}
        >
          <TabsTrigger value="details">Details</TabsTrigger>
          <TabsTrigger value="identities">
            Identities &amp; Channels ({contact.channels.length + contact.identities.length})
          </TabsTrigger>
          <TabsTrigger value="tasks">Tasks ({tasks.length})</TabsTrigger>
          <TabsTrigger value="activity">Activity</TabsTrigger>
          <TabsTrigger value="audience">Audience</TabsTrigger>
        </TabsList>

        <TabsContent value="details" className="space-y-4">
          <ContactRelationshipSection
            contactId={contact.id}
            isSelf={contact.isSelf}
            openTaskCount={openTaskCount}
            onOpenTasks={() => setTab("tasks")}
          />
          <ContactProfileSection
            contact={contact}
            privateJobIds={privateJobIds}
            onEdit={() => handleEditOpenChange(true)}
          />
          <ContactRejectedCompanies
            contactName={contact.name}
            companies={rejectedCompanies}
            error={linkAgain.error}
            isBusy={saving || linkAgain.isReading}
            onLinkAgain={contactArchived ? undefined : (company) => void handleLinkAgain(company)}
          />
          {contactEvents ? <ContactEventsSection events={contactEvents.events} total={contactEvents.total} /> : null}
          {agentProfile ? <AgentProfileView profile={agentProfile} /> : null}
        </TabsContent>

        <TabsContent value="identities" className="space-y-8">
          <ContactChannelsSection contactId={contact.id} contactName={contact.name} channels={contact.channels} />
          <IdentitiesSection
            contactId={contact.id}
            identities={contact.identities}
            contactName={contact.name}
            title="Platform identities"
            description="Accounts on social and content platforms."
            emptyAction={
              canEnrich ? (
                <EnrichIdentitiesPrompt
                  contactId={contact.id}
                  contactName={contact.name}
                  email={contact.email}
                  needsWebResearch={needsWebResearch}
                  profilePipelineTemplateId={profilePipelineTemplateId}
                />
              ) : null
            }
          />
        </TabsContent>

        <TabsContent value="tasks" className="space-y-4">
          <div className="flex justify-between items-center">
            <h3 className="text-lg font-semibold">Tasks</h3>
            <AddTaskDialog relatedContactId={contact.id} />
          </div>

          {tasks.length === 0 ? (
            <Card>
              <CardContent className="pt-6">
                <p className="text-sm text-muted-foreground text-center">
                  No tasks for this contact yet.
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-2">
              {tasks.map((task) => (
                <Card key={task.id}>
                  <CardContent className="flex items-center justify-between py-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <button onClick={() => handleToggleTask(task)}>
                        {task.status === "done" ? (
                          <CheckCircle2 className="h-5 w-5 text-success" />
                        ) : (
                          <Circle className="h-5 w-5 text-muted-foreground" />
                        )}
                      </button>
                      <div className="min-w-0">
                        <p
                          className={`text-sm font-medium truncate ${
                            task.status === "done" ? "line-through text-muted-foreground" : ""
                          }`}
                        >
                          {task.title}
                        </p>
                        {task.description && (
                          <p className="text-xs text-muted-foreground truncate">
                            {task.description}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <PriorityBadge priority={task.priority} />
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => handleDeleteTask(task.id)}
                      >
                        <Trash2 className="h-4 w-4 text-muted-foreground" />
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>

        <TabsContent value="activity" className="space-y-4">
          <ContactTimelineTab contactId={contact.id} />
        </TabsContent>

        <TabsContent value="audience" className="space-y-4">
          <ContactExploreCardView
            contactId={contact.id}
            explore={explore}
            showIdentityHeader={false}
            archived={isContactArchived(contact.metadata)}
          />
        </TabsContent>
      </Tabs>

      <Sheet open={editOpen} onOpenChange={handleEditOpenChange}>
        <SheetContent className="sm:max-w-xl overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Edit contact</SheetTitle>
            <SheetDescription>
              Update name, role, and profile fields for {contact.name}. Email, phone and
              messaging live under Identities &amp; Channels.
            </SheetDescription>
          </SheetHeader>
          <div className="px-4">
            <ContactForm
              defaultValues={linkAgain.linking?.contact ?? contact}
              linkAgain={linkAgain.linking?.company}
              onChange={(partial) => {
                formChanges.current = { ...formChanges.current, ...partial };
              }}
              onEmploymentsChange={(employments, missing) => {
                employmentsData.current = employments;
                setSaveError(withoutOldRows(missingInRoles.current, missing));
                missingInRoles.current = missing;
              }}
              notStoredFields={notStoredFields}
            />
          </div>
          {notStoredFields.length > 0 ? (
            <p role="alert" className="px-4 text-sm text-destructive">
              Not saved: {notStoredFields.join(", ")}. See the note under each field.
            </p>
          ) : null}
          {deleteError && (
            <p className="px-4 text-sm text-destructive">{deleteError}</p>
          )}
          {saveError ? (
            <p role="alert" className="mt-auto px-4 text-sm text-destructive">
              {saveError}
            </p>
          ) : null}
          <SheetFooter
            // The footer sits at the bottom of a tall window; the message above it goes there too.
            className={`flex-row justify-between sm:justify-between ${saveError ? "mt-0" : ""}`}
          >
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="destructive" disabled={deleting}>
                  <Trash2 className="mr-2 h-4 w-4" />
                  {deleting ? "Deleting..." : "Delete"}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete contact?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This will permanently delete {contact.name} and all associated
                    tasks. This action cannot be undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={handleDelete}>
                    Delete
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            <Button onClick={handleSave} disabled={saving}>
              <Save className="mr-2 h-4 w-4" />
              {saving ? "Saving..." : "Save changes"}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <SnowballDialog
        open={snowballOpen}
        onClose={() => setSnowballOpen(false)}
        seedType="contact_id"
        seedValue={contactSnowballSeed(contact)}
        entityName={contact.name}
      />
    </div>
  );
}
