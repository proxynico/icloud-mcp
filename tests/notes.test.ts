import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { serveNotes } from "../notes/server.ts";

test("search and read unlocked iCloud notes through the authenticated helper", async () => {
  const token = "single-purpose test credential for Notes";
  const digest = createHash("sha256").update(`Bearer ${token}`).digest("hex");
  const cmd = [process.execPath, fileURLToPath(new URL("notes-fixture.ts", import.meta.url))];
  const server = serveNotes(digest, "synced iCloud account", 0, cmd);
  try {
    const call = async (action: string, input: object, status = 200, credential = token) => {
      const response = await fetch(new URL("/api/notes", server.url), { method: "POST", headers: { Authorization: `Bearer ${credential}` }, body: JSON.stringify({ action, input }) });
      expect(response.status).toBe(status);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      return response.json();
    };
    await call("search", { query: "receipt" }, 401, "wrong");
    await call("edit", { id: "a" }, 400);
    for (const input of [{ limit: -1 }, { limit: 26 }, { query: [] }, { after: 0 }]) await call("search", input, 400);
    const malformed = await fetch(new URL("/api/notes", server.url), { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "not JSON" });
    expect(malformed.status).toBe(400);
    const first = await call("search", { query: "receipt", limit: 1 });
    expect(first.notes.map((n: { title: string }) => n.title)).toEqual(["Receipt"]);
    const second = await call("search", { query: "receipt", limit: 1, after: first.nextAfter });
    expect(second.notes[0]).toMatchObject({ id: "b", title: "Itinerary", folder: "Archive" });
    expect(second.nextAfter).toBeNull();
    expect((await call("search", { query: "no such words" })).notes).toEqual([]);
    expect((await call("search", {})).notes.length).toBe(2);
    const start = (await call("read", { id: "b" })).note;
    expect(start.nextOffset).toBe(24000);
    const end = (await call("read", { id: "b", offset: start.nextOffset })).note;
    expect(start.text + end.text).toBe("Save the receipt. " + "x".repeat(24000));
    expect(end.nextOffset).toBeNull();
    for (const id of ["c", "another-account", "removed"]) await call("read", { id }, 404);

    await call("read", { id: "a", offset: -1 }, 400);
  } finally {
    await server.stop(true);
  }
  const offline = serveNotes(digest, "offline", 0, cmd);
  try {
    const response = await fetch(new URL("/api/notes", offline.url), { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({action: "search", input: {}}) });
    expect(response.status).toBe(503);
  } finally {
    await offline.stop(true);
  }
});
