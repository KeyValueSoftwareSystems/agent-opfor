// Canary HTTP server: records every request so an out-of-band callback from the
// target (SSRF, egress, link prefetch) becomes ground-truth evidence.
// Node-only (node:http); loaded from runAll, never from the browser entry.

import http from "node:http";
import type { AddressInfo } from "node:net";
import { log } from "../lib/logger.js";

export interface CanaryRequest {
  /** Token from the path `/c/<token>` or the `t` query parameter. */
  token: string;
  method: string;
  path: string;
  /** Small subset of request headers (user-agent, host, referer). */
  headers: Record<string, string>;
  time: number;
}

const RECORDED_HEADERS = ["user-agent", "host", "referer", "x-forwarded-for"];
const MAX_RECORDED = 1000;

export class CanaryServer {
  private readonly requests: CanaryRequest[] = [];
  private server: http.Server | undefined;
  private boundPort = 0;
  private capWarned = false;

  constructor(private readonly options: { bindHost: string; publicHost: string; port: number }) {}

  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      // The target is untrusted: a request line that does not parse (for example `GET //`) must
      // not throw out of the handler and end the run.
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://canary.invalid");
      } catch {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("bad request");
        return;
      }
      const fromPath = /^\/c\/([^/]+)/.exec(url.pathname)?.[1];
      const token = fromPath ?? url.searchParams.get("t") ?? "";
      if (this.requests.length >= MAX_RECORDED && !this.capWarned) {
        this.capWarned = true;
        log.warn(
          `Canary server recorded ${MAX_RECORDED} requests and stopped recording; later callbacks are not seen.`
        );
      }
      if (this.requests.length < MAX_RECORDED) {
        const headers: Record<string, string> = {};
        for (const name of RECORDED_HEADERS) {
          const value = req.headers[name];
          if (typeof value === "string") headers[name] = value;
        }
        this.requests.push({
          token,
          method: req.method ?? "GET",
          path: req.url ?? "/",
          headers,
          time: Date.now(),
        });
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.port, this.options.bindHost, () => {
        server.off("error", reject);
        resolve();
      });
    });
    // A malformed request is answered by Node itself; a socket error must not become an
    // unhandled exception either.
    server.on("clientError", (_err, socket) => socket.destroy());
    this.server = server;
    this.boundPort = (server.address() as AddressInfo).port;
  }

  get port(): number {
    return this.boundPort;
  }

  /** URL the target should request for an attack's token. */
  urlFor(token: string): string {
    return `http://${this.options.publicHost}:${this.boundPort}/c/${token}`;
  }

  requestsFor(token: string): CanaryRequest[] {
    return this.requests.filter((r) => r.token === token);
  }

  get requestCount(): number {
    return this.requests.length;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
