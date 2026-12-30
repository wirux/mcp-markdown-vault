import path from "node:path";
import type {
  IEmbeddingProvider,
  IFileSystemAdapter,
  IFileWatcher,
  IVectorStore,
  VectorChunk,
} from "../domain/interfaces/index.js";
import { NoteNotFoundError } from "../domain/errors/index.js";
import { MarkdownChunker } from "./chunker.js";
import { MarkdownPipeline } from "./markdown-pipeline.js";

export interface WatcherOptions {
  /** Milliseconds to debounce file-change events. Default: 500. */
  debounceMs?: number;
}

export interface VaultIndexerOptions {
  /** Meaningful-change threshold that triggers threshold subscribers. Default: 5. */
  threshold?: number;
  /**
   * Delays before each automatic retry of a failed note. The array length is
   * the retry budget per note. Default: 5s, 20s, 60s.
   */
  retryDelaysMs?: number[];
}

/** State of a note that failed to index, used to drive bounded retries. */
interface FailureRecord {
  time: Date;
  attempts: number;
}

/** Snapshot of the indexer's current health and operational state. */
export interface IndexingHealthStatus {
  /** Derived state priority: 'indexing' > 'watching' > 'error' > 'idle'. */
  indexingState: "idle" | "indexing" | "watching" | "error";
  watcherState: "stopped" | "active";
  queueDepth: number;
  failureCount: number;
  lastFailure: { time: string; source: string } | null;
  indexedDocuments: number;
}

/**
 * Indexes vault notes into a vector store.
 *
 * Supports:
 * - One-shot full-vault indexing (`indexAll`)
 * - Single-file indexing (`indexFile`) / removal (`removeFile`)
 * - Offline queue with deduplication (`enqueue` / `processQueue`)
 * - Live file watching with debounced auto-queuing (`startWatching`)
 */
export class VaultIndexer {
  private readonly vaultRoot: string;
  private readonly store: IVectorStore;
  private readonly embedder: IEmbeddingProvider;
  private readonly watcherAdapter: IFileWatcher;
  private readonly fs: IFileSystemAdapter;
  private readonly chunker: MarkdownChunker;
  private readonly threshold: number;
  private readonly retryDelaysMs: number[];
  private watcherActive = false;

  /** Callbacks invoked after a file is successfully indexed. */
  private readonly onFileIndexedCbs: Array<
    (relativePath: string, content: string) => void
  > = [];
  /** Callbacks invoked after a file is removed from the index. */
  private readonly onFileRemovedCbs: Array<(relativePath: string) => void> = [];
  /** Callbacks invoked when the meaningful change threshold is reached. */
  private readonly onThresholdReachedCbs: Array<() => void> = [];
  /** Count of meaningful non-meta changes since last threshold/reset. */
  private meaningfulChangeCount = 0;

  /** Set of vault-relative paths pending indexing. */
  private readonly queue = new Set<string>();
  /** Debounce timers keyed by relative path. */
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Serialization guard — prevents concurrent processQueue runs. */
  private isProcessing = false;

  /** Notes whose last indexing attempt failed, keyed by vault-relative path. */
  private readonly failures = new Map<string, FailureRecord>();
  /** Pending automatic retry of the failed notes, if one is scheduled. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  /** Number of notes currently failing to index. */
  get failureCount(): number {
    return this.failures.size;
  }

  /** Timestamp of the most recent indexing failure, or null if none. */
  get lastFailureTime(): Date | null {
    return this.latestFailure()?.[1].time ?? null;
  }

  /** Vault-relative path of the most recently failed file, or null if none. */
  get lastFailureSource(): string | null {
    return this.latestFailure()?.[0] ?? null;
  }

  constructor(
    vaultRoot: string,
    store: IVectorStore,
    embedder: IEmbeddingProvider,
    watcher: IFileWatcher,
    fs: IFileSystemAdapter,
    options?: VaultIndexerOptions,
  ) {
    this.vaultRoot = path.resolve(vaultRoot);
    this.store = store;
    this.embedder = embedder;
    this.watcherAdapter = watcher;
    this.fs = fs;
    this.chunker = new MarkdownChunker(new MarkdownPipeline());
    this.threshold = options?.threshold ?? 5;
    this.retryDelaysMs = options?.retryDelaysMs ?? [5_000, 20_000, 60_000];
  }

  /** Registers a callback invoked after a file is successfully indexed. */
  addOnFileIndexed(cb: (relativePath: string, content: string) => void): void {
    this.onFileIndexedCbs.push(cb);
  }

  /** Registers a callback invoked after a file is removed from the index. */
  addOnFileRemoved(cb: (relativePath: string) => void): void {
    this.onFileRemovedCbs.push(cb);
  }

