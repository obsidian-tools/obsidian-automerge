import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import { initAutomerge } from "../src/core/automerge.ts";
import { DocStore } from "../src/core/docstore.ts";
import { parseLocalState, Recorder, type Splice } from "../src/core/recorder.ts";
import { FileSystemStorageAdapter } from "../src/core/storage.ts";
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
		const before = state.doc;
		state = tr.state;
		const splices: Splice[] = [];
		tr.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
			splices.push({ from: fromB, deleteCount: toA - fromA, insert: inserted.toString() });
		});
		rec.userTyped(path);
		rec.editorChanged(path, before, state.doc, splices);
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
		/** Obsidian reloading the file from disk. */
		reload(text: string) {
			state = state.update({ changes: { from: 0, to: state.doc.length, insert: text }, userEvent: "set" }).state;
			rec.editorReloaded(path, text);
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
