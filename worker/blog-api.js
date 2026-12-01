/**
 * Complete Cloudflare Worker for LUNE (`wiki.junedrinleng.com`)
 * Handles both:
 *   1. GitHub OAuth popup flow (`/auth` & `/callback`)
 *   2. Stateless HttpOnly Session + Private Notes/Wiki/Graph API (`/api/*`)
 *
 * Required secrets / vars in Cloudflare Worker:
 *   GITHUB_CLIENT_ID      GitHub OAuth App Client ID
 *   GITHUB_CLIENT_SECRET  GitHub OAuth App Client Secret
 *   PRIVATE_REPO_TOKEN    Fine-grained PAT with Contents:Read + Metadata:Read on `PRIVATE_REPO`
 *   SESSION_SECRET        Random 32+ byte secret used to sign session cookies
 *   PRIVATE_REPO          e.g. "JuneDrinleng/notes"
 *   PRIVATE_REPO_BRANCH   e.g. "main" (optional, defaults to "main")
 *   ALLOWED_OWNER         e.g. "JuneDrinleng"
 *   ALLOWED_ORIGINS       e.g. "https://wiki.junedrinleng.com,http://localhost:5173,https://lune.ltd"
 */

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_API = "https://api.github.com";
const GITHUB_GRAPHQL = "https://api.github.com/graphql";

const SESSION_COOKIE_NAME = "__Host-lune_session";
const SESSION_TTL_SECONDS = 14 * 24 * 60 * 60; // 14 days
const SESSION_RENEW_THRESHOLD_SECONDS = 7 * 24 * 60 * 60; // renew when < 7 days left

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function dirForLang(lang) {
  return lang === "en" ? "posts-en" : "posts";
}

function parseAllowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function isLocalhostOrigin(origin) {
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = parseAllowedOrigins(env);
  if (!origin || !allowed.includes(origin)) {
    return { Vary: "Origin" };
  }
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(body, status, request, env, extraHeaders = {}) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(request, env),
  });
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v != null) headers.set(k, v);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

