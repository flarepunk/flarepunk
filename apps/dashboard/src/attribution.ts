// Attribution notice required by the AGPLv3 section 7(b) term in the root NOTICE.
// Forks may restyle or move it, but must keep it reachable in the UI. scripts/check-boundaries.mjs checks it stays.

export const SOURCE_URL = "https://github.com/flarepunk/flarepunk";
/** "Learn more" on the sign-in screen when the install sets no `docsUrl`. */
export const LEARN_MORE_URL = `${SOURCE_URL}/blob/main/README.md`;
export const LICENSE_ID = "AGPL-3.0-only";
export const ATTRIBUTION = `Based on Flarepunk (${SOURCE_URL}), © Aubry LLC.`;

/** Source link for the running copy: the operator's repoUrl when set (AGPL §13), else upstream. */
export function sourceUrl(repoUrl?: string): string {
  return repoUrl || SOURCE_URL;
}
