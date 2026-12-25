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
} from "./validate.js";

interface ParsedPageSource {
  readonly split: FrontmatterSplit;
  readonly header: ParsedHeader;
}

function parseSource(text: string): PageResult<ParsedPageSource> {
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

function finalize(
  split: FrontmatterSplit,
  headerContent: string,
  closeLine: string,
  body: string,
): PageResult<string> {
  const headerBytes = Buffer.byteLength(headerContent, "utf8");
  if (headerBytes > MAX_HEADER_BYTES) {
    return err(
      "HEADER_TOO_LARGE",
      `Updated page header is ${headerBytes} bytes, which exceeds the ${MAX_HEADER_BYTES}-byte (16 KiB) limit.`,
    );
  }

  const result = split.bom + split.openLine + headerContent + closeLine + body;
  const totalBytes = Buffer.byteLength(result, "utf8");
  if (totalBytes > MAX_FILE_BYTES) {
    return err(
      "FILE_TOO_LARGE",
      `Updated page is ${totalBytes} bytes, which exceeds the ${MAX_FILE_BYTES}-byte (2 MiB) limit.`,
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

function removeFlowMapEntry(
  headerContent: string,
  rootMap: YAMLMap,
  targetPair: Pair<Scalar<string>, Node | null>,
): string {
  const items = rootMap.items;
  const index = items.indexOf(targetPair);
  const kRange = targetPair.key.range;
  const vRange = targetPair.value?.range;
  if (index === -1 || !kRange || !vRange) {
    return headerContent;
  }

  if (index > 0) {
    const prev = items[index - 1];
    const prevValueRange = isNode(prev?.value) ? prev.value.range : undefined;
    const prevKeyRange = isNode(prev?.key) ? prev.key.range : undefined;
    const prevEnd = prevValueRange?.[1] ?? prevKeyRange?.[1];
    if (prevEnd !== undefined) {
      return headerContent.slice(0, prevEnd) + headerContent.slice(vRange[1]);
    }
  }

  const next = items[index + 1];
  const nextStart = isNode(next?.key) ? next.key.range?.[0] : undefined;
  if (nextStart !== undefined) {
    return headerContent.slice(0, kRange[0]) + headerContent.slice(nextStart);
  }

  return headerContent.slice(0, kRange[0]) + headerContent.slice(vRange[1]);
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

  return finalize(split, newHeaderContent, split.closeLine, split.body);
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
  } else if (header.rootMap.flow && header.rootMap.range) {
    const closeBrace = header.rootMap.range[1] - 1;
    const sep = header.rootMap.items.length > 0 ? ", " : "";
    newHeaderContent =
      split.headerContent.slice(0, closeBrace) +
      `${sep}tickets: ${formatted}` +
      split.headerContent.slice(closeBrace);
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

  return finalize(split, newHeaderContent, split.closeLine, split.body);
}

export function removePageTickets(text: string): PageResult<string> {
  const parsed = parseSource(text);
  if (!parsed.ok) return parsed;

  const { split, header } = parsed.value;
  const existing = findRootPair(header.rootMap, "tickets");
  if (!existing) {
    return ok(text);
  }

  if (!existing.key.range || !existing.value?.range) {
    return ok(text);
  }

  let newHeaderContent: string;
  if (header.rootMap.flow) {
    newHeaderContent = removeFlowMapEntry(
      split.headerContent,
      header.rootMap,
      existing,
    );
  } else {
    const start = lineStartOffset(split.headerContent, existing.key.range[0]);
    const end = existing.value.range[2];
    newHeaderContent =
      split.headerContent.slice(0, start) + split.headerContent.slice(end);
  }

  return finalize(split, newHeaderContent, split.closeLine, split.body);
}

export function replacePageBody(
  text: string,
  newBody: string,
): PageResult<string> {
  const parsed = parseSource(text);
  if (!parsed.ok) return parsed;

  const { split } = parsed.value;
  const normalizedBody = normalizeNewLines(newBody, split.eol);
  // If the original file ended at '---' with no trailing newline, add one before a non-empty body.
  const closeLine =
    normalizedBody.length > 0 && !split.closeLine.endsWith("\n")
      ? `${split.closeLine}${split.eol}`
      : split.closeLine;

  return finalize(split, split.headerContent, closeLine, normalizedBody);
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

  const parsed = parseSource(text);
  if (!parsed.ok) return parsed;

  const { split } = parsed.value;
  const firstIndex = split.body.indexOf(oldPassage);
  if (firstIndex === -1) {
    return err(
      "PASSAGE_NOT_FOUND",
      "Old passage was not found in the page body. Check that the passage matches the current body text exactly.",
    );
  }

  if (split.body.indexOf(oldPassage, firstIndex + 1) !== -1) {
    return err(
      "PASSAGE_AMBIGUOUS",
      "Old passage matched more than once in the page body. Include more surrounding text so it matches only one place.",
    );
  }

  const normalizedNew = normalizeNewLines(newPassage, split.eol);
  const updatedBody =
    split.body.slice(0, firstIndex) +
    normalizedNew +
    split.body.slice(firstIndex + oldPassage.length);

  return finalize(split, split.headerContent, split.closeLine, updatedBody);
}
