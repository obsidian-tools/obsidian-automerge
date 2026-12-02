import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { EditorState } from "@codemirror/state";
import { initAutomerge } from "../src/core/automerge.ts";
import { DocStore } from "../src/core/docstore.ts";
import { type LocalState, parseLocalState, Recorder } from "../src/core/recorder.ts";
import { FileSystemStorageAdapter } from "../src/core/storage.ts";
import { recordEditorUpdate } from "../src/editor.ts";
import { awaitPreviousShutdown, leaveShutdown } from "../src/handoff.ts";
import { MemFs } from "./memfs.ts";

before(() => initAutomerge());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A vault whose plugin can be disabled and re-enabled: storage (MemFs), notes
 * (disk) and device-local state outlive each plugin instance, like in Obsidian.
 */
function vault() {
	const fs = new MemFs();
	const disk = new Map<string, string>();
	let local: LocalState = parseLocalState(null);
	const scope = {}; // stands in for globalThis, shared between instances
	/** Enable the plugin: what main.ts's start() does. */
	const enable = async () => {
		await awaitPreviousShutdown(5_000, scope);
		const rec = new Recorder(
			new DocStore(new FileSystemStorageAdapter(fs, ".automerge"), { author: "00", maxCached: 2 }),
			{
				readText: async (p) => disk.get(p) ?? null,
				loadLocalState: () => structuredClone(local),
				saveLocalState: (s) => {
					local = structuredClone(s);
				},
			},
			{ idleMs: 30, maxMs: 200, graceMs: 20 },
		);
		await rec.load();
		const pi = rec.registerAuthor({ key: "pi", name: "Pi", kind: "agent" });
		const files = () => [...disk.keys()].map((path) => ({ path, mtime: Date.now() + 1000 }));
		/** Disable the plugin: what main.ts's onunload() does. Returns right away, like Obsidian. */
		const disable = () => leaveShutdown(rec.shutdown(), scope);
		/** Type into an open editor (each keystroke recorded live), then Obsidian saves the file. */
		const type = (path: string, s: string) => {
			let state = EditorState.create({ doc: disk.get(path) ?? "" });
			for (const ch of s) {
				const tr = state.update({ changes: { from: state.doc.length, insert: ch }, userEvent: "input.type" });
				state = tr.state;
				recordEditorUpdate(rec, path, [tr]);
			}
			disk.set(path, state.doc.toString());
			rec.noteModified(path, state.doc.toString());
		};
		const log = async (path: string) => {
			const h = (await rec.history(path))!;
			return { text: await rec.textAt(h.docId, h.heads), changes: h.changes };
		};
		return { rec, pi, disable, type, log, reconcile: () => rec.reconcile(files(), disk.keys()) };
	};
	return { fs, disk, enable };
}

/** Every change of `before` is still in `after`, unchanged. */
function assertKept(before: { hash: string }[], after: { hash: string }[]) {
	const now = new Set(after.map((c) => c.hash));
	const lost = before.filter((c) => !now.has(c.hash));
	assert.deepEqual(lost, [], "changes lost across disable/enable");
}

describe("disable and re-enable", () => {
	test("keystrokes still waiting to be written survive an immediate disable → enable", async () => {
		const v = vault();
		v.disk.set("a.md", "hello");
		const one = await v.enable();
		await one.reconcile();
		one.type("a.md", " world"); // written to storage only after a 1s debounce
		const typed = (await one.log("a.md")).changes;
		one.disable();

		const two = await v.enable(); // right away, before the debounce would have fired
		await two.reconcile();
		await two.rec.idle();
		const { text, changes } = await two.log("a.md");
		assert.equal(text, "hello world"); // not "hello world world"
		assertKept(typed, changes);
		assert.equal(changes.length, typed.length, "re-enabling recorded nothing new");
	});

	test("buffered (not yet snapshotted) saves are stored on disable", async () => {
		const v = vault();
		v.disk.set("a.md", "v1");
		const one = await v.enable();
		await one.reconcile();
		await one.rec.idle();
		// A save that only arrives through the file watcher (e.g. another plugin writing via Obsidian).
		v.disk.set("a.md", "v2");
		one.rec.userTyped("a.md");
		one.rec.noteModified("a.md", "v2");
		one.disable();

		const two = await v.enable();
		const { text, changes } = await two.log("a.md");
		assert.equal(text, "v2");
		assert.deepEqual(
			changes.map((c) => c.meta?.kind),
			["create", "edit"],
		);
	});

	test("edits made while disabled are recorded as external changes on top of the full history", async () => {
		const v = vault();
		v.disk.set("a.md", "one");
		v.disk.set("b.md", "bee");
		const one = await v.enable();
		await one.reconcile();
		one.type("a.md", " two");
		const edit = one.rec.beginEdit(one.pi, ["b.md"], { label: "edit", context: "prompt" });
		v.disk.set("b.md", "bee, by pi");
		await edit.end();
		await one.rec.idle();
		const beforeA = (await one.log("a.md")).changes;
		const beforeB = (await one.log("b.md")).changes;
		one.disable();
		await sleep(5);

		// While disabled: the user edits a.md in another app, deletes nothing, adds c.md.
		v.disk.set("a.md", "one two, three");
		v.disk.set("c.md", "new");
		const two = await v.enable();
		await two.reconcile();
		const a = await two.log("a.md");
		const b = await two.log("b.md");
		assert.equal(a.text, "one two, three");
		assertKept(beforeA, a.changes);
		assert.equal(a.changes.at(-1)!.meta?.kind, "external");
		assert.equal(b.text, "bee, by pi");
		assertKept(beforeB, b.changes);
		assert.equal(b.changes.length, beforeB.length);
		assert.equal((await two.log("c.md")).text, "new");
		two.disable();

		// And a third time, with nothing changed: nothing is lost or added.
		const three = await v.enable();
		await three.reconcile();
		assertKept(a.changes, (await three.log("a.md")).changes);
		assert.equal((await three.log("a.md")).changes.length, a.changes.length);
	});

	test("events arriving after disable are ignored, not half-written", async () => {
		const v = vault();
		v.disk.set("a.md", "x");
		const one = await v.enable();
		await one.reconcile();
		one.disable();
		// A late watcher event and a stale API caller hit the old instance.
		v.disk.set("a.md", "xy");
		one.rec.noteModified("a.md", "xy");
		await one.rec.beginEdit(one.pi, ["a.md"]).end();

		const two = await v.enable();
		await two.reconcile();
		const { text, changes } = await two.log("a.md");
		assert.equal(text, "xy");
		assert.deepEqual(
			changes.map((c) => c.meta?.kind),
			["create", "external"],
		);
	});

	test("disabling while the first import is still running loses nothing; the next start finishes it", async () => {
		const v = vault();
		for (let i = 0; i < 30; i++) v.disk.set(`n${i}.md`, `note ${i}`);
		const one = await v.enable();
		const importing = one.reconcile();
		await sleep(1);
		one.disable();
		await importing;

		const two = await v.enable();
		await two.reconcile();
		for (let i = 0; i < 30; i++) {
			const { text, changes } = await two.log(`n${i}.md`);
			assert.equal(text, `note ${i}`);
			assert.deepEqual(
				changes.map((c) => c.meta?.kind),
				["create"],
			);
		}
	});
});
