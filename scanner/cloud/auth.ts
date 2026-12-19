// Sign-in for the cloud hub: OpenID Connect with Okta (any OIDC provider works), authorization code flow with PKCE,
// done by the API itself, so the session is an HttpOnly cookie that also covers CSV downloads
// and screenshots. Roles come from the IdP's group claim:
//   viewer: may read everything (any signed-in user, unless VIEWER_GROUPS limits it)
//   admin:  may change things (start scans, import sites, mark sites dead): ADMIN_GROUPS
//   onetrust: may change OneTrust (schedule scans, publish scripts): ONETRUST_ADMIN_GROUPS. Separate
//           from admin, so scanning admins do not get publish rights (docs/MERGE-PLAN.md §3.4).
// Okta specifics are handled here: the default scopes depend on the kind of authorization server,
// groups and profile claims missing from the ID token are read from the userinfo endpoint, and
// sign-out sends id_token_hint (Okta's logout endpoint wants it).
// Settings (docs/DEPLOYMENT.md §7): PUBLIC_URL, OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_SECRET_ARN
// (a Secrets Manager secret {"clientSecret": "...", "sessionSecret": "..."}), OIDC_SCOPES,
// OIDC_GROUPS_CLAIM, VIEWER_GROUPS, ADMIN_GROUPS, ONETRUST_ADMIN_GROUPS, SESSION_HOURS.
import { createHash, randomBytes } from "node:crypto";
import type express from "express";
import { SignJWT, createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

export type Role = "viewer" | "admin" | "onetrust";
export interface User { sub: string; name: string; email?: string; roles: Role[] }
export interface AuthConfig {
  publicUrl: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  scopes: string;
  groupsClaim: string;
  viewerGroups: string[];
  adminGroups: string[];
  /** May change OneTrust (ONETRUST_ADMIN_GROUPS). */
  oneTrustGroups?: string[];
  sessionHours: number;
}

const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/**
 * Okta has two kinds of authorization server:
 *  - the org server (issuer https://<org>.okta.com): it has a built-in "groups" scope, and returns
 *    the groups claim set up on the app when that scope is asked for;
 *  - custom servers (issuer https://<org>.okta.com/oauth2/<id>, e.g. /oauth2/default): they have no
 *    "groups" scope unless someone creates one (asking for it fails with invalid_scope); the
 *    groups claim is added to the server and included in the ID token.
 * Other providers: the org-server form, which most of them accept.
 */
export function defaultScopes(issuer: string): string {
  let p = "";
  try { p = new URL(issuer).pathname.replace(/\/$/, ""); } catch { /* checked elsewhere */ }
  return /\/oauth2\/[^/]+$/.test(p) ? "openid profile email" : "openid profile email groups";
}

/** Reads the settings; the two secrets come from Secrets Manager (or, for tests, OIDC_CLIENT_SECRET and SESSION_SECRET). */
/** The client secret as it is now in Secrets Manager (for createAuth's reloadClientSecret). */
export async function readClientSecret(env = process.env): Promise<string> {
  if (!env.OIDC_SECRET_ARN) return env.OIDC_CLIENT_SECRET ?? "";
  const { SecretsManagerClient, GetSecretValueCommand } = await import("@aws-sdk/client-secrets-manager");
  const out = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: env.OIDC_SECRET_ARN }));
  return JSON.parse(out.SecretString ?? "{}").clientSecret ?? "";
}

export async function authConfigFromEnv(env = process.env): Promise<AuthConfig> {
  let clientSecret = env.OIDC_CLIENT_SECRET ?? "", sessionSecret = env.SESSION_SECRET ?? "";
  if (env.OIDC_SECRET_ARN) {
    const { SecretsManagerClient, GetSecretValueCommand } = await import("@aws-sdk/client-secrets-manager");
    const out = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: env.OIDC_SECRET_ARN }));
    const v = JSON.parse(out.SecretString ?? "{}");
    clientSecret = v.clientSecret ?? clientSecret;
    sessionSecret = v.sessionSecret ?? sessionSecret;
  }
  for (const [k, v] of Object.entries({ PUBLIC_URL: env.PUBLIC_URL, OIDC_ISSUER: env.OIDC_ISSUER, OIDC_CLIENT_ID: env.OIDC_CLIENT_ID })) if (!v) throw new Error(`${k} is not set`);
  if (sessionSecret.length < 32) throw new Error("The session secret must be at least 32 characters (sessionSecret in the OIDC secret)");
  return {
    publicUrl: env.PUBLIC_URL!.replace(/\/$/, ""), issuer: env.OIDC_ISSUER!.replace(/\/$/, ""), clientId: env.OIDC_CLIENT_ID!, clientSecret, sessionSecret,
    scopes: env.OIDC_SCOPES || defaultScopes(env.OIDC_ISSUER!), groupsClaim: env.OIDC_GROUPS_CLAIM || "groups",
    viewerGroups: list(env.VIEWER_GROUPS), adminGroups: list(env.ADMIN_GROUPS), oneTrustGroups: list(env.ONETRUST_ADMIN_GROUPS), sessionHours: Number(env.SESSION_HOURS || 8),
  };
}

