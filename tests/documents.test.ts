// Document layout (src/core/documents.ts): text checks, chunking at the 64 KB file limit, and the
// files a save produces. Synthetic text only.
import { describe, expect, it } from "vitest";
import {
  buildDocument,
  checkSourceUrl,
  currentDocumentPaths,
  documentBody,
  joinChunks,
  MAX_DOCUMENT_BYTES,
  normaliseDocumentText,
  readDocumentMeta,
  splitText,
  type DocumentFields,
} from "../src/core/documents.ts";
import { documentDir, entryKind, isMemoryPath, normalisePath, parseDocumentPath, parseFileMetaPath, slugify } from "../src/core/paths.ts";
import { LIMITS, MemoryError } from "../src/core/types.ts";

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

const FIELDS: DocumentFields = {
  slug: "launch-brief",
  title: "Launch brief",
  description: "The Snoozly launch brief",
  sourceUrl: "https://example.com/doc/1",
  sourceType: "gdoc",
  capturedAt: "2026-12-13T10:00:00.000Z",
  savedBy: "claude-test",
};

function thrown(fn: () => unknown): MemoryError {
  try {
    fn();
  } catch (err) {
    if (err instanceof MemoryError) return err;
    throw err;
  }
  throw new Error("expected a MemoryError");
}

async function thrownAsync(fn: () => Promise<unknown>): Promise<MemoryError> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof MemoryError) return err;
    throw err;
  }
  throw new Error("expected a MemoryError");
}

/** Joins a built document's parts back into text, as memory_read_document's pages do. */
function reassemble(parts: { path: string; content: string }[]): string {
  return joinChunks(
    parts.map((p) => {
      const b = documentBody({ path: p.path, content: p.content, version: "v" });
      return { text: b.text, continues: b.continues };
    }),
  );
}

describe("splitText", () => {
  it("keeps text that fits as one chunk, exactly", () => {
    expect(splitText("a\nb\n", 100)).toEqual([{ text: "a\nb\n", continues: false }]);
    expect(splitText("", 100)).toEqual([{ text: "", continues: false }]);
  });

  it("splits at line breaks and never exceeds the budget, at the edge and one byte over", () => {
    const line = "x".repeat(9);
    // Two 9-byte lines plus the newline are exactly 19 bytes.
    expect(splitText(`${line}\n${line}`, 19)).toHaveLength(1);
    const over = splitText(`${line}\n${line}`, 18);
    expect(over.map((c) => c.text)).toEqual([line, line]);
    expect(joinChunks(over)).toBe(`${line}\n${line}`);
  });

  it("cuts a line longer than the budget between characters, marks it, and joins back exactly", () => {
    const text = `start\n${"y".repeat(50)}\nend`;
    const chunks = splitText(text, 20);
    for (const c of chunks) expect(utf8Bytes(c.text)).toBeLessThanOrEqual(20);
    expect(chunks.some((c) => c.continues)).toBe(true);
    expect(joinChunks(chunks)).toBe(text);
  });

  it("never splits a multi-byte character or a surrogate pair", () => {
    const text = "é".repeat(15) + "😀".repeat(10);
    const chunks = splitText(text, 9);
    for (const c of chunks) {
      expect(utf8Bytes(c.text)).toBeLessThanOrEqual(9);
      expect(c.text).not.toMatch(/[\uD800-\uDBFF]$/);
      expect(c.text).not.toMatch(/^[\uDC00-\uDFFF]/);
    }
    expect(joinChunks(chunks)).toBe(text);
  });

  it("keeps blank lines and a trailing newline at part boundaries", () => {
    const text = "aaaa\n\n\nbbbb\n";
    const chunks = splitText(text, 8);
    expect(joinChunks(chunks)).toBe(text);
  });
});

describe("normaliseDocumentText", () => {
  it("turns CRLF, CR, form feeds and Unicode separators into \\n", () => {
    expect(normaliseDocumentText("a\r\nb\rc\fd\u2028e\u2029f\u0085g\vh")).toBe("a\nb\nc\nd\ne\nf\ng\nh");
  });

  it("keeps tabs and refuses other control characters and lone surrogates, naming the line", () => {
    expect(normaliseDocumentText("a\tb")).toBe("a\tb");
    const nul = thrown(() => normaliseDocumentText("ok\nbad\u0000"));
    expect(nul.code).toBe("INVALID_FORMAT");
    expect(nul.details).toMatchObject({ line: 2, char: "U+0000" });
    expect(thrown(() => normaliseDocumentText("x\uD800y")).code).toBe("INVALID_FORMAT");
    expect(normaliseDocumentText("😀")).toBe("😀");
  });
});

describe("checkSourceUrl", () => {
  it("accepts URLs and URIs, refuses spaces and bare words", () => {
    expect(checkSourceUrl("https://docs.google.com/document/d/abc/edit")).toBe("https://docs.google.com/document/d/abc/edit");
    expect(checkSourceUrl("urn:call:2026-12-13-thornley")).toBe("urn:call:2026-12-13-thornley");
    expect(thrown(() => checkSourceUrl("my notes")).code).toBe("INVALID_FORMAT");
    expect(thrown(() => checkSourceUrl("https://a b")).code).toBe("INVALID_FORMAT");
  });
});

