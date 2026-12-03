import { useEffect } from "react";

export const OAUTH_MESSAGE = "flarepunk-oauth";

export type OAuthMessage = { source: typeof OAUTH_MESSAGE; error: string | null; scope: string | null };

export function OAuthDone() {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const error = params.get("error");
    const scope = params.get("scope");
    const payload: OAuthMessage = { source: OAUTH_MESSAGE, error, scope };
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(payload, window.location.origin);
      window.close();
      window.setTimeout(() => {
        if (!window.closed) window.location.replace("/");
      }, 400);
      return;
    }
    if (error) {
      const next = new URL("/", window.location.origin);
      next.searchParams.set("error", error);
      if (scope) next.searchParams.set("scope", scope);
      window.location.replace(next.toString());
      return;
    }
    try {
      sessionStorage.setItem("fp-first-run", "1");
    } catch {
      /* ignore */
    }
    window.location.replace("/");
  }, []);

  return <div className="fp-start" />;
}

export function isOAuthMessage(data: unknown): data is OAuthMessage {
  return Boolean(data && typeof data === "object" && (data as OAuthMessage).source === OAUTH_MESSAGE);
}