interface Discovery { authorization_endpoint: string; token_endpoint: string; jwks_uri: string; end_session_endpoint?: string; userinfo_endpoint?: string; issuer: string }

const SESSION = "ccm_session";
const LOGIN = "ccm_login";
/** The ID token, kept only for sign-out (id_token_hint). Path /auth: never sent to the API. */
const ID_TOKEN = "ccm_idt";

function cookies(req: express.Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const cookie = (name: string, value: string, maxAgeSeconds: number, path = "/") =>
  `${name}=${encodeURIComponent(value)}; Path=${path}; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
const b64url = (b: Buffer) => b.toString("base64url");

export function rolesFor(groups: string[], cfg: Pick<AuthConfig, "viewerGroups" | "adminGroups" | "oneTrustGroups">): User["roles"] {
  const g = new Set(groups);
  const admin = cfg.adminGroups.some((x) => g.has(x));
  const onetrust = (cfg.oneTrustGroups ?? []).some((x) => g.has(x));
  const viewer = admin || onetrust || !cfg.viewerGroups.length || cfg.viewerGroups.some((x) => g.has(x));
  return [...(viewer ? ["viewer" as const] : []), ...(admin ? ["admin" as const] : []), ...(onetrust ? ["onetrust" as const] : [])];
}

/** Only same-site paths after sign-in, never another host. */
const safeNext = (n: unknown) => (typeof n === "string" && /^\/(?!\/)[\w\-./?=&%#:+~]*$/.test(n) ? n : "/");

export interface Auth {
  routes: express.Router;
  /** Sets req.user, or answers 401 (API) / redirects to sign-in (pages, screenshots). */
  require: express.RequestHandler;
}

export async function createAuth(cfg: AuthConfig, deps: { fetch?: typeof fetch; reloadClientSecret?: () => Promise<string> } = {}): Promise<Auth> {
  const { Router } = await import("express");
  const f = deps.fetch ?? fetch;
  // The client secret is set after the first deploy (docs/DEPLOYMENT.md §7) and can be rotated:
  // when the sign-in service rejects it, read it again (at most every 30 s) and retry once.
  let reloadedAt = 0;
  const reloadSecret = async () => {
    if (!deps.reloadClientSecret || Date.now() - reloadedAt < 30_000) return false;
    reloadedAt = Date.now();
    const next = await deps.reloadClientSecret();
    if (!next || next === cfg.clientSecret) return false;
    cfg.clientSecret = next;
    return true;
  };
  const key = new TextEncoder().encode(cfg.sessionSecret);
  let disc: Discovery | null = null;
  let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  const discovery = async () => {
    if (disc) return disc;
    const r = await f(`${cfg.issuer}/.well-known/openid-configuration`);
    if (!r.ok) throw new Error(`OIDC discovery failed: HTTP ${r.status}`);
    disc = await r.json() as Discovery;
    jwks = createRemoteJWKSet(new URL(disc.jwks_uri));
    return disc;
  };
  const redirectUri = `${cfg.publicUrl}/auth/callback`;

  const routes = Router();
  routes.get("/auth/login", async (req, res, next) => {
    try {
      const d = await discovery();
      const state = b64url(randomBytes(24)), nonce = b64url(randomBytes(24)), verifier = b64url(randomBytes(48));
      const challenge = b64url(createHash("sha256").update(verifier).digest());
      const login = await new SignJWT({ state, nonce, verifier, next: safeNext(req.query.next) }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("10m").sign(key);
      res.setHeader("Set-Cookie", cookie(LOGIN, login, 600, "/auth"));
      const u = new URL(d.authorization_endpoint);
      for (const [k, v] of Object.entries({ response_type: "code", client_id: cfg.clientId, redirect_uri: redirectUri, scope: cfg.scopes, state, nonce, code_challenge: challenge, code_challenge_method: "S256" })) u.searchParams.set(k, v);
      res.redirect(302, u.toString());
    } catch (e) { next(e); }
  });

  routes.get("/auth/callback", async (req, res) => {
    try {
      const d = await discovery();
      const raw = cookies(req)[LOGIN];
      if (!raw) return res.status(400).send("Sign-in expired. Go back and try again.");
      const { payload: login } = await jwtVerify(raw, key) as { payload: JWTPayload & { state: string; nonce: string; verifier: string; next: string } };
      if (req.query.error) return res.status(403).send(`Sign-in was refused: ${String(req.query.error_description ?? req.query.error).slice(0, 200)}`);
      if (req.query.state !== login.state || typeof req.query.code !== "string") return res.status(400).send("Sign-in state does not match. Go back and try again.");
      const code = req.query.code;
      const exchange = async () => {
        const r = await f(d.token_endpoint, {
          method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString("base64")}` },
          body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: login.verifier }).toString(),
        });
        return { r, tokens: await r.json().catch(() => ({})) as { id_token?: string; access_token?: string; error?: string } };
      };
      let { r: tr, tokens } = await exchange();
      // invalid_client: the secret is wrong or was rotated. The code is not used up by a rejected client.
      if (tokens.error === "invalid_client" && await reloadSecret()) ({ r: tr, tokens } = await exchange());
      if (!tr.ok || !tokens.id_token) return res.status(502).send(`The sign-in service did not return an ID token (${tokens.error ?? tr.status}).`);
      const { payload } = await jwtVerify(tokens.id_token, jwks!, { issuer: d.issuer, audience: cfg.clientId });
      if (payload.nonce !== login.nonce) return res.status(400).send("Sign-in nonce does not match.");
      const claims: Record<string, unknown> = { ...payload };
      // Okta leaves groups (and sometimes name and email) out of the ID token unless the claim is
      // set up for it; the userinfo endpoint has them. Only for the same user, and only to fill gaps.
      if ((claims[cfg.groupsClaim] === undefined || claims.name === undefined || claims.email === undefined) && tokens.access_token && d.userinfo_endpoint) {
        const ur = await f(d.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}` } });
        if (ur.ok) {
          const info = await ur.json().catch(() => ({})) as Record<string, unknown>;
          if (info.sub === payload.sub) for (const [k, v] of Object.entries(info)) if (claims[k] === undefined) claims[k] = v;
        } else console.warn(`userinfo returned HTTP ${ur.status}; signing in with the ID token's claims only`);
      }
      const groupsRaw = claims[cfg.groupsClaim];
      const groups = Array.isArray(groupsRaw) ? groupsRaw.map(String) : typeof groupsRaw === "string" ? [groupsRaw] : [];
      const roles = rolesFor(groups, cfg);
      if (!roles.includes("viewer")) return res.status(403).send("Your account is signed in but is not in a group that may use the Cookie Compliance Monitor. Ask the Privacy team for access.");
      const user: User = { sub: String(payload.sub), name: String(claims.name ?? claims.preferred_username ?? claims.email ?? payload.sub), email: claims.email ? String(claims.email) : undefined, roles };
      const session = await new SignJWT({ ...user }).setProtectedHeader({ alg: "HS256" }).setSubject(user.sub).setIssuedAt().setExpirationTime(`${cfg.sessionHours}h`).sign(key);
      const set = [cookie(SESSION, session, cfg.sessionHours * 3600), cookie(LOGIN, "", 0, "/auth")];
      if (tokens.id_token.length <= 3800) set.push(cookie(ID_TOKEN, tokens.id_token, cfg.sessionHours * 3600, "/auth"));
      res.setHeader("Set-Cookie", set);
      res.redirect(302, safeNext(login.next));
    } catch (e: any) {
      console.error("Sign-in failed", e);
      res.status(400).send("Sign-in failed. Go back and try again.");
    }
  });

  routes.get("/auth/logout", async (req, res) => {
    const idToken = cookies(req)[ID_TOKEN];
    res.setHeader("Set-Cookie", [cookie(SESSION, "", 0), cookie(ID_TOKEN, "", 0, "/auth")]);
    const d = await discovery().catch(() => null);
    if (d?.end_session_endpoint) {
      const u = new URL(d.end_session_endpoint);
      if (idToken) u.searchParams.set("id_token_hint", idToken);
      u.searchParams.set("client_id", cfg.clientId);
      u.searchParams.set("post_logout_redirect_uri", `${cfg.publicUrl}/`);
      return res.redirect(302, u.toString());
    }
    res.redirect(302, "/");
  });

  const require: express.RequestHandler = async (req, res, next) => {
    const raw = cookies(req)[SESSION];
    let user: User | null = null;
    if (raw) { try { user = (await jwtVerify(raw, key)).payload as unknown as User; } catch { user = null; } }
    if (!user) {
      if (req.originalUrl.startsWith("/api/")) return res.status(401).json({ error: "Sign in to continue", login: "/auth/login" });
      return res.redirect(302, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
    }
    (req as any).user = user;
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      // Changes need the admin role, and must come from this site's own pages.
      const origin = req.headers.origin;
      if (origin && origin !== new URL(cfg.publicUrl).origin) return res.status(403).json({ error: "Request from another site refused" });
      // The OneTrust module checks its own roles (onetrust/routes.ts): changing OneTrust needs the
      // OneTrust admin group, not the admin role.
      if (!req.originalUrl.startsWith("/api/onetrust/") && !user.roles.includes("admin")) return res.status(403).json({ error: "Only admins can do this. Ask the Privacy team for admin access." });
    }
    next();
  };
  return { routes, require };
}
