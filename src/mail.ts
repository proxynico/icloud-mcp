import { bearer, defineProvider, object, secrets, string, type QueryContext } from "apps";

export const MAIL_HOST = "icloud-mail-search.vercel.app";

export const mailService = defineProvider({
  name: "iCloud Mail search service",
  hosts: [MAIL_HOST],
  auth: {
    token: secrets({
      label: "Mail service token",
      fields: object({ token: string({ minLength: 1, description: "The service's MAIL_SERVICE_TOKEN." }) }),
      request: ({ token }) => bearer(token),
    }),
  },
});

export async function mailRequest(
  ctx: Pick<QueryContext, "fetch" | "signal">,
  accounts: readonly { headers(): Readonly<Record<string, string>> }[],
  action: "search" | "read",
  input: object,
): Promise<unknown> {
  if (accounts.length !== 1 || !accounts[0]) throw new Error("Connect one iCloud Mail service in Executor.");
  const response = await ctx.fetch(`https://${MAIL_HOST}/api/mail`, {
    method: "POST",
    headers: { ...accounts[0].headers(), "Content-Type": "application/json" },
    body: JSON.stringify({ action, input }),
    redirect: "manual",
    signal: ctx.signal,
  });
  if (response.status >= 300 && response.status < 400) throw new Error("Mail service redirected the request.");
  const data: unknown = await response.json();
  if (!response.ok) {
    const detail = data && typeof data === "object" && "error" in data && typeof data.error === "string" ? data.error : response.statusText;
    throw new Error(`iCloud Mail (${response.status}): ${detail}`);
  }
  return data;
}
