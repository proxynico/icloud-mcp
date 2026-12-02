export interface CalendarAttendee {
  readonly email: string;
  readonly name?: string;
  readonly status?: string;
  readonly role?: string;
}

export interface CalendarEvent {
  readonly uid: string;
  readonly calendarId: string;
  readonly calendarName: string;
  readonly href: string;
  readonly etag?: string;
  readonly summary: string;
  readonly start: string;
  readonly end?: string;
  readonly allDay: boolean;
  readonly location?: string;
  readonly description?: string;
  readonly status?: string;
  readonly url?: string;
  readonly recurrenceId?: string;
  readonly rrule?: string;
  readonly organizer?: CalendarAttendee;
  readonly attendees: readonly CalendarAttendee[];
}

export interface RawIcsProperty {
  readonly name: string;
  readonly params: Readonly<Record<string, string>>;
  readonly value: string;
}

export function unfoldLines(raw: string): readonly string[] {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n")
    .filter((line) => line.length > 0);
}

export function unescapeIcsText(value: string): string {
  return value
    .replace(/\\[nN]/g, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

export function foldIcsLine(line: string): string {
  if (line.length <= 75) return line;
  const parts: string[] = [];
  let cursor = 0;
  let limit = 75;
  while (cursor < line.length) {
    parts.push(line.slice(cursor, cursor + limit));
    cursor += limit;
    limit = 74;
  }
  return parts.join("\r\n ");
}

export function parsePropertyLine(line: string): RawIcsProperty | undefined {
  let inQuotes = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\"") inQuotes = !inQuotes;
    else if (ch === ":" && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx === -1) return undefined;

  const head = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const segments: string[] = [];
  let segStart = 0;
  inQuotes = false;
  for (let i = 0; i < head.length; i += 1) {
    const ch = head[i];
    if (ch === "\"") inQuotes = !inQuotes;
    else if (ch === ";" && !inQuotes) {
      segments.push(head.slice(segStart, i));
      segStart = i + 1;
    }
  }
  segments.push(head.slice(segStart));

  const name = (segments[0] ?? "").trim().toUpperCase();
  if (!name) return undefined;

  const params: Record<string, string> = {};
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i] ?? "";
    const eq = seg.indexOf("=");
    if (eq === -1) continue;
    const key = seg.slice(0, eq).trim().toUpperCase();
    let val = seg.slice(eq + 1).trim();
    if (val.startsWith("\"") && val.endsWith("\"") && val.length >= 2) {
      val = val.slice(1, -1);
    }
    if (key) params[key] = val;
  }

  return { name, params, value };
}

export function parseIcsDate(
  value: string,
  params: Readonly<Record<string, string>>,
): { readonly iso: string; readonly allDay: boolean } {
  const clean = value.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(clean);
  if (dateOnly || params["VALUE"]?.toUpperCase() === "DATE") {
    if (dateOnly) {
      return { iso: `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`, allDay: true };
    }
    return { iso: clean, allDay: true };
  }

  const dateTime = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(clean);
  if (!dateTime) return { iso: clean, allDay: false };

  const base = `${dateTime[1]}-${dateTime[2]}-${dateTime[3]}T${dateTime[4]}:${dateTime[5]}:${dateTime[6]}`;
  if (dateTime[7] === "Z") return { iso: `${base}Z`, allDay: false };
  const tzid = params["TZID"];
  return { iso: tzid ? `${base}[${tzid}]` : base, allDay: false };
}

export function toCalDavUtcRangeStamp(input: string, boundary: "start" | "end"): string {
  const trimmed = input.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const suffix = boundary === "start" ? "T000000Z" : "T235959Z";
    return `${dateOnly[1]}${dateOnly[2]}${dateOnly[3]}${suffix}`;
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ISO date/time: "${input}"`);
  }
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${parsed.getUTCFullYear()}${pad(parsed.getUTCMonth() + 1)}${pad(parsed.getUTCDate())}` +
    `T${pad(parsed.getUTCHours())}${pad(parsed.getUTCMinutes())}${pad(parsed.getUTCSeconds())}Z`
  );
}

export function formatIcsDateLine(
  propName: "DTSTART" | "DTEND",
  input: string,
  allDay: boolean,
  timeZone?: string,
): string {
  const trimmed = input.trim();
  if (allDay) {
    const dateMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
    if (!dateMatch) throw new Error(`All-day ${propName} must be YYYY-MM-DD, got "${input}"`);
    return `${propName};VALUE=DATE:${dateMatch[1]}${dateMatch[2]}${dateMatch[3]}`;
  }

  const localMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (localMatch && timeZone) {
    const sec = localMatch[6] ?? "00";
    return `${propName};TZID=${timeZone}:${localMatch[1]}${localMatch[2]}${localMatch[3]}T${localMatch[4]}${localMatch[5]}${sec}`;
  }

  return `${propName}:${toCalDavUtcRangeStamp(trimmed, "start")}`;
}

