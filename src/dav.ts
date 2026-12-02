import { findChild, findProp, parseMultistatus, type DavResponse } from "./xml.ts";

export interface DavFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type DavFetch = (input: string, init?: RequestInit) => Promise<DavFetchResponse>;

export interface DavClientOptions {
  readonly fetch: DavFetch;
  readonly authHeaders: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface DavRequestOptions {
  readonly method: "GET" | "PUT" | "DELETE" | "PROPFIND" | "REPORT";
  readonly url: string;
  readonly depth?: "0" | "1";
  readonly contentType?: string;
  readonly body?: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

export class DavHttpError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string, detail: string) {
    super(`iCloud DAV request failed (${status}): ${detail}`);
    this.name = "DavHttpError";
    this.status = status;
    this.url = url;
  }
}

export const CALDAV_ROOT = "https://caldav.icloud.com/";
export const CARDDAV_ROOT = "https://contacts.icloud.com/";

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function isAllowedIcloudHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "icloud.com" || host.endsWith(".icloud.com");
  } catch {
    return false;
  }
}

export function resolveDavUrl(baseUrl: string, href: string): string {
  const resolved = new URL(href, baseUrl).toString();
  if (!isAllowedIcloudHost(resolved)) {
    throw new DavHttpError(400, resolved, "Refused URL outside *.icloud.com");
  }
  return resolved;
}

export function formatIfMatch(etag: string): string {
  const trimmed = etag.trim();
  if (trimmed === "*" || (trimmed.startsWith("\"") && trimmed.endsWith("\"")) || trimmed.startsWith("W/\"")) {
    return trimmed;
  }
  return `"${trimmed}"`;
}

export async function davRequest(
  client: DavClientOptions,
  options: DavRequestOptions,
): Promise<{ readonly status: number; readonly url: string; readonly etag?: string; readonly body: string }> {
  let currentUrl = options.url;
  let currentMethod = options.method;
  let currentBody = options.body;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isAllowedIcloudHost(currentUrl)) {
      throw new DavHttpError(400, currentUrl, "Refused request outside *.icloud.com");
    }

    const headers: Record<string, string> = {
      ...client.authHeaders,
      ...(options.extraHeaders ?? {}),
    };
    if (options.depth !== undefined) headers["Depth"] = options.depth;
    if (options.contentType !== undefined) headers["Content-Type"] = options.contentType;

    const init: RequestInit = {
      method: currentMethod,
      headers,
      redirect: "manual",
    };
    if (currentBody !== undefined) init.body = currentBody;
    if (client.signal !== undefined) init.signal = client.signal;

    const response = await client.fetch(currentUrl, init);

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      if (!location) {
        throw new DavHttpError(response.status, currentUrl, "Redirect without Location header");
      }
      currentUrl = resolveDavUrl(currentUrl, location);
      if (response.status === 303) {
        currentMethod = "GET";
        currentBody = undefined;
      }
      continue;
    }

    const body = await response.text();
    if (response.status === 401 || response.status === 403) {
      throw new DavHttpError(
        response.status,
        currentUrl,
        "Authentication rejected by iCloud. Check your Apple ID and app-specific password.",
      );
    }
    if (response.status < 200 || response.status >= 300) {
      throw new DavHttpError(response.status, currentUrl, response.statusText || "Unexpected status");
    }

    const etag = response.headers.get("etag") ?? undefined;
    return etag !== undefined
      ? { status: response.status, url: currentUrl, etag, body }
      : { status: response.status, url: currentUrl, body };
  }

  throw new DavHttpError(508, currentUrl, "Too many redirects from iCloud");
}

export async function davPropfind(
  client: DavClientOptions,
  url: string,
  depth: "0" | "1",
  xmlBody: string,
): Promise<{ readonly baseUrl: string; readonly responses: readonly DavResponse[] }> {
  const res = await davRequest(client, {
    method: "PROPFIND",
    url,
    depth,
    contentType: "application/xml; charset=utf-8",
    body: xmlBody,
  });
  return { baseUrl: res.url, responses: parseMultistatus(res.body) };
}

export async function davReport(
  client: DavClientOptions,
  url: string,
  depth: "0" | "1",
  xmlBody: string,
): Promise<{ readonly baseUrl: string; readonly responses: readonly DavResponse[] }> {
  const res = await davRequest(client, {
    method: "REPORT",
    url,
    depth,
    contentType: "application/xml; charset=utf-8",
    body: xmlBody,
  });
  return { baseUrl: res.url, responses: parseMultistatus(res.body) };
}

const PRINCIPAL_PROPFIND = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:current-user-principal/>
  </d:prop>
</d:propfind>`;

function extractNestedHref(responses: readonly DavResponse[], propName: string): string | undefined {
  for (const response of responses) {
    const prop = findProp(response.props, propName);
    const href = prop ? findChild(prop, "href")?.text.trim() : undefined;
    if (href) return href;
  }
  return undefined;
}

export async function discoverPrincipalUrl(client: DavClientOptions, rootUrl: string): Promise<string> {
  const { baseUrl, responses } = await davPropfind(client, rootUrl, "0", PRINCIPAL_PROPFIND);
  const href = extractNestedHref(responses, "current-user-principal");
  if (!href) {
    throw new DavHttpError(502, baseUrl, "iCloud did not return current-user-principal");
  }
  return resolveDavUrl(baseUrl, href);
}

export async function discoverHomeSetUrl(
  client: DavClientOptions,
  rootUrl: string,
  homeSetProp: "calendar-home-set" | "addressbook-home-set",
  namespaceUri: string,
): Promise<{ readonly principalUrl: string; readonly homeSetUrl: string }> {
  const principalUrl = await discoverPrincipalUrl(client, rootUrl);
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:x="${namespaceUri}">
  <d:prop>
    <x:${homeSetProp}/>
  </d:prop>
</d:propfind>`;
  const { baseUrl, responses } = await davPropfind(client, principalUrl, "0", xml);
  const href = extractNestedHref(responses, homeSetProp);
  if (!href) {
    throw new DavHttpError(502, baseUrl, `iCloud did not return ${homeSetProp}`);
  }
  return { principalUrl, homeSetUrl: resolveDavUrl(baseUrl, href) };
}
