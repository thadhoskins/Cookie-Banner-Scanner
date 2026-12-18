"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { needsScriptPublish, publishNeedsReason, type ScriptPublishRow } from "@/lib/scripts";

type Status = { configured: boolean; host?: string; missing: string[]; error?: string };

type ListFilter = "all" | "needs" | "published";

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

export function ScriptPublish() {
  const [status, setStatus] = useState<Status | null>(null);
  const [scriptType, setScriptType] = useState<"production" | "test">("production");
  const [query, setQuery] = useState("");
  const [listFilter, setListFilter] = useState<ListFilter>("all");
  const [rows, setRows] = useState<ScriptPublishRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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

  const needsCount = rows.filter((row) => needsScriptPublish(row)).length;

  async function loadScripts() {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++loadSeq.current;
    setBusy(true);
    setError("");
    const requestedType = scriptType;
    try {
      const response = await fetch(`/api/scripts?scriptType=${requestedType}`, { signal: controller.signal });
      const body = (await response.json()) as { scripts?: ScriptPublishRow[]; error?: string };
      if (seq !== loadSeq.current) return;
      if (!response.ok || !body.scripts) throw new Error(body.error || "Could not load script publish status.");
      setRows(body.scripts);
    } catch (cause) {
      if (seq !== loadSeq.current) return;
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setError(cause instanceof Error ? cause.message : "Could not load script publish status.");
    } finally {
      if (seq === loadSeq.current) setBusy(false);
    }
  }

  return (
    <main className="page">
      <header className="masthead">
        <div>
          <h1>Script publish status</h1>
          <p className="lede">
            New cookies found by a scan do not appear in the banner until the website script is published. This view
            compares the last publish to cookie changes across completed scans since then so you can publish only when cookies were added
            or removed.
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
            Script type
            <select
              value={scriptType}
              disabled={busy}
              onChange={(event) => {
                abortRef.current?.abort();
                loadSeq.current += 1;
                setBusy(false);
                setScriptType(event.target.value as "production" | "test");
                setRows([]);
                setError("");
              }}
            >
              <option value="production">Production</option>
              <option value="test">Test</option>
            </select>
          </label>
          <div className="actions" style={{ paddingBottom: 10 }}>
            <button className="button primary" type="button" onClick={() => void loadScripts()} disabled={busy || !status?.configured}>
              {busy ? "Loading script status" : "Load script publish status"}
            </button>
          </div>
        </div>
      </section>

      {error ? <p className="banner error">{error}</p> : null}

      {rows.length > 0 ? (
        <>
          <p className="summary">
            <span>{rows.length} websites</span>
            <span>{needsCount} may need a publish</span>
            <span>{rows.length - needsCount} look current</span>
          </p>
          <div className="filters">
            <label>
              Show
              <select value={listFilter} onChange={(event) => setListFilter(event.target.value as ListFilter)}>
                <option value="all">All websites</option>
                <option value="needs">Needs publish (status or cookie changes)</option>
                <option value="published">No publish needed</option>
              </select>
            </label>
            <label>
              Filter
              <input type="search" value={query} placeholder="Website or organization" onChange={(event) => setQuery(event.target.value)} />
            </label>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Website</th>
                  <th>Flags</th>
                  <th>Publish status</th>
                  <th>Last published</th>
                  <th>Added</th>
                  <th>Removed</th>
                  <th>Last scan</th>
                  <th>Organization</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => {
                  const needs = needsScriptPublish(row);
                  const reason = publishNeedsReason(row);
                  return (
                    <tr key={row.domainId}>
                      <td data-label="Website">{row.domainName}</td>
                      <td data-label="Flags">
                        <span className="flags">
                          {needs ? <span className="flag needs">Needs publish</span> : <span className="flag muted">OK</span>}
                        </span>
                      </td>
                      <td data-label="Publish status">{row.publishStatus ?? "—"}</td>
                      <td data-label="Last published">
                        {formatWhen(row.publishDate)}
                        {row.publishVersion ? <div className="reason" style={{ color: "var(--muted)" }}>{row.publishVersion}</div> : null}
                      </td>
                      <td data-label="Added">{row.addedCookieCount == null ? "—" : row.addedCookieCount}</td>
                      <td data-label="Removed">{row.removedCookieCount == null ? "—" : row.removedCookieCount}</td>
                      <td data-label="Last scan">{formatWhen(row.lastScannedDate)}</td>
                      <td data-label="Organization">
                        {row.orgName || "—"}
                        {reason ? <div className="reason">{reason}</div> : null}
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
