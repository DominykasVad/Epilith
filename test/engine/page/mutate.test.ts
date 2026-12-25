import { describe, expect, it } from "vitest";
import { parse as parseCoreYaml } from "yaml";
import {
  parsePage,
  removePageTickets,
  replacePageBody,
  replacePagePassage,
  setPageTickets,
  setPageTitle,
} from "../../../src/engine/index.js";

const encoder = new TextEncoder();
const toBytes = (text: string): Uint8Array => encoder.encode(text);

describe("page mutations", () => {
  it("leaves every other byte alone when changing title on a complex CRLF page with comments, unknown fields, unusual spacing, quotes, and --- in body", () => {
    const beforeTitle = [
      "\uFEFF---",
      "# Leading header comment",
      "custom_first:   'keep single quotes'  # keep inline",
      'id:    "P7K2MXA"',
      "type:  spec",
      "title:    'Old title'   # title comment",
    ].join("\r\n");

    const afterTitle = [
      "",
      "# Between fields",
      "created:   2026-12-25",
      "tickets:   [446S4N6]",
      "nested_unknown:",
      '  key:   "kept"',
      "---",
      "",
      "Intro paragraph.",
      "---",
      "Section after horizontal rule",
      "No final newline",
    ].join("\r\n");

    const original = `${beforeTitle}${afterTitle}`;
    const parsedBefore = parsePage(toBytes(original));
    expect(parsedBefore.ok).toBe(true);

    const updated = setPageTitle(original, "New title");
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;

    const expected = original.replace("'Old title'", "New title");
    expect(updated.value).toBe(expected);

    const parsedAfter = parsePage(toBytes(updated.value));
    expect(parsedAfter.ok).toBe(true);
    if (parsedAfter.ok && parsedBefore.ok) {
      expect(parsedAfter.value.title).toBe("New title");
      expect(parsedAfter.value.id).toBe(parsedBefore.value.id);
      expect(parsedAfter.value.extra).toEqual(parsedBefore.value.extra);
      expect(parsedAfter.value.body).toBe(parsedBefore.value.body);
    }
  });

  it("preserves 1234567, 123E456, 0012345, and true across read, change, and read again", () => {
    const original = [
      "---",
      "id: 1234567",
      "type: spec",
      "title: 0012345",
      "created: 2026-12-25",
      "tickets: [1234567, 123E456, 0012345]",
      "flag: true",
      "---",
      "Body\n",
    ].join("\n");

    const first = parsePage(toBytes(original));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.id).toBe("1234567");
    expect(first.value.title).toBe("0012345");
    expect(first.value.tickets).toEqual(["1234567", "123E456", "0012345"]);
    expect(first.value.extra.flag).toBe("true");

    for (const trickyTitle of ["1234567", "123E456", "0012345", "true"]) {
      const changed = setPageTitle(original, trickyTitle);
      expect(changed.ok).toBe(true);
      if (!changed.ok) return;

      // New value must be quoted so plain YAML reads it as text too.
      expect(changed.value).toContain(`title: "${trickyTitle}"`);

      const yamlHeader = changed.value.split("---\n")[1] ?? "";
      const coreTitle = (parseCoreYaml(yamlHeader) as Record<string, unknown>)
        .title;
      expect(coreTitle).toBe(trickyTitle);

      const reparsed = parsePage(toBytes(changed.value));
      expect(reparsed.ok).toBe(true);
      if (!reparsed.ok) return;
      expect(reparsed.value.id).toBe("1234567");
      expect(reparsed.value.title).toBe(trickyTitle);
      expect(reparsed.value.tickets).toEqual(["1234567", "123E456", "0012345"]);
      expect(reparsed.value.extra.flag).toBe("true");
    }

    const updatedTickets = setPageTickets(original, [
      "1234567",
      "123E456",
      "0012345",
    ]);
    expect(updatedTickets.ok).toBe(true);
    if (!updatedTickets.ok) return;
    expect(updatedTickets.value).toContain(
      'tickets: ["1234567", "123E456", "0012345"]',
    );

    const reparsedTickets = parsePage(toBytes(updatedTickets.value));
    expect(reparsedTickets.ok).toBe(true);
    if (reparsedTickets.ok) {
      expect(reparsedTickets.value.tickets).toEqual([
        "1234567",
        "123E456",
        "0012345",
      ]);
    }
  });

  it("keeps leading empty line, empty body, and missing final newline intact across header edits", () => {
    const base =
      "---\nid: P7K2MXA\ntype: spec\ntitle: Before\ncreated: 2026-12-25\n";

    const cases = [
      `${base}---\n\nStarts empty\n`,
      `${base}---\n`,
      `${base}---`,
      `${base}---\nNo final newline`,
    ];

    for (const input of cases) {
      const changed = setPageTitle(input, "After");
      expect(changed.ok).toBe(true);
      if (!changed.ok) return;
      expect(changed.value).toBe(
        input.replace("title: Before", "title: After"),
      );
    }
  });

  it("adds, updates, and removes tickets while preserving CRLF and surrounding comments", () => {
    const crlfNoTickets = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: CRLF test",
      "created: 2026-12-25",
      "---",
      "Body line\r\n",
    ].join("\r\n");

    const added = setPageTickets(crlfNoTickets, ["446S4N6", "1234567"]);
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.value).toBe(
      [
        "---",
        "id: P7K2MXA",
        "type: spec",
        "title: CRLF test",
        "created: 2026-12-25",
        'tickets: [446S4N6, "1234567"]',
        "---",
        "Body line\r\n",
      ].join("\r\n"),
    );

    // Updating an existing flow list preserves inline comment and spacing.
    const withComment = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: Flow",
      "created: 2026-12-25",
      "tickets:   [446S4N6]   # keep me",
      "---",
      "Body\n",
    ].join("\n");
    const updatedFlow = setPageTickets(withComment, ["P7K2MXA"]);
    expect(updatedFlow.ok).toBe(true);
    if (updatedFlow.ok) {
      expect(updatedFlow.value).toBe(
        withComment.replace("[446S4N6]", "[P7K2MXA]"),
      );
    }

    // Removing a block-style tickets list removes all its lines cleanly and keeps comments before and after.
    const withBlockTickets = [
      "---",
      "id: P7K2MXA",
      "# comment before tickets",
      "tickets:",
      "  - 446S4N6",
      "  - 123E456",
      "# comment after tickets",
      "type: spec",
      "title: Block",
      "created: 2026-12-25",
      "---",
      "Body\r\n",
    ].join("\r\n");

    const removed = removePageTickets(withBlockTickets);
    expect(removed.ok).toBe(true);
    if (removed.ok) {
      expect(removed.value).toBe(
        [
          "---",
          "id: P7K2MXA",
          "# comment before tickets",
          "# comment after tickets",
          "type: spec",
          "title: Block",
          "created: 2026-12-25",
          "---",
          "Body\r\n",
        ].join("\r\n"),
      );

      // Removing tickets when already absent is a byte-for-byte no-op.
      const removedAgain = removePageTickets(removed.value);
      expect(removedAgain.ok && removedAgain.value).toBe(removed.value);
    }

    // Replacing a block-style tickets list updates it in place and keeps CRLF.
    const replacedBlock = setPageTickets(withBlockTickets, ["P7K2MXA"]);
    expect(replacedBlock.ok).toBe(true);
    if (replacedBlock.ok) {
      expect(replacedBlock.value).toBe(
        [
          "---",
          "id: P7K2MXA",
          "# comment before tickets",
          "tickets: [P7K2MXA]",
          "# comment after tickets",
          "type: spec",
          "title: Block",
          "created: 2026-12-25",
          "---",
          "Body\r\n",
        ].join("\r\n"),
      );
    }
  });

  it("quotes YAML-sensitive titles and refuses invalid mutation inputs with field names", () => {
    const page = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: Plain",
      "created: 2026-12-25",
      "---",
      "Body\n",
    ].join("\n");

    for (const special of [
      "Phase 1: Pages",
      "Note #1",
      "[draft]",
      "yes",
      "null",
    ]) {
      const updated = setPageTitle(page, special);
      expect(updated.ok).toBe(true);
      if (!updated.ok) return;
      const reparsed = parsePage(toBytes(updated.value));
      expect(reparsed.ok && reparsed.value.title).toBe(special);
    }

    const badTitle = setPageTitle(page, "   ");
    expect(badTitle.ok).toBe(false);
    if (!badTitle.ok) {
      expect(badTitle.error.field).toBe("title");
      expect(badTitle.error.message).toContain("title");
    }

    const badTickets = setPageTickets(page, ["NOT-OK!"]);
    expect(badTickets.ok).toBe(false);
    if (!badTickets.ok) {
      expect(badTickets.error.field).toBe("tickets");
      expect(badTickets.error.message).toContain("tickets");
    }
  });

  it("refuses unsupported header layouts instead of returning a broken page", () => {
    // 1. Header ending with a YAML document-end '...' line, then adding tickets.
    const withDocEnd = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: Has doc end",
      "created: 2026-12-25",
      "...",
      "---",
      "Body\n",
    ].join("\n");
    expect(parsePage(toBytes(withDocEnd)).ok).toBe(true);
    const docEndRes = setPageTickets(withDocEnd, ["446S4N6"]);
    expect(docEndRes.ok).toBe(false);
    if (!docEndRes.ok) {
      expect(docEndRes.error.code).toBe("UNSUPPORTED_LAYOUT");
      expect(docEndRes.error.field).toBe("tickets");
      expect(docEndRes.error.message).toContain("tickets");
      expect(docEndRes.error.message).toMatch(/not changed/i);
    }

    // 2. Top-level flow mapping header, then setPageTitle with flow-breaking characters.
    const flowHeader =
      "---\n{id: P7K2MXA, type: spec, title: Old, created: 2026-12-25}\n---\nBody\n";
    const flowTitleRes = setPageTitle(flowHeader, "a, b} c");
    expect(flowTitleRes.ok).toBe(false);
    if (!flowTitleRes.ok) {
      expect(flowTitleRes.error.code).toBe("INVALID_YAML");
      expect(flowTitleRes.error.message).toMatch(/one field per line/i);
    }

    // 3. Top-level flow mapping header with trailing comma, then setPageTickets.
    const flowHeaderTrailingComma =
      "---\n{id: P7K2MXA, type: spec, title: Old, created: 2026-12-25,}\n---\nBody\n";
    const flowTicketsRes = setPageTickets(flowHeaderTrailingComma, ["446S4N6"]);
    expect(flowTicketsRes.ok).toBe(false);
    if (!flowTicketsRes.ok) {
      expect(flowTicketsRes.error.code).toBe("INVALID_YAML");
      expect(flowTicketsRes.error.message).toMatch(/one field per line/i);
    }

    // 4. Explicit '?' key syntax for tickets, then setPageTickets.
    const explicitKey = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: Explicit key",
      "created: 2026-12-25",
      "? tickets",
      ": - AAAAAAA",
      "---",
      "Body\n",
    ].join("\n");
    expect(parsePage(toBytes(explicitKey)).ok).toBe(true);
    const explicitKeyRes = setPageTickets(explicitKey, ["446S4N6"]);
    expect(explicitKeyRes.ok).toBe(false);
    if (!explicitKeyRes.ok) {
      expect(explicitKeyRes.error.code).toBe("UNSUPPORTED_LAYOUT");
      expect(explicitKeyRes.error.field).toBe("tickets");
      expect(explicitKeyRes.error.message).toContain("tickets");
      expect(explicitKeyRes.error.message).toMatch(/not changed/i);
    }
  });

  it("still updates multi-line YAML source titles and folded >- titles cleanly", () => {
    const multiLineTitle = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title:",
      "  Hello",
      "  world",
      "created: 2026-12-25",
      "---",
      "Body\n",
    ].join("\n");

    const parsedMulti = parsePage(toBytes(multiLineTitle));
    expect(parsedMulti.ok && parsedMulti.value.title).toBe("Hello world");

    const updatedMulti = setPageTitle(multiLineTitle, "Updated title");
    expect(updatedMulti.ok).toBe(true);
    if (updatedMulti.ok) {
      const reparsed = parsePage(toBytes(updatedMulti.value));
      expect(reparsed.ok && reparsed.value.title).toBe("Updated title");
      expect(reparsed.ok && reparsed.value.body).toBe("Body\n");
    }

    const foldedTitle = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: >-",
      "  Hello",
      "  folded",
      "created: 2026-12-25",
      "---",
      "Body\n",
    ].join("\n");

    const parsedFolded = parsePage(toBytes(foldedTitle));
    expect(parsedFolded.ok && parsedFolded.value.title).toBe("Hello folded");

    const updatedFolded = setPageTitle(foldedTitle, "Plain replacement");
    expect(updatedFolded.ok).toBe(true);
    if (updatedFolded.ok) {
      const reparsed = parsePage(toBytes(updatedFolded.value));
      expect(reparsed.ok && reparsed.value.title).toBe("Plain replacement");
      expect(reparsed.ok && reparsed.value.created).toBe("2026-12-25");
    }
  });

  it("replaces the body while leaving the header byte-for-byte identical and preserving CRLF", () => {
    const crlfPage = [
      "---",
      "# keep comment",
      "id:   P7K2MXA",
      "type: spec",
      "title: Body replace",
      "created: 2026-12-25",
      "---",
      "Old line 1",
      "Old line 2",
      "",
    ].join("\r\n");

    const replaced = replacePageBody(crlfPage, "New line 1\nNew line 2\n");
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) return;

    expect(replaced.value).toBe(
      [
        "---",
        "# keep comment",
        "id:   P7K2MXA",
        "type: spec",
        "title: Body replace",
        "created: 2026-12-25",
        "---",
        "New line 1",
        "New line 2",
        "",
      ].join("\r\n"),
    );

    // Replacing body on a page whose closing '---' had no trailing newline inserts a separator newline.
    const noTrailingNl =
      "---\nid: P7K2MXA\ntype: spec\ntitle: No NL\ncreated: 2026-12-25\n---";
    const addedBody = replacePageBody(noTrailingNl, "Added\n");
    expect(addedBody.ok && addedBody.value).toBe(`${noTrailingNl}\nAdded\n`);
  });

  it("replaces a passage once, inserts $& literally, preserves CRLF, and refuses empty, missing, or ambiguous passages", () => {
    const page = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: Unique word",
      "created: 2026-12-25",
      "---",
      "First paragraph with Unique word here.",
      "Repeated word and Repeated word.",
      "",
    ].join("\n");

    // Single occurrence replacement with $& and other JS replacement-pattern tokens.
    const replaced = replacePagePassage(
      page,
      "Unique word",
      "literal $& $$ $1 $' $` end",
    );
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      // Header title "Unique word" stays untouched; only body occurrence changes.
      expect(replaced.value).toContain("title: Unique word\n");
      expect(replaced.value).toContain(
        "First paragraph with literal $& $$ $1 $' $` end here.",
      );
    }

    // Empty old passage refused.
    const emptyRes = replacePagePassage(page, "", "anything");
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) {
      expect(emptyRes.error.code).toBe("EMPTY_PASSAGE");
      expect(emptyRes.error.message).toMatch(/empty/i);
    }

    // Missing passage refused (including text that only appears in the header).
    const missingRes = replacePagePassage(page, "P7K2MXA", "OTHER");
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.error.code).toBe("PASSAGE_NOT_FOUND");
      expect(missingRes.error.message).toMatch(/not found/i);
    }

    // Passage appearing twice refused.
    const twiceRes = replacePagePassage(page, "Repeated word", "Once");
    expect(twiceRes.ok).toBe(false);
    if (!twiceRes.ok) {
      expect(twiceRes.error.code).toBe("PASSAGE_AMBIGUOUS");
      expect(twiceRes.error.message).toMatch(/more than once/i);
    }

    // CRLF file keeps CRLF in newly inserted passage lines.
    const crlfPage = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: CRLF passage",
      "created: 2026-12-25",
      "---",
      "Line A",
      "Line B",
      "",
    ].join("\r\n");
    const crlfUpdated = replacePagePassage(
      crlfPage,
      "Line A",
      "New A1\nNew A2",
    );
    expect(crlfUpdated.ok).toBe(true);
    if (crlfUpdated.ok) {
      expect(crlfUpdated.value).toBe(
        [
          "---",
          "id: P7K2MXA",
          "type: spec",
          "title: CRLF passage",
          "created: 2026-12-25",
          "---",
          "New A1",
          "New A2",
          "Line B",
          "",
        ].join("\r\n"),
      );
    }

    // CRLF file with a two-line LF oldPassage: found once succeeds and keeps CRLF.
    const crlfTwoLineOnce = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: CRLF two-line",
      "created: 2026-12-25",
      "---",
      "Intro",
      "Alpha",
      "Beta",
      "Outro",
      "",
    ].join("\r\n");
    const replacedTwoLine = replacePagePassage(
      crlfTwoLineOnce,
      "Alpha\nBeta",
      "Gamma\nDelta",
    );
    expect(replacedTwoLine.ok).toBe(true);
    if (replacedTwoLine.ok) {
      expect(replacedTwoLine.value).toBe(
        [
          "---",
          "id: P7K2MXA",
          "type: spec",
          "title: CRLF two-line",
          "created: 2026-12-25",
          "---",
          "Intro",
          "Gamma",
          "Delta",
          "Outro",
          "",
        ].join("\r\n"),
      );
    }

    // CRLF file with a two-line LF oldPassage appearing twice is refused as ambiguous.
    const crlfTwoLineTwice = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: CRLF two-line dup",
      "created: 2026-12-25",
      "---",
      "Alpha",
      "Beta",
      "Middle",
      "Alpha",
      "Beta",
      "",
    ].join("\r\n");
    const dupTwoLine = replacePagePassage(
      crlfTwoLineTwice,
      "Alpha\nBeta",
      "Gamma\nDelta",
    );
    expect(dupTwoLine.ok).toBe(false);
    if (!dupTwoLine.ok) {
      expect(dupTwoLine.error.code).toBe("PASSAGE_AMBIGUOUS");
      expect(dupTwoLine.error.message).toMatch(/more than once/i);
    }
  });

  it("refuses control characters in title and unpaired surrogates in title, body, passages, and source text", () => {
    const valid = [
      "---",
      "id: P7K2MXA",
      "type: spec",
      "title: Clean",
      "created: 2026-12-25",
      "---",
      "Body text\n",
    ].join("\n");

    const emoji150 = "😀".repeat(150);
    const emojiOk = setPageTitle(valid, emoji150);
    expect(emojiOk.ok).toBe(true);
    if (emojiOk.ok) {
      const reparsed = parsePage(toBytes(emojiOk.value));
      expect(reparsed.ok && reparsed.value.title).toBe(emoji150);
    }

    const nelTitle = setPageTitle(valid, "Line\u0085break");
    expect(nelTitle.ok).toBe(false);
    if (!nelTitle.ok) {
      expect(nelTitle.error.code).toBe("INVALID_FIELD");
      expect(nelTitle.error.field).toBe("title");
    }

    const surrogateTitle = setPageTitle(valid, "Bad \uD800");
    expect(surrogateTitle.ok).toBe(false);
    if (!surrogateTitle.ok) {
      expect(surrogateTitle.error.code).toBe("INVALID_FIELD");
      expect(surrogateTitle.error.field).toBe("title");
      expect(surrogateTitle.error.message).toMatch(/surrogate/i);
    }

    const surrogateBody = replacePageBody(valid, "Bad \uDC00 body");
    expect(surrogateBody.ok).toBe(false);
    if (!surrogateBody.ok) {
      expect(surrogateBody.error.code).toBe("INVALID_FIELD");
      expect(surrogateBody.error.field).toBe("body");
      expect(surrogateBody.error.message).toMatch(/surrogate/i);
    }

    const surrogateOld = replacePagePassage(valid, "Bad \uD800", "Good");
    expect(surrogateOld.ok).toBe(false);
    if (!surrogateOld.ok) {
      expect(surrogateOld.error.code).toBe("INVALID_FIELD");
      expect(surrogateOld.error.message).toMatch(/surrogate/i);
    }

    const surrogateNew = replacePagePassage(valid, "Body", "Bad \uDC00");
    expect(surrogateNew.ok).toBe(false);
    if (!surrogateNew.ok) {
      expect(surrogateNew.error.code).toBe("INVALID_FIELD");
      expect(surrogateNew.error.message).toMatch(/surrogate/i);
    }

    const surrogateSource = setPageTitle(`${valid}\uD800`, "Still clean");
    expect(surrogateSource.ok).toBe(false);
    if (!surrogateSource.ok) {
      expect(surrogateSource.error.code).toBe("INVALID_UTF8");
      expect(surrogateSource.error.message).toMatch(/surrogate/i);
    }
  });
});
