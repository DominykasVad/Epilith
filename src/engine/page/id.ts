import { randomInt } from "node:crypto";
import { ID_ALPHABET, ID_LENGTH } from "./types.js";

const ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{7}$/;
const DEFAULT_MAX_ATTEMPTS = 64;

export function isValidPageId(value: string): boolean {
  return ID_PATTERN.test(value);
}

export function generatePageId(
  isInUse: (id: string) => boolean = () => false,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
): string {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(
      "maxAttempts must be a positive integer when generating a page ID.",
    );
  }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let candidate = "";
    for (let i = 0; i < ID_LENGTH; i++) {
      candidate += ID_ALPHABET.charAt(randomInt(0, ID_ALPHABET.length));
    }
    if (!isInUse(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Could not generate a unique page ID after ${maxAttempts} attempts. Check that the existing-ID predicate does not reject every candidate.`,
  );
}