describe("buildDocument", () => {
  const dir = documentDir("launch-brief");

  it("puts text that fits into index.md alone, and reads back its metadata", async () => {
    const built = await buildDocument(dir, FIELDS, "# Brief\n\nSnoozly launches in spring.");
    expect(built.parts).toEqual([]);
    expect(built.index.path).toBe("docs/launch-brief/index.md");
    const meta = readDocumentMeta({ path: built.index.path, content: built.index.content, version: "v1" })!;
    expect(meta).toMatchObject({ title: "Launch brief", sourceUrl: FIELDS.sourceUrl, sourceType: "gdoc", parts: 0, capturedAt: FIELDS.capturedAt });
    expect(documentBody({ path: built.index.path, content: built.index.content, version: "v1" }).text).toBe("# Brief\n\nSnoozly launches in spring.");
  });

  it("stays in one file up to the 64 KB edge and splits one byte past it", async () => {
    const head = (await buildDocument(dir, FIELDS, "")).index.content;
    // The header grows with the byte count and hash, so find the largest text that still fits by building.
    let size = LIMITS.maxFileBytes - utf8Bytes(head);
    let fits = await buildDocument(dir, FIELDS, "z".repeat(size));
    while (fits.parts.length > 0) fits = await buildDocument(dir, FIELDS, "z".repeat(--size));
    expect(utf8Bytes(fits.index.content)).toBeLessThanOrEqual(LIMITS.maxFileBytes);
    const over = await buildDocument(dir, FIELDS, "z".repeat(size + 1));
    expect(over.parts.length).toBeGreaterThanOrEqual(1);
    expect(over.index.content).toContain("- part-001.md");
    for (const f of [over.index, ...over.parts]) expect(utf8Bytes(f.content)).toBeLessThanOrEqual(LIMITS.maxFileBytes);
    expect(reassemble(over.parts)).toBe("z".repeat(size + 1));
  });

  it("splits a long transcript into numbered parts under the limit, listed in index.md, that join back exactly", async () => {
    const text = Array.from({ length: 6000 }, (_, i) => `Speaker ${i % 3}: line ${i} of the call, with a few more words.`).join("\n");
    const built = await buildDocument(dir, FIELDS, text);
    expect(built.parts.length).toBeGreaterThan(3);
    expect(built.parts.map((p) => p.path)).toEqual(built.parts.map((_, i) => `docs/launch-brief/part-${String(i + 1).padStart(3, "0")}.md`));
    for (const f of [built.index, ...built.parts]) expect(utf8Bytes(f.content)).toBeLessThanOrEqual(LIMITS.maxFileBytes);
    for (const p of built.parts) expect(built.index.content).toContain(`- ${p.path.split("/").pop()}`);
    expect(reassemble(built.parts)).toBe(text);
    const meta = readDocumentMeta({ ...built.index, version: "v" })!;
    expect(meta.parts).toBe(built.parts.length);
    expect(meta.bytes).toBe(utf8Bytes(text));
  });

  it("joins back a single line longer than a part", async () => {
    const text = `intro\n${"w".repeat(150_000)}\noutro`;
    const built = await buildDocument(dir, FIELDS, text);
    // "intro" shares part 1 with the start of the long line, so 150 KB needs exactly three parts.
    expect(built.parts.length).toBe(3);
    expect(reassemble(built.parts)).toBe(text);
  });

  it("refuses text over the document limit", async () => {
    const err = await thrownAsync(() => buildDocument(dir, FIELDS, "q".repeat(MAX_DOCUMENT_BYTES + 1)));
    expect(err.code).toBe("TOO_LARGE");
  });
});

describe("currentDocumentPaths", () => {
  it("drops parts beyond the index's count or from another snapshot", async () => {
    const text = "line of text\n".repeat(12_000);
    const built = await buildDocument("docs/d", { ...FIELDS, slug: "d" }, text);
    const files = [built.index, ...built.parts].map((f) => ({ ...f, version: "v" }));
    const stale = { path: "docs/d/part-009.md", content: built.parts[0]!.content.replace(/snapshot: \S+/, "snapshot: old"), version: "v" };
    const current = currentDocumentPaths([...files, stale]);
    for (const f of files) expect(current.has(f.path)).toBe(true);
    expect(current.has(stale.path)).toBe(false);
  });
});

describe("document and file paths", () => {
  it("parses document and file metadata paths and keeps them out of the memory layout", () => {
    expect(parseDocumentPath("docs/brief/index.md")).toMatchObject({ dir: "docs/brief", slug: "brief", part: 0 });
    expect(parseDocumentPath("projects/snoozly/docs/brief/part-012.md")).toMatchObject({ dir: "projects/snoozly/docs/brief", project: "snoozly", part: 12 });
    for (const bad of ["docs/brief/part-000.md", "docs/Brief/index.md", "docs/brief/notes.md", "docs/a/b/index.md", "docs/../index.md"]) {
      expect(parseDocumentPath(bad), bad).toBeNull();
    }
    expect(parseFileMetaPath("files/scan.md")).toMatchObject({ slug: "scan" });
    expect(parseFileMetaPath("projects/snoozly/files/deck.md")).toMatchObject({ slug: "deck", project: "snoozly" });
    expect(parseFileMetaPath("files/a/b.md")).toBeNull();
    expect(entryKind("docs/brief/index.md")).toBe("document");
    expect(entryKind("files/scan.md")).toBe("file");
    expect(entryKind("areas/x.md")).toBe("memory");
    expect(isMemoryPath("docs/brief/index.md")).toBe(false);
    expect(() => normalisePath("files/scan.md")).toThrow(MemoryError);
  });

  it("slugifies titles and file names", () => {
    expect(slugify("Thornley round 2: prep!")).toBe("thornley-round-2-prep");
    expect(slugify("Crème brûlée notes")).toBe("creme-brulee-notes");
    expect(slugify("???")).toBe("document");
    expect(slugify("x".repeat(100)).length).toBeLessThanOrEqual(56);
  });
});
