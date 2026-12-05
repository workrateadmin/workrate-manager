import { Link, useLocation } from "wouter";
import { useClerk, useUser } from "@clerk/react";
import { useState } from "react";
import {
  LayoutDashboard, Settings, LogOut, Briefcase, CalendarDays, Inbox,
  FileText, WalletCards, Quote, Sparkles, Hammer,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { SetupBanner } from "@/components/setup-banner";
import { openAssistant } from "@/lib/assistant-events";

type NavItem = { name: string; href: string; icon: LucideIcon };

const desktopNav: NavItem[] = [
  { name: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
  { name: "Enquiries", href: "/enquiries", icon: Inbox },
  { name: "Jobs", href: "/jobs", icon: Briefcase },
  { name: "Quotes", href: "/quotes", icon: Quote },
  { name: "Invoices", href: "/invoices", icon: FileText },
  { name: "Finance", href: "/finance", icon: WalletCards },
  { name: "Schedule", href: "/schedule", icon: CalendarDays },
];

const mobileNav = desktopNav.slice(0, 5);
const mobileMore: NavItem[] = [
  { name: "Finance", href: "/finance", icon: WalletCards },
  { name: "Schedule", href: "/schedule", icon: CalendarDays },
  { name: "Settings", href: "/settings", icon: Settings },
];

function useIsActive() {
  const [location] = useLocation();
  return (href: string) => location === href || location.startsWith(href + "/");
}

function initialFor(user: ReturnType<typeof useUser>["user"]) {
  return user?.firstName?.charAt(0) || user?.primaryEmailAddress?.emailAddress?.charAt(0)?.toUpperCase() || "U";
}

function Logo() {
  return (
    <Link href="/dashboard" className="flex items-center gap-2 transition-opacity hover:opacity-90" data-testid="link-logo">
      <span className="bg-primary text-primary-foreground rounded-lg p-1.5">
        <Hammer className="w-4 h-4" />
      </span>
      <span className="font-extrabold text-lg tracking-tight text-sidebar-foreground">WorkRate</span>
    </Link>
  );
}

const sideItem = (active: boolean) =>
  cn(
    "flex items-center gap-3 h-10 px-3 rounded-lg text-sm font-semibold transition-colors w-full text-left",
    active
      ? "bg-primary/15 text-primary"
      : "text-sidebar-foreground/65 hover:bg-sidebar-accent hover:text-sidebar-foreground",
  );

/* ── Desktop sidebar (md+) ─────────────────────────────────────────────── */
export function Sidebar({ className }: { className?: string }) {
  const isActive = useIsActive();
  const { signOut } = useClerk();
  const { user } = useUser();

  return (
    <aside className={cn("w-60 shrink-0 bg-sidebar text-sidebar-foreground border-r border-sidebar-border flex-col", className)}>
      <div className="h-16 flex items-center px-5">
        <Logo />
      </div>
      <nav className="flex-1 overflow-y-auto px-3 py-2 flex flex-col gap-1" aria-label="Main">
        {desktopNav.map((item) => {
          const active = isActive(item.href);
          return (
            <Link key={item.href} href={item.href} className={sideItem(active)} aria-current={active ? "page" : undefined} data-testid={`nav-${item.name.toLowerCase()}`}>
              <item.icon className="w-4 h-4 shrink-0" />
              {item.name}
            </Link>
          );
        })}
        <div className="my-3 border-t border-sidebar-border" />
        <button type="button" onClick={() => openAssistant()} className={sideItem(false)} data-testid="nav-ask-workrate">
          <Sparkles className="w-4 h-4 shrink-0" />
          Ask WorkRate
        </button>
      </nav>
      <div className="px-3 pb-4 flex flex-col gap-1">
        <Link href="/settings" className={sideItem(isActive("/settings"))} data-testid="nav-settings">
          <Settings className="w-4 h-4 shrink-0" />
          Settings
        </Link>
        <div className="mt-2 flex items-center gap-3 rounded-lg px-3 py-2 bg-sidebar-accent/50">
          <div className="w-8 h-8 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-xs font-bold shrink-0">
            {initialFor(user)}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold truncate">{user?.fullName || user?.firstName || "Account"}</p>
            <p className="text-xs text-sidebar-foreground/55 truncate">{user?.primaryEmailAddress?.emailAddress}</p>
          </div>
          <button
            type="button"
            onClick={() => signOut({ redirectUrl: "/" })}
            className="p-1.5 rounded-md text-sidebar-foreground/55 hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors"
            aria-label="Sign out"
            data-testid="button-sign-out"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </aside>
  );
}

/* ── Mobile top bar ────────────────────────────────────────────────────── */
function MobileHeader({ onMore }: { onMore: () => void }) {
  const { user } = useUser();
  return (
    <header className="md:hidden sticky top-0 z-30 h-14 bg-sidebar border-b border-sidebar-border flex items-center justify-between px-4">
      <Logo />
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => openAssistant()}
          className="min-h-11 px-3 inline-flex items-center gap-1.5 rounded-lg text-sm font-semibold text-sidebar-foreground hover:bg-sidebar-accent"
          aria-label="Open Ask WorkRate assistant"
          data-testid="button-mobile-assistant"
        >
          <Sparkles className="w-4 h-4" /> Ask
        </button>
        <button
          type="button"
          onClick={onMore}
          className="w-11 h-11 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-xs font-bold"
          aria-label="Open menu"
          data-testid="button-mobile-profile"
        >
          {initialFor(user)}
        </button>
      </div>
    </header>
  );
}

/* ── Mobile bottom nav: five most-used areas ───────────────────────────── */
function MobileBottomNav() {
  const isActive = useIsActive();
  return (
    <nav
      className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-sidebar border-t border-sidebar-border pb-[env(safe-area-inset-bottom)]"
      aria-label="Primary"
    >
      <div className="grid grid-cols-5 h-16">
        {mobileNav.map((item) => {
          const active = isActive(item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex flex-col items-center justify-center gap-1 text-xs font-semibold transition-colors",
                active ? "text-primary" : "text-sidebar-foreground/60 hover:text-sidebar-foreground",
              )}
              data-testid={`mobile-nav-${item.name.toLowerCase()}`}
            >
              <span className={cn("flex items-center justify-center w-10 h-7 rounded-lg", active && "bg-primary/15")}>
                <item.icon className="w-5 h-5" />
              </span>
              {item.name}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}

/* ── Mobile "more" sheet: secondary areas, assistant, account ──────────── */
function MobileMoreSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const isActive = useIsActive();
  const { signOut } = useClerk();
  const { user } = useUser();
  const close = () => onOpenChange(false);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="bg-sidebar text-sidebar-foreground border-sidebar-border w-72">
        <SheetHeader className="text-left">
          <SheetTitle className="text-sidebar-foreground">{user?.fullName || user?.firstName || "Account"}</SheetTitle>
          <SheetDescription className="text-sidebar-foreground/60 truncate">{user?.primaryEmailAddress?.emailAddress}</SheetDescription>
        </SheetHeader>
        <nav className="mt-6 flex flex-col gap-1" aria-label="More">
          {mobileMore.map((item) => (
            <Link key={item.href} href={item.href} onClick={close} className={sideItem(isActive(item.href))} data-testid={`mobile-more-${item.name.toLowerCase()}`}>
              <item.icon className="w-4 h-4" /> {item.name}
            </Link>
          ))}
          <button type="button" onClick={() => { close(); openAssistant(); }} className={sideItem(false)} data-testid="mobile-more-ask">
            <Sparkles className="w-4 h-4" /> Ask WorkRate
          </button>
          <div className="my-3 border-t border-sidebar-border" />
          <button type="button" onClick={() => signOut({ redirectUrl: "/" })} className={sideItem(false)} data-testid="mobile-more-sign-out">
            <LogOut className="w-4 h-4" /> Sign out
          </button>
        </nav>
      </SheetContent>
    </Sheet>
  );
}

/* ── Root app layout ───────────────────────────────────────────────────── */
export function AppLayout({ children }: { children: React.ReactNode }) {
  const [moreOpen, setMoreOpen] = useState(false);

  return (
    <div className="min-h-[100dvh] bg-background md:flex">
      <Sidebar className="hidden md:flex sticky top-0 h-[100dvh]" />
      <div className="flex-1 min-w-0 flex flex-col">
        <MobileHeader onMore={() => setMoreOpen(true)} />
        <SetupBanner />
        <main className="flex-1 w-full px-4 sm:px-6 lg:px-8 py-6 md:py-8 pb-36 md:pb-10">
          {children}
        </main>
      </div>
      <MobileBottomNav />
      <MobileMoreSheet open={moreOpen} onOpenChange={setMoreOpen} />
    </div>
  );
}

/** Kept for compatibility: desktop shell no longer uses a top bar. */
export function TopNav() {
  return null;
}
