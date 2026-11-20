/**
 * The API other plugins use to record edits under their own author.
 *
 *   const api = app.plugins.getPlugin("automerge-history")?.api;
 *   const pi = api?.registerAuthor({ key: "pi", name: "Pi", kind: "agent" });
 *   const edit = pi?.beginEdit(["Notes/todo.md"], { label: "edit", context: "tidy my todo list" });
 *   // ... write the file ...
 *   await edit?.end();
 *
 * Keep this file dependency-free so other plugins can copy it.
 */

export type HistoryAuthorKind = "human" | "agent" | "tool";

export interface HistoryEditMeta {
	/** Short label shown in the timeline, e.g. the tool name. */
	label?: string;
	/** Longer context, e.g. the prompt the agent was working on. */
	context?: string;
}

export interface HistoryEdit {
	/** Record the result. Safe to call more than once. */
	end(meta?: HistoryEditMeta): Promise<void>;
}

export interface HistoryAuthor {
	/** Automerge author id (hex), stable across sessions and devices. */
	readonly id: string;
	/**
	 * Start an edit by this author. Pass the vault-relative paths it will
	 * write, or null if they're unknown (e.g. a shell command), in which case
	 * any note that changes before end() — and isn't being typed in — is
	 * attributed to this author.
	 *
	 * Edits the user made before this call are snapshotted first, so they
	 * stay attributed to the user.
	 */
	beginEdit(paths: string[] | null, meta?: HistoryEditMeta): HistoryEdit;
}

export interface AutomergeHistoryApi {
	readonly apiVersion: 1;
	/** Register (or look up) an author by a stable key. Idempotent. */
	registerAuthor(info: { key: string; name: string; kind?: HistoryAuthorKind }): HistoryAuthor;
}
