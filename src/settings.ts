import { App, PluginSettingTab, Setting } from "obsidian";
import MyPlugin from "./main";

export interface MindMapSettings {
	h1AsRoot: boolean;
	expandEmbeds: boolean;
}

export const DEFAULT_SETTINGS: MindMapSettings = {
	h1AsRoot: false,
	expandEmbeds: true,
};

export class MindMapSettingTab extends PluginSettingTab {
	plugin: MyPlugin;

	constructor(app: App, plugin: MyPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		new Setting(containerEl)
			.setName("Use first level 1 heading as root")
			.setDesc(
				"When enabled, uses the first level 1 heading as the root node instead of the filename. Content before the first level 1 heading will be ignored.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.h1AsRoot)
					.onChange(async (value) => {
						this.plugin.settings.h1AsRoot = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Expand embeds")
			.setDesc(
				"When enabled, embeds like ![[note]] or ![[note#heading]] are expanded into sub-nodes, with a link to the source as the parent node.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.expandEmbeds)
					.onChange(async (value) => {
						this.plugin.settings.expandEmbeds = value;
						await this.plugin.saveSettings();
					}),
			);
	}
}
