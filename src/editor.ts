import { Annotation, Transaction } from "@codemirror/state";
import type { EditMeta, Recorder, Splice } from "./core/recorder.ts";

/** Who made an editor change, when it wasn't the user typing. */
export interface EditorAuthorship {
	author: string;
	meta: EditMeta;
}

/**
 * Marks an editor transaction as another author's edit (e.g. an agent
 * replacing a selection). Other plugins get it through the API
 * (`author.editorAnnotation(meta)`), since they can't import it.
 */
export const authoredBy = Annotation.define<EditorAuthorship>();

/**
 * Record one editor update's transactions. Each transaction is recorded on
 * its own, so an annotated agent change in the same update as a keystroke
 * still lands under its own author.
 */
export function recordEditorUpdate(rec: Recorder, path: string, transactions: readonly Transaction[]) {
	const changed = transactions.filter((tr) => tr.docChanged);
	if (changed.length === 0) return;
	// A reload from disk ("set") is something else changing the file, not typing.
	if (changed.some((tr) => tr.annotation(Transaction.userEvent) === "set")) {
		rec.editorReloaded(path, changed[changed.length - 1].state.doc.toString());
		return;
	}
	for (const tr of changed) {
		const by = tr.annotation(authoredBy);
		if (!by && tr.annotation(Transaction.userEvent) !== undefined) rec.userTyped(path);
		const splices: Splice[] = [];
		// Positions: fromB is where the change sits once the earlier changes in this transaction are applied.
		tr.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
			splices.push({ from: fromB, deleteCount: toA - fromA, insert: inserted.toString() });
		});
		rec.editorChanged(path, tr.startState.doc, tr.state.doc, splices, by);
	}
}
