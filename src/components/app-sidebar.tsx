"use client";

import {
  LayoutDashboard,
  Telescope,
  Users,
  Building2,
  FileText,
  Rocket,
  CalendarDays,
  Zap,
  BarChart3,
  Target,
  Settings,
  BookOpen,
  HelpCircle,
  ShieldAlert,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import packageMetadata from "../../package.json";
import { SignalsMascot } from "@/components/signals-mascot";
import { mascotMoodForPathname } from "@/components/signals-mascot-mood";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuBadge,
  SidebarFooter,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { cn } from "@/lib/utils";

const navItems = [
  { title: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
  { title: "Explore", href: "/dashboard/explore", icon: Telescope },
  { title: "Contacts", href: "/dashboard/contacts", icon: Users },
  { title: "Companies", href: "/dashboard/organizations", icon: Building2 },
  { title: "Quarantine", href: "/dashboard/quarantine", icon: ShieldAlert },
  { title: "Content", href: "/dashboard/content", icon: FileText },
  { title: "Launches", href: "/dashboard/launches", icon: Rocket },
  { title: "Events", href: "/dashboard/events", icon: CalendarDays },
  { title: "Automation", href: "/dashboard/workflows", icon: Zap },
  { title: "Analytics", href: "/dashboard/analytics", icon: BarChart3 },
  { title: "Goals", href: "/dashboard/goals", icon: Target },
];

export function AppSidebar({ quarantineCount = 0 }: { quarantineCount?: number }) {
  const pathname = usePathname();
  const mascotMood = mascotMoodForPathname(pathname);

  return (
    <Sidebar className="border-r border-sidebar-border">
      <SidebarHeader className="h-14 flex-row items-center border-b border-sidebar-border px-6 py-0">
        <Link
          href="/dashboard"
          className="flex min-w-0 flex-1 items-center gap-3"
        >
          <SignalsMascot mood={mascotMood} size={36} />
          <span className="text-lg font-bold text-gradient-brand font-display">
            Signals
          </span>
        </Link>
        <SidebarTrigger className="-mr-1 shrink-0" />
      </SidebarHeader>
      <SidebarContent className="bg-sidebar/30 backdrop-blur-sm">
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {navItems.map((item) => {
                const isActive =
                  item.href === "/dashboard"
                    ? pathname === "/dashboard"
                    : pathname.startsWith(item.href);

                return (
                  <SidebarMenuItem key={item.href}>
                    <SidebarMenuButton
                      asChild
                      isActive={isActive}
                      className={cn(
                        "font-display font-medium transition-all duration-200",
                        isActive &&
                          "border-l-2 border-primary bg-primary/8 text-primary",
                      )}
                    >
                      <Link href={item.href}>
                        <item.icon className="h-4 w-4" />
                        <span>{item.title}</span>
                      </Link>
                    </SidebarMenuButton>
                    {item.href === "/dashboard/quarantine" && quarantineCount > 0 ? (
                      <SidebarMenuBadge className="bg-warning/15 text-warning">
                        {quarantineCount > 99 ? "99+" : quarantineCount}
                      </SidebarMenuBadge>
                    ) : null}
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="border-t border-sidebar-border">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              asChild
              isActive={pathname === "/dashboard/settings"}
              className={cn(
                "font-display font-medium transition-all duration-200",
                pathname === "/dashboard/settings" &&
                  "border-l-2 border-primary bg-primary/8 text-primary",
              )}
            >
              <Link href="/dashboard/settings">
                <Settings className="h-4 w-4" />
                <span>Settings</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton
              asChild
              isActive={pathname.startsWith("/dashboard/guide")}
              className={cn(
                "font-display font-medium transition-all duration-200",
                pathname.startsWith("/dashboard/guide") &&
                  "border-l-2 border-primary bg-primary/8 text-primary",
              )}
            >
              <Link href="/dashboard/guide">
                <BookOpen className="h-4 w-4" />
                <span>Guide</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton
              asChild
              isActive={pathname === "/dashboard/help"}
              className={cn(
                "font-display font-medium transition-all duration-200",
                pathname === "/dashboard/help" &&
                  "border-l-2 border-primary bg-primary/8 text-primary",
              )}
            >
              <Link href="/dashboard/help">
                <HelpCircle className="h-4 w-4" />
                <span>Help</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
        <div
          aria-label={`Signals version ${packageMetadata.version}`}
          className="px-2 pt-1 text-center text-xs text-muted-foreground/70"
        >
          v{packageMetadata.version}
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}
