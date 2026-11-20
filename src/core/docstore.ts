import { A } from "./automerge.ts";
import { sha256Hex } from "./ids.ts";
import type { StorageAdapterInterface, StorageKey } from "./storage.ts";

interface ChunkInfo {
	key: StorageKey;
	type: "snapshot" | "incremental";
	size: number;
}

interface Entry {
	doc: A.Doc<any>;
	savedHeads: A.Heads;
	chunks: ChunkInfo[];
}

export interface ChangeOptions {
	/** Automerge author (hex) to attribute the change to. */
	author: string;
	message?: string;
	/** Unix time in seconds. */
	time?: number;
}

export interface CreateWithActor {
	/** Fixed actor id (hex); the doc gets no author. */
	actor: string;
	message?: string;
	time?: number;
}

/**
 * Loads, caches and persists Automerge documents.
 *
 * - All work on a document is serialized through a per-document queue, so
 *   callers never race on the same doc.
 * - Persistence follows automerge-repo's StorageSubsystem: incremental chunks
 *   after each change, compacted into one snapshot once the incrementals
 *   outgrow it.
 * - Docs are never handed out; callers get to look at them inside `read()`.
 *   That lets us free the WASM memory of least-recently-used docs.
 */
export class DocStore {
	private entries = new Map<string, Entry>();
	private queues = new Map<string, Promise<unknown>>();
	private pinned = new Set<string>();
	private storage: StorageAdapterInterface;
	private opts: { author: string; maxCached?: number };

	constructor(storage: StorageAdapterInterface, opts: { author: string; maxCached?: number }) {
		this.storage = storage;
		this.opts = opts;
	}

	setDefaultAuthor(author: string) {
		this.opts.author = author;
	}

	pin(id: string) {
		this.pinned.add(id);
	}

	/** Run `fn` after all earlier work on doc `id` has settled. */
	private enqueue<R>(id: string, fn: () => Promise<R>): Promise<R> {
		const prev = this.queues.get(id) ?? Promise.resolve();
		const next = prev.then(fn, fn);
		const settled = next.then(
			() => undefined,
			() => undefined,
		);
		this.queues.set(id, settled);
		void settled.then(() => {
			if (this.queues.get(id) === settled) this.queues.delete(id);
			this.evict();
		});
		return next;
	}

	private async entry(id: string): Promise<Entry | undefined> {
		const cached = this.entries.get(id);
		if (cached) {
			// Map preserves insertion order; re-insert to mark as most recently used.
			this.entries.delete(id);
			this.entries.set(id, cached);
			return cached;
		}
		const snapshots = await this.storage.loadRange([id, "snapshot"]);
		const incrementals = await this.storage.loadRange([id, "incremental"]);
		if (snapshots.length === 0 && incrementals.length === 0) return undefined;

		let doc = A.init<any>({ author: this.opts.author });
		const chunks: ChunkInfo[] = [];
		for (const [type, list] of [["snapshot", snapshots], ["incremental", incrementals]] as const) {
			for (const chunk of list) {
				if (!chunk.data) continue;
				try {
					doc = A.loadIncremental(doc, chunk.data);
					chunks.push({ key: chunk.key, type, size: chunk.data.byteLength });
				} catch (err) {
					// A half-written chunk (crash, sync conflict) shouldn't make the whole doc unreadable.
					console.warn(`[automerge-history] skipping unreadable chunk ${chunk.key.join("/")}`, err);
				}
			}
		}
		const entry: Entry = { doc, savedHeads: A.getHeads(doc), chunks };
		this.entries.set(id, entry);
		return entry;
	}

	private evict() {
		const max = this.opts.maxCached ?? 64;
		if (this.entries.size <= max) return;
		for (const [id, entry] of this.entries) {
			if (this.entries.size <= max) break;
			if (this.pinned.has(id) || this.queues.has(id)) continue;
			this.entries.delete(id);
			A.free(entry.doc);
		}
	}

	/** Look at a doc. Returns undefined if it doesn't exist. Don't let `doc` escape `fn`. */
	read<T, R>(id: string, fn: (doc: A.Doc<T>) => R): Promise<R | undefined> {
		return this.enqueue(id, async () => {
			const e = await this.entry(id);
			return e ? fn(e.doc as A.Doc<T>) : undefined;
		});
	}

