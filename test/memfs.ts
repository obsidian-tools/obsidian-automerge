import type { FileSystem } from "../src/core/storage.ts";

/** In-memory stand-in for Obsidian's DataAdapter. */
export class MemFs implements FileSystem {
	files = new Map<string, Uint8Array>();
	dirs = new Set<string>([""]);

	async exists(p: string) {
		return this.files.has(p) || this.dirs.has(p);
	}
	async mkdir(p: string) {
		const parent = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
		if (!this.dirs.has(parent)) throw new Error(`ENOENT parent of ${p}`);
		this.dirs.add(p);
	}
	async list(p: string) {
		const files: string[] = [];
		const folders: string[] = [];
		const children = (set: Iterable<string>) => [...set].filter((x) => x.startsWith(p + "/") && !x.slice(p.length + 1).includes("/"));
		files.push(...children(this.files.keys()));
		folders.push(...children(this.dirs));
		return { files, folders };
	}
	async readBinary(p: string) {
		const d = this.files.get(p);
		if (!d) throw new Error(`ENOENT ${p}`);
		return d.slice().buffer as ArrayBuffer;
	}
	async writeBinary(p: string, data: ArrayBuffer) {
		const parent = p.slice(0, p.lastIndexOf("/"));
		if (!this.dirs.has(parent)) throw new Error(`ENOENT parent of ${p}`);
		this.files.set(p, new Uint8Array(data.slice(0)));
	}
	async remove(p: string) {
		this.files.delete(p);
	}
	async rmdir(p: string, _recursive: boolean) {
		for (const f of [...this.files.keys()]) if (f.startsWith(p + "/")) this.files.delete(f);
		for (const d of [...this.dirs]) if (d === p || d.startsWith(p + "/")) this.dirs.delete(d);
	}
}
