import { describe, expect, test } from "bun:test";
import { DavHttpError, davRequest, formatIfMatch, isAllowedIcloudHost, resolveDavUrl, type DavClientOptions, type DavFetch } from "../src/dav.ts";
import { createEvent, deleteEvent, getEvent, getEvents, listCalendars, updateEvent } from "../src/calendar.ts";
import { createContact, deleteContact, getContact, listContacts, updateContact } from "../src/contacts.ts";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

function makeResponse(
  status: number,
  body: string,
  headers: Record<string, string> = {},
  statusText = "OK",
) {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
    text: async () => body,
  };
}

function createFakeIcloudClient(options: { forceMultigetFallback?: boolean } = {}) {
  const requests: RecordedRequest[] = [];
  const events = new Map<string, { etag: string; ics: string }>();
  const contacts = new Map<string, { etag: string; vcard: string }>();
  let version = 1;

  events.set("/100/calendars/nico/EVT-EXISTING.ics", {
    etag: "\"e-1\"",
    ics: [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:EVT-EXISTING",
      "DTSTART;VALUE=DATE:20261205",
      "DTEND;VALUE=DATE:20261207",
      "SUMMARY:Shenzhen Trip",
      "LOCATION:Shenzhen",
      "ATTENDEE;CN=\"Priya\":mailto:priya@example.com",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n"),
  });

  contacts.set("/100/carddavhome/card/CARD-1.vcf", {
    etag: "\"c-1\"",
    vcard: [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "UID:CARD-1",
      "N:Chen;Wei;;;",
      "FN:Wei Chen",
      "ORG:Harbourline;",
      "TEL;TYPE=CELL:+852 9123 4567",
      "EMAIL;TYPE=INTERNET,WORK:wei@harbourline.example",
      "END:VCARD",
    ].join("\r\n"),
  });

  contacts.set("/100/carddavhome/card/CARD-2.vcf", {
    etag: "\"c-2\"",
    vcard: [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "UID:CARD-2",
      "N:Adler;Anna;;;",
      "FN:Anna Adler",
      "ORG:Wei Partners;",
      "TEL;TYPE=WORK:+1 415 555 0199",
      "END:VCARD",
    ].join("\r\n"),
  });

  const fetch: DavFetch = async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (typeof v === "string") headers[k] = v;
      }
    }
    requests.push({ method, url, headers, body });

    const parsed = new URL(url);

    // Simulate Apple shard redirect from root hosts
    if (parsed.hostname === "caldav.icloud.com") {
      return makeResponse(301, "", { location: `https://p42-caldav.icloud.com${parsed.pathname}` }, "Moved");
    }
    if (parsed.hostname === "contacts.icloud.com") {
      return makeResponse(302, "", { location: `https://p42-contacts.icloud.com${parsed.pathname}` }, "Found");
    }

    // CalDAV discovery
    if (parsed.hostname === "p42-caldav.icloud.com" && method === "PROPFIND" && parsed.pathname === "/") {
      return makeResponse(
        207,
        `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/100/principal/</d:href></d:current-user-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
      );
    }
    if (parsed.hostname === "p42-caldav.icloud.com" && method === "PROPFIND" && parsed.pathname === "/100/principal/") {
      return makeResponse(
        207,
        `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/100/principal/</d:href><d:propstat><d:prop><c:calendar-home-set><d:href>https://p42-caldav.icloud.com/100/calendars/</d:href></c:calendar-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
      );
    }
    if (parsed.hostname === "p42-caldav.icloud.com" && method === "PROPFIND" && parsed.pathname === "/100/calendars/") {
      return makeResponse(
        207,
        `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/">
          <d:response><d:href>/100/calendars/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
          <d:response><d:href>/100/calendars/nico/</d:href><d:propstat><d:prop><d:displayname>Nico</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set><a:calendar-color>#83D754</a:calendar-color></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
          <d:response><d:href>/100/calendars/mw/</d:href><d:propstat><d:prop><d:displayname>MW.</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
          <d:response><d:href>/100/calendars/tasks/</d:href><d:propstat><d:prop><d:displayname>Reminders</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
          <d:response><d:href>/100/calendars/inbox/</d:href><d:propstat><d:prop><d:displayname>Inbox</d:displayname><d:resourcetype><d:collection/><c:calendar/><c:schedule-inbox/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
        </d:multistatus>`,
      );
    }

    // CalDAV REPORT
    if (parsed.hostname === "p42-caldav.icloud.com" && method === "REPORT" && parsed.pathname === "/100/calendars/mw/") {
      return makeResponse(207, `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/100/calendars/mw/EVT-MW.ics</d:href><d:propstat><d:prop><d:getetag>"mw-1"</d:getetag><c:calendar-data><![CDATA[BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:EVT-MW
DTSTART;VALUE=DATE:20261204
DTEND;VALUE=DATE:20261205
SUMMARY:Dinner
END:VEVENT
END:VCALENDAR]]></c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
    }
    if (parsed.hostname === "p42-caldav.icloud.com" && method === "REPORT" && parsed.pathname === "/100/calendars/nico/") {
      const uidMatch = /<c:text-match[^>]*>([^<]+)<\/c:text-match>/.exec(body);
      const rows: string[] = [];
      for (const [href, item] of events) {
        if (uidMatch && !item.ics.includes(`UID:${uidMatch[1]}`)) continue;
        rows.push(
          `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getetag>${item.etag}</d:getetag><c:calendar-data><![CDATA[${item.ics}]]></c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        );
      }
      return makeResponse(207, `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows.join("")}</d:multistatus>`);
    }

    // CalDAV PUT / DELETE
    if (parsed.hostname === "p42-caldav.icloud.com" && method === "PUT") {
      if (headers["If-None-Match"] === "*" && events.has(parsed.pathname)) {
        return makeResponse(412, "", {}, "Precondition Failed");
      }
      const existing = events.get(parsed.pathname);
      if (headers["If-Match"] && existing && headers["If-Match"] !== existing.etag) {
        return makeResponse(412, "", {}, "Precondition Failed");
      }
      version += 1;
      const etag = `"e-${version}"`;
      events.set(parsed.pathname, { etag, ics: body });
      return makeResponse(existing ? 204 : 201, "", { etag });
    }
    if (parsed.hostname === "p42-caldav.icloud.com" && method === "DELETE") {
      events.delete(parsed.pathname);
      return makeResponse(204, "");
    }

    // CardDAV discovery
    if (parsed.hostname === "p42-contacts.icloud.com" && method === "PROPFIND" && parsed.pathname === "/") {
      return makeResponse(
        207,
        `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/100/principal/</d:href></d:current-user-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
      );
    }
    if (parsed.hostname === "p42-contacts.icloud.com" && method === "PROPFIND" && parsed.pathname === "/100/principal/") {
      return makeResponse(
        207,
        `<d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/100/principal/</d:href><d:propstat><d:prop><card:addressbook-home-set><d:href>/100/carddavhome/</d:href></card:addressbook-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
      );
    }
    if (parsed.hostname === "p42-contacts.icloud.com" && method === "PROPFIND" && parsed.pathname === "/100/carddavhome/") {
      return makeResponse(
        207,
        `<d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/100/carddavhome/card/</d:href><d:propstat><d:prop><d:displayname>Contacts</d:displayname><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
      );
    }
    if (parsed.hostname === "p42-contacts.icloud.com" && method === "PROPFIND" && parsed.pathname === "/100/carddavhome/card/") {
      const rows = [
        `<d:response><d:href>/100/carddavhome/card/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        ...[...contacts.entries()].map(
          ([href, item]) =>
            `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getetag>${item.etag}</d:getetag><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        ),
      ];
      return makeResponse(207, `<d:multistatus xmlns:d="DAV:">${rows.join("")}</d:multistatus>`);
    }
    if (parsed.hostname === "p42-contacts.icloud.com" && method === "REPORT" && parsed.pathname === "/100/carddavhome/card/") {
      if (options.forceMultigetFallback && body.includes("addressbook-query") && !body.includes("<card:filter>")) {
        return makeResponse(501, "", {}, "Not Implemented");
      }
      const uidMatch = /<card:text-match[^>]*>([^<]+)<\/card:text-match>/.exec(body);
      const multigetHrefs = [...body.matchAll(/<d:href>([^<]+)<\/d:href>/g)].map((m) => m[1]);
      const rows: string[] = [];
      for (const [href, item] of contacts) {
        if (uidMatch && !item.vcard.includes(`UID:${uidMatch[1]}`)) continue;
        if (multigetHrefs.length > 0 && !multigetHrefs.includes(href)) continue;
        rows.push(
          `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getetag>${item.etag}</d:getetag><card:address-data><![CDATA[${item.vcard}]]></card:address-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        );
      }
      return makeResponse(207, `<d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav">${rows.join("")}</d:multistatus>`);
    }
    if (parsed.hostname === "p42-contacts.icloud.com" && method === "GET") {
      const item = contacts.get(parsed.pathname);
      return item ? makeResponse(200, item.vcard, { etag: item.etag }) : makeResponse(404, "", {}, "Not Found");
    }
    if (parsed.hostname === "p42-contacts.icloud.com" && method === "PUT") {
      version += 1;
      const etag = `"c-${version}"`;
      contacts.set(parsed.pathname, { etag, vcard: body });
      return makeResponse(201, "", { etag });
    }
    if (parsed.hostname === "p42-contacts.icloud.com" && method === "DELETE") {
      contacts.delete(parsed.pathname);
      return makeResponse(204, "");
    }

    return makeResponse(404, "", {}, "Not Found");
  };

  const client: DavClientOptions = {
    fetch,
    authHeaders: { Authorization: "Basic dGVzdDp0ZXN0" },
  };

  return { client, requests, events, contacts };
}

