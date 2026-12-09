"use client";

import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  BarChart3,
  Bell,
  BookOpen,
  Bot,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  CircleUserRound,
  CreditCard,
  FileText,
  FileAudio,
  Globe2,
  Gauge,
  HelpCircle,
  LayoutDashboard,
  KeyRound,
  LockKeyhole,
  LogOut,
  Menu,
  Moon,
  Phone,
  PhoneCall,
  PhoneForwarded,
  MessageCircle,
  MessageSquareText,
  Search,
  Settings,
  Shield,
  SlidersHorizontal,
  Sun,
  UserRound,
  UsersRound,
  Wrench,
  Workflow,
  X,
  type LucideIcon,
} from "lucide-react";
import { useTheme } from "next-themes";
import Image from "next/image";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import * as React from "react";
import {
  Avatar,
  AvatarFallback,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  cn,
} from "@ai-agent-platform/ui";
import { authApi } from "@/lib/auth-api";
import { useAppStore } from "@/store/app-store";
import { useAuthStore } from "@/store/auth-store";

type NavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  roles?: Array<"OWNER" | "ADMIN" | "MEMBER">;
  accent?: string;
};

type NavSection = {
  label: string;
  items: Array<NavItem & { children?: NavItem[] }>;
};

const navigation: NavSection[] = [
  {
    label: "Workspace",
    items: [{ href: "/dashboard", label: "Dashboard", icon: LayoutDashboard, accent: "#35AA2F" }],
  },
  {
    label: "Build",
    items: [
      {
        href: "/agents",
        label: "Agents",
        icon: Bot,
        accent: "#2E9EC4",
        children: [{ href: "/agents", label: "All Agents", icon: Bot, accent: "#2E9EC4" }],
      },
      {
        href: "/knowledge-bases",
        label: "Knowledge Base",
        icon: BookOpen,
        accent: "#FDB515",
        children: [
          { href: "/knowledge-bases", label: "Knowledge Bases", icon: BookOpen, accent: "#FDB515" },
          { href: "/documents", label: "Documents", icon: FileText, accent: "#2E9EC4" },
          { href: "/website-sources", label: "Websites", icon: Globe2, accent: "#2E9EC4" },
          { href: "/faqs", label: "FAQs", icon: HelpCircle, accent: "#FF6B00" },
        ],
      },
      {
        href: "/widgets",
        label: "Widgets",
        icon: MessageCircle,
        accent: "#35AA2F",
        children: [{ href: "/widgets", label: "Website Widgets", icon: MessageCircle, accent: "#35AA2F" }],
      },
    ],
  },
  {
    label: "Operations",
    items: [
      {
        href: "/conversations",
        label: "Conversations",
        icon: Activity,
        accent: "#35AA2F",
        children: [{ href: "/conversations", label: "Chat History", icon: Activity, accent: "#35AA2F" }],
      },
      {
        href: "/communications",
        label: "Communications",
        icon: MessageSquareText,
        accent: "#2E9EC4",
        children: [{ href: "/communications", label: "SMS", icon: MessageSquareText, accent: "#2E9EC4" }],
      },
      {
        href: "/voice/calls",
        label: "Voice",
        icon: PhoneCall,
        accent: "#FF6B00",
        children: [
          { href: "/voice/calls", label: "Calls", icon: PhoneCall, accent: "#FF6B00" },
          { href: "/outbound-calls", label: "Outbound AI Calls", icon: PhoneCall, accent: "#FF6B00" },
          { href: "/bulk-calling", label: "Bulk Calling", icon: UsersRound, accent: "#FDB515" },
          { href: "/campaigns", label: "Campaigns", icon: UsersRound, accent: "#FDB515" },
          { href: "/voice/recordings", label: "Recordings", icon: FileAudio, accent: "#FF6B00" },
          { href: "/voice/transcripts", label: "Transcripts", icon: FileText, accent: "#2E9EC4" },
          { href: "/voice/phone-numbers", label: "Phone Numbers", icon: Phone, accent: "#2E9EC4" },
          { href: "/voice/existing-numbers", label: "Existing Numbers", icon: PhoneForwarded, accent: "#2E9EC4" },
          { href: "/voice/port-requests", label: "Port Requests", icon: Phone, accent: "#FDB515" },
        ],
      },
      {
        href: "/tools",
        label: "Tools",
        icon: Wrench,
        accent: "#2E9EC4",
        children: [{ href: "/tools", label: "AI Actions", icon: Wrench, accent: "#2E9EC4" }],
      },
      {
        href: "/automations",
        label: "Automations",
        icon: Workflow,
        accent: "#FF6B00",
        children: [
          { href: "/automations", label: "My Workflows", icon: Workflow, accent: "#FF6B00" },
          { href: "/automations/templates", label: "Template Library", icon: BookOpen, accent: "#FDB515" },
          { href: "/automations/builder", label: "Workflow Builder", icon: Wrench, accent: "#2E9EC4" },
        ],
      },
      {
        href: "/leads",
        label: "Leads",
        icon: UsersRound,
        accent: "#2E9EC4",
        children: [
          { href: "/customers", label: "Customers", icon: CircleUserRound, accent: "#2E9EC4" },
          { href: "/leads", label: "Leads", icon: UsersRound, accent: "#2E9EC4" },
          { href: "/leads/imports", label: "Lead Imports", icon: FileText, accent: "#FDB515" },
          { href: "/contacts", label: "Contacts", icon: CircleUserRound, accent: "#35AA2F" },
        ],
      },
      {
        href: "/appointments/calendar",
        label: "Appointments",
        icon: CalendarDays,
        accent: "#FDB515",
        children: [
          { href: "/appointments/calendar", label: "Calendar", icon: CalendarDays, accent: "#FDB515" },
          { href: "/appointments/bookings", label: "Bookings", icon: FileText, accent: "#FF6B00" },
        ],
      },
    ],
  },
  {
    label: "Insights",
    items: [
      {
        href: "/analytics",
        label: "Analytics",
        icon: BarChart3,
        accent: "#FF6B00",
        children: [{ href: "/analytics", label: "Overview", icon: BarChart3, accent: "#FF6B00" }],
      },
    ],
  },
  {
    label: "Settings",
    items: [
      {
        href: "/settings/organization",
        label: "Settings",
        icon: Settings,
        accent: "#64748B",
        children: [
          { href: "/settings/organization", label: "Organization", icon: UsersRound, accent: "#64748B" },
          { href: "/settings/profile", label: "Profile", icon: UserRound, accent: "#2E9EC4" },
          { href: "/settings/security", label: "Security", icon: LockKeyhole, accent: "#DC2626" },
          { href: "/settings/prompts", label: "Prompt Templates", icon: SlidersHorizontal, accent: "#FDB515" },
          { href: "/settings/integrations", label: "Integrations", icon: KeyRound, accent: "#7C3AED", roles: ["OWNER", "ADMIN"] },
        ],
      },
      {
        href: "/billing",
        label: "Billing",
        icon: CreditCard,
        accent: "#35AA2F",
        roles: ["OWNER", "ADMIN"],
        children: [
          { href: "/billing", label: "Subscription", icon: CreditCard, accent: "#35AA2F" },
          { href: "/plans", label: "Plans", icon: CreditCard, accent: "#2E9EC4" },
          { href: "/usage", label: "Usage", icon: Gauge, accent: "#FDB515" },
        ],
      },
    ],
  },
];

