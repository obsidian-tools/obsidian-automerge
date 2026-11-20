import { type App, PluginSettingTab, Setting } from "obsidian";
import type AutomergeHistoryPlugin from "./main.ts";

export interface HistorySettings {
	/** Snapshot a note after this many seconds without edits. */
	idleSeconds: number;
	/** Snapshot at least this often while a note is being edited continuously. */
	maxMinutes: number;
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
	idleSeconds: 20,
	maxMinutes: 5,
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
			.setDesc("Seconds without edits before a note's changes are saved as a version.")
			.addText((t) =>
				t.setValue(String(s.idleSeconds)).onChange(async (v) => {
					s.idleSeconds = positive(v, DEFAULT_SETTINGS.idleSeconds);
					await save();
				}),
			);

		new Setting(containerEl)
			.setName("Snapshot at least every")
			.setDesc("Minutes. While you keep typing, still save a version this often.")
			.addText((t) =>
				t.setValue(String(s.maxMinutes)).onChange(async (v) => {
					s.maxMinutes = positive(v, DEFAULT_SETTINGS.maxMinutes);
					await save();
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
