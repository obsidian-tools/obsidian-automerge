import { A } from "./automerge.ts";
import { DocStore } from "./docstore.ts";
import { type ChangeInfo, type ChangeMeta, diffText, encodeMeta, listChanges, type NoteDoc, type TextDiff, textAt } from "./history.ts";
import { newAuthorId, newDocumentId } from "./ids.ts";

export type AuthorKind = "human" | "agent" | "tool";

export interface AuthorInfo {
	/** Stable key identifying the author across devices, e.g. "user" or "pi". */
	key: string;
	name: string;
	kind: AuthorKind;
}

/** The vault-wide index document: which doc holds which note, plus who's who. */
export interface VaultIndex {
	files: { [path: string]: string };
	trash: { [docId: string]: { path: string; deletedAt: number } };
	authors: { [authorId: string]: AuthorInfo };
}

export const INDEX_ID = "index";
/** Actor for the index's first change only; see load(). */
const INDEX_GENESIS_ACTOR = "00".repeat(16);
/** Obsidian writes typing to disk on a 2 s debounce. */
const EDITOR_SAVE_DELAY_MS = 2500;
/** Agent edits that never end stop claiming files after this long. */
const MAX_EDIT_MS = 15 * 60_000;

export interface RecorderHost {
	/** Read a note straight from disk; null if it doesn't exist. */
	readText(path: string): Promise<string | null>;
	/** Device-local state (not synced with the vault). */
	loadLocalState(): LocalState;
	saveLocalState(state: LocalState): void;
}

/** Per-device bookkeeping, keyed by note path. */
export interface LocalState {
	/** When we last confirmed history matched the file (ms). */
	lastSeen: Record<string, number>;
	/** Notes with edits buffered but not yet committed (ms of first edit). */
	dirty: Record<string, number>;
}

/** Validate whatever was stored; anything malformed is dropped. */
export function parseLocalState(raw: unknown): LocalState {
	const map = (v: unknown): Record<string, number> => {
		if (!v || typeof v !== "object") return {};
		return Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === "number"));
	};
	const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	return { lastSeen: map(o.lastSeen), dirty: map(o.dirty) };
}

export interface RecorderSettings {
	/** Snapshot after this long without edits to a note. */
	idleMs: number;
	/** ...but never let unsnapshotted edits get older than this. */
	maxMs: number;
	/** How long after an agent edit ends to keep attributing file-watcher events to it. */
	graceMs: number;
}

export interface EditMeta {
	label?: string;
	context?: string;
}

interface Pending {
	text: string;
	first: number;
	timer: ReturnType<typeof setTimeout>;
}

interface ActiveEdit {
	author: string;
	/** null = unknown (e.g. a shell command): claim whatever changes while it runs. */
	paths: Set<string> | null;
	meta: EditMeta;
	start: number;
	end?: number;
	touched: Set<string>;
}

export interface NoteHistory {
	docId: string;
	changes: ChangeInfo[];
	heads: string[];
}

type Listener = (path: string) => void;

/**
 * Turns file events into Automerge history.
 *
 * Edits made in Obsidian are buffered per note and committed as one change
 * ("automatic snapshot") once the note has been idle for a while. Agents
 * bracket their writes with beginEdit()/end(), which commits any buffered
 * user edits first so each author's changes stay separate.
 */
export class Recorder {
	readonly store: DocStore;
	private host: RecorderHost;
	settings: RecorderSettings;

	private index: VaultIndex = { files: {}, trash: {}, authors: {} };
	private pending = new Map<string, Pending>();
	private edits = new Set<ActiveEdit>();
	private userTypedAt = new Map<string, number>();
	private lastSeen: Record<string, number>;
	private dirty: Record<string, number>;
	private saveLocalTimer: ReturnType<typeof setTimeout> | null = null;
	/** All commits and index updates run one at a time, in order. */
	private serial: Promise<unknown> = Promise.resolve();
	private listeners = new Set<Listener>();
	userAuthor = "";

