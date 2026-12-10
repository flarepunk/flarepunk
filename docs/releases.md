# Releases

A Flarepunk release is one **signed manifest** and the two Worker bundles it names. Every runtime in a user's Cloudflare
account fetches that manifest, verifies the signature against a public key baked into it, and re-uploads the bundles
through the user's own grant. A release is therefore the only thing that can change code inside a user's account without
them clicking anything, and `releases.flarepunk.com` alone is not enough to do it: a swapped manifest, a swapped bundle
or a bundle that does not match its hash stops the update.

The shared contract lives in [`packages/core/src/release.ts`](../packages/core/src/release.ts). The release tooling, the
stateless provisioner (`apps/cloud/src/provisioner/release.ts`) and the runtime all import that one module, so all three
agree on what was signed.

The published releases live in the `flarepunk-releases` R2 bucket, served at `releases.flarepunk.com`.
`v0.1.0` (2026-12-09) is the current one: schema 1, both bundles, signed with `prod-2026-12`. It was built and signed
from the operator's working copy and uploaded by hand, because the repo had no commit or tag to build from at that
point; the tag-driven workflow below is the path for every release after it.

## What a release contains

```
manifest.json                        signed envelope (SignedManifest)
v0.1.0/runtime/index.js              the runtime Worker, one bundled module
v0.1.0/mcp/index.js                  the MCP Worker, one bundled module
```

Bundle urls in the manifest are relative to `RELEASES_ORIGIN` (default `https://releases.flarepunk.com`), so the whole
tree can move to another host or a local test server unchanged. Each bundle directory holds one `index.js`, which is
the only file the updater uploads.

## Manifest format

```jsonc
{
  "manifest": {
    "version": "0.1.0",            // semver X.Y.Z
    "schema": 1,                   // highest runtime migration version in this release
    "minDashboard": "0.1.0",       // oldest dashboard build this runtime still serves
    "breaking": false,             // true: the dashboard must block writes until it updates
    "runtime": { "url": "v0.1.0/runtime/index.js", "sha256": "…64 hex…" },
    "mcp": { "url": "v0.1.0/mcp/index.js", "sha256": "…64 hex…" },
    "migrations": [{ "version": 1, "name": "0001_init.sql", "checksum": "…64 hex…" }],
    "publishedAt": "2026-12-09T12:00:00+00:00",
    "nextKeys": ["…base64 raw Ed25519 public key…"]   // optional; see Key rotation
  },
  "signature": "…base64 Ed25519 signature…",
  "keyId": "prod-2026-12"
}
```

`migrations` lists the checksums of the SQL the runtime carries, from `apps/runtime/src/migrations-data.ts`. The runtime
compares them against the ledger of migrations it has already applied, so a release can never quietly change SQL that a
user's database already ran.

## Building

```sh
node scripts/release/build.mjs --version 0.1.0 --out dist/release
```

The script bundles each app with `wrangler deploy --dry-run --outdir`, which is the same esbuild pass a real deploy runs
(no account, no network), hashes the resulting `index.js`, copies the migration list from the runtime's own module, and
writes `dist/release/manifest.unsigned.json`. `--version` defaults to the exact git tag on `HEAD`.

Flags:

| Flag | Meaning |
|---|---|
| `--version X.Y.Z` | The release version. Defaults to the `vX.Y.Z` tag on `HEAD`. |
| `--out <dir>` | Where to write the release tree. Default `dist/release` (gitignored). |
| `--dry` | Bundle into a temp dir, print the manifest, write nothing. |
| `--breaking` | Set `breaking: true`: dashboards block writes until they have updated. |
| `--min-dashboard X.Y.Z` | Oldest dashboard contract this runtime serves. Default `0.1.0`. |
| `--published-at <iso>` | Fix the timestamp, for a byte-identical rebuild of an old manifest. |

A manifest names both bundles, `apps/runtime` and `apps/mcp`: the build bundles each and fails with `release_target_missing` when one is absent, rather than writing half a release. `node scripts/release/smoke.mjs` runs the same build in a temp directory and asserts both entries carry a sha256 — worth running before signing anything.

## Signing

```sh
RELEASE_SIGNING_KEY=… node scripts/release/sign.mjs --key-id prod-2026-12
```

