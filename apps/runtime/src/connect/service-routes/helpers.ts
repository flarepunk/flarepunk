// Shared backend seam for per-service route handlers. Re-exports the grant / error / document helpers from
// router.ts so service handlers import from here and never edit the dispatcher.
export {
  openGrant,
  openBound,
  dataError,
  serviceError,
  loadConnectionDocument,
  connectionDocument,
  boundResource,
  primaryBindingIds,
  rejectUnboundR2,
  scannedDatabases,
} from "../router.ts";
export type { Row } from "../router.ts";