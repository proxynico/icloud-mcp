import { bearer, defineProvider, object, secrets, string, type QueryContext } from "apps";
import notesConfig from "./notes-host.json";

function readService(area: "Mail" | "Notes", host: string) {
  const path = `/api/${area.toLowerCase()}`;
  const provider = defineProvider({
    name: `iCloud ${area} search service`,
    hosts: [host],
    auth: {
      token: secrets({
        label: `${area} service token`,
        fields: object({ token: string({ minLength: 1, description: `The service's ${area.toUpperCase()}_SERVICE_TOKEN.` }) }),
        request: ({ token }) => bearer(token),
      }),
    },
  });

  async function request(
    ctx: Pick<QueryContext, "fetch" | "signal">,
    accounts: readonly { headers(): Readonly<Record<string, string>> }[],
    action: "search" | "read",
    input: object,
  ): Promise<unknown> {
    if (accounts.length !== 1 || !accounts[0]) throw new Error(`Connect one iCloud ${area} service in Executor.`);
    const response = await ctx.fetch(`https://${host}${path}`, {
      method: "POST",
      headers: { ...accounts[0].headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ action, input }),
      redirect: "manual",
      signal: ctx.signal,
    });
    if (response.status >= 300 && response.status < 400) throw new Error(`${area} service redirected the request.`);
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => null);
      const detail = data && typeof data === "object" && "error" in data && typeof data.error === "string" ? data.error : response.statusText;
      throw new Error(`iCloud ${area} (${response.status}): ${detail}`);
    }
    return response.json();
  }
  return { provider, request, host };
}

export const mail = readService("Mail", "icloud-mail-search.vercel.app");
export const notes = readService("Notes", notesConfig.host);