`sign.mjs` reads the private key from `RELEASE_SIGNING_KEY` and nowhere else: a base64 PKCS8 Ed25519 key, which in
production exists only as the GitHub Actions secret of that name and in the operator's offline backup. It never writes
the key out, never prints it, and nothing about it reaches the manifest. It signs the canonical form of the manifest
(object keys sorted at every depth, no whitespace), verifies its own signature with the public half, and refuses to
finish when the public half does not match the entry that `RELEASE_PUBLIC_KEYS` trusts under `--key-id`. A key that is
not in `RELEASE_PUBLIC_KEYS` at all only produces a warning, because a brand-new key is added to the map in the release
that introduces it.

The default output is `manifest.json` next to the unsigned manifest. CI takes the `keyId` from the repository variable
`RELEASE_KEY_ID`, which is set to `prod-2026-12`.

### Local keys

```sh
node scripts/release/keygen.mjs --key-id local-dev
export RELEASE_SIGNING_KEY="$(cat scripts/.release-signing-key)"
```

`keygen.mjs` prints only the public key and the `RELEASE_PUBLIC_KEYS` line to paste; the private key goes to
`scripts/.release-signing-key` (mode 0600, gitignored). That path is for local testing. The production key,
`prod-2026-12`, was generated once on a trusted machine; its private half is the `RELEASE_SIGNING_KEY` secret plus the
operator's offline backup, and it is never in a working copy.

## Verification

`verifyReleaseManifest(signed, keys?)` returns the manifest or throws:

- `release_manifest_invalid` — wrong shape: not semver, a missing or malformed hash, a `nextKeys` entry that is not a
  32-byte key. Checked before anything is trusted.
- `release_signature_invalid` — unknown `keyId`, a key that is not 32 raw bytes, or a signature that does not cover the
  manifest. An unknown key is a signature failure, not a shape failure: the manifest may be well formed and simply
  signed by someone we do not trust.

Both callers verify before they write anything:

- **The provisioner** (`apps/cloud/src/provisioner/release.ts`) fetches `RELEASES_ORIGIN/manifest.json`, verifies it,
  then downloads both bundles and hashes them. Any failure (`release_manifest_unavailable`, `release_manifest_invalid`,
  `release_signature_invalid`, `release_bundle_unavailable`, `release_bundle_mismatch`) stops `/provision/v1/apply`
  before the first Cloudflare API write, so a bad release never reaches an account.
- **The runtime** verifies the same manifest before it downloads or re-uploads anything, and checks the manifest's
  migration checksums against the ones it carries before applying them. It re-uploads itself first, records the MCP
  bundle as pending, and uploads `flarepunk-mcp` only after the new runtime has migrated, so a failed migration leaves
  the agent-facing Worker untouched (`apps/runtime/src/update.ts`).

`RELEASE_PUBLIC_KEYS` ships exactly one entry, `prod-2026-12`, and every published release is signed with it. Adding a
key is a release of its own: a runtime verifies only the keys its own build carries, so a new entry starts to count once
a runtime built after it is installed.

## Key rotation

A manifest signed by a key that is currently trusted may name `nextKeys`: base64 raw Ed25519 public keys that are
trusted **from the next release on**. The runtime stores them in the D1 settings key `release_keys_extra` only after the
manifest carrying them verified, and accepts a later manifest signed by any of them. A manifest that fails verification
never contributes keys, so an attacker who controls the release host cannot add their own.

Rotating away from `prod-2026-12`:

1. Generate the new pair on a trusted machine, outside the working copy:
   `node scripts/release/keygen.mjs --key-id prod-<year>-<n> --out <path>`. Keep the private half in the operator's
   offline backup and in the GitHub secret once step 4 is done.
2. Add its public key to `RELEASE_PUBLIC_KEYS` in `packages/core/src/release.ts` under the new `keyId`. If you also list
   it in `nextKeys` on that release, runtimes that have not yet taken the new build still accept the new key, which
   shortens the window in which two keys must both be trusted.
3. Tag the release that carries the new map **signed by `prod-2026-12`**: keep `vars.RELEASE_KEY_ID` and
   `secrets.RELEASE_SIGNING_KEY` on the old key for this one. That release is the one existing runtimes can verify, and
   it is what delivers the new public key into every account.
4. From the next tag on, set `vars.RELEASE_KEY_ID` to the new id and replace `secrets.RELEASE_SIGNING_KEY` with the new
   private half. Publish normally.
5. Keep `prod-2026-12` in `RELEASE_PUBLIC_KEYS` until no reachable runtime was built before step 3: a runtime on an
   older build verifies only the keys it shipped with, and dropping the old entry early stops its updates.

## Key loss or leak

