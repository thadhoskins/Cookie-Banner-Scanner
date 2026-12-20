// The app's frame: sidebar, slim header (site search, Activity, Start, user), the page, and
// the footer with the version. Pages live in monitor/, onetrust/ and admin/.
import { useState, type ReactNode } from "react";
import {
  Activity as ActivityIcon, AlertOctagon, CircleHelp, Cookie, FileCode2, Gauge, Globe, LayoutDashboard, List, ListChecks, Search, Server, Settings as SettingsIcon, Timer, Upload,
  Network,
} from "lucide-react";
import { useLoad } from "../shared/api";
import { CountModeContext } from "../shared/countMode";
import type { CountMode, Meta } from "../shared/types";
import { setCountMode } from "../shared/ui";
import { navigate, toHash, useHashRoute } from "../shared/url";
import { ActivityButton, ActivityProvider } from "./activity";
import { UserMenu } from "./cloud";
import { LocalScanProvider } from "./local";
import { StartMenu, StartProvider } from "./start";
import { Overview } from "../monitor/Overview";
import { SitesView } from "../monitor/Sites";
import { SiteView } from "../monitor/SitePage";
import { IssuesView } from "../monitor/Issues";
import { CookiesView } from "../monitor/Cookies";
import { RunsView } from "../monitor/Scans";
import { UnreachableView } from "../monitor/Reachability";
import { ImportView } from "../admin/Inventory";
import { ScannersPage } from "../admin/Scanners";
import { ActivityPage } from "../admin/ActivityPage";
import { SettingsPage } from "../admin/Settings";
import Schedules from "../onetrust/Schedules";
import Scripts from "../onetrust/Scripts";
import UnknownCookies from "../onetrust/UnknownCookies";
import Coverage from "../onetrust/Coverage";

export const APP_NAME = "Cookie Compliance";

interface NavItem { key: string; label: string; Icon: typeof Gauge }
const NAV: { section?: string; items: NavItem[] }[] = [
  { items: [{ key: "overview", label: "Overview", Icon: LayoutDashboard }, { key: "sites", label: "Sites", Icon: List }] },
  { section: "Monitor", items: [
    { key: "issues", label: "Issues", Icon: AlertOctagon }, { key: "cookies", label: "Cookies", Icon: Cookie },
    { key: "runs", label: "Scans", Icon: ListChecks }, { key: "reachability", label: "Reachability", Icon: Globe },
  ] },
  { section: "OneTrust", items: [
    { key: "onetrust/schedules", label: "Scan schedules", Icon: Timer }, { key: "onetrust/scripts", label: "Script publishing", Icon: FileCode2 },
    { key: "onetrust/cookies", label: "Unknown cookies", Icon: CircleHelp }, { key: "onetrust/coverage", label: "Coverage and onboarding", Icon: Network },
  ] },
  { section: "Admin", items: [
    { key: "inventory", label: "Site inventory", Icon: Upload }, { key: "scanners", label: "Scanners", Icon: Server },
    { key: "activity", label: "Activity and logs", Icon: ActivityIcon }, { key: "settings", label: "Settings", Icon: SettingsIcon },
  ] },
];

// Old addresses keep working: the Unreachable tab is now Reachability, the Site list tab Site inventory.
const ALIAS: Record<string, string> = { unreachable: "reachability", import: "inventory", site: "sites" };

/** The sidebar entry a route belongs to. */
export function navKey(route: string[]): string {
  if (route[0] === "onetrust") return `onetrust/${route[1] || "schedules"}`;
  return ALIAS[route[0]] ?? route[0];
}

