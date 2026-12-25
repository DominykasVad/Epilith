import { formatTicketsFlow, formatYamlScalar } from "./format.js";
import {
  type CreatePageInput,
  err,
  MAX_FILE_BYTES,
  MAX_HEADER_BYTES,
  ok,
  type PageResult,
} from "./types.js";
import {
  validateCreatedField,
  validateIdField,
  validateTicketsList,
  validateTitleField,
  validateTypeField,
  validateWellFormedText,
} from "./validate.js";

export function createPage(input: CreatePageInput): PageResult<string> {
  const idValid = validateIdField(input.id);
  if (!idValid.ok) return idValid;

  const typeValid = validateTypeField(input.type);
  if (!typeValid.ok) return typeValid;

  const titleValid = validateTitleField(input.title);
  if (!titleValid.ok) return titleValid;

  const createdValid = validateCreatedField(input.created);
  if (!createdValid.ok) return createdValid;

  let ticketsValid: readonly string[] | undefined;
  if (input.tickets !== undefined) {
    const validated = validateTicketsList(input.tickets);
    if (!validated.ok) return validated;
    ticketsValid = validated.value;
  }

  const headerLines = [
    `id: ${formatYamlScalar(idValid.value)}`,
    `type: ${formatYamlScalar(typeValid.value)}`,
    `title: ${formatYamlScalar(titleValid.value)}`,
    `created: ${createdValid.value}`,
  ];
  if (ticketsValid !== undefined) {
    headerLines.push(`tickets: ${formatTicketsFlow(ticketsValid)}`);
  }

  const headerContent = `${headerLines.join("\n")}\n`;
  const headerBytes = Buffer.byteLength(headerContent, "utf8");
  if (headerBytes > MAX_HEADER_BYTES) {
    return err(
      "HEADER_TOO_LARGE",
      `Generated page header is ${headerBytes} bytes, which exceeds the ${MAX_HEADER_BYTES}-byte (16 KiB) limit.`,
    );
  }

  const rawBody = input.body ?? "";
  const bodyValid = validateWellFormedText(rawBody, "body");
  if (!bodyValid.ok) return bodyValid;
  let bodyPart: string;
  if (rawBody.length === 0) {
    bodyPart = "";
  } else if (rawBody.endsWith("\n")) {
    bodyPart = rawBody;
  } else {
    bodyPart = `${rawBody}\n`;
  }

  const pageText = `---\n${headerContent}---\n${bodyPart}`;
  const totalBytes = Buffer.byteLength(pageText, "utf8");
  if (totalBytes > MAX_FILE_BYTES) {
    return err(
      "FILE_TOO_LARGE",
      `Generated page is ${totalBytes} bytes, which exceeds the ${MAX_FILE_BYTES}-byte (2 MiB) limit. Reduce the body size.`,
    );
  }

  return ok(pageText);
}
