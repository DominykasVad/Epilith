import { describe, expect, it } from "vitest";
import {
  MAX_FILE_BYTES,
  MAX_HEADER_BYTES,
  pageVersion,
  parsePage,
} from "../../../src/engine/index.js";

const encoder = new TextEncoder();
const toBytes = (text: string): Uint8Array => encoder.encode(text);

const VALID_PAGE = [
  "---",
  "id: P7K2MXA",
  "type: spec",
  "title: Epilith concept",
  "created: 2026-12-25",
  "tickets: [446S4N6]",
  "---",
  "Text in Markdown.",
  "",
].join("\n");

describe("parsePage", () => {
  it("parses a valid page with all known fields and computes its version", () => {
    const bytes = toBytes(VALID_PAGE);
    const result = parsePage(bytes);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.id).toBe("P7K2MXA");
    expect(result.value.type).toBe("spec");
    expect(result.value.title).toBe("Epilith concept");
    expect(result.value.created).toBe("2026-12-25");
    expect(result.value.tickets).toEqual(["446S4N6"]);
    expect(result.value.extra).toEqual({});
    expect(result.value.body).toBe("Text in Markdown.\n");
    expect(result.value.version).toBe(pageVersion(bytes));
  });

  it("allows optional tickets to be omitted or empty, arbitrary types, and unknown fields", () => {
    const text = [
      "---",
      "id: P7K2MXA",
      "type: adr-draft-2",
      "title: Decision record",
      "created: 2024-02-29",
      "status: accepted",
      "owners: [alice, bob]",
      "nested:",
      "  flag: true",
      "---",
      "Body text.",
    ].join("\n");

    const result = parsePage(toBytes(text));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.type).toBe("adr-draft-2");
    expect(result.value.tickets).toBeUndefined();
    expect(result.value.extra).toEqual({
      status: "accepted",
      owners: ["alice", "bob"],
      nested: { flag: "true" },
    });
    expect(result.value.body).toBe("Body text.");

    const emptyTickets = parsePage(
      toBytes(
        "---\nid: P7K2MXA\ntype: a\ntitle: T\ncreated: 2000-02-29\ntickets: []\n---\n",
      ),
    );
    expect(emptyTickets.ok).toBe(true);
    if (emptyTickets.ok) {
      expect(emptyTickets.value.tickets).toEqual([]);
    }
  });

  it("reads numeric-looking and boolean-looking values strictly as text via failsafe schema", () => {
    const text = [
      "---",
      "id: 1234567",
      "type: spec",
      "title: true",
      "created: 2026-12-25",
      "tickets: [1234567, 123E456, 0012345]",
      "extra_num: 123E456",
      "extra_oct: 0012345",
      "extra_bool: true",
      "---",
      "Body\n",
    ].join("\n");

    const result = parsePage(toBytes(text));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.id).toBe("1234567");
    expect(result.value.title).toBe("true");
    expect(result.value.created).toBe("2026-12-25");
    expect(result.value.tickets).toEqual(["1234567", "123E456", "0012345"]);
    expect(result.value.extra).toEqual({
      extra_num: "123E456",
      extra_oct: "0012345",
      extra_bool: "true",
    });
  });

  it("accepts a UTF-8 BOM and CRLF line endings while preserving raw body", () => {
    const crlf = [
      "\uFEFF---",
      "id: 123E456",
      "type: spec",
      "title: CRLF page",
      "created: 2026-12-25",
      "---",
      "",
      "Line 1",
      "---",
      "Line 2",
    ].join("\r\n");

    const bytes = toBytes(crlf);
    const result = parsePage(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.id).toBe("123E456");
    expect(result.value.body).toBe("\r\nLine 1\r\n---\r\nLine 2");
    expect(result.value.version).toBe(pageVersion(bytes));
  });

  it("preserves bodies that start with an empty line, are empty, or have no final newline", () => {
    const header =
      "---\nid: P7K2MXA\ntype: spec\ntitle: Body test\ncreated: 2026-12-25\n";

    const leadingEmpty = parsePage(toBytes(`${header}---\n\nParagraph\n`));
    expect(leadingEmpty.ok && leadingEmpty.value.body).toBe("\nParagraph\n");

    const emptyWithNl = parsePage(toBytes(`${header}---\n`));
    expect(emptyWithNl.ok && emptyWithNl.value.body).toBe("");

    const emptyNoNl = parsePage(toBytes(`${header}---`));
    expect(emptyNoNl.ok && emptyNoNl.value.body).toBe("");

    const noFinalNl = parsePage(toBytes(`${header}---\nNo newline`));
    expect(noFinalNl.ok && noFinalNl.value.body).toBe("No newline");
  });

  it("refuses files without a header or with an unclosed header", () => {
    for (const bad of [
      "",
      "Just markdown\n",
      " ---\nid: P7K2MXA\n---\n",
      "---foo\n",
    ]) {
      const result = parsePage(toBytes(bad));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("MISSING_HEADER");
        expect(result.error.message).toMatch(/header/i);
      }
    }

    for (const unclosed of [
      "---",
      "---\nid: P7K2MXA\ntype: spec\n",
      "---\nid: P7K2MXA\n---extra\n",
    ]) {
      const result = parsePage(toBytes(unclosed));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("UNCLOSED_HEADER");
        expect(result.error.message).toMatch(/closed/i);
      }
    }
  });

  it("refuses missing required fields and names the missing field", () => {
    const fields = ["id", "type", "title", "created"] as const;
    for (const omitted of fields) {
      const lines = [
        "---",
        ...(omitted !== "id" ? ["id: P7K2MXA"] : []),
        ...(omitted !== "type" ? ["type: spec"] : []),
        ...(omitted !== "title" ? ["title: Hello"] : []),
        ...(omitted !== "created" ? ["created: 2026-12-25"] : []),
        "---",
        "",
      ];
      const result = parsePage(toBytes(lines.join("\n")));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("MISSING_FIELD");
        expect(result.error.field).toBe(omitted);
        expect(result.error.message).toContain(omitted);
      }
    }
  });

  it("refuses invalid id values and names id in the error", () => {
    const badIds = [
      "P7K2MX", // too short
      "P7K2MXAA", // too long
      "p7k2mxa", // lowercase
      "P7K2MXI", // forbidden I
      "P7K2MXL", // forbidden L
      "P7K2MXO", // forbidden O
      "P7K2MXU", // forbidden U
      "", // empty
      "[P7K2MXA]", // sequence
    ];
    for (const badId of badIds) {
      const text = `---\nid: ${badId}\ntype: spec\ntitle: Hello\ncreated: 2026-12-25\n---\n`;
      const result = parsePage(toBytes(text));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("INVALID_FIELD");
        expect(result.error.field).toBe("id");
        expect(result.error.message).toContain("id");
      }
    }
  });

  it("refuses invalid type values and names type in the error", () => {
    const valid32 = `a${"b".repeat(31)}`;
    const okRes = parsePage(
      toBytes(
        `---\nid: P7K2MXA\ntype: ${valid32}\ntitle: Hello\ncreated: 2026-12-25\n---\n`,
      ),
    );
    expect(okRes.ok).toBe(true);

    const badTypes = [
      "1spec",
      "-spec",
      "Spec",
      "my_spec",
      `a${"b".repeat(32)}`, // 33 chars
      "",
      "[spec]",
    ];
    for (const badType of badTypes) {
      const text = `---\nid: P7K2MXA\ntype: ${badType}\ntitle: Hello\ncreated: 2026-12-25\n---\n`;
      const result = parsePage(toBytes(text));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("INVALID_FIELD");
        expect(result.error.field).toBe("type");
        expect(result.error.message).toContain("type");
      }
    }
  });

  it("refuses invalid title values and names title in the error", () => {
    const valid200 = `  ${"a".repeat(200)}  `;
    const okRes = parsePage(
      toBytes(
        `---\nid: P7K2MXA\ntype: spec\ntitle: "${valid200}"\ncreated: 2026-12-25\n---\n`,
      ),
    );
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.value.title).toBe("a".repeat(200));
    }

    const badTitles = [
      "",
      '"   "',
      `"${"a".repeat(201)}"`,
      '"line 1\\nline 2"',
      '"line 1\\rline 2"',
      "|\n  line 1\n  line 2",
      "[Title]",
    ];
    for (const badTitle of badTitles) {
      const text = `---\nid: P7K2MXA\ntype: spec\ntitle: ${badTitle}\ncreated: 2026-12-25\n---\n`;
      const result = parsePage(toBytes(text));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("INVALID_FIELD");
        expect(result.error.field).toBe("title");
        expect(result.error.message).toContain("title");
      }
    }
  });

  it("refuses invalid created calendar dates and names created in the error", () => {
    const badDates = [
      "2026-2-5",
      "2026/12/25",
      "2026-12-25T00:00:00Z",
      "2026-02-29",
      "1900-02-29",
      "2026-04-31",
      "2026-13-01",
      "2026-00-10",
      "2026-01-00",
      "0000-01-01",
      "",
      "[2026-12-25]",
    ];
    for (const badDate of badDates) {
      const text = `---\nid: P7K2MXA\ntype: spec\ntitle: Hello\ncreated: ${badDate}\n---\n`;
      const result = parsePage(toBytes(text));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("INVALID_FIELD");
        expect(result.error.field).toBe("created");
        expect(result.error.message).toContain("created");
      }
    }
  });

  it("refuses invalid tickets values and names tickets in the error", () => {
    const badTickets = [
      "446S4N6",
      "",
      "{ a: 446S4N6 }",
      "[446S4N6, INVALID]",
      "[446S4N6, 446s4n6]",
      "[[446S4N6]]",
    ];
    for (const bad of badTickets) {
      const text = `---\nid: P7K2MXA\ntype: spec\ntitle: Hello\ncreated: 2026-12-25\ntickets: ${bad}\n---\n`;
      const result = parsePage(toBytes(text));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("INVALID_FIELD");
        expect(result.error.field).toBe("tickets");
        expect(result.error.message).toContain("tickets");
      }
    }
  });

  it("refuses duplicate fields and names the duplicated field", () => {
    const dupTop = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: First",
      "title: Second",
      "created: 2026-12-25",
      "---",
      "",
    ].join("\n");

    const topRes = parsePage(toBytes(dupTop));
    expect(topRes.ok).toBe(false);
    if (!topRes.ok) {
      expect(topRes.error.code).toBe("DUPLICATE_FIELD");
      expect(topRes.error.field).toBe("title");
      expect(topRes.error.message).toContain("title");
    }

    const dupNested = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: Hello",
      "created: 2026-12-25",
      "meta:",
      "  owner: alice",
      "  owner: bob",
      "---",
      "",
    ].join("\n");

    const nestedRes = parsePage(toBytes(dupNested));
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) {
      expect(nestedRes.error.code).toBe("DUPLICATE_FIELD");
      expect(nestedRes.error.message).toContain("owner");
    }
  });

  it("refuses YAML anchors, aliases, and custom tags and names the field", () => {
    const withAnchor = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: &t Hello",
      "created: 2026-12-25",
      "---",
      "",
    ].join("\n");
    const anchorRes = parsePage(toBytes(withAnchor));
    expect(anchorRes.ok).toBe(false);
    if (!anchorRes.ok) {
      expect(anchorRes.error.code).toBe("DISALLOWED_YAML_FEATURE");
      expect(anchorRes.error.field).toBe("title");
      expect(anchorRes.error.message).toContain("title");
      expect(anchorRes.error.message).toMatch(/anchor/i);
    }

    const withAlias = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: Hello",
      "created: 2026-12-25",
      "note: *missing",
      "---",
      "",
    ].join("\n");
    const aliasRes = parsePage(toBytes(withAlias));
    expect(aliasRes.ok).toBe(false);
    if (!aliasRes.ok) {
      expect(aliasRes.error.code).toBe("DISALLOWED_YAML_FEATURE");
      expect(aliasRes.error.field).toBe("note");
      expect(aliasRes.error.message).toContain("note");
      expect(aliasRes.error.message).toMatch(/alias/i);
    }

    for (const tagSyntax of ["!custom Hello", "!!str Hello", "!!int 123"]) {
      const withTag = [
        "---",
        "id: P7K2MXA",
        "type: spec",
        `title: ${tagSyntax}`,
        "created: 2026-12-25",
        "---",
        "",
      ].join("\n");
      const tagRes = parsePage(toBytes(withTag));
      expect(tagRes.ok).toBe(false);
      if (!tagRes.ok) {
        expect(tagRes.error.code).toBe("DISALLOWED_YAML_FEATURE");
        expect(tagRes.error.field).toBe("title");
        expect(tagRes.error.message).toContain("title");
        expect(tagRes.error.message).toMatch(/tag/i);
      }
    }
  });

  it("enforces the 16 KiB header limit and 2 MiB file limit", () => {
    const baseHeader =
      "id: P7K2MXA\ntype: spec\ntitle: Size test\ncreated: 2026-12-25\nextra: ";
    const exactPad =
      MAX_HEADER_BYTES - Buffer.byteLength(`${baseHeader}\n`, "utf8");
    const exactHeaderPage = `---\n${baseHeader}${"a".repeat(exactPad)}\n---\nBody\n`;
    expect(parsePage(toBytes(exactHeaderPage)).ok).toBe(true);

    const overHeaderPage = `---\n${baseHeader}${"a".repeat(exactPad + 1)}\n---\nBody\n`;
    const overHeaderRes = parsePage(toBytes(overHeaderPage));
    expect(overHeaderRes.ok).toBe(false);
    if (!overHeaderRes.ok) {
      expect(overHeaderRes.error.code).toBe("HEADER_TOO_LARGE");
      expect(overHeaderRes.error.message).toMatch(/16 KiB/i);
    }

    const prefix =
      "---\nid: P7K2MXA\ntype: spec\ntitle: File size\ncreated: 2026-12-25\n---\n";
    const exactBodyLen = MAX_FILE_BYTES - Buffer.byteLength(prefix, "utf8");
    expect(parsePage(toBytes(prefix + "b".repeat(exactBodyLen))).ok).toBe(true);

    const overFileRes = parsePage(
      toBytes(prefix + "b".repeat(exactBodyLen + 1)),
    );
    expect(overFileRes.ok).toBe(false);
    if (!overFileRes.ok) {
      expect(overFileRes.error.code).toBe("FILE_TOO_LARGE");
      expect(overFileRes.error.message).toMatch(/2 MiB/i);
    }
  });

  it("refuses invalid UTF-8 bytes", () => {
    const prefix = toBytes(
      "---\nid: P7K2MXA\ntype: spec\ntitle: Bad UTF-8\ncreated: 2026-12-25\n---\n",
    );
    const badSequences = [
      new Uint8Array([...prefix, 0xff, 0xfe]),
      new Uint8Array([...prefix, 0xc3, 0x28]),
      new Uint8Array([...prefix, 0xe2, 0x82]),
    ];
    for (const bytes of badSequences) {
      const result = parsePage(bytes);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("INVALID_UTF8");
        expect(result.error.message).toMatch(/UTF-8/i);
      }
    }
  });

  it("stores unknown fields without prototype pollution", () => {
    const text = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: Safe extra",
      "created: 2026-12-25",
      "__proto__:",
      "  polluted: yes",
      "---",
      "",
    ].join("\n");

    const result = parsePage(toBytes(text));
    expect(result.ok).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses top-level inline brace headers while still allowing flow tickets lists", () => {
    const flowHeader =
      "---\n{id: P7K2MXA, type: spec, title: Inline, created: 2026-12-25}\n---\nBody\n";
    const result = parsePage(toBytes(flowHeader));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_YAML");
      expect(result.error.message).toMatch(/one field per line/i);
    }
  });

  it("counts title length by Unicode characters and refuses control characters", () => {
    const emoji150 = "😀".repeat(150);
    const emoji200 = "😀".repeat(200);
    const emoji201 = "😀".repeat(201);

    const ok150 = parsePage(
      toBytes(
        `---\nid: P7K2MXA\ntype: spec\ntitle: ${emoji150}\ncreated: 2026-12-25\n---\n`,
      ),
    );
    expect(ok150.ok && ok150.value.title).toBe(emoji150);

    const ok200 = parsePage(
      toBytes(
        `---\nid: P7K2MXA\ntype: spec\ntitle: ${emoji200}\ncreated: 2026-12-25\n---\n`,
      ),
    );
    expect(ok200.ok && ok200.value.title).toBe(emoji200);

    const bad201 = parsePage(
      toBytes(
        `---\nid: P7K2MXA\ntype: spec\ntitle: ${emoji201}\ncreated: 2026-12-25\n---\n`,
      ),
    );
    expect(bad201.ok).toBe(false);
    if (!bad201.ok) {
      expect(bad201.error.code).toBe("INVALID_FIELD");
      expect(bad201.error.field).toBe("title");
    }

    const controlTitles = [
      '"has\\0null"',
      '"has\\ttab"',
      '"has\\x1funit"',
      '"has\\x7fdel"',
      '"has\\Nnel"',
      '"has\\x9fapc"',
    ];
    for (const ctrl of controlTitles) {
      const res = parsePage(
        toBytes(
          `---\nid: P7K2MXA\ntype: spec\ntitle: ${ctrl}\ncreated: 2026-12-25\n---\n`,
        ),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_FIELD");
        expect(res.error.field).toBe("title");
        expect(res.error.message).toContain("title");
      }
    }
  });
});
