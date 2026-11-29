import { Plugin, TFile, setIcon } from "obsidian";
import { MindMapView, VIEW_TYPE_MINDMAP } from "./MindMapView";
import { downloadImage } from "@mind-elixir/export-mindmap";
import {
	MindMapSettings,
	DEFAULT_SETTINGS,
	MindMapSettingTab,
} from "./settings";
import MindElixir, { Options } from "mind-elixir";
import { parsePlaintext } from "./parser";
import { expandEmbedsInData } from "./embeds";
import "mind-elixir/style.css";
import "./styles.css";
import { handleMindmapClick, processMarkdownContent } from "./utils";
import "katex/dist/katex.min.css";

interface MindElixirContainer extends HTMLDivElement {
	mindElixirInstance?: MindElixir;
}

export default class MindMapPlugin extends Plugin {
	settings: MindMapSettings;

	async onload() {
		await this.loadSettings();

		this.registerView(
			VIEW_TYPE_MINDMAP,
			(leaf) => new MindMapView(leaf, this.settings),
		);

		this.addCommand({
			id: "open-mindmap",
			name: "Open",
			checkCallback: (checking: boolean) => {
				const file = this.app.workspace.getActiveFile();
				if (file) {
					if (!checking) {
						void this.activateView(file);
					}
					return true;
				}
				return false;
			},
		});

		// Optional: Ribbon icon
		this.addRibbonIcon("map", "Open as mind map", () => {
			const file = this.app.workspace.getActiveFile();
			if (file) {
				void this.activateView(file);
			}
		});

		this.addSettingTab(new MindMapSettingTab(this.app, this));

		// Register markdown code block processor for mindelixir blocks
		this.registerMarkdownCodeBlockProcessor(
			"mindelixir",
			async (source, el, ctx) => {
				// Parse plaintext content using mind-elixir's converter
				const mindData = parsePlaintext(source, "Mind Map");
				if (this.settings.expandEmbeds) {
					await expandEmbedsInData(mindData, ctx.sourcePath);
				}

				// Create container for mind map
				const container = el.createDiv({
					cls: "mindelixir-codeblock-container",
				});
				container.setAttribute("data-ignore-swipe", "true");

				// Add click listener for internal links and nodes
				container.addEventListener("click", (e) => {
					handleMindmapClick(this.app, e, ctx.sourcePath);
				});

				// Initialize Mind Elixir instance
				try {
					window.setTimeout(() => {
						const isDark =
							activeDocument.body.classList.contains(
								"theme-dark",
							);
						const options: Options = {
							el: container,
							direction: MindElixir.RIGHT,
							editable: false,
							contextMenu: false,
							toolBar: false,
							keypress: false,
							theme: isDark
								? MindElixir.DARK_THEME
								: MindElixir.THEME,
							markdown: (str) => {
								return processMarkdownContent(
									str,
									ctx.sourcePath,
								);
							},
						};
						const mind = new MindElixir(options);

						void mind.init(mindData).then((err) => {
							if (err) {
								console.error(
									"Error rendering mindelixir code block:",
									err,
								);
							}
						});
						(container as MindElixirContainer).mindElixirInstance =
							mind;

						// Add event listeners for image load/error to redraw links
						let redrawFrame: number | null = null;
						const triggerRedraw = () => {
							if (redrawFrame) {
								cancelAnimationFrame(redrawFrame);
							}
							redrawFrame = window.requestAnimationFrame(() => {
								if (mind) {
									mind.linkDiv();
								}
								redrawFrame = null;
							});
						};

						container.addEventListener("load", (e) => {
							const target = e.target as HTMLElement;
							if (target && target.tagName === "IMG") {
								triggerRedraw();
							}
						}, true);

						container.addEventListener("error", (e) => {
							const target = e.target as HTMLElement;
							if (target && target.tagName === "IMG") {
								triggerRedraw();
							}
						}, true);

						// Add export button to the container
						const exportBtn = container.createDiv({
							cls: "mindelixir-export-btn",
						});
						exportBtn.setAttribute("aria-label", "Export as image");
						setIcon(exportBtn, "download");
						exportBtn.onclick = (e) => {
							e.stopPropagation();
							void downloadImage(mind, "png");
						};
					}, 100);
				} catch (error) {
					console.error(
						"Error rendering mindelixir code block:",
						error,
					);
					container.createEl("p", {
						text: "Error rendering mind map. Check console for details.",
						cls: "mindelixir-error",
					});
				}
			},
		);

		// Listen to theme changes
		this.registerEvent(
			this.app.workspace.on("css-change", () => {
				const isDark =
					activeDocument.body.classList.contains("theme-dark");
				const theme = isDark ? MindElixir.DARK_THEME : MindElixir.THEME;

				activeDocument
					.querySelectorAll(".mindelixir-codeblock-container")
					.forEach((el) => {
						const mind = (el as MindElixirContainer)
							.mindElixirInstance;
						if (mind) {
							mind.changeTheme(theme);
						}
					});
			}),
		);
	}

	onunload() {
		// Cleanup if needed
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			(await this.loadData()) as Partial<MindMapSettings>,
		);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	async activateView(file: TFile) {
		// Create a new leaf for the mindmap in split right mode
		const leaf = this.app.workspace.getLeaf("split", "vertical");

		await leaf.setViewState({
			type: VIEW_TYPE_MINDMAP,
			active: true,
			state: { filePath: file.path },
		});

		// Ensure settings are up to date in the view
		if (leaf.view instanceof MindMapView) {
			leaf.view.settings = this.settings;
		}

		// Reveal the leaf
		await this.app.workspace.revealLeaf(leaf);
	}
}
