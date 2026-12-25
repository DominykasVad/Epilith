import {
  type Document,
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  parseDocument,
  type Scalar,
  type YAMLMap,
} from "yaml";
import { isValidPageId } from "./id.js";
import {
  err,
  MAX_HEADER_BYTES,
  ok,
  type PageResult,
  TITLE_MAX_LENGTH,
  TITLE_MIN_LENGTH,
  TYPE_MAX_LENGTH,
} from "./types.js";

const TYPE_PATTERN = /^[a-z][a-z0-9-]*$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const LINE_BREAK_PATTERN = /[\r\n\u2028\u2029]/;

export type LineEnding = "\n" | "\r\n";

export interface FrontmatterSplit {
  readonly bom: string;
  readonly openLine: string;
  readonly headerContent: string;
  readonly closeLine: string;
  readonly body: string;
  readonly eol: LineEnding;
}

export interface ParsedHeader {
  readonly doc: Document;
  readonly rootMap: YAMLMap;
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly created: string;
  readonly tickets?: readonly string[];
  readonly extra: Readonly<Record<string, unknown>>;
}

const KNOWN_FIELDS = new Set(["id", "type", "title", "created", "tickets"]);

export function isValidCalendarDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return false;
  }

  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [
    31,
    isLeap ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  const maxDay = daysInMonth[month - 1];
  return maxDay !== undefined && day <= maxDay;
}

export function validateIdField(value: string): PageResult<string> {
  if (!isValidPageId(value)) {
    return err(
      "INVALID_FIELD",
      'Invalid field "id": must be 7 upper-case characters from 0-9 and A-Z excluding I, L, O, and U.',
      "id",
    );
  }
  return ok(value);
}

