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
/** While a note is being typed in, its (lagging) disk saves are redundant for this long. */
const LIVE_WINDOW_MS = 10_000;
/** Tell listeners about keystroke changes once typing pauses for this long. */
const LIVE_EMIT_MS = 1000;

/** An editor's text. Compared by identity first (CodeMirror docs are immutable), then by value. */
export interface TextSnapshot {
	readonly length: number;
	toString(): string;
}

/** One text replacement, positioned in the text as it is when the splice is applied. */
export interface Splice {
	from: number;
	deleteCount: number;
	insert: string;
}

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
	/** For known paths: each doc's heads when the edit began, so the agent's change merges with typing done meanwhile. */
	startHeads: Map<string, Promise<string[] | undefined>>;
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
	/** docId → the editor text the doc is known to match (live keystroke recording). */
	private liveShadow = new Map<string, TextSnapshot>();
	/** docId → when the last keystroke was recorded. */
	private lastLive = new Map<string, number>();
	private liveEmitTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private lastSeen: Record<string, number>;
	private dirty: Record<string, number>;
	private saveLocalTimer: ReturnType<typeof setTimeout> | null = null;
	/** All commits and index updates run one at a time, in order. */
	private serial: Promise<unknown> = Promise.resolve();
	private listeners = new Set<Listener>();
	userAuthor = "";
	/** Set by shutdown(): new events are ignored; a later instance picks up from disk. */
	private closed = false;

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

	/**
	 * Write `text` into the note's history as `author`. Creates the doc on first sight.
	 *
	 * For an existing doc the change is queued on that doc right away, so it is
	 * ordered correctly against keystrokes recorded before and after this call.
	 */
	private commit(path: string, text: string, author: string, meta: ChangeMeta, at?: string[]): Promise<void> {
		const existing = this.index.files[path];
		if (existing) return this.changeText(path, existing, text, author, meta, at);
		return this.enqueue(async () => {
			// Someone may have created it while we waited.
			const docId = this.index.files[path];
			if (docId) return this.changeText(path, docId, text, author, meta, at);
			const id = newDocumentId();
			const time = Math.floor(Date.now() / 1000);
			await this.store.create<NoteDoc>(id, { author, time, message: encodeMeta({ ...meta, kind: meta.kind === "agent" ? "agent" : "create", path }) }, (d) => {
				d.content = text;
			});
			await this.updateIndex((d) => {
				d.files[path] = id;
			});
			this.emit(path);
			this.markSeen(path);
		});
	}

	private async changeText(path: string, docId: string, text: string, author: string, meta: ChangeMeta, at?: string[]) {
		const time = Math.floor(Date.now() / 1000);
		const changed = await this.store.change<NoteDoc>(docId, { author, time, at, message: encodeMeta({ ...meta, path }) }, (d) => {
			// Whatever the editor last matched, the doc is about to move on.
			this.liveShadow.delete(docId);
			if (typeof d.content !== "string") d.content = "";
			A.updateText(d, ["content"], text);
		});
		if (changed) this.emit(path);
		this.markSeen(path);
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
		if (this.closed) return;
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
		const docId = this.index.files[path];
		// Being typed in and recorded keystroke by keystroke: the disk lags the editor, so ignore it.
		if (docId && this.liveShadow.has(docId) && now - (this.lastLive.get(docId) ?? 0) < LIVE_WINDOW_MS) return;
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
		if (this.closed) return;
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

	/**
	 * Keystroke-level recording: an editor changed `before` into `after` with
	 * `splices`. They're applied to the doc as Automerge splices, provided the
	 * doc still matches `before`; otherwise the doc is brought in line with
	 * `after` in one go (unless an agent is mid-edit on this note, in which
	 * case its change lands first and disk recording catches up).
	 *
	 * Changes are the user's unless `by` says another author made them in the
	 * editor (e.g. an agent replacing a selection); those get their own change
	 * with that author's label and context, like an agent edit.
	 */
	editorChanged(path: string, before: TextSnapshot, after: TextSnapshot, splices: Splice[], by?: { author: string; meta?: EditMeta }) {
		const docId = this.index.files[path];
		if (this.closed || !docId || splices.length === 0) return; // a brand new note is recorded by its create event
		const now = Date.now();
		this.lastLive.set(docId, now);
		// The editor is the source of truth now; older buffered disk text would only undo keystrokes.
		const pending = this.pending.get(path);
		if (pending) {
			clearTimeout(pending.timer);
			this.pending.delete(path);
		}
		const claimed = this.claimant(path) !== undefined;
		const author = by?.author ?? this.userAuthor;
		const message = by ? encodeMeta({ ...agentMeta(by.meta ?? {}), path }) : undefined;
		void this.store.change<NoteDoc>(docId, { author, time: Math.floor(now / 1000), message, deferPersist: true }, (d) => {
			if (this.liveShadow.get(docId) !== before) {
				const current = typeof d.content === "string" ? d.content : null;
				if (current === null) return;
				const beforeText = before.toString();
				if (current !== beforeText) {
					// Another view of the same note already recorded this change.
					if (current === after.toString()) {
						this.liveShadow.set(docId, after);
						return;
					}
					this.liveShadow.delete(docId);
					if (claimed) return;
					A.updateText(d, ["content"], after.toString());
					this.liveShadow.set(docId, after);
					return;
				}
			}
			for (const s of splices) A.splice(d, ["content"], s.from, s.deleteCount, s.insert);
			this.liveShadow.set(docId, after);
		});
		this.scheduleLiveEmit(path);
	}

	/** The editor reloaded the note from disk (e.g. something else changed the file). */
	editorReloaded(path: string, text: string) {
		if (this.closed) return;
		const docId = this.index.files[path];
		if (docId) this.liveShadow.delete(docId);
		if (!docId || this.claimant(path)) return;
		void this.commit(path, text, this.userAuthor, { kind: "external" });
	}

	private scheduleLiveEmit(path: string) {
		const prev = this.liveEmitTimers.get(path);
		if (prev) clearTimeout(prev);
		this.liveEmitTimers.set(
			path,
			setTimeout(() => {
				this.liveEmitTimers.delete(path);
				this.emit(path);
			}, LIVE_EMIT_MS),
		);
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
		if (this.closed) return;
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
		if (this.closed) return;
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
		// A caller holding on to an author from before a disable/re-enable: the next instance sees the file changed.
		if (this.closed) return { end: async () => {} };
		if (paths) for (const p of paths) void this.flush(p);
		else void this.flush();
		const edit: ActiveEdit = { author, paths: paths ? new Set(paths) : null, meta, start: Date.now(), touched: new Set(), startHeads: new Map() };
		// Queued on each doc right after the flushes above (and before any later keystrokes),
		// so these heads are exactly "the user's edits so far".
		for (const p of paths ?? []) {
			const docId = this.index.files[p];
			if (docId) edit.startHeads.set(p, this.store.heads(docId));
		}
		this.edits.add(edit);
		let ended: Promise<void> | null = null;
		return {
			end: (opts = {}) => (ended ??= this.endEdit(edit, opts)),
		};
	}

	private async endEdit(edit: ActiveEdit, opts: EditMeta) {
		// Shut down meanwhile: the next instance records the file as changed while history was off.
		if (this.closed) return;
		edit.meta = { ...edit.meta, ...stripUndefined(opts) };
		if (!edit.paths) {
			// Wait for the file watcher to report what the command changed.
			await sleep(this.settings.graceMs);
		}
		edit.end = Date.now();
		if (this.closed) return;
		const paths = edit.paths ?? edit.touched;
		await Promise.all(
			[...paths].map(async (p) => {
				const text = await this.host.readText(p);
				if (text === null) return;
				// Apply the agent's change as of when it started, so typing in the meantime is merged, not overwritten.
				const at = await edit.startHeads.get(p);
				await this.commit(p, text, edit.author, agentMeta(edit.meta), at);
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
			// Shut down mid-way: stop here; the next instance's reconcile carries on.
			if (this.closed) return;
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
			if (this.closed) return;
			const text = await this.host.readText(f.path);
			if (text !== null) await this.commit(f.path, text, this.userAuthor, { kind: this.dirty[f.path] ? "edit" : "external" });
			tick();
		}
		if (this.closed) return;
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

	/**
	 * Stop recording and store everything: buffered snapshots, keystrokes
	 * waiting to be written, device-local state. Resolves once it's all on disk,
	 * after which this recorder must not be used. A recorder created after this
	 * resolves starts from exactly what was recorded.
	 */
	shutdown(): Promise<void> {
		if (this.closed) return this.shutdownDone ?? Promise.resolve();
		this.closed = true;
		this.shutdownDone = (async () => {
			try {
				await this.flush();
				await this.idle();
			} finally {
				this.close();
				this.store.close();
			}
		})();
		return this.shutdownDone;
	}
	private shutdownDone: Promise<void> | null = null;

	close() {
		for (const p of this.pending.values()) clearTimeout(p.timer);
		for (const t of this.liveEmitTimers.values()) clearTimeout(t);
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
