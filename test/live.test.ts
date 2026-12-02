import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import { initAutomerge } from "../src/core/automerge.ts";
import { DocStore } from "../src/core/docstore.ts";
import { parseLocalState, Recorder } from "../src/core/recorder.ts";
import { FileSystemStorageAdapter } from "../src/core/storage.ts";
import { authoredBy, recordEditorUpdate } from "../src/editor.ts";
import { groupChanges } from "../src/core/history.ts";
import { MemFs } from "./memfs.ts";

before(() => initAutomerge());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup() {
	const disk = new Map<string, string>();
	const store = new DocStore(new FileSystemStorageAdapter(new MemFs(), ".automerge"), { author: "00" });
	const rec = new Recorder(
		store,
		{
			readText: async (p) => disk.get(p) ?? null,
			loadLocalState: () => parseLocalState(null),
			saveLocalState: () => {},
		},
		{ idleMs: 20, maxMs: 200, graceMs: 20 },
	);
	await rec.load();
	const pi = rec.registerAuthor({ key: "pi", name: "Pi", kind: "agent" });
	const content = async (path: string) => rec.textAt(rec.docIdFor(path)!, (await rec.history(path))!.heads);
	return { rec, pi, disk, content };
}

/** A CodeMirror editor wired to the recorder the way main.ts does it. */
function editor(rec: Recorder, path: string, text: string) {
	let state = EditorState.create({ doc: text });
	const dispatch = (spec: TransactionSpec, userEvent = "input.type") => {
		const tr = state.update({ ...spec, userEvent });
		state = tr.state;
		recordEditorUpdate(rec, path, [tr]);
	};
	/** Several transactions delivered in one view update. */
	const dispatchAll = (...specs: TransactionSpec[]) => {
		const trs = specs.map((spec) => {
			const tr = state.update(spec);
			state = tr.state;
			return tr;
		});
		recordEditorUpdate(rec, path, trs);
	};
	return {
		get text() {
			return state.doc.toString();
		},
		/** Type `s` one character at a time at the end. */
		type(s: string) {
			for (const ch of s) dispatch({ changes: { from: state.doc.length, insert: ch } });
		},
		dispatch,
		dispatchAll,
		/** Obsidian reloading the file from disk. */
		reload(text: string) {
			dispatch({ changes: { from: 0, to: state.doc.length, insert: text } }, "set");
		},
	};
}

describe("keystroke recording", () => {
	test("each keystroke becomes its own change", async () => {
		const { rec, content } = await setup();
		rec.noteCreated("a.md", "Hello");
		await rec.idle();
		const ed = editor(rec, "a.md", "Hello");
		ed.type(", world");
		await rec.idle();
		assert.equal(await content("a.md"), "Hello, world");
		assert.equal((await rec.history("a.md"))!.changes.length, 1 + ", world".length);
	});

	test("multi-range edits, deletes and replacements land in the right place", async () => {
		const { rec, content } = await setup();
		const start = "one two three\nfour five six\n";
		rec.noteCreated("a.md", start);
		await rec.idle();
		const ed = editor(rec, "a.md", start);
		// Two cursors typing at once, then a selection replaced, then a delete.
		ed.dispatch({ changes: [{ from: 0, insert: "> " }, { from: 14, insert: "> " }] });
		ed.dispatch({ changes: { from: 6, to: 9, insert: "2" }, selection: EditorSelection.cursor(7) });
		ed.dispatch({ changes: { from: ed.text.length - 4, to: ed.text.length - 1 } }, "delete.backward");
		ed.dispatch({ changes: { from: 0, insert: "😀" } });
		await rec.idle();
		assert.equal(await content("a.md"), ed.text);
	});

	test("lagging disk saves while typing don't undo keystrokes", async () => {
		const { rec, content } = await setup();
		rec.noteCreated("a.md", "draft");
		await rec.idle();
		const ed = editor(rec, "a.md", "draft");
		ed.type(" one");
		rec.noteModified("a.md", "draft on"); // Obsidian's save, already behind the editor
		ed.type(" two");
		await sleep(60);
		await rec.flush();
		await rec.idle();
		assert.equal(await content("a.md"), "draft one two");
	});

	test("an editor that's out of sync catches the doc up in one change, then continues per keystroke", async () => {
		const { rec, content } = await setup();
		rec.noteCreated("a.md", "v1");
		await rec.idle();
		// The editor has text the doc never saw (e.g. typed before the doc existed).
		const ed = editor(rec, "a.md", "v1 plus unseen");
		ed.type("!");
		ed.type("?");
		await rec.idle();
		assert.equal(await content("a.md"), "v1 plus unseen!?");
	});

	test("a second view of the same note doesn't double-record", async () => {
		const { rec, content } = await setup();
		rec.noteCreated("a.md", "x");
		await rec.idle();
		const a = editor(rec, "a.md", "x");
		const b = editor(rec, "a.md", "x");
		a.type("y");
		// Obsidian mirrors the change into the other pane.
		b.dispatch({ changes: { from: 1, insert: "y" } }, "");
		await rec.idle();
		assert.equal(await content("a.md"), "xy");
	});

	test("an agent edit while the user keeps typing: both are kept, each under its author", async () => {
		const { rec, pi, disk, content } = await setup();
		const start = "# Title\n\nbody\n";
		disk.set("a.md", start);
		rec.noteCreated("a.md", start);
		await rec.idle();
		const ed = editor(rec, "a.md", start);

		const edit = rec.beginEdit(pi, ["a.md"], { label: "edit" });
		// Pi rewrites the body on disk...
		disk.set("a.md", "# Title\n\nbody, improved by pi\n");
		// ...while the user keeps typing in the title (the editor hasn't reloaded yet).
		ed.dispatch({ changes: { from: 7, insert: "!" } });
		await edit.end();
		await rec.idle();

		assert.equal(await content("a.md"), "# Title!\n\nbody, improved by pi\n");
		// The keystroke and Pi's change are concurrent, so their order in history is arbitrary.
		const authors = (await rec.history("a.md"))!.changes.map((c) => (c.author === pi ? "pi" : "user"));
		assert.deepEqual(authors.sort(), ["pi", "user", "user"]);
	});

	test("a reload from disk by something else is recorded as an external change", async () => {
		const { rec, content } = await setup();
		rec.noteCreated("a.md", "mine");
		await rec.idle();
		const ed = editor(rec, "a.md", "mine");
		ed.type("!");
		ed.reload("synced from elsewhere");
		ed.type("?");
		await rec.idle();
		assert.equal(await content("a.md"), "synced from elsewhere?");
		const kinds = (await rec.history("a.md"))!.changes.map((c) => c.meta?.kind ?? "keystroke");
		assert.deepEqual(kinds, ["create", "keystroke", "external", "keystroke"]);
	});
});

