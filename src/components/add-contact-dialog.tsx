"use client";

import { useState, useRef, type ReactNode } from "react";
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
  DialogTrigger,
} from "@/components/ui/dialog";
import { ContactForm } from "@/components/contact-form";
import { ContactAvatarDraftPicker } from "@/components/contact-avatar-draft-picker";
import type { DraftContactIdentity } from "@/lib/contact-identity-draft";
import type { DraftContactChannel } from "@/lib/contact-channel-draft";
import type { DraftContactEmployment } from "@/lib/contact-employment-draft";
import { uploadAndAttachContactAvatar } from "@/lib/contact-avatar-client";
import { saveErrorMessage } from "@/lib/save-error-message";
import { Plus } from "lucide-react";

/** The save got no answer, or none that can be read. The contact can be there all the same, and a second save would add another. */
const NO_ANSWER = "Signals didn’t answer. Look in Contacts before you try again: the contact may have been created.";

const defaultFormData = { funnelStage: "prospect" } as const;

type AddContactDialogProps = {
  trigger?: ReactNode;
  title?: string;
  payloadExtras?: Record<string, unknown>;
  onCreated?: () => void;
};

export function AddContactDialog({
  trigger,
  title = "Add Contact",
  payloadExtras = {},
  onCreated,
}: AddContactDialogProps = {}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The contact is there, but its picture isn't. The form is done then: saving again would add a second contact. */
  const [withoutPicture, setWithoutPicture] = useState<{ id: string; reason: string } | null>(null);
  /** Changes whenever the form opens or closes, so a save can tell its own form from a later one. */
  const formNumber = useRef(0);
  const isOpen = useRef(false);
  /** A contact was created, or may have been, and the page behind doesn't show it yet. */
  const hasNews = useRef(false);
  const [formKey, setFormKey] = useState(0);
  const [displayName, setDisplayName] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const formData = useRef<Record<string, string>>({ ...defaultFormData });
  const identitiesData = useRef<DraftContactIdentity[]>([]);
  const channelsData = useRef<DraftContactChannel[]>([]);
  const employmentsData = useRef<DraftContactEmployment[]>([]);
  const avatarFile = useRef<File | null>(null);

  function resetDraft() {
    formData.current = { ...defaultFormData };
    identitiesData.current = [];
    channelsData.current = [];
    employmentsData.current = [];
    avatarFile.current = null;
    setDisplayName("");
    setFirstName("");
    setLastName("");
    setFormKey((key) => key + 1);
  }

  /** The page behind can take the dialog away once it has the contact, so it hears of it when no form is open. */
  function announceNews() {
    if (isOpen.current || !hasNews.current) return;
    hasNews.current = false;
    onCreated?.();
    router.refresh();
  }

  function handleOpenChange(nextOpen: boolean) {
    formNumber.current += 1;
    isOpen.current = nextOpen;
    if (!nextOpen) resetDraft();
    announceNews();
    setSaving(false);
    setError(null);
    setWithoutPicture(null);
    setOpen(nextOpen);
  }

  async function handleSave() {
    const data = formData.current;
    if (!data.name) return;

    const savedForm = formNumber.current;
    const isStillOpen = () => formNumber.current === savedForm;
    const pendingAvatar = avatarFile.current;
    setSaving(true);
    setError(null);
    try {
      const identities = identitiesData.current.filter(
        (identity) => identity.platformUserId.trim().length > 0,
      );
      const channels = channelsData.current.filter((channel) => channel.value.trim().length > 0);
      const employments = employmentsData.current.filter(
        (employment) => employment.orgId?.trim() || employment.orgName?.trim(),
      );

      const res = await fetch("/api/contacts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...data,
          createdVia: "manual",
          ...payloadExtras,
          ...(identities.length > 0 ? { identities } : {}),
          ...(channels.length > 0 ? { channels } : {}),
          ...(employments.length > 0 ? { employments } : {}),
        }),
      });
      if (res.ok) {
        const created = (await res.json()) as { id?: unknown } | null;
        if (typeof created?.id !== "string") throw new Error("No contact in the answer");
        hasNews.current = true;
        if (pendingAvatar) {
          try {
            await uploadAndAttachContactAvatar(created.id, pendingAvatar);
          } catch (uploadError) {
            if (isStillOpen()) {
              const reason = uploadError instanceof TypeError ? "Signals could not be reached" : (uploadError as Error).message;
              setWithoutPicture({ id: created.id, reason });
              return;
            }
          }
        }
        if (isStillOpen()) handleOpenChange(false);
        else announceNews();
      } else {
        const message = saveErrorMessage(await res.json().catch(() => null));
        if (isStillOpen()) setError(message);
      }
    } catch {
      hasNews.current = true;
      if (isStillOpen()) setError(NO_ANSWER);
      else announceNews();
    } finally {
      if (isStillOpen()) setSaving(false);
    }
  }

  const description =
    title === "Add Contact"
      ? "Create a new contact in your CRM."
      : "Create your profile to anchor the audience map.";

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        {trigger ?? (
          <Button>
            <Plus className="mr-2 h-4 w-4" />
            Add Contact
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="sm:max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {withoutPicture ? (
          <p role="alert" className="text-sm">
            The contact is saved, but the picture is not: {withoutPicture.reason}. You can add a picture on the
            contact&apos;s page.
          </p>
        ) : (
        <div key={formKey} className="grid gap-4">
          <ContactAvatarDraftPicker
            displayName={displayName}
            firstName={firstName}
            lastName={lastName}
            onFileChange={(file) => {
              avatarFile.current = file;
            }}
          />
          <ContactForm
            showIdentities
            onChange={(partial) => {
            formData.current = { ...formData.current, ...partial };
            if (partial.name !== undefined) {
              setDisplayName(partial.name);
            }
            if (partial.firstName !== undefined) {
              setFirstName(partial.firstName);
            }
            if (partial.lastName !== undefined) {
              setLastName(partial.lastName);
            }
          }}
          onIdentitiesChange={(identities) => {
            identitiesData.current = identities;
          }}
          onChannelsChange={(channels) => {
            channelsData.current = channels;
          }}
          onEmploymentsChange={(employments) => {
            employmentsData.current = employments;
          }}
        />
        </div>
        )}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)}>
            {withoutPicture ? "Close" : "Cancel"}
          </Button>
          {withoutPicture ? (
            <Button asChild>
              <Link href={`/dashboard/contacts/${withoutPicture.id}`} onClick={() => handleOpenChange(false)}>
                Open contact
              </Link>
            </Button>
          ) : (
            <Button onClick={handleSave} disabled={saving}>
              {saving ? "Saving..." : "Save Contact"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
