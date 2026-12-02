export interface XmlNode {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly XmlNode[];
  readonly text: string;
}

export interface DavResponse {
  readonly href: string;
  readonly status: number;
  readonly props: readonly XmlNode[];
}

export function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;");
}

export function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return "\"";
      case "apos":
        return "'";
      default: {
        const codePoint = entity.startsWith("#x")
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : "";
      }
    }
  });
}

function localName(rawTag: string): string {
  const colon = rawTag.indexOf(":");
  return (colon === -1 ? rawTag : rawTag.slice(colon + 1)).toLowerCase();
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of raw.matchAll(attrPattern)) {
    const key = match[1];
    const val = match[2] ?? match[3] ?? "";
    if (key) {
      attrs[localName(key)] = decodeXmlEntities(val);
    }
  }
  return attrs;
}

interface MutableNode {
  readonly name: string;
  readonly attrs: Record<string, string>;
  readonly children: XmlNode[];
  textParts: string[];
}

export function parseXml(xml: string): readonly XmlNode[] {
  const roots: XmlNode[] = [];
  const stack: MutableNode[] = [];
  let cursor = 0;

  while (cursor < xml.length) {
    const lt = xml.indexOf("<", cursor);
    if (lt === -1) {
      const tail = xml.slice(cursor);
      const current = stack[stack.length - 1];
      if (current && tail) current.textParts.push(decodeXmlEntities(tail));
      break;
    }

    if (lt > cursor) {
      const text = xml.slice(cursor, lt);
      const current = stack[stack.length - 1];
      if (current && text) current.textParts.push(decodeXmlEntities(text));
    }

    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const cdata = end === -1 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      const current = stack[stack.length - 1];
      if (current) current.textParts.push(cdata);
      cursor = end === -1 ? xml.length : end + 3;
      continue;
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      cursor = end === -1 ? xml.length : end + 3;
      continue;
    }

    if (xml.startsWith("<?", lt) || xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      cursor = end === -1 ? xml.length : end + 1;
      continue;
    }

    const gt = xml.indexOf(">", lt + 1);
    if (gt === -1) break;

    const tagContent = xml.slice(lt + 1, gt).trim();
    cursor = gt + 1;

    if (tagContent.startsWith("/")) {
      const closingName = localName(tagContent.slice(1).trim());
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i]?.name === closingName) {
          while (stack.length > i) {
            const finished = stack.pop();
            if (!finished) break;
            const node: XmlNode = {
              name: finished.name,
              attrs: finished.attrs,
              children: finished.children,
              text: finished.textParts.join(""),
            };
            const parent = stack[stack.length - 1];
            if (parent) parent.children.push(node);
            else roots.push(node);
          }
          break;
        }
      }
      continue;
    }

    const selfClosing = tagContent.endsWith("/");
    const body = selfClosing ? tagContent.slice(0, -1).trim() : tagContent;
    const spaceIdx = body.search(/\s/);
    const rawName = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
    const rawAttrs = spaceIdx === -1 ? "" : body.slice(spaceIdx + 1);
    const nodeName = localName(rawName);
    const attrs = parseAttributes(rawAttrs);

    if (selfClosing) {
      const node: XmlNode = { name: nodeName, attrs, children: [], text: "" };
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(node);
      else roots.push(node);
    } else {
      stack.push({ name: nodeName, attrs, children: [], textParts: [] });
    }
  }

  while (stack.length > 0) {
    const finished = stack.pop();
    if (!finished) break;
    const node: XmlNode = {
      name: finished.name,
      attrs: finished.attrs,
      children: finished.children,
      text: finished.textParts.join(""),
    };
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  return roots;
}

export function findChild(node: XmlNode, name: string): XmlNode | undefined {
  const target = name.toLowerCase();
  return node.children.find((child) => child.name === target);
}

export function findChildren(node: XmlNode, name: string): readonly XmlNode[] {
  const target = name.toLowerCase();
  return node.children.filter((child) => child.name === target);
}

export function findDescendant(node: XmlNode, name: string): XmlNode | undefined {
  const target = name.toLowerCase();
  for (const child of node.children) {
    if (child.name === target) return child;
    const nested = findDescendant(child, target);
    if (nested) return nested;
  }
  return undefined;
}

export function findProp(props: readonly XmlNode[], name: string): XmlNode | undefined {
  const target = name.toLowerCase();
  for (const propContainer of props) {
    const found = findChild(propContainer, target);
    if (found) return found;
  }
  return undefined;
}

export function findPropText(props: readonly XmlNode[], name: string): string | undefined {
  const found = findProp(props, name);
  if (!found) return undefined;
  const trimmed = found.text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseHttpStatus(statusText: string): number {
  const match = /HTTP\/\d+(?:\.\d+)?\s+(\d{3})/.exec(statusText);
  return match?.[1] ? Number.parseInt(match[1], 10) : 200;
}

export function parseMultistatus(xml: string): readonly DavResponse[] {
  const roots = parseXml(xml);
  const responses: DavResponse[] = [];

  for (const root of roots) {
    const multistatus = root.name === "multistatus" ? root : findDescendant(root, "multistatus");
    if (!multistatus) continue;
    for (const resp of findChildren(multistatus, "response")) {
      const href = findChild(resp, "href")?.text.trim() ?? "";
      if (!href) continue;

      const okProps: XmlNode[] = [];
      let status = 200;
      const propstats = findChildren(resp, "propstat");
      if (propstats.length > 0) {
        let sawOk = false;
        for (const propstat of propstats) {
          const code = parseHttpStatus(findChild(propstat, "status")?.text ?? "");
          if (code >= 200 && code < 300) {
            sawOk = true;
            const prop = findChild(propstat, "prop");
            if (prop) okProps.push(prop);
          } else if (!sawOk) {
            status = code;
          }
        }
        if (sawOk) status = 200;
      } else {
        const directStatus = findChild(resp, "status")?.text;
        if (directStatus) status = parseHttpStatus(directStatus);
      }

      responses.push({ href, status, props: okProps });
    }
  }

  return responses;
}