function Sidebar({ active }: { active: string }) {
  return (
    <nav aria-label="Main" className="sticky top-0 flex h-screen w-56 shrink-0 flex-col border-r border-zinc-200 bg-white">
      <a href="#/overview" className="flex items-center gap-2 px-4 py-3.5 font-semibold"><Gauge size={18} className="text-sky-700" aria-hidden />{APP_NAME}</a>
      <div className="flex-1 overflow-y-auto px-2 pb-4">
        {NAV.map((g, i) => (
          <div key={i} className="mt-3 first:mt-0">
            {g.section && <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">{g.section}</div>}
            <ul>
              {g.items.map(({ key, label, Icon }) => (
                <li key={key}>
                  <a href={`#/${key}`} aria-current={active === key ? "page" : undefined}
                    className={`flex items-center gap-2 rounded px-2 py-1.5 text-sm ${active === key ? "bg-zinc-900 text-white" : "text-zinc-700 hover:bg-zinc-100"}`}>
                    <Icon size={15} aria-hidden className={active === key ? "" : "text-zinc-500"} />{label}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </nav>
  );
}

function SiteSearch() {
  const [q, setQ] = useState("");
  return (
    <form role="search" className="relative" onSubmit={(e) => { e.preventDefault(); if (q.trim()) { navigate(toHash("sites", { q: q.trim(), online: "all" }).slice(2)); setQ(""); } }}>
      <Search size={14} className="pointer-events-none absolute left-2 top-1.5 text-zinc-400" aria-hidden />
      <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a site" aria-label="Find a site"
        className="w-64 rounded border border-zinc-300 py-1 pl-7 pr-2 text-sm" />
    </form>
  );
}

function Header({ meta }: { meta: Meta | null }) {
  return (
    <header className="sticky top-0 z-20 flex items-center gap-3 border-b border-zinc-200 bg-white/95 px-6 py-2 backdrop-blur">
      <SiteSearch />
      <div className="ml-auto flex items-center gap-3 text-xs text-zinc-600">
        <ActivityButton />
        <StartMenu />
        {meta?.cloud ? <UserMenu user={meta.user} /> : meta && <span className="text-zinc-500" title="Local mode: no sign-in; scans run from this machine.">Local</span>}
      </div>
    </header>
  );
}

function Page({ meta, route, go }: { meta: Meta; route: string[]; go: (to: string) => void }): ReactNode {
  const key = navKey(route);
  switch (key) {
    case "sites": return route[0] === "site" ? <SiteView meta={meta} id={route[1]} initialJ={route[2]} /> : <SitesView meta={meta} go={go} />;
    case "issues": return <IssuesView meta={meta} initial={route[1]} />;
    case "cookies": return <CookiesView meta={meta} focus={route[1]} />;
    case "runs": return <RunsView meta={meta} />;
    case "reachability": return <UnreachableView meta={meta} go={go} />;
    case "inventory": return <ImportView meta={meta} />;
    case "scanners": return <ScannersPage meta={meta} />;
    case "activity": return <ActivityPage meta={meta} />;
    case "settings": return <SettingsPage meta={meta} />;
    case "onetrust/schedules": return <Schedules />;
    case "onetrust/scripts": return <Scripts />;
    case "onetrust/cookies": return <UnknownCookies />;
    case "onetrust/coverage": return <Coverage />;
    default: return <Overview meta={meta} go={go} />;
  }
}

/** The page title in the browser tab. */
function title(key: string) {
  for (const g of NAV) for (const i of g.items) if (i.key === key) return `${i.label} · ${APP_NAME}`;
  return APP_NAME;
}

export default function App() {
  const [route, go] = useHashRoute();
  const meta = useLoad<Meta>("/api/meta", [route[0]]);
  const local = !!meta.data?.localMode;
  // "Count" (Settings): all findings, or confirmed findings only. Remembered in this browser.
  const [modePick, setModePick] = useState<CountMode | null>(() => (localStorage.getItem("countMode") as CountMode | null));
  const mode: CountMode = modePick ?? meta.data?.statusMode ?? "all";
  setCountMode(mode);
  const pickMode = (m: CountMode) => { localStorage.setItem("countMode", m); setModePick(m); };
  const key = navKey(route);
  if (typeof document !== "undefined") document.title = title(key);
  return (
    <CountModeContext.Provider value={{ mode, pickMode }}>
    <LocalScanProvider enabled={local} passes={meta.data?.passes ?? []}>
    <ActivityProvider meta={meta.data}>
    <StartProvider meta={meta.data}>
      <div className="flex min-h-screen bg-zinc-50 text-zinc-900">
        <Sidebar active={key} />
        <div className="flex min-w-0 flex-1 flex-col">
          <Header meta={meta.data} />
          <main key={mode} className="w-full max-w-7xl flex-1 px-6 py-6">
            {!meta.data ? <p className="text-sm text-zinc-500">{meta.error ?? "Loading…"}</p> : <Page meta={meta.data} route={route} go={go} />}
          </main>
          {meta.data?.version && (
            <footer className="px-6 pb-6 pt-2 text-xs text-zinc-500" data-testid="version">
              {APP_NAME} v{meta.data.version.app}{meta.data.version.build ? ` · build ${meta.data.version.build}` : ""} · rules {meta.data.ruleSetVersion}{mode === "confirmed" ? " · counting confirmed findings only" : ""}
            </footer>
          )}
        </div>
      </div>
    </StartProvider>
    </ActivityProvider>
    </LocalScanProvider>
    </CountModeContext.Provider>
  );
}

