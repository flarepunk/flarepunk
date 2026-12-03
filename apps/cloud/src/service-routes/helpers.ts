// Shared backend seam for per-service route handlers. Re-exports the auth / error /
// document helpers from connect.ts so service handlers import from here and never edit connect.ts.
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
} from "../connect.ts";
export type { Row } from "../connect.ts";