	constructor(store: DocStore, host: RecorderHost, settings: RecorderSettings) {
		this.store = store;
		this.host = host;
		this.settings = settings;
		this.store.pin(INDEX_ID);
		const local = host.loadLocalState();
		this.lastSeen = local.lastSeen;
		this.dirty = local.dirty;
	}

	// ---------------------------------------------------------------- setup

	async load(userName = "You") {
		let existing = await this.store.read<VaultIndex, Partial<VaultIndex>>(INDEX_ID, (d) => A.toJS(d) as Partial<VaultIndex>);
		if (!existing) {
			// Every device creates the index with the same first change (fixed actor, no
			// time, no author), so two devices that both start fresh end up with one
			// index rather than two conflicting ones.
			await this.store.create<VaultIndex>(INDEX_ID, { actor: INDEX_GENESIS_ACTOR, time: 0 }, (d) => {
				d.files = {};
				d.trash = {};
				d.authors = {};
			});
			existing = { files: {}, trash: {}, authors: {} };
		}
		if (!existing.files || !existing.trash || !existing.authors) {
			throw new Error("The history index in .automerge is incomplete — if it's still syncing from another device, reload once it's done.");
		}
		this.index = { files: existing.files, trash: existing.trash, authors: existing.authors };
		const user = this.findAuthor("user") ?? newAuthorId();
		this.userAuthor = user;
		this.store.setDefaultAuthor(user);
		// The index was loaded before we knew who the user is; reload it as them.
		await this.store.unload(INDEX_ID);
		if (!this.index.authors[user]) {
			await this.updateIndex((d) => {
				d.authors[user] = { key: "user", name: userName, kind: "human" };
			});
		}
	}

	onChange(fn: Listener): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private emit(path: string) {
		for (const fn of this.listeners) fn(path);
	}

	private findAuthor(key: string): string | undefined {
		return Object.entries(this.index.authors).find(([, a]) => a.key === key)?.[0];
	}

	/** Look up (or create) the author with this key. */
	registerAuthor(info: AuthorInfo): string {
		const id = this.findAuthor(info.key) ?? newAuthorId();
		const known = this.index.authors[id];
		if (!known || known.name !== info.name || known.kind !== info.kind) {
			void this.enqueue(() =>
				this.updateIndex((d) => {
					d.authors[id] = { ...info };
				}),
			);
			this.index.authors[id] = { ...info };
		}
		return id;
	}

	authors(): Readonly<Record<string, AuthorInfo>> {
		return this.index.authors;
	}

	docIdFor(path: string): string | undefined {
		return this.index.files[path];
	}

	trashed(): { docId: string; path: string; deletedAt: number }[] {
		return Object.entries(this.index.trash)
			.map(([docId, t]) => ({ docId, ...t }))
			.sort((a, b) => b.deletedAt - a.deletedAt);
	}

	// ---------------------------------------------------------------- serial work

	private enqueue<R>(fn: () => Promise<R>): Promise<R> {
		const next = this.serial.then(fn, fn);
		this.serial = next.catch((err) => console.error("[automerge-history]", err));
		return next;
	}

	/** Resolves once everything queued so far (including buffered snapshots, if flushed) is stored. */
	async idle(): Promise<void> {
		let current: Promise<unknown>;
		do {
			current = this.serial;
			await current;
		} while (current !== this.serial);
		await this.store.flush();
	}

	private async updateIndex(fn: (d: VaultIndex) => void) {
		fn(this.index);
		await this.store.change<VaultIndex>(INDEX_ID, { author: this.userAuthor }, fn);
	}