function parseAttendee(prop: RawIcsProperty): CalendarAttendee {
  const email = prop.value.replace(/^mailto:/i, "").trim();
  const attendee: {
    email: string;
    name?: string;
    status?: string;
    role?: string;
  } = { email };
  if (prop.params["CN"]) attendee.name = prop.params["CN"];
  if (prop.params["PARTSTAT"]) attendee.status = prop.params["PARTSTAT"];
  if (prop.params["ROLE"]) attendee.role = prop.params["ROLE"];
  return attendee;
}

export function parseIcsEvents(
  ics: string,
  context: {
    readonly calendarId: string;
    readonly calendarName: string;
    readonly href: string;
    readonly etag?: string;
  },
): readonly CalendarEvent[] {
  const lines = unfoldLines(ics);
  const events: CalendarEvent[] = [];
  let inEvent = false;
  let inAlarm = false;
  let props: RawIcsProperty[] = [];

  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === "BEGIN:VEVENT") {
      inEvent = true;
      inAlarm = false;
      props = [];
      continue;
    }
    if (upper === "END:VEVENT") {
      if (inEvent) {
        const parsed = buildEventFromProps(props, context);
        if (parsed) events.push(parsed);
      }
      inEvent = false;
      inAlarm = false;
      props = [];
      continue;
    }
    if (!inEvent) continue;
    if (upper === "BEGIN:VALARM") {
      inAlarm = true;
      continue;
    }
    if (upper === "END:VALARM") {
      inAlarm = false;
      continue;
    }
    if (inAlarm) continue;

    const prop = parsePropertyLine(line);
    if (prop) props.push(prop);
  }

  return events;
}

