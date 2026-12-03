/** Binding types that cannot run on Workers Free (config-detectable). */
export const PAID_ONLY_BINDING_TYPES = [
  "dispatch_namespace",
  "worker_loader",
  "worker_loaders",
  "container",
  "containers",
] as const;

const paidOnly = new Set<string>(PAID_ONLY_BINDING_TYPES);

export function isFreeTierEligible(bindingTypes: Iterable<string>): boolean {
  for (const type of bindingTypes) {
    if (paidOnly.has(type)) return false;
  }
  return true;
}