export function validateTypeField(value: string): PageResult<string> {
  if (value.length > TYPE_MAX_LENGTH || !TYPE_PATTERN.test(value)) {
    return err(
      "INVALID_FIELD",
      `Invalid field "type": must start with a lower-case letter, use only lower-case letters, digits, or hyphens, and be at most ${TYPE_MAX_LENGTH} characters.`,
      "type",
    );
  }
  return ok(value);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

export function validateWellFormedText(
  value: string,
  field: string,
): PageResult<string> {
  if (!value.isWellFormed()) {
    return err(
      "INVALID_FIELD",
      `Invalid field "${field}": contains unpaired UTF-16 surrogates. Provide well-formed Unicode text.`,
      field,
    );
  }
  return ok(value);
}

export function validateTitleField(value: string): PageResult<string> {
  const wellFormed = validateWellFormedText(value, "title");
  if (!wellFormed.ok) {
    return wellFormed;
  }
  if (LINE_BREAK_PATTERN.test(value)) {
    return err(
      "INVALID_FIELD",
      'Invalid field "title": must be a single line without line breaks.',
      "title",
    );
  }
  if (hasControlChar(value)) {
    return err(
      "INVALID_FIELD",
      'Invalid field "title": must not contain control characters (U+0000 to U+001F or U+007F to U+009F).',
      "title",
    );
  }
  const trimmed = value.trim();
  const charCount = [...trimmed].length;
  if (charCount < TITLE_MIN_LENGTH || charCount > TITLE_MAX_LENGTH) {
    return err(
      "INVALID_FIELD",
      `Invalid field "title": must be between ${TITLE_MIN_LENGTH} and ${TITLE_MAX_LENGTH} characters after trimming.`,
      "title",
    );
  }
  return ok(trimmed);
}

export function validateCreatedField(value: string): PageResult<string> {
  if (!isValidCalendarDate(value)) {
    return err(
      "INVALID_FIELD",
      'Invalid field "created": must be a real calendar date in YYYY-MM-DD format.',
      "created",
    );
  }
  return ok(value);
}

export function validateTicketsList(
  tickets: readonly string[],
): PageResult<readonly string[]> {
  for (let i = 0; i < tickets.length; i++) {
    const item = tickets[i];
    if (item === undefined || !isValidPageId(item)) {
      return err(
        "INVALID_FIELD",
        `Invalid field "tickets": item at index ${i} must be 7 upper-case characters from 0-9 and A-Z excluding I, L, O, and U.`,
        "tickets",
      );
    }
  }
  return ok([...tickets]);
}

export function splitFrontmatter(text: string): PageResult<FrontmatterSplit> {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const contentStart = bom.length;

  if (!text.startsWith("---", contentStart)) {
    return err(
      "MISSING_HEADER",
      "Page is missing a frontmatter header. Start the file with a '---' line followed by the header fields and a closing '---' line.",
    );
  }

  const afterOpenMarker = contentStart + 3;
  let openLineEnd: number;
  let eol: LineEnding;

  if (text.startsWith("\r\n", afterOpenMarker)) {
    openLineEnd = afterOpenMarker + 2;
    eol = "\r\n";
  } else if (text.startsWith("\n", afterOpenMarker)) {
    openLineEnd = afterOpenMarker + 1;
    eol = "\n";
  } else if (afterOpenMarker === text.length) {
    return err(
      "UNCLOSED_HEADER",
      "Page frontmatter header is not closed. Add header fields and a closing '---' line.",
    );
  } else {
    return err(
      "MISSING_HEADER",
      "Page is missing a valid frontmatter header. The first line must be exactly '---'.",
    );
  }

  // Scan line by line for the first closing '---' line at column 0 so '---' in the body is never touched.
  let cursor = openLineEnd;
  while (cursor <= text.length) {
    const nextLf = text.indexOf("\n", cursor);
    const lineEnd = nextLf === -1 ? text.length : nextLf;
    const hasCr = lineEnd > cursor && text.charCodeAt(lineEnd - 1) === 13;
    const lineContentEnd = hasCr ? lineEnd - 1 : lineEnd;
    const lineLength = lineContentEnd - cursor;

    if (lineLength === 3 && text.startsWith("---", cursor)) {
      const closeLineEnd = nextLf === -1 ? text.length : nextLf + 1;
      const headerContent = text.slice(openLineEnd, cursor);
      const headerBytes = Buffer.byteLength(headerContent, "utf8");
      if (headerBytes > MAX_HEADER_BYTES) {
        return err(
          "HEADER_TOO_LARGE",
          `Page frontmatter header is ${headerBytes} bytes, which exceeds the ${MAX_HEADER_BYTES}-byte (16 KiB) limit. Move large content into the page body.`,
        );
      }

      return ok({
        bom,
        openLine: text.slice(contentStart, openLineEnd),
        headerContent,
        closeLine: text.slice(cursor, closeLineEnd),
        body: text.slice(closeLineEnd),
        eol,
      });
    }

    if (nextLf === -1) {
      break;
    }
    cursor = nextLf + 1;
  }

  return err(
    "UNCLOSED_HEADER",
    "Page frontmatter header is not closed. Add a closing '---' line after the header fields.",
  );
}

function findDisallowedYamlFeature(
  node: unknown,
  currentField: string | undefined,
): PageResult<void> {
  if (node === null || node === undefined) {
    return ok(undefined);
  }

  if (isAlias(node)) {
    const fieldLabel =
      currentField !== undefined
        ? `Header field "${currentField}"`
        : "Page header";
    return err(
      "DISALLOWED_YAML_FEATURE",
      `${fieldLabel} uses a YAML alias ("*${node.source}"), which is not allowed. Write the full value directly instead.`,
      currentField,
    );
  }

  if (!isNode(node)) {
    return ok(undefined);
  }

  if ("anchor" in node && typeof node.anchor === "string") {
    const fieldLabel =
      currentField !== undefined
        ? `Header field "${currentField}"`
        : "Page header";
    return err(
      "DISALLOWED_YAML_FEATURE",
      `${fieldLabel} uses a YAML anchor ("&${node.anchor}"), which is not allowed. Write the plain value directly instead.`,
      currentField,
    );
  }

  if (typeof node.tag === "string") {
    const fieldLabel =
      currentField !== undefined
        ? `Header field "${currentField}"`
        : "Page header";
    return err(
      "DISALLOWED_YAML_FEATURE",
      `${fieldLabel} uses a YAML tag ("${node.tag}"), which is not allowed. Remove the tag and write the value as plain text.`,
      currentField,
    );
  }

  if (isMap(node)) {
    const seenKeys = new Set<string>();
    for (const pair of node.items) {
      if (!isPair(pair)) {
        continue;
      }
      const keyName =
        isScalar(pair.key) && typeof pair.key.value === "string"
          ? pair.key.value
          : undefined;
      const fieldForPair = currentField ?? keyName;

      const keyCheck = findDisallowedYamlFeature(pair.key, fieldForPair);
      if (!keyCheck.ok) {
        return keyCheck;
      }

      if (keyName !== undefined) {
        if (seenKeys.has(keyName)) {
          return err(
            "DUPLICATE_FIELD",
            `Duplicate header field "${keyName}". Remove the repeated "${keyName}" entry so each field appears only once.`,
            keyName,
          );
        }
        seenKeys.add(keyName);
      }

      const valCheck = findDisallowedYamlFeature(pair.value, fieldForPair);
      if (!valCheck.ok) {
        return valCheck;
      }
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      const itemCheck = findDisallowedYamlFeature(item, currentField);
      if (!itemCheck.ok) {
        return itemCheck;
      }
    }
  }

  return ok(undefined);
}

function nodeToPlainValue(node: unknown): unknown {
  if (node === null || node === undefined) {
    return "";
  }
  if (isScalar(node)) {
    return typeof node.value === "string" ? node.value : String(node.value);
  }
  if (isSeq(node)) {
    return node.items.map((item) => nodeToPlainValue(item));
  }
  if (isMap(node)) {
    // Use null-prototype objects so untrusted keys like "__proto__" cannot pollute Object.prototype.
    const record = Object.create(null) as Record<string, unknown>;
    for (const pair of node.items) {
      if (isPair(pair) && isScalar(pair.key)) {
        const key = String(pair.key.value);
        record[key] = nodeToPlainValue(pair.value);
      }
    }
    return record;
  }
  return undefined;
}

function getStringScalar(pair: Pair, field: string): PageResult<string> {
  if (!isScalar(pair.value) || typeof pair.value.value !== "string") {
    return err(
      "INVALID_FIELD",
      `Invalid field "${field}": expected a text value.`,
      field,
    );
  }
  return ok(pair.value.value);
}

export function parseHeader(headerContent: string): PageResult<ParsedHeader> {
  const doc = parseDocument(headerContent, {
    schema: "failsafe",
    uniqueKeys: true,
    strict: true,
    stringKeys: true,
    keepSourceTokens: true,
  });

  // Reject custom %TAG directives before anything else.
  for (const handle of Object.keys(doc.directives.tags)) {
    if (handle !== "!!") {
      return err(
        "DISALLOWED_YAML_FEATURE",
        `Page header uses a YAML %TAG directive ("${handle}"), which is not allowed. Remove the directive from the header.`,
      );
    }
  }

  // Walk the AST first so duplicate fields, anchors, aliases, and custom tags report the exact field name.
  if (doc.contents !== null) {
    const securityCheck = findDisallowedYamlFeature(doc.contents, undefined);
    if (!securityCheck.ok) {
      return securityCheck;
    }
  }

  const firstError = doc.errors[0];
  if (firstError !== undefined) {
    if (firstError.code === "DUPLICATE_KEY") {
      return err(
        "DUPLICATE_FIELD",
        "Page header contains a duplicate field. Remove the repeated field so each key appears only once.",
      );
    }
    return err(
      "INVALID_YAML",
      `Page header is not valid YAML: ${firstError.message.split("\n")[0] ?? "syntax error"}. Fix the YAML syntax between the '---' delimiters.`,
    );
  }

  const firstWarning = doc.warnings[0];
  if (firstWarning !== undefined) {
    return err(
      "DISALLOWED_YAML_FEATURE",
      `Page header uses unsupported YAML syntax: ${firstWarning.message.split("\n")[0] ?? "warning"}. Use plain YAML key-value pairs only.`,
    );
  }

  if (doc.contents === null) {
    return err(
      "MISSING_FIELD",
      'Missing required field "id". Add "id" to the page header.',
      "id",
    );
  }

  if (!isMap(doc.contents)) {
    return err(
      "INVALID_YAML",
      "Page header must be a YAML mapping of 'key: value' fields.",
    );
  }

  if (doc.contents.flow) {
    return err(
      "INVALID_YAML",
      "Page header must not use inline brace syntax ({...}). Write one field per line instead.",
    );
  }

  const rootMap = doc.contents;
  const pairsByKey = new Map<string, Pair<Scalar<string>, Node | null>>();

  for (const pair of rootMap.items) {
    if (
      !isPair(pair) ||
      !isScalar(pair.key) ||
      typeof pair.key.value !== "string"
    ) {
      return err(
        "INVALID_YAML",
        "Every key in the page header must be plain text.",
      );
    }
    pairsByKey.set(pair.key.value, pair as Pair<Scalar<string>, Node | null>);
  }

  const requiredFields = ["id", "type", "title", "created"] as const;
  for (const field of requiredFields) {
    if (!pairsByKey.has(field)) {
      return err(
        "MISSING_FIELD",
        `Missing required field "${field}". Add "${field}" to the page header.`,
        field,
      );
    }
  }

  const idPair = pairsByKey.get("id");
  const typePair = pairsByKey.get("type");
  const titlePair = pairsByKey.get("title");
  const createdPair = pairsByKey.get("created");

  if (!idPair || !typePair || !titlePair || !createdPair) {
    return err(
      "MISSING_FIELD",
      'Missing required header fields. Ensure "id", "type", "title", and "created" are present.',
    );
  }

  const idRaw = getStringScalar(idPair, "id");
  if (!idRaw.ok) return idRaw;
  const idValid = validateIdField(idRaw.value);
  if (!idValid.ok) return idValid;

  const typeRaw = getStringScalar(typePair, "type");
  if (!typeRaw.ok) return typeRaw;
  const typeValid = validateTypeField(typeRaw.value);
  if (!typeValid.ok) return typeValid;

  const titleRaw = getStringScalar(titlePair, "title");
  if (!titleRaw.ok) return titleRaw;
  const titleValid = validateTitleField(titleRaw.value);
  if (!titleValid.ok) return titleValid;

  const createdRaw = getStringScalar(createdPair, "created");
  if (!createdRaw.ok) return createdRaw;
  const createdValid = validateCreatedField(createdRaw.value);
  if (!createdValid.ok) return createdValid;

  let tickets: readonly string[] | undefined;
  const ticketsPair = pairsByKey.get("tickets");
  if (ticketsPair !== undefined) {
    if (!isSeq(ticketsPair.value)) {
      return err(
        "INVALID_FIELD",
        'Invalid field "tickets": must be a list of valid 7-character IDs.',
        "tickets",
      );
    }
    const items: string[] = [];
    for (let i = 0; i < ticketsPair.value.items.length; i++) {
      const item = ticketsPair.value.items[i];
      if (!isScalar(item) || typeof item.value !== "string") {
        return err(
          "INVALID_FIELD",
          `Invalid field "tickets": item at index ${i} must be a text ID.`,
          "tickets",
        );
      }
      items.push(item.value);
    }
    const ticketsValid = validateTicketsList(items);
    if (!ticketsValid.ok) return ticketsValid;
    tickets = ticketsValid.value;
  }

  const extra = Object.create(null) as Record<string, unknown>;
  for (const [key, pair] of pairsByKey) {
    if (!KNOWN_FIELDS.has(key)) {
      extra[key] = nodeToPlainValue(pair.value);
    }
  }

  return ok({
    doc,
    rootMap,
    id: idValid.value,
    type: typeValid.value,
    title: titleValid.value,
    created: createdValid.value,
    ...(tickets !== undefined ? { tickets } : {}),
    extra,
  });
}
