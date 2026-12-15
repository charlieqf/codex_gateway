import { DatabaseSync } from "node:sqlite";
import { deviceObservationReport } from "@codex-gateway/store-sqlite";

const [path, subject, ...extra] = process.argv.slice(2);
if (!path || extra.length || subject === "") {
  throw new Error("Usage: node scripts/device-observation.mjs <gateway.db> [subject_id]");
}
const db = new DatabaseSync(path, { readOnly: true });
try {
  db.exec("PRAGMA query_only=ON");
  console.log(JSON.stringify(deviceObservationReport(db, new Date(), subject), null, 2));
} finally {
  db.close();
}
