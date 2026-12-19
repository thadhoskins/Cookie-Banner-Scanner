"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  combinedPublishStatus,
  needsScriptPublish,
  publishNeedsReason,
  type ScriptChannelDetails,
  type ScriptPublishRow,
} from "@/lib/scripts";
import type { PublishOutcome, PublishRequestItem } from "@/lib/publish";

type Status = { configured: boolean; host?: string; missing: string[]; error?: string };

type ListFilter = "all" | "needs" | "published";

type PublishResponse = {
  dryRun: boolean;
  requests: PublishRequestItem[];
  outcomes: PublishOutcome[];
  error?: string;
};

const CHICAGO = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function formatWhen(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value.endsWith("Z") || value.includes("+") ? value : `${value}Z`);
  if (Number.isNaN(date.getTime())) return value;
  return `${CHICAGO.format(date)} CT`;
}

function channelSummary(channel: ScriptChannelDetails): { status: string; when: string; version: string | null } {
  return {
    status: channel.publishStatus ?? "—",
    when: formatWhen(channel.publishDate),
    version: channel.publishVersion,
  };
}

function statusFlagClass(label: string): string {
  const lower = label.toLowerCase();
  if (lower.includes("publishing") || lower.includes("waiting")) return "needs";
  if (lower.includes("failed") || lower.includes("draft") || lower.includes("unknown")) return "needs";
  if (lower === "both published") return "just";
  return "muted";
}