	/** Write `text` into the note's history as `author`. Creates the doc on first sight. */
	private commit(path: string, text: string, author: string, meta: ChangeMeta): Promise<void> {
		return this.enqueue(async () => {
			const time = Math.floor(Date.now() / 1000);
			let docId = this.index.files[path];
			if (!docId) {
				docId = newDocumentId();
				await this.store.create<NoteDoc>(docId, { author, time, message: encodeMeta({ ...meta, kind: meta.kind === "agent" ? "agent" : "create", path }) }, (d) => {
					d.content = text;
				});
				const id = docId;
				await this.updateIndex((d) => {
					d.files[path] = id;
				});
				this.emit(path);
			} else {
				const changed = await this.store.change<NoteDoc>(docId, { author, time, message: encodeMeta({ ...meta, path }) }, (d) => {
					if (typeof d.content !== "string") d.content = "";
					A.updateText(d, ["content"], text);
				});
				if (changed) this.emit(path);
			}
			this.markSeen(path);
		});
	}

	private markSeen(path: string) {
		this.lastSeen[path] = Date.now();
		delete this.dirty[path];
		this.scheduleSaveLocal();
	}

	private scheduleSaveLocal() {
		if (this.saveLocalTimer) return;
		this.saveLocalTimer = setTimeout(() => this.saveLocal(), 2000);
	}

	saveLocal() {
		if (this.saveLocalTimer) clearTimeout(this.saveLocalTimer);
		this.saveLocalTimer = null;
		this.host.saveLocalState({ lastSeen: this.lastSeen, dirty: this.dirty });
	}

	// ---------------------------------------------------------------- user edits

	/** The user typed in a note (as opposed to the file changing underneath the editor). */
	userTyped(path: string) {
		this.userTypedAt.set(path, Date.now());
	}

	/** Which agent edit, if any, a file event for `path` belongs to. */
	private claimant(path: string): ActiveEdit | undefined {
		const now = Date.now();
		const typed = this.userTypedAt.get(path) ?? 0;
		for (const e of this.edits) {
			if (e.end !== undefined && now - e.end > this.settings.graceMs) continue;
			// An edit whose end() never came (the agent crashed) stops claiming files eventually.
			if (e.end === undefined && now - e.start > MAX_EDIT_MS) continue;
			// Obsidian saves typing up to ~2s late, so typing shortly before the edit began is still the user's.
			if (typed > e.start - EDITOR_SAVE_DELAY_MS) continue;
			if (e.paths ? e.paths.has(path) : true) return e;
		}
		return undefined;
	}

	/** A note was written (by Obsidian's editor or anything else). `text` is its new content. */
	noteModified(path: string, text: string) {
		const claim = this.claimant(path);
		if (claim) {
			// Known-path edits read the file themselves when they end. Unknown-path edits
			// collect what changed; if they already ended, commit straight away.
			if (!claim.paths) {
				claim.touched.add(path);
				if (claim.end !== undefined) void this.commit(path, text, claim.author, agentMeta(claim.meta));
			}
			return;
		}
		const now = Date.now();
		const prev = this.pending.get(path);
		if (prev) clearTimeout(prev.timer);
		const first = prev?.first ?? now;
		const wait = Math.max(0, Math.min(this.settings.idleMs, first + this.settings.maxMs - now));
		this.pending.set(path, { text, first, timer: setTimeout(() => this.flush(path), wait) });
		if (!this.dirty[path]) {
			this.dirty[path] = now;
			this.scheduleSaveLocal();
		}
	}

	noteCreated(path: string, text: string) {
		if (this.index.files[path]) {
			this.noteModified(path, text);
			return;
		}
		const claim = this.claimant(path);
		if (claim && !claim.paths) claim.touched.add(path);
		if (claim) {
			if (claim.paths || claim.end !== undefined) void this.commit(path, text, claim.author, agentMeta(claim.meta));
			return;
		}
		void this.commit(path, text, this.userAuthor, { kind: "create" });
	}

