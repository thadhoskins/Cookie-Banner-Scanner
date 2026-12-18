// Sign-in against a fake Okta that behaves like Okta's authorization servers:
// - a custom authorization server (/oauth2/default) refuses the "groups" scope (invalid_scope)
//   and, when the groups claim is only set up for userinfo, leaves groups out of the ID token;
// - the org server (no /oauth2/ path) accepts the "groups" scope;
// - the logout endpoint wants id_token_hint and a registered post_logout_redirect_uri.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { createAuth, defaultScopes, authConfigFromEnv, type AuthConfig } from "../scanner/cloud/auth";

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "okta1", alg: "RS256", use: "sig" };
const ORG_GROUPS = ["Everyone", "cookie-monitor-admins"];
const codes = new Map<string, { nonce: string; scope: string; server: string }>();
let logouts: URLSearchParams[] = [];
let groupsInIdToken = false;

const okta = http.createServer(async (req, res) => {
  const u = new URL(req.url!, BASE_OKTA);
  const json = (o: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  // "/oauth2/default/..." is the custom server, anything else the org server.
  const custom = u.pathname.startsWith("/oauth2/default");
  const iss = custom ? `${BASE_OKTA}/oauth2/default` : BASE_OKTA;
  const pre = custom ? "/oauth2/default/v1" : "/oauth2/v1";
  const p = u.pathname.replace(/^\/oauth2\/default/, "");
  if (p === "/.well-known/openid-configuration") {
    return json({ issuer: iss, authorization_endpoint: `${BASE_OKTA}${pre}/authorize`, token_endpoint: `${BASE_OKTA}${pre}/token`, userinfo_endpoint: `${BASE_OKTA}${pre}/userinfo`, jwks_uri: `${BASE_OKTA}${pre}/keys`, end_session_endpoint: `${BASE_OKTA}${pre}/logout` });
  }
  const ep = u.pathname.slice(pre.length);
  if (ep === "/keys") return json({ keys: [jwk] });
  if (ep === "/authorize") {
    const scope = u.searchParams.get("scope") ?? "";
    const back = new URL(u.searchParams.get("redirect_uri")!);
    back.searchParams.set("state", u.searchParams.get("state")!);
    if (custom && scope.split(" ").includes("groups")) {
      back.searchParams.set("error", "invalid_scope");
      back.searchParams.set("error_description", "One or more scopes are not configured for the authorization server resource.");
    } else {
      const code = `code${codes.size}`;
      codes.set(code, { nonce: u.searchParams.get("nonce")!, scope, server: iss });
      back.searchParams.set("code", code);
    }
    res.writeHead(302, { location: back.toString() });
    return res.end();
  }
  if (ep === "/token") {
    let body = ""; for await (const c of req) body += c;
    const c = codes.get(new URLSearchParams(body).get("code")!);
    if (!c) return json({ error: "invalid_grant" }, 400);
    // Custom server without the groups claim in the ID token: only sub, nonce and the minimum.
    const claims: Record<string, unknown> = { nonce: c.nonce, ver: 1 };
    if (!custom && c.scope.includes("groups")) claims.groups = ORG_GROUPS;
    if (custom && groupsInIdToken) claims.groups = ORG_GROUPS;
    if (!custom) { claims.name = "Org User"; claims.email = "org.user@example.com"; }
    const id_token = await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "okta1" }).setIssuer(c.server).setAudience("okta-client").setSubject("00u1abc").setIssuedAt().setExpirationTime("1h").sign(privateKey);
    return json({ token_type: "Bearer", access_token: "at-okta", id_token, scope: c.scope });
  }
  if (ep === "/userinfo") {
    if (req.headers.authorization !== "Bearer at-okta") return json({ error: "invalid_token" }, 401);
    return json({ sub: "00u1abc", name: "Custom User", email: "custom.user@example.com", groups: ["cookie-monitor-viewers"] });
  }
  if (ep === "/logout") {
    logouts.push(u.searchParams);
    if (!u.searchParams.get("id_token_hint")) return json({ errorCode: "E0000001", errorSummary: "id_token_hint is required" }, 400);
    res.writeHead(302, { location: u.searchParams.get("post_logout_redirect_uri")! });
    return res.end();
  }
  res.writeHead(404); res.end();
});
await new Promise<void>((r) => okta.listen(0, "127.0.0.1", r));
const BASE_OKTA = `http://127.0.0.1:${(okta.address() as AddressInfo).port}`;

async function hub(issuer: string, extra: Partial<AuthConfig> = {}) {
  const app = express();
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const auth = await createAuth({
    publicUrl: base, issuer, clientId: "okta-client", clientSecret: "secret", sessionSecret: "s".repeat(40), scopes: defaultScopes(issuer),
    groupsClaim: "groups", viewerGroups: ["cookie-monitor-viewers", "cookie-monitor-admins"], adminGroups: ["cookie-monitor-admins"], sessionHours: 8, ...extra,
  });
  app.use(auth.routes);
  app.get("/api/me", auth.require, (req, res) => { res.json((req as any).user); });
  return { base, close: () => srv.close() };
}
const servers: { close(): void }[] = [];
after(() => { okta.close(); for (const s of servers) s.close(); });

