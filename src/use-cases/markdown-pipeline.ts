import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkStringify from "remark-stringify";
import remarkGfm from "remark-gfm";
import remarkFrontmatter from "remark-frontmatter";
import type { Root, Text } from "mdast";

/**
 * A wikilink token: `[[Target]]`, `[[Target|alias]]`, or an Obsidian embed
 * `![[file.png]]`. Brackets nested inside the target are excluded — that is
 * not valid wikilink syntax and must keep its normal CommonMark escaping.
 */
const WIKILINK = /!?\[\[[^\][\n]*\]\]/g;

/** The slice of mdast-util-to-markdown's serializer state this file uses. */
interface SerializerState {
  safe(value: string, info: SafeInfo): string;
}

/** Surrounding-character context that drives escaping decisions. */
interface SafeInfo {
  before?: string | undefined;
  after?: string | undefined;
}

/**
 * Serialize a text node without escaping wikilink brackets.
 *
 * remark-stringify escapes a leading `[` because CommonMark could otherwise
 * read it as the start of a link. That turns `[[Note]]` into `\[\[Note]]` on
 * every parse/serialize round trip, so any AST edit — not just the one being
 * made — corrupts every wikilink in the file. In a vault that is the core
 * syntax, so wikilink tokens are emitted verbatim.
 *
 * Everything outside a wikilink still goes through `state.safe`, so ordinary
 * brackets (`a[0]`, `[single]`, reference links) keep their escaping. This is
 * a text-node handler, so code blocks and inline code are never touched.
 *
 * Note that `[[x]]` and an authored `\[\[x]]` parse to the same text value,
 * so the distinction is already lost before serialization. Treating the token
 * as a wikilink is the right default for a markdown vault.
 */
function wikilinkSafeText(
  node: Text,
  _parent: unknown,
  state: SerializerState,
  info: SafeInfo,
): string {
  const value = node.value;
  if (!value.includes("[[")) return state.safe(value, info);

  const matches = [...value.matchAll(WIKILINK)];
  if (matches.length === 0) return state.safe(value, info);

  let result = "";
  let cursor = 0;

  for (const match of matches) {
    const start = match.index ?? 0;
    const token = match[0];
    const lead = value.slice(cursor, start);

    if (lead) {
      result += state.safe(lead, {
        ...info,
        before: cursor === 0 ? info.before : value[cursor - 1],
        after: token[0],
      });
    }

    result += token;
    cursor = start + token.length;
  }

  const tail = value.slice(cursor);
  if (tail) {
    result += state.safe(tail, { ...info, before: value[cursor - 1] });
  }

  return result;
}

/**
 * Configured unified pipeline for parsing and serializing markdown
 * (GFM + YAML frontmatter).
 *
 * Stateless — safe to share across requests.
 */
export class MarkdownPipeline {
  private readonly parser;
  private readonly serializer;

  constructor() {
    const base = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkFrontmatter, ["yaml"]);

    this.parser = base;
    this.serializer = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkFrontmatter, ["yaml"])
      .use(remarkStringify, {
        bullet: "*",
        emphasis: "_",
        strong: "*",
        listItemIndent: "one",
        rule: "-",
        handlers: { text: wikilinkSafeText },
      });
  }

  /** Parse markdown source into an mdast Root tree. */
  parse(markdown: string): Root {
    return this.parser.parse(markdown) as Root;
  }

  /** Serialize an mdast Root tree back to markdown string. */
  stringify(tree: Root): string {
    return this.serializer.stringify(tree);
  }
}
