import { type App, PluginSettingTab, Setting } from "obsidian";
import type AutomergeHistoryPlugin from "./main.ts";

export interface HistorySettings {
	/** Snapshot a note after this many seconds without edits. */
	idleSeconds: number;
	/** Snapshot at least this often while a note is being edited continuously. */
	maxSeconds: number;
	/** In the timeline, merge an author's consecutive snapshots unless they're this far apart. */
	groupMinutes: number;
	/** File extensions to keep history for. */
	extensions: string[];
	/** Vault folders to ignore. */
	excludedFolders: string[];
	/** Skip files bigger than this. */
	maxFileKb: number;
	/** How you appear in history. */
	userName: string;
}

export const DEFAULT_SETTINGS: HistorySettings = {
	idleSeconds: 3,
	maxSeconds: 30,
	groupMinutes: 10,
	extensions: ["md", "canvas", "base"],
	excludedFolders: [],
	maxFileKb: 2048,
	userName: "You",
};

export class HistorySettingTab extends PluginSettingTab {
	private plugin: AutomergeHistoryPlugin;

	constructor(app: App, plugin: AutomergeHistoryPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		const positive = (v: string, fallback: number) => {
			const n = Number(v);
			return Number.isFinite(n) && n > 0 ? n : fallback;
		};

		new Setting(containerEl)
			.setName("Snapshot after idle")
			.setDesc("Seconds without edits before a note's changes are recorded. Obsidian itself writes to disk about 2 seconds after you stop typing, so the total delay is roughly this plus 2.")
			.addText((t) =>
				t.setValue(String(s.idleSeconds)).onChange(async (v) => {
					s.idleSeconds = positive(v, DEFAULT_SETTINGS.idleSeconds);
					await save();
				}),
			);

		new Setting(containerEl)
			.setName("Snapshot at least every")
			.setDesc("Seconds. While you keep typing, still record changes this often.")
			.addText((t) =>
				t.setValue(String(s.maxSeconds)).onChange(async (v) => {
					s.maxSeconds = positive(v, DEFAULT_SETTINGS.maxSeconds);
					await save();
				}),
			);

		new Setting(containerEl)
			.setName("Group edits within")
			.setDesc("Minutes. Consecutive snapshots by the same author are shown as one entry until there's a pause this long.")
			.addText((t) =>
				t.setValue(String(s.groupMinutes)).onChange(async (v) => {
					s.groupMinutes = positive(v, DEFAULT_SETTINGS.groupMinutes);
					await save();
					this.plugin.refreshViews();
				}),
			);

		new Setting(containerEl)
			.setName("Tracked file types")
			.setDesc("Comma-separated extensions.")
			.addText((t) =>
				t.setValue(s.extensions.join(", ")).onChange(async (v) => {
					s.extensions = v
						.split(",")
						.map((x) => x.trim().replace(/^\./, ""))
						.filter(Boolean);
					await save();
				}),
			);

		new Setting(containerEl)
			.setName("Excluded folders")
			.setDesc("One vault folder per line.")
			.addTextArea((t) =>
				t.setValue(s.excludedFolders.join("\n")).onChange(async (v) => {
					s.excludedFolders = v
						.split("\n")
						.map((x) => x.trim().replace(/\/+$/, ""))
						.filter(Boolean);
					await save();
				}),
			);

		new Setting(containerEl)
			.setName("Maximum file size")
			.setDesc("KB. Larger files are not tracked.")
			.addText((t) =>
				t.setValue(String(s.maxFileKb)).onChange(async (v) => {
					s.maxFileKb = positive(v, DEFAULT_SETTINGS.maxFileKb);
					await save();
				}),
			);

		new Setting(containerEl)
			.setName("Your name")
			.setDesc("How your edits are labelled in history.")
			.addText((t) =>
				t.setValue(s.userName).onChange(async (v) => {
					s.userName = v.trim() || DEFAULT_SETTINGS.userName;
					await save();
					this.plugin.recorder?.registerAuthor({ key: "user", name: s.userName, kind: "human" });
				}),
			);
	}
}
