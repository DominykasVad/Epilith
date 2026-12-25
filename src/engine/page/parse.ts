import {
  err,
  MAX_FILE_BYTES,
  ok,
  type Page,
  type PageResult,
} from "./types.js";
import { parseHeader, splitFrontmatter } from "./validate.js";
import { pageVersion } from "./version.js";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function parsePage(bytes: Uint8Array): PageResult<Page> {
  if (bytes.byteLength > MAX_FILE_BYTES) {
    return err(
      "FILE_TOO_LARGE",
      `Page file is ${bytes.byteLength} bytes, which exceeds the ${MAX_FILE_BYTES}-byte (2 MiB) limit. Reduce the file size before reading or saving.`,
    );
  }

  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    return err(
      "INVALID_UTF8",
      "Page file is not valid UTF-8. Re-save the file using UTF-8 encoding.",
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

  return ok({
    id: header.value.id,
    type: header.value.type,
    title: header.value.title,
    created: header.value.created,
    ...(header.value.tickets !== undefined
      ? { tickets: header.value.tickets }
      : {}),
    extra: header.value.extra,
    body: split.value.body,
    version: pageVersion(bytes),
  });
}
