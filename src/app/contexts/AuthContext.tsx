import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  type ReactNode,
} from "react";
import {
  AUTH_META_STORAGE_KEY,
  clearStoredSession,
  getStoredSessionMeta,
  getToken,
  onUnauthorized,
  setStoredSessionMeta,
  setToken,
} from "../lib/auth";
import type { GitHubUser } from "../lib/github";
import {
  API_BASE,
  exchangeGitHubSession,
  fetchCurrentSession,
  logoutWorkerSession,
} from "../utils/blogApi";
import { clearPostsCache } from "../utils/posts";
import { clearWikiCache } from "../utils/wiki";

// Keep the OAuth popup pointed at the existing Worker origin registered in your
// GitHub OAuth App's callback URL so you don't need to edit GitHub settings.
const OAUTH_BASE =
  import.meta.env.VITE_OAUTH_BASE || "https://junedrinlengblog.zhuzilan520.workers.dev";
const OWNER = "JuneDrinleng";

function getTrustedOAuthOrigins(): Set<string> {
  const origins = new Set<string>(["https://junedrinlengblog.zhuzilan520.workers.dev"]);
  try {
    origins.add(new URL(OAUTH_BASE).origin);
  } catch {
    // Ignore
  }
  try {
    origins.add(new URL(API_BASE).origin);
  } catch {
    // Ignore
  }
  return origins;
}

type AuthStatus = "checking" | "anonymous" | "authenticated";
export type AuthErrorCode =
  | "non_owner"
  | "popup_blocked"
  | "oauth_failed"
  | "session_config_error"
  | null;

interface AuthContextType {
  status: AuthStatus;
  user: GitHubUser | null;
  isOwner: boolean;
  /** Non-null only in localhost dev; production uses HttpOnly cookies. */
  token: string | null;
  authError: AuthErrorCode;
  clearAuthError: () => void;
  /** Opens the GitHub OAuth popup and exchanges for an HttpOnly session cookie. */
  login: () => Promise<boolean>;
  loggingIn: boolean;
  logout: () => void;
  /** Re-validate the active Worker session cookie in the background. */
  refreshAuth: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  status: "checking",
  user: null,
  isOwner: false,
  token: null,
  authError: null,
  clearAuthError: () => {},
  login: async () => false,
  loggingIn: false,
  logout: () => {},
  refreshAuth: async () => {},
});

