"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type RefObject } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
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
import { LAUNCH_STATUSES } from "@/lib/db/gtm-status";
import { PLATFORMS } from "@/lib/db/platforms";
import type { NewLaunchAudience } from "@/lib/db/queries/launch-audience";
import type { Launch } from "@/lib/db/types";
import { DEFAULT_SAMPLE_SIZE, formatPeopleCount } from "@/lib/launches-display";

interface LaunchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: (launchId: string) => void;
  editLaunch?: Launch;
  /** Whom a new launch is for. */
  audience?: NewLaunchAudience;
  /** Gets the focus when the dialog closes; without it nothing does, because the dialog has no trigger. */
  returnFocusTo?: RefObject<HTMLElement | null>;
}

type LaunchForm = {
  name: string;
  brief: string;
  status: string;
  primaryPlatform: string;
  scope: "shared" | "local_only";
};

function initialForm(launch?: Launch): LaunchForm {
  return {
    name: launch?.name ?? "",
    brief: launch?.brief ?? "",
    status: launch?.status ?? "draft",
    primaryPlatform: launch?.primaryPlatform ?? "none",
    scope: launch?.scope === "local_only" ? "local_only" : "shared",
  };
}

function toAudienceSpec(audience: NewLaunchAudience) {
  return "contactIds" in audience ? { contactIds: audience.contactIds } : { nicheIds: [audience.nicheId] };
}

function describeNewAudience(audience: NewLaunchAudience, scope: LaunchForm["scope"]): string {
  if ("contactIds" in audience) {
    const { length } = audience.contactIds;
    return `For ${formatPeopleCount(length)} you chose on the map.${
      length > DEFAULT_SAMPLE_SIZE && scope === "shared"
        ? ` A simulation takes ${DEFAULT_SAMPLE_SIZE} of them, chosen at random, unless it is started with other settings.`
        : ""
    }`;
  }
  return `For the niche “${audience.name}”: ${
    audience.peopleCount === 0
      ? "it has no people now, so a simulation would have nobody to take."
      : `${formatPeopleCount(audience.peopleCount)} now, including any the map doesn’t show.`
  }`;
}

/** Neither an ID nor a refusal: no answer came, or none that can be read, and the launch can be saved all the same. */
async function sendLaunch(id: string | undefined, launch: object): Promise<{ savedId?: string; refusal?: string }> {
  try {
    const res = await fetch(id ? `/api/launches/${id}` : "/api/launches", {
      method: id ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(launch),
    });
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as { error?: string } | null;
      return { refusal: payload?.error ?? "Failed to save launch" };
    }
    const saved = (await res.json()) as { id?: unknown } | null;
    return typeof saved?.id === "string" ? { savedId: saved.id } : {};
  } catch {
    return {};
  }
}

function describeNoAnswer(isEdit: boolean, scope: LaunchForm["scope"]): string {
  if (isEdit) return "Signals didn’t answer, so your changes may not be saved. Try again.";
  const where = scope === "local_only" ? "Launches, with “Include private” turned on," : "Launches";
  return `Signals didn’t answer. Look in ${where} before you try again: the launch may have been created.`;
}

export function LaunchDialog({
  open,
  onOpenChange,
  onSuccess,
  editLaunch,
  audience,
  returnFocusTo,
}: LaunchDialogProps) {
  const [form, setForm] = useState(() => initialForm(editLaunch));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const router = useRouter();
  /** Another object each time the dialog opens or closes. */
  const opening = useRef({ isOpen: open });
  /** A launch can be there that the page behind doesn't show yet. */
  const needsReload = useRef(false);

  useEffect(() => {
    setForm(initialForm(editLaunch));
    setError(null);
    setSaving(false);
    opening.current = { isOpen: open };
    return () => {
      opening.current = { isOpen: false };
    };
  }, [editLaunch, open]);

  const { name, brief, status, primaryPlatform, scope } = form;
  const change = (fields: Partial<LaunchForm>) => setForm((current) => ({ ...current, ...fields }));

  /** Without an answer from Signals, `router.refresh` would leave the page for the browser's own error page. */
  async function reload() {
    needsReload.current = true;
    const isThere = await fetch("/api/health").then((res) => res.ok, () => false);
    if (!isThere || opening.current.isOpen || !needsReload.current) return;
    needsReload.current = false;
    router.refresh();
  }

  function handleOpenChange(next: boolean) {
    if (!next && needsReload.current) reload();
    onOpenChange(next);
  }

  async function handleSubmit() {
    if (!name.trim()) return;

    const sentFrom = opening.current;
    setSaving(true);
    setError(null);
    const { savedId, refusal } = await sendLaunch(editLaunch?.id, {
      name: name.trim(),
      brief: brief.trim() ? brief.trim() : null,
      status,
      primaryPlatform: primaryPlatform === "none" ? null : primaryPlatform,
      scope,
      ...(audience ? { audienceSpec: toAudienceSpec(audience) } : {}),
    });
    if (opening.current !== sentFrom) {
      // The dialog was closed meanwhile. What it shows now isn't about this launch, and loading the
      // page can take away what is typed in it.
      if (opening.current.isOpen) needsReload.current = true;
      else reload();
      return;
    }
    setSaving(false);
    if (savedId !== undefined) {
      needsReload.current = false;
      onOpenChange(false);
      onSuccess(savedId);
      return;
    }
    if (refusal === undefined) needsReload.current = true;
    setError(refusal ?? describeNoAnswer(!!editLaunch, scope));
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={(event) => {
          if (!returnFocusTo) return;
          event.preventDefault();
          returnFocusTo.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{editLaunch ? "Edit Launch" : "New Launch"}</DialogTitle>
          {audience && (
            <DialogDescription className="wrap-anywhere">
              {describeNewAudience(audience, scope)}
            </DialogDescription>
          )}
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="launch-name">Name</Label>
            <Input
              id="launch-name"
              value={name}
              onChange={(e) => change({ name: e.target.value })}
              placeholder="Summer product launch"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="launch-brief">Brief</Label>
            <Textarea
              id="launch-brief"
              value={brief}
              onChange={(e) => change({ brief: e.target.value })}
              rows={4}
              placeholder="What are we launching and why?"
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label>Status</Label>
              <Select value={status} onValueChange={(value) => change({ status: value })}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {LAUNCH_STATUSES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label>Platform</Label>
              <Select value={primaryPlatform} onValueChange={(value) => change({ primaryPlatform: value })}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">None</SelectItem>
                  {PLATFORMS.map((platform) => (
                    <SelectItem key={platform} value={platform}>
                      {platform}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-2">
            <Label>Scope</Label>
            <Select
              value={scope}
              onValueChange={(value) => change({ scope: value as LaunchForm["scope"] })}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="shared">Shared</SelectItem>
                <SelectItem value="local_only">Private (local only)</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => handleOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={saving || !name.trim()}>
            {saving ? "Saving..." : editLaunch ? "Update" : "Create"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
