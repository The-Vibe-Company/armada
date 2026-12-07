import { LogOutIcon } from "lucide-react";
import { type CSSProperties, cache, type ReactNode, Suspense } from "react";
import { AppSidebar, DesktopSidebarTrigger, SignOutForm } from "@/components/app-sidebar";
import { CommandMenu } from "@/components/command-menu";
import { NavLinks } from "@/components/nav-links";
import { OrgSwitcher } from "@/components/org-switcher";
import { SandboxLaunchAction } from "@/components/sandbox-launch-action";
import { ShellSearch, ShellToolbar } from "@/components/shell-toolbar";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { SidebarProvider } from "@/components/ui/sidebar";
import { Toaster } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { selectedOrganization } from "@/lib/data/selected-org";
import { listMemberships, requireViewer } from "@/lib/data/viewer";
import { readLiveSandboxes } from "@/lib/live-sandboxes";
import { createClient } from "@/lib/supabase/server";

/**
 * The signed-in shell: the organization in scope and the navigation on the left (on top on a phone), the page on
 * the right, toasts over both. The public pages do not use this layout, and it adds no global styles.
 */
export default function AppLayout({ children }: { children: ReactNode }) {
  const header = (
    <div className="space-y-2 px-3 pt-3 pb-2">
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <Suspense fallback={<div aria-hidden className="h-11" />}>
            <ShellOrgSwitcher />
          </Suspense>
        </div>
        <DesktopSidebarTrigger />
      </div>
      <ShellSearch />
    </div>
  );
  const shell = (
    <SidebarProvider
      data-shell
      style={{ "--sidebar-width": "244px" } as CSSProperties}
      className="min-h-dvh flex-col md:flex-row max-md:[&:has(main_[data-page-launch])_[data-shell-launch]]:hidden"
    >
      <AppSidebar
        header={header}
        launch={
          <div data-shell-launch className="px-3 pb-2 group-data-[state=collapsed]:px-2">
            <SandboxLaunchAction shortcut />
          </div>
        }
        footer={
          <div className="flex items-center gap-2.5">
            <Suspense fallback={<div aria-hidden className="h-8 flex-1" />}>
              <ShellViewer />
            </Suspense>
            <ThemeToggle />
            <SignOut compact />
          </div>
        }
      >
        <Suspense fallback={<NavLinks className="px-3 pb-4" />}>
          <ShellNavigation />
        </Suspense>
      </AppSidebar>
      <Suspense fallback={null}>
        <ShellCommandMenu />
      </Suspense>
      <Toaster />
      <main className="min-w-0 flex-1">
        <ShellToolbar
          organization={
            <Suspense fallback="Armada">
              <ShellOrganizationName />
            </Suspense>
          }
          launch={<SandboxLaunchAction />}
        />
        <div data-shell-content className="mx-auto w-full max-w-[1360px] space-y-6 px-5 py-5 md:px-7 md:py-6">
          {children}
        </div>
      </main>
    </SidebarProvider>
  );
  return (
    <TooltipProvider delayDuration={350} skipDelayDuration={300}>
      {shell}
    </TooltipProvider>
  );
}

async function ShellOrgSwitcher() {
  const [viewer, supabase, selected] = await Promise.all([requireViewer(), createClient(), selectedOrganization()]);
  const memberships = await listMemberships(supabase, viewer.id);
  return <OrgSwitcher memberships={memberships} selected={selected?.org.id ?? null} role={selected?.role ?? null} />;
}

async function ShellOrganizationName() {
  const selected = await selectedOrganization();
  return selected?.org.name ?? "Armada";
}

async function ShellViewer() {
  const { email } = await requireViewer();
  return (
    <>
      <span
        aria-hidden="true"
        className="flex size-7 shrink-0 items-center justify-center rounded-full border bg-[var(--raised)] text-[11px] font-semibold text-muted-foreground uppercase"
      >
        {email.charAt(0)}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-medium">{email.split("@")[0]}</p>
        <p className="truncate font-mono text-[11px] text-[var(--faint)]" title={email}>
          {email}
        </p>
      </div>
    </>
  );
}

function SignOut({ compact = false }: { compact?: boolean }) {
  return (
    <SignOutForm>
      <Button type="submit" variant="ghost" size={compact ? "icon" : "sm"} aria-label="Sign out">
        <LogOutIcon />
        {!compact && "Sign out"}
      </Button>
    </SignOutForm>
  );
}

// Share the live read between the sidebar and palette within this server render.
const readShellFleet = cache(async (organizationId: string | null) =>
  organizationId ? readLiveSandboxes(await createClient(), organizationId) : null,
);

async function ShellCommandMenu() {
  const selected = await selectedOrganization();
  const scope = { organizationId: selected?.org.id ?? null, organizationAdmin: selected?.role === "admin" };
  return (
    <Suspense fallback={<CommandMenu {...scope} />}>
      <LiveCommandMenu {...scope} />
    </Suspense>
  );
}

type ShellScope = { organizationId: string | null; organizationAdmin: boolean };

async function LiveCommandMenu(scope: ShellScope) {
  return <CommandMenu {...scope} initialLive={await readShellFleet(scope.organizationId)} />;
}

async function ShellNavigation() {
  const selected = await selectedOrganization();
  const scope = { organizationId: selected?.org.id ?? null, organizationAdmin: selected?.role === "admin" };
  return (
    <Suspense fallback={<NavLinks {...scope} className="px-3 pb-4" />}>
      <LiveNavigation {...scope} />
    </Suspense>
  );
}

async function LiveNavigation(scope: ShellScope) {
  return <NavLinks {...scope} className="px-3 pb-4" initialLive={await readShellFleet(scope.organizationId)} />;
}
