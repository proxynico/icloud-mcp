import { describe, expect, test } from "bun:test";
import { escapeXml, decodeXmlEntities, findChild, findDescendant, parseMultistatus, parseXml } from "../src/xml.ts";
import {
  buildIcsEvent,
  escapeIcsText,
  foldIcsLine,
  parseIcsDate,
  parseIcsEvents,
  parsePropertyLine,
  patchIcsEvent,
  toCalDavUtcRangeStamp,
  unescapeIcsText,
  unfoldLines,
} from "../src/ics.ts";
import { buildVcard, matchesContactQuery, parseVcard, patchVcard } from "../src/vcard.ts";

describe("XML & WebDAV multistatus parser", () => {
  test("parses namespace-prefixed WebDAV XML, attributes, entities, comments, and CDATA", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <!-- Apple shard response -->
    <D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/">
      <D:response>
        <D:href>/12345/calendars/nico/</D:href>
        <D:propstat>
          <D:prop>
            <D:displayname>Nico &amp; Family &#x2708;</D:displayname>
            <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>
            <C:supported-calendar-component-set>
              <C:comp name="VEVENT"/>
            </C:supported-calendar-component-set>
            <A:calendar-color>#83D754FF</A:calendar-color>
            <C:calendar-data><![CDATA[BEGIN:VCALENDAR
SUMMARY:Trip <HKG> & "SIN"
END:VCALENDAR]]></C:calendar-data>
          </D:prop>
          <D:status>HTTP/1.1 200 OK</D:status>
        </D:propstat>
        <D:propstat>
          <D:prop><C:calendar-description/></D:prop>
          <D:status>HTTP/1.1 404 Not Found</D:status>
        </D:propstat>
      </D:response>
      <D:response>
        <D:href>/12345/calendars/missing/</D:href>
        <D:status>HTTP/1.1 404 Not Found</D:status>
      </D:response>
    </D:multistatus>`;

    const responses = parseMultistatus(xml);
    expect(responses).toHaveLength(2);
    expect(responses[0]?.href).toBe("/12345/calendars/nico/");
    expect(responses[0]?.status).toBe(200);
    expect(responses[0]?.props).toHaveLength(1);
    const prop = responses[0]?.props[0];
    expect(prop).toBeDefined();
    expect(findChild(prop!, "displayname")?.text).toBe("Nico & Family ✈");
    expect(findChild(prop!, "calendar-data")?.text).toContain("Trip <HKG> & \"SIN\"");
    expect(findChild(prop!, "calendar-description")).toBeUndefined();
    expect(responses[1]?.status).toBe(404);

    const nodes = parseXml(`<root a="1 &amp; 2" b='x'><child/>text</root>`);
    expect(nodes[0]?.attrs["a"]).toBe("1 & 2");
    expect(nodes[0]?.attrs["b"]).toBe("x");
    expect(findDescendant(nodes[0]!, "child")?.name).toBe("child");
    expect(escapeXml(`a & b < c > "d" 'e'`)).toBe("a &amp; b &lt; c &gt; &quot;d&quot; &apos;e&apos;");
    expect(decodeXmlEntities("&#65;&#x42;&lt;&gt;&quot;&apos;&amp;&#99999999;")).toBe("AB<>\"'&");
  });
});

describe("iCalendar parser, builder, and patcher", () => {
  test("handles folding, escaping, dates, attendees, VALARM exclusion, and patching permutations", () => {
    const raw = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:EVT-100",
      "DTSTART;TZID=Asia/Hong_Kong:20261205T093000",
      "DTEND;TZID=Asia/Hong_Kong:20261205T103000",
      "SUMMARY:Q4 Rate Review\\, Phase 1\\; Confirmed",
      "DESCRIPTION:Line 1\\nLine 2\\\\end",
      "  continued",
      "LOCATION:Central\\, Hong Kong",
      "STATUS:CONFIRMED",
      "URL:https://zoom.us/j/123",
      "RRULE:FREQ=WEEKLY;COUNT=4",
      "ORGANIZER;CN=\"Nico Montero\":mailto:nico@example.com",
      "ATTENDEE;CN=\"Priya Shah\";PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT:mailto:priya@example.com",
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "DESCRIPTION:Reminder should NOT overwrite event description",
      "END:VALARM",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:EVT-ALLDAY",
      "DTSTART;VALUE=DATE:20261210",
      "DTEND;VALUE=DATE:20261212",
      "SUMMARY:Tokyo Trip",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const events = parseIcsEvents(raw, {
      calendarId: "cal-nico",
      calendarName: "Nico",
      href: "https://p42-caldav.icloud.com/1/calendars/cal-nico/EVT-100.ics",
      etag: "\"etag-1\"",
    });

    expect(events).toHaveLength(2);
    expect(events[0]?.uid).toBe("EVT-100");
    expect(events[0]?.summary).toBe("Q4 Rate Review, Phase 1; Confirmed");
    expect(events[0]?.description).toBe("Line 1\nLine 2\\end continued");
    expect(events[0]?.location).toBe("Central, Hong Kong");
    expect(events[0]?.start).toBe("2026-12-05T09:30:00[Asia/Hong_Kong]");
    expect(events[0]?.allDay).toBe(false);
    expect(events[0]?.organizer?.name).toBe("Nico Montero");
    expect(events[0]?.attendees[0]?.email).toBe("priya@example.com");
    expect(events[0]?.attendees[0]?.status).toBe("ACCEPTED");
    expect(events[0]?.rrule).toBe("FREQ=WEEKLY;COUNT=4");

    expect(events[1]?.allDay).toBe(true);
    expect(events[1]?.start).toBe("2026-12-10");
    expect(events[1]?.end).toBe("2026-12-12");

    // Round-trip build + patch while preserving VALARM and untouched properties
    const builtTimed = buildIcsEvent({
      uid: "NEW-1",
      summary: "Board Sync, Q1; Final",
      start: "2026-12-08T14:00:00",
      end: "2026-12-08T15:00:00",
      allDay: false,
      timeZone: "Asia/Hong_Kong",
      location: "Room A",
      description: "Agenda:\n1. Numbers\n2. Plan",
      url: "https://example.com/meet",
      now: new Date("2026-12-02T05:00:00Z"),
    });
    expect(builtTimed).toContain("DTSTART;TZID=Asia/Hong_Kong:20261208T140000");
    expect(builtTimed).toContain("SUMMARY:Board Sync\\, Q1\\; Final");

    const builtAllDay = buildIcsEvent({
      uid: "NEW-2",
      summary: "Holiday",
      start: "2026-12-25",
      end: "2026-12-26",
      allDay: true,
      now: new Date("2026-12-02T05:00:00Z"),
    });
    expect(builtAllDay).toContain("DTSTART;VALUE=DATE:20261225");

    const patched = patchIcsEvent(raw, {
      summary: "Updated Review",
      location: "",
      status: "tentative",
      now: new Date("2026-12-02T06:00:00Z"),
    });
    expect(patched).toContain("SUMMARY:Updated Review");
    expect(patched).not.toContain("LOCATION:Central");
    expect(patched).toContain("STATUS:TENTATIVE");
    expect(patched).toContain("BEGIN:VALARM");
    expect(patched).toContain("Reminder should NOT overwrite");

    // Helper edge cases
    expect(toCalDavUtcRangeStamp("2026-12-01", "start")).toBe("20261201T000000Z");
    expect(toCalDavUtcRangeStamp("2026-12-01", "end")).toBe("20261201T235959Z");
    expect(toCalDavUtcRangeStamp("2026-12-01T08:30:00+08:00", "start")).toBe("20261201T003000Z");
    expect(() => toCalDavUtcRangeStamp("not-a-date", "start")).toThrow();
    expect(unescapeIcsText(escapeIcsText("a,b;c\\d\ne"))).toBe("a,b;c\\d\ne");
    expect(unfoldLines(foldIcsLine(`SUMMARY:${"x".repeat(180)}`)) [0]).toBe(`SUMMARY:${"x".repeat(180)}`);
    expect(parseIcsDate("20261205T010203Z", {})).toEqual({ iso: "2026-12-05T01:02:03Z", allDay: false });
    expect(parsePropertyLine("MALFORMED_LINE")).toBeUndefined();
  });
});

describe("vCard parser, builder, patcher, and contact search", () => {
  test("parses Apple grouped labels, preserves PHOTO on patch, and matches multi-word & phone queries", () => {
    const rawVcard = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "UID:CARD-1",
      "N:Adler;Michael;;;",
      "FN:Michael Adler",
      "ORG:MSC;Hamburg",
      "TITLE:Director",
      "BDAY:1980-05-14",
      "NOTE:Met at TPM\\nFollow up Q1",
      "TEL;TYPE=CELL,VOICE:+49 40 3029-51252",
      "item1.EMAIL;TYPE=INTERNET:michael@msc.example",
      "item1.X-ABLabel:_$!<Work>!$_",
      "item2.URL:https://msc.example",
      "item2.X-ABLabel:Homepage",
      "ADR;TYPE=WORK:;;123 Harbor Rd;Hamburg;HH;20457;Germany",
      "PHOTO;ENCODING=b;TYPE=JPEG:BASE64DATAHERE",
      "END:VCARD",
    ].join("\r\n");

    const parsed = parseVcard(rawVcard, { href: "https://p42-contacts.icloud.com/1/carddavhome/card/CARD-1.vcf", etag: "\"e1\"" });
    expect(parsed).toBeDefined();
    expect(parsed?.id).toBe("CARD-1");
    expect(parsed?.name).toBe("Michael Adler");
    expect(parsed?.givenName).toBe("Michael");
    expect(parsed?.familyName).toBe("Adler");
    expect(parsed?.organization).toBe("MSC — Hamburg");
    expect(parsed?.phones[0]).toEqual({ label: "cell", value: "+49 40 3029-51252" });
    expect(parsed?.emails[0]).toEqual({ label: "Work", value: "michael@msc.example" });
    expect(parsed?.urls[0]).toEqual({ label: "Homepage", value: "https://msc.example" });
    expect(parsed?.addresses[0]).toEqual({
      label: "work",
      street: "123 Harbor Rd",
      city: "Hamburg",
      state: "HH",
      postalCode: "20457",
      country: "Germany",
    });

    // Search permutations: name match, multi-word cross-field, phone digits without formatting, miss
    expect(matchesContactQuery(parsed!, "michael adler")).toEqual({ matched: true, nameMatch: true });
    expect(matchesContactQuery(parsed!, "michael hamburg")).toEqual({ matched: true, nameMatch: false });
    expect(matchesContactQuery(parsed!, "302951252")).toEqual({ matched: true, nameMatch: false });
    expect(matchesContactQuery(parsed!, "michael nonexist")).toEqual({ matched: false, nameMatch: false });

    // Patch preserves PHOTO and untouched ADR while updating emails and clearing note
    const patched = patchVcard(rawVcard, {
      jobTitle: "VP Operations",
      note: "",
      emails: [{ label: "work", value: "m.adler@msc.example" }],
    });
    expect(patched).toContain("PHOTO;ENCODING=b;TYPE=JPEG:BASE64DATAHERE");
    expect(patched).toContain("ADR;TYPE=WORK:;;123 Harbor Rd");
    expect(patched).toContain("TITLE:VP Operations");
    expect(patched).not.toContain("NOTE:Met at TPM");
    expect(patched).not.toContain("item1.X-ABLabel");
    expect(patched).toContain("EMAIL;TYPE=INTERNET,WORK:m.adler@msc.example");

    // Build company-only contact and reject empty contact
    const companyCard = buildVcard({ uid: "CO-1", organization: "Harbourline Freight", phones: [{ label: "work", value: "+852 5550 1111" }] });
    expect(companyCard).toContain("FN:Harbourline Freight");
    expect(() => buildVcard({ uid: "BAD" })).toThrow();
  });
});
