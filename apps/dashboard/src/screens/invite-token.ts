/** Reads `t` from a location hash such as `#t=abc`. Null when absent or empty. */
export function readInviteToken(hash: string): string | null {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const token = params.get("t");
  return token ? token : null;
}

type HashLocation = { pathname: string; search: string; hash: string };

/**
 * Takes the invite token out of the URL fragment and removes the fragment from the address bar.
 * The caller keeps the token in memory only; nothing is stored.
 */
export function takeInviteToken(location: HashLocation, replaceState: (url: string) => void): string | null {
  const token = readInviteToken(location.hash);
  if (token === null) return null;
  replaceState(`${location.pathname}${location.search}`);
  return token;
}
