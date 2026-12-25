import { describe, expect, it } from "vitest";
import { parse as parseCoreYaml } from "yaml";
import { createPage, parsePage } from "../../../src/engine/index.js";

const encoder = new TextEncoder();
const toBytes = (text: string): Uint8Array => encoder.encode(text);

describe("createPage", () => {
  it("emits fields in canonical order with a final newline", () => {
    const created = createPage({
      id: "P7K2MXA",
      type: "spec",
      title: "Epilith concept",
      created: "2026-12-25",
      tickets: ["446S4N6"],
      body: "Text in Markdown.",
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.value).toBe(
      [
        "---",
        "id: P7K2MXA",
        "type: spec",
        "title: Epilith concept",
        "created: 2026-12-25",
        "tickets: [446S4N6]",
        "---",
        "Text in Markdown.",
        "",
      ].join("\n"),
    );

    const parsed = parsePage(toBytes(created.value));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.id).toBe("P7K2MXA");
      expect(parsed.value.tickets).toEqual(["446S4N6"]);
      expect(parsed.value.body).toBe("Text in Markdown.\n");
    }
  });

  it("omits tickets when undefined and preserves a single final newline for empty or trailing-LF bodies", () => {
    const emptyBody = createPage({
      id: "P7K2MXA",
      type: "note",
      title: "Empty body",
      created: "2026-12-25",
    });
    expect(emptyBody.ok).toBe(true);
    if (emptyBody.ok) {
      expect(emptyBody.value).toBe(
        [
          "---",
          "id: P7K2MXA",
          "type: note",
          "title: Empty body",
          "created: 2026-12-25",
          "---",
          "",
        ].join("\n"),
      );
    }

    const withNewline = createPage({
      id: "P7K2MXA",
      type: "note",
      title: "Already terminated",
      created: "2026-12-25",
      body: "Line 1\n",
    });
    expect(withNewline.ok).toBe(true);
    if (withNewline.ok) {
      expect(withNewline.value.endsWith("Line 1\n")).toBe(true);
      expect(withNewline.value.endsWith("Line 1\n\n")).toBe(false);
    }
  });

  it("quotes values that plain YAML would read as non-text", () => {
    const created = createPage({
      id: "123E456",
      type: "spec",
      title: "true",
      created: "2026-12-25",
      tickets: ["1234567", "123E456", "0012345", "446S4N6"],
      body: "Body",
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.value).toContain('id: "123E456"');
    expect(created.value).toContain('title: "true"');
    expect(created.value).toContain(
      'tickets: ["1234567", "123E456", "0012345", 446S4N6]',
    );

    // Even a standard YAML core-schema parser reads every written field as text.
    const yamlSection = created.value.split("---\n")[1] ?? "";
    const coreParsed = parseCoreYaml(yamlSection) as Record<string, unknown>;
    expect(coreParsed.id).toBe("123E456");
    expect(coreParsed.title).toBe("true");
    expect(coreParsed.tickets).toEqual([
      "1234567",
      "123E456",
      "0012345",
      "446S4N6",
    ]);

    const reparsed = parsePage(toBytes(created.value));
    expect(reparsed.ok).toBe(true);
    if (reparsed.ok) {
      expect(reparsed.value.id).toBe("123E456");
      expect(reparsed.value.title).toBe("true");
      expect(reparsed.value.tickets).toEqual([
        "1234567",
        "123E456",
        "0012345",
        "446S4N6",
      ]);
    }
  });

  it("refuses invalid fields and names the offending field", () => {
    const badId = createPage({
      id: "INVALID",
      type: "spec",
      title: "Ok",
      created: "2026-12-25",
    });
    expect(badId.ok).toBe(false);
    if (!badId.ok) {
      expect(badId.error.field).toBe("id");
      expect(badId.error.message).toContain("id");
    }

    const badTitle = createPage({
      id: "P7K2MXA",
      type: "spec",
      title: "Line 1\nLine 2",
      created: "2026-12-25",
    });
    expect(badTitle.ok).toBe(false);
    if (!badTitle.ok) {
      expect(badTitle.error.field).toBe("title");
      expect(badTitle.error.message).toContain("title");
    }

    const badDate = createPage({
      id: "P7K2MXA",
      type: "spec",
      title: "Ok",
      created: "2026-02-29",
    });
    expect(badDate.ok).toBe(false);
    if (!badDate.ok) {
      expect(badDate.error.field).toBe("created");
      expect(badDate.error.message).toContain("created");
    }

    const badTickets = createPage({
      id: "P7K2MXA",
      type: "spec",
      title: "Ok",
      created: "2026-12-25",
      tickets: ["446S4N6", "BAD"],
    });
    expect(badTickets.ok).toBe(false);
    if (!badTickets.ok) {
      expect(badTickets.error.field).toBe("tickets");
      expect(badTickets.error.message).toContain("tickets");
    }
  });

  it("handles emoji title length and refuses control characters and unpaired surrogates", () => {
    const emoji150 = "😀".repeat(150);
    const createdEmoji = createPage({
      id: "P7K2MXA",
      type: "spec",
      title: emoji150,
      created: "2026-12-25",
    });
    expect(createdEmoji.ok).toBe(true);

    const tooLongEmoji = createPage({
      id: "P7K2MXA",
      type: "spec",
      title: "😀".repeat(201),
      created: "2026-12-25",
    });
    expect(tooLongEmoji.ok).toBe(false);
    if (!tooLongEmoji.ok) {
      expect(tooLongEmoji.error.field).toBe("title");
    }

    for (const badChar of ["\u0000", "\u001f", "\u007f", "\u0085", "\u009f"]) {
      const ctrlRes = createPage({
        id: "P7K2MXA",
        type: "spec",
        title: `Bad${badChar}title`,
        created: "2026-12-25",
      });
      expect(ctrlRes.ok).toBe(false);
      if (!ctrlRes.ok) {
        expect(ctrlRes.error.field).toBe("title");
        expect(ctrlRes.error.message).toMatch(/control/i);
      }
    }

    const badTitleSurrogate = createPage({
      id: "P7K2MXA",
      type: "spec",
      title: "Broken \uD800 title",
      created: "2026-12-25",
    });
    expect(badTitleSurrogate.ok).toBe(false);
    if (!badTitleSurrogate.ok) {
      expect(badTitleSurrogate.error.field).toBe("title");
      expect(badTitleSurrogate.error.message).toMatch(/surrogate/i);
    }

    const badBodySurrogate = createPage({
      id: "P7K2MXA",
      type: "spec",
      title: "Valid",
      created: "2026-12-25",
      body: "Broken \uDC00 body",
    });
    expect(badBodySurrogate.ok).toBe(false);
    if (!badBodySurrogate.ok) {
      expect(badBodySurrogate.error.field).toBe("body");
      expect(badBodySurrogate.error.message).toMatch(/surrogate/i);
    }
  });
});
