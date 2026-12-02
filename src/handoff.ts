/**
 * Disabling and re-enabling the plugin creates a new plugin instance (a fresh
 * copy of this bundle) while the old one may still be writing its last
 * changes. If the new one loaded history meanwhile, it would work from a stale
 * copy: it could re-record text the old one was about to save (doubling it
 * once both merge) or miss chunks the old one was compacting. So the old
 * instance leaves its shutdown promise on a global, and the new one waits for
 * it before loading.
 */
const KEY = Symbol.for("automerge-history:shutdown");

type Slot = { [KEY]?: Promise<unknown> };

/** Called on unload with the promise that settles once everything is stored. */
export function leaveShutdown(done: Promise<unknown>, scope: object = globalThis) {
	const slot = scope as Slot;
	const settled = done.catch((err) => console.error("[automerge-history] shutdown failed", err));
	slot[KEY] = settled;
	void settled.then(() => {
		if (slot[KEY] === settled) delete slot[KEY];
	});
}

/** Wait for a previous instance to finish shutting down; give up after `timeoutMs`. */
export async function awaitPreviousShutdown(timeoutMs = 15_000, scope: object = globalThis): Promise<"none" | "done" | "timeout"> {
	const prev = (scope as Slot)[KEY];
	if (!prev) return "none";
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), timeoutMs)));
	const result = await Promise.race([prev.then(() => "done" as const), timeout]);
	clearTimeout(timer);
	return result;
}
