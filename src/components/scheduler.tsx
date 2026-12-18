"use client";

import { useEffect, useMemo, useState } from "react";

type Status = { configured: boolean; host?: string; missing: string[]; error?: string };

type Website = {
  domainId: string;
  domainName: string;
  status: string;
  lastScannedDate: string | null;
  scheduledDateOfNextScan: string | null;
  orgName: string;
};

type ScheduleItem = {
  domainId: string;
  geoLocation: "eastus" | "northeurope";
  nextScanDate?: string;
  emailRecipient?: string;
};

type Outcome = { domainId: string; domainName: string; success: boolean; message: string; nextScanDate?: string };

type ScheduleResponse = { dryRun: boolean; requests: ScheduleItem[]; outcomes: Outcome[]; error?: string };

const CHICAGO = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function formatWhen(value: string | null | undefined): string {
  if (!value) return "Not scheduled";
  const date = new Date(value.endsWith("Z") || value.includes("+") ? value : `${value}Z`);
  if (Number.isNaN(date.getTime())) return value;
  return `${CHICAGO.format(date)} CT`;
}

export function Scheduler() {
  const [status, setStatus] = useState<Status | null>(null);
  const [region, setRegion] = useState<"eastus" | "northeurope">("eastus");
  const [stagger, setStagger] = useState(true);
  const [email, setEmail] = useState("");
  const [query, setQuery] = useState("");
  const [websites, setWebsites] = useState<Website[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"websites" | "review" | "apply" | null>(null);
  const [error, setError] = useState("");
  const [review, setReview] = useState<ScheduleItem[] | null>(null);
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null);

  useEffect(() => {
    void fetch("/api/status")
      .then((response) => response.json())
      .then((body: Status) => setStatus(body))
      .catch(() => setStatus({ configured: false, missing: [], error: "Could not read app status." }));
  }, []);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return websites;
    return websites.filter((site) => site.domainName.toLowerCase().includes(needle) || site.orgName.toLowerCase().includes(needle));
  }, [query, websites]);

  const selectedSites = websites.filter((site) => selected.has(site.domainId));

  async function loadWebsites() {
    setBusy("websites");
    setError("");
    setReview(null);
    setOutcomes(null);
    try {
      const response = await fetch("/api/websites");
      const body = (await response.json()) as { websites?: Website[]; error?: string };
      if (!response.ok || !body.websites) throw new Error(body.error || "Could not load websites.");
      setWebsites(body.websites);
      setSelected(new Set(body.websites.map((site) => site.domainId)));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load websites.");
    } finally {
      setBusy(null);
    }
  }

  function payload(dryRun: boolean, confirm: boolean) {
    return {
      domains: selectedSites.map((site) => ({ domainId: site.domainId, domainName: site.domainName })),
      geoLocation: region,
      stagger,
      emailRecipient: email.trim(),
      dryRun,
      confirm,
    };
  }

  async function reviewSchedule() {
    setBusy("review");
    setError("");
    setOutcomes(null);
    try {
      const response = await fetch("/api/schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload(true, false)),
      });
      const body = (await response.json()) as ScheduleResponse;
      if (!response.ok) throw new Error(body.error || "Could not review the schedule.");
      setReview(body.requests);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not review the schedule.");
    } finally {
      setBusy(null);
    }
  }

  async function applySchedule() {
    setBusy("apply");
    setError("");
    try {
      const response = await fetch("/api/schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload(false, true)),
      });
      const body = (await response.json()) as ScheduleResponse;
      if (!response.ok) throw new Error(body.error || "Could not schedule scans.");
      setOutcomes(body.outcomes);
      setReview(body.requests);
      setWebsites((current) =>
        current.map((site) => {
          const outcome = body.outcomes.find((item) => item.domainId === site.domainId && item.success && item.nextScanDate);
          if (!outcome?.nextScanDate) return site;
          const dated = outcome.nextScanDate.endsWith("Z") ? outcome.nextScanDate : `${outcome.nextScanDate}Z`;
          return { ...site, scheduledDateOfNextScan: dated };
        }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not schedule scans.");
    } finally {
      setBusy(null);
    }
  }

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setReview(null);
    setOutcomes(null);
  }

  const alreadyScheduled = websites.filter((site) => site.scheduledDateOfNextScan).length;
  const succeeded = outcomes?.filter((item) => item.success).length ?? 0;
  const failed = outcomes?.filter((item) => !item.success).length ?? 0;

  return (
    <main className="page">
      <header className="masthead">
        <div>
          <h1>Cookie scan schedules</h1>
          <p className="lede">
            Set every Cookie Consent website to one scan per month. OneTrust’s app cannot do this in bulk, so this app calls
            the schedule API with a monthly interval of 1.
          </p>
        </div>
        <div className={status?.configured ? "pill ready" : "pill"}>
          <i />
          {status == null ? "Checking connection" : status.configured ? `Connected to ${status.host}` : "Credentials needed"}
        </div>
      </header>

      {status && !status.configured ? (
        <section className="note setup">
          <strong>Add these app secrets before loading websites.</strong>
          <ul>
            {(status.missing.length > 0 ? status.missing : ["ONETRUST_HOST", "ONETRUST_CLIENT_ID", "ONETRUST_CLIENT_SECRET"]).map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
          <p>
            Create the client credential in OneTrust under Global Settings, in the organization that owns the websites, and
            include the COOKIE scope. <code>ONETRUST_HOST</code> is the app hostname, such as <code>app.onetrust.com</code> or{" "}
            <code>app-eu.onetrust.com</code>.
          </p>
          {status.error ? <p>{status.error}</p> : null}
        </section>
      ) : null}

      <section className="panel">
        <div className="controls">
          <label>
            Scanner region
            <select
              value={region}
              onChange={(event) => {
                setRegion(event.target.value as "eastus" | "northeurope");
                setReview(null);
              }}
            >
              <option value="eastus">East US</option>
              <option value="northeurope">North Europe</option>
            </select>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={stagger}
              onChange={(event) => {
                setStagger(event.target.checked);
                setReview(null);
              }}
            />
            Spread the first scan across the month
          </label>
          <label>
            Notification email
            <input
              type="text"
              value={email}
              placeholder="Optional, comma-separated"
              autoComplete="off"
              onChange={(event) => {
                setEmail(event.target.value);
                setReview(null);
              }}
            />
          </label>
        </div>
        <div className="actions">
          <button className="button primary" type="button" onClick={() => void loadWebsites()} disabled={busy != null || !status?.configured}>
            {busy === "websites" ? "Loading websites" : "Load websites"}
          </button>
        </div>
      </section>

      {error ? <p className="banner error">{error}</p> : null}
      {outcomes ? (
        <p className={failed > 0 ? "banner error" : "banner ok"}>
          Scheduled {succeeded} of {outcomes.length} websites{failed > 0 ? `. ${failed} failed.` : "."}
        </p>
      ) : null}

      {websites.length > 0 ? (
        <>
          <p className="summary">
            <span>{websites.length} websites</span>
            <span>{alreadyScheduled === 1 ? "1 already has a next scan" : `${alreadyScheduled} already have a next scan`}</span>
            <span>{selectedSites.length} selected</span>
            <label className="check">
              <input
                type="checkbox"
                aria-label="Select visible websites"
                checked={visible.length > 0 && visible.every((site) => selected.has(site.domainId))}
                onChange={(event) => {
                  setSelected((current) => {
                    const next = new Set(current);
                    for (const site of visible) {
                      if (event.target.checked) next.add(site.domainId);
                      else next.delete(site.domainId);
                    }
                    return next;
                  });
                  setReview(null);
                  setOutcomes(null);
                }}
              />
              Select visible
            </label>
          </p>
          <label>
            Filter
            <input type="search" value={query} placeholder="Website or organization" onChange={(event) => setQuery(event.target.value)} />
          </label>
          <div className="dock">
            <span>
              {selectedSites.length} selected for one scan per month
              {review == null ? ". Review the schedule before it is written to OneTrust." : ""}
            </span>
            <div className="actions">
              <button className="button" type="button" disabled={busy != null || selectedSites.length === 0} onClick={() => void reviewSchedule()}>
                {busy === "review" ? "Reviewing" : "Review schedule"}
              </button>
              <button className="button primary" type="button" disabled={busy != null || review == null || selectedSites.length === 0} onClick={() => void applySchedule()}>
                {busy === "apply" ? "Scheduling" : "Schedule scans"}
              </button>
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label="Select visible websites"
                      checked={visible.length > 0 && visible.every((site) => selected.has(site.domainId))}
                      onChange={(event) => {
                        setSelected((current) => {
                          const next = new Set(current);
                          for (const site of visible) {
                            if (event.target.checked) next.add(site.domainId);
                            else next.delete(site.domainId);
                          }
                          return next;
                        });
                        setReview(null);
                        setOutcomes(null);
                      }}
                    />
                  </th>
                  <th>Website</th>
                  <th>Status</th>
                  <th>Last scan</th>
                  <th>Next scan</th>
                  <th>Organization</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((site) => (
                  <tr key={site.domainId} className={selected.has(site.domainId) ? "selected" : undefined}>
                    <td data-label="">
                      <input
                        type="checkbox"
                        aria-label={`Select ${site.domainName}`}
                        checked={selected.has(site.domainId)}
                        onChange={() => toggle(site.domainId)}
                      />
                    </td>
                    <td data-label="Website">{site.domainName}</td>
                    <td data-label="Status">{site.status || "—"}</td>
                    <td data-label="Last scan">{formatWhen(site.lastScannedDate)}</td>
                    <td data-label="Next scan">{formatWhen(site.scheduledDateOfNextScan)}</td>
                    <td data-label="Organization">{site.orgName || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      {review ? (
        <section className="review">
          <h2>Monthly schedule</h2>
          <dl>
            <dt>Interval</dt>
            <dd>1 scan per month</dd>
            <dt>Scanner</dt>
            <dd>{region === "eastus" ? "East US" : "North Europe"}</dd>
            <dt>First runs</dt>
            <dd>{stagger ? "Spread over the next 28 days at 09:00 UTC" : "OneTrust chooses the next run"}</dd>
          </dl>
          <p>Scheduling replaces any existing scan schedule on the selected websites. The script tag on each site stays as it is.</p>
          {outcomes ? (
            <table>
              <thead>
                <tr>
                  <th>Website</th>
                  <th>Result</th>
                  <th>Next scan</th>
                </tr>
              </thead>
              <tbody>
                {outcomes.map((item) => (
                  <tr key={item.domainId}>
                    <td>{item.domainName}</td>
                    <td>{item.success ? "Scheduled" : item.message}</td>
                    <td>{formatWhen(item.nextScanDate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Website</th>
                  <th>Next scan</th>
                </tr>
              </thead>
              <tbody>
                {review.map((item) => (
                  <tr key={item.domainId}>
                    <td>{websites.find((site) => site.domainId === item.domainId)?.domainName ?? item.domainId}</td>
                    <td>{item.nextScanDate ? formatWhen(item.nextScanDate) : "Chosen by OneTrust"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      ) : null}
    </main>
  );
}
