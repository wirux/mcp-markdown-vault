import path from "node:path";
import type { Root } from "mdast";
import type { IBacklinkIndex, BacklinkEntry } from "../domain/interfaces/backlink-index.js";
import type { IFileSystemAdapter } from "../domain/interfaces/file-system-adapter.js";
import type { MarkdownPipeline } from "./markdown-pipeline.js";
import { WikilinkResolver } from "./wikilink-resolver.js";

// Map key is the normalized path: lowercase, without .md extension
function normalizeKey(filePath: string): string {
  const withoutExt = filePath.endsWith(".md")
    ? filePath.slice(0, -3)
    : filePath;
  return withoutExt.toLowerCase();
}

// Line number based on character offset in the text
function lineAtOffset(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content[i] === "\n") line++;
  }
  return line;
}

// Context snippet ±30 characters around the position
function extractContext(
  content: string,
  offset: number,
  matchLength: number,
): string {
  const start = Math.max(0, offset - 30);
  const end = Math.min(content.length, offset + matchLength + 30);
  return content.slice(start, end).replace(/\n/g, " ");
}

// Checks if a URL is external (http, mailto, etc.)
function isExternalUrl(url: string): boolean {
  return /^[a-z]+:\/\//i.test(url) || url.startsWith("mailto:") || url.startsWith("#");
}

// Resolves a relative markdown link to a vault-relative path
function resolveRelativeLink(sourcePath: string, url: string): string {
  const cleanUrl = url.split("#")[0]!.split("?")[0]!;
  if (!cleanUrl) return "";
  const dir = path.posix.dirname(sourcePath);
  return path.posix.normalize(path.posix.join(dir, cleanUrl));
}

// Recursively find nodes of a given type in the AST tree
interface LinkNode {
  type: "link";
  url: string;
  position?: { start: { line: number; offset: number } } | undefined;
}

function findLinkNodes(node: unknown): LinkNode[] {
  const results: LinkNode[] = [];
  const walk = (n: unknown): void => {
    if (typeof n !== "object" || n === null) return;
    const obj = n as Record<string, unknown>;
    if (obj["type"] === "link") results.push(n as unknown as LinkNode);
    if (Array.isArray(obj["children"])) {
      for (const child of obj["children"]) walk(child);
    }
  };
  walk(node);
  return results;
}

// Extracts wikilinks with their positions in the text
interface WikilinkMatch {
  target: string;
  index: number;
  fullLength: number;
}

function extractWikilinksWithPositions(content: string): WikilinkMatch[] {
  const regex = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
  const results: WikilinkMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    results.push({
      target: match[1]!,
      index: match.index,
      fullLength: match[0].length,
    });
  }
  return results;
}

/**
 * Service that indexes backlinks in the vault.
 * Stores a map: normalized target path → list of BacklinkEntry records.
 */
export class BacklinkIndexService implements IBacklinkIndex {
  private readonly index = new Map<string, BacklinkEntry[]>();
  private resolver: WikilinkResolver | null = null;

  constructor(private readonly pipeline: MarkdownPipeline) {}

  /** Number of unique targets tracked in the index. */
  get indexSize(): number {
    return this.index.size;
  }

  getBacklinks(targetPath: string): BacklinkEntry[] {
    const key = normalizeKey(targetPath);
    return this.index.get(key) ?? [];
  }

  rebuildIndex(entries: Array<{ path: string; content: string }>): void {
    this.index.clear();
    this.resolver = new WikilinkResolver(entries.map((e) => e.path));
    for (const entry of entries) {
      this.processFile(entry.path, entry.content);
    }
  }

  updateFile(filePath: string, content: string): void {
    // Remove old entries and add new ones
    this.removeFile(filePath);
    this.processFile(filePath, content);
  }

  removeFile(filePath: string): void {
    // Remove all entries where sourcePath === filePath
    for (const [key, entries] of this.index) {
      const filtered = entries.filter((e) => e.sourcePath !== filePath);
      if (filtered.length === 0) {
        this.index.delete(key);
      } else {
        this.index.set(key, filtered);
      }
    }
  }

  private processFile(sourcePath: string, content: string): void {
    const sourceKey = normalizeKey(sourcePath);

    // Extract wikilinks
    const wikilinks = extractWikilinksWithPositions(content);
    for (const wl of wikilinks) {
      const resolved = this.resolver?.resolve(wl.target);
      const targetPath = resolved ?? `${wl.target}.md`;
      const targetKey = normalizeKey(targetPath);

      // Skip self-links
      if (targetKey === sourceKey) continue;

      this.addEntry(targetKey, {
        sourcePath,
        lineNumber: lineAtOffset(content, wl.index),
        context: extractContext(content, wl.index, wl.fullLength),
        linkType: "wikilink",
      });
    }

    // Extract markdown links from AST
    const tree: Root = this.pipeline.parse(content);
    const linkNodes = findLinkNodes(tree);
    for (const node of linkNodes) {
      if (isExternalUrl(node.url)) continue;

      const resolvedPath = resolveRelativeLink(sourcePath, node.url);
      if (!resolvedPath) continue;

      const targetKey = normalizeKey(resolvedPath);
      if (targetKey === sourceKey) continue;

      const offset = node.position?.start.offset ?? 0;
      this.addEntry(targetKey, {
        sourcePath,
        lineNumber: node.position?.start.line ?? 1,
        context: extractContext(content, offset, node.url.length + 4),
        linkType: "markdown_link",
      });
    }
  }

  private addEntry(targetKey: string, entry: BacklinkEntry): void {
    const existing = this.index.get(targetKey);
    if (existing) {
      existing.push(entry);
    } else {
      this.index.set(targetKey, [entry]);
    }
  }
}

/** Outcome of a full backlink rebuild. */
export interface BacklinkRebuildResult {
  /** Notes that were read and indexed. */
  indexedFiles: number;
  /** Notes that could not be read, with the reason. */
  failures: Array<{ path: string; error: string }>;
}

/**
 * Rebuild the backlink index from every note in the vault.
 *
 * Per-file fault tolerance is the point: a single unreadable note (bad
 * encoding, permissions, a filesystem error) must not stop the whole vault
 * from being indexed. A plain `Promise.all` rejects on the first failure and
 * leaves the index unbuilt with no indication of which note caused it.
 */
export async function rebuildBacklinkIndex(
  fsAdapter: IFileSystemAdapter,
  backlinkIndex: IBacklinkIndex,
): Promise<BacklinkRebuildResult> {
  const paths = await fsAdapter.listNotes();
  const settled = await Promise.allSettled(
    paths.map(async (path) => ({ path, content: await fsAdapter.readNote(path) })),
  );

  const entries: Array<{ path: string; content: string }> = [];
  const failures: BacklinkRebuildResult["failures"] = [];

  settled.forEach((outcome, i) => {
    if (outcome.status === "fulfilled") {
      entries.push(outcome.value);
      return;
    }
    const reason = outcome.reason;
    failures.push({
      path: paths[i] ?? "<unknown>",
      error: reason instanceof Error ? reason.message : String(reason),
    });
  });

  backlinkIndex.rebuildIndex(entries);

  for (const failure of failures) {
    console.error(`[BacklinkIndex] Skipped ${failure.path}: ${failure.error}`);
  }

  return { indexedFiles: entries.length, failures };
}
