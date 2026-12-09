---
status: accepted
---

# AGPL for the apps, Apache for the packages, with a CLA

The apps in `apps/*` are licensed AGPL-3.0-only, with an attribution term under section 7(b). The packages in `packages/*` are licensed Apache-2.0. Contributors sign a CLA that lets Aubry LLC relicense their work. This replaces FSL-1.1-ALv2.

We want three things at once. People adopting Flarepunk should face no friction, and we should be able to say plainly that it is open source. A large platform should not be able to absorb the dashboard into its own closed product without credit. And Aubry LLC should keep clean ownership of the code, so that a commercial license or an acquisition is possible.

- **FSL** blocked competing use, but it is not OSI open source, and that cost us more trust than the protection was worth. Resale is not the realistic threat.
- **MIT or Apache for everything** would let anyone embed the dashboard in a closed product while owing us only a line in a notices file.
- **AGPL** is OSI open source. It puts no obligations on people who use or self-host Flarepunk unchanged. But anyone who ships or hosts a modified version must publish their source. Many large companies ban AGPL code internally, so their realistic choices are to rebuild it, buy a commercial license, or acquire us. Outerbase Studio, an AGPL database GUI, was acquired by Cloudflare in 2025.
- **Apache for `core`, `sdk` and `cli`** means integrations, MCP clients and scripts built on Flarepunk carry no copyleft. `sdk` is generated from `core`, so `core` has to share its license.

## Consequences

- `packages/*` must never import from `apps/*`. `scripts/check-boundaries.mjs` enforces this, along with the license fields and the `LICENSE` files.
- `LICENSE` is the unmodified AGPLv3 text, so GitHub and other license scanners detect AGPL-3.0. The license split and the section 7(b) term live in `NOTICE`, which AGPL section 7 allows.
- The section 7(b) term can only require keeping an attribution notice. Stronger conditions, such as requiring the logo, would be "further restrictions" that AGPL allows recipients to remove. Branding is protected by `TRADEMARKS.md` instead.
- The notice lives in `apps/dashboard/src/attribution.ts`. It is shown in the account menu and the sign-in footer, and the lint keeps it there.
- The CLA (`CLA.md`, enforced by `.github/workflows/cla.yml`) is required for any outside contribution. Without it, a commercial license or a transfer of the code would need every contributor's consent.
- Choosing `-only` keeps future AGPL versions in our hands. With the CLA, we can still relicense later.
