import { isDeepStrictEqual } from "node:util";
import {
  isNode,
  isPair,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  type Scalar,
  type YAMLMap,
} from "yaml";
import { formatTicketsFlow, formatYamlScalar } from "./format.js";
import { parsePage } from "./parse.js";
import {
  err,
  MAX_FILE_BYTES,
  MAX_HEADER_BYTES,
  ok,
  type PageResult,
} from "./types.js";
import {
  type FrontmatterSplit,
  type LineEnding,
  type ParsedHeader,
  parseHeader,
  splitFrontmatter,
  validateTicketsList,
  validateTitleField,
  validateWellFormedText,
} from "./validate.js";

interface ParsedPageSource {
  readonly split: FrontmatterSplit;
  readonly header: ParsedHeader;
}

interface ExpectedPageState {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly created: string;
  readonly tickets?: readonly string[];
  readonly extra: Readonly<Record<string, unknown>>;
  readonly body: string;
  readonly changedField: string;
}

function parseSource(text: string): PageResult<ParsedPageSource> {
  if (!text.isWellFormed()) {
    return err(
      "INVALID_UTF8",
      "Page text contains unpaired UTF-16 surrogates and cannot be encoded as valid UTF-8.",
    );
  }

  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes > MAX_FILE_BYTES) {
    return err(
      "FILE_TOO_LARGE",
      `Page file is ${totalBytes} bytes, which exceeds the ${MAX_FILE_BYTES}-byte (2 MiB) limit. Reduce the file size before editing.`,
    );
  }

  const split = splitFrontmatter(text);
  if (!split.ok) {
    return split;
  }

  const header = parseHeader(split.value.headerContent);
  if (!header.ok) {
    return header;
  }

  return ok({ split: split.value, header: header.value });
}

function ticketsEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function finalize(
  split: FrontmatterSplit,
  headerContent: string,
  closeLine: string,
  body: string,
  expected: ExpectedPageState,
): PageResult<string> {
  const headerBytes = Buffer.byteLength(headerContent, "utf8");
  if (headerBytes > MAX_HEADER_BYTES) {
    return err(
      "HEADER_TOO_LARGE",
      `Updated page header is ${headerBytes} bytes, which exceeds the ${MAX_HEADER_BYTES}-byte (16 KiB) limit.`,
    );
  }

  const result = split.bom + split.openLine + headerContent + closeLine + body;
  const resultBytes = Buffer.from(result, "utf8");
  if (resultBytes.byteLength > MAX_FILE_BYTES) {
    return err(
      "FILE_TOO_LARGE",
      `Updated page is ${resultBytes.byteLength} bytes, which exceeds the ${MAX_FILE_BYTES}-byte (2 MiB) limit.`,
    );
  }

  // Re-parse the edited text to guarantee we never return an unreadable or silently altered page.
  const reparsed = parsePage(resultBytes);
  const matches =
    reparsed.ok &&
    reparsed.value.id === expected.id &&
    reparsed.value.type === expected.type &&
    reparsed.value.title === expected.title &&
    reparsed.value.created === expected.created &&
    ticketsEqual(reparsed.value.tickets, expected.tickets) &&
    isDeepStrictEqual(reparsed.value.extra, expected.extra) &&
    reparsed.value.body === expected.body;

  if (!matches) {
    return err(
      "UNSUPPORTED_LAYOUT",
      `Could not safely update "${expected.changedField}" because of the page YAML layout; the page was not changed. Simplify "${expected.changedField}" or surrounding header formatting by hand and try again.`,
      expected.changedField,
    );
  }

  return ok(result);
}

function findRootPair(
  rootMap: YAMLMap,
  keyName: string,
): Pair<Scalar<string>, Node | null> | undefined {
  for (const pair of rootMap.items) {
    if (isPair(pair) && isScalar(pair.key) && pair.key.value === keyName) {
      return pair as Pair<Scalar<string>, Node | null>;
    }
  }
  return undefined;
}

function lineStartOffset(text: string, offset: number): number {
  const prevLf = text.lastIndexOf("\n", offset - 1);
  return prevLf === -1 ? 0 : prevLf + 1;
}

function normalizeNewLines(text: string, eol: LineEnding): string {
  return eol === "\r\n" ? text.replace(/\r?\n/g, "\r\n") : text;
}

export function setPageTitle(text: string, title: string): PageResult<string> {
  const titleValid = validateTitleField(title);
  if (!titleValid.ok) return titleValid;

  const parsed = parseSource(text);
  if (!parsed.ok) return parsed;

  const { split, header } = parsed.value;
  const titlePair = findRootPair(header.rootMap, "title");
  const vRange = titlePair?.value?.range;
  if (!titlePair || !vRange) {
    return err(
      "MISSING_FIELD",
      'Missing required field "title". Add "title" to the page header.',
      "title",
    );
  }

  const encoded = formatYamlScalar(titleValid.value);
  const replacedSlice = split.headerContent.slice(vRange[0], vRange[1]);
  let trailingBreak = "";
  if (replacedSlice.endsWith("\r\n")) {
    trailingBreak = "\r\n";
  } else if (replacedSlice.endsWith("\n")) {
    trailingBreak = "\n";
  }

  const newHeaderContent =
    split.headerContent.slice(0, vRange[0]) +
    encoded +
    trailingBreak +
    split.headerContent.slice(vRange[1]);

  return finalize(split, newHeaderContent, split.closeLine, split.body, {
    id: header.id,
    type: header.type,
    title: titleValid.value,
    created: header.created,
    ...(header.tickets !== undefined ? { tickets: header.tickets } : {}),
    extra: header.extra,
    body: split.body,
    changedField: "title",
  });
}

