import bs58check from "bs58check";

function randomBytes(n: number): Uint8Array {
	const bytes = new Uint8Array(n);
	crypto.getRandomValues(bytes);
	return bytes;
}

export function toHex(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += b.toString(16).padStart(2, "0");
	return s;
}

/** A document id in automerge-repo's format (bs58check-encoded UUIDv4), so docs can move into a Repo later. */
export function newDocumentId(): string {
	const bytes = randomBytes(16);
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	return bs58check.encode(bytes);
}

/** Automerge authors are opaque hex strings. */
export function newAuthorId(): string {
	return toHex(randomBytes(16));
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
	const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
	const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
	return toHex(new Uint8Array(digest));
}
