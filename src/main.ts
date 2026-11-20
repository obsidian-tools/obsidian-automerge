import { Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorInfoField, normalizePath, Notice, Plugin, TFile, TFolder, type TAbstractFile } from "obsidian";
import type { AutomergeHistoryApi, HistoryAuthor } from "./api.ts";
import { initAutomerge } from "./core/automerge.ts";
import { DocStore } from "./core/docstore.ts";
import { parseLocalState, Recorder, type Splice } from "./core/recorder.ts";
import { FileSystemStorageAdapter } from "./core/storage.ts";
import { DEFAULT_SETTINGS, HistorySettingTab, type HistorySettings } from "./settings.ts";
import { DeletedNotesModal, HistoryView, VIEW_TYPE_HISTORY } from "./view.ts";

/** Where history lives, relative to the vault root. Dot-folders are hidden from Obsidian's file list. */
const STORAGE_DIR = ".automerge";
const LOCAL_STATE_KEY = "automerge-history:local";

export default class AutomergeHistoryPlugin extends Plugin {
	declare settings: HistorySettings;
	recorder: Recorder | null = null;
	/** For other plugins; undefined until history has loaded. */
	api: AutomergeHistoryApi | undefined;

	async onload() {
		await this.loadSettings();
		this.registerView(VIEW_TYPE_HISTORY, (leaf) => new HistoryView(leaf, this));
		this.addRibbonIcon("history", "Open note history", () => this.activateView());
		this.addCommand({ id: "open", name: "Open note history", callback: () => this.activateView() });
		this.addCommand({
			id: "snapshot",
			name: "Snapshot current note now",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || !this.recorder || !this.isTracked(file)) return false;
				if (!checking) void this.recorder.flush(file.path);
				return true;
			},
		});
		this.addCommand({
			id: "deleted",
			name: "Restore a deleted note",
			callback: () => this.recorder && new DeletedNotesModal(this.app, this).open(),
		});
		this.addSettingTab(new HistorySettingTab(this.app, this));
		this.registerEditorExtension(this.editorRecorder());

		// Vault "create" events fire for every file while the vault loads; only listen after that.
		this.app.workspace.onLayoutReady(async () => {
			// Keep the history panel in the right sidebar without stealing focus.
			if (this.app.workspace.getLeavesOfType(VIEW_TYPE_HISTORY).length === 0) {
				await this.app.workspace.getRightLeaf(false)?.setViewState({ type: VIEW_TYPE_HISTORY, active: false });
			}
			this.start().catch((err) => {
				console.error("[automerge-history] failed to start", err);
				new Notice(`Automerge History failed to start: ${err instanceof Error ? err.message : String(err)}`);
			});
		});
	}

	onunload() {
		const rec = this.recorder;
		this.recorder = null;
		this.api = undefined;
		if (rec) {
			void rec.flush().then(() => rec.idle());
			rec.close();
		}
	}

	private async start() {
		await initAutomerge();
		const store = new DocStore(new FileSystemStorageAdapter(this.app.vault.adapter, STORAGE_DIR), { author: "00", maxCached: 64 });
		const rec = new Recorder(
			store,
			{
				readText: async (path) => {
					const f = this.app.vault.getFileByPath(path);
					// Read from disk, not Obsidian's cache: agents write files behind its back.
					// Untracked files (excluded, binary, too big) never get history, whoever writes them.
					return f && this.isTracked(f) ? this.app.vault.read(f) : null;
				},
				loadLocalState: () => parseLocalState(this.app.loadLocalStorage(LOCAL_STATE_KEY)),
				saveLocalState: (s) => this.app.saveLocalStorage(LOCAL_STATE_KEY, s),
			},
			this.recorderSettings(),
		);
		await rec.load(this.settings.userName);
		this.recorder = rec;
		this.api = this.createApi(rec);
		this.registerVaultEvents(rec);
		for (const view of this.historyViews()) view.attachRecorder();

		const all = this.app.vault.getFiles();
		const files = all.filter((f) => this.isTracked(f)).map((f) => ({ path: f.path, mtime: f.stat.mtime }));
		let notice: Notice | null = null;
		await rec.reconcile(files, all.map((f) => f.path), (done, total) => {
			if (total < 50) return;
			notice ??= new Notice("", 0);
			notice.setMessage(`Automerge History: recording ${done}/${total} notes…`);
			if (done === total) {
				notice.hide();
				new Notice(`Automerge History: now tracking ${total} notes.`);
			}
		});
	}

	recorderSettings() {
		return {
			idleMs: this.settings.idleSeconds * 1000,
			maxMs: this.settings.maxSeconds * 1000,
			graceMs: 1500,
		};
	}

	private historyViews(): HistoryView[] {
		return this.app.workspace
			.getLeavesOfType(VIEW_TYPE_HISTORY)
			.map((l) => l.view)
			.filter((v): v is HistoryView => v instanceof HistoryView);
	}

	refreshViews() {
		for (const view of this.historyViews()) view.refresh();
	}

	isTracked(file: TAbstractFile): file is TFile {
		if (!(file instanceof TFile)) return false;
		if (!this.settings.extensions.includes(file.extension)) return false;
		if (file.stat.size > this.settings.maxFileKb * 1024) return false;
		return !this.settings.excludedFolders.some((dir) => file.path === dir || file.path.startsWith(`${dir}/`));
	}

	/** Still in the vault (not deleted while we were awaiting something). */
	private isLive(f: TFile) {
		return this.app.vault.getFileByPath(f.path) === f;
	}

	private registerVaultEvents(rec: Recorder) {
		const { vault, workspace } = this.app;
		this.registerEvent(
			vault.on("modify", async (f) => {
				if (!this.isTracked(f)) return;
				const text = await vault.cachedRead(f);
				// Read the path after the await: the file may have been renamed or deleted meanwhile.
				if (this.isLive(f)) rec.noteModified(f.path, text);
			}),
		);
		this.registerEvent(
			vault.on("create", async (f) => {
				if (!this.isTracked(f)) return;
				const text = await vault.cachedRead(f);
				if (this.isLive(f)) rec.noteCreated(f.path, text);
			}),
		);
		this.registerEvent(
			vault.on("rename", (f, oldPath) => {
				if (f instanceof TFolder || this.isTracked(f) || rec.docIdFor(oldPath)) rec.noteRenamed(oldPath, f.path);
			}),
		);
		this.registerEvent(vault.on("delete", (f) => rec.noteDeleted(f.path)));

		// Snapshot a note when you move away from it.
		let lastPath: string | null = workspace.getActiveFile()?.path ?? null;
		this.registerEvent(
			workspace.on("file-open", (file) => {
				if (lastPath && lastPath !== file?.path) void rec.flush(lastPath);
				lastPath = file?.path ?? null;
			}),
		);
		// Give buffered edits a chance to land before Obsidian quits.
		this.registerEvent(workspace.on("quit", (tasks) => tasks.add(() => rec.flush().then(() => rec.idle()))));
	}

	/**
	 * Record every editor change as it happens (keystrokes, paste, undo, …) as
	 * Automerge splices. Reloads from disk ("set") are told apart: they're
	 * something else changing the file, not typing.
	 */
	private editorRecorder() {
		return EditorView.updateListener.of((update) => {
			const rec = this.recorder;
			if (!update.docChanged || !rec) return;
			const file = update.state.field(editorInfoField, false)?.file;
			if (!file || !this.isTracked(file)) return;
			const events = update.transactions.map((tr) => tr.annotation(Transaction.userEvent));
			if (events.includes("set")) {
				rec.editorReloaded(file.path, update.state.doc.toString());
				return;
			}
			if (events.some((ev) => ev !== undefined)) rec.userTyped(file.path);
			const splices: Splice[] = [];
			// Positions: fromB is where the change sits once the earlier changes in this update are applied.
			update.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
				splices.push({ from: fromB, deleteCount: toA - fromA, insert: inserted.toString() });
			});
			rec.editorChanged(file.path, update.startState.doc, update.state.doc, splices);
		});
	}

	private createApi(rec: Recorder): AutomergeHistoryApi {
		return {
			apiVersion: 1,
			registerAuthor: (info): HistoryAuthor => {
				const id = rec.registerAuthor({ key: info.key, name: info.name, kind: info.kind ?? "agent" });
				return {
					id,
					beginEdit: (paths, meta) => {
						const tracked = paths?.map((p) => normalizePath(p)) ?? null;
						return rec.beginEdit(id, tracked, meta);
					},
				};
			},
		};
	}

	async activateView() {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_HISTORY)[0];
		if (!leaf) {
			leaf = workspace.getRightLeaf(false)!;
			await leaf.setViewState({ type: VIEW_TYPE_HISTORY, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
		if (this.recorder) this.recorder.settings = this.recorderSettings();
	}
}
