"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatPlatformHandle, identityProfileHref } from "@/lib/contact-identity-handle";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Plus, Trash2 } from "lucide-react";
import type { ContactIdentity } from "@/lib/db/types";
import { PlatformMark } from "@/components/platform-mark";
import { CRM_IDENTITY_PLATFORMS, platformLabels } from "@/lib/contact-identity-draft";
import type { Platform } from "@/lib/db/platforms";
import { isGatewayError, isSignalsThere } from "@/lib/is-signals-there";
import { addLateNotice, settleLateNotices, startSave } from "@/lib/late-notices";
import { SIGNALS_UNREACHABLE, saveErrorMessage } from "@/lib/save-error-message";

const emptyForm = { platform: "x" as Platform, platformUserId: "", platformHandle: "", platformUrl: "" };

interface IdentitiesSectionProps {
  contactId: string;
  identities: ContactIdentity[];
  contactName?: string | null;
  /** Group heading; when set, it sits left of the Add button (Identities & Channels tab). */
  title?: string;
  description?: string;
  /** Rendered inside the empty state, under its message. */
  emptyAction?: ReactNode;
}

export function IdentitiesSection({
  contactId,
  identities,
  contactName,
  title,
  description,
  emptyAction,
}: IdentitiesSectionProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState(emptyForm);
  /** Changes whenever the form opens or closes, so a request can tell its own form from a later one. */
  const formNumber = useRef(0);
  const isOpen = useRef(false);
  /** A request got no answer, so the account can be there although the page doesn't show it. */
  const isUnanswered = useRef(false);

  // The page can go with its form open. Then nobody sees what the form says.
  useEffect(() => () => {
    formNumber.current += 1;
    isOpen.current = false;
  }, []);

  async function loadAfterNoAnswer() {
    if (!(await isSignalsThere()) || isOpen.current || !isUnanswered.current) return;
    isUnanswered.current = false;
    router.refresh();
  }

  async function handleAdd() {
    if (!form.platformUserId) return;
    const sentForm = formNumber.current;
    const isStillOpen = () => formNumber.current === sentForm;
    const save = startSave(`account ${contactId} ${form.platform} ${form.platformUserId}`);
    const say = (text: string) => {
      if (isStillOpen()) setError(text);
      else addLateNotice({ about: `Account ${form.platformUserId}${contactName ? ` for ${contactName}` : ""}`, text, save });
    };
    setAdding(true);
    setError(null);
    try {
      const res = await fetch(`/api/contacts/${contactId}/identities`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      if (isGatewayError(res.status)) throw new Error("No answer from Signals");
      if (res.ok) {
        isUnanswered.current = false;
        settleLateNotices(save);
        if (isStillOpen()) handleOpenChange(false);
        // The account that was sent goes, not one that was typed since.
        setForm((shown) => (shown === form ? emptyForm : shown));
        router.refresh();
      } else {
        say(saveErrorMessage(await res.json().catch(() => null), "add the account"));
      }
    } catch {
      isUnanswered.current = true;
      say(SIGNALS_UNREACHABLE);
      if (!isOpen.current) void loadAfterNoAnswer();
    } finally {
      if (isStillOpen()) setAdding(false);
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    formNumber.current += 1;
    isOpen.current = nextOpen;
    if (!nextOpen && isUnanswered.current) void loadAfterNoAnswer();
    setOpen(nextOpen);
    setAdding(false);
    setError(null);
  }

  async function handleDelete(identityId: string) {
    await fetch(`/api/contacts/${contactId}/identities/${identityId}`, {
      method: "DELETE",
    });
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <div
        className={
          title ? "flex flex-wrap items-start justify-between gap-3" : "flex justify-end"
        }
      >
        {title ? (
          <div className="min-w-0">
            <h3 className="text-lg font-semibold">{title}</h3>
            {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
          </div>
        ) : null}
        <Dialog open={open} onOpenChange={handleOpenChange}>
          <DialogTrigger asChild>
            <Button size="sm" variant="outline">
              <Plus className="mr-2 h-4 w-4" />
              Add identity
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Add Platform Identity</DialogTitle>
            </DialogHeader>
            <div className="grid gap-4 py-4">
              <div className="grid gap-2">
                <Label>Platform</Label>
                <Select
                  value={form.platform}
                  onValueChange={(v) =>
                    setForm({ ...form, platform: v as typeof form.platform })
                  }
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CRM_IDENTITY_PLATFORMS.map((platform) => (
                      <SelectItem key={platform} value={platform}>
                        {platformLabels[platform]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-2">
                <Label>User ID *</Label>
                <Input
                  value={form.platformUserId}
                  onChange={(e) =>
                    setForm({ ...form, platformUserId: e.target.value })
                  }
                  placeholder="Platform user ID"
                />
              </div>
              <div className="grid gap-2">
                <Label>Handle</Label>
                <Input
                  value={form.platformHandle}
                  onChange={(e) =>
                    setForm({ ...form, platformHandle: e.target.value })
                  }
                  placeholder="Handle without @"
                />
              </div>
              <div className="grid gap-2">
                <Label>Profile URL</Label>
                <Input
                  value={form.platformUrl}
                  onChange={(e) =>
                    setForm({ ...form, platformUrl: e.target.value })
                  }
                  placeholder="https://..."
                />
              </div>
              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
              <Button onClick={handleAdd} disabled={adding || !form.platformUserId}>
                {adding ? "Adding..." : "Add Identity"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>

      {identities.length === 0 ? (
        <Card>
          <CardContent className="space-y-4 pt-6">
            <p className="text-sm text-muted-foreground text-center">
              No platform identities linked yet.
            </p>
            {emptyAction}
          </CardContent>
        </Card>
      ) : (
        <Card className="gap-0 py-0">
          <ul className="divide-y">
            {identities.map((identity) => {
              const handle = identity.platformHandle
                ? formatPlatformHandle(identity.platform, identity.platformHandle)
                : identity.platformUserId;
              const href = identityProfileHref(identity);
              const handleText = href ? (
                <span className="text-sm font-medium text-primary group-hover:underline">
                  {handle}
                </span>
              ) : (
                <p className="text-sm font-medium">{handle}</p>
              );
              const identityBody = (
                <>
                  <PlatformMark platform={identity.platform} />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      {handleText}
                      {identity.isPrimary === 1 && (
                        <Badge variant="outline" className="text-xs">
                          Primary
                        </Badge>
                      )}
                      {identity.isActive ? null : (
                        <Badge
                          variant="outline"
                          className="bg-muted/15 text-xs text-muted-foreground border-muted"
                        >
                          Inactive
                        </Badge>
                      )}
                    </div>
                    {identity.displayName &&
                    identity.displayName !== handle &&
                    identity.displayName !== contactName ? (
                      <p className="truncate text-xs text-muted-foreground">
                        {identity.displayName}
                      </p>
                    ) : null}
                  </div>
                </>
              );

              return (
                <li key={identity.id} className="flex items-center justify-between gap-3 px-6 py-3">
                  {href ? (
                    <a
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group flex min-w-0 items-center gap-3"
                    >
                      {identityBody}
                    </a>
                  ) : (
                    <div className="flex min-w-0 items-center gap-3">{identityBody}</div>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => handleDelete(identity.id)}
                    aria-label={`Remove ${handle}`}
                  >
                    <Trash2 className="h-4 w-4 text-muted-foreground" />
                  </Button>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </div>
  );
}
