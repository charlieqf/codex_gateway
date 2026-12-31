import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { readDashboard, type DashboardQuery } from "./token-dashboard-data.js";

const path = process.env.GATEWAY_SQLITE_PATH;
if (!path) throw Error("Gateway database path missing");
const roster = process.env.GATEWAY_TOKEN_RANKING_ROSTER ?? join(dirname(path), "wanyi-roster.tsv");
const query = workerData as DashboardQuery;
parentPort!.postMessage(readDashboard(path, query.subject ? "" : readFileSync(roster, "utf8"), query));
