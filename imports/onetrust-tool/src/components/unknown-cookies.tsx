"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { UnknownCookieRow } from "@/lib/cookies";

type Status = { configured: boolean; host?: string; missing: string[]; error?: string };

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
  const date = new Date(value.endsWith("Z") || /[+-]\d{2}:\d{2}$/.test(value) ? value : `${value}Z`);
  if (Number.isNaN(date.getTime())) return value;
  return `${CHICAGO.format(date)} CT`;
}

function confidenceLabel(value: UnknownCookieRow["suggestionConfidence"]): string {
  if (!value) return "Needs review";
  if (value === "high") return "High confidence";
  if (value === "medium") return "Medium confidence";
  return "Low confidence";
}

export function UnknownCookies() {
  const [status, setStatus] = useState<Status | null>(null);
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<UnknownCookieRow[]>([]);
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
    if (!needle) return rows;
    return rows.filter((row) => {
      return (
        row.cookieName.toLowerCase().includes(needle) ||
        row.host.toLowerCase().includes(needle) ||
        row.domainName.toLowerCase().includes(needle) ||
        (row.suggestedCategoryName ?? "").toLowerCase().includes(needle)
      );
    });
  }, [rows, query]);

  const suggestedCount = rows.filter((row) => row.suggestedCategoryId).length;

  async function loadCookies() {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++loadSeq.current;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/unknown-cookies", { signal: controller.signal });
      const body = (await response.json()) as { cookies?: UnknownCookieRow[]; error?: string };
      if (seq !== loadSeq.current) return;
      if (!response.ok || !body.cookies) throw new Error(body.error || "Could not load unknown cookies.");
      setRows(body.cookies);
    } catch (cause) {
      if (seq !== loadSeq.current) return;
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setError(cause instanceof Error ? cause.message : "Could not load unknown cookies.");
    } finally {
      if (seq === loadSeq.current) setBusy(false);
    }
  }

  return (
    <main className="page">
      <header className="masthead">
        <div>
          <h1>Unknown cookie categories</h1>
          <p className="lede">
            Cookies OneTrust could not classify (Unknown / NEW) need a category before they show correctly in the banner.
            This dashboard suggests a category from similar cookies already categorized in your OneTrust tenant and a
            known-cookie catalog, and explains why.
          </p>
        </div>
        <div className={status?.configured ? "pill ready" : "pill"}>
          <i />
          {status == null ? "Checking connection" : status.configured ? `Connected to ${status.host}` : "Credentials needed"}
        </div>
      </header>

      {status && !status.configured ? (
        <section className="panel setup">
          <p>Add OneTrust credentials to load unknown cookies.</p>
        </section>
      ) : null}

      <section className="panel">
        <div className="controls scripts-controls">
          <label>
            Search
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Cookie, host, domain, or category"
              disabled={busy}
            />
          </label>
          <div className="actions" style={{ paddingBottom: 0 }}>
            <button type="button" className="button primary" onClick={() => void loadCookies()} disabled={busy || !status?.configured}>
              {busy ? "Loading…" : "Load unknown cookies"}
            </button>
          </div>
        </div>
        <p className="meta-line">
          {rows.length} unknown cookie{rows.length === 1 ? "" : "s"}
          {rows.length > 0 ? ` · ${suggestedCount} with a suggested category` : ""}
        </p>
      </section>

      {error ? <p className="banner error">{error}</p> : null}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Cookie</th>
              <th>Discovered</th>
              <th>Current</th>
              <th>Suggested category</th>
              <th>Why</th>
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr>
                <td colSpan={5}>{busy ? "Loading…" : rows.length === 0 ? "Load unknown cookies to review suggestions." : "No rows match this search."}</td>
              </tr>
            ) : (
              visible.map((row) => (
                <tr key={`${row.cookieId ?? row.cookieName}|${row.host}|${row.domainId ?? row.domainName}`}>
                  <td data-label="Cookie">
                    <div className="mono">{row.cookieName}</div>
                    <div className="subtle">{row.host || "—"}</div>
                    <div className="subtle">{row.domainName}</div>
                  </td>
                  <td data-label="Discovered">{formatWhen(row.discoveredAt)}</td>
                  <td data-label="Current">
                    <span className="flag needs">{row.currentCategory}</span>
                  </td>
                  <td data-label="Suggested category">
                    {row.suggestedCategoryName ? (
                      <>
                        <div>
                          <strong>{row.suggestedCategoryName}</strong>
                          {row.suggestedCategoryId ? <span className="subtle"> ({row.suggestedCategoryId})</span> : null}
                        </div>
                        <div className={`flag ${row.suggestionConfidence === "high" ? "just" : row.suggestionConfidence === "medium" ? "muted" : "needs"}`}>
                          {confidenceLabel(row.suggestionConfidence)}
                        </div>
                      </>
                    ) : (
                      <span className="flag needs">Needs manual review</span>
                    )}
                  </td>
                  <td data-label="Why">
                    <div className="reason-cell">{row.suggestionReason}</div>
                    {row.suggestionSource ? <div className="subtle">Source: {row.suggestionSource}</div> : null}
                    {row.description ? <div className="subtle">OT description: {row.description}</div> : null}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </main>
  );
}
