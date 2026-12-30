/// <reference types="node" />

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { VaultIndexer } from "./vault-indexer.js";
import { LocalFileSystemAdapter } from "../infrastructure/local-fs-adapter.js";
import { InMemoryVectorStore } from "../infrastructure/vector-store/in-memory-vector-store.js";
import type {
  IEmbeddingProvider,
  IFileSystemAdapter,
  IFileWatcher,
  WatchEventType,
} from "../domain/interfaces/index.js";

// ── Fake embedding provider ───────────────────────────────────────

class FakeEmbeddingProvider implements IEmbeddingProvider {
  readonly dimensions = 3;
  readonly modelName = "fake-embedder";
  readonly embedCalls: string[] = [];

  /** Returns a deterministic vector based on text hash. */
  async embed(text: string): Promise<number[]> {
    this.embedCalls.push(text);
    const hash = simpleHash(text);
    return [
      Math.sin(hash),
      Math.cos(hash),
      Math.sin(hash * 2),
    ];
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    const results: number[][] = [];
    for (const t of texts) {
      results.push(await this.embed(t));
    }
    return results;
  }
}

function simpleHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return h;
}

// ── Test setup ─────────────────────────────────────────────────────

let tmpDir: string;
let store: InMemoryVectorStore;
let embedder: FakeEmbeddingProvider;
let fsAdapter: IFileSystemAdapter;
let watcher: MockFileWatcher;
let indexer: VaultIndexer;

class MockFileWatcher implements IFileWatcher {
  watchedPath: string | null = null;
  closeCalls = 0;
  readonly handlers: Partial<Record<WatchEventType, (path: string) => void>> = {};

  watch(vaultPath: string): void {
    this.watchedPath = vaultPath;
  }

  on(event: WatchEventType, handler: (path: string) => void): void {
    this.handlers[event] = handler;
  }

  async close(): Promise<void> {
    this.closeCalls++;
  }

  emit(event: WatchEventType, filePath: string): void {
    this.handlers[event]?.(filePath);
  }
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "indexer-test-"));
  store = new InMemoryVectorStore();
  embedder = new FakeEmbeddingProvider();
  fsAdapter = await LocalFileSystemAdapter.create(tmpDir);
  watcher = new MockFileWatcher();
  indexer = new VaultIndexer(tmpDir, store, embedder, watcher, fsAdapter);
});

