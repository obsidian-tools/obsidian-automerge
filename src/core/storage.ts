/**
 * Storage in the same shape as automerge-repo's StorageAdapterInterface, so
 * that adding sync later is a matter of handing this adapter to a Repo.
 *
 * Every chunk is its own file named by content hash. Two devices writing into
 * a folder synced by iCloud/Dropbox therefore never clobber each other: they
 * produce different files, and loading all of them merges the histories.
 */

export type StorageKey = string[];

export interface Chunk {
	key: StorageKey;
	data: Uint8Array | undefined;
}

export interface StorageAdapterInterface {
	load(key: StorageKey): Promise<Uint8Array | undefined>;
	save(key: StorageKey, data: Uint8Array): Promise<void>;
	remove(key: StorageKey): Promise<void>;
	loadRange(keyPrefix: StorageKey): Promise<Chunk[]>;
	removeRange(keyPrefix: StorageKey): Promise<void>;
}

/** The subset of Obsidian's DataAdapter we use. Paths are vault-relative and "/"-separated. */
export interface FileSystem {
	exists(path: string): Promise<boolean>;
	mkdir(path: string): Promise<void>;
	list(path: string): Promise<{ files: string[]; folders: string[] }>;
	readBinary(path: string): Promise<ArrayBuffer>;
	writeBinary(path: string, data: ArrayBuffer): Promise<void>;
	remove(path: string): Promise<void>;
	rmdir(path: string, recursive: boolean): Promise<void>;
}

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
	return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

export class FileSystemStorageAdapter implements StorageAdapterInterface {
	private knownDirs = new Set<string>();
	private fs: FileSystem;
	private root: string;

	constructor(fs: FileSystem, root: string) {
		this.fs = fs;
		this.root = root;
	}

	/** Mirrors automerge-repo's NodeFSStorageAdapter layout: <root>/<id[0..2]>/<id>/<rest...> */
	private pathFor(key: StorageKey): string {
		if (key.length === 0) return this.root;
		for (const part of key) {
			if (!part || part.includes("/") || part === "." || part === "..") throw new Error(`Invalid storage key part: ${part}`);
		}
		const [first, ...rest] = key;
		return [this.root, first.slice(0, 2), first, ...rest].join("/");
	}

	private async mkdirp(dir: string) {
		if (this.knownDirs.has(dir)) return;
		const parts = dir.split("/");
		for (let i = 1; i <= parts.length; i++) {
			const p = parts.slice(0, i).join("/");
			if (this.knownDirs.has(p)) continue;
			if (!(await this.fs.exists(p))) await this.fs.mkdir(p);
			this.knownDirs.add(p);
		}
	}

	async load(key: StorageKey): Promise<Uint8Array | undefined> {
		const path = this.pathFor(key);
		if (!(await this.fs.exists(path))) return undefined;
		return new Uint8Array(await this.fs.readBinary(path));
	}

	async save(key: StorageKey, data: Uint8Array): Promise<void> {
		const path = this.pathFor(key);
		await this.mkdirp(path.slice(0, path.lastIndexOf("/")));
		await this.fs.writeBinary(path, toArrayBuffer(data));
	}

	async remove(key: StorageKey): Promise<void> {
		const path = this.pathFor(key);
		if (await this.fs.exists(path)) await this.fs.remove(path);
	}

	async loadRange(prefix: StorageKey): Promise<Chunk[]> {
		const dir = this.pathFor(prefix);
		if (!(await this.fs.exists(dir))) return [];
		const out: Chunk[] = [];
		const walk = async (d: string, keyParts: string[]) => {
			const { files, folders } = await this.fs.list(d);
			for (const f of files) {
				const name = f.slice(f.lastIndexOf("/") + 1);
				try {
					out.push({ key: [...keyParts, name], data: new Uint8Array(await this.fs.readBinary(f)) });
				} catch (err) {
					// e.g. a cloud-sync placeholder that isn't downloaded yet; the rest of the doc still loads.
					console.warn(`[automerge-history] couldn't read ${f}`, err);
				}
			}
			for (const sub of folders) await walk(sub, [...keyParts, sub.slice(sub.lastIndexOf("/") + 1)]);
		};
		await walk(dir, [...prefix]);
		return out;
	}

	async removeRange(prefix: StorageKey): Promise<void> {
		const dir = this.pathFor(prefix);
		if (await this.fs.exists(dir)) await this.fs.rmdir(dir, true);
		for (const d of this.knownDirs) if (d === dir || d.startsWith(dir + "/")) this.knownDirs.delete(d);
	}
}
