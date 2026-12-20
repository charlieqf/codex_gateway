import { Worker } from "node:worker_threads";
import type { FastifyInstance } from "fastify";

const prefix = "/gateway/tenders/v1/";
export const isTenderRoute = (url: string) => url.startsWith(prefix);

const doc = { type: "string", pattern: "^(总包|搭建|设备)-[0-9]+$", maxLength: 32 };
const number = { type: "integer", minimum: 1, maximum: 2147483647 };
const word = { type: "string", pattern: "\\S", maxLength: 32 };
const group = { type: "array", items: word, minItems: 1, maxItems: 5 };
const operations = {
  search: {
    required: ["groups"],
    properties: {
      groups: { type: "array", items: group, minItems: 1, maxItems: 5 },
      doc, cat: { enum: ["总包", "搭建", "设备"] }, field: { enum: ["body", "caption"] },
      offset: { ...number, minimum: 0 }
    }
  },
  read: {
    required: ["doc", "pages"],
    properties: { doc, pages: { type: "array", items: number, minItems: 1, maxItems: 3, uniqueItems: true } }
  },
  image: { required: ["doc", "p", "k"], properties: { doc, p: number, k: number } }
};

type Result = { status: number; result?: unknown };
type Job = { subject: string; input: object; resolve: (result: Result) => void };

export function registerTenderRoutes(app: FastifyInstance, directory?: string) {
  // Keep waiting jobs here so a disconnected client can leave the queue before dispatch.
  const jobs: Job[] = [];
  let worker: Worker | undefined;
  function dispatch() {
    if (jobs.length) worker!.postMessage(jobs[0].input);
  }
  function start() {
    const file = import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js";
    const thread = new Worker(new URL(file, import.meta.url), { workerData: directory, execArgv: [] });
    thread.on("message", (response: Result) => {
      jobs.shift()!.resolve(response);
      dispatch();
    });
    thread.on("error", error => app.log.error(error, "Tender worker failed"));
    thread.on("exit", () => {
      worker = undefined;
      for (const job of jobs.splice(0)) job.resolve({ status: 503 });
    });
    return thread;
  }
  app.addHook("onClose", async () => { await worker?.terminate(); });

  for (const [action, schema] of Object.entries(operations)) {
    app.post<{ Body: object }>(prefix + action, {
      config: { skipRateLimit: true, skipObservation: true },
      bodyLimit: 8192,
      schema: { body: { type: "object", additionalProperties: false, ...schema } }
    }, async (request, reply) => {
      const subject = request.gatewayContext?.subject.id;
      if (!subject) return reply.code(401).send({ code: "invalid_credential" });
      if (!directory) return reply.code(503).send({ code: "tender_unavailable" });
      const signal = request.gatewayClientDisconnect?.signal;
      if (signal?.aborted) return;
      if (jobs.length >= 8 || jobs.filter(job => job.subject === subject).length >= 3) {
        return reply.code(429).header("retry-after", "1").send({ code: "tender_busy" });
      }
      worker ??= start();
      const input = Object.assign({}, request.body, { action });
      const response = await new Promise<Result>(resolve => {
        const job = { subject, input, resolve };
        jobs.push(job);
        if (jobs.length === 1) dispatch();
        signal?.addEventListener("abort", () => {
          const index = jobs.indexOf(job);
          if (index <= 0) return; // A running lookup owns its slot until the worker replies.
          jobs.splice(index, 1);
          resolve({ status: 499 });
        }, { once: true });
      });
      if (signal?.aborted) return;
      if (response.status === 404) return reply.code(404).send({ code: "tender_not_found" });
      if (response.status !== 200) return reply.code(503).send({ code: "tender_unavailable" });
      reply.header("cache-control", "no-store");
      if (response.result instanceof Uint8Array) return reply.type("image/jpeg").send(Buffer.from(response.result));
      return reply.send(response.result);
    });
  }
}
