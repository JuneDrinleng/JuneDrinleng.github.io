import type { GitHubUser } from "./github";

// Production authentication uses an HttpOnly `__Host-lune_session` cookie on
// `https://api.junedrinleng.com` — no raw GitHub token or session secret ever
// touches JS on `wiki.junedrinleng.com`.
//
// `localStorage` holds ONLY non-sensitive public profile metadata + expiry so
// page refreshes restore the UI in 0ms without a blank flash while `/api/session`
// reconciles the HttpOnly cookie in the background.
export const AUTH_META_STORAGE_KEY = "lune_session_meta_v1";
const DEV_TOKEN_STORAGE_KEY = "lune_dev_session_token_v1";
const OWNER = "JuneDrinleng";

export interface StoredSessionMeta {
  user: GitHubUser;
  expiresAt: number;
}

let _memoryDevToken: string | null = null;
const unauthorizedListeners = new Set<() => void>();

export function getStoredSessionMeta(): StoredSessionMeta | null {
  try {
    const raw = localStorage.getItem(AUTH_META_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSessionMeta>;
    if (
      !parsed ||
      !parsed.user ||
      parsed.user.login !== OWNER ||
      typeof parsed.expiresAt !== "number" ||
      parsed.expiresAt <= Date.now()
    ) {
      localStorage.removeItem(AUTH_META_STORAGE_KEY);
      return null;
    }
    return {
      user: {
        login: parsed.user.login,
        name: parsed.user.name ?? null,
        avatar_url: parsed.user.avatar_url ?? "",
      },
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

export function setStoredSessionMeta(meta: StoredSessionMeta): void {
  try {
    localStorage.setItem(AUTH_META_STORAGE_KEY, JSON.stringify(meta));
  } catch {
    // Ignore storage quota / private mode failures
  }
}

/**
 * Optional Bearer session token used ONLY during localhost development
 * (`http://localhost:5173` -> `https://api.junedrinleng.com` is cross-site, where
 * browsers block SameSite=Lax cookies). Always null on `https://wiki.junedrinleng.com`.
 */
export function getToken(): string | null {
  if (_memoryDevToken) return _memoryDevToken;
  try {
    return sessionStorage.getItem(DEV_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setToken(t: string): void {
  _memoryDevToken = t;
  try {
    sessionStorage.setItem(DEV_TOKEN_STORAGE_KEY, t);
  } catch {
    // Ignore
  }
}

export function clearToken(): void {
  _memoryDevToken = null;
  try {
    sessionStorage.removeItem(DEV_TOKEN_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export function clearStoredSession(): void {
  clearToken();
  try {
    localStorage.removeItem(AUTH_META_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function notifyUnauthorized(): void {
  unauthorizedListeners.forEach((fn) => fn());
}