	/** Commit buffered edits now: for one note, or for all of them. */
	flush(path?: string): Promise<void> {
		const paths = path === undefined ? [...this.pending.keys()] : [path];
		const done: Promise<void>[] = [];
		for (const p of paths) {
			const pending = this.pending.get(p);
			if (!pending) continue;
			clearTimeout(pending.timer);
			this.pending.delete(p);
			done.push(this.commit(p, pending.text, this.userAuthor, { kind: "edit" }));
		}
		return Promise.all(done).then(() => undefined);
	}

	/** Commit buffered edits for a note, or for every note inside a folder. */
	private flushUnder(path: string) {
		for (const p of [...this.pending.keys()]) if (p === path || p.startsWith(`${path}/`)) void this.flush(p);
	}

	noteRenamed(oldPath: string, newPath: string) {
		this.flushUnder(oldPath);
		void this.enqueue(async () => {
			const moves: [string, string][] = [];
			for (const p of Object.keys(this.index.files)) {
				if (p === oldPath) moves.push([p, newPath]);
				else if (p.startsWith(`${oldPath}/`)) moves.push([p, newPath + p.slice(oldPath.length)]);
			}
			if (moves.length === 0) return;
			await this.updateIndex((d) => {
				for (const [from, to] of moves) {
					d.files[to] = d.files[from];
					delete d.files[from];
				}
			});
			for (const [from, to] of moves) {
				if (this.lastSeen[from]) this.lastSeen[to] = this.lastSeen[from];
				delete this.lastSeen[from];
				this.emit(to);
			}
			this.scheduleSaveLocal();
		});
	}

	noteDeleted(path: string) {
		this.flushUnder(path);
		void this.enqueue(async () => {
			const gone = Object.keys(this.index.files).filter((p) => p === path || p.startsWith(`${path}/`));
			if (gone.length === 0) return;
			const now = Date.now();
			await this.updateIndex((d) => {
				for (const p of gone) {
					d.trash[d.files[p]] = { path: p, deletedAt: now };
					delete d.files[p];
				}
			});
			for (const p of gone) {
				delete this.lastSeen[p];
				this.emit(p);
			}
			this.scheduleSaveLocal();
		});
	}

	// ---------------------------------------------------------------- agent edits

	/**
	 * An author other than the user is about to write. Buffered user edits are
	 * committed first (synchronously captured, so a write racing this call
	 * can't be mistaken for the user's).
	 */
	beginEdit(author: string, paths: string[] | null, meta: EditMeta = {}): { end: (opts?: EditMeta) => Promise<void> } {
		if (paths) for (const p of paths) void this.flush(p);
		else void this.flush();
		const edit: ActiveEdit = { author, paths: paths ? new Set(paths) : null, meta, start: Date.now(), touched: new Set() };
		this.edits.add(edit);
		let ended: Promise<void> | null = null;
		return {
			end: (opts = {}) => (ended ??= this.endEdit(edit, opts)),
		};
	}

	private async endEdit(edit: ActiveEdit, opts: EditMeta) {
		edit.meta = { ...edit.meta, ...stripUndefined(opts) };
		if (!edit.paths) {
			// Wait for the file watcher to report what the command changed.
			await sleep(this.settings.graceMs);
		}
		edit.end = Date.now();
		const paths = edit.paths ?? edit.touched;
		await Promise.all(
			[...paths].map(async (p) => {
				const text = await this.host.readText(p);
				if (text !== null) await this.commit(p, text, edit.author, agentMeta(edit.meta));
			}),
		);
		setTimeout(() => this.edits.delete(edit), this.settings.graceMs);
	}

	// ---------------------------------------------------------------- startup

