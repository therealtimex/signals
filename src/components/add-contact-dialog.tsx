"use client";

import { useEffect, useState, useRef, type ReactNode } from "react";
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
import { draftsWithCompany, type DraftContactEmployment } from "@/lib/contact-employment-draft";
import { uploadAndAttachContactAvatar } from "@/lib/contact-avatar-client";
import { isGatewayError, isSignalsThere } from "@/lib/is-signals-there";
import { addLateNotice, settleLateNotices, startSave } from "@/lib/late-notices";
import { NAME_MISSING, saveErrorMessage, withoutOldRows } from "@/lib/save-error-message";
import { Plus } from "lucide-react";

/** The save got no answer, or none that can be read. The contact can be there all the same, and a second save would add another. */
const NO_ANSWER = "Signals didn’t answer. Look in Contacts before you try again: the contact may have been created.";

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
    return typeof created?.id === "string" && created.id ? { id: created.id } : {};
  } catch {
    return {};
  }
}

/** What to say about the picture, unless it is stored. */
async function storePicture(contactId: string, picture: File): Promise<string | undefined> {
  try {
    await uploadAndAttachContactAvatar(contactId, picture);
  } catch (error) {
    return error instanceof TypeError
      ? "The contact is saved, but its picture may not be: Signals didn’t answer. Look on the contact's page."
      : `The contact is saved, but the picture is not: ${(error as Error).message}. You can add a picture on the contact's page.`;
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
  const [withoutPicture, setWithoutPicture] = useState<{ id: string; text: string } | null>(null);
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
  /** What the accounts and the roles in the form still need. */
  const missingInRows = useRef({ identities: "", employments: "" });

  // The page can go with its form open. Then nobody sees what the form says.
  useEffect(() => () => {
    formNumber.current += 1;
    isOpen.current = false;
  }, []);

  function resetDraft() {
    formData.current = { ...defaultFormData };
    identitiesData.current = [];
    channelsData.current = [];
    employmentsData.current = [];
    avatarFile.current = null;
    missingInRows.current = { identities: "", employments: "" };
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
    const { identities: missingIds, employments: missingCompanies } = missingInRows.current;
    const missing = [data.name ? "" : NAME_MISSING, missingIds, missingCompanies].filter(Boolean).join(" ");
    if (missing) {
      setError(missing);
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
    const employments = draftsWithCompany(employmentsData.current);
    const contact = {
      ...data,
      createdVia: "manual",
      ...payloadExtras,
      ...(identities.length > 0 ? { identities } : {}),
      ...(channels.length > 0 ? { channels } : {}),
      ...(employments.length > 0 ? { employments } : {}),
    };
    // Two people can have one name, so only a contact with the same data is the same one. What was typed and taken out again doesn't count; tags are an empty list then.
    const typed = Object.entries(contact).filter(([field, value]) => value !== "" && (field !== "tags" || value !== "[]")).sort();
    // Two pictures can have one name, size and time, so with a picture no contact counts as the same.
    const save = pendingAvatar ? undefined : startSave(`new contact ${JSON.stringify(typed)}`);
    const { id, refusal } = await sendContact(contact);
    if (refusal === undefined) news.current = id === undefined ? "unsure" : "created";
    if (id !== undefined && save) settleLateNotices(save);
    let pictureError: string | undefined;
    const pictureSave = startSave(`picture of ${id}`);
    if (id !== undefined && pendingAvatar) {
      pictureError = await storePicture(id, pendingAvatar);
      // Again, because the page can have been loaded without the picture meanwhile. A refusal stays open, and Signals can stop until it is closed.
      news.current = pictureError === undefined ? "created" : "unsure";
    }
    if (formNumber.current !== savedForm) {
      const about = `New contact ${data.name}`;
      if (id === undefined) addLateNotice({ about, text: refusal ?? NO_ANSWER, save: refusal ? save : undefined });
      else if (pictureError !== undefined) addLateNotice({ about, text: pictureError, contactId: id, save: pictureSave });
      void announceNews();
      return;
    }
    setSaving(false);
    if (id === undefined) setError(refusal ?? NO_ANSWER);
    else if (pictureError !== undefined) setWithoutPicture({ id, text: pictureError });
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
            {withoutPicture.text}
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
          onIdentitiesChange={(identities, missing) => {
            identitiesData.current = identities;
            setError(withoutOldRows(missingInRows.current.identities, missing));
            missingInRows.current.identities = missing;
          }}
          onChannelsChange={(channels) => {
            channelsData.current = channels;
          }}
          onEmploymentsChange={(employments, missing) => {
            employmentsData.current = employments;
            setError(withoutOldRows(missingInRows.current.employments, missing));
            missingInRows.current.employments = missing;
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