/* ---------------- Base64URL + Web Crypto HMAC-SHA256 ---------------- */

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function getHmacKey(secret) {
  if (!secret || secret.length < 16) {
    throw new Error("SESSION_SECRET must be configured with at least 16 characters");
  }
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signSessionToken(user, env) {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + SESSION_TTL_SECONDS;
  const payload = {
    sub: user.login,
    name: user.name ?? null,
    avatar_url: user.avatar_url ?? "",
    iat: nowSec,
    exp: expSec,
  };
  const payloadB64 = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signingInput = `v1.${payloadB64}`;
  const key = await getHmacKey(env.SESSION_SECRET);
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  const sigB64 = bytesToBase64Url(new Uint8Array(sigBuf));
  return {
    token: `${signingInput}.${sigB64}`,
    expiresAt: expSec * 1000,
    payload,
  };
}

async function verifySessionToken(token, env) {
  if (!token || !token.startsWith("v1.") || !env.SESSION_SECRET) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [version, payloadB64, sigB64] = parts;
  if (version !== "v1" || !payloadB64 || !sigB64) return null;

  try {
    const key = await getHmacKey(env.SESSION_SECRET);
    const sigBytes = base64UrlToBytes(sigB64);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      encoder.encode(`v1.${payloadB64}`),
    );
    if (!valid) return null;

    const payload = JSON.parse(decoder.decode(base64UrlToBytes(payloadB64)));
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !payload ||
      payload.sub !== env.ALLOWED_OWNER ||
      typeof payload.exp !== "number" ||
      payload.exp <= nowSec
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function readCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  if (!raw) return "";
  for (const part of raw.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim();
    if (k === name) return part.slice(eqIdx + 1).trim();
  }
  return "";
}

function buildSessionCookieHeader(token, maxAgeSeconds) {
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

/** Fetch GitHub /user for a one-time OAuth token during login exchange. */
async function fetchGitHubUser(oauthToken) {
  const r = await fetch(`${GITHUB_API}/user`, {
    headers: {
      Authorization: `Bearer ${oauthToken}`,
      "User-Agent": "lune-blog-worker",
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!r.ok) return null;
  return r.json();
}

/**
 * Authenticate an incoming API request:
 *   1. Prefer `__Host-lune_session` HttpOnly cookie (0 external subrequests).
 *   2. Accept `Authorization: Bearer v1...` signed session token (localhost dev).
 *   3. Fallback to legacy `Authorization: Bearer <github-token>` if sent.
 */
async function authenticateRequest(request, env) {
  const cookieToken = readCookie(request, SESSION_COOKIE_NAME);
  if (cookieToken) {
    const payload = await verifySessionToken(cookieToken, env);
    if (payload) {
      let renewCookieHeader = null;
      const nowSec = Math.floor(Date.now() / 1000);
      if (payload.exp - nowSec < SESSION_RENEW_THRESHOLD_SECONDS) {
        const renewed = await signSessionToken(
          { login: payload.sub, name: payload.name, avatar_url: payload.avatar_url },
          env,
        );
        renewCookieHeader = buildSessionCookieHeader(renewed.token, SESSION_TTL_SECONDS);
        payload.exp = Math.floor(renewed.expiresAt / 1000);
      }
      return {
        ok: true,
        user: {
          login: payload.sub,
          name: payload.name ?? null,
          avatar_url: payload.avatar_url ?? "",
        },
        expiresAt: payload.exp * 1000,
        renewCookieHeader,
      };
    }
  }

  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!bearer) return { ok: false };

  if (bearer.startsWith("v1.")) {
    const payload = await verifySessionToken(bearer, env);
    if (!payload) return { ok: false };
    return {
      ok: true,
      user: {
        login: payload.sub,
        name: payload.name ?? null,
        avatar_url: payload.avatar_url ?? "",
      },
      expiresAt: payload.exp * 1000,
      renewCookieHeader: null,
    };
  }

  // Legacy fallback: direct GitHub token verification
  const ghUser = await fetchGitHubUser(bearer);
  if (!ghUser || ghUser.login !== env.ALLOWED_OWNER) {
    return { ok: false };
  }
  return {
    ok: true,
    user: {
      login: ghUser.login,
      name: ghUser.name ?? null,
      avatar_url: ghUser.avatar_url ?? "",
    },
    expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000,
    renewCookieHeader: null,
  };
}

/* ---------------- Private Repo Readers ---------------- */

function contentsUrl(env, dir, filename, branch) {
  const path = `${dir}/${filename}`.split("/").map(encodeURIComponent).join("/");
  return `${GITHUB_API}/repos/${env.PRIVATE_REPO}/contents/${path}?ref=${encodeURIComponent(branch)}`;
}

async function getMarkdown(env, dir, filename) {
  const branch = env.PRIVATE_REPO_BRANCH || "main";
  const r = await fetch(contentsUrl(env, dir, filename, branch), {
    headers: {
      Authorization: `Bearer ${env.PRIVATE_REPO_TOKEN}`,
      "User-Agent": "lune-blog-worker",
      Accept: "application/vnd.github.raw",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`get failed: ${r.status}`);
  return r.text();
}

async function listAllPosts(env, dir) {
  const branch = env.PRIVATE_REPO_BRANCH || "main";
  const [owner, name] = (env.PRIVATE_REPO || "").split("/");
  const query = `query($owner:String!,$name:String!,$expr:String!){
    repository(owner:$owner,name:$name){
      object(expression:$expr){
        ... on Tree {
          entries { name type object { ... on Blob { text isTruncated } } }
        }
      }
    }
  }`;
  const r = await fetch(GITHUB_GRAPHQL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.PRIVATE_REPO_TOKEN}`,
      "User-Agent": "lune-blog-worker",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables: { owner, name, expr: `${branch}:${dir}` } }),
  });
  if (!r.ok) throw new Error(`graphql list failed: ${r.status}`);
  const data = await r.json();
  if (data.errors) throw new Error(`graphql errors: ${JSON.stringify(data.errors)}`);
  const entries = data?.data?.repository?.object?.entries || [];
  const mdEntries = entries.filter((e) => e.type === "blob" && e.name.endsWith(".md"));
  return Promise.all(
    mdEntries.map(async (e) => {
      let markdown = e.object?.text;
      if (markdown == null || e.object?.isTruncated) {
        markdown = (await getMarkdown(env, dir, e.name)) || "";
      }
      return { slug: e.name.replace(/\.md$/, ""), markdown };
    }),
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // ---- 1. GitHub OAuth Popup Flow (/auth & /callback) ----
    if (url.pathname === "/auth") {
      const requestedScope = url.searchParams.get("scope");
      const params = new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID,
        // Default to minimal read-only user profile instead of full `repo` write scope
        scope: requestedScope !== null ? requestedScope : "read:user",
      });
      return Response.redirect(`${GITHUB_AUTHORIZE_URL}?${params}`, 302);
    }

    if (url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      if (!code) {
        return new Response("Missing code", { status: 400 });
      }

      const tokenRes = await fetch(GITHUB_TOKEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
        }),
      });

      const data = await tokenRes.json();
      if (data.error) {
        return new Response(`OAuth error: ${data.error_description || data.error}`, {
          status: 400,
        });
      }

      const allowedOriginsJson = JSON.stringify(parseAllowedOrigins(env));
      const payloadJson = JSON.stringify(
        JSON.stringify({ token: data.access_token, provider: "github" }),
      );

      // Restrict postMessage recipient to ALLOWED_ORIGINS so untrusted sites
      // cannot open /auth in a popup to harvest OAuth tokens.
      const script = `<script>
        (function() {
          var allowed = ${allowedOriginsJson};
          function receiveMessage(e) {
            if (allowed.length > 0 && allowed.indexOf(e.origin) === -1) return;
            window.opener.postMessage(
              'authorization:github:success:' + ${payloadJson},
              e.origin
            );
          }
          window.addEventListener('message', receiveMessage, false);
          window.opener.postMessage('authorizing:github', '*');
        })();
      <\/script>`;

      return new Response(`<!DOCTYPE html><html><body>${script}</body></html>`, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // ---- 2. Session & Content API (/api/*) ----
    const isApiRoute =
      url.pathname === "/api/session" ||
      url.pathname === "/api/logout" ||
      url.pathname === "/api/posts" ||
      url.pathname.startsWith("/api/posts/") ||
      url.pathname === "/api/graph" ||
      url.pathname === "/api/wiki" ||
      url.pathname.startsWith("/api/wiki/");

    if (!isApiRoute) {
      return new Response("Not Found", { status: 404 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    // Enforce Origin allowlist on state-changing POST endpoints (CSRF defense)
    if (request.method === "POST") {
      const origin = request.headers.get("Origin") || "";
      const allowed = parseAllowedOrigins(env);
      if (!origin || !allowed.includes(origin)) {
        return json({ error: "invalid_origin" }, 403, request, env);
      }
    }

    // POST /api/session → exchange one-time GitHub OAuth token for HttpOnly session cookie
    if (url.pathname === "/api/session" && request.method === "POST") {
      const auth = request.headers.get("Authorization") || "";
      const ghToken = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!ghToken) {
        return json({ error: "missing_token" }, 401, request, env);
      }
      const ghUser = await fetchGitHubUser(ghToken);
      if (!ghUser) {
        return json({ error: "invalid_github_token" }, 401, request, env);
      }
      if (ghUser.login !== env.ALLOWED_OWNER) {
        return json({ error: "non_owner" }, 403, request, env);
      }

      try {
        const user = {
          login: ghUser.login,
          name: ghUser.name ?? null,
          avatar_url: ghUser.avatar_url ?? "",
        };
        const { token: sessionToken, expiresAt } = await signSessionToken(user, env);
        const origin = request.headers.get("Origin") || "";
        const body = {
          ok: true,
          user,
          expiresAt,
          ...(isLocalhostOrigin(origin) ? { devSessionToken: sessionToken } : {}),
        };
        return json(body, 200, request, env, {
          "Set-Cookie": buildSessionCookieHeader(sessionToken, SESSION_TTL_SECONDS),
        });
      } catch {
        return json({ error: "session_config_error" }, 500, request, env);
      }
    }

    // GET /api/session → validate current HttpOnly session cookie (and renew if needed)
    if (url.pathname === "/api/session" && request.method === "GET") {
      const session = await authenticateRequest(request, env);
      if (!session.ok) {
        const hadCookie = Boolean(readCookie(request, SESSION_COOKIE_NAME));
        return json(
          { authenticated: false },
          401,
          request,
          env,
          hadCookie ? { "Set-Cookie": buildSessionCookieHeader("", 0) } : {},
        );
      }
      return json(
        {
          authenticated: true,
          user: session.user,
          expiresAt: session.expiresAt,
        },
        200,
        request,
        env,
        session.renewCookieHeader ? { "Set-Cookie": session.renewCookieHeader } : {},
      );
    }

    // POST /api/logout → clear HttpOnly session cookie
    if (url.pathname === "/api/logout" && request.method === "POST") {
      return json({ ok: true }, 200, request, env, {
        "Set-Cookie": buildSessionCookieHeader("", 0),
      });
    }

    if (request.method !== "GET") {
      return json({ error: "method_not_allowed" }, 405, request, env);
    }

    const session = await authenticateRequest(request, env);
    if (!session.ok) {
      return json({ error: "forbidden" }, 403, request, env);
    }
    const extraHeaders = session.renewCookieHeader
      ? { "Set-Cookie": session.renewCookieHeader }
      : {};

    // 1. GET /api/graph (or /api/posts/__graph__) → notes/graph/graph.json
    if (url.pathname === "/api/graph" || url.pathname === "/api/posts/__graph__") {
      try {
        const rawGraph = await getMarkdown(env, "graph", "graph.json");
        if (rawGraph == null) return json({ error: "not_found" }, 404, request, env, extraHeaders);
        return json(JSON.parse(rawGraph), 200, request, env, extraHeaders);
      } catch {
        return json({ error: "upstream_error" }, 502, request, env);
      }
    }

    // 2. GET /api/wiki & /api/wiki/:slug → notes/wiki/*.md
    if (url.pathname === "/api/wiki" || url.pathname.startsWith("/api/wiki/")) {
      const wikiSlugMatch = url.pathname.match(/^\/api\/wiki\/(.+)$/);
      if (wikiSlugMatch) {
        const slug = decodeURIComponent(wikiSlugMatch[1]);
        if (
          slug.includes("/") ||
          slug.includes("\\") ||
          slug.includes("..") ||
          slug.startsWith("_")
        ) {
          return json({ error: "invalid_slug" }, 400, request, env, extraHeaders);
        }
        try {
          const markdown = await getMarkdown(env, "wiki", `${slug}.md`);
          if (markdown == null) return json({ error: "not_found" }, 404, request, env, extraHeaders);
          return json({ slug, markdown }, 200, request, env, extraHeaders);
        } catch {
          return json({ error: "upstream_error" }, 502, request, env);
        }
      }

      try {
        const entries = await listAllPosts(env, "wiki");
        const filtered = entries.filter(
          (e) => e.slug !== "README" && !e.slug.startsWith("_"),
        );
        return json(filtered, 200, request, env, extraHeaders);
      } catch {
        return json({ error: "upstream_error" }, 502, request, env);
      }
    }

    // 3. GET /api/posts & /api/posts/:slug → notes/posts(-en)/*.md
    const lang = url.searchParams.get("lang") === "en" ? "en" : "zh";
    const dir = dirForLang(lang);

    const slugMatch = url.pathname.match(/^\/api\/posts\/(.+)$/);
    if (slugMatch) {
      const slug = decodeURIComponent(slugMatch[1]);
      try {
        const markdown = await getMarkdown(env, dir, `${slug}.md`);
        if (markdown == null) return json({ error: "not_found" }, 404, request, env, extraHeaders);
        return json({ slug, markdown }, 200, request, env, extraHeaders);
      } catch {
        return json({ error: "upstream_error" }, 502, request, env);
      }
    }

    try {
      const posts = await listAllPosts(env, dir);
      return json(posts, 200, request, env, extraHeaders);
    } catch {
      return json({ error: "upstream_error" }, 502, request, env);
    }
  },
};
