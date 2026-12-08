import { expect, test } from "bun:test";
import { MAIL_HOST, mailRequest } from "../src/mail.ts";

test("mail tools use the configured service and surface its errors", async () => {
  const calls: Request[] = [];
  const signal = new AbortController().signal;
  const client = { signal, fetch: async (url: string | URL | Request, init?: RequestInit) => {
    const request = new Request(url, init);
    calls.push(request);
    if (calls.length === 4) return new Response(null, { status: 307, headers: { Location: "https://example.test/" } });
    if (calls.length === 3) return Response.json({ error: "Message no longer in folder" }, { status: 404 });
    return Response.json({ ok: true });
  } };
  const account = { headers: () => ({ Authorization: "Bearer demo" }) };
  for (const accounts of [[], [account, account]]) {
    await expect(mailRequest(client, accounts, "search", {})).rejects.toThrow("Connect one");
  }
  expect(calls).toHaveLength(0);
  for (const action of ["search", "read"] as const) {
    const input = action === "search" ? { from: "shop" } : { id: "message" };
    expect(await mailRequest(client, [account], action, input)).toEqual({ ok: true });
    const request = calls.at(-1);
    expect(request?.url).toBe(`https://${MAIL_HOST}/api/mail`);
    expect(request?.method).toBe("POST");
    expect(request?.redirect).toBe("manual");
    expect(request?.headers.get("Authorization")).toBe("Bearer demo");
    expect(await request?.json()).toEqual({ action, input });
  }
  await expect(mailRequest(client, [account], "read", { id: "moved" })).rejects.toThrow("Message no longer in folder");
  await expect(mailRequest(client, [account], "read", { id: "redirect" })).rejects.toThrow("Mail service redirected");
  expect(calls).toHaveLength(4);
});