export function AuthProvider({ children }: { children: ReactNode }) {
  // Optimistically restore UI from non-sensitive public profile metadata so
  // page reloads render in 0ms without flashing a blank screen or LoginGate.
  const [initialMeta] = useState(() => getStoredSessionMeta());
  const [status, setStatus] = useState<AuthStatus>(() =>
    initialMeta ? "authenticated" : "checking",
  );
  const [user, setUser] = useState<GitHubUser | null>(() => initialMeta?.user ?? null);
  const [loggingIn, setLoggingIn] = useState(false);
  const [authError, setAuthError] = useState<AuthErrorCode>(null);
  const popupRef = useRef<Window | null>(null);

  const clearAuthError = useCallback(() => setAuthError(null), []);

  const resetLocalAuth = useCallback(() => {
    clearStoredSession();
    clearPostsCache();
    clearWikiCache();
    setUser(null);
    setStatus("anonymous");
  }, []);

  const refreshAuth = useCallback(async () => {
    try {
      const res = await fetchCurrentSession();
      if (res.authenticated && res.user.login === OWNER) {
        setStoredSessionMeta({ user: res.user, expiresAt: res.expiresAt });
        setUser(res.user);
        setAuthError(null);
        setStatus("authenticated");
      } else {
        resetLocalAuth();
      }
    } catch {
      // On transient offline errors, preserve unexpired optimistic UI session;
      // if there was no cached session, transition out of "checking" to LoginGate.
      if (!getStoredSessionMeta()) {
        setUser(null);
        setStatus("anonymous");
      }
    }
  }, [resetLocalAuth]);

  // Reconcile the HttpOnly session cookie with the Worker on mount.
  useEffect(() => {
    void refreshAuth();
  }, [refreshAuth]);

  // Automatically bounce back to LoginGate if any content endpoint returns 401/403.
  useEffect(() => {
    return onUnauthorized(() => {
      resetLocalAuth();
    });
  }, [resetLocalAuth]);

  // Synchronize login & logout across multiple open browser tabs.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== AUTH_META_STORAGE_KEY) return;
      const meta = getStoredSessionMeta();
      if (meta) {
        setUser(meta.user);
        setAuthError(null);
        setStatus("authenticated");
      } else {
        clearPostsCache();
        clearWikiCache();
        setUser(null);
        setStatus("anonymous");
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const logout = useCallback(() => {
    resetLocalAuth();
    setAuthError(null);
    void logoutWorkerSession();
  }, [resetLocalAuth]);

  const login = useCallback((): Promise<boolean> => {
    return new Promise((resolve) => {
      setLoggingIn(true);
      setAuthError(null);
      const trustedOrigins = getTrustedOAuthOrigins();
      let settled = false;

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ok);
      };

      const cleanup = () => {
        window.removeEventListener("message", handleMessage);
        clearInterval(checkClosed);
        setLoggingIn(false);
      };

      async function handleMessage(e: MessageEvent) {
        if (!trustedOrigins.has(e.origin)) return;
        if (typeof e.data !== "string") return;

        // Handshake: reply to unblock the Worker OAuth popup.
        if (e.data === "authorizing:github") {
          (e.source as Window)?.postMessage(e.data, e.origin);
          return;
        }

        const match = e.data.match(/^authorization:github:(success|error):(.+)$/);
        if (!match) return;
        const [, result, payload] = match;
        popupRef.current?.close();
        popupRef.current = null;

        if (result !== "success") {
          setAuthError("oauth_failed");
          finish(false);
          return;
        }

        try {
          const { token: oneTimeGitHubToken } = JSON.parse(payload) as { token: string };
          // Exchange the one-time GitHub token for an HttpOnly Worker session
          // cookie and immediately discard the GitHub token.
          const session = await exchangeGitHubSession(oneTimeGitHubToken);
          if (session.user.login !== OWNER) {
            resetLocalAuth();
            setAuthError("non_owner");
            finish(false);
            return;
          }
          if (session.devSessionToken) {
            setToken(session.devSessionToken);
          }
          setStoredSessionMeta({
            user: session.user,
            expiresAt: session.expiresAt,
          });
          setUser(session.user);
          setAuthError(null);
          setStatus("authenticated");
          finish(true);
        } catch (err) {
          resetLocalAuth();
          const msg = err instanceof Error ? err.message : "";
          if (msg === "non_owner") {
            setAuthError("non_owner");
          } else if (msg === "session_config_error") {
            setAuthError("session_config_error");
          } else {
            setAuthError("oauth_failed");
          }
          finish(false);
        }
      }

      window.addEventListener("message", handleMessage);

      // Minimal OAuth scope (`read:user` grants zero repository write/read permissions).
      const url = `${OAUTH_BASE}/auth?provider=github&scope=read:user&site_id=${location.hostname}`;
      const popup = window.open(url, "github-oauth", "width=600,height=700,left=400,top=200");
      if (!popup) {
        setAuthError("popup_blocked");
        finish(false);
        return;
      }
      popupRef.current = popup;

      const checkClosed = setInterval(() => {
        if (popup.closed) {
          popupRef.current = null;
          // Give any in-flight postMessage handler a brief beat before resolving false
          window.setTimeout(() => finish(false), 300);
        }
      }, 500);
    });
  }, [resetLocalAuth]);

  return (
    <AuthContext.Provider
      value={{
        status,
        user,
        isOwner: status === "authenticated",
        token: status === "authenticated" ? getToken() : null,
        authError,
        clearAuthError,
        login,
        loggingIn,
        logout,
        refreshAuth,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
