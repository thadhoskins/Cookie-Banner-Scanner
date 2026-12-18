"use client";

import { useState } from "react";
import { Scheduler } from "@/components/scheduler";
import { ScriptPublish } from "@/components/script-publish";

type Tab = "schedules" | "scripts";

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
        </div>
      </nav>
      {tab === "schedules" ? <Scheduler /> : <ScriptPublish />}
    </div>
  );
}
