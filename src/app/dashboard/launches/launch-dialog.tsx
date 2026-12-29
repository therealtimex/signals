"use client";

import { useEffect, useState, type RefObject } from "react";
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

  useEffect(() => {
    setForm(initialForm(editLaunch));
    setError(null);
  }, [editLaunch, open]);

  const { name, brief, status, primaryPlatform, scope } = form;
  const change = (fields: Partial<LaunchForm>) => setForm((current) => ({ ...current, ...fields }));

  async function handleSubmit() {
    if (!name.trim()) return;

    setSaving(true);
    setError(null);
    let savedId: string;
    try {
      const body = {
        name: name.trim(),
        brief: brief.trim() ? brief.trim() : null,
        status,
        primaryPlatform: primaryPlatform === "none" ? null : primaryPlatform,
        scope,
        ...(audience ? { audienceSpec: toAudienceSpec(audience) } : {}),
      };

      const url = editLaunch ? `/api/launches/${editLaunch.id}` : "/api/launches";
      const method = editLaunch ? "PUT" : "POST";
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const payload = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(payload?.error ?? "Failed to save launch");
        return;
      }
      savedId = ((await res.json()) as { id: string }).id;
    } catch {
      // No answer, or none that can be read: the launch can be saved all the same.
      setError(
        editLaunch
          ? "Signals didn’t answer, so your changes may not be saved. Try again."
          : "Signals didn’t answer. Look in Launches before you try again: the launch may have been created."
      );
      return;
    } finally {
      setSaving(false);
    }
    onOpenChange(false);
    onSuccess(savedId);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
          <Button variant="outline" onClick={() => onOpenChange(false)}>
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
