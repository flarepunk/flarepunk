/**
 * What `/callback` does once it has read the plan. A browser that has no backend URL stored is not necessarily a new
 * install: the backend may already exist in the account this person signed in to, and the provisioner's lookup knows the
 * URL it would be at. Reusing it means a normal returning sign-in (a fresh authorization code exchanged on that backend)
 * instead of a setup run that would find everything already in place.
 *
 * The decision is pure so the branch that picks "existing backend" over "create one" is testable without a browser.
 */
import type { ProvisionPlan } from "./provision-api.ts";
import { normalizeRuntimeUrl } from "./runtime-session.ts";

export type ProvisioningDecision =
  /** The backend is already installed and its URL is known: sign in to it, creating nothing. */
  | { kind: "existing"; runtimeUrl: string }
  /** A resource with our name is not ours. Nothing is written. */
  | { kind: "conflict"; plan: ProvisionPlan }
  /** Resources that look like ours would be reused, which needs one confirmation first. */
  | { kind: "confirm"; plan: ProvisionPlan }
  /** Nothing exists yet: create it. */
  | { kind: "apply"; plan: ProvisionPlan };

/**
 * `lookupRuntimeUrl` is the provisioner's new-browser lookup for the chosen account, or null when it found nothing (or
 * could not be asked). Only a plan that says `installed` turns that URL into a sign-in: an uninstalled Worker behind the
 * same name would have no owner to sign in as.
 */
export function decideProvisioning(plan: ProvisionPlan, lookupRuntimeUrl: string | null): ProvisioningDecision {
  const existing = lookupRuntimeUrl ? normalizeRuntimeUrl(lookupRuntimeUrl) : "";
  if (existing && plan.installed) return { kind: "existing", runtimeUrl: existing };
  if (plan.resources.some((resource) => resource.state === "conflict")) return { kind: "conflict", plan };
  if (plan.resources.some((resource) => resource.state === "adoptable")) return { kind: "confirm", plan };
  return { kind: "apply", plan };
}