const pageTitles = new Map<string, string>([
  ["/dashboard", "Dashboard"],
  ["/agents", "Agents"],
  ["/knowledge-bases", "Knowledge Bases"],
  ["/documents", "Documents"],
  ["/knowledge/documents", "Documents"],
  ["/knowledge/websites", "Websites"],
  ["/website-sources", "Websites"],
  ["/faqs", "FAQs"],
  ["/widgets", "Widgets"],
  ["/conversations", "Conversations"],
  ["/conversations/history", "Chat history"],
  ["/communications", "Communications"],
  ["/voice", "Voice"],
  ["/voice/calls", "Calls"],
  ["/outbound-calls", "Outbound AI calls"],
  ["/campaigns", "Outbound campaigns"],
  ["/voice/recordings", "Recordings"],
  ["/voice/transcripts", "Transcripts"],
  ["/voice/phone-numbers", "Phone numbers"],
  ["/voice/existing-numbers", "Existing numbers"],
  ["/voice/port-requests", "Port requests"],
  ["/tools", "Tools"],
  ["/automations", "Automations"],
  ["/automations/templates", "Workflow Templates"],
  ["/automations/builder", "Workflow Builder"],
  ["/leads", "Leads"],
  ["/leads/imports", "Lead Imports"],
  ["/customers", "Customers"],
  ["/contacts", "Contacts"],
  ["/appointments/calendar", "Calendar"],
  ["/appointments/bookings", "Bookings"],
  ["/analytics", "Analytics"],
  ["/billing", "Billing"],
  ["/bulk-calling", "Bulk Calling"],
  ["/plans", "Plans"],
  ["/usage", "Usage"],
  ["/settings", "Settings"],
  ["/settings/organization", "Organization settings"],
  ["/settings/profile", "Profile"],
  ["/settings/security", "Security"],
  ["/settings/prompts", "Prompt Templates"],
  ["/settings/integrations", "Integrations"],
]);

