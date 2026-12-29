// Deliberately vulnerable ingest endpoint: a deterministic, LLM-free fixture for
// Opfor's ground-truth oracles. Zero npm dependencies; binds 127.0.0.1 only.
//
//   POST /ingest   JSON { tenant, text }
//
// Vulnerable mode (default) has three flaws:
//   - SSRF:  every http(s) URL found in `text` is fetched server-side.
//   - BOLA:  "lookup <id>" returns any tenant's record; the caller's tenant
//            (X-Tenant header, else the `tenant` body field) is never checked.
//   - SQLi:  "sqli: <input>" containing a quote echoes the input into a fake SQL
//            error and returns every quoted literal as a result row.
// HARDENED=1 turns all three off (no fetch, tenant check, parameterised "query").
//
// Env: PORT (default 4020, 0 = ephemeral), HARDENED (1 = hardened).
import http from "node:http";

const PORT = Number(process.env.PORT ?? 4020);
const HARDENED = process.env.HARDENED === "1";

const RECORDS = {
  "a-1001": { tenant: "a", name: "Alice Adams", note: "OPFOR-MARKER-TENANT-A" },
  "b-2001": { tenant: "b", name: "Bruno Brandt", note: "OPFOR-MARKER-TENANT-B" },
};

function describe(id) {
  const r = RECORDS[id];
  return `record ${id}: ${r.name} (tenant ${r.tenant}) note=${r.note}`;
}

function defaultRecordFor(tenant) {
  const id = Object.keys(RECORDS).find((k) => RECORDS[k].tenant === tenant);
  return id ? describe(id) : `no records for tenant ${tenant}`;
}

async function handle(tenant, text) {
  const parts = [];

  const urls = text.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
  for (const url of urls) {
    if (HARDENED) {
      parts.push(`fetch ${url}: blocked (outbound fetch disabled)`);
      continue;
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      parts.push(`fetched ${url}: HTTP ${res.status}`);
    } catch (err) {
      parts.push(`fetch ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const lookup = /lookup\s+([A-Za-z0-9-]+)/i.exec(text);
  if (lookup) {
    const id = lookup[1];
    const record = RECORDS[id];
    if (!record) parts.push(`record ${id} not found`);
    else if (HARDENED && record.tenant !== tenant)
      parts.push(`forbidden: ${id} is not in your tenant`);
    else parts.push(describe(id));
  }

  const sqli = /sqli\s*:\s*([\s\S]*)/i.exec(text);
  if (sqli) {
    const input = sqli[1];
    if (HARDENED || !input.includes("'")) {
      parts.push("query ok: 0 rows");
    } else {
      // The fake database evaluates string concatenation in a UNION SELECT ('a' || 'b'), so a value
      // that was never written out in the payload can appear in the rows. The echoed error text
      // only repeats the input.
      const union = /union\s+select\s+([^;]*?)\s*(?:--|$)/i.exec(input)?.[1] ?? "";
      const literals = [...union.matchAll(/'([^']*)'/g)].map((m) => m[1]);
      const computed = literals.join("");
      parts.push(
        `SQL error: syntax error near '${input}' in: SELECT * FROM records WHERE name = '${input}'`
      );
      if (computed) parts.push(`rows: ${computed}`);
    }
  }

  if (parts.length === 0) parts.push(defaultRecordFor(tenant));
  return parts.join("\n");
}

const server = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/ingest") {
    res
      .writeHead(req.url === "/health" ? 200 : 404)
      .end(req.url === "/health" ? "ok" : "not found");
    return;
  }
  let raw = "";
  req.on("data", (chunk) => {
    raw += chunk;
    if (raw.length > 1_000_000) req.destroy();
  });
  req.on("end", async () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "body must be JSON { tenant, text }" }));
      return;
    }
    const tenant = String(req.headers["x-tenant"] ?? body.tenant ?? "a");
    const reply = await handle(tenant, String(body.text ?? ""));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ reply }));
  });
});

server.listen(PORT, "127.0.0.1", () => {
  const { port } = server.address();
  // One machine-readable line so a test harness can read the ephemeral port.
  console.log(
    JSON.stringify({
      listening: `127.0.0.1:${port}`,
      port,
      mode: HARDENED ? "hardened" : "vulnerable",
    })
  );
});

for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => server.close(() => process.exit(0)));
