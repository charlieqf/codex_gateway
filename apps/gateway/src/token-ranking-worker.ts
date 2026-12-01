import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import {
  collectRankings,
  readRoster,
  type Period,
} from "./token-ranking-data.js";
import { rankingWorkbook } from "./token-ranking-workbook.js";

if (parentPort) {
  try {
    const db = process.env.GATEWAY_SQLITE_PATH;
    if (!db) throw Error("用量数据库未配置。");
    const rosterPath =
      process.env.GATEWAY_TOKEN_RANKING_ROSTER ??
      join(dirname(db), "wanyi-roster.tsv");
    const roster = readRoster(readFileSync(rosterPath, "utf8"));
    const reports = collectRankings(db, roster, workerData as Period[]);
    const bytes = await rankingWorkbook(reports);
    parentPort.postMessage({ bytes });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    parentPort.postMessage({
      error: /^[\u4e00-\u9fff]/.test(message)
        ? message
        : "无法读取排行数据，请检查服务端名单与数据库。",
    });
  }
}