describe("WebDAV host security & redirect handling", () => {
  test("allows *.icloud.com HTTPS only and blocks off-domain or HTTP redirects", async () => {
    expect(isAllowedIcloudHost("https://caldav.icloud.com/")).toBe(true);
    expect(isAllowedIcloudHost("https://p42-caldav.icloud.com/100/calendars/")).toBe(true);
    expect(isAllowedIcloudHost("http://caldav.icloud.com/")).toBe(false);
    expect(isAllowedIcloudHost("https://evil-icloud.com/")).toBe(false);
    expect(isAllowedIcloudHost("https://icloud.com.evil.test/")).toBe(false);
    expect(formatIfMatch("abc")).toBe("\"abc\"");
    expect(formatIfMatch("\"abc\"")).toBe("\"abc\"");
    expect(formatIfMatch("*")).toBe("*");
    expect(() => resolveDavUrl("https://caldav.icloud.com/", "https://evil.test/steal")).toThrow(DavHttpError);

    const evilRedirectFetch: DavFetch = async () =>
      makeResponse(302, "", { location: "https://attacker.example/steal" }, "Found");
    await expect(
      davRequest(
        { fetch: evilRedirectFetch, authHeaders: { Authorization: "Basic secret" } },
        { method: "PROPFIND", url: "https://caldav.icloud.com/" },
      ),
    ).rejects.toThrow("Refused URL outside *.icloud.com");

    const authFailFetch: DavFetch = async () => makeResponse(401, "", {}, "Unauthorized");
    await expect(
      davRequest(
        { fetch: authFailFetch, authHeaders: { Authorization: "Basic bad" } },
        { method: "PROPFIND", url: "https://caldav.icloud.com/" },
      ),
    ).rejects.toThrow("Authentication rejected by iCloud");
  });
});

