// The "Check reachability first" box on every compliance-scan form.
const HELP = "Before scanning, check each site: plain request, then a browser load of the start page. Sites that are down are stored as not live and not scanned. Uncheck to save time when you know the sites are online. The check also runs on its own: Start › Reachability check.";

export function ReachabilityBox({ checked, onChange, inline }: { checked: boolean; onChange: (v: boolean) => void; inline?: boolean }) {
  if (inline) return (
    <label className="flex items-center gap-1 text-xs text-zinc-600" title={HELP}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> Check reachability first
    </label>
  );
  return (
    <label className="mb-3 flex items-start gap-2 text-xs text-zinc-600">
      <input type="checkbox" className="mt-0.5" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        Check reachability first, and skip sites that are down (stored as not live, without a full scan).
        <span className="block text-zinc-500">Uncheck to save time when you know the sites are online. The check also runs on its own: Start › Reachability check.</span>
      </span>
    </label>
  );
}
