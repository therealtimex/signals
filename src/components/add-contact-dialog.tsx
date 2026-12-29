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
import { isGatewayError, isSignalsThere } from "@/lib/is-signals-there";
import { NAME_MISSING, saveErrorMessage } from "@/lib/save-error-message";
import { Plus } from "lucide-react";

/** The save got no answer, or none that can be read. The contact can be there all the same, and a second save would add another. */
const NO_ANSWER = "Signals didn’t answer. Look in Contacts before you try again: the contact may have been created.";

const NO_CONNECTION = "Signals could not be reached";

/** Neither an ID nor a refusal: no answer came, or none that can be read. */
async function sendContact(contact: object): Promise<{ id?: string; refusal?: string }> {
  try {
    const res = await fetch("/api/contacts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(contact),
    });
    if (isGatewayError(res.status)) return {};
    if (!res.ok) return { refusal: saveErrorMessage(await res.json().catch(() => null)) };
    const created = (await res.json()) as { id?: unknown } | null;
    return typeof created?.id === "string" ? { id: created.id } : {};
  } catch {
    return {};
  }
}

/** Why the picture couldn't be stored, if it couldn't. */
async function storePicture(contactId: string, picture: File): Promise<string | undefined> {
  try {
    await uploadAndAttachContactAvatar(contactId, picture);
  } catch (error) {
    return error instanceof TypeError ? NO_CONNECTION : (error as Error).message;
  }
}

const defaultFormData = { funnelStage: "prospect" } as const;

type AddContactDialogProps = {
  trigger?: ReactNode;
  title?: string;
  payloadExtras?: Record<string, unknown>;
  onCreated?: () => void;
  onOpenChange?: (open: boolean) => void;
};

export function AddContactDialog({
  trigger,
  title = "Add Contact",
  payloadExtras = {},
  onCreated,
  onOpenChange,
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
  /** The page behind doesn't show a contact yet that was created. When "unsure", Signals is asked first whether it is there. */
  const news = useRef<"created" | "unsure" | null>(null);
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
  async function announceNews() {
    if (isOpen.current) return;
    if (news.current === "unsure" && !(await isSignalsThere())) return;
    // A form can have been opened meanwhile. It hears of it when it closes.
    if (isOpen.current || !news.current) return;
    news.current = null;
    onCreated?.();
    router.refresh();
  }

  function handleOpenChange(nextOpen: boolean) {
    formNumber.current += 1;
    isOpen.current = nextOpen;
    if (!nextOpen) resetDraft();
    void announceNews();
    setSaving(false);
    setError(null);
    setWithoutPicture(null);
    setOpen(nextOpen);
    onOpenChange?.(nextOpen);
  }

  async function handleSave() {
    const data = formData.current;
    if (!data.name) {
      setError(NAME_MISSING);
      return;
    }

    const savedForm = formNumber.current;
    const pendingAvatar = avatarFile.current;
    setSaving(true);
    setError(null);
    const identities = identitiesData.current.filter(
      (identity) => identity.platformUserId.trim().length > 0,
    );
    const channels = channelsData.current.filter((channel) => channel.value.trim().length > 0);
    const employments = employmentsData.current.filter(
      (employment) => employment.orgId?.trim() || employment.orgName?.trim(),
    );
    const { id, refusal } = await sendContact({
      ...data,
      createdVia: "manual",
      ...payloadExtras,
      ...(identities.length > 0 ? { identities } : {}),
      ...(channels.length > 0 ? { channels } : {}),
      ...(employments.length > 0 ? { employments } : {}),
    });
    if (refusal === undefined) news.current = id === undefined ? "unsure" : "created";
    let pictureError: string | undefined;
    if (id !== undefined && pendingAvatar) {
      pictureError = await storePicture(id, pendingAvatar);
      // Again, because the page can have been loaded without the picture meanwhile. A refusal stays open, and Signals can stop until it is closed.
      news.current = pictureError === undefined ? "created" : "unsure";
    }
    if (formNumber.current !== savedForm) {
      void announceNews();
      return;
    }
    setSaving(false);
    if (id === undefined) setError(refusal ?? NO_ANSWER);
    else if (pictureError !== undefined) setWithoutPicture({ id, reason: pictureError });
    else handleOpenChange(false);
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
