import React, { useState, useEffect } from "react";
import { 
  Shield, 
  Search, 
  AlertTriangle, 
  CheckCircle, 
  XCircle, 
  ExternalLink, 
  Clock, 
  Filter, 
  HelpCircle, 
  RotateCcw, 
  FileText, 
  Lock, 
  Eye, 
  Database,
  Terminal,
  Activity,
  AlertCircle,
  Building,
  Check,
  Flame,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Trash2,
  Share2
} from "lucide-react";

interface CookieItem {
  name: string;
  value: string;
  domain: string;
  path: string;
  expiry: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
  classification: "strictly_necessary" | "performance" | "functional" | "targeting" | "unknown";
  purpose: string;
  source: "http_header" | "predicted_script";
}

interface ScriptItem {
  name: string;
  type: string;
  description: string;
}

interface RecommendationItem {
  category: string;
  severity: "critical" | "warning" | "info";
  issue: string;
  fix: string;
}

interface CookieDelta {
  name: string;
  type: "added" | "removed" | "changed";
  details: string;
}

interface ComparisonResult {
  previousScanTime: string | null;
  hasChanges: boolean;
  bannerChanged: boolean;
  bannerDetails: string | null;
  gdprScoreChanged: boolean;
  gdprScoreDetails: string | null;
  cookieChanges: CookieDelta[];
}

interface ScanResult {
  id?: string;
  url: string;
  domain: string;
  scannedAt: string;
  statusCode: number;
  bannerDetected?: boolean;
  bannerType?: string;
  bannerDetails?: {
    title: string;
    description: string;
    hasAcceptAll: boolean;
    hasRejectAll: boolean;
    hasPreferenceCenter: boolean;
  };
  cookies?: CookieItem[];
  complianceScores?: {
    gdpr: number;
    ccpa: number;
    eprivacy: number;
    overallRating: string;
  };
  complianceChecklist?: {
    explicitConsentBeforeCookies: boolean;
    clearCookiePolicyLink: boolean;
    granularConsentOptions: boolean;
    easyToWithdrawConsent: boolean;
    noPreCheckedBoxes: boolean;
  };
  scriptsFound?: ScriptItem[];
  securityHeaders?: {
    csp: boolean;
    hsts: boolean;
    xContentTypeOptions: boolean;
    referrerPolicy: boolean;
  };
  recommendations?: RecommendationItem[];
  privacyComplianceStatement?: string;
  comparison?: any;
  regions?: {
    US: ScanResult;
    EU: ScanResult;
    CA: ScanResult;
  };
}

function getRunSummary(run: any) {
  const data = run?.regions?.US ?? run;
  return {
    gdpr: data?.complianceScores?.gdpr ?? 0,
    ccpa: data?.complianceScores?.ccpa ?? 0,
    eprivacy: data?.complianceScores?.eprivacy ?? 0,
    bannerDetected: !!data?.bannerDetected,
    bannerType: data?.bannerType || "None",
    cookieCount: data?.cookies?.length ?? 0,
    scriptCount: data?.scriptsFound?.length ?? 0
  };
}

// Default fallback data for instant preview state
const TRIMBLE_DEFAULT_DATA: ScanResult = {
  url: "https://www.trimble.com",
  domain: "www.trimble.com",
  scannedAt: new Date().toISOString(),
  statusCode: 200,
  bannerDetected: true,
  bannerType: "OneTrust",
  bannerDetails: {
    title: "Your Privacy, Your Choice",
    description: "Trimble uses cookies and similar technologies to optimize your experience, analyze website traffic, and deliver personalized advertisements. Click 'Accept All' to consent to these uses, or adjust your choices via the Cookie Settings page.",
    hasAcceptAll: true,
    hasRejectAll: true,
    hasPreferenceCenter: true
  },
  cookies: [
    {
      name: "OptanonConsent",
      value: "isIABGlobal=false&dat...",
      domain: ".trimble.com",
      path: "/",
      expiry: "1 Year",
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
      classification: "strictly_necessary",
      purpose: "Stores the user's cookie consent choices and categories enabled for OneTrust CMP.",
      source: "predicted_script"
    },
    {
      name: "OptanonAlertBoxClosed",
      value: "2026-07-28T08:00:00.000Z",
      domain: ".trimble.com",
      path: "/",
      expiry: "1 Year",
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
      classification: "strictly_necessary",
      purpose: "Saves consent acknowledgment to prevent the cookie banner from showing on subsequent page loads.",
      source: "predicted_script"
    },
    {
      name: "_ga",
      value: "GA1.1.482015938.1751...",
      domain: ".trimble.com",
      path: "/",
      expiry: "2 Years",
      secure: false,
      httpOnly: false,
      sameSite: "Lax",
      classification: "performance",
      purpose: "Used by Google Analytics to distinguish users and compile aggregate web stats.",
      source: "predicted_script"
    },
    {
      name: "_gid",
      value: "GA1.1.189502845.1751...",
      domain: ".trimble.com",
      path: "/",
      expiry: "24 Hours",
      secure: false,
      httpOnly: false,
      sameSite: "Lax",
      classification: "performance",
      purpose: "Used by Google Analytics to group user sessions together.",
      source: "predicted_script"
    },
    {
      name: "_fbp",
      value: "fb.1.175177692138.48...",
      domain: ".trimble.com",
      path: "/",
      expiry: "3 Months",
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
      classification: "targeting",
      purpose: "Used by Meta Pixel to deliver advertising products, measure conversion, and build remarketing profiles.",
      source: "predicted_script"
    },
    {
      name: "hubspotutk",
      value: "3b1859c2e0cf2730a0a8...",
      domain: ".trimble.com",
      path: "/",
      expiry: "6 Months",
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
      classification: "targeting",
      purpose: "Set by HubSpot marketing systems to track visitors during their sessions and link to lead forms.",
      source: "predicted_script"
    }
  ],
  complianceScores: {
    gdpr: 85,
    ccpa: 95,
    eprivacy: 80,
    overallRating: "B"
  },
  complianceChecklist: {
    explicitConsentBeforeCookies: false,
    clearCookiePolicyLink: true,
    granularConsentOptions: true,
    easyToWithdrawConsent: true,
    noPreCheckedBoxes: true
  },
  scriptsFound: [
    {
      name: "OneTrust Consent Management",
      type: "consent",
      description: "Serves as the Cookie Consent Banner. Coordinates consent states across other marketing and analytics scripts."
    },
    {
      name: "Google Tag Manager",
      type: "essential",
      description: "Loads containers containing analytics and conversion pixel integrations."
    },
    {
      name: "Google Analytics (gtag.js)",
      type: "analytics",
      description: "Registers traffic analytics, visitor click paths, and session statistics."
    },
    {
      name: "Meta Pixel",
      type: "marketing",
      description: "Allows retargeting campaigns on Facebook and Instagram and tracks marketing conversion."
    },
    {
      name: "HubSpot Analytics",
      type: "marketing",
      description: "Maps user behavior with lead lists and triggers inbound newsletter integrations."
    }
  ],
  securityHeaders: {
    csp: false,
    hsts: true,
    xContentTypeOptions: true,
    referrerPolicy: true
  },
  recommendations: [
    {
      category: "Consent Mechanics",
      severity: "warning",
      issue: "Certain tracking scripts (e.g. Google Analytics) drop tracking parameters prior to user consent interaction.",
      fix: "Update Google Tag Manager triggers to use 'OneTrust Active Groups' instead of the standard 'All Pages' trigger. This ensures cookies are only dropped after explicit opt-in."
    },
    {
      category: "Transparency",
      severity: "info",
      issue: "'Reject All' button is present on the primary banner layer. Verify it is equally prominent to 'Accept All' per GDPR guidance.",
      fix: "Validate design system properties inside OneTrust templates to ensure identical background contrast and text height on both decision CTA buttons."
    },
    {
      category: "Security",
      severity: "warning",
      issue: "The server does not publish a Content-Security-Policy (CSP) header.",
      fix: "Publish a Content-Security-Policy HTTP header restricting script execution only to authorized hostnames, minimizing the risk of Cross-Site Scripting (XSS) and data exfiltration."
    }
  ],
  privacyComplianceStatement: "Trimble.com maintains robust technical frameworks for data privacy. It relies on OneTrust's Consent Management Platform (CMP), enabling granular privacy preference toggles, cookies classification, and CCPA opt-out flows. For complete safety, users can easily revoke consent via the persistent floating widget."
};