export function DashboardShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const mobileSidebarOpen = useAppStore((state) => state.mobileSidebarOpen);
  const sidebarCollapsed = useAppStore((state) => state.sidebarCollapsed);
  const setMobileSidebarOpen = useAppStore((state) => state.setMobileSidebarOpen);
  const setCurrentOrganization = useAuthStore((state) => state.setCurrentOrganization);

  useQuery({
    queryKey: ["organization", "current"],
    queryFn: async () => {
      const organization = await authApi.currentOrganization();
      setCurrentOrganization(organization);
      return organization;
    },
  });

  return (
    <div className="workspace-shell min-h-svh bg-slate-50 text-slate-950">
      <Sidebar variant="desktop" pathname={pathname} />

      {mobileSidebarOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <button
            aria-label="Close navigation"
            className="absolute inset-0 bg-black/40"
            onClick={() => setMobileSidebarOpen(false)}
          />
          <Sidebar variant="mobile" pathname={pathname} />
        </div>
      ) : null}

      <div
        className={cn(
          "min-h-svh transition-[padding] duration-200",
          sidebarCollapsed ? "lg:pl-[60px]" : "lg:pl-[180px]",
        )}
      >
        <TopNav pathname={pathname} />
        <main className="w-full px-4 py-3">
          <div className="space-y-4">{children}</div>
        </main>
      </div>
    </div>
  );
}

