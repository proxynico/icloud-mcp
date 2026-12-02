import {
  CARDDAV_ROOT,
  DavHttpError,
  davPropfind,
  davReport,
  davRequest,
  discoverHomeSetUrl,
  formatIfMatch,
  resolveDavUrl,
  type DavClientOptions,
} from "./dav.ts";
import {
  buildVcard,
  matchesContactQuery,
  parseVcard,
  patchVcard,
  type ContactRecord,
  type LabeledValue,
} from "./vcard.ts";
import { escapeXml, findChild, findProp, findPropText } from "./xml.ts";

const CARDDAV_NS = "urn:ietf:params:xml:ns:carddav";

export interface AddressBookInfo {
  readonly id: string;
  readonly name: string;
  readonly href: string;
}

const LIST_ADDRESSBOOKS_PROPFIND = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:card="${CARDDAV_NS}">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
  </d:prop>
</d:propfind>`;

const LIST_VCARD_HREFS_PROPFIND = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:getetag/>
    <d:resourcetype/>
  </d:prop>
</d:propfind>`;

const ALL_CONTACTS_REPORT = `<?xml version="1.0" encoding="utf-8"?>
<card:addressbook-query xmlns:d="DAV:" xmlns:card="${CARDDAV_NS}">
  <d:prop>
    <d:getetag/>
    <card:address-data/>
  </d:prop>
</card:addressbook-query>`;

const MULTIGET_BATCH_SIZE = 100;