The rotation procedure depends on still holding the old private key, so losing `prod-2026-12` is a different problem:

- **Leaked:** publish a release signed with a **new** key that removes the leaked key from `RELEASE_PUBLIC_KEYS`, using
  the steps above but skipping the window in which both keys are trusted. Until every runtime has taken it, the leaked
  key can still sign a manifest those runtimes accept. There is no revocation channel faster than the update itself,
  which is why the key lives only in CI secrets and the offline backup, and is never used on a laptop.
- **Lost, with the offline backup:** restore the private half into the `RELEASE_SIGNING_KEY` secret and continue; nothing
  in a user's account notices.
- **Lost, with no backup:** no release can be signed that existing runtimes will accept, so auto-update stops. The
  recovery path is the provisioner: deploy it with the new public key in `RELEASE_PUBLIC_KEYS` and with a runtime bundle
  that carries the new map, then have each user reconnect. Reconnecting re-runs `/provision/v1/apply`, which re-uploads
  the runtime through the user's own grant and is the one write path that does not depend on the old signing key.

## Reproducible builds

The bundles are reproducible: the same source, the same lockfile and the same wrangler version produce the same
`index.js` byte for byte, with no timestamps and no absolute paths (esbuild output is deterministic here, and the
`RUNTIME_VERSION` var is a binding, not something inlined into the bundle). Wrangler is pinned by `pnpm-lock.yaml`, and
`pnpm install --frozen-lockfile` in the release workflow is what makes the pin real.

The manifest is reproducible only when `publishedAt` is fixed. CI passes `--published-at "$(git log -1 --format=%cI)"`,
so rebuilding a tag reproduces the same manifest and therefore the same signature. Signatures are over the canonical
form, so reformatting a published manifest does not invalidate it.

To check a published release, rebuild it at the same version with a fixed `--published-at` and compare the hashes:

```sh
node scripts/release/build.mjs --version 0.1.0 --out /tmp/release --published-at "<the manifest's publishedAt>"
shasum -a 256 /tmp/release/v0.1.0/runtime/index.js   # compare with the published manifest
```

`v0.1.0` itself has no tag to check out, so its rebuild has to start from the same working tree it was signed from.
Once a release is tagged, `git checkout v<version>` replaces that step.

## Publishing

`.github/workflows/release.yml` runs on a `v*` tag. The `build` job installs from the lockfile, runs the normal gate,
builds, signs with `secrets.RELEASE_SIGNING_KEY` (the keyId comes from the repository variable `RELEASE_KEY_ID`), and
keeps `dist/release` as a workflow artifact. The `publish` job then uploads that artifact unchanged to the
`flarepunk-releases` R2 bucket with `wrangler r2 object put --remote`:

- the bucket comes from the repository variable `RELEASES_BUCKET`, the account from `CF_ACCOUNT_ID`, and the token from
the `RELEASES_R2_TOKEN` secret, which is reachable only from the `release` environment. That token holds Workers R2
Storage Write scoped to the account, not to the bucket: Cloudflare rejected bucket-level resource scoping for it
(HTTP 400). It is the only credential the job uses and it never reaches a runtime.
- bundles first, with `public, max-age=31536000, immutable`, because a bundle url names its version and its bytes never
change; then `manifest.json` with `public, max-age=60`, so a runtime sees a new release within a minute of it being
complete and no client ever sees a manifest naming a bundle that is not there yet.

Every file in the tree except `manifest.json` goes up first — the two bundles and `manifest.unsigned.json` — and
`v<version>/runtime/index.js` and `v<version>/mcp/index.js` are the only ones the updater and the provisioner fetch.

`v0.1.0` predates the first tagged build: it was uploaded by hand, from the operator's working copy, with the same
layout and the same cache headers as the job above.

## Future work: Rekor and Sigstore

Ed25519 was chosen over Sigstore keyless signing because a Worker verifies Ed25519 with `crypto.subtle` and nothing else;
a Sigstore bundle verifier (certificate chain, Fulcio roots, Rekor inclusion proof) would be a heavy dependency inside a
runtime that has to stay small and fast.

What a transparency log would add is public evidence that a given manifest existed at a given time, and a second,
independent check on the key. Adding it later means: signing keyless in CI with the workflow identity, publishing the
bundle next to the manifest, and verifying the bundle **in addition to** the Ed25519 key rather than instead of it. The
manifest shape already carries what a second signature would need (`keyId` plus a detached `signature`), so this is an
additive change, not a redesign.
