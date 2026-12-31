import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { DashboardHeader } from "@/components/dashboard-header";

const at = vi.hoisted(() => ({ path: "" }));
vi.mock("next/navigation", () => ({ usePathname: () => at.path }));
vi.mock("@/components/ui/sidebar", () => ({ SidebarTrigger: () => null, useSidebar: () => ({ isMobile: false, state: "expanded" }) }));

it("calls the companies what the page and the sidebar call them (#935)", () => {
  const trail = (path: string) => {
    at.path = path;
    return renderToStaticMarkup(createElement(DashboardHeader)).match(/<nav.*<\/nav>/)?.[0].replace(/<[^>]+>/g, "");
  };
  expect(trail("/dashboard/organizations")).toBe("Dashboard/Companies");
  expect(trail("/dashboard/organizations/abcdefghij0123456789x")).toBe("Dashboard/Companies");
  expect(trail("/dashboard/contacts")).toBe("Dashboard/Contacts");
  expect(trail("/dashboard")).toBeUndefined();
});