export function ScriptPublish() {
  const [status, setStatus] = useState<Status | null>(null);
  const [scriptType, setScriptType] = useState<"production" | "test">("production");
  const [publishTestFirst, setPublishTestFirst] = useState(true);
  const [query, setQuery] = useState("");
  const [listFilter, setListFilter] = useState<ListFilter>("all");
  const [rows, setRows] = useState<ScriptPublishRow[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"load" | "review" | "apply" | null>(null);
  const [error, setError] = useState("");
  const [review, setReview] = useState<PublishRequestItem[] | null>(null);
  const [outcomes, setOutcomes] = useState<PublishOutcome[] | null>(null);
  const loadSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    void fetch("/api/status")
      .then((response) => response.json())
      .then((body: Status) => setStatus(body))
      .catch(() => setStatus({ configured: false, missing: [], error: "Could not read app status." }));
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      const needs = needsScriptPublish(row);
      if (listFilter === "needs" && !needs) return false;
      if (listFilter === "published" && needs) return false;
      if (!needle) return true;
      return row.domainName.toLowerCase().includes(needle) || row.orgName.toLowerCase().includes(needle);
    });
  }, [rows, query, listFilter]);

  const selectedSites = visible.filter((row) => selected.has(row.domainId));
  const needsCount = rows.filter((row) => needsScriptPublish(row)).length;
  const reviewMatchesSelection = useMemo(() => {
    if (review == null || review.length === 0) return false;
    if (review.length !== selectedSites.length) return false;
    const ids = new Set(selectedSites.map((site) => site.domainId.toLowerCase()));
    return review.every((item) => ids.has(item.domainId.toLowerCase()));
  }, [review, selectedSites]);

  function clearReviewState() {
    setReview(null);
    setOutcomes(null);
  }

  async function loadScripts() {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++loadSeq.current;
    setBusy("load");
    setError("");
    clearReviewState();
    try {
      const response = await fetch("/api/scripts", { signal: controller.signal });
      const body = (await response.json()) as { scripts?: ScriptPublishRow[]; error?: string };
      if (seq !== loadSeq.current) return;
      if (!response.ok || !body.scripts) throw new Error(body.error || "Could not load script publish status.");
      setRows(body.scripts);
      setSelected(new Set(body.scripts.filter((row) => needsScriptPublish(row)).map((row) => row.domainId)));
    } catch (cause) {
      if (seq !== loadSeq.current) return;
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setError(cause instanceof Error ? cause.message : "Could not load script publish status.");
    } finally {
      if (seq === loadSeq.current) setBusy(null);
    }
  }

  function payload(dryRun: boolean, confirm: boolean) {
    return {
      domains: selectedSites.map((site) => ({ domainId: site.domainId, domainName: site.domainName })),
      scriptType,
      publishTestFirst: scriptType === "production" ? publishTestFirst : false,
      dryRun,
      confirm,
    };
  }

  async function reviewPublish() {
    setBusy("review");
    setError("");
    setOutcomes(null);
    try {
      const response = await fetch("/api/scripts/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload(true, false)),
      });
      const body = (await response.json()) as PublishResponse;
      if (!response.ok) throw new Error(body.error || "Could not review the publish.");
      setReview(body.requests);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not review the publish.");
    } finally {
      setBusy(null);
    }
  }

  async function applyPublish() {
    setBusy("apply");
    setError("");
    try {
      const response = await fetch("/api/scripts/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload(false, true)),
      });
      const body = (await response.json()) as PublishResponse;
      if (!response.ok) throw new Error(body.error || "Could not publish scripts.");
      setOutcomes(body.outcomes);
      setReview(body.requests);
      const now = new Date().toISOString().slice(0, 19);
      const succeeded = body.outcomes.filter((item) => item.success);
      if (succeeded.length > 0) {
        const byId = new Map(succeeded.map((item) => [item.domainId.toLowerCase(), item]));
        setRows((current) =>
          current.map((row) => {
            const outcome = byId.get(row.domainId.toLowerCase());
            if (!outcome) return row;
            // OneTrust often leaves status as PUBLISHING until the CDN job finishes.
            const markPublishing = (channel: ScriptChannelDetails): ScriptChannelDetails => ({
              ...channel,
              publishStatus: "PUBLISHING",
              publishDate: now,
            });
            let next = { ...row, error: null, deltaError: null };
            if (outcome.scriptType === "test" || (outcome.scriptType === "production" && publishTestFirst)) {
              next = { ...next, test: markPublishing(row.test) };
            }
            if (outcome.scriptType === "production") {
              next = {
                ...next,
                production: markPublishing(row.production),
                addedCookieCount: 0,
                removedCookieCount: 0,
              };
            }
            return next;
          }),
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not publish scripts.");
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
    clearReviewState();
  }

  function selectNeedsVisible() {
    setSelected(new Set(visible.filter((row) => needsScriptPublish(row)).map((row) => row.domainId)));
    clearReviewState();
  }

  function selectAllVisible() {
    setSelected(new Set(visible.map((row) => row.domainId)));
    clearReviewState();
  }

  const succeeded = outcomes?.filter((item) => item.success).length ?? 0;
  const failed = outcomes?.filter((item) => !item.success).length ?? 0;
  const loading = busy === "load";

  return (
    <main className="page">
      <header className="masthead">
        <div>
          <h1>Script publish</h1>
          <p className="lede">
            New cookies found by a scan do not appear in the banner until the production script is published. Status shows
            both test and production (including in-progress publishes). Choose which script type to publish, then review
            and confirm like scan scheduling.
          </p>
        </div>
        <div className={status?.configured ? "pill ready" : "pill"}>
          <i />
          {status == null ? "Checking connection" : status.configured ? `Connected to ${status.host}` : "Credentials needed"}
        </div>
      </header>

      {status && !status.configured ? (
        <section className="note setup">
          <strong>Add these app secrets before loading script status.</strong>
          <ul>
            {(status.missing.length > 0 ? status.missing : ["ONETRUST_HOST", "ONETRUST_CLIENT_ID", "ONETRUST_CLIENT_SECRET"]).map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
          {status.error ? <p>{status.error}</p> : null}
        </section>
      ) : null}

      <section className="panel">
        <div className="controls scripts-controls">
          <label>
            Publish target
            <select
              value={scriptType}
              disabled={busy != null}
              onChange={(event) => {
                setScriptType(event.target.value as "production" | "test");
                clearReviewState();
              }}
            >
              <option value="production">Production</option>
              <option value="test">Test</option>
            </select>
          </label>
          <div className="actions" style={{ paddingBottom: 10 }}>
            <button className="button primary" type="button" onClick={() => void loadScripts()} disabled={busy != null || !status?.configured}>
              {loading ? "Loading script status" : "Load script publish status"}
            </button>
          </div>
        </div>
        {scriptType === "production" ? (
          <label className="check" style={{ marginBottom: 12 }}>
            <input
              type="checkbox"
              checked={publishTestFirst}
              disabled={busy != null}
              onChange={(event) => {
                setPublishTestFirst(event.target.checked);
                clearReviewState();
              }}
            />
            Publish test first (required by OneTrust within 30 minutes of production)
          </label>
        ) : null}
      </section>

      {error ? <p className="banner error">{error}</p> : null}
      {outcomes ? (
        <p className={failed > 0 ? "banner error" : "banner ok"}>
          Started publish for {succeeded} of {outcomes.length} website{outcomes.length === 1 ? "" : "s"}
          {failed > 0 ? `. ${failed} failed.` : ". Reload to refresh when OneTrust finishes."}
        </p>
      ) : null}

      {rows.length > 0 ? (
        <>
          <p className="summary">
            <span>{rows.length} websites</span>
            <span>{needsCount} may need a publish</span>
            <span>{selectedSites.length} selected</span>
            <span>{rows.length - needsCount} look current</span>
          </p>
          <div className="filters">
            <label>
              Show
              <select
                value={listFilter}
                onChange={(event) => {
                  setListFilter(event.target.value as ListFilter);
                  clearReviewState();
                }}
              >
                <option value="all">All websites</option>
                <option value="needs">Needs publish (status or cookie changes)</option>
                <option value="published">No publish needed</option>
              </select>
            </label>
            <label>
              Filter
              <input
                type="search"
                value={query}
                placeholder="Website or organization"
                onChange={(event) => {
                  setQuery(event.target.value);
                  clearReviewState();
                }}
              />
            </label>
            <div className="actions" style={{ paddingBottom: 0 }}>
              <button className="button" type="button" onClick={selectNeedsVisible} disabled={busy != null}>
                Select needs publish
              </button>
              <button className="button" type="button" onClick={selectAllVisible} disabled={busy != null}>
                Select visible
              </button>
            </div>
          </div>

          <div className="dock">
            <div>
              Review then publish <strong>{scriptType}</strong> scripts for {selectedSites.length} selected website
              {selectedSites.length === 1 ? "" : "s"}.
            </div>
            <div className="actions">
              <button
                className="button"
                type="button"
                onClick={() => void reviewPublish()}
                disabled={busy != null || selectedSites.length === 0}
              >
                {busy === "review" ? "Reviewing…" : "Review publish"}
              </button>
              <button
                className="button primary"
                type="button"
                onClick={() => void applyPublish()}
                disabled={busy != null || !reviewMatchesSelection}
              >
                {busy === "apply" ? "Publishing…" : "Publish scripts"}
              </button>
            </div>
          </div>

          {review ? (
            <section className="review">
              <h2>Publish review</h2>
              <dl>
                <dt>Script type</dt>
                <dd>{scriptType}</dd>
                <dt>Websites</dt>
                <dd>{review.length}</dd>
                <dt>Test first</dt>
                <dd>{scriptType === "production" && publishTestFirst ? "Yes (test, then production)" : "No"}</dd>
              </dl>
              <p className="subtle">
                OneTrust will reuse each site’s last publish settings (languages, autoblock, etc.). Confirm only after
                reviewing the selection. Publish jobs can stay in “publishing” until the CDN finishes.
              </p>
            </section>
          ) : null}

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th></th>
                  <th>Website</th>
                  <th>Status</th>
                  <th>Status time</th>
                  <th>Test</th>
                  <th>Production</th>
                  <th>Added</th>
                  <th>Removed</th>
                  <th>Last scan</th>
                  <th>Organization</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => {
                  const reason = publishNeedsReason(row);
                  const combined = combinedPublishStatus(row);
                  const test = channelSummary(row.test);
                  const production = channelSummary(row.production);
                  const outcome = outcomes?.find((item) => item.domainId.toLowerCase() === row.domainId.toLowerCase());
                  return (
                    <tr key={row.domainId} className={selected.has(row.domainId) ? "selected" : undefined}>
                      <td data-label="">
                        <input
                          type="checkbox"
                          checked={selected.has(row.domainId)}
                          onChange={() => toggle(row.domainId)}
                          disabled={busy != null}
                          aria-label={`Select ${row.domainName}`}
                        />
                      </td>
                      <td data-label="Website">{row.domainName}</td>
                      <td data-label="Status">
                        <span className={`flag ${statusFlagClass(combined.label)}`}>{combined.label}</span>
                        {outcome ? (
                          <div className="subtle">
                            Last action: {outcome.success ? `started ${outcome.scriptType}` : "failed"}
                          </div>
                        ) : null}
                      </td>
                      <td data-label="Status time">{formatWhen(combined.statusAt)}</td>
                      <td data-label="Test">
                        <div>{test.status}</div>
                        <div className="subtle">{test.when}</div>
                        {test.version ? <div className="subtle">{test.version}</div> : null}
                      </td>
                      <td data-label="Production">
                        <div>{production.status}</div>
                        <div className="subtle">{production.when}</div>
                        {production.version ? <div className="subtle">{production.version}</div> : null}
                      </td>
                      <td data-label="Added">{row.addedCookieCount == null ? "—" : row.addedCookieCount}</td>
                      <td data-label="Removed">{row.removedCookieCount == null ? "—" : row.removedCookieCount}</td>
                      <td data-label="Last scan">{formatWhen(row.lastScannedDate)}</td>
                      <td data-label="Organization">
                        {row.orgName || "—"}
                        {reason ? <div className="reason">{reason}</div> : null}
                        {outcome && !outcome.success ? <div className="reason">{outcome.message}</div> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </main>
  );
}