describe("End-to-end iCloud Calendar flows", () => {
  test("discovers calendars (filtering VTODO/inbox), lists/filters events, and runs create -> get -> update -> delete", async () => {
    const { client, requests } = createFakeIcloudClient();

    const calendars = await listCalendars(client);
    expect(calendars).toHaveLength(2);
    expect(calendars[0]?.name).toBe("MW.");
    expect(calendars[1]?.name).toBe("Nico");
    expect(calendars[1]?.color).toBe("#83D754");
    expect(requests.some((r) => r.url.startsWith("https://p42-caldav.icloud.com/"))).toBe(true);

    const allListed = await getEvents(client, { from: "2026-12-01", to: "2026-12-31" });
    expect(allListed).toHaveLength(2);
    expect(allListed[0]?.summary).toBe("Dinner");
    expect(allListed[1]?.summary).toBe("Shenzhen Trip");

    const listed = await getEvents(client, { from: "2026-12-01", to: "2026-12-31", calendarId: "Nico", query: "shenzhen" });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.summary).toBe("Shenzhen Trip");

    const byHref = await getEvents(client, {
      from: "2026-12-01",
      to: "2026-12-31",
      calendarId: "https://p42-caldav.icloud.com/100/calendars/nico/",
    });
    expect(byHref).toHaveLength(1);

    await expect(getEvents(client, { from: "2026-12-31", to: "2026-12-01" })).rejects.toThrow("must not be after");
    await expect(getEvents(client, { from: "2026-12-01", to: "2026-12-31", calendarId: "Missing" })).rejects.toThrow("not found");

    const created = await createEvent(client, {
      calendarId: "Nico",
      summary: "Flight HKG -> NRT",
      start: "2026-12-10T09:00:00",
      end: "2026-12-10T14:00:00",
      timeZone: "Asia/Hong_Kong",
      location: "HKG Terminal 1",
    });
    expect(created.calendarName).toBe("Nico");
    expect(created.etag).toBeDefined();

    const fetched = await getEvent(client, { calendarId: "Nico", uid: created.uid });
    expect(fetched.summary).toBe("Flight HKG -> NRT");
    expect(fetched.location).toBe("HKG Terminal 1");

    const updated = await updateEvent(client, {
      calendarId: "Nico",
      uid: created.uid,
      summary: "Flight HKG -> NRT (CX504)",
      location: "Gate 24",
    });
    expect(updated.etag).not.toBe(created.etag);

    const refetched = await getEvent(client, { calendarId: "Nico", uid: created.uid });
    expect(refetched.summary).toBe("Flight HKG -> NRT (CX504)");
    expect(refetched.location).toBe("Gate 24");

    const deleted = await deleteEvent(client, { calendarId: "Nico", uid: created.uid });
    expect(deleted.deleted).toBe(true);
    await expect(getEvent(client, { calendarId: "Nico", uid: created.uid })).rejects.toThrow("not found");
  });
});

