import { escapeIcsText, foldIcsLine, parsePropertyLine, unfoldLines, unescapeIcsText } from "./ics.ts";

export interface LabeledValue {
  readonly label?: string | undefined;
  readonly value: string;
}

export interface PostalAddress {
  readonly label?: string;
  readonly street?: string;
  readonly city?: string;
  readonly state?: string;
  readonly postalCode?: string;
  readonly country?: string;
}

export interface ContactRecord {
  readonly id: string;
  readonly href: string;
  readonly etag?: string;
  readonly name: string;
  readonly givenName?: string;
  readonly familyName?: string;
  readonly nickname?: string;
  readonly organization?: string;
  readonly jobTitle?: string;
  readonly birthday?: string;
  readonly note?: string;
  readonly phones: readonly LabeledValue[];
  readonly emails: readonly LabeledValue[];
  readonly urls: readonly LabeledValue[];
  readonly addresses: readonly PostalAddress[];
}

export interface ContactFields {
  readonly givenName?: string | undefined;
  readonly familyName?: string | undefined;
  readonly organization?: string | undefined;
  readonly jobTitle?: string | undefined;
  readonly birthday?: string | undefined;
  readonly note?: string | undefined;
  readonly phones?: readonly LabeledValue[] | undefined;
  readonly emails?: readonly LabeledValue[] | undefined;
  readonly urls?: readonly LabeledValue[] | undefined;
}

function cleanAppleLabel(raw: string): string {
  return raw.replace(/^_\$!</, "").replace(/>!\$_$/, "").trim();
}

function parseGroupedLine(line: string): {
  readonly group?: string;
  readonly name: string;
  readonly params: Readonly<Record<string, string>>;
  readonly value: string;
} | undefined {
  const parsed = parsePropertyLine(line);
  if (!parsed) return undefined;
  const dot = parsed.name.indexOf(".");
  if (dot === -1) return parsed;
  return {
    group: parsed.name.slice(0, dot),
    name: parsed.name.slice(dot + 1),
    params: parsed.params,
    value: parsed.value,
  };
}

