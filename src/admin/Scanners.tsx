// Admin > Scanners: where scans run from. In the cloud, the regional scanners (approve or
// disable them); locally, this machine and the location check.
import { useState } from "react";
import type { Meta } from "../shared/types";
import { Card } from "../shared/ui";
import { ScannerPanel, type CloudMeta } from "../shell/cloud";
import { LocationPanel, passName } from "../shell/local";

export function ScannersPage({ meta }: { meta: Meta }) {
  const [cloud, setCloud] = useState<CloudMeta | undefined>(meta.cloud);
  return (
    <div className="space-y-4">
      {cloud ? (
        <Card title="Scanners">
          <ScannerPanel cloud={cloud} user={meta.user} onChange={(scanners) => setCloud({ ...cloud, scanners })} />
          <p className="mt-3 text-xs text-zinc-500">Scanners register themselves when deployed; an admin approves them before the hub sends them jobs. The home scanner ({cloud.homePass}) also confirms offline sites for the reachability check.</p>
        </Card>
      ) : (
        <Card title="This machine is the scanner">
          <p className="mb-3 text-sm text-zinc-700">In local mode scans run from this machine. Its location decides which pass a scan counts for; connect a VPN to scan another region.</p>
          <LocationPanel />
        </Card>
      )}
      <Card title="Passes">
        <ol className="list-decimal space-y-0.5 pl-5 text-sm text-zinc-700">
          {meta.passes.map((p) => <li key={p.id}><span className="font-medium">{passName(p)}</span> → {meta.jurisdictions.find((j) => j.id === p.jurisdiction)?.name}. Network: {p.network}.</li>)}
        </ol>
      </Card>
    </div>
  );
}