	exists(id: string): Promise<boolean> {
		return this.read(id, () => true).then((r) => r === true);
	}

	/**
	 * Create a doc. Pass `actor` instead of `author` for a deterministic first
	 * change (same actor + same ops + same time = same change hash on every device).
	 */
	create<T>(id: string, opts: ChangeOptions | CreateWithActor, init: (doc: T) => void): Promise<void> {
		return this.enqueue(id, async () => {
			if (await this.entry(id)) throw new Error(`Document ${id} already exists`);
			const initOpts = "actor" in opts ? { actor: opts.actor } : { author: opts.author };
			const doc = A.change(A.init<T>(initOpts), { message: opts.message, time: opts.time }, init);
			const entry: Entry = { doc, savedHeads: [], chunks: [] };
			this.entries.set(id, entry);
			await this.persist(id, entry);
		});
	}

	/**
	 * Change a doc as `opts.author`. Resolves false if nothing changed (e.g.
	 * the text was already up to date) or the doc doesn't exist.
	 */
	change<T>(id: string, opts: ChangeOptions, fn: (doc: T) => void): Promise<boolean> {
		return this.enqueue(id, async () => {
			const e = await this.entry(id);
			if (!e) return false;
			const before = A.getHeads(e.doc);
			const changeOpts = { message: opts.message, time: opts.time };
			let next: A.Doc<any>;
			if (opts.author === A.getAuthor(e.doc)) {
				next = A.change(e.doc, changeOpts, fn);
			} else {
				// Each author writes through its own fork (and so its own actor id), then we merge it in.
				let fork = A.clone(e.doc, { author: opts.author });
				fork = A.change(fork, changeOpts, fn);
				if (sameHeads(A.getHeads(fork), before)) {
					A.free(fork);
					return false;
				}
				next = A.merge(e.doc, fork);
				A.free(fork);
			}
			if (sameHeads(A.getHeads(next), before)) return false;
			e.doc = next;
			await this.persist(id, e);
			return true;
		});
	}

	/** Delete a doc and all of its stored chunks. */
	delete(id: string): Promise<void> {
		return this.enqueue(id, async () => {
			const e = this.entries.get(id);
			this.entries.delete(id);
			if (e) A.free(e.doc);
			await this.storage.removeRange([id]);
		});
	}

	/** Forget the in-memory copy so the next access reloads from storage. */
	unload(id: string): Promise<void> {
		return this.enqueue(id, async () => {
			const e = this.entries.get(id);
			this.entries.delete(id);
			if (e) A.free(e.doc);
		});
	}

	/** Wait for all queued work to finish. */
	async flush(): Promise<void> {
		while (this.queues.size > 0) await Promise.all(this.queues.values());
	}

	close() {
		for (const e of this.entries.values()) A.free(e.doc);
		this.entries.clear();
	}

	private async persist(id: string, e: Entry) {
		const heads = A.getHeads(e.doc);
		if (sameHeads(heads, e.savedHeads)) return;
		if (e.chunks.length === 0 || this.shouldCompact(e)) {
			await this.compact(id, e);
			return;
		}
		const binary = A.saveSince(e.doc, e.savedHeads);
		const key = [id, "incremental", await sha256Hex(binary)];
		await this.storage.save(key, binary);
		e.chunks.push({ key, type: "incremental", size: binary.byteLength });
		e.savedHeads = heads;
	}

	private shouldCompact(e: Entry) {
		let snapshot = 0;
		let incremental = 0;
		for (const c of e.chunks) {
			if (c.type === "snapshot") snapshot += c.size;
			else incremental += c.size;
		}
		return incremental >= snapshot;
	}

	private async compact(id: string, e: Entry) {
		const binary = A.save(e.doc);
		const heads = A.getHeads(e.doc);
		const key = [id, "snapshot", await sha256Hex([...heads].sort().join(","))];
		await this.storage.save(key, binary);
		const keep = key.join("/");
		for (const c of e.chunks) if (c.key.join("/") !== keep) await this.storage.remove(c.key);
		e.chunks = [{ key, type: "snapshot", size: binary.byteLength }];
		e.savedHeads = heads;
	}
}

export function sameHeads(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const set = new Set(a);
	return b.every((h) => set.has(h));
}
