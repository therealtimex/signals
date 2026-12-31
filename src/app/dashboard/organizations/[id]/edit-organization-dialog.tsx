"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { isGatewayError, isSignalsThere } from "@/lib/is-signals-there";
import { addLateNotice, settleLateNotices, startSave } from "@/lib/late-notices";
import { normalizeOrgDomain } from "@/lib/orgs/domain";
import { ORG_FORM_FIELDS, noteUnanswered, openOrgForm, readOrgFormChanges, takeStored, toOrgFormText, type OrgFormChanges, type OrgFormField } from "@/lib/orgs/org-form";
import { SAVE_UNANSWERED, refusalSentence } from "@/lib/save-error-message";
import type { OrgDTO } from "@/lib/serializers/org";

const orgTypes = ["company", "fund", "team", "community", "other"] as const;
const companySizes = [
  "1-10",
  "11-50",
  "51-200",
  "201-500",
  "501-1000",
  "1001-5000",
  "5001-10000",
  "10001+",
] as const;
const accountStages = [
  "prospect",
  "engaged",
  "qualified",
  "opportunity",
  "customer",
  "advocate",
] as const;

const capitalize = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/** What the route answers when it saved nothing. */
type OrgRefusal = { error?: string; code?: string; details?: { stored?: Partial<OrgDTO>; ownerName?: string; keptOrg?: { id: string; name: string } } };

/** A stored value as the form shows it. */
function toShownText(org: OrgDTO, field: OrgFormField): string {
  if (field === "ownerContactId") return org.owner?.name ?? "";
  if (field === "tags") return toOrgFormText(org, field);
  const value = org[field] ?? "";
  if (field === "companySize") return value && `${value} employees`;
  return value && (field === "orgType" || field === "accountStage") ? capitalize(value) : value;
}

/** Under a field for which another value is stored than the form knew. */
function StoredNow({ id, name, text, onUse }: { id: string; name: string; text: string; onUse: () => void }) {
  return (
    <div className="grid justify-items-start gap-1 text-sm">
      <p id={id} className="whitespace-pre-wrap wrap-anywhere text-destructive">Stored now: {text || "nothing"}</p>
      <Button type="button" variant="outline" size="xs" aria-label={`Use the stored value for ${name}`} onClick={onUse}>Use the stored value</Button>
    </div>
  );
}

