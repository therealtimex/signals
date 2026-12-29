"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Telescope, Users } from "lucide-react";
import type { ExploreMapResponse } from "@/lib/db/queries/explore-map";
import { ExploreMapBoard } from "@/components/explore/explore-map-board";
import { ExploreContactDrawer } from "@/components/explore/explore-contact-drawer";
import { ExploreOwnerChip } from "@/components/explore/explore-owner-chip";
import { ExploreSelfPicker } from "@/components/explore/explore-self-picker";
import { formatExploreMapBadge, type ChosenPeople } from "@/components/explore/explore-map-utils";
import { AddContactDialog } from "@/components/add-contact-dialog";
import { EmptyState } from "@/components/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; data: ExploreMapResponse; hasContactCandidates: boolean };

export function ExploreMapView() {
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Kept here, so that the choice outlives a new load of the map.
  const [everChosen, setChosen] = useState<ChosenPeople>(new Map());

  const fetchMap = useCallback(async () => {
    setLoadState({ status: "loading" });
    try {
      const contactsPromise = fetch("/api/contacts?pageSize=1");
      const mapRes = await fetch("/api/explore/map");

      if (!mapRes.ok) {
        const body = (await mapRes.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Request failed (${mapRes.status})`);
      }

      const data = (await mapRes.json()) as ExploreMapResponse;

      let hasContactCandidates = true;
      try {
        const contactsRes = await contactsPromise;
        if (contactsRes.ok) {
          const contactsBody = (await contactsRes.json().catch(() => null)) as {
            total?: number;
          } | null;
          if (contactsBody) {
            hasContactCandidates = (contactsBody.total ?? 0) > 0;
          }
        }
      } catch {
        // Spec §5.1: count-fetch errors fall back to the ≥1 CTA variant.
      }

      setLoadState({ status: "ready", data, hasContactCandidates });
    } catch (error) {
      setLoadState({
        status: "error",
        message: error instanceof Error ? error.message : "Failed to load audience map",
      });
    }
  }, []);

  useEffect(() => {
    void fetchMap();
  }, [fetchMap]);

  const handleContactClick = (contactId: string) => {
    setSelectedContactId(contactId);
    setDrawerOpen(true);
  };

  if (loadState.status === "loading") {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (loadState.status === "error") {
    return (
      <div className="min-h-[60vh] flex flex-col items-center justify-center gap-4">
        <EmptyState
          icon={Telescope}
          mood="sad"
          title="Could not load audience map"
          description={loadState.message}
        />
        <Button onClick={() => void fetchMap()}>Retry</Button>
      </div>
    );
  }

  const { data, hasContactCandidates } = loadState;
  const ownerName = data.meta.owner?.name ?? "You";
  // A chosen person can become the owner, who can't be chosen.
  const { ownerContactId } = data.meta;
  const chosen =
    ownerContactId !== null && everChosen.has(ownerContactId)
      ? new Map([...everChosen].filter(([id]) => id !== ownerContactId))
      : everChosen;

  const picker = (
    <ExploreSelfPicker
      open={pickerOpen}
      onOpenChange={setPickerOpen}
      currentOwnerId={data.meta.ownerContactId}
      onOwnerChanged={() => void fetchMap()}
    />
  );

  if (data.meta.ownerContactId === null) {
    return (
      <div className="min-h-[60vh] flex flex-col items-center justify-center gap-4">
        <EmptyState
          icon={Users}
          mood="shy"
          title="Set yourself to see your audience"
          description={
            hasContactCandidates
              ? "Your audience map is drawn around your own contact. Tell Signals which contact is you."
              : "Create your profile to anchor the map — audience connections attach to it as they sync."
          }
        />
        <div className="flex flex-wrap items-center justify-center gap-2">
          {hasContactCandidates ? (
            <>
              <Button onClick={() => setPickerOpen(true)}>Choose my contact</Button>
              <AddContactDialog
                title="Create your profile"
                payloadExtras={{ isSelf: true }}
                onCreated={() => void fetchMap()}
                trigger={<Button variant="outline">Create my profile</Button>}
              />
            </>
          ) : (
            <AddContactDialog
              title="Create your profile"
              payloadExtras={{ isSelf: true }}
              onCreated={() => void fetchMap()}
              trigger={<Button>Create my profile</Button>}
            />
          )}
        </div>
        {picker}
      </div>
    );
  }

  if (data.meta.totalContacts === 0) {
    const emptyDescription = hasContactCandidates
      ? "You have contacts, but none are linked to your audience graph yet. Sync or import platform relationships (X followers/following, LinkedIn connections) from Automation → Workflows."
      : "Sync or import platform relationships — X followers and following, LinkedIn connections, and other social imports — to populate your audience map.";

    return (
      <div className="min-h-[60vh] flex flex-col items-center justify-center gap-4">
        <ExploreOwnerChip
          name={ownerName}
          onChange={() => setPickerOpen(true)}
        />
        <EmptyState
          icon={Telescope}
          mood="curious"
          title="No audience connections synced yet"
          description={emptyDescription}
          cta={
            hasContactCandidates
              ? { label: "View contacts", href: "/dashboard/contacts" }
              : { label: "Open workflows", href: "/dashboard/workflows" }
          }
        />
        {picker}
      </div>
    );
  }

  return (
    <>
      <ExploreMapBoard
        nodes={data.nodes}
        edges={data.edges}
        onContactClick={handleContactClick}
        chosen={chosen}
        onChosenChange={setChosen}
      >
        {/* One row where there is room, else two. The map underneath stays in reach. */}
        <div className="pointer-events-none absolute inset-x-4 top-4 z-10 flex flex-wrap items-start justify-between gap-2">
          <ExploreOwnerChip
            name={ownerName}
            onChange={() => setPickerOpen(true)}
            className="pointer-events-auto max-w-full rounded-md border border-border bg-background/80 px-2 py-1 backdrop-blur-sm"
          />
          <Badge variant="secondary">
            {formatExploreMapBadge({
              totalContacts: data.meta.totalContacts,
              shownContacts: data.meta.shownContacts,
              truncated: data.meta.truncated,
              nodes: data.nodes,
            })}
          </Badge>
        </div>
      </ExploreMapBoard>
      <ExploreContactDrawer
        contactId={selectedContactId}
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
      />
      {picker}
    </>
  );
}