	/**
	 * Bring history up to date with the vault: import notes we've never seen,
	 * record edits made while Obsidian was closed, and move vanished notes to
	 * the trash. Notes that were renamed while closed are recognized by content.
	 *
	 * `files` are the notes to track; `allPaths` is every file in the vault, so
	 * notes that merely stopped being tracked (excluded, too big) aren't trashed.
	 */
	async reconcile(files: { path: string; mtime: number }[], allPaths: Iterable<string>, onProgress?: (done: number, total: number) => void) {
		const present = new Set(allPaths);
		for (const f of files) present.add(f.path);
		const missing = Object.keys(this.index.files).filter((p) => !present.has(p));
		const unknown = files.filter((f) => !this.index.files[f.path]);
		const stale = files.filter((f) => this.index.files[f.path] && f.mtime > (this.lastSeen[f.path] ?? 0));

		// Content of vanished notes, to spot renames.
		const byContent = new Map<string, string>();
		if (missing.length && unknown.length) {
			for (const p of missing) {
				const text = await this.store.read<NoteDoc, string>(this.index.files[p], (d) => d.content);
				if (typeof text === "string") byContent.set(text, p);
			}
		}

		const total = unknown.length + stale.length;
		let done = 0;
		const tick = () => onProgress?.(++done, total);

		for (const f of unknown) {
			const text = await this.host.readText(f.path);
			if (text === null) {
				tick();
				continue;
			}
			const renamedFrom = byContent.get(text);
			if (renamedFrom) {
				byContent.delete(text);
				this.noteRenamed(renamedFrom, f.path);
				missing.splice(missing.indexOf(renamedFrom), 1);
			} else {
				await this.commit(f.path, text, this.userAuthor, { kind: "create" });
			}
			tick();
			if (done % 50 === 0) await this.idle();
		}
		for (const f of stale) {
			const text = await this.host.readText(f.path);
			if (text !== null) await this.commit(f.path, text, this.userAuthor, { kind: this.dirty[f.path] ? "edit" : "external" });
			tick();
		}
		for (const p of missing) this.noteDeleted(p);
		await this.idle();
		this.saveLocal();
	}

	// ---------------------------------------------------------------- reading history

	async history(path: string): Promise<NoteHistory | undefined> {
		const docId = this.index.files[path];
		if (!docId) return undefined;
		return this.historyOf(docId);
	}

	async historyOf(docId: string): Promise<NoteHistory | undefined> {
		return this.store.read<NoteDoc, NoteHistory>(docId, (d) => ({ docId, changes: listChanges(d), heads: A.getHeads(d) }));
	}

	diff(docId: string, from: string[], to: string[]): Promise<TextDiff | undefined> {
		return this.store.read<NoteDoc, TextDiff>(docId, (d) => diffText(d, from, to));
	}

	textAt(docId: string, heads: string[]): Promise<string | undefined> {
		return this.store.read<NoteDoc, string>(docId, (d) => textAt(d, heads));
	}

	/**
	 * Record that the user restored `path` to the version at `hash`. The caller
	 * writes `text` to the file.
	 */
	async restore(path: string, hash: string, write: (text: string) => Promise<void>) {
		const docId = this.index.files[path];
		if (!docId) throw new Error(`No history for ${path}`);
		await this.flush(path);
		const text = await this.textAt(docId, [hash]);
		if (text === undefined) throw new Error(`Unknown version ${hash}`);
		await write(text);
		await this.commit(path, text, this.userAuthor, { kind: "restore", restoredFrom: hash });
	}

	/** Bring back a deleted note: re-link its history to `path`, then the caller creates the file. */
	async undelete(docId: string, path: string, create: (text: string) => Promise<void>) {
		const text = await this.store.read<NoteDoc, string>(docId, (d) => d.content);
		if (text === undefined) throw new Error(`Unknown document ${docId}`);
		await this.enqueue(() =>
			this.updateIndex((d) => {
				delete d.trash[docId];
				d.files[path] = docId;
			}),
		);
		await create(text);
		this.emit(path);
	}

	close() {
		for (const p of this.pending.values()) clearTimeout(p.timer);
		this.saveLocal();
	}
}

function agentMeta(meta: EditMeta): ChangeMeta {
	return { kind: "agent", ...stripUndefined(meta) };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
	return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function sleep(ms: number) {
	return new Promise((r) => setTimeout(r, ms));
}