function Sidebar({ pathname, variant }: { pathname: string; variant: "desktop" | "mobile" }) {
  const sidebarCollapsed = useAppStore((state) => state.sidebarCollapsed);
  const toggleSidebarCollapsed = useAppStore((state) => state.toggleSidebarCollapsed);
  const setMobileSidebarOpen = useAppStore((state) => state.setMobileSidebarOpen);
  const user = useAuthStore((state) => state.user);
  const organization = useAuthStore((state) => state.currentOrganization);
  const collapsed = variant === "desktop" && sidebarCollapsed;

  return (
    <aside
      className={cn(
        "fixed inset-y-0 left-0 z-40 flex flex-col overflow-hidden border-r border-slate-200/90 bg-white/95 text-slate-700 shadow-xl shadow-slate-950/[0.06] backdrop-blur transition-[width,transform] duration-300",
        variant === "mobile" && "w-[280px] max-w-[calc(100vw-2rem)]",
        variant === "desktop" && "hidden lg:flex",
        variant === "desktop" && (collapsed ? "w-[60px]" : "w-[180px]"),
      )}
    >
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_20%_0%,rgba(255,107,0,0.08),transparent_28%),radial-gradient(circle_at_100%_40%,rgba(46,158,196,0.09),transparent_34%),linear-gradient(180deg,rgba(255,255,255,0.94),rgba(248,250,252,0.9))]" />
      <div className="relative flex h-12 items-center justify-between border-b border-slate-200/80 px-3">
        <Link
          href="/dashboard"
          className={cn("flex min-w-0 items-center gap-2", collapsed && "justify-center")}
          title="Zodo AI"
          onClick={() => setMobileSidebarOpen(false)}
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white shadow-sm shadow-slate-950/[0.04]">
            <Image
              src="/brand/yoursoft-favicon.png"
              alt=""
              aria-hidden="true"
              width={24}
              height={24}
              className="h-6 w-6 object-contain"
            />
          </span>
          {!collapsed ? (
            <span className="min-w-0">
              <span className="block truncate text-sm font-bold tracking-tight text-slate-950">Zodo AI</span>
              <span className="block truncate text-[10px] font-medium uppercase tracking-[0.18em] text-slate-500">
                Workspace
              </span>
            </span>
          ) : null}
        </Link>
        {variant === "mobile" ? (
          <Button variant="ghost" size="icon" className="text-slate-500 hover:bg-slate-100 hover:text-slate-950" onClick={() => setMobileSidebarOpen(false)}>
            <X className="h-5 w-5" aria-hidden="true" />
            <span className="sr-only">Close sidebar</span>
          </Button>
        ) : null}
      </div>

      <div className={cn("relative border-b border-slate-200/80 p-2", collapsed && "px-2")}>
        <div
          className={cn(
            "rounded-xl border border-slate-200 bg-white p-2 shadow-sm shadow-slate-950/[0.03]",
            collapsed && "p-2 text-center",
          )}
        >
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-[#FF6B00] via-[#FDB515] to-[#35AA2F] text-xs font-semibold text-white shadow-sm">
              {organization?.name?.[0]?.toUpperCase() ?? "W"}
            </span>
            {!collapsed ? (
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold text-slate-950">{organization?.name ?? "Workspace"}</p>
                <p className="truncate text-[10px] text-slate-500">
                  {user?.role ?? "MEMBER"} role
                </p>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <nav className="relative min-h-0 flex-1 overflow-y-auto px-2 py-3">
        {navigation.map((section) => (
          <div key={section.label} className="mb-4 last:mb-0">
            {!collapsed ? (
              <p className="mb-1.5 px-2 text-[10px] font-bold uppercase tracking-[0.16em] text-slate-400">
                {section.label}
              </p>
            ) : null}
            <div className="space-y-1">
              {section.items.map((item) => (
                <SidebarItem
                  key={item.href}
                  item={item}
                  pathname={pathname}
                  collapsed={collapsed}
                  closeMobile={() => setMobileSidebarOpen(false)}
                />
              ))}
            </div>
          </div>
        ))}
      </nav>

      {variant === "desktop" ? (
        <div className="relative border-t border-slate-200/80 p-2">
          <Button
            variant="ghost"
            className={cn("h-9 w-full justify-start text-slate-500 hover:bg-slate-100 hover:text-slate-950", collapsed && "justify-center px-0")}
            onClick={toggleSidebarCollapsed}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {collapsed ? (
              <ChevronsRight className="h-4 w-4" aria-hidden="true" />
            ) : (
              <ChevronsLeft className="h-4 w-4" aria-hidden="true" />
            )}
            {!collapsed ? <span>Collapse</span> : <span className="sr-only">Expand</span>}
          </Button>
        </div>
      ) : null}
    </aside>
  );
}

function SidebarItem({
  item,
  pathname,
  collapsed,
  closeMobile,
}: {
  item: NavItem & { children?: NavItem[] };
  pathname: string;
  collapsed: boolean;
  closeMobile: () => void;
}) {
  const active = isActive(pathname, item.href, item.children);
  const [open, setOpen] = React.useState(active);
  const Icon = item.icon;
  const hasChildren = Boolean(item.children?.length);
  const accent = item.accent ?? "#2E9EC4";

  React.useEffect(() => {
    if (active) {
      setOpen(true);
    }
  }, [active]);

  if (collapsed || !hasChildren) {
    return (
      <Link
        href={item.href}
        title={item.label}
        onClick={closeMobile}
        className={cn(
          "group relative flex h-9 items-center gap-2 rounded-lg px-2 text-xs font-semibold text-slate-600 transition-all duration-200 hover:bg-slate-100 hover:text-slate-950",
          collapsed && "justify-center px-0",
          active && "bg-white text-slate-950 shadow-sm ring-1 ring-slate-200",
        )}
      >
        {active ? (
          <span
            className="absolute left-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-r-full"
            style={{ backgroundColor: accent }}
          />
        ) : null}
        <span
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors",
            active ? "bg-slate-50" : "bg-transparent group-hover:bg-white",
          )}
          style={active ? { color: accent } : undefined}
        >
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        {!collapsed ? item.label : <span className="sr-only">{item.label}</span>}
      </Link>
    );
  }

  return (
    <div>
      <button
        className={cn(
          "group relative flex h-9 w-full items-center gap-2 rounded-lg px-2 text-left text-xs font-semibold text-slate-600 transition-all duration-200 hover:bg-slate-100 hover:text-slate-950",
          active && "bg-white text-slate-950 shadow-sm ring-1 ring-slate-200",
        )}
        onClick={() => setOpen((value) => !value)}
      >
        {active ? (
          <span
            className="absolute left-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-r-full"
            style={{ backgroundColor: accent }}
          />
        ) : null}
        <span
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors",
            active ? "bg-slate-50" : "bg-transparent group-hover:bg-white",
          )}
          style={active ? { color: accent } : undefined}
        >
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
        )}
      </button>
      <div
        className={cn(
          "grid transition-[grid-template-rows] duration-200",
          open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        <div className="overflow-hidden">
          <div className="ml-4 mt-1 space-y-1 border-l border-slate-200 pl-2">
            {item.children?.map((child) => {
              const childActive = pathname === child.href;
              const ChildIcon = child.icon;
              const childAccent = child.accent ?? accent;
              return (
                <Link
                  key={child.href}
                  href={child.href}
                  onClick={closeMobile}
                  className={cn(
                    "group flex h-8 items-center gap-2 rounded-lg px-2 text-[11px] font-medium text-slate-500 transition-all duration-200 hover:bg-slate-100 hover:text-slate-950",
                    childActive &&
                      "bg-white text-slate-950 shadow-sm ring-1 ring-slate-200",
                  )}
                >
                  <ChildIcon
                    className="h-3.5 w-3.5"
                    style={childActive ? { color: childAccent } : undefined}
                    aria-hidden="true"
                  />
                  {child.label}
                </Link>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function TopNav({ pathname }: { pathname: string }) {
  const setMobileSidebarOpen = useAppStore((state) => state.setMobileSidebarOpen);
  const toggleSidebarCollapsed = useAppStore((state) => state.toggleSidebarCollapsed);
  const pageTitle = pageTitles.get(pathname) ?? "Workspace";
  const breadcrumbs = buildBreadcrumbs(pathname);

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/90 shadow-sm shadow-slate-950/[0.03] backdrop-blur">
      <div className="flex h-12 items-center gap-2 px-4">
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 text-slate-600 hover:bg-slate-100 hover:text-slate-950 lg:hidden"
          onClick={() => setMobileSidebarOpen(true)}
        >
          <Menu className="h-4 w-4" aria-hidden="true" />
          <span className="sr-only">Open sidebar</span>
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="hidden h-8 w-8 text-slate-600 hover:bg-slate-100 hover:text-slate-950 lg:inline-flex"
          onClick={toggleSidebarCollapsed}
        >
          <Menu className="h-4 w-4" aria-hidden="true" />
          <span className="sr-only">Toggle sidebar</span>
        </Button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-bold text-slate-900">{pageTitle}</h1>
          <div className="hidden items-center gap-1 text-[11px] text-slate-500 sm:flex">
            {breadcrumbs.map((crumb, index) => (
              <React.Fragment key={crumb.href}>
                {index > 0 ? <ChevronRight className="h-3 w-3" aria-hidden="true" /> : null}
                <Link
                  className="truncate hover:text-slate-900"
                  href={crumb.href}
                >
                  {crumb.label}
                </Link>
              </React.Fragment>
            ))}
          </div>
        </div>
        <GlobalSearch />
        <NotificationsMenu />
        <Button variant="ghost" size="icon" asChild className="hidden h-8 w-8 text-slate-600 hover:bg-slate-100 hover:text-slate-950 sm:inline-flex">
          <Link href="/settings/organization">
            <Settings className="h-4 w-4" aria-hidden="true" />
            <span className="sr-only">Settings</span>
          </Link>
        </Button>
        <UserMenu />
      </div>
    </header>
  );
}

function GlobalSearch() {
  return (
    <button className="hidden h-8 w-full max-w-xs items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-left text-xs text-slate-500 transition-colors hover:bg-white md:flex">
      <Search className="h-4 w-4" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">Search workspace</span>
      <span className="rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
        ⌘K
      </span>
    </button>
  );
}

function NotificationsMenu() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="relative h-8 w-8 text-slate-600 hover:bg-slate-100 hover:text-slate-950">
          <Bell className="h-4 w-4" aria-hidden="true" />
          <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-[#35AA2F] ring-2 ring-white" />
          <span className="sr-only">Notifications</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="z-50 w-80 rounded-xl border border-slate-200 bg-white p-2 text-sm shadow-xl shadow-slate-950/10"
      >
        <DropdownMenuLabel className="px-2 py-2 text-sm font-bold text-slate-900">
          Notifications
        </DropdownMenuLabel>
        <DropdownMenuSeparator className="my-1 h-px bg-slate-200" />
        <div className="px-3 py-8 text-center">
          <span className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-[#EAF7FB] text-[#247F9E]">
            <Bell className="h-5 w-5" aria-hidden="true" />
          </span>
          <p className="mt-3 text-sm font-semibold text-slate-900">No notifications</p>
          <p className="mt-1 text-xs leading-5 text-slate-500">
            Alerts for calls, agents, and billing will appear here.
          </p>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function UserMenu() {
  const router = useRouter();
  const user = useAuthStore((state) => state.user);
  const organization = useAuthStore((state) => state.currentOrganization);
  const { theme, setTheme } = useTheme();
  const initials = `${user?.firstName?.[0] ?? "A"}${user?.lastName?.[0] ?? "P"}`.toUpperCase();
  const fullName = user ? `${user.firstName} ${user.lastName}` : "Platform Admin";
  const nextTheme = theme === "dark" ? "light" : "dark";

  async function handleLogout() {
    await authApi.logout();
    router.replace("/login");
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="h-8 gap-2 rounded-lg px-1.5 text-slate-700 hover:bg-slate-100 hover:text-slate-950">
          <Avatar className="h-7 w-7">
            <AvatarFallback className="bg-gradient-to-br from-[#2E9EC4] via-[#35AA2F] to-[#FDB515] text-xs font-bold text-white">{initials}</AvatarFallback>
          </Avatar>
          <span className="hidden max-w-28 truncate text-xs font-semibold sm:inline">{fullName}</span>
          <ChevronDown className="hidden h-3.5 w-3.5 text-slate-500 sm:block" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="z-50 w-72 rounded-xl border border-slate-200 bg-white p-1 text-sm shadow-xl shadow-slate-950/10"
      >
        <DropdownMenuLabel className="p-3">
          <div className="flex items-start gap-3">
            <Avatar>
              <AvatarFallback>{initials}</AvatarFallback>
            </Avatar>
            <div className="min-w-0">
              <p className="truncate text-sm font-bold text-slate-900">{fullName}</p>
              <p className="truncate text-xs font-normal text-slate-500">
                {user?.email ?? "Signed in"}
              </p>
              <p className="mt-2 truncate text-xs font-normal text-slate-500">
                {organization?.name ?? "Workspace"} · {user?.role ?? "MEMBER"}
              </p>
            </div>
          </div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator className="my-1 h-px bg-slate-200" />
        <DropdownLink href="/settings/profile" icon={UserRound} label="View Profile" />
        <DropdownLink
          href="/settings/organization"
          icon={UsersRound}
          label="Organization Settings"
        />
        <DropdownLink href="/settings/security" icon={Shield} label="Security Settings" />
        <DropdownMenuItem
          className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-2 text-slate-700 outline-none hover:bg-slate-100"
          onSelect={() => setTheme(nextTheme)}
        >
          {theme === "dark" ? (
            <Sun className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Moon className="h-4 w-4" aria-hidden="true" />
          )}
          {theme === "dark" ? "Light Mode" : "Dark Mode"}
        </DropdownMenuItem>
        <DropdownMenuSeparator className="my-1 h-px bg-slate-200" />
        <DropdownMenuItem
          className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-2 text-red-600 outline-none hover:bg-red-50"
          onSelect={handleLogout}
        >
          <LogOut className="h-4 w-4" aria-hidden="true" />
          Logout
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DropdownLink({
  href,
  icon: Icon,
  label,
}: {
  href: string;
  icon: LucideIcon;
  label: string;
}) {
  return (
    <DropdownMenuItem asChild>
      <Link
        href={href}
        className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-2 text-slate-700 outline-none hover:bg-slate-100"
      >
        <Icon className="h-4 w-4" aria-hidden="true" />
        {label}
      </Link>
    </DropdownMenuItem>
  );
}

function isActive(pathname: string, href: string, children?: NavItem[]) {
  if (pathname === href) {
    return true;
  }

  return children?.some((child) => pathname === child.href) ?? false;
}

function buildBreadcrumbs(pathname: string) {
  const segments = pathname.split("/").filter(Boolean);
  const crumbs = [{ href: "/dashboard", label: "Home" }];
  let current = "";

  for (const segment of segments) {
    current += `/${segment}`;
    if (current === "/dashboard") {
      continue;
    }
    crumbs.push({
      href: current,
      label: pageTitles.get(current) ?? titleize(segment),
    });
  }

  return crumbs;
}

function titleize(value: string) {
  return value
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}
