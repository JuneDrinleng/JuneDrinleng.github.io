import { getToken, notifyUnauthorized } from "../lib/auth";
import type { GitHubUser } from "../lib/github";

// Blog content and HttpOnly session cookies are served by a Cloudflare Worker
// mounted on a first-party custom subdomain (`https://api.junedrinleng.com`), so
// SameSite=Lax HttpOnly cookies work across Safari, iOS, and Chromium without
// exposing any tokens to JavaScript on `wiki.junedrinleng.com`.
export const API_BASE =
  import.meta.env.VITE_BLOG_API || "https://api.junedrinleng.com";

/** Raw markdown for a single post, as returned by the Worker. */
export interface RawPost {
  slug: string;
  markdown: string;
}

/** Optional per-node overlay metadata from `notes/graph/graph.json`. */
export interface ExternalGraphNode {
  title?: string;
  date?: string;
  tags?: string[];
  extraTags?: string[];
  links?: string[];
  series?: string;
  seriesLabel?: string;
  order?: number;
}

/** Explicit note-to-note edge defined in `notes/graph/graph.json`. */
export interface ExternalGraphEdge {
  source: string;
  target: string;
  relation?: "series" | "prerequisite" | "concept" | "method" | "application" | string;
  label?: string;
  weight?: number;
}

/** External graph structure stored in `notes/graph/graph.json`. */
export interface ExternalGraphData {
  version?: number;
  generatedAt?: string;
  sourceDir?: string;
  nodes?: Record<string, ExternalGraphNode>;
  edges?: ExternalGraphEdge[];
}

export interface SessionExchangeResponse {
  ok: boolean;
  user: GitHubUser;
  expiresAt: number;
  devSessionToken?: string;
}

export type SessionCheckResponse =
  | { authenticated: true; user: GitHubUser; expiresAt: number }
  | { authenticated: false };

function buildWorkerInit(token?: string | null, extra?: RequestInit): RequestInit {
  const effectiveToken = token || getToken();
  const headers = new Headers(extra?.headers);
  if (effectiveToken) {
    headers.set("Authorization", `Bearer ${effectiveToken}`);
  }
  return {
    ...extra,
    credentials: "include",
    headers,
  };
}

/**
 * Exchange a one-time GitHub OAuth token (`scope=read:user`) for a Worker-signed
 * `__Host-lune_session` HttpOnly cookie. The GitHub token is discarded immediately
 * by the caller and never stored in browser storage.
 */
export async function exchangeGitHubSession(
  githubOAuthToken: string,
): Promise<SessionExchangeResponse> {
  const r = await fetch(`${API_BASE}/api/session`, {
    method: "POST",
    credentials: "include",
    headers: {
      Authorization: `Bearer ${githubOAuthToken}`,
    },
  });

  if (!r.ok) {
    let errCode = "oauth_failed";
    try {
      const body = (await r.json()) as { error?: string };
      if (body?.error === "non_owner") errCode = "non_owner";
      else if (body?.error === "session_config_error") errCode = "session_config_error";
    } catch {
      // Ignore parse failure
    }
    throw new Error(errCode);
  }

  return r.json() as Promise<SessionExchangeResponse>;
}

/** Validate the active HttpOnly session cookie (and trigger sliding renewal if due). */
export async function fetchCurrentSession(): Promise<SessionCheckResponse> {
  const r = await fetch(`${API_BASE}/api/session`, buildWorkerInit());
  if (r.status === 401 || r.status === 403) {
    return { authenticated: false };
  }
  if (!r.ok) {
    throw new Error(`Session check failed: ${r.status}`);
  }
  return r.json() as Promise<SessionCheckResponse>;
}

/** Clear the `__Host-lune_session` HttpOnly cookie on the Worker. */
export async function logoutWorkerSession(): Promise<void> {
  try {
    await fetch(`${API_BASE}/api/logout`, {
      method: "POST",
      credentials: "include",
    });
  } catch {
    // Best-effort network cleanup
  }
}

/**
 * Fetch every post's raw markdown for a language in one request.
 */
