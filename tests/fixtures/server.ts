// Local fixture websites for tests. One HTTP server answers for many *.test hosts
// (Chromium maps *.test to 127.0.0.1 with --host-resolver-rules).
import http from "node:http";
import type { AddressInfo } from "node:net";

export const OT_DOMAIN_ID = "0190aaaa-bbbb-cccc-dddd-eeeeffff0001";
export const OT_RULES = { EU: "0190aaaa-0000-0000-0000-0000000000e1", US: "0190aaaa-0000-0000-0000-0000000000c1", DEFAULT: "0190aaaa-0000-0000-0000-0000000000d1" };

export interface Fixture {
  port: number; geo: { country: string; state: string }; close: () => Promise<void>; url: (host: string, p?: string) => string;
  /** A site on its own port that can go down (connection refused), come back, or show a parked page. */
  flaky: { url: (host: string) => string; set: (mode: "up" | "down" | "parked") => Promise<void> };
}

const page = (title: string, body: string, head = "") => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;

export async function startFixtures(): Promise<Fixture> {
  const geo = { country: "US", state: "TX" };
  let port = 0;
  const u = (host: string, p = "/") => `http://${host}:${port}${p}`;

  const nav = (prefix = "") => `<nav><a href="${prefix}/">Home</a> <a href="${prefix}/about">About</a> <a href="${prefix}/products/alpha">Product</a> <a href="${prefix}/products/beta">Product B</a> <a href="${prefix}/blog/2026/post-1">Post</a> <a href="https://elsewhere.example.com/x">External</a></nav>`;
  const footer = (dnss = false, extra = "") => `<footer style="margin-top:600px"><a href="/privacy">Privacy Notice</a>${dnss ? ' <a href="/dnss">Do Not Sell or Share My Personal Information</a>' : ""}${extra}</footer>`;
  const trackers = () => `
    function loadTrackers(which){
      if (which.analytics) { var s=document.createElement('script'); s.src='${u("tracker.test", "/ga.js")}'; document.head.appendChild(s); }
      if (which.ads) { var t=document.createElement('script'); t.src='${u("tracker.test", "/fbq.js")}'; document.head.appendChild(t); }
    }`;

  const genericBanner = (opts: { honorReject: boolean; persist: boolean; dnss?: boolean; settingsLink?: boolean }) => page("Site", `
    ${nav()}<h1>Welcome</h1>${footer(opts.dnss, opts.settingsLink ? ' <a href="#" onclick="document.cookie=\'site_consent=; path=/; max-age=0\'; location.reload(); return false;">Cookie settings</a>' : "")}
    <div id="cookie-banner" style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#eee;display:none">
      <p>We use cookies to improve your experience.</p>
      <button id="rej">Reject all</button> <button id="acc">Accept all</button>
    </div>
    <script>
      ${trackers()}
      var c = document.cookie.match(/site_consent=(\\w+)/);
      var b = document.getElementById('cookie-banner');
      if (!c) { b.style.display='block'; } else if (c[1]==='accepted') { loadTrackers({analytics:1, ads:1}); }
      else if (c[1]==='rejected' && !${opts.honorReject}) { loadTrackers({analytics:1, ads:1}); }
      document.getElementById('acc').onclick = function(){ document.cookie='site_consent=accepted; path=/; max-age=31536000'; b.style.display='none'; loadTrackers({analytics:1, ads:1}); };
      document.getElementById('rej').onclick = function(){
        if (${opts.persist}) document.cookie='site_consent=rejected; path=/; max-age=31536000';
        b.style.display='none';
        if (!${opts.honorReject}) loadTrackers({analytics:1, ads:1});
      };
    </script>`);

  const otStub = () => `
(function(){
  var me = document.currentScript; var id = me.getAttribute('data-domain-script');
  var CDN = '${u("cdn.cookielaw.test")}'.replace(/\\/$/, '');
  ${trackers()}
  window.jsonFeed = function(g){ start(g); };
  var gs = document.createElement('script'); gs.src = '${u("geolocation.onetrust.test", "/cookieconsentpub/v1/geo/location")}'; document.head.appendChild(gs);
  function getConsent(){ var m = document.cookie.match(/OptanonConsent=([^;]+)/); if(!m) return null; var p = new URLSearchParams(m[1]); return p.get('groups'); }
  function apply(groups){ window.OnetrustActiveGroups = ',' + groups.filter(function(g){return g.v}).map(function(g){return g.id}).join(',') + ',';
    var on = function(id){ return groups.some(function(g){return g.id===id && g.v}); };
    loadTrackers({analytics: on('C0002'), ads: on('C0004')}); }
  function save(groups){
    var v = 'isGpcEnabled=' + (navigator.globalPrivacyControl ? 1 : 0) + '&datestamp=Mon+Dec+14+2026&version=202512.1.0&consentId=abc-123&groups=' + encodeURIComponent(groups.map(function(g){return g.id+':'+(g.v?1:0)}).join(','));
    document.cookie = 'OptanonConsent=' + v + '; path=/; max-age=31536000';
    document.cookie = 'OptanonAlertBoxClosed=2026-12-14T00:00:00.000Z; path=/; max-age=31536000';
  }
  function start(geo){
    fetch(CDN + '/consent/' + id + '/' + id + '.json').then(function(r){return r.json()}).then(function(rs){
      var rule = rs.RuleSet.find(function(r){ return (r.Countries||[]).indexOf(geo.country.toLowerCase())>=0 || (r.States && r.States[geo.country.toLowerCase()] || []).indexOf((geo.state||'').toLowerCase())>=0; }) || rs.RuleSet.find(function(r){return r.Default});
      return fetch(CDN + '/consent/' + id + '/' + rule.Id + '/en.json').then(function(r){return r.json()}).then(function(cfg){ render(rule, cfg); });
    });
  }
  function render(rule, cfg){
    var dd = cfg.DomainData;
    window.OneTrust = { version: '202512.1.0', GetDomainData: function(){ return dd; } };
    // Deliberate defects: a C0003 cookie set regardless of consent, and a cookie OneTrust does not list.
    document.cookie = 'lang_pref=de; path=/; max-age=86400';
    document.cookie = 'mystery_id=xyz123; path=/; max-age=86400';
    var optIn = rule.Type === 'GDPR';
    var groups = dd.Groups.map(function(g){ return { id: g.OptanonGroupId, v: g.OptanonGroupId === 'C0001' || (!optIn && !(navigator.globalPrivacyControl && g.OptanonGroupId === 'C0004')) }; });
    var saved = getConsent();
    if (saved) { groups = saved.split(',').map(function(p){ var x = p.split(':'); return { id: x[0], v: x[1] === '1' }; }); apply(groups); return; }
    apply(groups);
    var sdk = document.createElement('div'); sdk.id = 'onetrust-consent-sdk';
    sdk.innerHTML = '<div id="onetrust-banner-sdk" style="position:fixed;bottom:0;left:0;right:0;height:140px;background:#fff;border-top:1px solid #000"><p>We use cookies.</p>' +
      '<button id="onetrust-pc-btn-handler">Cookie Settings</button>' + (optIn || true ? '<button id="onetrust-reject-all-handler">Reject All</button>' : '') +
      '<button id="onetrust-accept-btn-handler">Accept All Cookies</button></div>';
    document.body.appendChild(sdk);
    var close = function(){ document.getElementById('onetrust-banner-sdk').style.display = 'none'; };
    document.getElementById('onetrust-accept-btn-handler').onclick = function(){ groups.forEach(function(g){ g.v = true; }); save(groups); apply(groups); close(); };
    document.getElementById('onetrust-reject-all-handler').onclick = function(){ groups.forEach(function(g){ g.v = g.id === 'C0001'; }); save(groups); window.OnetrustActiveGroups = ',C0001,'; close(); };
  }
})();`;

  // Dark patterns: faint reject, pre-ticked switches, close = accept, browsing = consent.
  const darkBanner = () => page("Site G", `
    ${nav()}<h1>G</h1><footer style="margin-top:600px"><a href="/privacy-gone">Privacy Policy</a> <a href="/cookie-policy">Cookie Policy</a></footer>
    <div id="cookie-banner" style="position:fixed;bottom:0;left:0;right:0;background:#fff;color:#111;padding:16px;display:none;border-top:1px solid #ccc">
      <button id="x" aria-label="Close" style="position:absolute;right:8px;top:4px;background:none;border:0;font-size:18px">×</button>
      <p>We use cookies. By continuing to browse this site you agree to our use of cookies. <a href="/vendors">Our partners</a></p>
      <button id="acc" style="background:#0a7d22;color:#fff;font-size:20px;padding:14px 48px;border:0">Accept all</button>
      <button id="set" style="background:none;border:0;color:#555;font-size:12px;text-decoration:underline">Cookie settings</button>
      <button id="rej" style="background:none;border:0;color:#bbb;font-size:11px;padding:0">Reject</button>
      <div id="pc" style="display:none"><label><input type="checkbox" checked disabled> Strictly necessary</label>
        <label><input type="checkbox" id="an" checked> Analytics</label> <label><input type="checkbox" id="mk" checked> Marketing</label> <button id="save">Save</button></div>
    </div>
    <script>
      ${trackers()}
      var c = document.cookie.match(/g_consent=(\\w+)/), b = document.getElementById('cookie-banner');
      var accept = function(){ document.cookie='g_consent=accepted; path=/; max-age=31536000'; b.style.display='none'; loadTrackers({analytics:1, ads:1}); };
      if (c) { if (c[1]==='accepted') loadTrackers({analytics:1, ads:1}); }
      else if (sessionStorage.getItem('g_seen')) accept();
      else { b.style.display='block'; sessionStorage.setItem('g_seen','1'); }
      document.getElementById('acc').onclick = accept;
      document.getElementById('x').onclick = accept;
      document.getElementById('rej').onclick = function(){ document.cookie='g_consent=rejected; path=/; max-age=31536000'; b.style.display='none'; };
      document.getElementById('set').onclick = function(){ document.getElementById('pc').style.display='block'; };
      document.getElementById('save').onclick = function(){ var on = document.getElementById('an').checked || document.getElementById('mk').checked;
        document.cookie='g_consent=' + (on ? 'accepted' : 'rejected') + '; path=/; max-age=31536000'; b.style.display='none'; if (on) loadTrackers({analytics:1, ads:1}); };
    </script>`);

  // Cookie wall: full-screen overlay, accept or "manage options" only.
  const wallBanner = () => page("Site H", `
    ${nav()}<h1>H</h1><footer style="margin-top:600px"><a href="/privacy">Privacy</a> <a href="/info">Cookie Notice</a> <a href="#" id="cs">Cookie settings</a></footer>
    <div id="wall" style="position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,.5);z-index:10;display:none">
      <div id="cookie-dialog" role="dialog" aria-modal="true" style="margin:15% auto;width:50%;background:#fff;padding:20px">
        <p>This site uses cookies.</p><button id="acc">Accept all</button> <button id="manage">Manage options</button>
        <div id="pc" style="display:none"><button id="rejall">Reject all</button></div>
      </div>
    </div>
    <script>
      ${trackers()}
      var c = document.cookie.match(/h_consent=(\\w+)/), w = document.getElementById('wall');
      if (!c) { w.style.display='block'; document.body.style.overflow='hidden'; } else if (c[1]==='accepted') loadTrackers({analytics:1, ads:1});
      var done = function(v){ document.cookie='h_consent=' + v + '; path=/; max-age=31536000'; w.style.display='none'; document.body.style.overflow=''; if (v==='accepted') loadTrackers({analytics:1, ads:1}); };
      document.getElementById('acc').onclick = function(){ done('accepted'); };
      document.getElementById('manage').onclick = function(){ document.getElementById('pc').style.display='block'; };
      document.getElementById('rejall').onclick = function(){ done('rejected'); };
    </script>`);

  const ruleSet = {
    RuleSet: [
      { Id: OT_RULES.EU, Name: "EU GDPR", Type: "GDPR", Countries: ["de", "fr", "nl"], States: {} },
      { Id: OT_RULES.US, Name: "California", Type: "CCPA", Countries: [], States: { us: ["ca"] } },
      { Id: OT_RULES.DEFAULT, Name: "Global", Type: "GENERIC", Countries: [], States: {}, Default: true },
    ],
  };
  const domainData = {
    DomainData: {
      Groups: [
        { OptanonGroupId: "C0001", GroupName: "Strictly Necessary Cookies", Cookies: [{ Name: "OptanonConsent" }, { Name: "OptanonAlertBoxClosed" }] },
        { OptanonGroupId: "C0002", GroupName: "Performance Cookies", Cookies: [{ Name: "_ga" }] },
        { OptanonGroupId: "C0003", GroupName: "Functional Cookies", Cookies: [{ Name: "lang_pref" }] },
        { OptanonGroupId: "C0004", GroupName: "Targeting Cookies", Cookies: [], Hosts: [{ HostName: "tracker.test", Cookies: [{ Name: "_fbp" }] }] },
      ],
    },
  };

  const server = http.createServer((req, res) => {
    const host = (req.headers.host || "").split(":")[0];
    const path = new URL(req.url || "/", "http://x").pathname;
    const send = (status: number, type: string, body: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": type, "access-control-allow-origin": "*", ...headers });
      res.end(body);
    };
    const html = (b: string) => send(200, "text/html; charset=utf-8", b);
    // Egress services (called by Node, not the browser)
    if (path === "/egress/ipinfo") return send(200, "application/json", JSON.stringify({ ip: "203.0.113.7", city: "Test", region: geo.state === "TX" ? "Texas" : geo.state === "CA" ? "California" : "Hesse", country: geo.country }));
    if (path === "/egress/otgeo") return send(200, "application/javascript", `jsonFeed(${JSON.stringify({ country: geo.country, state: geo.state, stateName: "", continent: geo.country === "US" ? "NA" : "EU" })});`);

    if (/^site-[a-d]\.test$/.test(host) && path === "/privacy") return html(page("Privacy Notice", "<h1>Privacy Notice</h1>"));
    if (/^site-[a-d]\.test$/.test(host) && path === "/dnss") return html(page("Your Privacy Choices", "<h1>Do Not Sell or Share My Personal Information</h1>"));
    switch (host) {
      case "tracker.test":
        if (path === "/ga.js") return send(200, "application/javascript", `document.cookie='_ga=GA1.1.1234567890.1765670400; path=/; max-age=63072000'; var gid='Q'+(location.hostname.charCodeAt(5)*7919).toString(36).toUpperCase()+'9X7'; document.cookie='_ga_'+gid+'=GS1.1.1765670400.1.0; path=/; max-age=63072000'; new Image().src='${u("tracker.test", "/g/collect")}?v=2&gcs=G111&tid=G-TEST';`);
        if (path === "/fbq.js") return send(200, "application/javascript", `document.cookie='_fbp=fb.1.1765670400.987654321; path=/; max-age=7776000'; new Image().src='${u("ads.test", "/tr")}?id=1';`);
        return send(204, "text/plain", "");
      case "ads.test":
        return send(204, "text/plain", "");
      case "geolocation.onetrust.test":
        return send(200, "application/javascript", `jsonFeed(${JSON.stringify({ country: geo.country, state: geo.state, stateName: "", continent: geo.country === "US" ? "NA" : "EU" })});`);
      case "cdn.cookielaw.test":
        if (path.endsWith("otSDKStub.js")) return send(200, "application/javascript", otStub());
        if (path === `/consent/${OT_DOMAIN_ID}/${OT_DOMAIN_ID}.json`) return send(200, "application/json", JSON.stringify(ruleSet));
        if (/\/consent\/[^/]+\/[^/]+\/en\.json$/.test(path)) return send(200, "application/json", JSON.stringify(domainData));
        return send(404, "text/plain", "nope");
      case "site-a.test": // No banner; trackers load at once
        if (path === "/sitemap.xml") return send(200, "application/xml", `<?xml version="1.0"?><urlset><url><loc>${u("site-a.test", "/contact")}</loc></url><url><loc>${u("site-a.test", "/careers")}</loc></url></urlset>`);
        return html(page("Site A", `${nav()}<h1>A ${path}</h1>${footer()}<script>localStorage.setItem('ab_bucket','b'); ${trackers()}; loadTrackers({analytics:1, ads:1});</script>`));
      case "site-b.test": // Compliant generic banner
        return html(genericBanner({ honorReject: true, persist: true, dnss: true, settingsLink: true }));
      case "site-c.test": // Reject ignored and not remembered
        return html(genericBanner({ honorReject: false, persist: false }));
      case "site-d.test": // Fake OneTrust
        return html(page("Site D", `${nav()}<h1>D</h1>${footer(true, ' <button class="ot-sdk-show-settings">Cookie Settings</button>')}`, `<script src="${u("cdn.cookielaw.test", "/scripttemplates/otSDKStub.js")}" data-domain-script="${OT_DOMAIN_ID}"></script>`));
      case "site-g.test": // Dark patterns and broken links
        if (path === "/privacy-gone") return send(404, "text/html", page("Not found", "<h1>Not found</h1>"));
        if (path === "/cookie-policy") return html(page("Cookie Policy", "<h1>Cookie Policy</h1>"));
        if (path === "/vendors") return html(page("Page not found", "<h1>Sorry, this page doesn't exist</h1>"));
        return html(darkBanner());
      case "site-h.test": // Cookie wall; privacy link is a soft 404; cookie notice link opens an unrelated page
        if (path === "/privacy") return html(page("Page not found", "<h1>Oops! Page not found</h1>"));
        if (path === "/info") return html(page("Welcome to H", "<h1>Welcome</h1>"));
        return html(wallBanner());
      case "site-i.test": // Redirects to a product page on another host, which is gone (404)
        return send(301, "text/html", "", { location: u("product-i.test", "/en/products-and-solutions/product-i") });
      case "product-i.test":
        return send(404, "text/html", page("Page not found", "<h1>Page not found</h1>"));
      case "site-k.test": // Redirects to a host that no longer resolves
        return send(302, "text/html", "", { location: "http://retired-k.invalid/" });
      case "site-o.test": // The apex sends everything to its www twin
        return send(301, "text/html", "", { location: u("www.site-o.test", path) });
      case "www.site-o.test":
        return html(page("Site O", `${nav()}<h1>O ${path}</h1>${footer()}`));
      case "site-m.test": // Nothing of its own: every URL redirects to site-a (which sets trackers)
        return send(301, "text/html", "", { location: u("site-a.test", "/") });
      case "site-n.test": // The start page redirects to site-a, but the host has a login page of its own
        if (path === "/sitemap.xml") return send(200, "application/xml", `<?xml version="1.0"?><urlset><url><loc>${u("site-n.test", "/login")}</loc></url></urlset>`);
        if (path === "/login" || path === "/help") return html(page("Sign in", `<h1>Sign in</h1><form><input name="user"><button>Sign in</button></form><a href="/help">Help</a> <a href="/privacy">Privacy</a>`));
        if (path === "/privacy") return html(page("Privacy", "<h1>Privacy</h1>"));
        return send(302, "text/html", "", { location: u("site-a.test", "/") });
      case "site-l.test": // Two redirects on the same host, then a working page
        if (path === "/") return send(301, "text/html", "", { location: u("site-l.test", "/en/") });
        if (path === "/en/") return send(302, "text/html", "", { location: u("site-l.test", "/en/home") });
        return html(page("Site L", `${nav()}<h1>L ${path}</h1>${footer()}`));
      case "site-e.test": // Bot challenge
        return send(403, "text/html", page("Just a moment...", "<p>Checking your browser before accessing the site.</p>"), { "cf-mitigated": "challenge" });
      case "site-f.test": // Platform not-found page
        return send(404, "text/html", page("Site not found · Netlify", "<p>Looks like you followed a broken link.</p>"));
      default:
        return send(404, "text/plain", `unknown host ${host}`);
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;

  let flakyMode: "up" | "down" | "parked" = "up";
  const flakyServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(flakyMode === "parked" ? page("example.test is for sale", "<p>Buy this domain. This domain is parked free.</p>")
      : page("Flaky site", `<h1>Back online</h1><a href="/about">About</a><a href="/privacy">Privacy</a>`));
  });
  await new Promise<void>((r) => flakyServer.listen(0, "127.0.0.1", () => r()));
  const flakyPort = (flakyServer.address() as AddressInfo).port;
  const listening = () => flakyServer.listening;
  const setFlaky = async (mode: "up" | "down" | "parked") => {
    flakyMode = mode;
    if (mode === "down" && listening()) await new Promise<void>((r) => { flakyServer.closeAllConnections?.(); flakyServer.close(() => r()); });
    if (mode !== "down" && !listening()) await new Promise<void>((r) => flakyServer.listen(flakyPort, "127.0.0.1", () => r()));
  };
  return {
    port, geo, url: u,
    flaky: { url: (host) => `http://${host}:${flakyPort}/`, set: setFlaky },
    close: async () => {
      if (listening()) await new Promise<void>((r) => { flakyServer.closeAllConnections?.(); flakyServer.close(() => r()); });
      await new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); });
    },
  };
}
