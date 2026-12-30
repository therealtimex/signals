"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import type { LaunchAudience } from "@/lib/db/queries/launch-audience";
import type { LaunchWithDetails } from "@/lib/db/queries/launches";
import type { Launch } from "@/lib/db/types";
import { LaunchDetailView, type LinkedGoalChip } from "./launch-detail-view";
import { LaunchDialog } from "./launch-dialog";
import { VariantDialog } from "./variant-dialog";

interface LaunchDetailClientProps {
  launch: LaunchWithDetails;
  linkedGoals: LinkedGoalChip[];
  audience: LaunchAudience | null;
}

export function LaunchDetailClient({ launch, linkedGoals, audience }: LaunchDetailClientProps) {
  const router = useRouter();
  const [launchDialogOpen, setLaunchDialogOpen] = useState(false);
  // The launch as it was when the dialog opened: one that is loaded later doesn't replace what is typed.
  const [edited, setEdited] = useState<Launch>();
  /** What the last save stored, and the page it was made on: the next one can still be on its way. */
  const lastSaved = useRef<{ saved: Launch; madeOn: Launch }>(undefined);
  const [variantDialogOpen, setVariantDialogOpen] = useState(false);
  const [editingVariantId, setEditingVariantId] = useState<string | null>(null);

  return (
    <>
      <LaunchDetailView
        launch={launch}
        linkedGoals={linkedGoals}
        audience={audience}
        onEditLaunch={() => {
          const last = lastSaved.current;
          const isPageOlder = last && (last.madeOn === launch || last.saved.updatedAt > launch.updatedAt);
          setEdited(isPageOlder ? last.saved : launch);
          setLaunchDialogOpen(true);
        }}
        onAddVariant={() => {
          setEditingVariantId(null);
          setVariantDialogOpen(true);
        }}
        onEditVariant={(variantId) => {
          setEditingVariantId(variantId);
          setVariantDialogOpen(true);
        }}
      />

      <LaunchDialog
        open={launchDialogOpen}
        onOpenChange={setLaunchDialogOpen}
        editLaunch={edited ?? launch}
        onSuccess={(_id, saved) => {
          lastSaved.current = { saved, madeOn: launch };
          router.refresh();
        }}
      />

      <VariantDialog
        open={variantDialogOpen}
        onOpenChange={setVariantDialogOpen}
        launchId={launch.id}
        editVariantId={editingVariantId}
        onSuccess={() => router.refresh()}
      />
    </>
  );
}