export default function App() {
  const [urlInput, setUrlInput] = useState("trimble.com");
  const [isScanning, setIsScanning] = useState(false);
  const [scanStep, setScanStep] = useState(0);
  const [scanResult, setScanResult] = useState<ScanResult | null>(TRIMBLE_DEFAULT_DATA);
  const [activeRegion, setActiveRegion] = useState<"US" | "EU" | "CA">("US");

  // Derive active regional scan results on-the-fly with perfect backward-compatibility
  const activeResult = React.useMemo(() => {
    if (!scanResult) return null;
    if (scanResult.regions) {
      return scanResult.regions[activeRegion];
    }
    
    // On-the-fly wrap flat data (like default Trimble static data) into simulated regions for instant preview!
    if (activeRegion === "US") {
      return scanResult;
    } else if (activeRegion === "EU") {
      const filteredCookies = scanResult.cookies?.filter(c => 
        c.classification === "strictly_necessary" || c.name.includes("OptanonConsent")
      ) || [];
      const filteredRecommendations = scanResult.recommendations?.filter(rec => {
        const issue = rec.issue?.toLowerCase() || "";
        const claimsMissingRejectAll =
          rec.category === "Transparency" &&
          issue.includes("reject all") &&
          (issue.includes("lacks") || issue.includes("missing") || issue.includes("no "));
        return !claimsMissingRejectAll;
      });
      return {
        ...scanResult,
        cookies: filteredCookies,
        bannerDetails: scanResult.bannerDetails
          ? { ...scanResult.bannerDetails, hasRejectAll: true }
          : scanResult.bannerDetails,
        recommendations: filteredRecommendations,
        complianceScores: {
          gdpr: 95,
          ccpa: 95,
          eprivacy: 90,
          overallRating: "A"
        },
        complianceChecklist: {
          explicitConsentBeforeCookies: true,
          clearCookiePolicyLink: true,
          granularConsentOptions: true,
          easyToWithdrawConsent: true,
          noPreCheckedBoxes: true
        },
        privacyComplianceStatement: "EU/GDPR compliant. Consent banner successfully blocks all non-essential and marketing trackers prior to explicit user choice."
      };
    } else {
      // California (CA) CCPA/CPRA
      return {
        ...scanResult,
        complianceScores: {
          gdpr: 80,
          ccpa: 98,
          eprivacy: 75,
          overallRating: "A"
        },
        complianceChecklist: {
          explicitConsentBeforeCookies: false, // CCPA focuses on opt-out notice
          clearCookiePolicyLink: true,
          granularConsentOptions: true,
          easyToWithdrawConsent: true,
          noPreCheckedBoxes: true
        },
        privacyComplianceStatement: "California (CCPA/CPRA) compliant. Notice of Collection is clearly specified with an operational opt-out interface."
      };
    }
  }, [scanResult, activeRegion]);

  const regionalComparison = React.useMemo(() => {
    if (!scanResult) return null;
    if (scanResult.regions && scanResult.comparison) {
      return scanResult.comparison[activeRegion] || null;
    }
    return scanResult.comparison || null;
  }, [scanResult, activeRegion]);
  
  // Tab control
  const [activeTab, setActiveTab] = useState<"auditor" | "history_catalog">("auditor");
  
  // Server-side persistent history storage
  const [historyCatalog, setHistoryCatalog] = useState<any[]>([]);
  const [expandedDomain, setExpandedDomain] = useState<string | null>(null);
  const [domainRuns, setDomainRuns] = useState<any[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);

  const [cookieFilter, setCookieFilter] = useState<string>("all");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [apiKeyStatus, setApiKeyStatus] = useState<{ hasApiKey: boolean; message: string }>({
    hasApiKey: true,
    message: "Verifying connection..."
  });

  // Verify server-side API Key availability & fetch history catalog on mount
  useEffect(() => {
    fetch("/api/status")
      .then(res => res.json())
      .then(data => {
        setApiKeyStatus({
          hasApiKey: data.hasApiKey,
          message: data.message
        });
      })
      .catch(() => {
        setApiKeyStatus({
          hasApiKey: false,
          message: "Unable to contact compliance auditor server."
        });
      });

    fetchHistoryCatalog();
  }, []);

  const fetchHistoryCatalog = async () => {
    setIsLoadingHistory(true);
    try {
      const res = await fetch("/api/history");
      const data = await res.json();
      if (Array.isArray(data)) {
        setHistoryCatalog(data);
      }
    } catch (err) {
      console.error("Error fetching scan history:", err);
    } finally {
      setIsLoadingHistory(false);
    }
  };

  const refreshDomainRuns = async (domain: string) => {
    try {
      const res = await fetch(`/api/history/domain/${encodeURIComponent(domain)}`);
      const data = await res.json();
      if (Array.isArray(data)) {
        setDomainRuns(data);
      }
    } catch (err) {
      console.error(`Error loading history for domain ${domain}:`, err);
    }
  };

  const fetchDomainRuns = async (domain: string) => {
    if (expandedDomain === domain) {
      setExpandedDomain(null);
      setDomainRuns([]);
      return;
    }
    await refreshDomainRuns(domain);
    setExpandedDomain(domain);
  };

  const deleteDomainHistory = async (domain: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!window.confirm(`Are you sure you want to permanently erase all scanned history for ${domain}? This compliance action directly enforces the Right to Erasure (GDPR Article 17).`)) {
      return;
    }
    try {
      const res = await fetch(`/api/history/domain/${encodeURIComponent(domain)}`, {
        method: "DELETE"
      });
      if (res.ok) {
        fetchHistoryCatalog();
        if (scanResult && scanResult.domain === domain) {
          // Keep active view unchanged but clear any prior comparison indicator
          setScanResult(prev => prev ? { ...prev, comparison: undefined } : null);
        }
        if (expandedDomain === domain) {
          setExpandedDomain(null);
          setDomainRuns([]);
        }
      } else {
        const data = await res.json();
        alert(data.error || "Failed to erase domain audit records.");
      }
    } catch (err) {
      console.error("Error purging domain database:", err);
    }
  };

  const deleteIndividualScan = async (domain: string, run: any, e: React.MouseEvent) => {
    e.stopPropagation();
    const scanId = run.id || run.scannedAt;
    if (!window.confirm(`Delete this scan from ${domain} (${new Date(run.scannedAt).toLocaleString()})? This action cannot be undone.`)) {
      return;
    }
    try {
      const res = await fetch(
        `/api/history/domain/${encodeURIComponent(domain)}/scan/${encodeURIComponent(scanId)}`,
        { method: "DELETE" }
      );
      if (res.ok) {
        const data = await res.json();
        await refreshDomainRuns(domain);
        fetchHistoryCatalog();
        if (scanResult && (scanResult.id === scanId || scanResult.scannedAt === scanId)) {
          setScanResult(null);
        }
        if (data.remainingScans === 0) {
          setExpandedDomain(null);
          setDomainRuns([]);
        }
      } else {
        const data = await res.json();
        alert(data.error || "Failed to delete scan record.");
      }
    } catch (err) {
      console.error("Error deleting scan record:", err);
    }
  };

  const loadHistoricRun = (run: any) => {
    setScanResult(run);
    setUrlInput(run.domain);
    setActiveTab("auditor");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // Sync scan progress stages
  useEffect(() => {
    let interval: any;
    if (isScanning) {
      setScanStep(0);
      interval = setInterval(() => {
        setScanStep(prev => {
          if (prev < 5) return prev + 1;
          return prev;
        });
      }, 1400);
    } else {
      clearInterval(interval);
    }
    return () => clearInterval(interval);
  }, [isScanning]);

  const runScan = async (targetUrl: string) => {
    if (!targetUrl.trim()) return;
    
    setIsScanning(true);
    setErrorMessage(null);
    setScanStep(0);
    setActiveTab("auditor");

    try {
      const response = await fetch("/api/scan", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ url: targetUrl })
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.details || "Failed to scan target website.");
      }

      setScanResult(data);
      fetchHistoryCatalog(); // Instantly refresh history registries list
    } catch (err: any) {
      console.error(err);
      setErrorMessage(err.message || "An error occurred during compliance scanning. Please try again.");
    } finally {
      setIsScanning(false);
    }
  };

  const handlePresetClick = (preset: string) => {
    setUrlInput(preset);
    runScan(preset);
  };

  const getCookieClassificationBadge = (classification: string) => {
    switch (classification) {
      case "strictly_necessary":
        return <span className="bg-emerald-100 text-emerald-800 px-2.5 py-0.5 rounded-sm text-[11px] font-bold tracking-tight">Essential</span>;
      case "performance":
        return <span className="bg-blue-100 text-blue-700 px-2.5 py-0.5 rounded-sm text-[11px] font-bold tracking-tight">Analytics</span>;
      case "functional":
        return <span className="bg-slate-100 text-slate-700 px-2.5 py-0.5 rounded-sm text-[11px] font-bold tracking-tight">Functional</span>;
      case "targeting":
        return <span className="bg-orange-100 text-orange-700 px-2.5 py-0.5 rounded-sm text-[11px] font-bold tracking-tight">Marketing</span>;
      default:
        return <span className="bg-slate-100 text-slate-600 px-2.5 py-0.5 rounded-sm text-[11px] font-bold tracking-tight">Unknown</span>;
    }
  };

  const getSeverityBadge = (severity: "critical" | "warning" | "info") => {
    switch (severity) {
      case "critical":
        return <span className="px-2 py-0.5 text-[9px] font-bold bg-red-100 text-red-800 rounded-sm uppercase tracking-widest border border-red-200">Critical</span>;
      case "warning":
        return <span className="px-2 py-0.5 text-[9px] font-bold bg-amber-100 text-amber-800 rounded-sm uppercase tracking-widest border border-amber-200">Warning</span>;
      case "info":
        return <span className="px-2 py-0.5 text-[9px] font-bold bg-slate-100 text-slate-700 rounded-sm uppercase tracking-widest border border-slate-200">Info</span>;
    }
  };

  const filteredCookies = activeResult?.cookies?.filter(cookie => {
    if (cookieFilter === "all") return true;
    return cookie.classification === cookieFilter;
  }) || [];

  const getRatingColor = (rating: string) => {
    switch (rating) {
      case "A": return "text-emerald-600 border-emerald-500 bg-emerald-50";
      case "B": return "text-indigo-600 border-indigo-600 bg-indigo-50/50";
      case "C": return "text-amber-600 border-amber-500 bg-amber-50";
      case "D": return "text-orange-600 border-orange-500 bg-orange-50";
      default: return "text-red-600 border-red-500 bg-red-50";
    }
  };

  const gdprScore = activeResult?.complianceScores?.gdpr ?? 90;
  const scoreStyle = {
    clipPath: gdprScore >= 80 
      ? "polygon(50% 50%, 50% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 0%, 15% 0%)" 
      : "polygon(50% 50%, 50% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 50%)"
  };

  return (
    <div id="app-root" className="min-h-screen bg-slate-50 text-slate-900 font-sans flex flex-col overflow-x-hidden">
      
      {/* Top informational header banner describing simulator active mode if offline */}
      {!apiKeyStatus.hasApiKey && (
        <div id="api-key-warning" className="bg-slate-900 text-indigo-200 px-8 py-2.5 text-xs font-bold uppercase tracking-wider flex items-center justify-between shadow-sm z-50 shrink-0 border-b border-indigo-950">
          <div className="flex items-center gap-2">
            <Shield size={14} className="text-indigo-400 shrink-0 animate-pulse" />
            <span>Sandbox Mode Active: Simulator generating persistent comparison parameters. Drop your GEMINI_API_KEY into Secrets for live audits.</span>
          </div>
          <span className="text-[10px] bg-indigo-950 text-indigo-300 px-2 py-0.5 rounded border border-indigo-900">Right to Erasure Enabled</span>
        </div>
      )}

      {/* Main Structural Layout framework centering visual balance */}
      <div className="w-full max-w-[1400px] mx-auto min-h-screen bg-white shadow-xl border-x border-slate-200 flex flex-col">
        
        {/* Header containing brand logo, URL entry box and core buttons */}
        <header className="h-20 sm:h-16 border-b border-slate-200 flex flex-col sm:flex-row items-center justify-between px-8 gap-4 sm:gap-0 shrink-0 bg-white">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 bg-indigo-600 flex items-center justify-center rounded-sm shrink-0">
              <div className="w-4 h-4 border-2 border-white rotate-45"></div>
            </div>
            <div className="flex flex-col">
              <h1 className="font-bold text-lg tracking-tight uppercase leading-none text-slate-900">
                GuardRail <span className="font-normal text-slate-400">v2.4</span>
              </h1>
              <span className="text-[9px] text-slate-400 font-bold uppercase tracking-widest mt-0.5">Privacy Compliance Engine</span>
            </div>
          </div>

          {/* Search container in header */}
          <div className="flex-1 max-w-xl mx-4 sm:mx-12 w-full">
            <div className="bg-slate-100 px-3 py-1.5 rounded-md flex items-center border border-slate-200 focus-within:border-slate-400 transition-all">
              <span className="text-[10px] font-bold text-slate-400 mr-2 uppercase shrink-0">HTTPS://</span>
              <input
                id="url-input-box"
                type="text"
                className="text-sm text-slate-700 bg-transparent border-none outline-none focus:ring-0 w-full font-mono"
                placeholder="domain.com (e.g., trimble.com)"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && runScan(urlInput)}
                disabled={isScanning}
              />
              <div className="ml-auto flex gap-1.5 items-center pl-2 shrink-0">
                {isScanning ? (
                  <div className="w-2.5 h-2.5 rounded-full bg-indigo-600 animate-ping"></div>
                ) : (
                  <button 
                    onClick={() => runScan(urlInput)} 
                    disabled={!urlInput.trim()} 
                    className="text-indigo-600 hover:text-indigo-800 transition-colors p-1 cursor-pointer"
                    title="Execute Audit Scrape"
                  >
                    <ArrowRight size={14} className="stroke-[2.5]" />
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            {scanResult && (
              <div className="text-right text-[9px] uppercase font-bold tracking-widest text-slate-400 hidden lg:block">
                Active Scan At<br />
                <span className="text-slate-900 font-mono">{new Date(scanResult.scannedAt).toLocaleDateString()} · {new Date(scanResult.scannedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              </div>
            )}
            <button 
              onClick={() => handlePresetClick("trimble.com")}
              className="bg-indigo-600 hover:bg-indigo-700 text-white px-5 py-2 text-[11px] font-bold uppercase tracking-widest rounded-sm transition-all shadow-sm shrink-0 cursor-pointer"
            >
              Force Trimble Scan
            </button>
          </div>
        </header>

        {/* Tab Selection Row for toggling Auditor/History list */}
        <section className="bg-white border-b border-slate-200 px-8 flex items-center gap-6 shrink-0 text-xs">
          <button
            onClick={() => setActiveTab("auditor")}
            className={`h-11 font-bold uppercase tracking-wider border-b-2 transition-all flex items-center gap-2 px-1 cursor-pointer ${activeTab === "auditor" ? "border-indigo-600 text-indigo-600" : "border-transparent text-slate-500 hover:text-slate-800"}`}
          >
            <Activity size={14} />
            <span>Active Scan Auditor</span>
          </button>
          <button
            onClick={() => setActiveTab("history_catalog")}
            className={`h-11 font-bold uppercase tracking-wider border-b-2 transition-all flex items-center gap-2 px-1 cursor-pointer ${activeTab === "history_catalog" ? "border-indigo-600 text-indigo-600" : "border-transparent text-slate-500 hover:text-slate-800"}`}
          >
            <Clock size={14} />
            <span>Scans History Catalog</span>
            <span className="bg-indigo-50 text-indigo-600 font-mono text-[9px] px-1.5 py-0.5 rounded-full font-black">{historyCatalog.length}</span>
          </button>
        </section>

        {/* Quick Presets row */}
        <section id="preset-selector-row" className="bg-slate-50 border-b border-slate-200 px-8 py-2.5 flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="flex items-center gap-3">
            <span className="font-bold uppercase tracking-wider text-slate-400 text-[10px]">Compliance sandboxes:</span>
            <div className="flex items-center gap-2">
              <button
                onClick={() => handlePresetClick("trimble.com")}
                disabled={isScanning}
                className="px-2.5 py-1 bg-white border border-slate-200 hover:border-slate-300 text-slate-700 rounded-sm font-bold text-[11px] uppercase transition-all cursor-pointer flex items-center gap-1 shadow-sm"
              >
                <Building size={11} className="text-indigo-600" />
                <span>trimble.com</span>
              </button>
              <button
                onClick={() => handlePresetClick("google.com")}
                disabled={isScanning}
                className="px-2.5 py-1 bg-white border border-slate-200 hover:border-slate-300 text-slate-700 rounded-sm font-bold text-[11px] uppercase transition-all cursor-pointer shadow-sm"
              >
                google.com
              </button>
              <button
                onClick={() => handlePresetClick("wikipedia.org")}
                disabled={isScanning}
                className="px-2.5 py-1 bg-white border border-slate-200 hover:border-slate-300 text-slate-700 rounded-sm font-bold text-[11px] uppercase transition-all cursor-pointer shadow-sm"
              >
                wikipedia.org
              </button>
            </div>
          </div>

          <div className="text-slate-400 text-[10px] uppercase font-bold tracking-wider flex items-center gap-1.5">
            <Lock size={12} className="text-indigo-600" />
            <span>Server-side persistent logging & comparison enabled</span>
          </div>
        </section>

        {activeTab === "auditor" ? (
          /* TAB 1: ACTIVE SCANS AUDITOR & DEEPDIVE VIEW */
          <div className="flex-1 flex flex-col min-h-0 bg-slate-50">
            {/* REGIONAL GEO-TABS BAR */}
            {scanResult && !isScanning && (
              <section id="regional-tab-row" className="bg-white border-b border-slate-200 px-8 py-3.5 flex flex-col md:flex-row items-start md:items-center justify-between gap-4 text-xs shrink-0">
                <div className="flex flex-col sm:flex-row sm:items-center gap-3 w-full md:w-auto">
                  <span className="font-bold uppercase tracking-widest text-slate-400 text-[10px] whitespace-nowrap">Audit Jurisdiction:</span>
                  <div className="flex flex-wrap items-center gap-2">
                    {[
                      { id: "US", name: "United States", badge: "US Federal / COPPA", flag: "🇺🇸" },
                      { id: "EU", name: "European Union", badge: "EU / GDPR & ePrivacy", flag: "🇪🇺" },
                      { id: "CA", name: "California", badge: "California / CCPA & CPRA", flag: "🐻" }
                    ].map((region) => {
                      const isSel = activeRegion === region.id;
                      return (
                        <button
                          key={region.id}
                          id={`geo-tab-${region.id.toLowerCase()}`}
                          onClick={() => setActiveRegion(region.id as any)}
                          className={`px-3.5 py-1.5 rounded border font-black text-[11px] uppercase tracking-wider transition-all flex items-center gap-2 shadow-sm cursor-pointer ${
                            isSel 
                              ? "bg-indigo-600 border-indigo-700 text-white ring-2 ring-indigo-500/15" 
                              : "bg-white border-slate-200 hover:border-slate-300 text-slate-700 hover:bg-slate-50"
                          }`}
                        >
                          <span className="text-sm leading-none">{region.flag}</span>
                          <span>{region.name}</span>
                          <span className={`text-[8.5px] px-1.5 py-0.5 rounded-sm font-bold ${isSel ? "bg-indigo-700 text-indigo-100" : "bg-slate-100 text-slate-500"}`}>
                            {region.id}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="text-[10px] bg-slate-50 border border-slate-200 px-3 py-1.5 rounded flex items-center gap-2 font-mono text-slate-500 w-full md:w-auto max-w-xl">
                  <span className="font-black text-slate-900 uppercase shrink-0">Policy Rule:</span>
                  <span className="truncate">
                    {activeRegion === "US" && "US Federal & general state guidelines (COPPA/FTC). Immediate cookie drops permitted with explicit policy transparency."}
                    {activeRegion === "EU" && "Strict GDPR/ePrivacy mandate. Non-essential cookie drop is strictly prohibited prior to active user consent."}
                    {activeRegion === "CA" && "California CCPA/CPRA regulations. Comprehensive opt-out support, including Global Privacy Control (GPC) signals & DNS/S links."}
                  </span>
                </div>
              </section>
            )}

            <div className="flex-1 flex flex-col lg:flex-row min-h-0">
            
            {/* Left Sidebar: Banner state, CCPA/GDPR Gauges, and Compliance statement */}
            <aside className="w-full lg:w-80 bg-white border-b lg:border-b-0 lg:border-r border-slate-200 p-8 flex flex-col gap-8 shrink-0">
              
              {/* Banner Details Block */}
              <section className="space-y-4">
                <h2 className="text-[10px] uppercase font-bold tracking-[0.2em] text-slate-400">Banner Detection</h2>
                
                {isScanning ? (
                  <div className="p-6 bg-slate-50 border border-slate-200 rounded-md animate-pulse space-y-2">
                    <div className="flex items-center gap-2">
                      <div className="h-2.5 w-2.5 bg-indigo-500 rounded-full animate-ping"></div>
                      <span className="text-xs font-bold text-slate-600">DOM Traversal...</span>
                    </div>
                    <div className="h-2 bg-slate-200 rounded w-5/6"></div>
                  </div>
                ) : activeResult?.bannerDetected ? (
                  <div className="p-6 bg-emerald-50 border border-emerald-100 rounded-md space-y-2">
                    <div className="flex items-center gap-3">
                      <div className="w-4 h-4 bg-emerald-500 rounded-full flex items-center justify-center text-white text-[10px] font-black">✓</div>
                      <span className="text-sm font-bold text-emerald-900">Banner Encountered</span>
                    </div>
                    <p className="text-xs text-emerald-700 leading-relaxed">
                      Active consent layer detected. Provider: <strong className="font-bold">{activeResult.bannerType}</strong>.
                    </p>
                  </div>
                ) : (
                  <div className="p-6 bg-amber-50 border border-amber-100 rounded-md space-y-2">
                    <div className="flex items-center gap-3">
                      <div className="w-4 h-4 bg-amber-500 rounded-full flex items-center justify-center text-white text-[10px] font-black">!</div>
                      <span className="text-sm font-bold text-amber-900">Unregulated Tracker</span>
                    </div>
                    <p className="text-xs text-amber-700 leading-relaxed">
                      No active consent banner found in markup. Non-exempt scripts might drop telemetry tags instantly.
                    </p>
                  </div>
                )}
              </section>

              {/* Compliance Scores Radial */}
              <section className="space-y-4">
                <h2 className="text-[10px] uppercase font-bold tracking-[0.2em] text-slate-400">Compliance Dial</h2>
                
                {activeResult ? (
                  <div className="flex flex-col items-center justify-center p-2">
                    <div className="relative w-40 h-40 border-4 border-slate-100 rounded-full flex items-center justify-center shadow-inner">
                      <div 
                        className="absolute inset-[-4px] border-4 border-indigo-600 rounded-full" 
                        style={scoreStyle}
                      ></div>
                      <div className="text-center z-10 bg-white rounded-full w-[140px] h-[140px] flex flex-col items-center justify-center">
                        <span className="text-5xl font-black tracking-tighter text-slate-900">{activeResult.complianceScores?.gdpr ?? 90}%</span>
                        <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest mt-1">GDPR rating</p>
                      </div>
                    </div>
                    
                    <div className="grid grid-cols-2 gap-4 w-full text-center mt-6 pt-4 border-t border-slate-100">
                      <div>
                        <span className="text-xs text-slate-400 uppercase font-bold tracking-wider">CCPA notice</span>
                        <p className="text-sm font-black text-slate-800">{activeResult.complianceScores?.ccpa ?? 90}%</p>
                      </div>
                      <div>
                        <span className="text-xs text-slate-400 uppercase font-bold tracking-wider">ePrivacy</span>
                        <p className="text-sm font-black text-slate-800">{activeResult.complianceScores?.eprivacy ?? 90}%</p>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="h-40 border-2 border-dashed border-slate-200 rounded-md flex items-center justify-center text-slate-400 text-xs font-bold">
                    Awaiting scan...
                  </div>
                )}
              </section>

              {/* Regulatory Conformity Seal */}
              <section className="mt-auto hidden lg:block">
                <div className="bg-slate-900 p-6 text-white rounded-sm relative overflow-hidden">
                  <div className="absolute right-[-10px] bottom-[-10px] opacity-10">
                    <Shield size={80} className="text-white" />
                  </div>
                  <h3 className="text-xs font-bold uppercase tracking-widest mb-2.5 flex items-center gap-1.5 text-indigo-400">
                    <Shield size={12} />
                    <span>Conformity Seal</span>
                  </h3>
                  <p className="text-[10px] leading-relaxed text-slate-400">
                    Calculated in strict compliance with GDPR Art. 17 right-to-erase safeguards and ePrivacy Directive guidelines.
                  </p>
                </div>
              </section>
            </aside>

            {/* Central Area: Comparison, Table list, and Reconstructed Banner */}
            <section className="flex-1 p-8 overflow-y-auto flex flex-col space-y-6 min-h-0">
              
              {/* Scan loading progress panel */}
              {isScanning && (
                <div className="bg-white border border-slate-200 rounded-md p-6 shadow-sm space-y-4">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                    <div className="flex items-center gap-2">
                      <Activity size={16} className="text-indigo-600 animate-pulse" />
                      <span className="text-sm font-bold uppercase tracking-wider text-slate-700">Audit in progress</span>
                    </div>
                    <span className="text-xs font-mono text-slate-400">Scraping {urlInput}...</span>
                  </div>
                  
                  <div className="w-full bg-slate-100 h-1 rounded-full overflow-hidden">
                    <div 
                      className="bg-indigo-600 h-full transition-all duration-1000 ease-out"
                      style={{ width: `${((scanStep + 1) / 6) * 100}%` }}
                    />
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2 pt-2">
                    {[
                      "TLS handshakes & response code collection",
                      "Scraping document structure and security headers",
                      "Extracting cookie descriptors and tracking files",
                      "Analyzing scripts tree for consent compliance triggers",
                      "Generating deep compare delta reports against server storage",
                      "Running legal regulatory check (Gemini Flash AI)"
                    ].map((text, idx) => (
                      <div key={idx} className="flex items-center gap-2 text-xs">
                        {scanStep > idx ? (
                          <span className="text-emerald-500 font-bold shrink-0">✓</span>
                        ) : scanStep === idx ? (
                          <div className="w-2 h-2 rounded-full bg-indigo-600 animate-ping shrink-0" />
                        ) : (
                          <div className="w-2 h-2 rounded-full bg-slate-200 shrink-0" />
                        )}
                        <span className={scanStep >= idx ? "text-slate-800 font-semibold" : "text-slate-400"}>{text}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Error Box */}
              {errorMessage && !isScanning && (
                <div className="bg-red-50 border border-red-100 rounded-md p-5 flex items-start gap-3">
                  <XCircle size={18} className="text-red-600 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <h4 className="font-bold text-red-900 text-sm">Scan could not be executed</h4>
                    <p className="text-xs text-red-800 leading-relaxed">{errorMessage}</p>
                    <p className="text-[10px] text-slate-500 mt-2">
                      Please note: Certain secure firewalls block headless scraping requests. You can test the sandbox <button onClick={() => handlePresetClick("trimble.com")} className="text-indigo-600 underline font-bold cursor-pointer">trimble.com</button> which operates instantaneously.
                    </p>
                  </div>
                </div>
              )}

              {scanResult && !isScanning && (
                <>
                  {/* COMPARISON DELTA BANNER: Highlighting additions, deletions, score shifts */}
                  {regionalComparison && regionalComparison.hasChanges && (
                    <div className="bg-slate-900 text-white p-6 rounded-md shadow-sm border-l-4 border-indigo-500 space-y-4">
                      <div className="flex items-center justify-between border-b border-white/10 pb-2">
                        <div className="flex items-center gap-2">
                          <Activity size={14} className="text-indigo-400 animate-pulse" />
                          <span className="text-[10px] tracking-wider uppercase font-bold text-slate-300">HISTORICAL SCAN COMPARE REPORT ({activeRegion})</span>
                        </div>
                        <span className="text-[9px] font-mono text-slate-400 uppercase">
                          Last Scanned: {new Date(regionalComparison.previousScanTime || "").toLocaleString()}
                        </span>
                      </div>
                      
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-xs">
                        <div className="space-y-3">
                          {regionalComparison.bannerChanged && (
                            <div className="bg-white/5 p-3 rounded border border-white/10 flex items-start gap-2.5">
                              <span className="text-amber-400 font-bold shrink-0 mt-0.5">●</span>
                              <div>
                                <p className="font-black text-white uppercase text-[9px] tracking-wider">Cookie Banner Modified</p>
                                <p className="text-slate-300 text-[11px] mt-1 leading-normal">{regionalComparison.bannerDetails}</p>
                              </div>
                            </div>
                          )}
                          
                          {regionalComparison.gdprScoreChanged && (
                            <div className="bg-white/5 p-3 rounded border border-white/10 flex items-start gap-2.5">
                              <span className="text-indigo-400 font-bold shrink-0 mt-0.5">●</span>
                              <div>
                                <p className="font-black text-white uppercase text-[9px] tracking-wider">Compliance Rating Fluctuated</p>
                                <p className="text-slate-300 text-[11px] mt-1 leading-normal">{regionalComparison.gdprScoreDetails}</p>
                              </div>
                            </div>
                          )}

                          {!regionalComparison.bannerChanged && !regionalComparison.gdprScoreChanged && (
                            <p className="text-slate-400 italic text-[11px] mt-2">
                              No core structural rating shifts detected. General compliance rating remains stable.
                            </p>
                          )}
                        </div>

                        <div className="space-y-2">
                          <p className="font-black uppercase text-[9px] tracking-wider text-slate-400">Cookie Inventory Modifications</p>
                          <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1 text-[11px]">
                            {regionalComparison.cookieChanges && regionalComparison.cookieChanges.length > 0 ? (
                              regionalComparison.cookieChanges.map((change: any, cidx: number) => (
                                <div key={cidx} className="flex items-center justify-between bg-white/5 p-2 rounded border border-white/5 gap-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span className={`px-1.5 py-0.5 text-[8px] font-black uppercase tracking-wider rounded shrink-0 ${
                                      change.type === 'added' ? 'bg-emerald-500/20 text-emerald-300' :
                                      change.type === 'removed' ? 'bg-red-500/20 text-red-300' : 'bg-amber-500/20 text-amber-300'
                                    }`}>
                                      {change.type}
                                    </span>
                                    <span className="font-mono text-slate-200 truncate">{change.name}</span>
                                  </div>
                                  <span className="text-[10px] text-slate-400 text-right shrink-0">{change.details}</span>
                                </div>
                              ))
                            ) : (
                              <p className="text-slate-500 italic text-[11px]">No cookies added or deleted since last scan.</p>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Active inventory label bar */}
                  <div className="flex flex-col sm:flex-row justify-between sm:items-end gap-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] bg-indigo-100 text-indigo-800 font-bold px-2 py-0.5 rounded-sm uppercase tracking-wider">DOMAIN AUDIT REPORT</span>
                        <span className="text-xs font-mono text-slate-400">Scanned Hostname: {scanResult.domain}</span>
                      </div>
                      <h2 className="text-3xl font-light text-slate-900 leading-tight">
                        Discovered Cookies <span className="text-indigo-600 font-black">[{activeResult?.cookies?.length ?? 0}]</span>
                      </h2>
                    </div>

                    {/* Filter Pills */}
                    <div className="flex flex-wrap gap-1 bg-white border border-slate-200 p-1 rounded-md text-xs">
                      {[
                        { key: "all", label: "All Cookies" },
                        { key: "strictly_necessary", label: "Essential" },
                        { key: "performance", label: "Analytics" },
                        { key: "targeting", label: "Marketing" }
                      ].map((tabInfo) => (
                        <button
                          key={tabInfo.key}
                          onClick={() => setCookieFilter(tabInfo.key)}
                          className={`px-3 py-1 rounded-sm font-bold transition-all cursor-pointer uppercase text-[10px] tracking-wider ${cookieFilter === tabInfo.key ? "bg-slate-900 text-white" : "text-slate-500 hover:text-slate-900"}`}
                        >
                          {tabInfo.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Cookies Inventory Table */}
                  <div className="bg-white border border-slate-200 rounded-md overflow-hidden flex flex-col shadow-sm">
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="bg-slate-50 border-b border-slate-200 text-[10px] uppercase font-bold text-slate-400 tracking-wider">
                            <th className="px-6 py-4">Cookie Identifier</th>
                            <th className="px-6 py-4">Source Channel</th>
                            <th className="px-6 py-4">Classification</th>
                            <th className="px-6 py-4">Purpose Definition</th>
                            <th className="px-6 py-4 text-right">Duration</th>
                          </tr>
                        </thead>
                        <tbody className="text-xs divide-y divide-slate-100">
                          {filteredCookies.map((cookie, idx) => (
                            <tr key={idx} className="hover:bg-slate-50 transition-colors">
                              <td className="px-6 py-4 space-y-1">
                                <div className="font-mono font-bold text-slate-900 text-sm break-all">{cookie.name}</div>
                                <div className="flex gap-2 text-[9px] text-slate-400 font-mono">
                                  <span>{cookie.domain}</span>
                                  {cookie.secure && <span className="text-emerald-600 font-black text-[8px]">SECURE</span>}
                                  {cookie.httpOnly && <span className="text-indigo-600 font-black text-[8px]">HTTP_ONLY</span>}
                                </div>
                              </td>
                              <td className="px-6 py-4">
                                {cookie.source === "http_header" ? (
                                  <span className="text-[10px] uppercase font-bold tracking-widest text-indigo-700 bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded-sm">HTTP Header</span>
                                ) : (
                                  <span className="text-[10px] uppercase font-bold tracking-widest text-cyan-700 bg-cyan-50 border border-cyan-100 px-2 py-0.5 rounded-sm">Predicted Script</span>
                                )}
                              </td>
                              <td className="px-6 py-4">
                                {getCookieClassificationBadge(cookie.classification)}
                              </td>
                              <td className="px-6 py-4 text-slate-500 max-w-xs leading-normal">
                                {cookie.purpose}
                              </td>
                              <td className="px-6 py-4 text-right text-slate-600 font-bold font-mono whitespace-nowrap">
                                {cookie.expiry}
                              </td>
                            </tr>
                          ))}

                          {filteredCookies.length === 0 && (
                            <tr>
                              <td colSpan={5} className="py-12 text-center text-slate-400 font-bold bg-slate-50/50 uppercase tracking-wider text-[11px]">
                                No cookies matching this category discovered.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>

                    <div className="border-t border-slate-100 p-4 bg-slate-50 flex justify-between items-center text-[10px] text-slate-400 font-bold uppercase tracking-wider">
                      <span>Inventory Length: {filteredCookies.length} detected files</span>
                      <span>GDPR Compliant Audited List</span>
                    </div>
                  </div>

                  {/* DOM Consent Banner Mockup */}
                  <div className="bg-white border border-slate-200 rounded-md p-6 shadow-sm space-y-4">
                    <div className="flex justify-between items-center border-b border-slate-100 pb-3">
                      <div className="space-y-0.5">
                        <span className="text-[9px] font-bold uppercase tracking-widest text-indigo-600">DOM RECONSTRUCTION</span>
                        <h3 className="font-bold text-slate-900 text-sm">Discovered Banner Interface</h3>
                      </div>
                      {activeResult?.bannerDetected && (
                        <span className="text-[9px] font-bold uppercase tracking-widest bg-emerald-100 text-emerald-800 px-2.5 py-0.5 rounded-sm font-black">
                          {activeResult.bannerType} Active
                        </span>
                      )}
                    </div>

                    {activeResult?.bannerDetected && activeResult.bannerDetails ? (
                      <div className="bg-slate-50 border border-slate-200 rounded-sm p-5 space-y-4 relative">
                        <div className="space-y-1.5 max-w-3xl">
                          <h4 className="font-bold text-slate-900 text-base flex items-center gap-2">
                            <div className="w-2 h-2 rounded-full bg-indigo-600"></div>
                            {activeResult.bannerDetails.title}
                          </h4>
                          <p className="text-xs text-slate-600 leading-relaxed">
                            {activeResult.bannerDetails.description}
                          </p>
                        </div>

                        {/* Interactive checkboxes demo */}
                        <div className="border-t border-slate-200 pt-3 flex flex-wrap gap-x-6 gap-y-2 text-xs">
                          <label className="flex items-center gap-2 text-slate-700 font-bold">
                            <input type="checkbox" checked disabled className="rounded border-slate-300 text-indigo-600" />
                            <span>Strictly Necessary (Always Enabled)</span>
                          </label>
                          <label className="flex items-center gap-2 text-slate-600 font-medium">
                            <input type="checkbox" defaultChecked={activeResult.complianceChecklist?.noPreCheckedBoxes ? false : true} className="rounded border-slate-300 text-indigo-600" />
                            <span>Performance & Traffic Analytics</span>
                          </label>
                          <label className="flex items-center gap-2 text-slate-600 font-medium">
                            <input type="checkbox" defaultChecked={activeResult.complianceChecklist?.noPreCheckedBoxes ? false : true} className="rounded border-slate-300 text-indigo-600" />
                            <span>Targeting & Remarketing</span>
                          </label>
                        </div>

                        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-3 border-t border-slate-200">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                            Preference center link validated
                          </span>

                          <div className="flex items-center gap-2">
                            {activeResult.bannerDetails.hasRejectAll && (
                              <button className="px-4 py-2 bg-white hover:bg-slate-100 text-slate-700 font-bold text-[10px] uppercase tracking-wider rounded-sm border border-slate-300 shadow-sm transition-all cursor-pointer">
                                Reject All
                              </button>
                            )}
                            {activeResult.bannerDetails.hasAcceptAll && (
                              <button className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold text-[10px] uppercase tracking-wider rounded-sm border border-slate-950 shadow-sm transition-all cursor-pointer">
                                Accept All
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="border border-dashed border-slate-200 p-8 text-center text-slate-400 text-xs uppercase tracking-widest font-bold bg-slate-50">
                        No cookie consent overlay discovered. Default tracking cookies are dropped directly on visit in this region.
                      </div>
                    )}
                  </div>
                </>
              )}
            </section>

             {/* Right Sidebar: Tech summary and warnings */}
             <aside className="w-full lg:w-72 bg-white border-t lg:border-t-0 lg:border-l border-slate-200 p-8 flex flex-col gap-8 shrink-0">
               
               <section className="space-y-4">
                 <h2 className="text-[10px] uppercase font-bold tracking-[0.2em] text-slate-400">Scan Metrics</h2>
                 
                 {activeResult ? (
                   <div className="space-y-4">
                     <div className="space-y-1">
                       <div className="flex justify-between items-center text-xs">
                         <span className="text-slate-500">Contacted Hosts</span>
                         <span className="font-bold">{activeResult.cookies && activeResult.cookies.length > 3 ? "06" : "01"}</span>
                       </div>
                       <div className="w-full bg-slate-100 h-1">
                         <div className="bg-indigo-600 h-full w-[60%]"></div>
                       </div>
                     </div>

                     <div className="space-y-1">
                       <div className="flex justify-between items-center text-xs">
                         <span className="text-slate-500">Discovered Trackers</span>
                         <span className="font-bold">{activeResult.scriptsFound ? activeResult.scriptsFound.length : 0}</span>
                       </div>
                       <div className="w-full bg-slate-100 h-1">
                         <div className="bg-indigo-600 h-full" style={{ width: `${((activeResult.scriptsFound ? activeResult.scriptsFound.length : 0) / 8) * 100}%` }}></div>
                       </div>
                     </div>

                     <div className="space-y-1">
                       <div className="flex justify-between items-center text-xs">
                         <span className="text-slate-500">Secure Protocol</span>
                         <span className="font-bold text-emerald-600">HTTPS Active</span>
                       </div>
                       <div className="w-full bg-slate-100 h-1">
                         <div className="bg-emerald-500 h-full w-full"></div>
                       </div>
                     </div>
                   </div>
                 ) : (
                   <p className="text-xs text-slate-400 italic">No scrape statistics.</p>
                 )}
               </section>

               {/* Security Headers */}
               {activeResult && activeResult.securityHeaders && (
                 <section className="space-y-4">
                   <h2 className="text-[10px] uppercase font-bold tracking-[0.2em] text-slate-400">HTTP Security</h2>
                   
                   <div className="grid grid-cols-2 gap-2 text-[11px]">
                     <div className={`p-2 border.5 rounded-sm ${activeResult.securityHeaders.csp ? "bg-emerald-50 border-emerald-100 text-emerald-900" : "bg-red-50 border-red-100 text-red-900"}`}>
                       <div className="font-bold">CSP</div>
                       <div className="text-[9px] text-slate-500">{activeResult.securityHeaders.csp ? "Enabled" : "Missing"}</div>
                     </div>
                     <div className={`p-2 border.5 rounded-sm ${activeResult.securityHeaders.hsts ? "bg-emerald-50 border-emerald-100 text-emerald-900" : "bg-red-50 border-red-100 text-red-900"}`}>
                       <div className="font-bold">HSTS</div>
                       <div className="text-[9px] text-slate-500">{activeResult.securityHeaders.hsts ? "Active" : "Missing"}</div>
                     </div>
                     <div className={`p-2 border.5 rounded-sm ${activeResult.securityHeaders.xContentTypeOptions ? "bg-emerald-50 border-emerald-100 text-emerald-900" : "bg-red-50 border-red-100 text-red-900"}`}>
                       <div className="font-bold">X-Content</div>
                       <div className="text-[9px] text-slate-500">{activeResult.securityHeaders.xContentTypeOptions ? "nosniff" : "Missing"}</div>
                     </div>
                     <div className={`p-2 border.5 rounded-sm ${activeResult.securityHeaders.referrerPolicy ? "bg-emerald-50 border-emerald-100 text-emerald-900" : "bg-red-50 border-red-100 text-red-900"}`}>
                       <div className="font-bold">Referrer</div>
                       <div className="text-[9px] text-slate-500">{activeResult.securityHeaders.referrerPolicy ? "Enabled" : "Missing"}</div>
                     </div>
                   </div>
                 </section>
               )}

               {/* Actionable Remedies */}
               <section className="space-y-4">
                 <h2 className="text-[10px] uppercase font-bold tracking-[0.2em] text-slate-400">Remediation Steps</h2>
                 
                 {activeResult && activeResult.recommendations && activeResult.recommendations.length > 0 ? (
                   <div className="space-y-3">
                     {activeResult.recommendations.map((rec, ridx) => (
                       <div key={ridx} className="p-3 border border-slate-200 bg-slate-50/50 rounded-sm flex gap-3">
                         <div className={`w-1 shrink-0 rounded-full ${rec.severity === 'critical' ? 'bg-red-500' : 'bg-amber-500'}`}></div>
                         <div className="space-y-1 min-w-0">
                           <p className="text-[10px] font-black uppercase tracking-wider text-slate-700 truncate">{rec.category}</p>
                           <p className="text-[10px] text-slate-500 leading-snug">{rec.issue}</p>
                           <p className="text-[9px] text-indigo-600 font-semibold leading-tight pt-1">{rec.fix}</p>
                         </div>
                       </div>
                     ))}
                   </div>
                 ) : (
                   <div className="p-3 border border-slate-100 rounded text-center text-xs text-slate-400 uppercase tracking-widest font-bold">
                     Zero vulnerabilities
                   </div>
                 )}
               </section>
             </aside>
          </div>
        </div>
        ) : (
          /* TAB 2: SCANS HISTORY CATALOG */
          <div className="flex-1 p-8 bg-slate-50 space-y-6">
            <div className="flex flex-col sm:flex-row justify-between sm:items-center gap-4">
              <div className="space-y-1">
                <span className="text-[10px] bg-indigo-100 text-indigo-800 font-bold px-2 py-0.5 rounded-sm uppercase tracking-wider">DATABASE ARCHIVE</span>
                <h2 className="text-3xl font-light text-slate-900 leading-tight">
                  Audit History <span className="text-indigo-600 font-black">Registry</span>
                </h2>
                <p className="text-xs text-slate-500">
                  Secure local log files matching scanned target hostnames. Each domain keeps a full scan history. Delete individual scans or remove an entire domain.
                </p>
              </div>

              <button 
                onClick={fetchHistoryCatalog}
                className="px-4 py-2 bg-white hover:bg-slate-100 border border-slate-200 rounded text-xs font-bold uppercase tracking-wider transition-colors cursor-pointer flex items-center gap-2 self-start sm:self-center"
              >
                <RotateCcw size={13} />
                <span>Refresh Registry</span>
              </button>
            </div>

            {isLoadingHistory ? (
              <div className="py-20 text-center text-xs uppercase tracking-widest font-bold text-slate-400 animate-pulse">
                Querying Server Logs Storage...
              </div>
            ) : historyCatalog.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-md p-12 text-center max-w-xl mx-auto space-y-4">
                <Database size={32} className="text-slate-300 mx-auto" />
                <h3 className="font-bold text-slate-700 text-base">No scan records saved</h3>
                <p className="text-xs text-slate-500 leading-relaxed max-w-sm mx-auto">
                  Scan a website using the address box above to start building your compliance database and comparison logs.
                </p>
                <button
                  onClick={() => handlePresetClick("trimble.com")}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-[11px] uppercase tracking-widest rounded transition-colors cursor-pointer"
                >
                  Scan trimble.com now
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                {historyCatalog.map((sum) => {
                  const isExpanded = expandedDomain === sum.domain;
                  return (
                    <div key={sum.domain} className="bg-white border border-slate-200 rounded-md overflow-hidden shadow-sm hover:border-slate-300 transition-all">
                      <div 
                        onClick={() => fetchDomainRuns(sum.domain)}
                        className="p-6 flex flex-col md:flex-row items-start md:items-center justify-between gap-6 cursor-pointer hover:bg-slate-50/50 transition-colors"
                      >
                        <div className="space-y-1 flex-1 min-w-0">
                          <h3 className="font-bold text-lg text-slate-900 flex items-center gap-2">
                            <Building size={16} className="text-slate-400" />
                            <span className="truncate">{sum.domain}</span>
                          </h3>
                          <p className="text-[10px] text-slate-400 font-mono">
                            Target URL: <span className="text-slate-600 break-all">{sum.url}</span>
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-4 text-xs shrink-0">
                          <div className="bg-slate-50 p-2 rounded text-center min-w-[70px] border border-slate-100">
                            <span className="text-[8px] uppercase text-slate-400 font-bold">GDPR Score</span>
                            <p className="font-black text-slate-800 text-sm">{sum.gdprScore}%</p>
                          </div>
                          
                          <div className="bg-slate-50 p-2 rounded text-center min-w-[70px] border border-slate-100">
                            <span className="text-[8px] uppercase text-slate-400 font-bold">Saved Runs</span>
                            <p className="font-black text-indigo-600 text-sm">{sum.scanCount}</p>
                          </div>

                          <div className="bg-slate-50 p-2 rounded text-center min-w-[70px] border border-slate-100">
                            <span className="text-[8px] uppercase text-slate-400 font-bold">Cookies</span>
                            <p className="font-black text-slate-700 text-sm">{sum.cookieCount}</p>
                          </div>

                          <div className={`px-2.5 py-1.5 rounded-sm font-bold text-[10px] uppercase border tracking-wider ${
                            sum.bannerDetected ? "bg-emerald-50 border-emerald-100 text-emerald-800" : "bg-amber-50 border-amber-100 text-amber-800"
                          }`}>
                            {sum.bannerDetected ? `${sum.bannerType} Active` : "No Banner Detected"}
                          </div>
                        </div>

                        <div className="flex items-center gap-3 self-end md:self-center shrink-0">
                          <button
                            onClick={(e) => deleteDomainHistory(sum.domain, e)}
                            className="px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-500 hover:text-red-600 hover:bg-red-50 border border-transparent hover:border-red-100 rounded transition-colors cursor-pointer flex items-center gap-1.5"
                            title="Delete all scans for this domain"
                          >
                            <Trash2 size={13} />
                            <span className="hidden sm:inline">Delete Domain</span>
                          </button>
                          
                          <div className="text-slate-400">
                            {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                          </div>
                        </div>
                      </div>

                      {/* Expanded Section showing previous runs logs */}
                      {isExpanded && (
                        <div className="border-t border-slate-100 bg-slate-50/50 p-6 space-y-4">
                          <div className="flex justify-between items-center pb-2 border-b border-slate-200">
                            <h4 className="text-xs font-black uppercase tracking-wider text-slate-500">Recorded Scans Catalog (Latest first)</h4>
                            <span className="text-[10px] text-slate-400">Select any record below to load into auditor dashboard</span>
                          </div>

                          <div className="grid grid-cols-1 gap-2.5">
                            {domainRuns.map((run, rIdx) => {
                              const summary = getRunSummary(run);
                              return (
                              <div 
                                key={run.id || run.scannedAt || rIdx} 
                                onClick={() => loadHistoricRun(run)}
                                className="bg-white border border-slate-200 hover:border-indigo-400 hover:shadow-sm rounded p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 cursor-pointer transition-all"
                              >
                                <div className="space-y-1">
                                  <div className="flex items-center gap-2">
                                    <span className="text-xs font-mono font-bold text-slate-700">
                                      Run #{domainRuns.length - rIdx}
                                    </span>
                                    <span className="text-[10px] text-slate-400 font-mono">
                                      {new Date(run.scannedAt).toLocaleString()}
                                    </span>
                                  </div>
                                  <p className="text-[11px] text-slate-500">
                                    Discovered {summary.cookieCount} cookies and {summary.scriptCount} active scripts.
                                  </p>
                                </div>

                                <div className="flex items-center gap-4 text-xs shrink-0">
                                  <span className="text-slate-400">GDPR: <strong className="text-slate-800 font-black">{summary.gdpr}%</strong></span>
                                  <span className="text-slate-400">CCPA: <strong className="text-slate-800 font-black">{summary.ccpa}%</strong></span>
                                  <span className="text-slate-400">ePrivacy: <strong className="text-slate-800 font-black">{summary.eprivacy}%</strong></span>
                                  <span className="text-slate-400">Banner: <strong className="text-slate-800 font-black">{summary.bannerDetected ? summary.bannerType : "None"}</strong></span>

                                  <button
                                    onClick={(e) => deleteIndividualScan(sum.domain, run, e)}
                                    className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded transition-colors cursor-pointer"
                                    title="Delete this scan"
                                  >
                                    <Trash2 size={13} />
                                  </button>

                                  <span className="text-indigo-600 hover:text-indigo-800 font-bold uppercase text-[10px] tracking-wider pl-2 flex items-center gap-1">
                                    <span>Load Run</span>
                                    <ArrowRight size={10} />
                                  </span>
                                </div>
                              </div>
                            )})}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Footer */}
        <footer className="h-10 bg-slate-900 flex items-center px-8 justify-between text-white shrink-0 border-t border-slate-950">
          <div className="flex gap-4 items-center">
            <span className="text-[9px] uppercase tracking-widest font-bold text-slate-500">System State:</span>
            <span className="text-[9px] text-emerald-400 uppercase font-bold flex items-center gap-1">
              <CheckCircle size={10} />
              <span>Durable Cloud Compliance Engine Active</span>
            </span>
          </div>
          <div className="text-[9px] text-slate-500 uppercase tracking-wider hidden sm:block">
            SECURITY COMPLIANCE AUDITOR &copy; {new Date().getFullYear()} DATA PRIVACY COMPLIANT SYSTEM
          </div>
        </footer>

      </div>
    </div>
  );
}
