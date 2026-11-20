import { type App, FuzzySuggestModal, ItemView, Notice, setIcon, setTooltip, TFile, type WorkspaceLeaf } from "obsidian";
import type { ChangeGroup, ChangeInfo, TextDiff } from "./core/history.ts";
import { diffLines, groupChanges } from "./core/history.ts";
import { fullTime, relativeTime, shortTime } from "./time.ts";
import type { NoteHistory } from "./core/recorder.ts";
import type AutomergeHistoryPlugin from "./main.ts";

export const VIEW_TYPE_HISTORY = "automerge-history";

const PAGE = 50;

export class HistoryView extends ItemView {
	private plugin: AutomergeHistoryPlugin;
	private path: string | null = null;
	private history: NoteHistory | null = null;
	private expanded: string | null = null;
	/** Compare the expanded version with the current text rather than with its parent. */
	private compareWithCurrent = false;
	private shown = PAGE;
	private refreshTimer: number | null = null;
	private renderToken = 0;

	constructor(leaf: WorkspaceLeaf, plugin: AutomergeHistoryPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType() {
		return VIEW_TYPE_HISTORY;
	}

	getDisplayText() {
		return "Note history";
	}

	getIcon() {
		return "history";
	}

	async onOpen() {
		this.contentEl.addClass("amh-view");
		this.registerEvent(this.app.workspace.on("file-open", () => this.follow()));
		this.attachRecorder();
		this.follow();
	}

	private detach: (() => void) | null = null;

	/** Subscribe to the recorder; the plugin calls this again once history has loaded. */
	attachRecorder() {
		this.detach?.();
		this.detach = this.plugin.recorder?.onChange((p) => p === this.path && this.scheduleRefresh()) ?? null;
		this.refresh();
	}

	async onClose() {
		this.detach?.();
		if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
	}

	/** Show the history of whichever note is active. */
	private follow() {
		const file = this.app.workspace.getActiveFile();
		const path = file?.path ?? null;
		if (path === this.path) return;
		this.path = path;
		this.expanded = null;
		this.compareWithCurrent = false;
		this.shown = PAGE;
		this.refresh();
	}

	private scheduleRefresh() {
		if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
		this.refreshTimer = window.setTimeout(() => {
			this.refreshTimer = null;
			this.refresh();
		}, 300);
	}

	refresh() {
		void this.render();
	}

	private async render() {
		const token = ++this.renderToken;
		const rec = this.plugin.recorder;
		const history = rec && this.path ? await rec.history(this.path) : undefined;
		if (token !== this.renderToken) return;
		this.history = history ?? null;

		const el = this.contentEl;
		el.empty();
		const header = el.createDiv("amh-header");
		header.createDiv({ cls: "amh-title", text: this.path ? (this.path.split("/").pop() ?? this.path) : "No note open" });
		const actions = header.createDiv("amh-actions");
		if (this.path && rec) {
			const snap = actions.createEl("button", { cls: "clickable-icon" });
			setIcon(snap, "camera");
			setTooltip(snap, "Snapshot now");
			snap.onclick = () => rec.flush(this.path!);
		}
		const trash = actions.createEl("button", { cls: "clickable-icon" });
		setIcon(trash, "trash-2");
		setTooltip(trash, "Restore a deleted note");
		trash.onclick = () => new DeletedNotesModal(this.app, this.plugin).open();

		if (!rec) {
			el.createDiv({ cls: "amh-empty", text: "Loading history…" });
			return;
		}
		if (!this.path) return;
		if (!history) {
			el.createDiv({ cls: "amh-empty", text: "No history for this note yet." });
			return;
		}

		const byHash = new Map(history.changes.map((c) => [c.hash, c]));
		const groups = groupChanges(history.changes, this.plugin.settings.groupMinutes * 60_000).reverse();
		const list = el.createDiv("amh-list");
		for (const [i, group] of groups.slice(0, this.shown).entries()) {
			await this.renderRow(list, group, i === 0, byHash);
			if (token !== this.renderToken) return;
		}
		if (groups.length > this.shown) {
			const more = el.createEl("button", { cls: "amh-more", text: `Show ${Math.min(PAGE, groups.length - this.shown)} more` });
			more.onclick = () => {
				this.shown += PAGE;
				this.refresh();
			};
		}
	}

	private authorOf(author: string | null) {
		const rec = this.plugin.recorder!;
		const info = author ? rec.authors()[author] : undefined;
		return { name: info?.name ?? "Unknown", kind: info?.kind ?? "human" };
	}

	private describe(group: ChangeGroup, byHash: Map<string, ChangeInfo>): string {
		const m = group.changes[0].meta;
		switch (m?.kind) {
			case "create":
				return "Created";
			case "external":
				return "Changed outside Obsidian";
			case "restore": {
				const from = m.restoredFrom ? byHash.get(m.restoredFrom) : undefined;
				return from ? `Restored version from ${shortTime(from.time)}` : "Restored an earlier version";
			}
			case "agent": {
				// e.g. "Edit, write" for a prompt that used several tools.
				const labels = [...new Set(group.changes.map((c) => c.meta?.label).filter((l): l is string => !!l))];
				return labels.length ? capitalize(labels.join(", ")) : "Edited";
			}
			default:
				return "Edited";
		}
	}

	private async renderRow(list: HTMLElement, group: ChangeGroup, isLatest: boolean, byHash: Map<string, ChangeInfo>) {
		const rec = this.plugin.recorder!;
		const history = this.history!;
		const author = this.authorOf(group.author);
		const first = group.changes[0];
		const row = list.createDiv({ cls: `amh-row amh-kind-${author.kind}` });
		if (this.expanded === group.id) row.addClass("is-expanded");

		const top = row.createDiv("amh-row-top");
		top.createSpan({ cls: "amh-dot" });
		const body = top.createDiv("amh-row-body");
		const line1 = body.createDiv("amh-row-line");
		line1.createSpan({ cls: "amh-author", text: author.name });
		line1.createSpan({ cls: "amh-label", text: this.describe(group, byHash) });
		if (first.meta?.context) body.createDiv({ cls: "amh-context", text: first.meta.context });
		const line2 = body.createDiv("amh-row-line amh-meta");
		const time = line2.createSpan({ cls: "amh-time", text: relativeTime(group.end) });
		setTooltip(time, group.changes.length > 1 ? `${fullTime(group.start)} – ${fullTime(group.end)}` : fullTime(group.end));
		if (group.changes.length > 1) line2.createSpan({ text: `${group.changes.length} saves` });
		if (isLatest) line2.createSpan({ cls: "amh-badge", text: "current" });
		const stats = line2.createSpan("amh-stats");

		const diff = await rec.diff(history.docId, group.from, group.to);
		if (diff) {
			if (diff.inserted) stats.createSpan({ cls: "amh-ins", text: `+${diff.inserted}` });
			if (diff.deleted) stats.createSpan({ cls: "amh-del", text: `−${diff.deleted}` });
		}

		top.onclick = () => {
			this.expanded = this.expanded === group.id ? null : group.id;
			this.compareWithCurrent = false;
			this.refresh();
		};
		if (this.expanded !== group.id) return;

		const last = group.changes[group.changes.length - 1];
		const detail = row.createDiv("amh-detail");
		const bar = detail.createDiv("amh-detail-bar");
		if (!isLatest) {
			const toggle = bar.createEl("button", { text: this.compareWithCurrent ? "Show these changes" : "Compare with current" });
			toggle.onclick = () => {
				this.compareWithCurrent = !this.compareWithCurrent;
				this.refresh();
			};
			const restore = bar.createEl("button", { cls: "mod-cta", text: "Restore this version" });
			restore.onclick = () => this.restore(last);
		}
		const copy = bar.createEl("button", { text: "Copy text" });
		copy.onclick = async () => {
			const text = await rec.textAt(history.docId, group.to);
			if (text !== undefined) await navigator.clipboard.writeText(text);
			new Notice("Copied this version to the clipboard");
		};

		const shown = this.compareWithCurrent ? await rec.diff(history.docId, group.to, history.heads) : diff;
		if (shown) renderDiff(detail.createDiv("amh-diff"), shown);
	}

	private async restore(change: ChangeInfo) {
		const rec = this.plugin.recorder;
		const path = this.path;
		const file = path ? this.app.vault.getFileByPath(path) : null;
		if (!rec || !path || !file) return;
		try {
			await rec.restore(path, change.hash, (text) => this.app.vault.modify(file, text));
			this.expanded = null;
			new Notice(`Restored version from ${shortTime(change.time)}`);
		} catch (err) {
			new Notice(`Couldn't restore: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
}

function capitalize(s: string) {
	return s.charAt(0).toUpperCase() + s.slice(1);
}

function renderDiff(el: HTMLElement, diff: TextDiff) {
	const lines = diffLines(diff.segments, 2);
	if (!lines.some((l) => l.kind === "line" && l.changed)) {
		el.createDiv({ cls: "amh-empty", text: "No text changes." });
		return;
	}
	for (const line of lines) {
		if (line.kind === "gap") {
			el.createDiv({ cls: "amh-gap", text: `⋯ ${line.lines} unchanged line${line.lines === 1 ? "" : "s"}` });
			continue;
		}
		const lineEl = el.createDiv({ cls: line.changed ? "amh-line is-changed" : "amh-line" });
		if (line.segments.length === 0) lineEl.createSpan({ text: " " });
		for (const seg of line.segments) lineEl.createSpan({ cls: `amh-seg-${seg.kind}`, text: seg.text });
	}
}

interface TrashItem {
	docId: string;
	path: string;
	deletedAt: number;
}

export class DeletedNotesModal extends FuzzySuggestModal<TrashItem> {
	private plugin: AutomergeHistoryPlugin;

	constructor(app: App, plugin: AutomergeHistoryPlugin) {
		super(app);
		this.plugin = plugin;
		this.setPlaceholder("Restore a deleted note…");
		this.emptyStateText = "No deleted notes in history.";
	}

	getItems(): TrashItem[] {
		return this.plugin.recorder?.trashed() ?? [];
	}

	getItemText(item: TrashItem) {
		return `${item.path} — deleted ${relativeTime(item.deletedAt)}`;
	}

	async onChooseItem(item: TrashItem) {
		const rec = this.plugin.recorder;
		if (!rec) return;
		const { vault } = this.app;
		let path = item.path;
		for (let n = 1; vault.getAbstractFileByPath(path); n++) path = item.path.replace(/(\.[^./]+)?$/, ` (restored${n > 1 ? ` ${n}` : ""})$1`);
		try {
			await rec.undelete(item.docId, path, async (text) => {
				const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
				if (dir && !vault.getAbstractFileByPath(dir)) await vault.createFolder(dir);
				await vault.create(path, text);
			});
			const file = vault.getAbstractFileByPath(path);
			if (file instanceof TFile) await this.app.workspace.getLeaf().openFile(file);
		} catch (err) {
			new Notice(`Couldn't restore: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
}