function buildEventFromProps(
  props: readonly RawIcsProperty[],
  context: {
    readonly calendarId: string;
    readonly calendarName: string;
    readonly href: string;
    readonly etag?: string;
  },
): CalendarEvent | undefined {
  let uid = "";
  let summary = "";
  let start = "";
  let end: string | undefined;
  let allDay = false;
  let location: string | undefined;
  let description: string | undefined;
  let status: string | undefined;
  let url: string | undefined;
  let recurrenceId: string | undefined;
  let rrule: string | undefined;
  let organizer: CalendarAttendee | undefined;
  const attendees: CalendarAttendee[] = [];

  for (const prop of props) {
    switch (prop.name) {
      case "UID":
        uid = prop.value.trim();
        break;
      case "SUMMARY":
        summary = unescapeIcsText(prop.value);
        break;
      case "DTSTART": {
        const parsed = parseIcsDate(prop.value, prop.params);
        start = parsed.iso;
        allDay = parsed.allDay;
        break;
      }
      case "DTEND": {
        const parsed = parseIcsDate(prop.value, prop.params);
        end = parsed.iso;
        break;
      }
      case "LOCATION":
        location = unescapeIcsText(prop.value);
        break;
      case "DESCRIPTION":
        description = unescapeIcsText(prop.value);
        break;
      case "STATUS":
        status = prop.value.trim();
        break;
      case "URL":
        url = prop.value.trim();
        break;
      case "RECURRENCE-ID":
        recurrenceId = parseIcsDate(prop.value, prop.params).iso;
        break;
      case "RRULE":
        rrule = prop.value.trim();
        break;
      case "ORGANIZER":
        organizer = parseAttendee(prop);
        break;
      case "ATTENDEE":
        attendees.push(parseAttendee(prop));
        break;
      default:
        break;
    }
  }

  if (!uid && !summary && !start) return undefined;

  return {
    uid,
    calendarId: context.calendarId,
    calendarName: context.calendarName,
    href: context.href,
    ...(context.etag !== undefined ? { etag: context.etag } : {}),
    summary,
    start,
    ...(end !== undefined ? { end } : {}),
    allDay,
    ...(location !== undefined ? { location } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(recurrenceId !== undefined ? { recurrenceId } : {}),
    ...(rrule !== undefined ? { rrule } : {}),
    ...(organizer !== undefined ? { organizer } : {}),
    attendees,
  };
}

export interface CreateIcsEventInput {
  readonly uid: string;
  readonly summary: string;
  readonly start: string;
  readonly end?: string | undefined;
  readonly allDay: boolean;
  readonly timeZone?: string | undefined;
  readonly location?: string | undefined;
  readonly description?: string | undefined;
  readonly url?: string | undefined;
  readonly now?: Date | undefined;
}

export function buildIcsEvent(input: CreateIcsEventInput): string {
  const stamp = toCalDavUtcRangeStamp((input.now ?? new Date()).toISOString(), "start");
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//proxynico//icloud-mcp//EN",
    "BEGIN:VEVENT",
    `UID:${input.uid}`,
    `DTSTAMP:${stamp}`,
    formatIcsDateLine("DTSTART", input.start, input.allDay, input.timeZone),
  ];

  if (input.end !== undefined) {
    lines.push(formatIcsDateLine("DTEND", input.end, input.allDay, input.timeZone));
  }
  lines.push(`SUMMARY:${escapeIcsText(input.summary)}`);
  if (input.location !== undefined && input.location.length > 0) {
    lines.push(`LOCATION:${escapeIcsText(input.location)}`);
  }
  if (input.description !== undefined && input.description.length > 0) {
    lines.push(`DESCRIPTION:${escapeIcsText(input.description)}`);
  }
  if (input.url !== undefined && input.url.length > 0) {
    lines.push(`URL:${input.url.trim()}`);
  }
  lines.push("END:VEVENT", "END:VCALENDAR");
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

export interface PatchIcsEventInput {
  readonly summary?: string | undefined;
  readonly start?: string | undefined;
  readonly end?: string | undefined;
  readonly allDay?: boolean | undefined;
  readonly timeZone?: string | undefined;
  readonly location?: string | undefined;
  readonly description?: string | undefined;
  readonly status?: string | undefined;
  readonly url?: string | undefined;
  readonly now?: Date | undefined;
}

export function patchIcsEvent(existingIcs: string, patch: PatchIcsEventInput): string {
  const lines = unfoldLines(existingIcs);
  const startIdx = lines.findIndex((line) => line.toUpperCase() === "BEGIN:VEVENT");
  const endIdx = lines.findIndex((line, i) => i > startIdx && line.toUpperCase() === "END:VEVENT");
  if (startIdx === -1 || endIdx === -1) {
    throw new Error("Calendar resource does not contain a VEVENT block");
  }

  const eventLines = lines.slice(startIdx + 1, endIdx);
  const existingDtStart = eventLines.map(parsePropertyLine).find((p) => p?.name === "DTSTART");
  const effectiveAllDay =
    patch.allDay ?? (existingDtStart ? parseIcsDate(existingDtStart.value, existingDtStart.params).allDay : false);

  const replacements = new Map<string, string | null>();
  replacements.set("DTSTAMP", `DTSTAMP:${toCalDavUtcRangeStamp((patch.now ?? new Date()).toISOString(), "start")}`);
  if (patch.summary !== undefined) replacements.set("SUMMARY", `SUMMARY:${escapeIcsText(patch.summary)}`);
  if (patch.start !== undefined) {
    replacements.set("DTSTART", formatIcsDateLine("DTSTART", patch.start, effectiveAllDay, patch.timeZone));
  }
  if (patch.end !== undefined) {
    replacements.set("DTEND", formatIcsDateLine("DTEND", patch.end, effectiveAllDay, patch.timeZone));
  }
  if (patch.location !== undefined) {
    replacements.set("LOCATION", patch.location.length > 0 ? `LOCATION:${escapeIcsText(patch.location)}` : null);
  }
  if (patch.description !== undefined) {
    replacements.set(
      "DESCRIPTION",
      patch.description.length > 0 ? `DESCRIPTION:${escapeIcsText(patch.description)}` : null,
    );
  }
  if (patch.status !== undefined) {
    replacements.set("STATUS", patch.status.length > 0 ? `STATUS:${patch.status.trim().toUpperCase()}` : null);
  }
  if (patch.url !== undefined) {
    replacements.set("URL", patch.url.length > 0 ? `URL:${patch.url.trim()}` : null);
  }

  const written = new Set<string>();
  const updatedEventLines: string[] = [];
  let inAlarm = false;

  for (const line of eventLines) {
    const upper = line.toUpperCase();
    if (upper === "BEGIN:VALARM") inAlarm = true;
    if (upper === "END:VALARM") {
      inAlarm = false;
      updatedEventLines.push(line);
      continue;
    }
    if (inAlarm) {
      updatedEventLines.push(line);
      continue;
    }

    const prop = parsePropertyLine(line);
    if (prop && replacements.has(prop.name)) {
      if (!written.has(prop.name)) {
        const nextLine = replacements.get(prop.name);
        if (nextLine !== null && nextLine !== undefined) updatedEventLines.push(nextLine);
        written.add(prop.name);
      }
      continue;
    }
    updatedEventLines.push(line);
  }

  for (const [key, nextLine] of replacements) {
    if (!written.has(key) && nextLine !== null) {
      updatedEventLines.push(nextLine);
    }
  }

  const allLines = [...lines.slice(0, startIdx + 1), ...updatedEventLines, ...lines.slice(endIdx)];
  return `${allLines.map(foldIcsLine).join("\r\n")}\r\n`;
}
