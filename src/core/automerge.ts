/**
 * Automerge is a Rust/WASM library. Obsidian plugins must ship as a single
 * main.js, so we use the "slim" build (no auto-loading) and inline the WASM as
 * base64, then initialize it once on plugin load.
 */
import * as A from "@automerge/automerge/slim";
import { automergeWasmBase64 } from "@automerge/automerge/automerge.wasm.base64";

let ready: Promise<void> | null = null;

export function initAutomerge(): Promise<void> {
	ready ??= Promise.resolve(A.initializeBase64Wasm(automergeWasmBase64)).then(() => undefined);
	return ready;
}

export { A };
