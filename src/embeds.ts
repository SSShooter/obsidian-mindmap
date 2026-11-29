import type { App, TFile } from "obsidian";
import { parseMarkdown as parseMarkdownDoc } from "@mind-elixir/import-markdown";
import { plaintextToMindElixir } from "mind-elixir/plaintextConverter";
import type { MindElixirData, NodeObj, Options, Topic } from "mind-elixir";
import { getApp, isImageExtension, processMarkdownContent } from "./utils";

/**
 * Obsidian embed (`![[note]]`, `![[note#Heading]]`, `![[note#^block]]`)
 * expansion for mind maps.
 *
 * Expansion happens at the data level, after markdown/plaintext has been
 * parsed into MindElixir data and before it is rendered: a node whose topic
 * is an embed becomes a wikilink to the source, and the referenced content is
 * parsed and attached as its children. The file on disk is never touched.
 *
 * For the editable plaintext format, expanded nodes carry `metadata.embedRef`
 * / `metadata.fromEmbed` markers. `createEmbedBeforeHooks` vetoes edits to
 * them, and `pruneExpandedEmbeds` restores the original `![[ref]]` lines
 * before the map is serialized back to the file.
 */

/** Max nesting depth for embeds inside embeds. */
const MAX_EMBED_DEPTH = 5;

/** Custom metadata keys attached to nodes involved in embed expansion. */
interface EmbedNodeMetadata {
	/** Original embed target without alias (e.g. "note#Heading"), set on the embed parent node. */
	embedRef?: string;
	/** Set on every node that was expanded from an embed, used when pruning before save. */
	fromEmbed?: boolean;
}

interface EmbedTarget {
	/** Link path, may be empty for same-file embeds like `![[#Heading]]`. */
	linkpath: string;
	/** Subpath including the leading '#', e.g. "#Heading" or "#^block"; "" for a whole-note embed. */
	subpath: string;
	alias?: string;
	/** Full target without alias, e.g. "note#Heading". */
	ref: string;
}

const EMBED_TOPIC_RE = /^!\[\[([^\]]+)\]\]$/;

