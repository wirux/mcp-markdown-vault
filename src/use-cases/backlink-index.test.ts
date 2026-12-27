import { describe, it, expect, beforeEach } from "vitest";
import { MarkdownPipeline } from "./markdown-pipeline.js";
import { BacklinkIndexService, rebuildBacklinkIndex } from "./backlink-index.js";
import type { IFileSystemAdapter } from "../domain/interfaces/file-system-adapter.js";

let service: BacklinkIndexService;

beforeEach(() => {
  service = new BacklinkIndexService(new MarkdownPipeline());
});

describe("BacklinkIndexService", () => {
  it("returns empty result for an empty index", () => {
    const result = service.getBacklinks("any.md");
    expect(result).toEqual([]);
  });

  it("indexes wikilink [[B]] — wikilink type backlink", () => {
    service.rebuildIndex([
      { path: "a.md", content: "# A\n\nSee [[B]].\n" },
      { path: "b.md", content: "# B\n" },
    ]);

    const backlinks = service.getBacklinks("b.md");
    expect(backlinks).toHaveLength(1);
    expect(backlinks[0]!.sourcePath).toBe("a.md");
    expect(backlinks[0]!.linkType).toBe("wikilink");
  });

  it("indexes markdown link [text](B.md) — markdown_link type backlink", () => {
    service.rebuildIndex([
      { path: "a.md", content: "# A\n\nSee [B doc](b.md).\n" },
      { path: "b.md", content: "# B\n" },
    ]);

    const backlinks = service.getBacklinks("b.md");
    expect(backlinks).toHaveLength(1);
    expect(backlinks[0]!.sourcePath).toBe("a.md");
    expect(backlinks[0]!.linkType).toBe("markdown_link");
  });

  it("multiple files linking to the same target", () => {
    service.rebuildIndex([
      { path: "a.md", content: "Link to [[C]].\n" },
      { path: "b.md", content: "Also links to [[C]].\n" },
      { path: "c.md", content: "# C\n" },
    ]);

    const backlinks = service.getBacklinks("c.md");
    expect(backlinks).toHaveLength(2);
    const sources = backlinks.map((b) => b.sourcePath).sort();
    expect(sources).toEqual(["a.md", "b.md"]);
  });

  it("resolves wikilink by filename", () => {
    service.rebuildIndex([
      { path: "a.md", content: "See [[Note Title]].\n" },
      { path: "folder/Note Title.md", content: "# Note Title\n" },
    ]);

    const backlinks = service.getBacklinks("folder/Note Title.md");
    expect(backlinks).toHaveLength(1);
    expect(backlinks[0]!.sourcePath).toBe("a.md");
    expect(backlinks[0]!.linkType).toBe("wikilink");
  });

  it("updateFile replaces old entries for the source", () => {
    service.rebuildIndex([
      { path: "a.md", content: "See [[B]].\n" },
      { path: "b.md", content: "# B\n" },
      { path: "c.md", content: "# C\n" },
    ]);

    expect(service.getBacklinks("b.md")).toHaveLength(1);
    expect(service.getBacklinks("c.md")).toHaveLength(0);

    // Change a.md — now links to C instead of B
    service.updateFile("a.md", "Now see [[C]].\n");

    expect(service.getBacklinks("b.md")).toHaveLength(0);
    expect(service.getBacklinks("c.md")).toHaveLength(1);
  });

  it("correctly extracts line number and context", () => {
    service.rebuildIndex([
      { path: "a.md", content: "# Title\n\nFirst paragraph.\n\nSee [[B]] for details.\n" },
      { path: "b.md", content: "# B\n" },
    ]);

    const backlinks = service.getBacklinks("b.md");
    expect(backlinks).toHaveLength(1);
    expect(backlinks[0]!.lineNumber).toBe(5);
    expect(backlinks[0]!.context).toContain("[[B]]");
  });

  it("skips self-links", () => {
    service.rebuildIndex([
      { path: "a.md", content: "# A\n\nSee [[A]] and [self](a.md).\n" },
    ]);

    const backlinks = service.getBacklinks("a.md");
    expect(backlinks).toHaveLength(0);
  });

  it("removeFile removes backlink entries from that source", () => {
    service.rebuildIndex([
      { path: "a.md", content: "See [[C]].\n" },
      { path: "b.md", content: "Also [[C]].\n" },
      { path: "c.md", content: "# C\n" },
    ]);

    expect(service.getBacklinks("c.md")).toHaveLength(2);

    service.removeFile("a.md");

    const remaining = service.getBacklinks("c.md");
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.sourcePath).toBe("b.md");
  });

  it("target normalization is case-insensitive", () => {
    service.rebuildIndex([
      { path: "a.md", content: "See [[B]].\n" },
      { path: "B.md", content: "# B\n" },
    ]);

    // Query with uppercase
    expect(service.getBacklinks("B.md")).toHaveLength(1);
    // Query with lowercase
    expect(service.getBacklinks("b.md")).toHaveLength(1);
  });
});

// ── Per-file fault tolerance when rebuilding (issue #44) ─────────

describe("rebuildBacklinkIndex", () => {
  function makeFsAdapter(
    notes: Record<string, string | Error>,
  ): IFileSystemAdapter {
    return {
      listNotes: async () => Object.keys(notes).sort(),
      readNote: async (p: string) => {
        const entry = notes[p];
        if (entry instanceof Error) throw entry;
        if (entry === undefined) throw new Error(`missing ${p}`);
        return entry;
      },
      writeNote: async () => {},
      deleteNote: async () => {},
      exists: async (p: string) => p in notes,
      stat: async () => ({ sizeBytes: 0, modifiedAt: new Date(0).toISOString() }),
    };
  }

  it("indexes every readable note and reports the ones that failed", async () => {
    const fsAdapter = makeFsAdapter({
      "a.md": "# A\n\nSee [[target]].\n",
      "broken.md": new Error("EILSEQ: illegal byte sequence"),
      "c.md": "# C\n\nAlso [[target]].\n",
      "target.md": "# Target\n",
    });

    const result = await rebuildBacklinkIndex(fsAdapter, service);

    expect(result.indexedFiles).toBe(3);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.path).toBe("broken.md");
    expect(result.failures[0]!.error).toContain("illegal byte sequence");
  });

  it("still builds backlinks from the readable notes when one note throws", async () => {
    const fsAdapter = makeFsAdapter({
      "a.md": "# A\n\nSee [[target]].\n",
      "broken.md": new Error("EACCES: permission denied"),
      "c.md": "# C\n\nAlso [[target]].\n",
      "target.md": "# Target\n",
    });

    await rebuildBacklinkIndex(fsAdapter, service);

    const backlinks = service.getBacklinks("target.md");
    expect(backlinks.map((b) => b.sourcePath).sort()).toEqual(["a.md", "c.md"]);
  });

  it("reports no failures for a fully readable vault", async () => {
    const fsAdapter = makeFsAdapter({
      "a.md": "# A\n\nSee [[b]].\n",
      "b.md": "# B\n",
    });

    const result = await rebuildBacklinkIndex(fsAdapter, service);

    expect(result.indexedFiles).toBe(2);
    expect(result.failures).toEqual([]);
    expect(service.getBacklinks("b.md")).toHaveLength(1);
  });

  it("does not throw when every note is unreadable", async () => {
    const fsAdapter = makeFsAdapter({
      "a.md": new Error("boom"),
      "b.md": new Error("boom"),
    });

    const result = await rebuildBacklinkIndex(fsAdapter, service);

    expect(result.indexedFiles).toBe(0);
    expect(result.failures).toHaveLength(2);
  });
});
