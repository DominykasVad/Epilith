import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  generatePageId,
  ID_ALPHABET,
  ID_LENGTH,
  isValidPageId,
  pageVersion,
} from "../../../src/engine/index.js";

describe("generatePageId", () => {
  it("generates 7-character upper-case IDs strictly from the allowed alphabet", () => {
    const allowed = new Set(ID_ALPHABET.split(""));
    const forbidden = ["I", "L", "O", "U"];

    for (let i = 0; i < 200; i++) {
      const id = generatePageId();
      expect(id).toHaveLength(ID_LENGTH);
      expect(isValidPageId(id)).toBe(true);
      for (const ch of id) {
        expect(allowed.has(ch)).toBe(true);
        expect(forbidden).not.toContain(ch);
      }
    }
  });

  it("retries when a generated ID clashes with an existing one", () => {
    const attempted: string[] = [];
    const id = generatePageId((candidate) => {
      attempted.push(candidate);
      return attempted.length <= 3;
    });

    expect(attempted).toHaveLength(4);
    expect(id).toBe(attempted[3]);
    expect(isValidPageId(id)).toBe(true);
  });

  it("throws when all attempts clash", () => {
    expect(() => generatePageId(() => true, 5)).toThrow(/5 attempts/);
  });

  it("rejects invalid maxAttempts values", () => {
    expect(() => generatePageId(() => false, 0)).toThrow(RangeError);
    expect(() => generatePageId(() => false, -1)).toThrow(RangeError);
  });
});

describe("pageVersion", () => {
  it("computes the SHA-256 hash of raw file bytes as lower-case hex", () => {
    const bytes = new TextEncoder().encode("hello epilith\r\n");
    const expected = createHash("sha256").update(bytes).digest("hex");

    const version = pageVersion(bytes);
    expect(version).toBe(expected);
    expect(version).toMatch(/^[0-9a-f]{64}$/);
  });
});