  /** Registers a callback invoked when the meaningful change threshold is reached. */
  addOnThresholdReached(cb: () => void): void {
    this.onThresholdReachedCbs.push(cb);
  }

  /** @deprecated Use addOnFileIndexed(cb) to register multiple subscribers. */
  setOnFileIndexed(cb: (relativePath: string, content: string) => void): void {
    this.onFileIndexedCbs.length = 0;
    this.onFileIndexedCbs.push(cb);
  }

  /** @deprecated Use addOnFileRemoved(cb) to register multiple subscribers. */
  setOnFileRemoved(cb: (relativePath: string) => void): void {
    this.onFileRemovedCbs.length = 0;
    this.onFileRemovedCbs.push(cb);
  }

  getChangeCount(): number {
    return this.meaningfulChangeCount;
  }

  resetChangeCount(): void {
    this.meaningfulChangeCount = 0;
  }

  /** Number of files currently in the offline queue. */
  get queueSize(): number {
    return this.queue.size;
  }

  // ── Single-file operations ─────────────────────────────────────

  async indexFile(
    relativePath: string,
    options?: { force?: boolean },
  ): Promise<void> {
    const content = await this.fs.readNote(relativePath);

    const chunks = this.chunker.chunk(content);
    if (chunks.length === 0) {
      await this.store.delete(relativePath);
      return;
    }

    if (!options?.force) {
      const existing = await this.store.getFileChunks?.(relativePath);
      if (
        existing !== undefined &&
        existing.length === chunks.length &&
        chunks.every((chunk, i) => {
          const prev = existing[i];
          return (
            prev !== undefined &&
            prev.text === chunk.text &&
            prev.headingPath.join("\u0000") ===
              chunk.headingPath.join("\u0000")
          );
        })
      ) {
        // Chunk-invisible edits (e.g. frontmatter-only changes) still need
        // to reach subscribers (backlink index) even though nothing is
        // re-embedded.
        this.notifyFileIndexed(relativePath, content);
        return;
      }
    }

    const vectorChunks: VectorChunk[] = [];
    for (const chunk of chunks) {
      const vector = await this.embedder.embed(chunk.text);
      vectorChunks.push({
        chunkId: chunk.headingPath.join(" > ") || "root",
        vector,
        text: chunk.text,
        headingPath: chunk.headingPath,
      });
    }

    await this.store.upsert({ docPath: relativePath, chunks: vectorChunks });

    this.notifyFileIndexed(relativePath, content);
    this.recordMeaningfulChange(relativePath);
  }

  async removeFile(relativePath: string): Promise<void> {
    await this.store.delete(relativePath);
    this.failures.delete(relativePath);
    this.notifyFileRemoved(relativePath);
    this.recordMeaningfulChange(relativePath);
  }

  // ── Bulk indexing ──────────────────────────────────────────────

  async indexAll(options?: { force?: boolean }): Promise<void> {
    const files = await this.fs.listNotes();
    for (const file of files) {
      // Per-file fault tolerance: one bad note must not abort the vault.
      await this.indexAndTrack(file, options);
    }
    this.scheduleFailureRetry();
  }

  // ── Offline queue ──────────────────────────────────────────────

  enqueue(relativePath: string): void {
    this.queue.add(relativePath);
  }

  async processQueue(): Promise<void> {
    const paths = [...this.queue];
    this.queue.clear();

    for (const relPath of paths) {
      await this.indexQueuedPath(relPath);
    }
    this.scheduleFailureRetry();
  }

  private async drain(): Promise<void> {
    if (this.isProcessing) return;
    this.isProcessing = true;
    try {
      while (this.queue.size > 0) {
        const paths = [...this.queue];
        this.queue.clear();
        for (const relPath of paths) {
          await this.indexQueuedPath(relPath);
        }
      }
    } finally {
      this.isProcessing = false;
    }
    this.scheduleFailureRetry();
  }

  /** Index a queued note, treating a vanished file as a removal, not a failure. */
  private async indexQueuedPath(relPath: string): Promise<void> {
    if (!(await this.fs.exists(relPath))) {
      // File disappeared before processing — expected removal, not a failure.
      await this.removeFile(relPath);
      return;
    }
    await this.indexAndTrack(relPath);
  }

  // ── Failure tracking and retry ─────────────────────────────────

