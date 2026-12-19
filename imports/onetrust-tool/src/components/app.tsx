"use client";

import { useState } from "react";
import { Scheduler } from "@/components/scheduler";
import { ScriptPublish } from "@/components/script-publish";
import { UnknownCookies } from "@/components/unknown-cookies";

type Tab = "schedules" | "scripts" | "unknown";

export function App() {
  const [tab, setTab] = useState<Tab>("schedules");

  return (
    <div>
      <nav className="tab-bar" aria-label="Primary">
        <div className="tab-bar-inner">
          <button type="button" className={tab === "schedules" ? "tab active" : "tab"} onClick={() => setTab("schedules")}>
            Scan schedules
          </button>
          <button type="button" className={tab === "scripts" ? "tab active" : "tab"} onClick={() => setTab("scripts")}>
            Script publish
          </button>
          <button type="button" className={tab === "unknown" ? "tab active" : "tab"} onClick={() => setTab("unknown")}>
            Unknown cookies
          </button>
        </div>
      </nav>
      {tab === "schedules" ? <Scheduler /> : null}
      {tab === "scripts" ? <ScriptPublish /> : null}
      {tab === "unknown" ? <UnknownCookies /> : null}
    </div>
  );
}