function decodeEntities(text: string): string {
	return text
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'");
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/**
 * Text to match against the embed pattern. Plaintext nodes keep their raw
 * topic; markdown nodes carry an empty topic and their text lives in
 * `dangerouslySetInnerHTML` (e.g. `<p>![[note]]</p>`), so tags are stripped.
 */
function embedCandidateText(node: NodeObj): string {
	if (node.topic?.trim()) return node.topic;
	const html = node.dangerouslySetInnerHTML;
	if (html) return html.replace(/<[^>]+>/g, "");
	return "";
}

/** Parse a node topic like `![[note#H|alias]]` into an EmbedTarget. */
export function parseEmbedTopic(topic: string): EmbedTarget | null {
	const m = EMBED_TOPIC_RE.exec(decodeEntities(topic).trim());
	if (!m || m[1] === undefined) return null;
	const inner: string = m[1];
	const pipeIdx = inner.indexOf("|");
	const target = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
	const alias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() || undefined : undefined;
	const hashIdx = target.indexOf("#");
	const linkpath = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
	const subpath = hashIdx >= 0 ? target.slice(hashIdx) : "";
	if (!linkpath && !subpath) return null;
	return { linkpath, subpath, alias, ref: target };
}

/**
 * Extract the referenced content from a file. Returns null when the heading
 * or block cannot be found.
 */
async function extractSection(
	app: App,
	file: TFile,
	subpath: string,
): Promise<string | null> {
	const content = await app.vault.cachedRead(file);
	if (!subpath) return content;

	const cache = app.metadataCache.getFileCache(file);
	if (!cache) return null;
	const lines = content.split("\n");

	if (subpath.startsWith("#^")) {
		const blockId = subpath.slice(2);
		const block = cache.blocks?.[blockId];
		if (!block) return null;
		return lines
			.slice(block.position.start.line, block.position.end.line + 1)
			.join("\n");
	}

	const headings = cache.headings;
	if (!headings) return null;
	// For nested paths like "note#A#B", use the last segment for the lookup.
	const headingText = subpath.split("#").filter(Boolean).pop() ?? "";
	const heading =
		headings.find((h) => h.heading === headingText) ??
		headings.find((h) => h.heading.toLowerCase() === headingText.toLowerCase());
	if (!heading) return null;
	const startLine = heading.position.end.line + 1;
	let endLine = lines.length;
	for (const other of headings) {
		if (other.position.start.line >= startLine && other.level <= heading.level) {
			endLine = other.position.start.line;
			break;
		}
	}
	return lines.slice(startLine, endLine).join("\n");
}

interface ExpandContext {
	app: App;
	/** Keys ("file.path#subpath") currently on the expansion stack, for cycle detection. */
	stack: Set<string>;
	/** Arrows/summaries from embedded plaintext maps, merged into the host data afterwards. */
	arrows: NonNullable<MindElixirData["arrows"]>;
	summaries: NonNullable<MindElixirData["summaries"]>;
}

function metadataOf(node: NodeObj): Record<string, unknown> {
	return (node.metadata ?? {}) as Record<string, unknown>;
}

/** Tag a node and all its descendants as expanded-from-embed content. */
function tagFromEmbed(node: NodeObj): void {
	const meta = metadataOf(node);
	meta.fromEmbed = true;
	node.metadata = meta;
	node.children?.forEach(tagFromEmbed);
}

/**
 * Turn the embed node into a wikilink to the source and record the original
 * target so the node can be restored on save.
 */
function markAsEmbedLink(node: NodeObj, target: EmbedTarget): void {
	const display = target.alias ?? target.ref;
	node.topic = `[[${target.ref}${target.alias ? `|${target.alias}` : ""}]]`;
	if (node.dangerouslySetInnerHTML !== undefined) {
		node.dangerouslySetInnerHTML = `<a class="internal-link" data-href="${escapeHtml(target.ref)}">${escapeHtml(display)}</a>`;
	}
	const meta = metadataOf(node);
	meta.embedRef = target.ref;
	node.metadata = meta;
}

/**
 * Resolve and expand one embed node. Image embeds are skipped (the existing
 * `<img>` pipeline handles them); everything else at least becomes a link.
 */
async function applyEmbed(
	node: NodeObj,
	target: EmbedTarget,
	sourcePath: string,
	depth: number,
	ctx: ExpandContext,
): Promise<void> {
	const file = ctx.app.metadataCache.getFirstLinkpathDest(
		target.linkpath,
		sourcePath,
	);
	if (file && isImageExtension(file.extension)) return;

	markAsEmbedLink(node, target);

	if (!file || file.extension !== "md") return;
	if (depth >= MAX_EMBED_DEPTH) return;
	const key = `${file.path}${target.subpath}`;
	if (ctx.stack.has(key)) return;

	const section = await extractSection(ctx.app, file, target.subpath);
	if (section === null || !section.trim()) return;

	// Embedded notes in Mind Elixir plaintext format (mind map files) are
	// parsed with the plaintext converter so arrows, summaries and node
	// styles survive; plain markdown goes through remark.
	let sub: MindElixirData | null = null;
	try {
		sub = section.trimStart().startsWith("- ")
			? plaintextToMindElixir(section, file.basename)
			: parseMarkdownDoc(section, {
					filename: file.basename,
					h1AsRoot: false,
					frontmatter: "strip",
					transformHtml: (html) => processMarkdownContent(html, file.path),
				});
	} catch (e) {
		console.warn("Embed expansion: failed to parse embedded content", e);
	}
	if (!sub) return;
	const subChildren = sub.nodeData.children ?? [];
	if (subChildren.length === 0) return;

	ctx.stack.add(key);
	try {
		for (const child of subChildren) {
			await expandNode(child, file.path, depth + 1, ctx);
		}
	} finally {
		ctx.stack.delete(key);
	}

	if (sub.arrows) {
		// Arrows anchored to the discarded root node would dangle; keep the rest.
		const rootId = sub.nodeData.id;
		ctx.arrows.push(
			...sub.arrows.filter((a) => a.from !== rootId && a.to !== rootId),
		);
	}
	if (sub.summaries) {
		for (const s of sub.summaries) {
			// Summaries spanning the embedded root's children now anchor to
			// the link node, which takes the root's place in the host map.
			ctx.summaries.push(
				s.parent === sub.nodeData.id ? { ...s, parent: node.id } : s,
			);
		}
	}

	subChildren.forEach(tagFromEmbed);
	// Expanded content takes the embedded root's place; source-owned children
	// stay after it in their original order, preserving embedded summary ranges.
	node.children = [...subChildren, ...(node.children ?? [])];
}

async function expandNode(
	node: NodeObj,
	sourcePath: string,
	depth: number,
	ctx: ExpandContext,
): Promise<void> {
	// Snapshot own children first: children attached by embed expansion were
	// already expanded against their own source path and must not be re-walked.
	const ownChildren = [...(node.children ?? [])];
	const target = parseEmbedTopic(embedCandidateText(node));
	if (target) {
		await applyEmbed(node, target, sourcePath, depth, ctx);
	}
	for (const child of ownChildren) {
		await expandNode(child, sourcePath, depth, ctx);
	}
}

/**
 * Expand all embed nodes in a parsed mind map, in place. No-op outside of
 * Obsidian (no app) or when no embeds are present.
 *
 * @returns the ids of summaries merged in from embedded content, used by
 * {@link pruneExpandedEmbeds} to drop exactly those on save without touching
 * user-created summaries.
 */
export async function expandEmbedsInData(
	data: MindElixirData,
	sourcePath: string,
): Promise<{ summaryIds: string[] }> {
	const app = getApp();
	if (!app) return { summaryIds: [] };
	// Seed the stack with the host file so an embed chain that leads back to
	// the host document itself (A -> B -> A) is cut off as a cycle.
	const ctx: ExpandContext = {
		app,
		stack: new Set([sourcePath]),
		arrows: [],
		summaries: [],
	};
	await expandNode(data.nodeData, sourcePath, 0, ctx);
	if (ctx.arrows.length > 0) {
		data.arrows = [...(data.arrows ?? []), ...ctx.arrows];
	}
	if (ctx.summaries.length > 0) {
		data.summaries = [...(data.summaries ?? []), ...ctx.summaries];
	}
	return { summaryIds: ctx.summaries.map((s) => s.id) };
}

// ---------------------------------------------------------------------------
// Edit guards (plaintext mode)
// ---------------------------------------------------------------------------

/** Nearest ancestor-or-self that is an embed parent, if any. */
function embedRootOf(obj: NodeObj | undefined): NodeObj | null {
	let n = obj;
	while (n) {
		if ((metadataOf(n) as EmbedNodeMetadata).embedRef) return n;
		n = n.parent;
	}
	return null;
}

function isInEmbed(tpc: Topic | undefined): boolean {
	return !!embedRootOf(tpc?.nodeObj);
}

/** True for nodes strictly inside an expanded embed subtree (not the parent link node itself). */
function isEmbedContent(tpc: Topic | undefined): boolean {
	const root = embedRootOf(tpc?.nodeObj);
	return !!root && root !== tpc?.nodeObj;
}

/**
 * `before` hooks that veto edits to expanded embed content. The embed parent
 * link node itself may be removed or moved wholesale (that maps to editing
 * the `![[ref]]` line), but its topic is locked and nothing may be inserted
 * into an expanded subtree.
 */
export function createEmbedBeforeHooks(): Options["before"] {
	return {
		beginEdit: (el) => !isInEmbed(el),
		setNodeTopic: (el) => !isInEmbed(el),
		reshapeNode: (tpc) => !isInEmbed(tpc),
		removeNodes: (tpcs) => !tpcs.some(isEmbedContent),
		addChild: (el) => !isInEmbed(el),
		insertParent: (el) => !isEmbedContent(el),
		insertSibling: (_type, el) => !isEmbedContent(el),
		copyNodes: (_tpcs, to) => !isInEmbed(to),
		moveNodesIn: (from, to) =>
			!from.some(isEmbedContent) && !isInEmbed(to),
		moveNodesBefore: (from, to) =>
			!from.some(isEmbedContent) && !isEmbedContent(to),
		moveNodesAfter: (from, to) =>
			!from.some(isEmbedContent) && !isEmbedContent(to),
		moveUpNode: (el) => !isEmbedContent(el),
		moveDownNode: (el) => !isEmbedContent(el),
	};
}

// ---------------------------------------------------------------------------
// Save-time pruning (plaintext mode)
// ---------------------------------------------------------------------------

function collectIds(node: NodeObj, out: Set<string>): void {
	out.add(node.id);
	node.children?.forEach((c) => collectIds(c, out));
}

/**
 * Return a copy of the mind map data with embed expansions reverted: embed
 * parent nodes get their original `![[ref]]` topic back and expanded children
 * are removed, so serializing the result never writes expanded content into
 * the user's file. Arrows that reference removed nodes are dropped to avoid
 * dangling ids; summaries merged from embeds are dropped by id (pass the set
 * returned by {@link expandEmbedsInData}) so user-created summaries survive.
 */
export function pruneExpandedEmbeds(
	data: MindElixirData,
	embedSummaryIds?: ReadonlySet<string>,
): MindElixirData {
	const removedIds = new Set<string>();

	const cloneNode = (node: NodeObj): NodeObj => {
		const meta = metadataOf(node) as EmbedNodeMetadata & Record<string, unknown>;
		const copy: NodeObj = { ...node, metadata: { ...meta } };
		delete copy.parent;

		const isEmbedRoot = !!meta.embedRef;
		if (isEmbedRoot) {
			copy.topic = `![[${meta.embedRef}]]`;
			delete copy.dangerouslySetInnerHTML;
			delete (copy.metadata as Record<string, unknown>).embedRef;
		}
		if (Object.keys(copy.metadata as Record<string, unknown>).length === 0) {
			delete copy.metadata;
		}

		const kept: NodeObj[] = [];
		for (const child of node.children ?? []) {
			const childMeta = metadataOf(child) as EmbedNodeMetadata;
			if (isEmbedRoot && childMeta.fromEmbed) {
				collectIds(child, removedIds);
				continue;
			}
			kept.push(cloneNode(child));
		}
		if (kept.length > 0) copy.children = kept;
		else delete copy.children;
		return copy;
	};

	const nodeData = cloneNode(data.nodeData);
	const result: MindElixirData = { ...data, nodeData };

	if (data.arrows) {
		const arrows = data.arrows.filter(
			(a) => !removedIds.has(a.from) && !removedIds.has(a.to),
		);
		result.arrows = arrows.length > 0 ? arrows : undefined;
	}
	if (data.summaries) {
		const summaries = data.summaries.filter(
			(s) =>
				!removedIds.has(s.parent) &&
				!(embedSummaryIds && embedSummaryIds.has(s.id)),
		);
		result.summaries = summaries.length > 0 ? summaries : undefined;
	}
	return result;
}
