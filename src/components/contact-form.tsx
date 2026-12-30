"use client";

import { useRef } from "react";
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
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import type { DraftContactIdentity } from "@/lib/contact-identity-draft";
import type { DraftContactChannel } from "@/lib/contact-channel-draft";
import type { DraftContactEmployment, LinkAgain } from "@/lib/contact-employment-draft";
import { OrgPicker } from "@/components/org-picker";
import { ContactIdentitiesInput } from "@/components/contact-identities-input";
import { ContactChannelsInput } from "@/components/contact-channels-input";
import { ContactEmploymentsInput } from "@/components/contact-employments-input";

const funnelStages = ["prospect", "engaged", "qualified", "opportunity", "customer", "advocate"];

interface ContactFormProps {
  defaultValues?: Partial<ContactDTO> & { orgId?: string };
  onChange: (data: Record<string, string>) => void;
  showIdentities?: boolean;
  /** `missing` says what a row still needs to be saved, or is empty. */
  onIdentitiesChange?: (identities: DraftContactIdentity[], missing: string) => void;
  /**
   * Renders the channels block. Omit it to leave channels out of the form entirely: the contact
   * detail page manages them per row under Identities & Channels (#534), and the legacy scalar
   * email/phone fields saved through rules that silently added or deleted channel rows.
   */
  onChannelsChange?: (channels: DraftContactChannel[]) => void;
  onEmploymentsChange?: (employments: DraftContactEmployment[], missing: string) => void;
  linkAgain?: LinkAgain;
  /** Profile fields the last save could not store, because the contact has no account (#754). */
  notStoredFields?: string[];
}

function notStoredId(field: string, notStoredFields: string[]) {
  return notStoredFields.includes(field) ? `${field}-not-stored` : undefined;
}

function NotStoredNote({ field, notStoredFields }: { field: string; notStoredFields: string[] }) {
  const id = notStoredId(field, notStoredFields);
  if (!id) return null;
  return (
    <p id={id} className="text-sm text-destructive">
      Not saved. This contact has no account to keep it on. Add one under Identities &amp; Channels.
    </p>
  );
}

const NO_FIELDS: string[] = [];

export function ContactForm({
  defaultValues,
  onChange,
  showIdentities = false,
  onIdentitiesChange,
  onChannelsChange,
  onEmploymentsChange,
  linkAgain,
  notStoredFields = NO_FIELDS,
}: ContactFormProps) {
  function handleChange(field: string, value: string) {
    onChange({ [field]: value });
  }

  /** Both names as they are in the form now, without the spaces around them. */
  const names = useRef({ firstName: defaultValues?.firstName?.trim() ?? "", lastName: defaultValues?.lastName?.trim() ?? "" });

  function handleNameChange(field: "firstName" | "lastName", value: string) {
    names.current = { ...names.current, [field]: value.trim() };
    const { firstName, lastName } = names.current;
    onChange({ [field]: names.current[field], name: [firstName, lastName].filter(Boolean).join(" ") });
  }

  return (
    <div className="grid gap-4">
      <div className="grid grid-cols-2 gap-4">
        <div className="grid gap-2">
          <Label htmlFor="firstName">First Name</Label>
          <Input
            id="firstName"
            defaultValue={defaultValues?.firstName ?? ""}
            onChange={(e) => handleNameChange("firstName", e.target.value)}
            placeholder="First name"
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="lastName">Last Name</Label>
          <Input
            id="lastName"
            defaultValue={defaultValues?.lastName ?? ""}
            onChange={(e) => handleNameChange("lastName", e.target.value)}
            placeholder="Last name"
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4">
        {onEmploymentsChange ? (
          <div className="col-span-2">
            <ContactEmploymentsInput
              defaultEmployments={defaultValues?.employments}
              defaultCompany={defaultValues?.company}
              defaultTitle={defaultValues?.title}
              defaultOrgId={defaultValues?.orgId}
              linkAgain={linkAgain}
              onChange={onEmploymentsChange}
            />
          </div>
        ) : (
          <>
            <OrgPicker
              id="organization"
              defaultOrgId={defaultValues?.orgId}
              defaultOrgName={defaultValues?.company ?? ""}
              onChange={(value) => {
                onChange({ orgId: value.orgId, company: value.company });
              }}
            />
            <div className="grid gap-2">
              <Label htmlFor="title">Title</Label>
              <Input
                id="title"
                defaultValue={defaultValues?.title ?? ""}
                onChange={(e) => handleChange("title", e.target.value)}
                placeholder="Job title"
              />
            </div>
          </>
        )}
      </div>

      <div className="grid gap-2">
        <Label htmlFor="headline">Headline</Label>
        <Input
          id="headline"
          aria-describedby={notStoredId("headline", notStoredFields)}
          defaultValue={defaultValues?.headline ?? ""}
          onChange={(e) => handleChange("headline", e.target.value)}
          placeholder="Professional headline"
        />
        <NotStoredNote field="headline" notStoredFields={notStoredFields} />
      </div>

      {onChannelsChange ? (
        <ContactChannelsInput
          defaultChannels={defaultValues?.channels}
          onChange={onChannelsChange}
        />
      ) : null}

      <div className="grid grid-cols-2 gap-4">
        <div className="grid gap-2">
          <Label htmlFor="location">Location</Label>
          <Input
            id="location"
            aria-describedby={notStoredId("location", notStoredFields)}
            defaultValue={defaultValues?.location ?? ""}
            onChange={(e) => handleChange("location", e.target.value)}
            placeholder="City, Country"
          />
          <NotStoredNote field="location" notStoredFields={notStoredFields} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="website">Website</Label>
          <Input
            id="website"
            aria-describedby={notStoredId("website", notStoredFields)}
            defaultValue={defaultValues?.website ?? ""}
            onChange={(e) => handleChange("website", e.target.value)}
            placeholder="https://..."
          />
          <NotStoredNote field="website" notStoredFields={notStoredFields} />
        </div>
      </div>

      <div className="grid gap-2">
        <Label htmlFor="funnelStage">Funnel Stage</Label>
        <Select
          defaultValue={defaultValues?.funnelStage ?? "prospect"}
          onValueChange={(v) => handleChange("funnelStage", v)}
        >
          <SelectTrigger id="funnelStage">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {funnelStages.map((s) => (
              <SelectItem key={s} value={s}>
                {s.charAt(0).toUpperCase() + s.slice(1)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {showIdentities && onIdentitiesChange ? (
        <ContactIdentitiesInput onChange={onIdentitiesChange} />
      ) : null}

      <div className="grid gap-2">
        <Label htmlFor="bio">Bio</Label>
        <Textarea
          id="bio"
          aria-describedby={notStoredId("bio", notStoredFields)}
          defaultValue={defaultValues?.bio ?? ""}
          onChange={(e) => handleChange("bio", e.target.value)}
          placeholder="Short bio..."
          rows={3}
        />
        <NotStoredNote field="bio" notStoredFields={notStoredFields} />
      </div>

      <div className="grid gap-2">
        <Label htmlFor="tags">Tags</Label>
        <Input
          id="tags"
          defaultValue={
            defaultValues?.tags
              ? (() => { try { return JSON.parse(defaultValues.tags).join(", "); } catch { return ""; } })()
              : ""
          }
          onChange={(e) =>
            handleChange(
              "tags",
              JSON.stringify(
                e.target.value
                  .split(",")
                  .map((t) => t.trim())
                  .filter(Boolean)
              )
            )
          }
          placeholder="tag1, tag2, tag3"
        />
      </div>
    </div>
  );
}