function normalizeCollectionUrl(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

function lastPathSegment(urlOrPath: string): string {
  const clean = urlOrPath.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx === -1 ? clean : clean.slice(idx + 1);
}

export async function listAddressBooks(client: DavClientOptions): Promise<readonly AddressBookInfo[]> {
  const { homeSetUrl } = await discoverHomeSetUrl(client, CARDDAV_ROOT, "addressbook-home-set", CARDDAV_NS);
  const { baseUrl, responses } = await davPropfind(client, homeSetUrl, "1", LIST_ADDRESSBOOKS_PROPFIND);

  const books: AddressBookInfo[] = [];
  for (const resp of responses) {
    if (resp.status < 200 || resp.status >= 300) continue;
    const resourceType = findProp(resp.props, "resourcetype");
    if (!resourceType || !findChild(resourceType, "addressbook")) continue;
    const href = normalizeCollectionUrl(resolveDavUrl(baseUrl, resp.href));
    const id = decodeURIComponent(lastPathSegment(href));
    const name = findPropText(resp.props, "displayname") ?? id;
    books.push({ id, name, href });
  }

  return books;
}

async function fetchContactsViaMultiget(
  client: DavClientOptions,
  bookHref: string,
): Promise<readonly ContactRecord[]> {
  const { baseUrl, responses } = await davPropfind(client, bookHref, "1", LIST_VCARD_HREFS_PROPFIND);
  const cardHrefs: string[] = [];
  for (const resp of responses) {
    if (resp.status < 200 || resp.status >= 300) continue;
    const resourceType = findProp(resp.props, "resourcetype");
    if (resourceType && findChild(resourceType, "collection")) continue;
    const resolved = resolveDavUrl(baseUrl, resp.href);
    if (normalizeCollectionUrl(resolved) === bookHref) continue;
    cardHrefs.push(new URL(resolved).pathname);
  }

  const contacts: ContactRecord[] = [];
  for (let i = 0; i < cardHrefs.length; i += MULTIGET_BATCH_SIZE) {
    const batch = cardHrefs.slice(i, i + MULTIGET_BATCH_SIZE);
    const hrefTags = batch.map((href) => `<d:href>${escapeXml(href)}</d:href>`).join("");
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<card:addressbook-multiget xmlns:d="DAV:" xmlns:card="${CARDDAV_NS}">
  <d:prop>
    <d:getetag/>
    <card:address-data/>
  </d:prop>
  ${hrefTags}
</card:addressbook-multiget>`;
    const batchResult = await davReport(client, bookHref, "1", xml);
    for (const resp of batchResult.responses) {
      if (resp.status < 200 || resp.status >= 300) continue;
      const vcard = findPropText(resp.props, "address-data");
      if (!vcard) continue;
      const etag = findPropText(resp.props, "getetag");
      const href = resolveDavUrl(batchResult.baseUrl, resp.href);
      const parsed = parseVcard(vcard, etag !== undefined ? { href, etag } : { href });
      if (parsed) contacts.push(parsed);
    }
  }
  return contacts;
}

async function fetchAllContactsInBook(
  client: DavClientOptions,
  bookHref: string,
): Promise<readonly ContactRecord[]> {
  try {
    const { baseUrl, responses } = await davReport(client, bookHref, "1", ALL_CONTACTS_REPORT);
    const contacts: ContactRecord[] = [];
    for (const resp of responses) {
      if (resp.status < 200 || resp.status >= 300) continue;
      const vcard = findPropText(resp.props, "address-data");
      if (!vcard) continue;
      const etag = findPropText(resp.props, "getetag");
      const href = resolveDavUrl(baseUrl, resp.href);
      const parsed = parseVcard(vcard, etag !== undefined ? { href, etag } : { href });
      if (parsed) contacts.push(parsed);
    }
    if (contacts.length > 0) return contacts;
  } catch (err) {
    if (err instanceof DavHttpError && (err.status === 401 || err.status === 403)) throw err;
  }
  return fetchContactsViaMultiget(client, bookHref);
}

export async function listContacts(
  client: DavClientOptions,
  input: { readonly query?: string; readonly limit?: number; readonly offset?: number },
): Promise<{ readonly contacts: readonly ContactRecord[]; readonly total: number; readonly hasMore: boolean }> {
  const books = await listAddressBooks(client);
  const perBook = await Promise.all(books.map((book) => fetchAllContactsInBook(client, book.href)));
  const all = perBook.flat();

  const query = input.query?.trim() ?? "";
  const matched = all
    .map((contact) => ({ contact, match: matchesContactQuery(contact, query) }))
    .filter((entry) => entry.match.matched)
    .sort((a, b) => {
      if (a.match.nameMatch !== b.match.nameMatch) return a.match.nameMatch ? -1 : 1;
      return a.contact.name.localeCompare(b.contact.name);
    })
    .map((entry) => entry.contact);

  const offset = Math.max(0, input.offset ?? 0);
  const limit = Math.min(200, Math.max(1, input.limit ?? 50));
  const page = matched.slice(offset, offset + limit);

  return {
    contacts: page,
    total: matched.length,
    hasMore: offset + page.length < matched.length,
  };
}

async function findContactResource(
  client: DavClientOptions,
  id: string,
): Promise<{ readonly href: string; readonly etag?: string; readonly vcard: string }> {
  const books = await listAddressBooks(client);
  const target = id.trim();

  for (const book of books) {
    const queryXml = `<?xml version="1.0" encoding="utf-8"?>
<card:addressbook-query xmlns:d="DAV:" xmlns:card="${CARDDAV_NS}">
  <d:prop>
    <d:getetag/>
    <card:address-data/>
  </d:prop>
  <card:filter>
    <card:prop-filter name="UID">
      <card:text-match collation="i;unicode-casemap" match-type="equals">${escapeXml(target)}</card:text-match>
    </card:prop-filter>
  </card:filter>
</card:addressbook-query>`;
    try {
      const { baseUrl, responses } = await davReport(client, book.href, "1", queryXml);
      for (const resp of responses) {
        if (resp.status < 200 || resp.status >= 300) continue;
        const vcard = findPropText(resp.props, "address-data");
        if (!vcard) continue;
        const etag = findPropText(resp.props, "getetag");
        const href = resolveDavUrl(baseUrl, resp.href);
        return etag !== undefined ? { href, etag, vcard } : { href, vcard };
      }
    } catch (err) {
      if (err instanceof DavHttpError && (err.status === 401 || err.status === 403)) throw err;
    }

    const directHref = `${book.href}${encodeURIComponent(target)}.vcf`;
    try {
      const res = await davRequest(client, { method: "GET", url: directHref });
      return res.etag !== undefined
        ? { href: res.url, etag: res.etag, vcard: res.body }
        : { href: res.url, vcard: res.body };
    } catch (err) {
      if (err instanceof DavHttpError && err.status === 404) continue;
      if (err instanceof DavHttpError && (err.status === 401 || err.status === 403)) throw err;
    }
  }

  throw new DavHttpError(404, CARDDAV_ROOT, `Contact "${id}" not found`);
}

export async function getContact(client: DavClientOptions, input: { readonly id: string }): Promise<ContactRecord> {
  const resource = await findContactResource(client, input.id);
  const parsed = parseVcard(
    resource.vcard,
    resource.etag !== undefined ? { href: resource.href, etag: resource.etag } : { href: resource.href },
  );
  if (!parsed) throw new Error(`Contact "${input.id}" could not be parsed`);
  return parsed;
}

export interface CreateContactInput {
  readonly givenName?: string;
  readonly familyName?: string;
  readonly organization?: string;
  readonly jobTitle?: string;
  readonly birthday?: string;
  readonly note?: string;
  readonly phones?: readonly LabeledValue[];
  readonly emails?: readonly LabeledValue[];
  readonly urls?: readonly LabeledValue[];
}

export async function createContact(
  client: DavClientOptions,
  input: CreateContactInput,
): Promise<{ readonly id: string; readonly href: string; readonly etag?: string }> {
  const books = await listAddressBooks(client);
  const primary = books[0];
  if (!primary) throw new Error("No iCloud address book found");

  const uid = crypto.randomUUID().toUpperCase();
  const vcard = buildVcard({ uid, ...input });
  const href = `${primary.href}${encodeURIComponent(uid)}.vcf`;

  const res = await davRequest(client, {
    method: "PUT",
    url: href,
    contentType: "text/vcard; charset=utf-8",
    body: vcard,
    extraHeaders: { "If-None-Match": "*" },
  });

  return {
    id: uid,
    href: res.url,
    ...(res.etag !== undefined ? { etag: res.etag } : {}),
  };
}

export interface UpdateContactInput extends CreateContactInput {
  readonly id: string;
}

export async function updateContact(
  client: DavClientOptions,
  input: UpdateContactInput,
): Promise<{ readonly id: string; readonly href: string; readonly etag?: string }> {
  const resource = await findContactResource(client, input.id);
  const updatedVcard = patchVcard(resource.vcard, {
    ...(input.givenName !== undefined ? { givenName: input.givenName } : {}),
    ...(input.familyName !== undefined ? { familyName: input.familyName } : {}),
    ...(input.organization !== undefined ? { organization: input.organization } : {}),
    ...(input.jobTitle !== undefined ? { jobTitle: input.jobTitle } : {}),
    ...(input.birthday !== undefined ? { birthday: input.birthday } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.phones !== undefined ? { phones: input.phones } : {}),
    ...(input.emails !== undefined ? { emails: input.emails } : {}),
    ...(input.urls !== undefined ? { urls: input.urls } : {}),
  });

  const res = await davRequest(client, {
    method: "PUT",
    url: resource.href,
    contentType: "text/vcard; charset=utf-8",
    body: updatedVcard,
    ...(resource.etag !== undefined ? { extraHeaders: { "If-Match": formatIfMatch(resource.etag) } } : {}),
  });

  return {
    id: input.id,
    href: res.url,
    ...(res.etag !== undefined ? { etag: res.etag } : {}),
  };
}

export async function deleteContact(
  client: DavClientOptions,
  input: { readonly id: string },
): Promise<{ readonly deleted: true; readonly id: string; readonly href: string }> {
  const resource = await findContactResource(client, input.id);
  await davRequest(client, {
    method: "DELETE",
    url: resource.href,
    ...(resource.etag !== undefined ? { extraHeaders: { "If-Match": formatIfMatch(resource.etag) } } : {}),
  });

  return { deleted: true, id: input.id, href: resource.href };
}
