import { A } from "./automerge.ts";

/** The document we keep for every note. */
export interface NoteDoc {
	content: string;
}

/** What we store in each change's message (as JSON). */
export interface ChangeMeta {
	/** create: first sighting of a note · edit: typed in Obsidian · external: changed outside Obsidian · restore: rolled back · agent: written by an agent/tool */
	kind: "create" | "edit" | "external" | "restore" | "agent";
	/** Short human label, e.g. the tool that made an agent edit. */
	label?: string;
	/** Longer context, e.g. the prompt an agent was working on. */
	context?: string;
	/** For restores: the change hash that was restored. */
	restoredFrom?: string;
	/** Vault path of the note at the time of the change. */
	path?: string;
}

export interface ChangeInfo {
	hash: string;
	actor: string;
	author: string | null;
	seq: number;
	/** Unix time in milliseconds. */
	time: number;
	deps: string[];
	meta: ChangeMeta | null;
}

export function encodeMeta(meta: ChangeMeta): string {
	return JSON.stringify(meta);
}

export function decodeMeta(message: string | null): ChangeMeta | null {
	if (!message) return null;
	try {
		const m = JSON.parse(message);
		return m && typeof m === "object" && typeof m.kind === "string" ? (m as ChangeMeta) : null;
	} catch {
		return { kind: "edit", label: message };
	}
}

/** All changes in causal order (oldest first). */
export function listChanges(doc: A.Doc<unknown>): ChangeInfo[] {
	return A.getChangesMetaSince(doc, []).map((c) => ({
		hash: c.hash,
		actor: c.actor,
		author: c.author ?? null,
		seq: c.seq,
		time: c.time * 1000,
		deps: c.deps,
		meta: decodeMeta(c.message),
	}));
}

export function textAt(doc: A.Doc<NoteDoc>, heads: A.Heads): string {
	if (heads.length === 0) return "";
	const v = A.view(doc, heads).content;
	return typeof v === "string" ? v : "";
}

export interface Segment {
	kind: "same" | "ins" | "del";
	text: string;
}

export interface TextDiff {
	before: string;
	after: string;
	segments: Segment[];
	inserted: number;
	deleted: number;
}

/** Diff the note's text between two points in its history, using Automerge's own patches. */
export function diffText(doc: A.Doc<NoteDoc>, from: A.Heads, to: A.Heads): TextDiff {
	const before = textAt(doc, from);
	const after = textAt(doc, to);
	const patches = A.diff(doc, from, to);
	const segments = applyPatches(before, patches);
	let inserted = 0;
	let deleted = 0;
	for (const s of segments) {
		if (s.kind === "ins") inserted += s.text.length;
		else if (s.kind === "del") deleted += s.text.length;
	}
	return { before, after, segments, inserted, deleted };
}

/** The changes introduced by a single change, relative to its parents. */
export function diffChange(doc: A.Doc<NoteDoc>, change: Pick<ChangeInfo, "hash" | "deps">): TextDiff {
	return diffText(doc, change.deps, [change.hash]);
}

/**
 * Replay text patches over `before`, keeping deleted text around (marked) so
 * it can be shown. Indices in patches refer to the visible text at that point,
 * i.e. excluding what earlier patches deleted.
 */
export function applyPatches(before: string, patches: A.Patch[]): Segment[] {
	type Cell = { ch: string; kind: Segment["kind"] };
	let cells: Cell[] = Array.from(before.split(""), (ch) => ({ ch, kind: "same" as const }));

	// Map a visible index to a position in `cells`.
	const position = (index: number): number => {
		let visible = 0;
		for (let i = 0; i < cells.length; i++) {
			if (cells[i].kind === "del") continue;
			if (visible === index) return i;
			visible++;
		}
		return cells.length;
	};

	for (const p of patches) {
		if (p.path[0] !== "content") continue;
		if (p.path.length === 1) {
			// Whole value replaced (e.g. the note's creation). Everything old is deleted.
			if (p.action === "put") {
				const value = typeof p.value === "string" ? p.value : "";
				cells = cells.filter((c) => c.kind !== "ins").map((c) => ({ ch: c.ch, kind: "del" as const }));
				cells.push(...Array.from(value.split(""), (ch) => ({ ch, kind: "ins" as const })));
			}
			continue;
		}
		const index = p.path[1];
		if (typeof index !== "number") continue;
		if (p.action === "splice") {
			const at = position(index);
			cells.splice(at, 0, ...Array.from(p.value.split(""), (ch) => ({ ch, kind: "ins" as const })));
		} else if (p.action === "del") {
			let remaining = p.length ?? 1;
			let i = position(index);
			while (remaining > 0 && i < cells.length) {
				const c = cells[i];
				if (c.kind === "del") {
					i++;
					continue;
				}
				if (c.kind === "ins") cells.splice(i, 1);
				else {
					c.kind = "del";
					i++;
				}
				remaining--;
			}
		}
	}

	const out: Segment[] = [];
	for (const c of cells) {
		const last = out[out.length - 1];
		if (last && last.kind === c.kind) last.text += c.ch;
		else out.push({ kind: c.kind, text: c.ch });
	}
	return out;
}

export type DiffLine = { kind: "line"; segments: Segment[]; changed: boolean } | { kind: "gap"; lines: number };

/**
 * Split segments into lines and collapse long unchanged stretches, keeping
 * `context` lines around each change.
 */
export function diffLines(segments: Segment[], context = 2): DiffLine[] {
	const lines: { segments: Segment[]; changed: boolean }[] = [{ segments: [], changed: false }];
	for (const seg of segments) {
		const parts = seg.text.split("\n");
		parts.forEach((part, i) => {
			if (i > 0) {
				// The newline itself belongs to the line it ends; a changed newline marks that line changed.
				if (seg.kind !== "same") lines[lines.length - 1].changed = true;
				lines.push({ segments: [], changed: false });
			}
			if (part) {
				const line = lines[lines.length - 1];
				line.segments.push({ kind: seg.kind, text: part });
				if (seg.kind !== "same") line.changed = true;
			}
		});
	}

	const keep = lines.map(() => false);
	lines.forEach((l, i) => {
		if (!l.changed) return;
		for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) keep[j] = true;
	});

	const out: DiffLine[] = [];
	let gap = 0;
	lines.forEach((l, i) => {
		if (keep[i]) {
			if (gap) out.push({ kind: "gap", lines: gap });
			gap = 0;
			out.push({ kind: "line", segments: l.segments, changed: l.changed });
		} else gap++;
	});
	if (gap) out.push({ kind: "gap", lines: gap });
	return out;
}
