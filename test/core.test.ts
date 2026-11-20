import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { A, initAutomerge } from "../src/core/automerge.ts";
import { DocStore } from "../src/core/docstore.ts";
import { applyPatches, type ChangeInfo, diffChange, diffLines, diffText, groupChanges, listChanges, type NoteDoc } from "../src/core/history.ts";
import { newAuthorId, newDocumentId } from "../src/core/ids.ts";
import { FileSystemStorageAdapter } from "../src/core/storage.ts";
import { MemFs } from "./memfs.ts";

const USER = newAuthorId();
const PI = newAuthorId();

before(() => initAutomerge());

function setup() {
	const fs = new MemFs();
	const storage = new FileSystemStorageAdapter(fs, ".automerge");
	return { fs, storage, store: new DocStore(storage, { author: USER }) };
}

const setText = (text: string) => (d: NoteDoc) => A.updateText(d, ["content"], text);

describe("storage adapter", () => {
	test("save / load / loadRange / removeRange", async () => {
		const { storage } = setup();
		await storage.save(["abc", "incremental", "h1"], new Uint8Array([1, 2]));
		await storage.save(["abc", "snapshot", "h2"], new Uint8Array([3]));
		assert.deepEqual(await storage.load(["abc", "incremental", "h1"]), new Uint8Array([1, 2]));
		const all = await storage.loadRange(["abc"]);
		assert.deepEqual(all.map((c) => c.key.join("/")).sort(), ["abc/incremental/h1", "abc/snapshot/h2"]);
		await storage.removeRange(["abc"]);
		assert.deepEqual(await storage.loadRange(["abc"]), []);
		// Saving again after removeRange must recreate directories.
		await storage.save(["abc", "incremental", "h3"], new Uint8Array([4]));
		assert.equal((await storage.loadRange(["abc"])).length, 1);
	});

	test("rejects path traversal", async () => {
		const { storage } = setup();
		await assert.rejects(storage.save(["..", "x"], new Uint8Array()));
	});
});

describe("doc store", () => {
	test("persists, reloads and attributes changes to authors", async () => {
		const { storage, store } = setup();
		const id = newDocumentId();
		await store.create<NoteDoc>(id, { author: USER, message: '{"kind":"create"}' }, (d) => {
			d.content = "# Note\n";
		});
		assert.equal(await store.change<NoteDoc>(id, { author: USER }, setText("# Note\n\nhello\n")), true);
		assert.equal(await store.change<NoteDoc>(id, { author: PI, message: '{"kind":"agent","label":"edit"}' }, setText("# Note\n\nhello from pi\n")), true);
		// No-op changes are dropped.
		assert.equal(await store.change<NoteDoc>(id, { author: PI }, setText("# Note\n\nhello from pi\n")), false);

		const fresh = new DocStore(storage, { author: USER });
		const changes = await fresh.read<NoteDoc, ReturnType<typeof listChanges>>(id, (d) => listChanges(d));
		assert.ok(changes);
		assert.deepEqual(changes.map((c) => c.author), [USER, USER, PI]);
		assert.equal(changes[2].meta?.kind, "agent");
		assert.equal(await fresh.read<NoteDoc, string>(id, (d) => d.content), "# Note\n\nhello from pi\n");
	});

	test("compacts incrementals into a snapshot", async () => {
		const { storage, store } = setup();
		const id = newDocumentId();
		await store.create<NoteDoc>(id, { author: USER }, (d) => {
			d.content = "";
		});
		for (let i = 0; i < 30; i++) await store.change<NoteDoc>(id, { author: USER }, setText(`line ${i}\n`.repeat(i + 1)));
		const chunks = await storage.loadRange([id]);
		assert.ok(chunks.length < 10, `expected compaction, got ${chunks.length} chunks`);
		const fresh = new DocStore(storage, { author: USER });
		assert.equal(await fresh.read<NoteDoc, string>(id, (d) => d.content), "line 29\n".repeat(30));
	});

	test("merges chunks written independently by two devices", async () => {
		const { storage, store } = setup();
		const id = newDocumentId();
		await store.create<NoteDoc>(id, { author: USER }, (d) => {
			d.content = "shared start\n";
		});
		// Both devices load the doc before either edits it.
		const other = new DocStore(storage, { author: USER });
		await other.read(id, () => undefined);
		await store.change<NoteDoc>(id, { author: USER }, setText("device A was here\nshared start\n"));
		await other.change<NoteDoc>(id, { author: USER }, setText("shared start\ndevice B was here\n"));
		const fresh = new DocStore(storage, { author: USER });
		assert.equal(await fresh.read<NoteDoc, string>(id, (d) => d.content), "device A was here\nshared start\ndevice B was here\n");
	});

	test("evicts least recently used docs and reloads them transparently", async () => {
		const { storage } = setup();
		const store = new DocStore(storage, { author: USER, maxCached: 2 });
		const ids = [newDocumentId(), newDocumentId(), newDocumentId()];
		for (const [i, id] of ids.entries()) {
			await store.create<NoteDoc>(id, { author: USER }, (d) => {
				d.content = `doc ${i}`;
			});
		}
		await store.flush();
		for (const [i, id] of ids.entries()) assert.equal(await store.read<NoteDoc, string>(id, (d) => d.content), `doc ${i}`);
	});
});