export async function fetchAllPostsRaw(
  lang: "zh" | "en",
  token?: string | null,
): Promise<RawPost[]> {
  const r = await fetch(
    `${API_BASE}/api/posts?lang=${lang}`,
    buildWorkerInit(token),
  );
  if (r.status === 401 || r.status === 403) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  if (!r.ok) throw new Error(`Blog API error: ${r.status}`);
  return r.json() as Promise<RawPost[]>;
}

/** Fetch one post's raw markdown. Returns null if the Worker reports 404. */
export async function fetchPostMarkdown(
  slug: string,
  lang: "zh" | "en",
  token?: string | null,
): Promise<RawPost | null> {
  const r = await fetch(
    `${API_BASE}/api/posts/${encodeURIComponent(slug)}?lang=${lang}`,
    buildWorkerInit(token),
  );
  if (r.status === 404) return null;
  if (r.status === 401 || r.status === 403) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  if (!r.ok) throw new Error(`Blog API error: ${r.status}`);
  return r.json() as Promise<RawPost>;
}

/**
 * Fetch the optional external graph overlay from `notes/graph/graph.json`.
 * Never throws on 404 or network issues: returns `null` so the caller can
 * fall back cleanly to the foundational frontmatter `#Tag` graph.
 */
export async function fetchExternalGraph(
  token?: string | null,
): Promise<ExternalGraphData | null> {
  try {
    const r = await fetch(`${API_BASE}/api/graph`, buildWorkerInit(token));
    if (r.status === 401 || r.status === 403) {
      notifyUnauthorized();
      return null;
    }
    if (r.ok) {
      return (await r.json()) as ExternalGraphData;
    }
  } catch {
    // Ignore and try dev fallback if in local dev mode
  }

  if (import.meta.env.DEV) {
    try {
      const devRes = await fetch("/__dev_notes_graph.json");
      if (devRes.ok) {
        return (await devRes.json()) as ExternalGraphData;
      }
    } catch {
      // Ignore
    }
  }

  return null;
}

/**
 * Fetch all wiki entries' raw markdown from the authenticated Worker.
 * In local dev, falls back to `/__dev_notes_wiki.json` if the Worker endpoint
 * is unavailable.
 */
export async function fetchAllWikiRaw(token?: string | null): Promise<RawPost[]> {
  let lastError: unknown;
  try {
    const r = await fetch(`${API_BASE}/api/wiki`, buildWorkerInit(token));
    if (r.status === 401 || r.status === 403) {
      notifyUnauthorized();
      throw new Error("unauthorized");
    }
    if (r.ok) {
      return (await r.json()) as RawPost[];
    }
    lastError = new Error(`Wiki API error: ${r.status}`);
  } catch (err) {
    if (err instanceof Error && err.message === "unauthorized") throw err;
    lastError = err;
  }

  if (import.meta.env.DEV) {
    const devRes = await fetch("/__dev_notes_wiki.json");
    if (devRes.ok) {
      return (await devRes.json()) as RawPost[];
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Wiki API error");
}

/**
 * Fetch one wiki entry's raw markdown. Returns null when not found.
 * In local dev, falls back to `/__dev_notes_wiki.json` if the Worker endpoint
 * is unavailable.
 */
export async function fetchWikiMarkdown(
  slug: string,
  token?: string | null,
): Promise<RawPost | null> {
  let lastError: unknown;
  let status404 = false;
  try {
    const r = await fetch(
      `${API_BASE}/api/wiki/${encodeURIComponent(slug)}`,
      buildWorkerInit(token),
    );
    if (r.status === 401 || r.status === 403) {
      notifyUnauthorized();
      throw new Error("unauthorized");
    }
    if (r.ok) {
      return (await r.json()) as RawPost;
    }
    if (r.status === 404) {
      status404 = true;
    } else {
      lastError = new Error(`Wiki API error: ${r.status}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message === "unauthorized") throw err;
    lastError = err;
  }

  if (import.meta.env.DEV) {
    try {
      const devRes = await fetch("/__dev_notes_wiki.json");
      if (devRes.ok) {
        const list = (await devRes.json()) as RawPost[];
        return list.find((item) => item.slug === slug) ?? null;
      }
    } catch {
      // Ignore and fall through
    }
  }

  if (status404) return null;
  throw lastError instanceof Error ? lastError : new Error("Wiki API error");
}
