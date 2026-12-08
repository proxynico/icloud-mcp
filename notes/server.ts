import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

type Operation =
  | { action: "search"; input: { query: string; after: string; limit: number } }
  | { action: "read"; input: { id: string; offset: number } };

function parseOperation(body: unknown): Operation | undefined {
  if (!body || typeof body !== "object" || !("input" in body) || !("action" in body)) return;
  const input = body.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  if (body.action === "read") {
    const offset = "offset" in input ? input.offset : 0;
    if (!("id" in input) || typeof input.id !== "string" || !input.id || input.id.length > 1024 ||
        typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return;
    return { action: "read", input: { id: input.id, offset } };
  }
  if (body.action !== "search") return;
  const query = "query" in input ? input.query : "";
  const after = "after" in input ? input.after : "";
  const limit = "limit" in input ? input.limit : 10;
  if (typeof query !== "string" || query.length > 512 || typeof after !== "string" || after.length > 1024 ||
      typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 25) return;
  return { action: "search", input: { query, after, limit } };
}

const appleReader = ["/usr/bin/osascript", "-l", "JavaScript", fileURLToPath(new URL("reader.js", import.meta.url))];

async function readNotes(command: string[], accountId: string, operation: Operation, signal: AbortSignal): Promise<Record<string, unknown>> {
  const child = Bun.spawn(command, {
    stdin: new Blob([JSON.stringify({ accountId, ...operation })]), stdout: "pipe", stderr: "ignore", signal,
  });
  const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (status !== 0) throw new Error("Notes unavailable");
  const data: unknown = JSON.parse(output);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid Notes response");
  return { ...data };
}

export function serveNotes(authDigest: string, accountId: string, port: number, command = appleReader) {
  if (!/^[0-9a-f]{64}$/.test(authDigest) || !accountId) throw new Error("Set a dedicated Notes token and iCloud account ID");
  const expected = Buffer.from(authDigest, "hex");
  let active = 0;
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
  return Bun.serve({ hostname: "127.0.0.1", port, maxRequestBodySize: 8192, idleTimeout: 50,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/api/notes" || req.method !== "POST") return json({ error: "Not found" }, 404);
      const supplied = createHash("sha256").update(req.headers.get("Authorization") ?? "").digest();
      if (!timingSafeEqual(supplied, expected)) return json({ error: "Unauthorized" }, 401);
      const operation = parseOperation(await req.json().catch(() => null));
      if (!operation) return json({ error: "Invalid Notes request" }, 400);
      if (active >= 2) return json({ error: "Notes is busy. Try again." }, 503);
      active++;
      try {
        const result = await readNotes(command, accountId, operation, AbortSignal.any([req.signal, AbortSignal.timeout(35000)]));
        return result["notFound"] === true ? json({ error: "Note unavailable" }, 404) : json(result);
      } catch {
        return json({ error: "Cannot read Notes on the Mac. Check iCloud sync and Automation permission." }, 503);
      } finally {
        active--;
      }
    },
  });
}

if (import.meta.main) {
  const accountId = Bun.argv[2];
  if (!accountId) throw new Error("Usage: bun server.ts ICLOUD_ACCOUNT_ID");
  serveNotes(process.env["NOTES_AUTH_DIGEST"] ?? "", accountId, 3189);
  // Keep the macOS consent prompt available independently of a short-lived Cloud request.
  const authorization = 'with timeout of 3600 seconds\ntell application id "com.apple.Notes" to count accounts\nend timeout';
  Bun.spawn(["/usr/bin/osascript", "-e", authorization], { stdout: "ignore", stderr: "ignore" });
}