export function EditOrganizationDialog({
  org,
  selfContact,
  open,
  onOpenChange,
  saving,
  onSavingChange,
  onSaved,
  unanswered,
  onUnanswered,
}: {
  org: OrgDTO;
  selfContact: { id: string; name: string } | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** While a save is under way the form is locked, and stays the same one when it is closed and opened. */
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  onSaved: (org: OrgDTO) => void;
  /** The last save when it got no answer, also of an earlier form, while the page doesn't show what became of it. */
  unanswered: OrgFormChanges | null;
  onUnanswered: (save: OrgFormChanges) => void;
}) {
  const router = useRouter();
  /** The company as this form knows it: as it was when the form opened, and the values that a refusal named since. */
  const [known, setKnown] = useState(org);
  const [form, setForm] = useState(() => openOrgForm(org, unanswered));
  /** Whether to say that a save of an earlier form got no answer. */
  const [hasEarlier, setHasEarlier] = useState(unanswered !== null);
  /** The fields for which a refusal named another stored value. */
  const [conflicts, setConflicts] = useState<OrgFormField[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [keptOrg, setKeptOrg] = useState<{ id: string; name: string } | null>(null);
  /** The answer to a save can come while the form is closed, or with its page gone. */
  const isShown = useRef(false);
  const isOnPage = useRef(false);
  useEffect(() => {
    isOnPage.current = true;
    return () => {
      isOnPage.current = false;
    };
  }, []);
  useEffect(() => {
    isShown.current = open;
    return () => {
      isShown.current = false;
    };
  }, [open]);

  function refuse(body: OrgRefusal | null): string {
    const { stored, keptOrg: kept } = body?.details ?? {};
    // The page behind the form is as old as the form.
    if (stored || body?.code === "MERGED_MEANWHILE") router.refresh();
    if (kept) setKeptOrg(kept);
    if (!stored) return refusalSentence(body, "Could not update this company.");
    const fields = Object.keys(stored) as OrgFormField[];
    const { ownerContactId, ownerName } = { ...stored, ...body?.details };
    const owner = ownerContactId && ownerName ? { contactId: ownerContactId, name: ownerName } : null;
    setKnown((before) => ({ ...before, ...stored, ...(ownerContactId === undefined ? {} : { owner }) }));
    setForm((before) => takeStored(before, stored));
    setConflicts((before) => [...new Set([...before, ...fields])]);
    return `Nothing was saved. Another value is stored now for: ${fields.map((field) => ORG_FORM_FIELDS[field]).join(", ")}.`;
  }

  async function save() {
    if (saving) return;
    const changes = readOrgFormChanges(form, known);
    if (!changes) {
      onOpenChange(false);
      return;
    }
    const domainResult = changes.patch.domain ? normalizeOrgDomain(form.texts.domain) : null;
    if (domainResult && !domainResult.ok) {
      setError(domainResult.message);
      return;
    }

    const attempt = startSave(`changes to ${org.id}`, Object.keys(changes.patch));
    const say = (text: string, inForm = "") => {
      if (isShown.current) setError(text + inForm);
      else addLateNotice({ about: `Changes to ${org.name}`, text, save: attempt });
    };
    onSavingChange(true);
    setError(null);
    setHasEarlier(false);
    setKeptOrg(null);
    try {
      const response = await fetch(`/api/orgs/${org.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...changes.patch, openedWith: changes.openedWith, updatedVia: "manual" }),
        // After that it counts as a save without an answer. Signals itself waits up to 10 seconds for a locked database.
        signal: AbortSignal.timeout(30_000),
      });
      if (isGatewayError(response.status)) throw new Error("No answer from Signals");
      if (!response.ok) {
        const body = await response.json().catch(() => null) as OrgRefusal | null;
        const text = refuse(body);
        // What the save before it did isn't known.
        say(form.unclear.size > 0 ? text.replace("Nothing was saved.", "This time nothing was saved.") : text, body?.code === "CHANGED_MEANWHILE" ? " Saving again replaces it with what is in the form." : "");
        return;
      }
      const saved = await response.json() as OrgDTO;
      settleLateNotices(attempt);
      onSaved(saved);
      if (isShown.current) onOpenChange(false);
      // While the save was under way the page can have got a newer company than this answer, or an older one.
      router.refresh();
    } catch {
      setForm((before) => noteUnanswered(before, changes));
      onUnanswered(changes);
      setConflicts([]);
      say(SAVE_UNANSWERED);
      // The person can be back on the page, which is another one then.
      if (!isOnPage.current && await isSignalsThere()) router.refresh();
    } finally {
      onSavingChange(false);
    }
  }

  const change = (field: OrgFormField, value: string) => setForm((before) => ({ ...before, texts: { ...before.texts, [field]: value } }));
  /** The owner that is stored can be somebody else than the person's own profile. */
  const owners = new Map([org.owner, known.owner].flatMap((owner) => (owner ? [[owner.contactId, owner.name] as const] : [])));
  if (selfContact) owners.set(selfContact.id, selfContact.name);
  const isAsked = (field: OrgFormField) => conflicts.includes(field) && form.texts[field] !== toOrgFormText(known, field);
  const marks = (field: OrgFormField, id: string) => (isAsked(field) ? { "aria-invalid": true, "aria-describedby": `${id}-stored` } : {});
  const storedNow = (field: OrgFormField, id: string) => isAsked(field) ? (
    <StoredNow
      id={`${id}-stored`}
      name={ORG_FORM_FIELDS[field]}
      text={toShownText(known, field)}
      onUse={() => {
        if (!conflicts.some((other) => other !== field && isAsked(other))) setError(null);
        change(field, toOrgFormText(known, field));
        document.getElementById(id)?.focus();
      }}
    />
  ) : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-1rem)] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edit company</DialogTitle>
          <DialogDescription>Keep the company profile accurate for people and agents.</DialogDescription>
        </DialogHeader>
        {hasEarlier ? <p className="text-sm text-destructive" role="alert">{SAVE_UNANSWERED}</p> : null}
        <fieldset disabled={saving} className="grid min-w-0 items-start gap-4 sm:grid-cols-2">
          <div className="grid gap-2 sm:col-span-2">
            <Label htmlFor="edit-company-name">Name</Label>
            <Input id="edit-company-name" {...marks("name", "edit-company-name")} value={form.texts.name} onChange={(event) => change("name", event.target.value)} />
            {storedNow("name", "edit-company-name")}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="edit-company-type">Type</Label>
            <Select value={form.texts.orgType} onValueChange={(value) => change("orgType", value)}>
              <SelectTrigger id="edit-company-type" {...marks("orgType", "edit-company-type")}><SelectValue /></SelectTrigger>
              <SelectContent>{orgTypes.map((type) => <SelectItem key={type} value={type}>{capitalize(type)}</SelectItem>)}</SelectContent>
            </Select>
            {storedNow("orgType", "edit-company-type")}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="edit-company-domain">Domain</Label>
            <Input id="edit-company-domain" {...marks("domain", "edit-company-domain")} value={form.texts.domain} onChange={(event) => change("domain", event.target.value)} placeholder="acme.com" />
            {storedNow("domain", "edit-company-domain")}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="edit-company-website">Website</Label>
            <Input id="edit-company-website" {...marks("website", "edit-company-website")} value={form.texts.website} onChange={(event) => change("website", event.target.value)} placeholder="https://acme.com" />
            {storedNow("website", "edit-company-website")}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="edit-company-location">Headquarters</Label>
            <Input id="edit-company-location" {...marks("location", "edit-company-location")} value={form.texts.location} onChange={(event) => change("location", event.target.value)} placeholder="San Francisco, CA" />
            {storedNow("location", "edit-company-location")}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="edit-company-industry">Industry</Label>
            <Input id="edit-company-industry" {...marks("industry", "edit-company-industry")} value={form.texts.industry} onChange={(event) => change("industry", event.target.value)} placeholder="Financial technology" />
            {storedNow("industry", "edit-company-industry")}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="edit-company-size">Company size</Label>
            <Select value={form.texts.companySize} onValueChange={(value) => change("companySize", value)}>
              <SelectTrigger id="edit-company-size" {...marks("companySize", "edit-company-size")}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Not set</SelectItem>
                {companySizes.map((size) => <SelectItem key={size} value={size}>{size} employees</SelectItem>)}
              </SelectContent>
            </Select>
            {storedNow("companySize", "edit-company-size")}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="edit-company-stage">Account stage</Label>
            <Select value={form.texts.accountStage} onValueChange={(value) => change("accountStage", value)}>
              <SelectTrigger id="edit-company-stage" {...marks("accountStage", "edit-company-stage")}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Not set</SelectItem>
                {accountStages.map((stage) => <SelectItem key={stage} value={stage}>{capitalize(stage)}</SelectItem>)}
              </SelectContent>
            </Select>
            {storedNow("accountStage", "edit-company-stage")}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="edit-company-owner">Owner</Label>
            <Select value={form.texts.ownerContactId} onValueChange={(value) => change("ownerContactId", value)}>
              <SelectTrigger id="edit-company-owner" {...marks("ownerContactId", "edit-company-owner")}><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Unassigned</SelectItem>
                {[...owners].map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
              </SelectContent>
            </Select>
            {storedNow("ownerContactId", "edit-company-owner")}
          </div>
          <div className="grid gap-2 sm:col-span-2">
            <Label htmlFor="edit-company-tags">Tags</Label>
            <Input id="edit-company-tags" value={form.texts.tags} onChange={(event) => change("tags", event.target.value)} placeholder="portfolio, fintech, partner" />
            <p className="text-xs text-muted-foreground">Separate tags with commas.</p>
          </div>
          <div className="grid gap-2 sm:col-span-2">
            <Label htmlFor="edit-company-logo">Logo URL</Label>
            <Input id="edit-company-logo" {...marks("avatarUrl", "edit-company-logo")} value={form.texts.avatarUrl} onChange={(event) => change("avatarUrl", event.target.value)} placeholder="https://…" />
            {storedNow("avatarUrl", "edit-company-logo")}
          </div>
          <div className="grid gap-2 sm:col-span-2">
            <Label htmlFor="edit-company-description">Description</Label>
            <Textarea id="edit-company-description" {...marks("description", "edit-company-description")} value={form.texts.description} onChange={(event) => change("description", event.target.value)} rows={4} />
            {storedNow("description", "edit-company-description")}
          </div>
        </fieldset>
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
            {keptOrg ? <>{" "}<Link href={`/dashboard/organizations/${keptOrg.id}`} className="font-medium underline">Open {keptOrg.name}</Link></> : null}
          </p>
        ) : null}
        <p role="status" className="sr-only">{saving ? "Saving the changes" : null}</p>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          {/* Not disabled while it saves, which would take the focus away. */}
          <Button onClick={save} disabled={!form.texts.name.trim()} aria-disabled={saving} className="aria-disabled:opacity-50">{saving ? "Saving…" : "Save changes"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