/** Browser steps: /auth/login → Okta → /auth/callback. Returns the cookies the hub set, or the callback response. */
async function signIn(base: string) {
  const r1 = await fetch(`${base}/auth/login`, { redirect: "manual" });
  const login = r1.headers.get("set-cookie")!.split(";")[0];
  const r2 = await fetch(r1.headers.get("location")!, { redirect: "manual" });
  const r3 = await fetch(r2.headers.get("location")!, { redirect: "manual", headers: { cookie: login } });
  const jar = r3.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => !c.endsWith("="));
  return { r3, authorizeUrl: new URL(r1.headers.get("location")!), session: jar.find((c) => c.startsWith("ccm_session=")), idt: jar.find((c) => c.startsWith("ccm_idt=")) };
}

test("default scopes follow the kind of Okta authorization server", () => {
  assert.equal(defaultScopes("https://example.okta.com"), "openid profile email groups");
  assert.equal(defaultScopes("https://example.okta.com/"), "openid profile email groups");
  assert.equal(defaultScopes("https://example.okta.com/oauth2/default"), "openid profile email");
  assert.equal(defaultScopes("https://example.okta.com/oauth2/aus1a2b3c4"), "openid profile email");
});

test("the settings pick the default scopes unless OIDC_SCOPES is set", async () => {
  const env = { PUBLIC_URL: "https://x.example.com", OIDC_ISSUER: "https://example.okta.com/oauth2/default", OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s", SESSION_SECRET: "k".repeat(40) };
  assert.equal((await authConfigFromEnv(env)).scopes, "openid profile email");
  assert.equal((await authConfigFromEnv({ ...env, OIDC_SCOPES: "openid groups" })).scopes, "openid groups");
});

test("Okta org server: groups scope, groups in the ID token, admin role", async () => {
  const h = await hub(BASE_OKTA); servers.push(h);
  const { r3, authorizeUrl, session } = await signIn(h.base);
  assert.equal(r3.status, 302, await r3.text());
  assert.equal(authorizeUrl.searchParams.get("scope"), "openid profile email groups");
  assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
  const me = await (await fetch(`${h.base}/api/me`, { headers: { cookie: session! } })).json();
  assert.deepEqual([me.name, me.email, me.roles], ["Org User", "org.user@example.com", ["viewer", "admin"]]);
});

test("Okta custom server: no groups scope; groups, name and email come from userinfo", async () => {
  const h = await hub(`${BASE_OKTA}/oauth2/default`); servers.push(h);
  const { r3, authorizeUrl, session } = await signIn(h.base);
  assert.equal(r3.status, 302, await r3.text());
  assert.equal(authorizeUrl.searchParams.get("scope"), "openid profile email");
  const me = await (await fetch(`${h.base}/api/me`, { headers: { cookie: session! } })).json();
  assert.deepEqual([me.name, me.email, me.roles], ["Custom User", "custom.user@example.com", ["viewer"]]);
});

test("Okta custom server with the groups claim in the ID token: the token wins over userinfo", async () => {
  groupsInIdToken = true;
  try {
    const h = await hub(`${BASE_OKTA}/oauth2/default`); servers.push(h);
    const { session } = await signIn(h.base);
    const me = await (await fetch(`${h.base}/api/me`, { headers: { cookie: session! } })).json();
    assert.deepEqual(me.roles, ["viewer", "admin"], "ID token groups are not replaced by userinfo's");
    assert.equal(me.name, "Custom User", "missing name filled from userinfo");
  } finally { groupsInIdToken = false; }
});

test("asking a custom server for the groups scope fails with Okta's message, not a crash", async () => {
  const h = await hub(`${BASE_OKTA}/oauth2/default`, { scopes: "openid profile email groups" }); servers.push(h);
  const { r3 } = await signIn(h.base);
  assert.equal(r3.status, 403);
  assert.match(await r3.text(), /One or more scopes are not configured/);
});

test("sign-out sends id_token_hint, client_id and the sign-out redirect to Okta", async () => {
  const h = await hub(BASE_OKTA); servers.push(h);
  const { session, idt } = await signIn(h.base);
  assert.ok(idt, "the ID token is kept for sign-out");
  logouts = [];
  const r = await fetch(`${h.base}/auth/logout`, { redirect: "manual", headers: { cookie: `${session}; ${idt}` } });
  assert.equal(r.status, 302);
  assert.ok(r.headers.getSetCookie().some((c) => c.startsWith("ccm_session=;")), "session cleared");
  const to = new URL(r.headers.get("location")!);
  assert.equal(to.pathname, "/oauth2/v1/logout");
  const back = await fetch(to, { redirect: "manual" });
  assert.equal(back.status, 302, "Okta accepted the logout");
  assert.equal(back.headers.get("location"), `${h.base}/`);
  assert.equal(logouts[0].get("client_id"), "okta-client");
  assert.equal(logouts[0].get("id_token_hint"), decodeURIComponent(idt!.split("=")[1]));
});

test("the ID token cookie is limited to /auth, so API requests don't carry it", async () => {
  const h = await hub(BASE_OKTA); servers.push(h);
  const r1 = await fetch(`${h.base}/auth/login`, { redirect: "manual" });
  const r2 = await fetch(r1.headers.get("location")!, { redirect: "manual" });
  const r3 = await fetch(r2.headers.get("location")!, { redirect: "manual", headers: { cookie: r1.headers.get("set-cookie")!.split(";")[0] } });
  const idt = r3.headers.getSetCookie().find((c) => c.startsWith("ccm_idt="))!;
  assert.match(idt, /Path=\/auth;/);
  assert.match(idt, /HttpOnly; Secure; SameSite=Lax/);
});