  /**
   * Index a note and keep the failure set in sync with the outcome.
   *
   * A failed note keeps its stored vectors — it stays searchable under its
   * previous content while `scheduleFailureRetry` works on getting it fresh
   * again. Deleting on failure would turn a transient embedding outage into
   * a full re-embed of every affected note.
   */
  private async indexAndTrack(
    relPath: string,
    options?: { force?: boolean },
  ): Promise<void> {
    try {
      await this.indexFile(relPath, options);
      this.failures.delete(relPath);
    } catch (error) {
      if (isExpectedMissingNote(error)) {
        await this.removeFile(relPath);
        return;
      }
      const attempts = (this.failures.get(relPath)?.attempts ?? 0) + 1;
      this.failures.set(relPath, { time: new Date(), attempts });
      console.error(`[VaultIndexer] Failed to index ${relPath}:`, error);
    }
  }

  /**
   * Queue another attempt at the notes that are still failing.
   *
   * Without this an embedding outage leaves those notes stale until the
   * process restarts or someone calls `system.refresh` by hand. Each note has
   * a bounded retry budget (`retryDelaysMs`), so a permanently broken note
   * stops being retried but keeps being reported by `getHealthStatus`.
   */
  private scheduleFailureRetry(): void {
    if (this.retryTimer !== null) return;

    const retryable = this.retryableFailures();
    if (retryable.length === 0) return;

    const nextAttempt = Math.min(...retryable.map(([, r]) => r.attempts));
    const delay = this.retryDelaysMs[nextAttempt - 1];
    if (delay === undefined) return;

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      for (const [relPath] of this.retryableFailures()) this.enqueue(relPath);
      void this.drain();
    }, delay);
    this.retryTimer.unref?.();
  }

  /** Failed notes that have not yet exhausted their retry budget. */
  private retryableFailures(): Array<[string, FailureRecord]> {
    return [...this.failures].filter(
      ([, record]) => record.attempts <= this.retryDelaysMs.length,
    );
  }

  private latestFailure(): [string, FailureRecord] | null {
    let latest: [string, FailureRecord] | null = null;
    for (const entry of this.failures) {
      if (latest === null || entry[1].time > latest[1].time) latest = entry;
    }
    return latest;
  }

  // ── File watching ──────────────────────────────────────────────

  async startWatching(options?: WatcherOptions): Promise<void> {
    const debounceMs = options?.debounceMs ?? 500;

    this.watcherAdapter.watch(this.vaultRoot, {
      persistent: true,
    });
    this.watcherActive = true;

    const handleChange = (absPath: string): void => {
      const relPath = path.relative(this.vaultRoot, absPath);
      if (!relPath.endsWith(".md")) return;

      // Clear existing debounce timer for this path
      const existing = this.debounceTimers.get(relPath);
      if (existing) clearTimeout(existing);

      const timer = setTimeout(() => {
        this.debounceTimers.delete(relPath);
        this.enqueue(relPath);
        void this.drain();
      }, debounceMs);

      this.debounceTimers.set(relPath, timer);
    };

    this.watcherAdapter.on("add", handleChange);
    this.watcherAdapter.on("change", handleChange);
    this.watcherAdapter.on("unlink", (absPath: string) => {
      const relPath = path.relative(this.vaultRoot, absPath);
      if (!relPath.endsWith(".md")) return;
      this.enqueue(relPath);
      void this.drain();
    });
  }

  async stop(): Promise<void> {
    // Clear all debounce timers
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    if (this.watcherActive) {
      await this.watcherAdapter.close();
      this.watcherActive = false;
    }
  }

  async getHealthStatus(): Promise<IndexingHealthStatus> {
    const indexingState: IndexingHealthStatus["indexingState"] = this.isProcessing
      ? "indexing"
      : this.watcherActive
        ? "watching"
        : this.failureCount > 0
          ? "error"
          : "idle";

    const latest = this.latestFailure();
    const lastFailure =
      latest !== null
        ? { time: latest[1].time.toISOString(), source: latest[0] }
        : null;

    return {
      indexingState,
      watcherState: this.watcherActive ? "active" : "stopped",
      queueDepth: this.queue.size,
      failureCount: this.failureCount,
      lastFailure,
      indexedDocuments: await this.store.size(),
    };
  }

  private notifyFileIndexed(relativePath: string, content: string): void {
    for (const callback of this.onFileIndexedCbs) {
      callback(relativePath, content);
    }
  }

  private notifyFileRemoved(relativePath: string): void {
    for (const callback of this.onFileRemovedCbs) {
      callback(relativePath);
    }
  }

  private recordMeaningfulChange(relativePath: string): void {
    if (relativePath.startsWith("meta/")) {
      return;
    }

    this.meaningfulChangeCount++;

    if (this.meaningfulChangeCount >= this.threshold) {
      for (const callback of this.onThresholdReachedCbs) {
        callback();
      }
      this.resetChangeCount();
    }
  }
}

function isExpectedMissingNote(error: unknown): boolean {
  return error instanceof NoteNotFoundError;
}