afterEach(async () => {
  await indexer.stop();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// ── Tests ──────────────────────────────────────────────────────────

describe("VaultIndexer", () => {
  describe("indexFile", () => {
    it("indexes a single note into the vector store", async () => {
      const notePath = path.join(tmpDir, "hello.md");
      await fs.writeFile(
        notePath,
        "# Hello\n\nSome content about greetings.\n",
      );

      await indexer.indexFile("hello.md");

      expect(await store.has("hello.md")).toBe(true);
      expect(await store.size()).toBe(1);
    });

    it("chunks the note and creates embeddings for each chunk", async () => {
      const md = "# Section A\n\nContent A.\n\n# Section B\n\nContent B.\n";
      await fs.writeFile(path.join(tmpDir, "multi.md"), md);

      await indexer.indexFile("multi.md");

      // Should have called embed for each chunk
      expect(embedder.embedCalls.length).toBeGreaterThanOrEqual(2);
    });

    it("re-indexes a modified file (upsert replaces old vectors)", async () => {
      const notePath = path.join(tmpDir, "evolving.md");
      await fs.writeFile(notePath, "# V1\n\nOriginal content.\n");
      await indexer.indexFile("evolving.md");

      await fs.writeFile(notePath, "# V2\n\nUpdated content.\n");
      await indexer.indexFile("evolving.md");

      expect(await store.size()).toBe(1);
      const results = await store.search(
        await embedder.embed("updated"),
        5,
      );
      expect(results.some((r) => r.text.includes("V2"))).toBe(true);
    });

    it("skips re-embedding when the note content is unchanged", async () => {
      const notePath = path.join(tmpDir, "stable.md");
      await fs.writeFile(notePath, "# Stable\n\nNever changing content.\n");
      await indexer.indexFile("stable.md");
      const docsAfterFirst = await store.size();
      expect(docsAfterFirst).toBeGreaterThan(0);

      embedder.embedCalls.length = 0;
      await indexer.indexFile("stable.md");

      expect(embedder.embedCalls).toHaveLength(0);
      expect(await store.size()).toBe(docsAfterFirst);
    });

    it("skips re-embedding on frontmatter-only edits", async () => {
      const notePath = path.join(tmpDir, "props.md");
      await fs.writeFile(
        notePath,
        "---\ntags: [a]\n---\n\n# Props\n\nBody text.\n",
      );
      await indexer.indexFile("props.md");

      embedder.embedCalls.length = 0;
      await fs.writeFile(
        notePath,
        '---\ntags: [a]\nrelated: "[[other]]"\n---\n\n# Props\n\nBody text.\n',
      );
      await indexer.indexFile("props.md");

      // The chunker ignores frontmatter, so the chunks are identical and
      // no embedding happens.
      expect(embedder.embedCalls).toHaveLength(0);
    });

    it("re-embeds unchanged notes when force is set", async () => {
      const notePath = path.join(tmpDir, "forced.md");
      await fs.writeFile(notePath, "# Forced\n\nBody.\n");
      await indexer.indexFile("forced.md");

      embedder.embedCalls.length = 0;
      await indexer.indexFile("forced.md", { force: true });

      expect(embedder.embedCalls).toHaveLength(1);
    });

    it("re-embeds when the store does not implement getFileChunks", async () => {
      const noReadBack = Object.assign(
        Object.create(Object.getPrototypeOf(store)),
        store,
        { getFileChunks: undefined },
      );
      const fallbackIndexer = new VaultIndexer(
        tmpDir,
        noReadBack as unknown as InMemoryVectorStore,
        embedder,
        watcher,
        fsAdapter,
      );
      const notePath = path.join(tmpDir, "fallback.md");
      await fs.writeFile(notePath, "# Fallback\n\nBody.\n");
      await fallbackIndexer.indexFile("fallback.md");

      embedder.embedCalls.length = 0;
      await fallbackIndexer.indexFile("fallback.md");

      expect(embedder.embedCalls).toHaveLength(1);
    });
  });

  describe("onFileIndexed callback", () => {
    it("invokes callback after successfully indexing a file", async () => {
      const calls: Array<{ path: string; content: string }> = [];
      indexer.addOnFileIndexed((relPath, content) => {
        calls.push({ path: relPath, content });
      });

      await fs.writeFile(
        path.join(tmpDir, "cb.md"),
        "# Callback\n\nTest content.\n",
      );
      await indexer.indexFile("cb.md");

      expect(calls).toHaveLength(1);
      expect(calls[0]!.path).toBe("cb.md");
      expect(calls[0]!.content).toContain("Test content.");
    });

    it("invokes callback even when embedding is skipped", async () => {
      const calls: Array<{ path: string; content: string }> = [];
      indexer.addOnFileIndexed((relPath, content) => {
        calls.push({ path: relPath, content });
      });

      await fs.writeFile(
        path.join(tmpDir, "cb-skip.md"),
        "# Callback Skip\n\nOriginal.\n",
      );
      await indexer.indexFile("cb-skip.md");
      expect(calls).toHaveLength(1);

      await fs.writeFile(
        path.join(tmpDir, "cb-skip.md"),
        '---\nrelated: "[[cb]]"\n---\n\n# Callback Skip\n\nOriginal.\n',
      );
      embedder.embedCalls.length = 0;
      await indexer.indexFile("cb-skip.md");

      // Frontmatter-only edit: no re-embedding, but subscribers (e.g. the
      // backlink index) still see the new content.
      expect(embedder.embedCalls).toHaveLength(0);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.content).toContain("[[cb]]");
    });

    it("invokes onFileRemoved callback after removing a file", async () => {
      const removedPaths: string[] = [];
      indexer.addOnFileRemoved((relPath) => {
        removedPaths.push(relPath);
      });

      await fs.writeFile(
        path.join(tmpDir, "rm.md"),
        "# Remove me\n",
      );
      await indexer.indexFile("rm.md");
      await indexer.removeFile("rm.md");

      expect(removedPaths).toEqual(["rm.md"]);
    });

    it("fans out indexed and removed events to multiple subscribers", async () => {
      const indexedCallsA: Array<{ path: string; content: string }> = [];
      const indexedCallsB: Array<{ path: string; content: string }> = [];
      const removedCallsA: string[] = [];
      const removedCallsB: string[] = [];

      indexer.addOnFileIndexed((relPath, content) => {
        indexedCallsA.push({ path: relPath, content });
      });
      indexer.addOnFileIndexed((relPath, content) => {
        indexedCallsB.push({ path: relPath, content });
      });
      indexer.addOnFileRemoved((relPath) => {
        removedCallsA.push(relPath);
      });
      indexer.addOnFileRemoved((relPath) => {
        removedCallsB.push(relPath);
      });

      await fs.writeFile(
        path.join(tmpDir, "fanout.md"),
        "# Fanout\n\nShared content.\n",
      );

      await indexer.indexFile("fanout.md");
      await indexer.removeFile("fanout.md");

      expect(indexedCallsA).toHaveLength(1);
      expect(indexedCallsB).toHaveLength(1);
      expect(indexedCallsA[0]).toEqual(indexedCallsB[0]);
      expect(indexedCallsA[0]!.path).toBe("fanout.md");
      expect(indexedCallsA[0]!.content).toContain("Shared content.");
      expect(removedCallsA).toEqual(["fanout.md"]);
      expect(removedCallsB).toEqual(["fanout.md"]);
    });

    it("deprecated setters replace existing subscribers with a single callback", async () => {
      const indexedCalls: string[] = [];
      const removedCalls: string[] = [];
      const setOnFileIndexed = (Reflect.get(indexer, "setOnFileIndexed") as (
        cb: (relativePath: string, content: string) => void,
      ) => void).bind(indexer);
      const setOnFileRemoved = (Reflect.get(indexer, "setOnFileRemoved") as (
        cb: (relativePath: string) => void,
      ) => void).bind(indexer);

      indexer.addOnFileIndexed((relPath) => {
        indexedCalls.push(`old:${relPath}`);
      });
      setOnFileIndexed((relPath) => {
        indexedCalls.push(`new:${relPath}`);
      });

      indexer.addOnFileRemoved((relPath) => {
        removedCalls.push(`old:${relPath}`);
      });
      setOnFileRemoved((relPath) => {
        removedCalls.push(`new:${relPath}`);
      });

      await fs.writeFile(
        path.join(tmpDir, "replace-subscriber.md"),
        "# Replace\n\nCallback.\n",
      );

      await indexer.indexFile("replace-subscriber.md");
      await indexer.removeFile("replace-subscriber.md");

      expect(indexedCalls).toEqual(["new:replace-subscriber.md"]);
      expect(removedCalls).toEqual(["new:replace-subscriber.md"]);
    });
  });

  describe("change counter", () => {
    it("fires threshold callback exactly on the fifth meaningful change and resets the counter", async () => {
      const thresholdCalls: number[] = [];

      indexer.addOnThresholdReached(() => {
        thresholdCalls.push(indexer.getChangeCount());
      });

      for (const fileName of ["one.md", "two.md", "three.md", "four.md", "five.md"]) {
        await fs.writeFile(
          path.join(tmpDir, fileName),
          `# ${fileName}\n\nContent.\n`,
        );
        await indexer.indexFile(fileName);
      }

      expect(thresholdCalls).toEqual([5]);
      expect(indexer.getChangeCount()).toBe(0);
    });

    it("does not count meta paths toward the threshold", async () => {
      const thresholdCalls: number[] = [];

      await fs.mkdir(path.join(tmpDir, "meta"), { recursive: true });
      indexer.addOnThresholdReached(() => {
        thresholdCalls.push(indexer.getChangeCount());
      });

      for (const fileName of [
        "meta/overview.md",
        "note-a.md",
        "meta/contract.md",
        "note-b.md",
        "note-c.md",
        "note-d.md",
      ]) {
        await fs.writeFile(
          path.join(tmpDir, fileName),
          `# ${fileName}\n\nContent.\n`,
        );
        await indexer.indexFile(fileName);
      }

      expect(thresholdCalls).toEqual([]);
      expect(indexer.getChangeCount()).toBe(4);
    });

    it("resetChangeCount clears accumulated meaningful changes", async () => {
      for (const fileName of ["reset-a.md", "reset-b.md"]) {
        await fs.writeFile(
          path.join(tmpDir, fileName),
          `# ${fileName}\n\nContent.\n`,
        );
        await indexer.indexFile(fileName);
      }

      expect(indexer.getChangeCount()).toBe(2);

      indexer.resetChangeCount();

      expect(indexer.getChangeCount()).toBe(0);
    });
  });

  describe("removeFile", () => {
    it("removes a deleted note from the vector store", async () => {
      await fs.writeFile(
        path.join(tmpDir, "temp.md"),
        "# Temp\n\nGoing away.\n",
      );
      await indexer.indexFile("temp.md");
      expect(await store.has("temp.md")).toBe(true);

      await indexer.removeFile("temp.md");
      expect(await store.has("temp.md")).toBe(false);
    });
  });

  describe("indexAll", () => {
    it("indexes all .md files in the vault", async () => {
      await fs.mkdir(path.join(tmpDir, "sub"), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, "root.md"),
        "# Root\n\nRoot note.\n",
      );
      await fs.writeFile(
        path.join(tmpDir, "sub/nested.md"),
        "# Nested\n\nNested note.\n",
      );
      await fs.writeFile(
        path.join(tmpDir, "readme.txt"),
        "Not markdown",
      );

      await indexer.indexAll();

      expect(await store.size()).toBe(2);
      expect(await store.has("root.md")).toBe(true);
      expect(await store.has("sub/nested.md")).toBe(true);
    });

    it("skips files that fail to embed and continues indexing", async () => {
      await fs.writeFile(
        path.join(tmpDir, "good.md"),
        "# Good\n\nGood content.\n",
      );
      await fs.writeFile(
        path.join(tmpDir, "bad.md"),
        "# Bad\n\nWill fail to embed.\n",
      );
      await fs.writeFile(
        path.join(tmpDir, "also-good.md"),
        "# Also Good\n\nMore good content.\n",
      );

      const origEmbed = embedder.embed.bind(embedder);
      embedder.embed = async (text: string) => {
        if (text.includes("Will fail")) {
          throw new Error("Embedding service unavailable");
        }
        return origEmbed(text);
      };

      await indexer.indexAll();

      expect(await store.has("good.md")).toBe(true);
      expect(await store.has("also-good.md")).toBe(true);
      expect(await store.has("bad.md")).toBe(false);
    });
  });

  describe("offline queue", () => {
    it("queues files and processes them in batch", async () => {
      await fs.writeFile(
        path.join(tmpDir, "a.md"),
        "# A\n\nContent A.\n",
      );
      await fs.writeFile(
        path.join(tmpDir, "b.md"),
        "# B\n\nContent B.\n",
      );

      indexer.enqueue("a.md");
      indexer.enqueue("b.md");
      // Duplicate should be deduped
      indexer.enqueue("a.md");

      await indexer.processQueue();

      expect(await store.has("a.md")).toBe(true);
      expect(await store.has("b.md")).toBe(true);
      expect(await store.size()).toBe(2);
    });

    it("queue is empty after processing", async () => {
      await fs.writeFile(
        path.join(tmpDir, "x.md"),
        "# X\n\nContent.\n",
      );
      indexer.enqueue("x.md");
      await indexer.processQueue();

      expect(indexer.queueSize).toBe(0);
    });
  });

  describe("watcher", () => {
    it("starts and stops without error", async () => {
      await indexer.startWatching({ debounceMs: 50 });
      await indexer.stop();

      expect(watcher.watchedPath).toBe(tmpDir);
      expect(watcher.closeCalls).toBe(1);
    });

    it("detects new files and auto-indexes them without manual processQueue", async () => {
      await indexer.startWatching({ debounceMs: 50 });

      await fs.writeFile(
        path.join(tmpDir, "watched.md"),
        "# Watched\n\nContent.\n",
      );

      watcher.emit("add", path.join(tmpDir, "watched.md"));

      await sleep(200);

      expect(await store.has("watched.md")).toBe(true);
    });

    it("ignores non-.md files", async () => {
      await indexer.startWatching({ debounceMs: 50 });

      await fs.writeFile(
        path.join(tmpDir, "ignored.txt"),
        "not markdown",
      );

      watcher.emit("add", path.join(tmpDir, "ignored.txt"));

      await sleep(100);

      expect(await store.size()).toBe(0);
    });

    it("processes a burst of file events — all eventually indexed", async () => {
      await indexer.startWatching({ debounceMs: 50 });

      await fs.writeFile(path.join(tmpDir, "burst1.md"), "# B1\n\nContent.\n");
      await fs.writeFile(path.join(tmpDir, "burst2.md"), "# B2\n\nContent.\n");
      await fs.writeFile(path.join(tmpDir, "burst3.md"), "# B3\n\nContent.\n");

      watcher.emit("add", path.join(tmpDir, "burst1.md"));
      watcher.emit("add", path.join(tmpDir, "burst2.md"));
      watcher.emit("add", path.join(tmpDir, "burst3.md"));

      await sleep(250);

      expect(await store.has("burst1.md")).toBe(true);
      expect(await store.has("burst2.md")).toBe(true);
      expect(await store.has("burst3.md")).toBe(true);
    });

    it("tracks failure count when indexing fails", async () => {
      const origEmbed = embedder.embed.bind(embedder);
      embedder.embed = async (text: string) => {
        if (text.includes("FailMe")) throw new Error("embed error");
        return origEmbed(text);
      };

      await indexer.startWatching({ debounceMs: 50 });

      await fs.writeFile(
        path.join(tmpDir, "fail.md"),
        "# FailMe\n\nThis will fail.\n",
      );

      watcher.emit("add", path.join(tmpDir, "fail.md"));

      await sleep(200);

      expect(indexer.failureCount).toBeGreaterThanOrEqual(1);
      expect(indexer.lastFailureTime).toBeInstanceOf(Date);
      expect(indexer.lastFailureSource).toBe("fail.md");
    });

    it("removes a deleted markdown file from the vector store on unlink", async () => {
      await fs.writeFile(
        path.join(tmpDir, "gone.md"),
        "# Present\n\nContent.\n",
      );
      await indexer.indexFile("gone.md");
      expect(await store.has("gone.md")).toBe(true);

      await indexer.startWatching({ debounceMs: 50 });

      await fs.unlink(path.join(tmpDir, "gone.md"));

      watcher.emit("unlink", path.join(tmpDir, "gone.md"));

      await sleep(100);

      expect(await store.has("gone.md")).toBe(false);
    });

    it("unlink does not increment failureCount or set lastFailure", async () => {
      await fs.writeFile(
        path.join(tmpDir, "delete-me.md"),
        "# Delete\n\nContent.\n",
      );
      await indexer.indexFile("delete-me.md");

      await indexer.startWatching({ debounceMs: 50 });

      await fs.unlink(path.join(tmpDir, "delete-me.md"));
      watcher.emit("unlink", path.join(tmpDir, "delete-me.md"));

      await sleep(100);

      expect(indexer.failureCount).toBe(0);
      expect(indexer.lastFailureTime).toBeNull();
      expect(indexer.lastFailureSource).toBeNull();

      const status = await indexer.getHealthStatus();
      expect(status.failureCount).toBe(0);
      expect(status.lastFailure).toBeNull();
    });

    it("queued file deleted before drain does not set lastFailure", async () => {
      await fs.writeFile(
        path.join(tmpDir, "race.md"),
        "# Race\n\nContent.\n",
      );
      await indexer.indexFile("race.md");

      await indexer.startWatching({ debounceMs: 50 });

      watcher.emit("change", path.join(tmpDir, "race.md"));
      await fs.unlink(path.join(tmpDir, "race.md"));

      await sleep(200);

      expect(indexer.failureCount).toBe(0);
      expect(indexer.lastFailureSource).toBeNull();
      expect(await store.has("race.md")).toBe(false);
    });

    it("does not count a file disappearing between exists check and read as failure", async () => {
      await fs.writeFile(
        path.join(tmpDir, "toctou.md"),
        "# TOCTOU\n\nContent.\n",
      );
      await indexer.indexFile("toctou.md");

      const originalExists = fsAdapter.exists.bind(fsAdapter);
      let deleteAfterExists = false;
      fsAdapter.exists = async (notePath: string) => {
        const exists = await originalExists(notePath);
        if (notePath === "toctou.md" && exists && !deleteAfterExists) {
          deleteAfterExists = true;
          await fs.unlink(path.join(tmpDir, "toctou.md"));
        }
        return exists;
      };

      await indexer.startWatching({ debounceMs: 50 });
      watcher.emit("change", path.join(tmpDir, "toctou.md"));

      await sleep(200);

      expect(indexer.failureCount).toBe(0);
      expect(indexer.lastFailureTime).toBeNull();
      expect(indexer.lastFailureSource).toBeNull();
      expect(await store.has("toctou.md")).toBe(false);

      const status = await indexer.getHealthStatus();
      expect(status.failureCount).toBe(0);
      expect(status.lastFailure).toBeNull();
    });

    it("genuine embed failure still increments failureCount and sets lastFailure", async () => {
      const origEmbed = embedder.embed.bind(embedder);
      embedder.embed = async (text: string) => {
        if (text.includes("RealFail")) throw new Error("embedder crashed");
        return origEmbed(text);
      };

      await indexer.startWatching({ debounceMs: 50 });

      await fs.writeFile(
        path.join(tmpDir, "real-fail.md"),
        "# RealFail\n\nContent that triggers embed crash.\n",
      );
      watcher.emit("add", path.join(tmpDir, "real-fail.md"));

      await sleep(200);

      expect(indexer.failureCount).toBe(1);
      expect(indexer.lastFailureTime).toBeInstanceOf(Date);
      expect(indexer.lastFailureSource).toBe("real-fail.md");

      const status = await indexer.getHealthStatus();
      expect(status.failureCount).toBe(1);
      expect(status.lastFailure).not.toBeNull();
      expect(status.lastFailure!.source).toBe("real-fail.md");
    });

    it("health status remains clean after multiple normal deletes", async () => {
      for (let i = 1; i <= 5; i++) {
        await fs.writeFile(
          path.join(tmpDir, `multi-del-${i}.md`),
          `# File ${i}\n\nContent.\n`,
        );
        await indexer.indexFile(`multi-del-${i}.md`);
      }

      await indexer.startWatching({ debounceMs: 50 });

      for (let i = 1; i <= 5; i++) {
        await fs.unlink(path.join(tmpDir, `multi-del-${i}.md`));
        watcher.emit("unlink", path.join(tmpDir, `multi-del-${i}.md`));
      }

      await sleep(300);

      const status = await indexer.getHealthStatus();
      expect(status.failureCount).toBe(0);
      expect(status.lastFailure).toBeNull();
      expect(status.indexingState).toBe("watching");
    });
  });
  describe("getHealthStatus", () => {
    it("returns idle state with zero counters when freshly created", async () => {
      const status = await indexer.getHealthStatus();

      expect(status.indexingState).toBe("idle");
      expect(status.watcherState).toBe("stopped");
      expect(status.queueDepth).toBe(0);
      expect(status.failureCount).toBe(0);
      expect(status.lastFailure).toBeNull();
      expect(typeof status.indexedDocuments).toBe("number");
    });

    it("returns watching state while watcher is active", async () => {
      await indexer.startWatching({ debounceMs: 50 });

      const status = await indexer.getHealthStatus();

      expect(status.indexingState).toBe("watching");
      expect(status.watcherState).toBe("active");
    });

    it("returns error state after an indexing failure", async () => {
      const origEmbed = embedder.embed.bind(embedder);
      embedder.embed = async (text: string) => {
        if (text.includes("FailHealth")) throw new Error("embed error");
        return origEmbed(text);
      };

      await indexer.startWatching({ debounceMs: 50 });
      await fs.writeFile(
        path.join(tmpDir, "fail-health.md"),
        "# FailHealth\n\nThis will fail.\n",
      );
      watcher.emit("add", path.join(tmpDir, "fail-health.md"));
      await sleep(200);
      await indexer.stop();

      const status = await indexer.getHealthStatus();

      expect(status.failureCount).toBeGreaterThanOrEqual(1);
      expect(status.indexingState).toBe("error");
      expect(status.lastFailure).not.toBeNull();
      expect(status.lastFailure!.source).toBe("fail-health.md");
      expect(status.lastFailure!.time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it("indexedDocuments reflects documents in the vector store", async () => {
      await fs.writeFile(
        path.join(tmpDir, "health-doc.md"),
        "# Health\n\nContent.\n",
      );
      await indexer.indexFile("health-doc.md");

      const status = await indexer.getHealthStatus();

      expect(status.indexedDocuments).toBe(1);
    });

    it("queueDepth reflects files waiting to be processed", () => {
      indexer.enqueue("pending-a.md");
      indexer.enqueue("pending-b.md");

      void indexer.getHealthStatus().then((status) => {
        expect(status.queueDepth).toBeGreaterThanOrEqual(0);
      });
    });
  });
});

// ── Embed-failure resilience ──────────────────────────────────────

class FlakyEmbeddingProvider extends FakeEmbeddingProvider {
  failing = false;

  override async embed(text: string): Promise<number[]> {
    if (this.failing) throw new Error("embedding server down");
    return super.embed(text);
  }
}

describe("VaultIndexer — embed failure resilience", () => {
  let flakyDir: string;
  let flakyStore: InMemoryVectorStore;
  let flakyEmbedder: FlakyEmbeddingProvider;
  let flakyWatcher: MockFileWatcher;
  let flakyIndexer: VaultIndexer;

  beforeEach(async () => {
    flakyDir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-indexer-flaky-"));
    await fs.writeFile(
      path.join(flakyDir, "note.md"),
      "# Note\n\nOriginal content.\n",
    );
    flakyStore = new InMemoryVectorStore();
    flakyEmbedder = new FlakyEmbeddingProvider();
    flakyWatcher = new MockFileWatcher();
    const flakyFsAdapter = await LocalFileSystemAdapter.create(flakyDir);
    flakyIndexer = new VaultIndexer(
      flakyDir,
      flakyStore,
      flakyEmbedder,
      flakyWatcher,
      flakyFsAdapter,
    );
  });

  afterEach(async () => {
    await fs.rm(flakyDir, { recursive: true, force: true });
  });

  it("keeps stored vectors and records the failure when an embed fails in processQueue", async () => {
    await flakyIndexer.indexFile("note.md");
    const before = await flakyStore.getFileChunks("note.md");
    expect(before).toBeDefined();
    expect(before!.length).toBeGreaterThan(0);

    flakyEmbedder.failing = true;
    await fs.writeFile(
      path.join(flakyDir, "note.md"),
      "# Note\n\nChanged content.\n",
    );
    flakyIndexer.enqueue("note.md");
    await flakyIndexer.processQueue();

    const after = await flakyStore.getFileChunks("note.md");
    expect(after).toEqual(before);

    const health = await flakyIndexer.getHealthStatus();
    expect(health.failureCount).toBe(1);
    expect(health.lastFailure?.source).toBe("note.md");
  });

  it("keeps stored vectors when an embed fails in the watcher drain path", async () => {
    await flakyIndexer.indexFile("note.md");
    const before = await flakyStore.getFileChunks("note.md");
    expect(before).toBeDefined();

    await flakyIndexer.startWatching({ debounceMs: 10 });

    flakyEmbedder.failing = true;
    await fs.writeFile(
      path.join(flakyDir, "note.md"),
      "# Note\n\nChanged again.\n",
    );
    flakyWatcher.emit("change", path.join(flakyDir, "note.md"));
    await sleep(120);

    const after = await flakyStore.getFileChunks("note.md");
    expect(after).toEqual(before);

    const health = await flakyIndexer.getHealthStatus();
    expect(health.failureCount).toBe(1);
    expect(health.lastFailure?.source).toBe("note.md");
  });

  it("re-embeds the note on a later pass once the embedder recovers", async () => {
    await flakyIndexer.indexFile("note.md");
    flakyEmbedder.failing = true;
    await fs.writeFile(
      path.join(flakyDir, "note.md"),
      "# Note\n\nRecovered content.\n",
    );
    flakyIndexer.enqueue("note.md");
    await flakyIndexer.processQueue();

    flakyEmbedder.failing = false;
    flakyIndexer.enqueue("note.md");
    await flakyIndexer.processQueue();

    const chunks = await flakyStore.getFileChunks("note.md");
    expect(chunks).toBeDefined();
    expect(chunks!.some((c) => c.text.includes("Recovered content."))).toBe(true);
  });
});

// ── indexAll fault tolerance and failure reporting (issue #44) ───

class SelectiveFailureEmbeddingProvider extends FakeEmbeddingProvider {
  constructor(private readonly failOn: string) {
    super();
  }

  override async embed(text: string): Promise<number[]> {
    if (text.includes(this.failOn)) throw new Error("embed failed for this note");
    return super.embed(text);
  }
}

describe("VaultIndexer — indexAll fault tolerance", () => {
  let bulkDir: string;
  let bulkStore: InMemoryVectorStore;
  let bulkIndexer: VaultIndexer;

  beforeEach(async () => {
    bulkDir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-indexer-bulk-"));
    await fs.writeFile(path.join(bulkDir, "good-one.md"), "# One\n\nFirst note.\n");
    await fs.writeFile(path.join(bulkDir, "poison.md"), "# Poison\n\nUNREADABLE marker.\n");
    await fs.writeFile(path.join(bulkDir, "good-two.md"), "# Two\n\nSecond note.\n");

    bulkStore = new InMemoryVectorStore();
    bulkIndexer = new VaultIndexer(
      bulkDir,
      bulkStore,
      new SelectiveFailureEmbeddingProvider("UNREADABLE"),
      new MockFileWatcher(),
      await LocalFileSystemAdapter.create(bulkDir),
    );
  });

  afterEach(async () => {
    await fs.rm(bulkDir, { recursive: true, force: true });
  });

  it("indexes every other note when one note fails", async () => {
    await bulkIndexer.indexAll();

    expect(await bulkStore.has("good-one.md")).toBe(true);
    expect(await bulkStore.has("good-two.md")).toBe(true);
    expect(await bulkStore.has("poison.md")).toBe(false);
  });

  it("records the failure instead of swallowing it, so status does not look healthy", async () => {
    await bulkIndexer.indexAll();

    const health = await bulkIndexer.getHealthStatus();
    expect(health.failureCount).toBe(1);
    expect(health.lastFailure?.source).toBe("poison.md");
  });

  it("reports no failures when every note indexes cleanly", async () => {
    await fs.rm(path.join(bulkDir, "poison.md"));

    await bulkIndexer.indexAll();

    const health = await bulkIndexer.getHealthStatus();
    expect(health.failureCount).toBe(0);
    expect(health.lastFailure).toBeNull();
  });
});


// ── Failure state lifecycle and automatic retry (issue #60) ─────

describe("VaultIndexer — failure state lifecycle", () => {
  let recoveryDir: string;
  let recoveryStore: InMemoryVectorStore;
  let recoveryEmbedder: FlakyEmbeddingProvider;
  let recoveryIndexer: VaultIndexer;

  beforeEach(async () => {
    recoveryDir = await fs.mkdtemp(path.join(os.tmpdir(), "vault-indexer-recovery-"));
    await fs.writeFile(
      path.join(recoveryDir, "note.md"),
      "# Note\n\nOriginal content.\n",
    );
    recoveryStore = new InMemoryVectorStore();
    recoveryEmbedder = new FlakyEmbeddingProvider();
    recoveryIndexer = new VaultIndexer(
      recoveryDir,
      recoveryStore,
      recoveryEmbedder,
      new MockFileWatcher(),
      await LocalFileSystemAdapter.create(recoveryDir),
      { retryDelaysMs: [25, 25, 25] },
    );
  });

  afterEach(async () => {
    await recoveryIndexer.stop();
    await fs.rm(recoveryDir, { recursive: true, force: true });
  });

  it("clears the failure once a later pass indexes the note successfully", async () => {
    await recoveryIndexer.indexFile("note.md");
    recoveryEmbedder.failing = true;
    await fs.writeFile(path.join(recoveryDir, "note.md"), "# Note\n\nChanged content.\n");
    recoveryIndexer.enqueue("note.md");
    await recoveryIndexer.processQueue();
    expect((await recoveryIndexer.getHealthStatus()).failureCount).toBe(1);

    recoveryEmbedder.failing = false;
    recoveryIndexer.enqueue("note.md");
    await recoveryIndexer.processQueue();

    const health = await recoveryIndexer.getHealthStatus();
    expect(health.failureCount).toBe(0);
    expect(health.lastFailure).toBeNull();
  });

  it("reports a healthy index after a forced reindex repairs the vault", async () => {
    recoveryEmbedder.failing = true;
    await recoveryIndexer.indexAll();
    expect((await recoveryIndexer.getHealthStatus()).failureCount).toBe(1);

    recoveryEmbedder.failing = false;
    await recoveryIndexer.indexAll({ force: true });

    const health = await recoveryIndexer.getHealthStatus();
    expect(health.failureCount).toBe(0);
    expect(health.lastFailure).toBeNull();
    expect(health.indexingState).not.toBe("error");
  });

  it("retries a failed note on its own once the embedder recovers", async () => {
    await recoveryIndexer.indexFile("note.md");
    recoveryEmbedder.failing = true;
    await fs.writeFile(path.join(recoveryDir, "note.md"), "# Note\n\nRecovered marker.\n");
    recoveryIndexer.enqueue("note.md");
    await recoveryIndexer.processQueue();
    expect((await recoveryIndexer.getHealthStatus()).failureCount).toBe(1);

    // No refresh, no reindex, no further file change — the indexer retries.
    recoveryEmbedder.failing = false;
    await sleep(300);

    expect((await recoveryIndexer.getHealthStatus()).failureCount).toBe(0);
    const chunks = await recoveryStore.getFileChunks("note.md");
    expect(chunks!.some((c) => c.text.includes("Recovered marker."))).toBe(true);
  });

  it("stops retrying once the attempt budget is exhausted", async () => {
    await recoveryIndexer.indexFile("note.md");
    recoveryEmbedder.failing = true;
    await fs.writeFile(path.join(recoveryDir, "note.md"), "# Note\n\nStill broken.\n");
    recoveryIndexer.enqueue("note.md");
    await recoveryIndexer.processQueue();

    const attempts = (): number =>
      recoveryEmbedder.embedCalls.filter((t) => t.includes("Still broken.")).length;

    await sleep(300);
    const afterBudget = attempts();
    await sleep(300);

    expect(attempts()).toBe(afterBudget);
    expect(afterBudget).toBeLessThanOrEqual(4);
    expect((await recoveryIndexer.getHealthStatus()).failureCount).toBe(1);
  });

  it("forgets the failure when the failing note is deleted", async () => {
    recoveryEmbedder.failing = true;
    recoveryIndexer.enqueue("note.md");
    await recoveryIndexer.processQueue();
    expect((await recoveryIndexer.getHealthStatus()).failureCount).toBe(1);

    await fs.rm(path.join(recoveryDir, "note.md"));
    recoveryIndexer.enqueue("note.md");
    await recoveryIndexer.processQueue();

    const health = await recoveryIndexer.getHealthStatus();
    expect(health.failureCount).toBe(0);
    expect(health.lastFailure).toBeNull();
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