describe("agent edits made in the editor", () => {
	test("an annotated transaction is recorded under its author, between the user's typing", async () => {
		const { rec, pi, content } = await setup();
		rec.noteCreated("a.md", "Some long text here.");
		await rec.idle();
		const ed = editor(rec, "a.md", "Some long text here.");
		ed.type(" A");
		// Pi replaces "long text" (as a selection action's apply would).
		const meta = { label: "Shorten", context: "“long text” → “text”" };
		ed.dispatch({ changes: { from: 5, to: 14, insert: "text" }, annotations: authoredBy.of({ author: pi, meta }) }, "input.pi-action");
		ed.type("B");
		await rec.idle();

		assert.equal(await content("a.md"), "Some text here. AB");
		const changes = (await rec.history("a.md"))!.changes;
		const who = changes.map((c) => (c.author === pi ? `pi:${c.meta?.label}` : (c.meta?.kind ?? "keystroke")));
		assert.deepEqual(who, ["create", "keystroke", "keystroke", "pi:Shorten", "keystroke"]);
		const agent = changes.find((c) => c.author === pi)!;
		assert.deepEqual(agent.meta, { kind: "agent", label: "Shorten", context: meta.context, path: "a.md" });

		// The timeline shows Pi's change as its own entry, with the user's typing on either side.
		const groups = groupChanges(changes, 60 * 60_000);
		assert.deepEqual(
			groups.map((g) => [g.author === pi ? "pi" : "user", g.changes.length]),
			[
				["user", 1], // created
				["user", 2], // " A"
				["pi", 1],
				["user", 1], // "B"
			],
		);
	});

	test("an annotated change in the same update as a keystroke keeps its own author", async () => {
		const { rec, pi, content } = await setup();
		rec.noteCreated("a.md", "abc");
		await rec.idle();
		const ed = editor(rec, "a.md", "abc");
		ed.dispatchAll(
			{ changes: { from: 3, insert: "d" }, userEvent: "input.type" },
			{ changes: { from: 0, to: 1, insert: "A" }, annotations: authoredBy.of({ author: pi, meta: { label: "Alternatives" } }) },
			{ changes: { from: 4, insert: "e" }, userEvent: "input.type" },
		);
		await rec.idle();
		assert.equal(await content("a.md"), "Abcde");
		const authors = (await rec.history("a.md"))!.changes.map((c) => (c.author === pi ? "pi" : "user"));
		assert.deepEqual(authors, ["user", "user", "pi", "user"]);
	});

	test("undoing an agent's editor change is the user's edit", async () => {
		const { rec, pi, content } = await setup();
		rec.noteCreated("a.md", "old");
		await rec.idle();
		const ed = editor(rec, "a.md", "old");
		ed.dispatch({ changes: { from: 0, to: 3, insert: "new" }, annotations: authoredBy.of({ author: pi, meta: { label: "Alternatives" } }) }, "input.pi-action");
		ed.dispatch({ changes: { from: 0, to: 3, insert: "old" } }, "undo");
		await rec.idle();
		assert.equal(await content("a.md"), "old");
		const authors = (await rec.history("a.md"))!.changes.map((c) => (c.author === pi ? "pi" : "user"));
		assert.deepEqual(authors, ["user", "pi", "user"]);
	});
});
