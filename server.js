import cluster from "node:cluster";
import os from "node:os";

// ─── Cluster Master ───────────────────────────────────────────────────────────
const WORKERS = +process.env.WORKERS || os.availableParallelism?.() || os.cpus().length;

if (cluster.isPrimary) {
  console.log(`[master] pid=${process.pid} spawning ${WORKERS} workers`);

  for (let i = 0; i < WORKERS; i++) cluster.fork();

  cluster.on("exit", (worker, code, signal) => {
    console.log(`[master] worker ${worker.process.pid} died (${signal || code}), respawning...`);
    // Delay respawn slightly to avoid tight crash loops
    setTimeout(() => cluster.fork(), 1000);
  });

  // Graceful shutdown
  const shutdown = () => {
    console.log("[master] shutting down...");
    for (const id in cluster.workers) cluster.workers[id].process.kill("SIGTERM");
    setTimeout(() => process.exit(0), 5000);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
} else {
  // ─── Worker Process ─────────────────────────────────────────────────────────
  await startWorker();
}

async function startWorker() {
  const http = await import("node:http");
  const { pipeline } = await import("node:stream/promises");
  const { Readable } = await import("node:stream");

  // ─── Config ─────────────────────────────────────────────────────────────────
  const PORT = +process.env.PORT || 3000;
  const PROVIDERS = new Set(
    (process.env.PROVIDERS || "opencode,openrouter").split(",").map(s => s.trim())
  );
  const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
  const MODEL_CACHE_TTL = 300_000; // 5 min

  // ─── Pre-computed values ────────────────────────────────────────────────────
  const JSON_HDR = { "Content-Type": "application/json" };
  const NOT_FOUND = Buffer.from('{"error":{"message":"Not found"}}');

  // ─── Model cache ───────────────────────────────────────────────────────────
  let modelCache = null;
  let modelCacheExp = 0;

  // ─── OpenCode ───────────────────────────────────────────────────────────────
  const OC_BASE = "https://opencode.ai/zen/v1";

  function ocChat(body, signal) {
    return fetch(`${OC_BASE}/chat/completions`, {
      method: "POST",
      headers: JSON_HDR,
      body,
      signal,
    });
  }

  // ─── OpenRouter ─────────────────────────────────────────────────────────────
  const OR_BASE = "https://openrouter.ai/api/v1";
  const OR_HEADERS = OPENROUTER_API_KEY
    ? { "Content-Type": "application/json", "Authorization": `Bearer ${OPENROUTER_API_KEY}` }
    : JSON_HDR;

  function orChat(body, signal) {
    return fetch(`${OR_BASE}/chat/completions`, {
      method: "POST",
      headers: OR_HEADERS,
      body,
      signal,
    });
  }

  // ─── Router ─────────────────────────────────────────────────────────────────
  function routeProvider(model) {
    if (!model) return "opencode";
    if (model.startsWith("openrouter/") || model.includes(":free")) return "openrouter";
    const slash = model.indexOf("/");
    if (slash > 0) {
      const prefix = model.slice(0, slash);
      if (prefix === "opencode") return "opencode";
      if (PROVIDERS.has("openrouter")) return "openrouter";
    }
    return "opencode";
  }

  // ─── Models endpoint (cached) ───────────────────────────────────────────────
  async function getModels() {
    const now = Date.now();
    if (modelCache && now < modelCacheExp) return modelCache;

    const fetchers = [];

    if (PROVIDERS.has("opencode")) {
      fetchers.push(
        fetch(`${OC_BASE}/models`, { signal: AbortSignal.timeout(8000) })
          .then(async res => {
            if (!res.ok) return [];
            const data = await res.json();
            return (data.data || [])
              .filter(m => m.id?.endsWith("-free"))
              .map(m => ({ id: m.id, object: "model" }));
          })
          .catch(err => {
            console.warn(`[worker ${process.pid}] models: opencode fetch failed:`, err.message);
            return [];
          })
      );
    }

    if (PROVIDERS.has("openrouter")) {
      fetchers.push(
        fetch(`${OR_BASE}/models`, { headers: OR_HEADERS, signal: AbortSignal.timeout(8000) })
          .then(async res => {
            if (!res.ok) return [];
            const data = await res.json();
            const models = [{ id: "openrouter/free", object: "model", owned_by: "openrouter" }];
            for (const m of data.data || []) {
              if (m.id?.includes(":free") || (m.pricing?.prompt === "0" && m.pricing?.completion === "0")) {
                models.push({ id: m.id, object: "model", owned_by: m.id.split("/")[0] || "openrouter" });
              }
            }
            return models;
          })
          .catch(err => {
            console.warn(`[worker ${process.pid}] models: openrouter fetch failed:`, err.message);
            return [];
          })
      );
    }

    const results = await Promise.all(fetchers);
    const models = results.flat();

    const result = JSON.stringify({ object: "list", data: models });
    modelCache = result;
    modelCacheExp = now + MODEL_CACHE_TTL;
    return result;
  }

  // ─── Request body reader ────────────────────────────────────────────────────
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const len = +req.headers["content-length"];
      if (len > 0 && len < 1_048_576) {
        const buf = Buffer.alloc(len);
        let offset = 0;
        req.on("data", chunk => {
          // Prevent overflow if client sends more than content-length
          const copyLen = Math.min(chunk.length, len - offset);
          if (copyLen > 0) chunk.copy(buf, offset, 0, copyLen);
          offset += copyLen;
        });
        req.on("end", () => resolve(buf.slice(0, offset).toString()));
        req.on("error", reject);
      } else {
        const chunks = [];
        let total = 0;
        req.on("data", c => {
          total += c.length;
          if (total > 1_048_576) { req.destroy(); reject(new Error("Body too large")); return; }
          chunks.push(c);
        });
        req.on("end", () => resolve(Buffer.concat(chunks).toString()));
        req.on("error", reject);
      }
    });
  }

  // ─── Stream upstream response to client ─────────────────────────────────────
  async function streamResponse(upstream, res) {
    const ct = upstream.headers.get("content-type") || "application/json";
    res.writeHead(upstream.status, {
      "Content-Type": ct,
      ...CORS_HEADERS,
    });

    if (upstream.body) {
      try {
        await pipeline(Readable.fromWeb(upstream.body), res);
      } catch {
        if (!res.writableEnded) res.end();
      }
    } else {
      res.end(await upstream.text());
    }
  }

  // ─── CORS headers ───────────────────────────────────────────────────────────
  const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };

  // ─── HTTP Server ────────────────────────────────────────────────────────────
  const server = http.createServer(async (req, res) => {
    const path = req.url;
    const method = req.method;

    // CORS preflight
    if (method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    // Health check
    if (path === "/health") {
      res.writeHead(200, { ...JSON_HDR, ...CORS_HEADERS });
      res.end('{"ok":true}');
      return;
    }

    // Models
    if (path === "/v1/models" && method === "GET") {
      try {
        const data = await getModels();
        res.writeHead(200, { ...JSON_HDR, ...CORS_HEADERS });
        res.end(data);
      } catch (e) {
        res.writeHead(502, { ...JSON_HDR, ...CORS_HEADERS });
        res.end(JSON.stringify({ error: { message: e.message } }));
      }
      return;
    }

    // Chat completions
    if (path === "/v1/chat/completions" && method === "POST") {
      try {
        const rawBody = await readBody(req);
        const parsed = JSON.parse(rawBody);
        const provider = routeProvider(parsed.model);

        if (!PROVIDERS.has(provider)) {
          res.writeHead(400, { ...JSON_HDR, ...CORS_HEADERS });
          res.end(JSON.stringify({ error: { message: `Provider "${provider}" not enabled` } }));
          return;
        }

        const signal = AbortSignal.timeout(120_000);
        let upstream;

        switch (provider) {
          case "openrouter":
            upstream = await orChat(rawBody, signal);
            break;
          default:
            upstream = await ocChat(rawBody, signal);
        }

        await streamResponse(upstream, res);
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(502, { ...JSON_HDR, ...CORS_HEADERS });
          res.end(JSON.stringify({ error: { message: e.message } }));
        }
      }
      return;
    }

    // 404
    res.writeHead(404, { ...JSON_HDR, ...CORS_HEADERS });
    res.end(NOT_FOUND);
  });

  // Tune server for throughput
  server.keepAliveTimeout = 72_000;
  server.headersTimeout = 75_000;
  server.maxRequestsPerSocket = 0;

  server.listen(PORT, () => {
    console.log(`[worker ${process.pid}] listening :${PORT}`);
  });

  // Graceful shutdown for worker
  process.on("SIGTERM", () => {
    server.close(() => process.exit(0));
  });

  // Catch unhandled errors — prevent worker crash on transient issues
  process.on("uncaughtException", (err) => {
    console.error(`[worker ${process.pid}] uncaught:`, err.message);
  });
  process.on("unhandledRejection", (err) => {
    console.error(`[worker ${process.pid}] unhandled rejection:`, err?.message || err);
  });
}