describe("diffs", () => {
	test("per-change diff from automerge patches", async () => {
		let doc = A.change(A.init<NoteDoc>(), (d) => {
			d.content = "the quick brown fox";
		});
		doc = A.change(doc, setText("the slow brown fox jumps"));
		const [, second] = listChanges(doc);
		const diff = diffChange(doc, second);
		assert.equal(diff.before, "the quick brown fox");
		assert.equal(diff.after, "the slow brown fox jumps");
		const mark = { same: (t: string) => t, ins: (t: string) => `{+${t}}`, del: (t: string) => `[-${t}]` };
		const rendered = diff.segments.map((s) => mark[s.kind](s.text)).join("");
		// Reconstructing both sides from the segments must give the two texts.
		assert.equal(diff.segments.filter((s) => s.kind !== "ins").map((s) => s.text).join(""), diff.before);
		assert.equal(diff.segments.filter((s) => s.kind !== "del").map((s) => s.text).join(""), diff.after);
		assert.match(rendered, /\{\+ jumps\}$/);
	});

	test("creation diff is all insertions", () => {
		const doc = A.change(A.init<NoteDoc>(), (d) => {
			d.content = "hello";
		});
		const diff = diffText(doc, [], A.getHeads(doc));
		assert.deepEqual(diff.segments, [{ kind: "ins", text: "hello" }]);
	});

	test("deleting inserted text and utf-16 indices", () => {
		const segs = applyPatches("a😀b", [
			{ action: "splice", path: ["content", 3], value: "XY" },
			{ action: "del", path: ["content", 4], length: 1 },
			{ action: "del", path: ["content", 0], length: 1 },
		]);
		assert.deepEqual(segs, [
			{ kind: "del", text: "a" },
			{ kind: "same", text: "😀" },
			{ kind: "ins", text: "X" },
			{ kind: "same", text: "b" },
		]);
	});

	test("collapses unchanged lines", () => {
		const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
		const segments = [
			{ kind: "same" as const, text: `${lines.slice(0, 10).join("\n")}\n` },
			{ kind: "ins" as const, text: "new line\n" },
			{ kind: "same" as const, text: lines.slice(10).join("\n") },
		];
		const out = diffLines(segments, 1);
		assert.deepEqual(
			out.map((l) => (l.kind === "gap" ? `…${l.lines}` : l.segments.map((s) => s.text).join(""))),
			["…9", "line 9", "new line", "line 10", "…9"],
		);
	});
});

describe("grouping", () => {
	const change = (hash: string, author: string, time: number, meta: ChangeInfo["meta"], deps: string[] = []): ChangeInfo => ({
		hash,
		actor: "a",
		author,
		seq: 1,
		time,
		deps,
		meta,
	});

	test("groups saves by the same author until a pause, and agent edits by prompt", () => {
		const min = 60_000;
		const groups = groupChanges(
			[
				change("c", USER, 0, { kind: "create" }),
				change("e1", USER, 1 * min, { kind: "edit" }, ["c"]),
				change("e2", USER, 2 * min, { kind: "edit" }, ["e1"]),
				change("p1", PI, 3 * min, { kind: "agent", label: "edit", context: "fix typos" }, ["e2"]),
				change("p2", PI, 3 * min, { kind: "agent", label: "write", context: "fix typos" }, ["p1"]),
				change("p3", PI, 4 * min, { kind: "agent", label: "edit", context: "add summary" }, ["p2"]),
				change("e3", USER, 5 * min, { kind: "edit" }, ["p3"]),
				change("e4", USER, 30 * min, { kind: "edit" }, ["e3"]),
			],
			10 * min,
		);
		assert.deepEqual(
			groups.map((g) => g.changes.map((c) => c.hash).join("+")),
			["c", "e1+e2", "p1+p2", "p3", "e3", "e4"],
		);
		assert.deepEqual(groups[1].from, ["c"]);
		assert.deepEqual(groups[1].to, ["e2"]);
	});
});
