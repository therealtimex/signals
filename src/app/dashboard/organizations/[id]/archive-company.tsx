"use client";

import { useState } from "react";
import Link from "next/link";
import { Archive, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { formatDay } from "@/lib/employment-period";
import type { LinkedPerson } from "@/lib/orgs/archive";
import type { OrgDTO } from "@/lib/serializers/org";

/** `hasFocus`: it takes the place of the button that was just pressed. */
type Props = { org: OrgDTO; onSaved: (org: OrgDTO) => void; hasFocus?: boolean };
type Answer = OrgDTO & { archived?: boolean; linkedPeople?: LinkedPerson[] };

function useArchive({ org, onSaved }: Props) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [linked, setLinked] = useState<LinkedPerson[]>([]);

  function clear() {
    setError(false);
    setLinked([]);
  }

  async function save(sent: { archived: boolean; archiveReason?: string }) {
    setSaving(true);
    clear();
    try {
      const response = await fetch(`/api/orgs/${org.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...sent, updatedVia: "manual" }),
      });
      if (!response.ok) throw new Error(`${response.status}`);
      const { archived, linkedPeople = [], ...saved } = await response.json() as Answer;
      // Nobody is linked and it still isn't as sent: the company was merged meanwhile.
      if (archived === sent.archived || linkedPeople.length === 0) onSaved(saved);
      setLinked(linkedPeople);
    } catch {
      setError(true);
    }
    setSaving(false);
  }

  return { saving, error, linked, clear, save };
}

export function ArchiveCompanyButton(props: Props) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const { saving, error, linked, clear, save } = useArchive(props);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" autoFocus={props.hasFocus} onClick={clear}>
          <Archive className="size-3.5" /> Archive
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Archive {props.org.name}?</DialogTitle>
          <DialogDescription>
            It leaves the lists and keeps its history. You can restore it on this page. It normally also comes back when somebody is linked to it.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <Label htmlFor="archive-company-reason">Reason (optional)</Label>
          <Textarea id="archive-company-reason" value={reason} onChange={(event) => setReason(event.target.value)} />
        </div>
        <div role="alert" className="text-sm text-destructive empty:hidden">
          {error ? "Could not archive this company. Try again." : null}
          {linked.length > 0 ? (
            <>
              <p>Not archived: {linked.length === 1 ? "1 person is" : `${linked.length} people are`} linked to this company. Remove them first.</p>
              <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-5">
                {linked.map(({ contactId, name }) => (
                  <li key={contactId}><Link className="underline" href={`/dashboard/contacts/${contactId}`}>{name}</Link></li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
          <Button disabled={saving} onClick={() => void save({ archived: true, archiveReason: reason.trim() || undefined })}>
            {saving ? "Archiving…" : "Archive"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ArchivedCompanyNotice({ archive, ...props }: Props & { archive: { reason: string; at: number | null } }) {
  const { saving, error, save } = useArchive(props);

  return (
    <Card className="border-destructive/50 bg-destructive/5">
      <CardContent className="flex items-center justify-between gap-3 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <Archive className="size-4 shrink-0 text-destructive" />
          <div className="min-w-0">
            <p className="text-sm font-medium">This company is archived</p>
            {archive.reason ? <p className="break-words text-xs text-muted-foreground">{archive.reason}</p> : null}
            {archive.at ? <p className="text-xs text-muted-foreground">Archived {formatDay(archive.at)}</p> : null}
            <p role="alert" className="text-xs text-destructive empty:hidden">{error ? "Could not restore this company. Try again." : null}</p>
          </div>
        </div>
        <Button variant="outline" size="sm" autoFocus={props.hasFocus} disabled={saving} onClick={() => void save({ archived: false })}>
          <RotateCcw className="size-3.5" /> Restore
        </Button>
      </CardContent>
    </Card>
  );
}

/** In the place of the archive note. Without `keptOrg` that company can't be found. */
export function MergedCompanyNotice({ keptOrg }: { keptOrg?: { id: string; name: string } }) {
  return (
    <Card>
      <CardContent className="py-3 text-sm">
        This company was merged into {keptOrg ? <Link href={`/dashboard/organizations/${keptOrg.id}`} className="font-medium underline">{keptOrg.name}</Link> : "another one"}.
      </CardContent>
    </Card>
  );
}
