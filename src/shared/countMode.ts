import { createContext, useContext } from "react";
import type { CountMode } from "./types";

/** The "Count" switch (Settings): all findings, or confirmed findings only. */
export const CountModeContext = createContext<{ mode: CountMode; pickMode: (m: CountMode) => void }>({ mode: "all", pickMode: () => undefined });
export const useCountMode = () => useContext(CountModeContext);
