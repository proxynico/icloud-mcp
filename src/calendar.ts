import {
  CALDAV_ROOT,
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
  buildIcsEvent,
  parseIcsEvents,
  patchIcsEvent,
  toCalDavUtcRangeStamp,
  type CalendarEvent,
} from "./ics.ts";
import { escapeXml, findChild, findChildren, findProp, findPropText } from "./xml.ts";

const CALDAV_NS = "urn:ietf:params:xml:ns:caldav";

export interface CalendarInfo {
  readonly id: string;
  readonly name: string;
  readonly href: string;
  readonly color?: string;
  readonly description?: string;
  readonly ctag?: string;
}

const LIST_CALENDARS_PROPFIND = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="${CALDAV_NS}" xmlns:cs="http://calendarserver.org/ns/" xmlns:a="http://apple.com/ns/ical/">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
    <c:supported-calendar-component-set/>
    <c:calendar-description/>
    <a:calendar-color/>
    <cs:getctag/>
  </d:prop>
</d:propfind>`;

function lastPathSegment(urlOrPath: string): string {
  const clean = urlOrPath.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx === -1 ? clean : clean.slice(idx + 1);
}

function normalizeCollectionUrl(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

export async function listCalendars(client: DavClientOptions): Promise<readonly CalendarInfo[]> {
  const { homeSetUrl } = await discoverHomeSetUrl(client, CALDAV_ROOT, "calendar-home-set", CALDAV_NS);
  const { baseUrl, responses } = await davPropfind(client, homeSetUrl, "1", LIST_CALENDARS_PROPFIND);

  const calendars: CalendarInfo[] = [];
  for (const resp of responses) {
    if (resp.status < 200 || resp.status >= 300) continue;
    const resourceType = findProp(resp.props, "resourcetype");
    if (!resourceType || !findChild(resourceType, "calendar")) continue;
    if (findChild(resourceType, "schedule-inbox") || findChild(resourceType, "schedule-outbox")) continue;

    const compSet = findProp(resp.props, "supported-calendar-component-set");
    if (compSet) {
      const comps = findChildren(compSet, "comp").map((c) => (c.attrs["name"] ?? "").toUpperCase());
      if (comps.length > 0 && !comps.includes("VEVENT")) continue;
    }

    const href = normalizeCollectionUrl(resolveDavUrl(baseUrl, resp.href));
    const id = decodeURIComponent(lastPathSegment(href));
    const name = findPropText(resp.props, "displayname") ?? id;
    const color = findPropText(resp.props, "calendar-color");
    const description = findPropText(resp.props, "calendar-description");
    const ctag = findPropText(resp.props, "getctag");

    calendars.push({
      id,
      name,
      href,
      ...(color !== undefined ? { color } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(ctag !== undefined ? { ctag } : {}),
    });
  }

  return calendars.sort((a, b) => a.name.localeCompare(b.name));
}

export function matchCalendar(calendars: readonly CalendarInfo[], selector: string): CalendarInfo | undefined {
  const target = selector.trim().toLowerCase();
  return (
    calendars.find((c) => c.id.toLowerCase() === target) ??
    calendars.find((c) => c.name.toLowerCase() === target) ??
    calendars.find((c) => c.href.toLowerCase() === target)
  );
}

export interface GetEventsInput {
  readonly from: string;
  readonly to: string;
  readonly calendarId?: string;
  readonly query?: string;
}

function buildCalendarQueryXml(startStamp: string, endStamp: string, expand: boolean): string {
  const expandTag = expand ? `<c:expand start="${startStamp}" end="${endStamp}"/>` : "";
  return `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="${CALDAV_NS}">
  <d:prop>
    <d:getetag/>
    <c:calendar-data>${expandTag}</c:calendar-data>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${startStamp}" end="${endStamp}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;
}

