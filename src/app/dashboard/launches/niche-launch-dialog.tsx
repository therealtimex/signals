"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { NewLaunchAudience } from "@/lib/db/queries/launch-audience";
import { LaunchDialog } from "./launch-dialog";
import { getLaunchDetailHref } from "./launches-list-utils";

/**
 * The New Launch dialog as the Explore map opens it. It replaces its own address when it closes, so
 * that going back leads to the map and never opens it a second time.
 */
export function NicheLaunchDialog({ audience }: { audience: NewLaunchAudience }) {
  const router = useRouter();
  const [open, setOpen] = useState(true);

  return (
    <LaunchDialog
      open={open}
      audience={audience}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) router.replace("/dashboard/launches");
      }}
      onSuccess={(launchId) => router.replace(getLaunchDetailHref(launchId))}
    />
  );
}
