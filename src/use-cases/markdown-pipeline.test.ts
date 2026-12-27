import { describe, it, expect } from "vitest";
import { MarkdownPipeline } from "./markdown-pipeline.js";

const pipeline = new MarkdownPipeline();

describe("MarkdownPipeline", () => {
  describe("parse → stringify round-trip", () => {
    it("preserves a simple document", () => {
      const md = "# Hello\n\nWorld\n";
      const tree = pipeline.parse(md);
      const out = pipeline.stringify(tree);
      expect(out).toBe(md);
    });

    it("preserves GFM tables", () => {
      const md = "| A | B |\n| - | - |\n| 1 | 2 |\n";
      const tree = pipeline.parse(md);
      const out = pipeline.stringify(tree);
      expect(out).toBe(md);
    });

    it("preserves YAML frontmatter", () => {
      const md = "---\ntitle: Test\ntags: [a, b]\n---\n\n# Content\n";
      const tree = pipeline.parse(md);
      const out = pipeline.stringify(tree);
      expect(out).toBe(md);
    });

    it("preserves task lists", () => {
      const md = "* [x] Done\n* [ ] Todo\n";
      const tree = pipeline.parse(md);
      const out = pipeline.stringify(tree);
      expect(out).toBe(md);
    });
  });

  describe("wikilink round-trip", () => {
    const roundTrips: Array<[string, string]> = [
      ["a plain wikilink", "See [[Other Note]] here.\n"],
      ["an aliased wikilink", "See [[Target|alias]] here.\n"],
      ["an Obsidian embed", "Embed: ![[image.png]]\n"],
      ["a wikilink in a heading", "## Section [[Ref]]\n\nBody.\n"],
      ["a wikilink opening a line", "[[Start]] of line.\n"],
      ["a wikilink closing a line", "Ends with [[End]]\n"],
      ["a wikilink alone in a paragraph", "[[Solo]]\n"],
      ["adjacent wikilinks", "[[A]][[B]]\n"],
      ["several wikilinks in one line", "[[A]] [[B]] [[C]] [[D]]\n"],
      ["a wikilink in a list item", "* item [[A]]\n* item [[B]]\n"],
      ["a wikilink in a table cell", "| a     | b |\n| ----- | - |\n| [[X]] | y |\n"],
      ["a wikilink in a blockquote", "> quote with [[L]]\n"],
      ["a wikilink below frontmatter", "---\ntitle: T\n---\n\nSee [[L]].\n"],
      ["a non-ASCII wikilink target", "Zobacz [[Notatka o ĄĆĘ]] tutaj.\n"],
      ["a wikilink beside a markdown link", "A [normal](http://x) link and [[W]].\n"],
    ];

    for (const [label, md] of roundTrips) {
      it(`preserves ${label}`, () => {
        expect(pipeline.stringify(pipeline.parse(md))).toBe(md);
      });
    }

    it("leaves a wikilink in inline code untouched", () => {
      const md = "Use `[[x]]` literally.\n";
      expect(pipeline.stringify(pipeline.parse(md))).toBe(md);
    });

    it("leaves escaped brackets inside a code block untouched", () => {
      const md = "```\nliteral \\[\\[x]] stays\n```\n";
      expect(pipeline.stringify(pipeline.parse(md))).toBe(md);
    });

    it("is idempotent across repeated round-trips", () => {
      const md = "A [[One]], a [[Two|2]] and an ![[embed.png]].\n";
      const once = pipeline.stringify(pipeline.parse(md));
      const twice = pipeline.stringify(pipeline.parse(once));
      expect(once).toBe(md);
      expect(twice).toBe(once);
    });

    it("still escapes ordinary brackets that are not wikilinks", () => {
      const out = pipeline.stringify(pipeline.parse("Array a[0] and [single].\n"));
      expect(out).toBe("Array a\\[0] and \\[single].\n");
    });

    it("still escapes brackets nested inside a wikilink target, which is not valid syntax", () => {
      const out = pipeline.stringify(pipeline.parse("Text [[Link [b]]] end.\n"));
      expect(out).toContain("\\[");
    });

    it("does not emit HTML entities for spaces around wikilinks", () => {
      const out = pipeline.stringify(pipeline.parse("See [[A]] and [[B]] now.\n"));
      expect(out).not.toContain("&#x");
    });

    it("preserves every wikilink in a document when an unrelated edit re-serializes it", () => {
      const md = [
        "---",
        "title: Page",
        "---",
        "",
        "# Page",
        "",
        "Links: [[One]], [[Two]], [[Three|3]].",
        "",
        "## Section",
        "",
        "More [[Four]] and ![[five.png]].",
        "",
      ].join("\n");

      const tree = pipeline.parse(md);
      // An edit that touches only the frontmatter still re-serializes the body.
      const yamlNode = tree.children.find((n) => n.type === "yaml");
      if (yamlNode?.type === "yaml") yamlNode.value = "title: Renamed";

      const out = pipeline.stringify(tree);

      expect(out).not.toContain("\\[");
      for (const link of ["[[One]]", "[[Two]]", "[[Three|3]]", "[[Four]]", "![[five.png]]"]) {
        expect(out).toContain(link);
      }
    });
  });

  describe("parse structure", () => {
    it("produces a root node with children", () => {
      const tree = pipeline.parse("# Title\n\nParagraph\n");
      expect(tree.type).toBe("root");
      expect(tree.children.length).toBeGreaterThan(0);
    });

    it("parses frontmatter as a yaml node", () => {
      const tree = pipeline.parse("---\nkey: val\n---\n\nBody\n");
      expect(tree.children[0]?.type).toBe("yaml");
    });
  });
});
