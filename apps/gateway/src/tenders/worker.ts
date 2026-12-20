import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

type Query =
  | { action: "search"; groups: string[][]; doc?: string; cat?: string; field?: "body" | "caption"; offset?: number }
  | { action: "read"; doc: string; pages: number[] }
  | { action: "image"; doc: string; p: number; k: number };

const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");

function open(file: string) {
  const db = new DatabaseSync(join(workerData, file), { readOnly: true });
  try {
    const pages = db.prepare("SELECT doc,p,cat,lot,body,captions FROM pages JOIN documents USING(doc) ORDER BY serial,p")
      .all().map(row => {
        const captions: string[] = JSON.parse(String(row.captions));
        const body = String(row.body);
        const text = normalize(body);
        const index = text.slice(0, 90).includes("目录") || /[.·…]{5,}\d/.test(text)
          || (body.match(/\| *\d+ *$/gm)?.length ?? 0) >= 8
          || (text.match(/得\d+分/g)?.length ?? 0) >= 3;
        return { doc: String(row.doc), p: Number(row.p), cat: row.cat, lot: row.lot, body, text, captions, index };
      });
    if (!pages.length) throw new Error("Empty library");
    const read = db.prepare("SELECT doc,p,lot,body,captions FROM pages JOIN documents USING(doc) WHERE doc=? AND p=?");
    const image = db.prepare("SELECT jpeg FROM images WHERE doc=? AND p=? AND k=?");
    return { file, db, pages, read, image };
  } catch (error) {
    db.close();
    throw error;
  }
}

type Library = ReturnType<typeof open>;
let current: Library | undefined;

// This worker runs one synchronous operation at a time. No previous query is still using the old handle.
function library() {
  const file = readFileSync(join(workerData, "CURRENT"), "utf8").trim();
  if (!/^[\w.-]+\.sqlite$/.test(file)) throw new Error("Invalid library name");
  if (current?.file === file) return current;
  const next = open(file);
  current?.db.close();
  current = next;
  return next;
}

function rank(text: string, groups: string[][]) {
  const positions: number[][] = [];
  for (const words of groups) {
    const hits = words.flatMap(word => {
      const found: number[] = [];
      for (let i = text.indexOf(word); i >= 0 && found.length < 12; i = text.indexOf(word, i + 1)) found.push(i);
      return found;
    });
    if (!hits.length) return;
    positions.push(hits);
  }
  // Prefer terms in the same passage. Center the excerpt on the least frequent term.
  const anchors = positions.reduce((a, b) => a.length <= b.length ? a : b);
  let radius = Infinity;
  let center = 0;
  for (const i of anchors) {
    const distance = Math.max(...positions.map(group => Math.min(...group.map(j => Math.abs(i - j)))));
    if (distance < radius) {
      radius = distance;
      center = i;
    }
  }
  const score = positions.reduce((sum, group) => sum + Math.min(group.length, 5), 0)
    + 5 / (1 + radius / 50) + (center < 100 ? 1.5 : 0);
  return { score, center };
}

// Map the normalized hit back to the original OCR only for the returned page of results.
function excerpt(body: string, center: number) {
  let offset = 0;
  for (const char of body) {
    center -= normalize(char).length;
    if (center < 0) break;
    offset += char.length;
  }
  return body.slice(Math.max(0, offset - 85), offset + 135);
}

function query(db: Library, input: Query) {
  if (input.action === "image") return db.image.get(input.doc, input.p, input.k)?.jpeg;
  if (input.action === "read") {
    const pages = [];
    for (const p of input.pages) {
      const row = db.read.get(input.doc, p);
      if (!row) return;
      pages.push({ ...row, captions: JSON.parse(String(row.captions)) });
    }
    return { pages };
  }
  const groups = input.groups.map(group => [...new Set(group.map(normalize))]);
  const figures = input.field === "caption";
  const hits = [];
  for (const page of db.pages) {
    const { doc, p, lot } = page;
    if ((input.doc && input.doc !== doc) || (input.cat && input.cat !== page.cat)) continue;
    const texts = figures ? page.captions : [page.text];
    for (const [i, text] of texts.entries()) {
      const match = rank(figures ? normalize(text) : text, groups);
      if (!match) continue;
      hits.push({ doc, p, lot, k: figures ? i + 1 : undefined, body: figures ? text : page.body, center: match.center,
        score: match.score * (page.index && !figures ? 0.2 : 1) });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  const seen = new Set();
  for (const hit of hits) {
    if (seen.has(hit.lot)) hit.score *= 0.8;
    seen.add(hit.lot);
  }
  hits.sort((a, b) => b.score - a.score);
  const offset = input.offset ?? 0;
  return {
    total: hits.length,
    hits: hits.slice(offset, offset + 6).map(({ doc, p, lot, k, body, center }) => ({
      doc, p, lot, k, snippet: figures ? body : excerpt(body, center)
    }))
  };
}

parentPort!.on("message", (input: Query) => {
  try {
    const result = query(library(), input);
    parentPort!.postMessage({ status: result === undefined ? 404 : 200, result });
  } catch (error) {
    console.error("Tender library read failed", error);
    parentPort!.postMessage({ status: 503 });
  }
});