function eventMatchesQuery(event: CalendarEvent, query: string): boolean {
  const words = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return true;
  const haystack = [
    event.summary,
    event.location ?? "",
    event.description ?? "",
    event.calendarName,
    ...event.attendees.flatMap((a) => [a.name ?? "", a.email]),
  ]
    .join(" ")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

export async function getEvents(client: DavClientOptions, input: GetEventsInput): Promise<readonly CalendarEvent[]> {
  const startStamp = toCalDavUtcRangeStamp(input.from, "start");
  const endStamp = toCalDavUtcRangeStamp(input.to, "end");
  if (startStamp > endStamp) {
    throw new Error(`"from" (${input.from}) must not be after "to" (${input.to})`);
  }

  const allCalendars = await listCalendars(client);
  let targetCalendars: readonly CalendarInfo[] = allCalendars;
  if (input.calendarId !== undefined && input.calendarId.trim().length > 0) {
    const matched = matchCalendar(allCalendars, input.calendarId);
    if (!matched) {
      const names = allCalendars.map((c) => `${c.name} (${c.id})`).join(", ");
      throw new Error(`Calendar "${input.calendarId}" not found. Available: ${names}`);
    }
    targetCalendars = [matched];
  }

  const reportXml = buildCalendarQueryXml(startStamp, endStamp, true);
  const perCalendar = await Promise.all(
    targetCalendars.map(async (cal) => {
      const { baseUrl, responses } = await davReport(client, cal.href, "1", reportXml);
      const events: CalendarEvent[] = [];
      for (const resp of responses) {
        if (resp.status < 200 || resp.status >= 300) continue;
        const ics = findPropText(resp.props, "calendar-data");
        if (!ics) continue;
        const etag = findPropText(resp.props, "getetag");
        const href = resolveDavUrl(baseUrl, resp.href);
        const parsed = parseIcsEvents(ics, {
          calendarId: cal.id,
          calendarName: cal.name,
          href,
          ...(etag !== undefined ? { etag } : {}),
        });
        events.push(...parsed);
      }
      return events;
    }),
  );

  let results = perCalendar.flat();
  if (input.query !== undefined && input.query.trim().length > 0) {
    results = results.filter((event) => eventMatchesQuery(event, input.query ?? ""));
  }

  return results.sort((a, b) => a.start.localeCompare(b.start) || a.summary.localeCompare(b.summary));
}

async function findEventResource(
  client: DavClientOptions,
  calendar: CalendarInfo,
  uid: string,
): Promise<{ readonly href: string; readonly etag?: string; readonly ics: string }> {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="${CALDAV_NS}">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:prop-filter name="UID">
          <c:text-match collation="i;octet">${escapeXml(uid)}</c:text-match>
        </c:prop-filter>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  const { baseUrl, responses } = await davReport(client, calendar.href, "1", xml);
  for (const resp of responses) {
    if (resp.status < 200 || resp.status >= 300) continue;
    const ics = findPropText(resp.props, "calendar-data");
    if (!ics) continue;
    const etag = findPropText(resp.props, "getetag");
    const href = resolveDavUrl(baseUrl, resp.href);
    return etag !== undefined ? { href, etag, ics } : { href, ics };
  }

  throw new DavHttpError(404, calendar.href, `Event with UID "${uid}" not found in "${calendar.name}"`);
}

export async function getEvent(
  client: DavClientOptions,
  input: { readonly calendarId: string; readonly uid: string },
): Promise<CalendarEvent> {
  const calendars = await listCalendars(client);
  const calendar = matchCalendar(calendars, input.calendarId);
  if (!calendar) throw new Error(`Calendar "${input.calendarId}" not found`);

  const resource = await findEventResource(client, calendar, input.uid);
  const parsed = parseIcsEvents(resource.ics, {
    calendarId: calendar.id,
    calendarName: calendar.name,
    href: resource.href,
    ...(resource.etag !== undefined ? { etag: resource.etag } : {}),
  });
  const first = parsed[0];
  if (!first) throw new Error(`Event "${input.uid}" could not be parsed`);
  return first;
}

export interface CreateEventInput {
  readonly calendarId: string;
  readonly summary: string;
  readonly start: string;
  readonly end?: string;
  readonly allDay?: boolean;
  readonly timeZone?: string;
  readonly location?: string;
  readonly description?: string;
  readonly url?: string;
}

export async function createEvent(
  client: DavClientOptions,
  input: CreateEventInput,
): Promise<{ readonly uid: string; readonly href: string; readonly calendarId: string; readonly calendarName: string; readonly etag?: string }> {
  const calendars = await listCalendars(client);
  const calendar = matchCalendar(calendars, input.calendarId);
  if (!calendar) {
    const names = calendars.map((c) => `${c.name} (${c.id})`).join(", ");
    throw new Error(`Calendar "${input.calendarId}" not found. Available: ${names}`);
  }

  const uid = crypto.randomUUID().toUpperCase();
  const ics = buildIcsEvent({
    uid,
    summary: input.summary,
    start: input.start,
    ...(input.end !== undefined ? { end: input.end } : {}),
    allDay: input.allDay ?? false,
    ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
    ...(input.location !== undefined ? { location: input.location } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.url !== undefined ? { url: input.url } : {}),
  });

  const href = `${calendar.href}${encodeURIComponent(uid)}.ics`;
  const res = await davRequest(client, {
    method: "PUT",
    url: href,
    contentType: "text/calendar; charset=utf-8",
    body: ics,
    extraHeaders: { "If-None-Match": "*" },
  });

  return {
    uid,
    href: res.url,
    calendarId: calendar.id,
    calendarName: calendar.name,
    ...(res.etag !== undefined ? { etag: res.etag } : {}),
  };
}

export interface UpdateEventInput {
  readonly calendarId: string;
  readonly uid: string;
  readonly summary?: string;
  readonly start?: string;
  readonly end?: string;
  readonly allDay?: boolean;
  readonly timeZone?: string;
  readonly location?: string;
  readonly description?: string;
  readonly status?: string;
  readonly url?: string;
}

export async function updateEvent(
  client: DavClientOptions,
  input: UpdateEventInput,
): Promise<{ readonly uid: string; readonly href: string; readonly calendarId: string; readonly etag?: string }> {
  const calendars = await listCalendars(client);
  const calendar = matchCalendar(calendars, input.calendarId);
  if (!calendar) throw new Error(`Calendar "${input.calendarId}" not found`);

  const resource = await findEventResource(client, calendar, input.uid);
  const updatedIcs = patchIcsEvent(resource.ics, {
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.start !== undefined ? { start: input.start } : {}),
    ...(input.end !== undefined ? { end: input.end } : {}),
    ...(input.allDay !== undefined ? { allDay: input.allDay } : {}),
    ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
    ...(input.location !== undefined ? { location: input.location } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.url !== undefined ? { url: input.url } : {}),
  });

  const res = await davRequest(client, {
    method: "PUT",
    url: resource.href,
    contentType: "text/calendar; charset=utf-8",
    body: updatedIcs,
    ...(resource.etag !== undefined ? { extraHeaders: { "If-Match": formatIfMatch(resource.etag) } } : {}),
  });

  return {
    uid: input.uid,
    href: res.url,
    calendarId: calendar.id,
    ...(res.etag !== undefined ? { etag: res.etag } : {}),
  };
}

export async function deleteEvent(
  client: DavClientOptions,
  input: { readonly calendarId: string; readonly uid: string },
): Promise<{ readonly deleted: true; readonly uid: string; readonly href: string }> {
  const calendars = await listCalendars(client);
  const calendar = matchCalendar(calendars, input.calendarId);
  if (!calendar) throw new Error(`Calendar "${input.calendarId}" not found`);

  const resource = await findEventResource(client, calendar, input.uid);
  await davRequest(client, {
    method: "DELETE",
    url: resource.href,
    ...(resource.etag !== undefined ? { extraHeaders: { "If-Match": formatIfMatch(resource.etag) } } : {}),
  });

  return { deleted: true, uid: input.uid, href: resource.href };
}
