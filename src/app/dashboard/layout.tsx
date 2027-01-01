import { SidebarProvider, SidebarInset } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/app-sidebar";
import { DashboardHeader } from "@/components/dashboard-header";
import { LateNotices } from "@/components/late-notices";
import { PersonalityOnboardingDialog } from "@/components/personality-onboarding-dialog";
import { getSnowballCandidateStats } from "@/lib/workflows/snowball-candidates";
import { readCardsOnce } from "./snowball-cards";

// Dashboard pages read SQLite at request time — skip static prerender during `next build`.
export const dynamic = "force-dynamic";

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { identity_unverified: open, unfinished } = getSnowballCandidateStats(readCardsOnce());
  return (
    <SidebarProvider>
      <AppSidebar quarantineCount={open - unfinished} />
      <SidebarInset>
        <DashboardHeader />
        <LateNotices />
        {/* `LateNotices` gives this part the focus once its last notice is dismissed. */}
        <main id="page-content" className="flex-1 overflow-auto p-6 min-w-0 outline-none">{children}</main>
        <PersonalityOnboardingDialog />
      </SidebarInset>
    </SidebarProvider>
  );
}
