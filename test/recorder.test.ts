import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { initAutomerge } from "../src/core/automerge.ts";
import { DocStore } from "../src/core/docstore.ts";
import { type LocalState, parseLocalState, Recorder } from "../src/core/recorder.ts";
import { FileSystemStorageAdapter } from "../src/core/storage.ts";
import { MemFs } from "./memfs.ts";

before(() => initAutomerge());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fake vault: notes live in `disk`; storage in a MemFs. */
async function setup(opts: { fs?: MemFs; disk?: Map<string, string>; local?: LocalState } = {}) {
	const fs = opts.fs ?? new MemFs();
	const disk = opts.disk ?? new Map<string, string>();
	let local: LocalState = opts.local ?? parseLocalState(null);
	const store = new DocStore(new FileSystemStorageAdapter(fs, ".automerge"), { author: "00" });
	const rec = new Recorder(
		store,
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
	/** Simulate a write from Obsidian's editor (user typed, then the file was saved). */
	const type = (path: string, text: string) => {
		disk.set(path, text);
		rec.userTyped(path);
		rec.noteModified(path, text);
	};
	/** Simulate a write from another process; the watcher reports it a little later. */
	const external = async (path: string, text: string) => {
		const isNew = !disk.has(path);
		disk.set(path, text);
		await sleep(2);
		if (isNew) rec.noteCreated(path, text);
		else rec.noteModified(path, text);
	};
	const authorsOf = async (path: string) => (await rec.history(path))!.changes.map((c) => (c.author === pi ? "pi" : c.author === rec.userAuthor ? "user" : "?"));
	const kindsOf = async (path: string) => (await rec.history(path))!.changes.map((c) => c.meta?.kind);
	return { fs, disk, rec, pi, type, external, authorsOf, kindsOf, local: () => local };
}

describe("recorder", () => {
	test("buffers typing into one snapshot after the note goes idle", async () => {
		const { rec, type, kindsOf } = await setup();
		rec.noteCreated("a.md", "");
		type("a.md", "h");
		type("a.md", "he");
		type("a.md", "hello");
		await sleep(60);
		await rec.idle();
		assert.deepEqual(await kindsOf("a.md"), ["create", "edit"]);
	});

	test("maxMs forces a snapshot during continuous typing", async () => {
		const { rec, type } = await setup();
		rec.noteCreated("a.md", "");
		for (let i = 0; i < 20; i++) {
			type("a.md", "x".repeat(i + 1));
			await sleep(15);
		}
		await rec.flush();
		await rec.idle();
		const n = (await rec.history("a.md"))!.changes.length;
		assert.ok(n >= 3, `expected several snapshots, got ${n}`);
	});

	test("known-path agent edit: user's buffered text is committed first, then the agent's", async () => {
		const { rec, pi, type, external, authorsOf, disk } = await setup();
		rec.noteCreated("a.md", "");
		type("a.md", "my draft");
		const edit = rec.beginEdit(pi, ["a.md"], { label: "edit", context: "fix typos" });
		await external("a.md", "my draft, improved");
		await edit.end();
		await rec.idle();
		assert.deepEqual(await authorsOf("a.md"), ["user", "user", "pi"]);
		const last = (await rec.history("a.md"))!.changes.at(-1)!;
		assert.deepEqual(last.meta, { kind: "agent", label: "edit", context: "fix typos", path: "a.md" });
		assert.equal(await rec.textAt(rec.docIdFor("a.md")!, (await rec.history("a.md"))!.heads), disk.get("a.md"));
	});

	test("late watcher event after an agent edit doesn't create a user change", async () => {
		const { rec, pi, authorsOf, disk } = await setup();
		rec.noteCreated("a.md", "v1");
		const edit = rec.beginEdit(pi, ["a.md"]);
		disk.set("a.md", "v2");
		await edit.end();
		rec.noteModified("a.md", "v2"); // watcher fires after end
		await sleep(60);
		await rec.idle();
		assert.deepEqual(await authorsOf("a.md"), ["user", "pi"]);
	});

	test("unknown-path agent edit (shell) claims files that change while it runs, not ones the user types in", async () => {
		const { rec, pi, type, external, authorsOf } = await setup();
		rec.noteCreated("a.md", "a");
		rec.noteCreated("b.md", "b");
		const edit = rec.beginEdit(pi, null, { label: "bash" });
		await external("a.md", "a changed by sed");
		await external("new.md", "created by script");
		type("b.md", "b typed by user meanwhile");
		await edit.end();
		await rec.flush();
		await rec.idle();
		assert.deepEqual(await authorsOf("a.md"), ["user", "pi"]);
		assert.deepEqual(await authorsOf("new.md"), ["pi"]);
		assert.deepEqual(await authorsOf("b.md"), ["user", "user"]);
	});

	test("rename keeps history; delete moves to trash; undelete relinks", async () => {
		const { rec, type, disk } = await setup();
		rec.noteCreated("folder/a.md", "a");
		type("folder/a.md", "a2");
		await rec.flush();
		rec.noteRenamed("folder", "renamed");
		await rec.idle();
		assert.equal(rec.docIdFor("folder/a.md"), undefined);
		const id = rec.docIdFor("renamed/a.md")!;
		assert.equal((await rec.history("renamed/a.md"))!.changes.length, 2);

		rec.noteDeleted("renamed/a.md");
		await rec.idle();
		assert.deepEqual(rec.trashed().map((t) => [t.docId, t.path]), [[id, "renamed/a.md"]]);

		await rec.undelete(id, "back.md", async (text) => {
			disk.set("back.md", text);
			rec.noteCreated("back.md", text);
		});
		await rec.idle();
		assert.equal(rec.docIdFor("back.md"), id);
		assert.equal(rec.trashed().length, 0);
		assert.equal((await rec.history("back.md"))!.changes.length, 2);
	});

	test("restore writes the old text and records a restore change", async () => {
		const { rec, type, disk, kindsOf } = await setup();
		rec.noteCreated("a.md", "one");
		type("a.md", "two");
		await rec.flush();
		await rec.idle();
		const first = (await rec.history("a.md"))!.changes[0].hash;
		await rec.restore("a.md", first, async (t) => {
			disk.set("a.md", t);
		});
		rec.noteModified("a.md", "one"); // the write's own modify event
		await sleep(60);
		await rec.idle();
		assert.equal(disk.get("a.md"), "one");
		assert.deepEqual(await kindsOf("a.md"), ["create", "edit", "restore"]);
	});

	test("reconcile imports, catches up, and detects renames made while closed", async () => {
		const fs = new MemFs();
		const disk = new Map([
			["keep.md", "keep"],
			["old-name.md", "renamed content"],
		]);
		const first = await setup({ fs, disk });
		await first.rec.reconcile([...disk.keys()].map((path) => ({ path, mtime: 1 })), disk.keys());
		const renamedId = first.rec.docIdFor("old-name.md");
		first.rec.close();

		// Obsidian closed: edit one note, rename another, add a new one.
		disk.set("keep.md", "keep, edited elsewhere");
		disk.delete("old-name.md");
		disk.set("new-name.md", "renamed content");
		disk.set("brand-new.md", "hi");
		const second = await setup({ fs, disk, local: first.local() });
		const future = Date.now() + 1000;
		await second.rec.reconcile([...disk.keys()].map((path) => ({ path, mtime: future })), disk.keys());

		assert.equal(second.rec.docIdFor("new-name.md"), renamedId);
		assert.equal(second.rec.docIdFor("old-name.md"), undefined);
		assert.deepEqual(await second.kindsOf("keep.md"), ["create", "external"]);
		assert.deepEqual(await second.kindsOf("brand-new.md"), ["create"]);
		assert.equal(second.rec.trashed().length, 0);
	});

	test("renaming a folder keeps a note's buffered edits in its own history", async () => {
		const { rec, type, kindsOf } = await setup();
		rec.noteCreated("f/a.md", "a");
		await rec.idle();
		const id = rec.docIdFor("f/a.md");
		type("f/a.md", "a, edited");
		// Obsidian fires the folder rename, then one per child.
		rec.noteRenamed("f", "g");
		rec.noteRenamed("f/a.md", "g/a.md");
		await rec.idle();
		assert.equal(rec.docIdFor("g/a.md"), id);
		assert.equal(rec.docIdFor("f/a.md"), undefined);
		assert.deepEqual(await kindsOf("g/a.md"), ["create", "edit"]);
	});

	test("typing just before an agent edit starts stays the user's", async () => {
		const { rec, pi, disk, authorsOf } = await setup();
		rec.noteCreated("b.md", "b");
		rec.userTyped("b.md"); // keystrokes not yet saved by Obsidian
		const edit = rec.beginEdit(pi, null, { label: "bash" });
		disk.set("b.md", "b typed");
		rec.noteModified("b.md", "b typed"); // Obsidian's delayed save
		await edit.end();
		await rec.flush();
		await rec.idle();
		assert.deepEqual(await authorsOf("b.md"), ["user", "user"]);
	});

	test("reconcile doesn't trash notes that still exist but are no longer tracked", async () => {
		const disk = new Map([["excluded/a.md", "a"]]);
		const fs = new MemFs();
		const first = await setup({ fs, disk });
		await first.rec.reconcile([{ path: "excluded/a.md", mtime: 1 }], disk.keys());
		first.rec.close();
		const second = await setup({ fs, disk, local: first.local() });
		await second.rec.reconcile([], disk.keys());
		assert.equal(second.rec.trashed().length, 0);
		assert.ok(second.rec.docIdFor("excluded/a.md"));
	});

	test("two devices that both create the index merge into one", async () => {
		const fsA = new MemFs();
		const fsB = new MemFs();
		const a = await setup({ fs: fsA, disk: new Map([["a.md", "a"]]) });
		const b = await setup({ fs: fsB, disk: new Map([["b.md", "b"]]) });
		await a.rec.reconcile([{ path: "a.md", mtime: 1 }], ["a.md"]);
		await b.rec.reconcile([{ path: "b.md", mtime: 1 }], ["b.md"]);
		// Sync B's files into A's folder, as iCloud would.
		for (const d of fsB.dirs) fsA.dirs.add(d);
		for (const [p, data] of fsB.files) fsA.files.set(p, data);
		const merged = await setup({ fs: fsA });
		assert.ok(merged.rec.docIdFor("a.md"));
		assert.ok(merged.rec.docIdFor("b.md"));
	});

	test("authors persist across reloads and the user author is stable", async () => {
		const fs = new MemFs();
		const a = await setup({ fs });
		await a.rec.idle();
		const b = await setup({ fs });
		assert.equal(b.rec.userAuthor, a.rec.userAuthor);
		assert.equal(b.pi, a.pi);
		assert.equal(b.rec.authors()[b.pi].name, "Pi");
	});
});