export function setPageTickets(
  text: string,
  tickets: readonly string[],
): PageResult<string> {
  const ticketsValid = validateTicketsList(tickets);
  if (!ticketsValid.ok) return ticketsValid;

  const parsed = parseSource(text);
  if (!parsed.ok) return parsed;

  const { split, header } = parsed.value;
  const formatted = formatTicketsFlow(ticketsValid.value);
  const existing = findRootPair(header.rootMap, "tickets");

  let newHeaderContent: string;
  if (existing?.key.range && existing.value?.range) {
    const kRange = existing.key.range;
    const vRange = existing.value.range;

    if (isSeq(existing.value) && existing.value.flow) {
      newHeaderContent =
        split.headerContent.slice(0, vRange[0]) +
        formatted +
        split.headerContent.slice(vRange[1]);
    } else {
      const keySlice = split.headerContent.slice(kRange[0], kRange[1]);
      newHeaderContent =
        split.headerContent.slice(0, kRange[0]) +
        `${keySlice}: ${formatted}${split.eol}` +
        split.headerContent.slice(vRange[2]);
    }
  } else {
    const firstKey = header.rootMap.items[0]?.key;
    const firstKeyRange = isNode(firstKey) ? firstKey.range : undefined;
    const indent =
      firstKeyRange != null
        ? split.headerContent.slice(
            lineStartOffset(split.headerContent, firstKeyRange[0]),
            firstKeyRange[0],
          )
        : "";
    const prefix =
      split.headerContent.length === 0 || split.headerContent.endsWith("\n")
        ? split.headerContent
        : `${split.headerContent}${split.eol}`;
    newHeaderContent = `${prefix}${indent}tickets: ${formatted}${split.eol}`;
  }

  return finalize(split, newHeaderContent, split.closeLine, split.body, {
    id: header.id,
    type: header.type,
    title: header.title,
    created: header.created,
    tickets: ticketsValid.value,
    extra: header.extra,
    body: split.body,
    changedField: "tickets",
  });
}

export function removePageTickets(text: string): PageResult<string> {
  const parsed = parseSource(text);
  if (!parsed.ok) return parsed;

  const { split, header } = parsed.value;
  const existing = findRootPair(header.rootMap, "tickets");
  if (!existing?.key.range || !existing.value?.range) {
    return ok(text);
  }

  const start = lineStartOffset(split.headerContent, existing.key.range[0]);
  const end = existing.value.range[2];
  const newHeaderContent =
    split.headerContent.slice(0, start) + split.headerContent.slice(end);

  return finalize(split, newHeaderContent, split.closeLine, split.body, {
    id: header.id,
    type: header.type,
    title: header.title,
    created: header.created,
    extra: header.extra,
    body: split.body,
    changedField: "tickets",
  });
}

export function replacePageBody(
  text: string,
  newBody: string,
): PageResult<string> {
  const bodyValid = validateWellFormedText(newBody, "body");
  if (!bodyValid.ok) return bodyValid;

  const parsed = parseSource(text);
  if (!parsed.ok) return parsed;

  const { split, header } = parsed.value;
  const normalizedBody = normalizeNewLines(newBody, split.eol);
  // If the original file ended at '---' with no trailing newline, add one before a non-empty body.
  const closeLine =
    normalizedBody.length > 0 && !split.closeLine.endsWith("\n")
      ? `${split.closeLine}${split.eol}`
      : split.closeLine;

  return finalize(split, split.headerContent, closeLine, normalizedBody, {
    id: header.id,
    type: header.type,
    title: header.title,
    created: header.created,
    ...(header.tickets !== undefined ? { tickets: header.tickets } : {}),
    extra: header.extra,
    body: normalizedBody,
    changedField: "body",
  });
}

export function replacePagePassage(
  text: string,
  oldPassage: string,
  newPassage: string,
): PageResult<string> {
  if (oldPassage.length === 0) {
    return err(
      "EMPTY_PASSAGE",
      "Old passage must not be empty. Provide the exact text in the page body to replace.",
    );
  }

  const oldValid = validateWellFormedText(oldPassage, "oldPassage");
  if (!oldValid.ok) return oldValid;

  const newValid = validateWellFormedText(newPassage, "newPassage");
  if (!newValid.ok) return newValid;

  const parsed = parseSource(text);
  if (!parsed.ok) return parsed;

  const { split, header } = parsed.value;
  const normalizedOld = normalizeNewLines(oldPassage, split.eol);
  const firstIndex = split.body.indexOf(normalizedOld);
  if (firstIndex === -1) {
    return err(
      "PASSAGE_NOT_FOUND",
      "Old passage was not found in the page body. Check that the passage matches the current body text exactly.",
    );
  }

  if (split.body.indexOf(normalizedOld, firstIndex + 1) !== -1) {
    return err(
      "PASSAGE_AMBIGUOUS",
      "Old passage matched more than once in the page body. Include more surrounding text so it matches only one place.",
    );
  }

  const normalizedNew = normalizeNewLines(newPassage, split.eol);
  const updatedBody =
    split.body.slice(0, firstIndex) +
    normalizedNew +
    split.body.slice(firstIndex + normalizedOld.length);

  return finalize(split, split.headerContent, split.closeLine, updatedBody, {
    id: header.id,
    type: header.type,
    title: header.title,
    created: header.created,
    ...(header.tickets !== undefined ? { tickets: header.tickets } : {}),
    extra: header.extra,
    body: updatedBody,
    changedField: "body",
  });
}