describe("End-to-end iCloud Contacts flows", () => {
  test("searches with name-first ranking, falls back to multiget, and runs create -> get -> update -> delete", async () => {
    const { client } = createFakeIcloudClient();

    // "wei" matches Wei Chen by name AND Anna Adler by org ("Wei Partners") -> Wei Chen must come first
    const search = await listContacts(client, { query: "wei" });
    expect(search.total).toBe(2);
    expect(search.contacts[0]?.name).toBe("Wei Chen");
    expect(search.contacts[1]?.name).toBe("Anna Adler");

    // Pagination check
    const page1 = await listContacts(client, { limit: 1, offset: 0 });
    expect(page1.contacts).toHaveLength(1);
    expect(page1.hasMore).toBe(true);

    // Fallback to PROPFIND + addressbook-multiget when bare addressbook-query returns 501
    const fallback = createFakeIcloudClient({ forceMultigetFallback: true });
    const allViaMultiget = await listContacts(fallback.client, {});
    expect(allViaMultiget.total).toBe(2);

    // Full CRUD lifecycle
    const created = await createContact(client, {
      givenName: "Priya",
      familyName: "Shah",
      organization: "Harbourline",
      phones: [{ label: "mobile", value: "+852 5550 1234" }],
      emails: [{ label: "work", value: "priya@harbourline.example" }],
    });

    const fetched = await getContact(client, { id: created.id });
    expect(fetched.name).toBe("Priya Shah");
    expect(fetched.emails[0]?.value).toBe("priya@harbourline.example");

    await updateContact(client, {
      id: created.id,
      jobTitle: "Head of Procurement",
    });
    const refetched = await getContact(client, { id: created.id });
    expect(refetched.jobTitle).toBe("Head of Procurement");
    expect(refetched.organization).toBe("Harbourline");

    const deleted = await deleteContact(client, { id: created.id });
    expect(deleted.deleted).toBe(true);
    await expect(getContact(client, { id: created.id })).rejects.toThrow("not found");
  });
});