function splitUnescaped(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? "";
    if (ch === "\\" && i + 1 < value.length) {
      current += ch + (value[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      parts.push(unescapeIcsText(current));
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(unescapeIcsText(current));
  return parts;
}

function resolveLabel(
  params: Readonly<Record<string, string>>,
  group: string | undefined,
  groupLabels: ReadonlyMap<string, string>,
): string | undefined {
  if (group) {
    const appleLabel = groupLabels.get(group);
    if (appleLabel) return appleLabel;
  }
  const typeParam = params["TYPE"];
  if (!typeParam) return undefined;
  return typeParam
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .find((token) => token.length > 0 && token !== "internet" && token !== "pref" && token !== "voice");
}

export function parseVcard(
  raw: string,
  context: { readonly href: string; readonly etag?: string | undefined },
): ContactRecord | undefined {
  const entries = unfoldLines(raw)
    .map(parseGroupedLine)
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  if (entries.length === 0) return undefined;

  const groupLabels = new Map<string, string>();
  for (const entry of entries) {
    if (entry.group && entry.name === "X-ABLABEL") {
      const cleaned = cleanAppleLabel(entry.value);
      if (cleaned) groupLabels.set(entry.group, cleaned);
    }
  }

  let uid = "";
  let fn = "";
  let givenName: string | undefined;
  let familyName: string | undefined;
  let nickname: string | undefined;
  let organization: string | undefined;
  let jobTitle: string | undefined;
  let birthday: string | undefined;
  let note: string | undefined;
  const phones: LabeledValue[] = [];
  const emails: LabeledValue[] = [];
  const urls: LabeledValue[] = [];
  const addresses: PostalAddress[] = [];

  for (const entry of entries) {
    switch (entry.name) {
      case "UID":
        uid = entry.value.trim();
        break;
      case "FN":
        fn = unescapeIcsText(entry.value).trim();
        break;
      case "N": {
        const parts = splitUnescaped(entry.value, ";");
        const fam = parts[0]?.trim();
        const giv = parts[1]?.trim();
        if (fam) familyName = fam;
        if (giv) givenName = giv;
        break;
      }
      case "NICKNAME":
        nickname = unescapeIcsText(entry.value).trim() || undefined;
        break;
      case "ORG": {
        const orgParts = splitUnescaped(entry.value, ";")
          .map((p) => p.trim())
          .filter((p) => p.length > 0);
        if (orgParts.length > 0) organization = orgParts.join(" — ");
        break;
      }
      case "TITLE":
        jobTitle = unescapeIcsText(entry.value).trim() || undefined;
        break;
      case "BDAY":
        birthday = entry.value.trim() || undefined;
        break;
      case "NOTE":
        note = unescapeIcsText(entry.value).trim() || undefined;
        break;
      case "TEL": {
        const val = entry.value.trim();
        if (val) {
          const label = resolveLabel(entry.params, entry.group, groupLabels);
          phones.push(label ? { label, value: val } : { value: val });
        }
        break;
      }
      case "EMAIL": {
        const val = entry.value.trim();
        if (val) {
          const label = resolveLabel(entry.params, entry.group, groupLabels);
          emails.push(label ? { label, value: val } : { value: val });
        }
        break;
      }
      case "URL": {
        const val = unescapeIcsText(entry.value).trim();
        if (val) {
          const label = resolveLabel(entry.params, entry.group, groupLabels);
          urls.push(label ? { label, value: val } : { value: val });
        }
        break;
      }
      case "ADR": {
        const parts = splitUnescaped(entry.value, ";");
        const label = resolveLabel(entry.params, entry.group, groupLabels);
        const street = parts[2]?.trim();
        const city = parts[3]?.trim();
        const state = parts[4]?.trim();
        const postalCode = parts[5]?.trim();
        const country = parts[6]?.trim();
        if (street || city || state || postalCode || country) {
          addresses.push({
            ...(label ? { label } : {}),
            ...(street ? { street } : {}),
            ...(city ? { city } : {}),
            ...(state ? { state } : {}),
            ...(postalCode ? { postalCode } : {}),
            ...(country ? { country } : {}),
          });
        }
        break;
      }
      default:
        break;
    }
  }

  const fallbackName = [givenName, familyName].filter((s): s is string => Boolean(s)).join(" ") || organization || "";
  const id = uid || context.href.split("/").pop()?.replace(/\.vcf$/i, "") || "";
  if (!id && !fn && !fallbackName) return undefined;

  return {
    id,
    href: context.href,
    ...(context.etag !== undefined ? { etag: context.etag } : {}),
    name: fn || fallbackName,
    ...(givenName !== undefined ? { givenName } : {}),
    ...(familyName !== undefined ? { familyName } : {}),
    ...(nickname !== undefined ? { nickname } : {}),
    ...(organization !== undefined ? { organization } : {}),
    ...(jobTitle !== undefined ? { jobTitle } : {}),
    ...(birthday !== undefined ? { birthday } : {}),
    ...(note !== undefined ? { note } : {}),
    phones,
    emails,
    urls,
    addresses,
  };
}

function typeParamSuffix(label: string | undefined, defaultType?: string): string {
  const clean = label?.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");
  if (clean && defaultType) return `;TYPE=${defaultType},${clean}`;
  if (clean) return `;TYPE=${clean}`;
  return defaultType ? `;TYPE=${defaultType}` : "";
}

function appendContactFieldLines(lines: string[], fields: ContactFields): void {
  const org = fields.organization?.trim();
  if (org) lines.push(`ORG:${escapeIcsText(org)};`);
  const title = fields.jobTitle?.trim();
  if (title) lines.push(`TITLE:${escapeIcsText(title)}`);
  const bday = fields.birthday?.trim();
  if (bday) lines.push(`BDAY:${bday}`);
  const note = fields.note?.trim();
  if (note) lines.push(`NOTE:${escapeIcsText(note)}`);
  for (const phone of fields.phones ?? []) {
    lines.push(`TEL${typeParamSuffix(phone.label)}:${phone.value.trim()}`);
  }
  for (const email of fields.emails ?? []) {
    lines.push(`EMAIL${typeParamSuffix(email.label, "INTERNET")}:${email.value.trim()}`);
  }
  for (const url of fields.urls ?? []) {
    lines.push(`URL${typeParamSuffix(url.label)}:${escapeIcsText(url.value.trim())}`);
  }
}

export function buildVcard(input: ContactFields & { readonly uid: string }): string {
  const fullName =
    [input.givenName?.trim(), input.familyName?.trim()].filter((s): s is string => Boolean(s)).join(" ") ||
    input.organization?.trim() ||
    "";
  if (!fullName) {
    throw new Error("A contact requires at least givenName, familyName, or organization");
  }

  const lines: string[] = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "PRODID:-//proxynico//icloud-mcp//EN",
    `UID:${input.uid}`,
    `N:${escapeIcsText(input.familyName?.trim() ?? "")};${escapeIcsText(input.givenName?.trim() ?? "")};;;`,
    `FN:${escapeIcsText(fullName)}`,
  ];
  appendContactFieldLines(lines, input);
  lines.push("END:VCARD");
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

export function patchVcard(existingVcard: string, patch: ContactFields): string {
  const existing = parseVcard(existingVcard, { href: "" });
  if (!existing) throw new Error("Existing resource is not a valid vCard");

  const lines = unfoldLines(existingVcard);
  const endIdx = lines.findIndex((line) => line.toUpperCase() === "END:VCARD");
  if (endIdx === -1) throw new Error("Existing vCard is missing END:VCARD");

  const dropNames = new Set<string>();
  const dropGroups = new Set<string>();
  if (patch.givenName !== undefined || patch.familyName !== undefined) {
    dropNames.add("N");
    dropNames.add("FN");
  }
  if (patch.organization !== undefined) dropNames.add("ORG");
  if (patch.jobTitle !== undefined) dropNames.add("TITLE");
  if (patch.birthday !== undefined) dropNames.add("BDAY");
  if (patch.note !== undefined) dropNames.add("NOTE");
  if (patch.phones !== undefined) dropNames.add("TEL");
  if (patch.emails !== undefined) dropNames.add("EMAIL");
  if (patch.urls !== undefined) dropNames.add("URL");

  const bodyLines = lines.slice(0, endIdx);
  for (const line of bodyLines) {
    const parsed = parseGroupedLine(line);
    if (parsed?.group && dropNames.has(parsed.name)) dropGroups.add(parsed.group);
  }

  const kept = bodyLines.filter((line) => {
    const parsed = parseGroupedLine(line);
    if (!parsed) return true;
    if (dropNames.has(parsed.name)) return false;
    if (parsed.group && parsed.name === "X-ABLABEL" && dropGroups.has(parsed.group)) return false;
    return true;
  });

  if (patch.givenName !== undefined || patch.familyName !== undefined) {
    const nextGiven = patch.givenName !== undefined ? patch.givenName.trim() : (existing.givenName ?? "");
    const nextFamily = patch.familyName !== undefined ? patch.familyName.trim() : (existing.familyName ?? "");
    const nextOrg = patch.organization !== undefined ? patch.organization.trim() : (existing.organization ?? "");
    const fullName = [nextGiven, nextFamily].filter((s) => s.length > 0).join(" ") || nextOrg || existing.name;
    kept.push(`N:${escapeIcsText(nextFamily)};${escapeIcsText(nextGiven)};;;`);
    kept.push(`FN:${escapeIcsText(fullName)}`);
  }

  appendContactFieldLines(kept, patch);
  kept.push("END:VCARD");
  return `${kept.map(foldIcsLine).join("\r\n")}\r\n`;
}

export function normalizeDigits(value: string): string {
  return value.replace(/\D+/g, "");
}

export function matchesContactQuery(
  contact: ContactRecord,
  query: string,
): { readonly matched: boolean; readonly nameMatch: boolean } {
  const words = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return { matched: true, nameMatch: true };

  const nameHaystack = [contact.name, contact.givenName, contact.familyName, contact.nickname]
    .filter((s): s is string => Boolean(s))
    .join(" ")
    .toLowerCase();

  const fullHaystack = [
    nameHaystack,
    contact.organization ?? "",
    contact.jobTitle ?? "",
    contact.note ?? "",
    ...contact.emails.map((e) => e.value),
    ...contact.phones.map((p) => p.value),
    ...contact.addresses.flatMap((a) => [a.street, a.city, a.state, a.postalCode, a.country].filter(Boolean)),
  ]
    .join(" ")
    .toLowerCase();

  const phoneDigits = contact.phones.map((p) => normalizeDigits(p.value)).join(" ");

  for (const word of words) {
    const wordDigits = normalizeDigits(word);
    const hitText = fullHaystack.includes(word);
    const hitPhone = wordDigits.length >= 3 && phoneDigits.includes(wordDigits);
    if (!hitText && !hitPhone) return { matched: false, nameMatch: false };
  }

  return { matched: true, nameMatch: words.every((word) => nameHaystack.includes(word)) };
}
