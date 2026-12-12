import { App, CachedMetadata, requestUrl, Editor, EditorPosition, EventRef, EditorSuggest, EditorSuggestContext, EditorSuggestTriggerInfo, Hotkey, HoverParent, HoverPopover, ItemView, MarkdownView, WorkspaceLeaf, Menu, Modal, Notice, Plugin, TFile, Component, MarkdownRenderer, setIcon, getAllTags, getLinkpath, parseFrontMatterAliases, parseLinktext } from "obsidian";
import { DIRECTIONS, Direction, IMAGE_EXT, INVERSE, WebLink, addLink, embedRefs, parseDirectionFields, parseInfoLinks, parseInfoUrls, refileLink } from "./fields";
import { registerInlineFieldRendering } from "./inline-fields";

/** Direction groups plus "情報" (sources), "リンク" (plain links and backlinks that carry no field) and "タグ". */
type Group = Direction | "情報" | "リンク" | "タグ";
const GROUPS: Group[] = [...DIRECTIONS, "情報", "リンク", "タグ"];
const AREA: Record<Group, string> = { 北: "north", 南: "south", 西: "west", 東: "east", 対: "contrast", 類: "similar", 情報: "info", リンク: "plain", タグ: "tag" };

/**
 * What a card shows: a note, a tag such as "#life" whose compass lists the notes carrying it, or a link to a note
 * that doesn't exist yet (created when it is opened or given a relation).
 */
type Unresolved = { unresolved: string };
type Node = TFile | string | Unresolved | WebLink;
const isWeb = (n: Node): n is WebLink => typeof n === "object" && "url" in n;
const nodeKey = (n: Node) => (typeof n === "string" ? `tag:${n.toLowerCase()}` : n instanceof TFile ? n.path : isWeb(n) ? `url:${n.url}` : `unresolved:${n.unresolved.toLowerCase()}`);
// shortcut: a tag's compass shows only its 100 most recently modified notes; raise if that hides too much.
const TAG_NOTE_LIMIT = 100;

// Paths run from the center outward; arrows follow the flow 北→南 (abstract→concrete) and 西→東 (premise→application).
// 対/類 are symmetric, so they get no arrow.
const ARROW_END: Record<string, "marker-start" | "marker-end"> = { north: "marker-start", west: "marker-start", south: "marker-end", east: "marker-end" };

export default class CompassCardsPlugin extends Plugin {
    async onload() {
        this.addCommand({
            id: "open",
            name: "Open compass view for current note",
            checkCallback: (checking) => {
                const file = this.app.workspace.getActiveFile();
                if (!file) return false;
                if (!checking) new CompassModal(this.app, file).open();
                return true;
            },
        });
        this.registerView(VIEW_TYPE, (leaf) => new CompassView(leaf));
        this.addCommand({
            id: "open-sidebar",
            name: "Open compass view in sidebar",
            callback: async () => {
                const ws = this.app.workspace;
                let leaf: WorkspaceLeaf | null = ws.getLeavesOfType(VIEW_TYPE)[0] ?? null;
                if (!leaf) {
                    leaf = ws.getRightLeaf(false);
                    await leaf?.setViewState({ type: VIEW_TYPE });
                }
                if (leaf) void ws.revealLeaf(leaf);
            },
        });
        // Ctrl+hover over a card shows the core page preview (togglable in Settings → Page preview).
        this.registerHoverLinkSource(HOVER_SOURCE, { display: "Compass Cards", defaultMod: true });
        // Dataview draws `(key:: value)` itself, so ours would only double it up.
        if (!(this.app as unknown as { plugins: { enabledPlugins: Set<string> } }).plugins.enabledPlugins.has("dataview")) registerInlineFieldRendering(this);
        const suggest = new DirectionSuggest(this.app);
        this.registerEditorSuggest(suggest);
        // Only the first suggester that triggers is shown, and Various Complements triggers on any token (e.g. right
        // after "]]"). Ours only triggers on ":::", so moving it to the front doesn't take anything from the others.
        const suggests = (this.app.workspace as unknown as { editorSuggest?: { suggests: unknown[] } }).editorSuggest?.suggests;
        if (suggests?.includes(suggest)) {
            suggests.splice(suggests.indexOf(suggest), 1);
            suggests.unshift(suggest);
        }
    }

    onunload() {
        drawingCache.forEach((url) => URL.revokeObjectURL(url));
        drawingCache.clear();
    }
}

const HOVER_SOURCE = "compass-cards";

type Mode = "compass" | "radial";
const MODES: [Mode, string][] = [["compass", "方角"], ["radial", "同心円"]];
// Remembered across openings (reset when the plugin reloads).
let lastMode: Mode = "compass";
let lastTwoHop = false;
let lastShowLinks = true;
let lastShowUnresolved = true;
let lastShowBases = true;
let lastShowUrls = true;

/**
 * A link to draw: from a card to a related card; `area` is the relation of `to` as seen from `from`.
 * "compass" links leave the side of `from` that faces the area; "straight" links run between card edges.
 */
type Edge = { from: HTMLElement; to: HTMLElement; area: string; shape: "compass" | "straight" };
type RingNode = { node: Node; area: string; parent?: RingNode; el?: HTMLElement };

/** The overlay: the board in a modal, closed by the open command's own hotkey too. */
class CompassModal extends Modal {
    private board: CompassBoard | null = null;

    constructor(app: App, private center: Node) {
        super(app);
    }

    onOpen() {
        this.modalEl.addClass("compass-cards-modal");
        this.modalEl.createDiv({ cls: "compass-title", text: "Compass Cards" });
        // App hotkeys don't reach an open modal, so bind the open command's own hotkeys here to close it (a toggle).
        const hm = (this.app as unknown as { hotkeyManager: { getHotkeys(id: string): Hotkey[] | undefined; getDefaultHotkeys(id: string): Hotkey[] | undefined } }).hotkeyManager;
        for (const hk of hm.getHotkeys("compass-cards:open") ?? hm.getDefaultHotkeys("compass-cards:open") ?? []) {
            this.scope.register(hk.modifiers, hk.key, () => {
                this.close();
                return false;
            });
        }
        this.board = new CompassBoard(this.app, this.center, this.modalEl, this.contentEl, () => this.close());
        this.board.open();
    }

    onClose() {
        this.board?.destroy();
    }
}

const VIEW_TYPE = "compass-cards";

/** The board in a sidebar tab; its center follows the note opened in the workspace. */
class CompassView extends ItemView {
    private board: CompassBoard | null = null;
    private followed = ""; // path of the main-area note the board last followed

    getViewType() {
        return VIEW_TYPE;
    }

    getDisplayText() {
        return "Compass Cards";
    }

    getIcon() {
        return "compass";
    }

    async onOpen() {
        this.contentEl.addClass("compass-cards-view");
        // Follow the note in the main area. The Calendar sidebar opens a daily note there while the calendar stays
        // active, which fires no file-open, so layout changes are checked too. A page preview (Hover Editor) opens
        // the hovered note in a leaf of its own that reports the main area as its root; re-centering on it would
        // redraw the board and close the preview, so check where the leaf's view actually sits.
        const follow = () => {
            const ws = this.app.workspace;
            const inPopover = (leaf: WorkspaceLeaf) => !!leaf.view.containerEl.closest(".popover");
            if (ws.activeLeaf && inPopover(ws.activeLeaf)) return;
            const leaf = ws.getMostRecentLeaf(ws.rootSplit);
            const file = leaf && !inPopover(leaf) ? (leaf.view as { file?: TFile | null }).file : null;
            // Only a newly opened note re-centers, so a center picked on the board stays through unrelated layout changes.
            if (!file || file.path === this.followed) return;
            this.followed = file.path;
            this.show(file);
        };
        this.registerEvent(this.app.workspace.on("file-open", follow));
        this.registerEvent(this.app.workspace.on("layout-change", follow));
        follow();
    }

    async onClose() {
        this.board?.destroy();
    }

    private show(file: TFile) {
        if (this.board) return this.board.show(file);
        const canvas = this.contentEl.createDiv({ cls: "compass-canvas" });
        // Opening a note from the sidebar leaves the sidebar as it is, so there is nothing to close.
        this.board = new CompassBoard(this.app, file, this.contentEl, canvas, () => {});
        this.board.open();
    }
}

/**
 * The compass itself: view buttons in `hostEl`, the pan/zoom cards in `canvasEl`.
 * `close` runs after a center card opens its note or tag search.
 */
class CompassBoard implements HoverParent {
    hoverPopover: HoverPopover | null = null;
    private canvasObserver: ResizeObserver | null = null;
    // Redraw after a save that could change what is shown (see affects).
    private changedRef: EventRef | null = null;
    private renameRef: EventRef | null = null;
    private refreshTimer = 0;
    private shown = new Set<string>();
    private resizeObserver: ResizeObserver | null = null;
    private grid: HTMLElement | null = null;
    private view = { x: 0, y: 0, k: 1 };
    private homeView = { x: 0, y: 0, k: 1 };
    private mode: Mode = lastMode;
    private twoHop = lastTwoHop;
    private modeButtons = new Map<Mode, HTMLElement>();
    private twoHopButton: HTMLElement | null = null;
    // Centers visited in this overlay, for the back / forward buttons.
    private history: Node[] = [];
    private historyIndex = 0;
    private backButton: HTMLButtonElement | null = null;
    private forwardButton: HTMLButtonElement | null = null;
    private showLinks = lastShowLinks;
    private linksButton: HTMLElement | null = null;
    private showUnresolved = lastShowUnresolved;
    private unresolvedButton: HTMLElement | null = null;
    private showBases = lastShowBases;
    private basesButton: HTMLElement | null = null;
    private showUrls = lastShowUrls;
    private urlsButton: HTMLElement | null = null;

    constructor(private app: App, private center: Node, private hostEl: HTMLElement, private canvasEl: HTMLElement, private close: () => void) {}

    open() {
        const bar = this.hostEl.createDiv({ cls: "compass-modes" });
        for (const [mode, label] of MODES) {
            const b = bar.createEl("button", { text: label });
            b.onclick = () => {
                this.mode = lastMode = mode;
                void this.render();
            };
            this.modeButtons.set(mode, b);
        }
        bar.createDiv({ cls: "compass-modes-sep" });
        this.twoHopButton = bar.createEl("button", { text: "2ホップ" });
        this.twoHopButton.onclick = () => {
            this.twoHop = lastTwoHop = !this.twoHop;
            void this.render();
        };
        this.linksButton = bar.createEl("button", { text: "リンク" });
        this.linksButton.onclick = () => {
            this.showLinks = lastShowLinks = !this.showLinks;
            void this.render();
        };
        this.unresolvedButton = bar.createEl("button", { text: "未作成" });
        this.unresolvedButton.onclick = () => {
            this.showUnresolved = lastShowUnresolved = !this.showUnresolved;
            void this.render();
        };
        this.basesButton = bar.createEl("button", { text: "ベース" });
        this.basesButton.onclick = () => {
            this.showBases = lastShowBases = !this.showBases;
            void this.render();
        };
        this.urlsButton = bar.createEl("button", { text: "URL" });
        this.urlsButton.onclick = () => {
            this.showUrls = lastShowUrls = !this.showUrls;
            void this.render();
        };
        const nav = this.hostEl.createDiv({ cls: "compass-modes compass-nav" });
        this.backButton = nav.createEl("button", { attr: { "aria-label": "戻る" } });
        setIcon(this.backButton, "arrow-left");
        this.backButton.onclick = () => this.step(-1);
        this.forwardButton = nav.createEl("button", { attr: { "aria-label": "進む" } });
        setIcon(this.forwardButton, "arrow-right");
        this.forwardButton.onclick = () => this.step(1);
        this.history = [this.center];
        this.enablePanZoom(this.canvasEl);
        // A sidebar can be resized, or hidden (zero size) when the cards are laid out; fit again when it changes.
        this.canvasObserver = new ResizeObserver(() => this.fit());
        this.canvasObserver.observe(this.canvasEl);
        // One save can re-index several notes (e.g. a relation set on both sides); redraw once, keeping the pan/zoom.
        const refresh = () => {
            window.clearTimeout(this.refreshTimer);
            this.refreshTimer = window.setTimeout(() => void this.render(true), 300);
        };
        this.changedRef = this.app.metadataCache.on("changed", (file, _data, cache) => {
            if (this.affects(file, cache)) refresh();
        });
        // A rename re-indexes no note by itself (only notes whose links get rewritten), so watch it directly.
        this.renameRef = this.app.vault.on("rename", (file, oldPath) => {
            if (this.shown.has(oldPath) || file === this.center) refresh();
        });
        void this.render();
    }

    destroy() {
        this.resizeObserver?.disconnect();
        this.canvasObserver?.disconnect();
        if (this.changedRef) this.app.metadataCache.offref(this.changedRef);
        if (this.renameRef) this.app.vault.offref(this.renameRef);
        window.clearTimeout(this.refreshTimer);
    }

    /** A saved note matters if it is on the board, or now links to the center (a new backlink may carry a field). */
    private affects(file: TFile, cache: CachedMetadata) {
        if (this.shown.has(file.path)) return true;
        const center = this.center;
        if (!(center instanceof TFile)) return false;
        return [...(cache.links ?? []), ...(cache.frontmatterLinks ?? [])].some((l) => this.app.metadataCache.getFirstLinkpathDest(getLinkpath(l.link), file.path) === center);
    }

    /** Make `node` the center unless it already is (the sidebar calls this whenever a note is opened). */
    show(node: Node) {
        if (nodeKey(node) !== nodeKey(this.center)) this.go(node);
    }

    /** Zoom to fit (never above 100%), centered; with `keepView`, only update what double-click returns to. */
    private fit(keepView = false) {
        const root = this.grid;
        const vw = this.canvasEl.clientWidth, vh = this.canvasEl.clientHeight;
        if (!root || !vw || !vh) return;
        const k = Math.min(1, vw / root.offsetWidth, vh / root.offsetHeight);
        this.homeView = { x: (vw - root.offsetWidth * k) / 2, y: (vh - root.offsetHeight * k) / 2, k };
        if (!keepView) this.view = { ...this.homeView };
        this.applyView();
    }

    /** Wheel zooms around the cursor, dragging the background pans, double-click goes back to the initial view. */
    private enablePanZoom(el: HTMLElement) {
        el.addEventListener("wheel", (e) => {
            e.preventDefault();
            const r = el.getBoundingClientRect();
            const px = e.clientX - r.left;
            const py = e.clientY - r.top;
            const k = Math.min(3, Math.max(0.05, this.view.k * Math.exp(-e.deltaY * 0.0015)));
            this.view = { x: px - (px - this.view.x) * (k / this.view.k), y: py - (py - this.view.y) * (k / this.view.k), k };
            this.applyView();
        }, { passive: false });

        el.addEventListener("pointerdown", (e) => {
            if (e.button !== 0 || (e.target instanceof Element && e.target.closest(".compass-card"))) return;
            const start = { x: e.clientX - this.view.x, y: e.clientY - this.view.y };
            el.setPointerCapture(e.pointerId);
            el.addClass("is-panning");
            const move = (ev: PointerEvent) => {
                this.view = { ...this.view, x: ev.clientX - start.x, y: ev.clientY - start.y };
                this.applyView();
            };
            el.addEventListener("pointermove", move);
            el.addEventListener("pointerup", () => {
                el.removeEventListener("pointermove", move);
                el.removeClass("is-panning");
            }, { once: true });
        });

        el.addEventListener("dblclick", (e) => {
            if (e.target instanceof Element && e.target.closest(".compass-card")) return;
            this.view = { ...this.homeView };
            this.applyView();
        });
    }

    private applyView() {
        this.grid?.style.setProperty("transform", `translate(${this.view.x}px, ${this.view.y}px) scale(${this.view.k})`);
    }

    private async render(keepView = false) {
        this.modeButtons.forEach((b, m) => b.toggleClass("is-active", m === this.mode));
        if (this.backButton) this.backButton.disabled = this.historyIndex === 0;
        if (this.forwardButton) this.forwardButton.disabled = this.historyIndex >= this.history.length - 1;
        this.twoHopButton?.toggleClass("is-active", this.twoHop);
        this.linksButton?.toggleClass("is-active", this.showLinks);
        this.unresolvedButton?.toggleClass("is-active", this.showUnresolved);
        this.basesButton?.toggleClass("is-active", this.showBases);
        this.urlsButton?.toggleClass("is-active", this.showUrls);
        const { root, edges } = this.mode === "compass" ? await this.buildCompass() : await this.buildRadial();
        const links = root.createSvg("svg", { cls: "compass-links" });
        const outlines = root.createSvg("svg", { cls: "compass-outlines" });

        this.fit(keepView);

        // Images load after layout and shift the cards, so redraw whenever the root changes size.
        // Several images often finish in the same frame; draw once for all of them.
        let pending = 0;
        const redraw = () => {
            pending ||= requestAnimationFrame(() => {
                pending = 0;
                drawSketch(links, outlines, root, edges);
            });
        };
        this.resizeObserver = new ResizeObserver(redraw);
        this.resizeObserver.observe(root);
        root.addEventListener("load", redraw, true); // load doesn't bubble; capture it for thumbnails added later too
    }

    /** Clear the view and start a new root element; call only once the data is ready so renders don't interleave. */
    private newRoot(cls: string) {
        this.resizeObserver?.disconnect();
        this.canvasEl.empty();
        this.shown.clear();
        this.grid = this.canvasEl.createDiv({ cls });
        return this.grid;
    }

    /** Direct neighbours of the center and, in two-hop mode, each one's own new neighbours (first parent wins). */
    private async collect() {
        const seen = new Set([nodeKey(this.center)]);
        const around = async (node: Node, parent?: RingNode) => {
            const out: RingNode[] = [];
            let n: Map<Group, Node[]>;
            // Plain links and tags only around the center: expanding them for every neighbour would swamp the two-hop view.
            if (node instanceof TFile) {
                n = await neighbours(this.app, node, !parent && this.showLinks, !parent, !parent && this.showUrls);
                // What the center's embedded bases list goes south; notes already placed elsewhere keep their place.
                if (!parent && this.showBases) n.get("南")!.push(...(await baseEntries(this.app, node)));
            }
            else if (typeof node === "string" && !parent) n = tagNeighbours(this.app, node);
            else return out; // a missing note has nothing to read; tags aren't expanded in the second hop
            for (const dir of GROUPS) {
                for (const f of n.get(dir) ?? []) {
                    if (seen.has(nodeKey(f)) || (!this.showUnresolved && typeof f === "object" && "unresolved" in f)) continue;
                    seen.add(nodeKey(f));
                    out.push({ node: f, area: AREA[dir], parent });
                }
            }
            return out;
        };
        const ring1 = await around(this.center);
        const children = new Map<RingNode, RingNode[]>();
        if (this.twoHop) for (const p of ring1) children.set(p, await around(p.node, p));
        return { ring1, children };
    }

    /** Direction groups around the center; in two-hop mode each group grows outward with its second-hop cards. */
    private async buildCompass() {
        const { ring1, children } = await this.collect();
        const root = this.newRoot("compass-grid");
        const centerCard = await this.card(root.createDiv({ cls: "compass-area compass-center" }), this.center, true);
        const edges: Edge[] = [];
        for (const dir of GROUPS) {
            if (dir === "リンク") continue;
            const area = AREA[dir];
            // Sources and plain links share the bottom-left group (neither is a direction); sources come first.
            const areas = dir === "情報" ? ["info", "plain"] : [area];
            const nodes = ring1.filter((n) => areas.includes(n.area));
            if (!nodes.length) continue;
            // Cards with a thumbnail first, text-only ones after, so the small cards pack together (stable within each area).
            const thumbed = new Set<RingNode>();
            for (const n of nodes) if (n.node instanceof TFile && (await thumbnailOf(this.app, n.node))) thumbed.add(n);
            const rank = (n: RingNode) => areas.indexOf(n.area) * 2 + (thumbed.has(n) ? 0 : 1);
            nodes.sort((a, b) => rank(a) - rank(b));
            const kids = nodes.flatMap((n) => children.get(n) ?? []);
            const group = root.createDiv({ cls: `compass-area compass-${areas[areas.length - 1]}` });
            group.createDiv({ cls: "compass-label", text: kids.length ? `${dir} · ${nodes.length} + ${kids.length}` : `${dir} · ${nodes.length}` });
            const body = group.createDiv({ cls: "compass-area-body" });
            const hop1 = body.createDiv({ cls: "compass-cards" });
            // Side groups wrap into one column per 5 cards, filled from the center outward.
            if (area === "west" || area === "east") hop1.style.setProperty("--cols", String(Math.ceil(nodes.length / 5)));
            for (const n of nodes) {
                n.el = await this.card(hop1, n.node, false, n.area);
                edges.push({ from: centerCard, to: n.el, area: n.area, shape: "compass" });
            }
            if (!kids.length) continue;
            // Side groups stack second-hop cards in columns of up to 10; top/bottom groups in rows of up to 8.
            const cols = area === "west" || area === "east" ? Math.ceil(kids.length / 10) : Math.min(8, kids.length);
            const hop2 = body.createDiv({ cls: "compass-hop2", attr: { style: `--cols: ${cols}` } });
            for (const c of kids) {
                c.el = await this.card(hop2, c.node, false, c.area, false);
                c.el.addClass("is-small");
                edges.push({ from: c.parent!.el!, to: c.el, area: c.area, shape: "straight" });
            }
        }
        return { root, edges };
    }

    /** Center with direct neighbours on a ring; in two-hop mode, their neighbours on an outer ring next to their parent. */
    private async buildRadial() {
        const twoHop = this.twoHop;
        const { ring1, children } = await this.collect();
        const ring2 = [...children.values()].flat();

        // Each inner node gets an angular sector sized by its children, so children sit beside their parent.
        // The base share (the average child count) keeps sectors from getting too narrow for the inner card.
        const base = Math.max(1, ring2.length / Math.max(1, ring1.length));
        const weight = (p: RingNode) => (children.get(p)?.length ?? 0) + base;
        const total = ring1.reduce((sum, p) => sum + weight(p), 0) || 1;
        const minSector = (2 * Math.PI * Math.min(...ring1.map(weight), total)) / total;

        // One hop: upright thumbnail cards. Two hops: one-line labels rotated to point outward, like a radial tree,
        // so each needs only a line height of arc instead of a card width and the rings stay small enough to read.
        const w1 = 150, w2 = 140, line = 30;
        const r1 = twoHop ? Math.max(160, line / minSector) : Math.max(260, (w1 + 60) / minSector); // inner edge of ring 1
        const r2 = Math.max(r1 + w1 + 70, (ring2.length * line) / (2 * Math.PI)); // inner edge of ring 2
        const size = 2 * ((twoHop ? r2 + w2 : r1 + 80) + 80);

        const root = this.newRoot("compass-radial");
        root.style.width = root.style.height = `${size}px`;
        for (const r of twoHop ? [r1, r2] : [r1]) {
            root.createDiv({ cls: "compass-ring", attr: { style: `width:${2 * r}px;height:${2 * r}px` } });
        }
        const place = (el: HTMLElement, r: number, a: number) => {
            el.style.left = `${size / 2 + r * Math.cos(a)}px`;
            el.style.top = `${size / 2 + r * Math.sin(a)}px`;
        };
        /** Put a label with its inner end at radius `r`, rotated along the radius; left-half labels are flipped to stay upright. */
        const placeLabel = (el: HTMLElement, r: number, a: number, width: number) => {
            el.addClass("is-label");
            el.style.width = `${width}px`;
            place(el, r + width / 2, a);
            const flip = Math.cos(a) < 0;
            const rot = (a * 180) / Math.PI + (flip ? 180 : 0);
            el.toggleClass("is-flipped", flip);
            el.style.transform = `translate(-50%, -50%) rotate(${rot}deg)`;
            el.dataset.angle = String(a);
            el.dataset.rot = String(rot);
        };
        const centerCard = await this.card(root, this.center, true);
        place(centerCard, 0, 0);

        const edges: Edge[] = [];
        let cursor = -Math.PI / 2;
        for (const p of ring1) {
            const sector = (2 * Math.PI * weight(p)) / total;
            const a = cursor + sector / 2;
            p.el = await this.card(root, p.node, false, p.area, !twoHop);
            p.el.addClass("is-ring1");
            if (twoHop) placeLabel(p.el, r1, a, w1);
            else place(p.el, r1, a);
            edges.push({ from: centerCard, to: p.el, area: p.area, shape: "straight" });
            const kids = children.get(p) ?? [];
            for (let i = 0; i < kids.length; i++) {
                const c = kids[i];
                c.el = await this.card(root, c.node, false, c.area, false);
                c.el.addClass("is-ring2", "is-small");
                placeLabel(c.el, r2, cursor + (sector * (i + 1)) / (kids.length + 1), w2);
                edges.push({ from: p.el, to: c.el, area: c.area, shape: "straight" });
            }
            cursor += sector;
        }
        return { root, edges };
    }

    private async card(parent: HTMLElement, node: Node, isCenter: boolean, area = "center", thumbnail = true) {
        const file = node instanceof TFile ? node : undefined;
        const kind = typeof node === "string" ? " is-tag" : file ? "" : isWeb(node) ? " is-url" : " is-unresolved";
        this.shown.add(nodeKey(node));
        const el = parent.createDiv({ cls: `compass-card${isCenter ? " is-center" : ""}${kind}`, attr: { "data-area": area, "data-path": nodeKey(node) } });
        // lang=ja lets word-break: auto-phrase wrap Japanese titles at phrase boundaries instead of mid-word.
        const title = el.createDiv({ cls: "compass-card-title", attr: { lang: "ja" }, text: typeof node === "string" ? node : isWeb(node) ? node.title || new URL(node.url).hostname : (file?.basename ?? (node as Unresolved).unresolved) });
        // Aliases follow the name as "Name / alias / alias"; each alias wraps to the next line as a whole.
        for (const alias of file ? (parseFrontMatterAliases(this.app.metadataCache.getFileCache(file)?.frontmatter) ?? []) : []) {
            title.createSpan({ cls: "compass-card-alias-sep", text: " / " });
            title.createSpan({ cls: "compass-card-alias", text: alias });
        }
        // Thumbnails fill in after the cards are shown: rendering an Excalidraw drawing takes 0.1-0.2 s.
        if (thumbnail && file) {
            void imageSrc(this.app, file).then((src) => {
                if (src) el.createEl("img", { attr: { src, loading: "lazy" } });
            });
        }
        if (isWeb(node)) {
            el.setAttr("title", node.url);
            // A web page card shows the page's og:image, and its og:title when the field gave no title.
            void pagePreview(node.url).then((p) => {
                if (!node.title && p.title) title.setText(p.title);
                if (thumbnail && p.image) el.createEl("img", { attr: { src: p.image, loading: "lazy", referrerpolicy: "no-referrer" } });
            });
            el.onclick = () => window.open(node.url);
            return el;
        }
        const center = this.center;
        const sourcePath = center instanceof TFile ? center.path : "";
        el.onclick = async () => {
            if (!isCenter) {
                // Going to a link whose note doesn't exist yet creates it, like clicking that link in a note.
                this.go(typeof node === "string" || file ? node : await this.createNote((node as Unresolved).unresolved, sourcePath));
                return;
            }
            if (typeof node === "string") this.searchTag(node);
            else if (file) void this.app.workspace.getLeaf(false).openFile(file);
            this.close();
        };
        if (typeof node === "string") return el;
        if (file) {
            el.addEventListener("mouseover", (event) => {
                this.app.workspace.trigger("hover-link", { event, source: HOVER_SOURCE, hoverParent: this, targetEl: el, linktext: file.path, sourcePath });
            });
        }
        // Relations are direction fields between two notes, so a tag's compass has no relation menu.
        if (!isCenter && center instanceof TFile) {
            el.oncontextmenu = (e) => {
                e.preventDefault();
                void this.relationMenu(e, center, node);
            };
        }
        return el;
    }

    /** Create the note a missing link points to, in the folder Obsidian uses when such a link is clicked. */
    private createNote(linktext: string, sourcePath: string) {
        const fm = this.app.fileManager as unknown as { createNewMarkdownFileFromLinktext(linktext: string, sourcePath: string): Promise<TFile> };
        return fm.createNewMarkdownFileFromLinktext(linktext, sourcePath);
    }

    /** Make `node` the center, dropping any forward history like a browser does. */
    private go(node: Node) {
        this.history.splice(this.historyIndex + 1, Infinity, node);
        this.historyIndex = this.history.length - 1;
        this.center = node;
        void this.render();
    }

    private step(delta: number) {
        const i = this.historyIndex + delta;
        if (i < 0 || i >= this.history.length) return;
        this.historyIndex = i;
        this.center = this.history[i];
        void this.render();
    }

    /** Open the core search for a tag (clicking a tag in a note does the same). */
    private searchTag(tag: string) {
        const search = (this.app as unknown as { internalPlugins: { getPluginById(id: string): { instance?: { openGlobalSearch(q: string): void } } | null } }).internalPlugins.getPluginById("global-search");
        search?.instance?.openGlobalSearch(`tag:${tag}`);
    }

    /** Right-click on a card: set or change how it relates to the center, or drop the relation. */
    private async relationMenu(e: MouseEvent, center: TFile, file: TFile | Unresolved) {
        const n = await neighbours(this.app, center);
        const current = DIRECTIONS.find((d) => n.get(d)?.some((x) => nodeKey(x) === nodeKey(file)));
        const menu = new Menu();
        for (const [name, hint] of FIELD_HINTS) {
            const d = DIRECTIONS.find((x) => x === name);
            if (d) menu.addItem((i) => i.setTitle(`${d}:: ${hint}`).setChecked(d === current).onClick(() => this.relate(center, file, d).catch(relateFailed)));
        }
        if (current) {
            menu.addSeparator();
            menu.addItem((i) => i.setTitle("関係を外す").setIcon("unlink").onClick(() => this.relate(center, file, null).catch(relateFailed)));
        }
        menu.showAtPosition({ x: e.clientX, y: e.clientY });
    }

    /**
     * Make `file` relate to `center` as `dir` (null: no relation). Fields stay in whichever note states them, so a
     * relation written in `file` is rewritten there as the inverse; a new relation goes into the center note.
     */
    private async relate(center: TFile, node: TFile | Unresolved, dir: Direction | null) {
        // Redraws keep the pan/zoom, so the view doesn't jump back to the start after every relation change.
        if (!(node instanceof TFile) && !dir) {
            // Dropping a relation to a missing note only edits the center; no note is created for it.
            const name = node.unresolved;
            await editNote(this.app, center, (t) => refileLink(t, (linkpath) => linkpath === name, null));
            void this.render(true);
            return;
        }
        // Giving a missing note a relation creates it first, so its link resolves and the field can name it.
        const file = node instanceof TFile ? node : await this.createNote(node.unresolved, center.path);
        const pointsAt = (from: TFile, to: TFile) => (linkpath: string) => this.app.metadataCache.getFirstLinkpathDest(linkpath, from.path)?.path === to.path;
        const inCenter = await editNote(this.app, center, (t) => refileLink(t, pointsAt(center, file), dir));
        const inFile = file.extension === "md" && (await editNote(this.app, file, (t) => refileLink(t, pointsAt(file, center), dir && INVERSE[dir])));
        if (dir && !inCenter && !inFile) {
            const link = `[[${this.app.metadataCache.fileToLinktext(file, center.path, true)}]]`;
            await editNote(this.app, center, (t) => ({ text: addLink(t, dir, link), found: true }));
        }
        void this.render(true);
    }
}

/**
 * Notes related to `center` by direction, from its own fields and from fields in notes that link to it.
 * The "情報" group holds the note's own 情報:: links (sources). With `withLinks`, the "リンク" group holds the remaining linked notes (links and backlinks, markdown only);
 * with `withTags`, the "タグ" group holds the note's tags.
 */
async function neighbours(app: App, center: TFile, withLinks = false, withTags = false, withUrls = false): Promise<Map<Group, Node[]>> {
    const result = new Map<Group, Node[]>(GROUPS.map((d) => [d, []]));
    const add = (dir: Group, n: Node | null) => {
        const list = result.get(dir)!;
        if (n && nodeKey(n) !== center.path && !list.some((x) => nodeKey(x) === nodeKey(n))) list.push(n);
    };
    const resolve = (link: string, from: TFile) => app.metadataCache.getFirstLinkpathDest(getLinkpath(link), from.path);

    for (const [dir, links] of await fieldsOf(app, center)) links.forEach((l) => add(dir, resolve(l, center) ?? { unresolved: l }));
    if (center.extension === "md") {
        const text = await readText(app, center);
        parseInfoLinks(text).forEach((l) => add("情報", resolve(l, center) ?? { unresolved: l }));
        if (withUrls) parseInfoUrls(text).forEach((u) => add("情報", u));
    }

    // resolvedLinks lags behind unsaved edits, so notes open in an editor are always checked as well.
    const sources = new Set(Object.entries(app.metadataCache.resolvedLinks).filter(([, t]) => t[center.path]).map(([p]) => p));
    openEditors(app).forEach((_, path) => sources.add(path));
    for (const path of sources) {
        const src = app.vault.getFileByPath(path);
        if (!src || src.path === center.path) continue;
        for (const [dir, links] of await fieldsOf(app, src)) {
            if (links.some((l) => resolve(l, src)?.path === center.path)) add(INVERSE[dir], src);
        }
    }

    if (withLinks) {
        // shortcut: plain links come from resolvedLinks, so unsaved edits show up only after Obsidian re-indexes the note.
        const placed = new Set([...result.values()].flat().map(nodeKey));
        const linked = new Set(Object.keys(app.metadataCache.resolvedLinks[center.path] ?? {}));
        sources.forEach((p) => {
            if (app.metadataCache.resolvedLinks[p]?.[center.path]) linked.add(p);
        });
        for (const path of linked) {
            const f = app.vault.getFileByPath(path);
            if (f?.extension === "md" && !placed.has(path)) add("リンク", f);
        }
        for (const name of Object.keys(app.metadataCache.unresolvedLinks[center.path] ?? {})) {
            const n = { unresolved: name };
            if (!placed.has(nodeKey(n))) add("リンク", n);
        }
    }
    if (withTags) result.set("タグ", [...new Set(getAllTags(app.metadataCache.getFileCache(center) ?? {}) ?? [])]);
    return result;
}

const previews = new Map<string, Promise<{ title?: string; image?: string }>>();

/** A web page's og:title and og:image (or twitter:image), fetched once per session; failures give nothing. */
function pagePreview(url: string) {
    let p = previews.get(url);
    if (!p) {
        p = requestUrl({ url, throw: false }).then((r) => {
            const doc = new DOMParser().parseFromString(r.text, "text/html");
            const meta = (sel: string) => doc.querySelector(sel)?.getAttribute("content")?.trim() || undefined;
            const image = meta('meta[property="og:image"]') ?? meta('meta[name="twitter:image"]');
            return { title: meta('meta[property="og:title"]') ?? (doc.title.trim() || undefined), image: image && new URL(image, url).href };
        }, () => ({}));
        previews.set(url, p);
    }
    return p;
}

/**
 * A tag's compass: its parent tag to the north (for nested tags like #a/b) and to the south the notes carrying it
 * or one of its subtags, most recently modified first.
 */
function tagNeighbours(app: App, tag: string): Map<Group, Node[]> {
    const t = tag.toLowerCase();
    const notes = app.vault.getMarkdownFiles().filter((f) =>
        (getAllTags(app.metadataCache.getFileCache(f) ?? {}) ?? []).some((x) => x.toLowerCase() === t || x.toLowerCase().startsWith(`${t}/`)),
    );
    notes.sort((a, b) => b.stat.mtime - a.stat.mtime);
    const parent = tag.includes("/") ? [tag.slice(0, tag.lastIndexOf("/"))] : [];
    return new Map<Group, Node[]>([["北", parent], ["南", notes.slice(0, TAG_NOTE_LIMIT)]]);
}

type BaseEmbed = Component & { loadFile?(): Promise<void> };
type BaseEmbedFactory = (ctx: { app: App; containerEl: HTMLElement; sourcePath: string; linktext: string; depth: number }, file: TFile, subpath: string) => BaseEmbed;
type BaseResults = { file: TFile }[];
const BASE_BLOCK = /^(`{3,}|~{3,})base[ \t]*\r?\n[\s\S]*?^\1[ \t]*$/gm;

/**
 * The results (BasesView.data) of the first base view among a component and its children. An embed keeps its query
 * controller in `controller`; a code block adds the controller as a child component.
 */
function findBaseResults(c: unknown, depth = 0): BaseResults | undefined {
    type Holder = { view?: { data?: { data?: BaseResults } }; controller?: Holder; _children?: unknown[] };
    const o = c as Holder | undefined;
    const own = o?.view?.data?.data ?? o?.controller?.view?.data?.data;
    return own ?? (depth < 4 ? (o?._children ?? []).map((x) => findBaseResults(x, depth + 1)).find(Boolean) : undefined);
}

/**
 * Files listed by the bases in a note, evaluated with that note as `this`: embeds of .base files (`![[X.base#View]]`)
 * and ```base code blocks. There is no public query API, so each base is rendered off-screen and its view's results read.
 */
/** A relation edit that fails halfway can leave the two notes disagreeing, so say so instead of failing silently. */
function relateFailed(e: unknown) {
    console.error(e);
    new Notice(`Compass Cards: 関係の書き換えに失敗しました（${e instanceof Error ? e.message : e}）`);
}

async function baseEntries(app: App, note: TFile): Promise<TFile[]> {
    const files: TFile[] = [];
    const read = async (render: (el: HTMLElement, owner: Component) => Promise<void>) => {
        const el = document.body.createDiv({ cls: "compass-offscreen-base" });
        const owner = new Component();
        owner.load();
        try {
            await render(el, owner);
            // The query runs asynchronously after rendering; give it up to 3 s.
            let results = findBaseResults(owner);
            for (let i = 0; i < 150 && !results; i++) {
                await sleep(20);
                results = findBaseResults(owner);
            }
            files.push(...(results ?? []).map((e) => e.file));
        } finally {
            owner.unload();
            el.remove();
        }
    };

    const factory = (app as unknown as { embedRegistry?: { embedByExtension?: Record<string, BaseEmbedFactory> } }).embedRegistry?.embedByExtension?.base;
    for (const embed of app.metadataCache.getFileCache(note)?.embeds ?? []) {
        const { path, subpath } = parseLinktext(embed.link);
        const base = app.metadataCache.getFirstLinkpathDest(path, note.path);
        if (!factory || base?.extension !== "base") continue;
        await read(async (containerEl, owner) => {
            const view = owner.addChild(factory({ app, containerEl, sourcePath: note.path, linktext: embed.link, depth: 0 }, base, subpath));
            await view.loadFile?.();
        });
    }
    for (const [block] of (await readText(app, note)).matchAll(BASE_BLOCK)) {
        await read((el, owner) => MarkdownRenderer.render(app, block, el, note.path, owner));
    }
    return files;
}

/** Live text of notes open in an editor, keyed by path. */
function openEditors(app: App) {
    const texts = new Map<string, string>();
    app.workspace.getLeavesOfType("markdown").forEach((leaf) => {
        const view = leaf.view;
        if (view instanceof MarkdownView && view.file) texts.set(view.file.path, view.editor.getValue());
    });
    return texts;
}

/** Note text, preferring an open editor's unsaved content over the saved file. */
async function readText(app: App, file: TFile) {
    return openEditors(app).get(file.path) ?? app.vault.cachedRead(file);
}

/**
 * Rewrite a note with `edit` (which works on LF text) and return its `found`. An open note is edited through its
 * editor, so unsaved typing isn't overwritten and the change can be undone; otherwise the file is rewritten atomically.
 */
async function editNote(app: App, file: TFile, edit: (text: string) => { text: string; found: boolean }) {
    const view = app.workspace.getLeavesOfType("markdown").map((l) => l.view).find((v): v is MarkdownView => v instanceof MarkdownView && v.file?.path === file.path);
    if (view) {
        const ed = view.editor, old = ed.getValue();
        const { text, found } = edit(old);
        // Replace only the changed span so the cursor and scroll position elsewhere stay put.
        let s = 0, e = 0;
        while (s < old.length && old[s] === text[s]) s++;
        while (e < old.length - s && e < text.length - s && old[old.length - 1 - e] === text[text.length - 1 - e]) e++;
        if (text !== old) {
            const insert = text.slice(s, text.length - e);
            // Editor.replaceRange asks CodeMirror to scroll the cursor into view, which jumps a note read by scrolling
            // (cursor still at the top) back up. Dispatch the change to CodeMirror directly, without scrolling.
            const cm = (ed as unknown as { cm?: { dispatch(tr: { changes: { from: number; to: number; insert: string } }): void } }).cm;
            if (cm) cm.dispatch({ changes: { from: s, to: old.length - e, insert } });
            else ed.replaceRange(insert, ed.offsetToPos(s), ed.offsetToPos(old.length - e));
        }
        return found;
    }
    const apply = (raw: string) => {
        const lf = raw.replace(/\r\n/g, "\n");
        const r = edit(lf);
        return { found: r.found, changed: r.text !== lf, text: lf === raw ? r.text : r.text.replace(/\n/g, "\r\n") };
    };
    // Check before writing: a note with nothing to change keeps its mtime and doesn't sync.
    const dry = apply(await app.vault.read(file));
    if (dry.changed) await app.vault.process(file, (raw) => apply(raw).text);
    return dry.found;
}

async function fieldsOf(app: App, file: TFile) {
    return file.extension === "md" ? parseDirectionFields(await readText(app, file)) : new Map<Direction, string[]>();
}

/** Thumbnail for a card: the note's own drawing if it is an Excalidraw file, else its first image or embedded drawing. */
async function imageSrc(app: App, file: TFile): Promise<string | undefined> {
    const t = await thumbnailOf(app, file);
    return t instanceof TFile ? drawingSrc(t) : t;
}

/** Where a note's thumbnail comes from, without rendering anything: an image URL, or a drawing to render. */
async function thumbnailOf(app: App, file: TFile): Promise<string | TFile | undefined> {
    if (file.extension !== "md") return undefined;
    if (isDrawing(app, file)) return file;
    for (const ref of embedRefs(await readText(app, file))) {
        // shortcut: relative markdown image paths are not resolved; only http(s) URLs and wiki embeds.
        if (ref.kind === "url") {
            if (/^https?:\/\//.test(ref.target)) return ref.target;
            continue;
        }
        const target = app.metadataCache.getFirstLinkpathDest(ref.target, file.path);
        if (!target) continue;
        if (IMAGE_EXT.test(target.name)) return app.vault.getResourcePath(target);
        if (target.extension === "md" && isDrawing(app, target)) return target;
    }
    return undefined;
}

type ExcalidrawAutomate = {
    getAPI(): ExcalidrawAutomate;
    createSVG(path: string, embedFont?: boolean, exportSettings?: object): Promise<SVGSVGElement>;
    destroy(): void;
};

// Same check Excalidraw makes for .md drawings (its `excalidraw-plugin` frontmatter key), without needing its API.
function isDrawing(app: App, file: TFile) {
    return app.metadataCache.getFileCache(file)?.frontmatter?.["excalidraw-plugin"] !== undefined;
}

/** The Excalidraw plugin's automation API, if that plugin is enabled. */
function excalidrawAPI(): ExcalidrawAutomate | undefined {
    return (window as unknown as { ExcalidrawAutomate?: ExcalidrawAutomate }).ExcalidrawAutomate;
}

// Rendered drawings as blob URLs, keyed by path and mtime so edits re-render. Rendering takes ~0.2 s per drawing.
const drawingCache = new Map<string, string>();
// Drawings render one at a time, as they did when cards waited for their thumbnails.
let drawingQueue = Promise.resolve();

async function drawingSrc(file: TFile): Promise<string | undefined> {
    const key = `${file.path}:${file.stat.mtime}`;
    if (drawingCache.has(key)) return drawingCache.get(key);
    const turn = drawingQueue;
    let release = () => {};
    drawingQueue = new Promise((r) => (release = r));
    await turn;
    const global = excalidrawAPI();
    // Another card may have rendered the same drawing while this one waited.
    if (drawingCache.has(key) || !global) {
        release();
        return drawingCache.get(key);
    }
    const ea = global.getAPI();
    try {
        const svg = await ea.createSVG(file.path, false, { withBackground: false, withTheme: true, isMask: false });
        const url = URL.createObjectURL(new Blob([svg.outerHTML], { type: "image/svg+xml" }));
        for (const [k, old] of drawingCache) {
            if (k.startsWith(`${file.path}:`)) {
                URL.revokeObjectURL(old);
                drawingCache.delete(k);
            }
        }
        drawingCache.set(key, url);
        return url;
    } catch {
        return undefined;
    } finally {
        ea.destroy();
        release();
    }
}

type Box = { l: number; r: number; t: number; b: number; cx: number; cy: number };

/**
 * Excalidraw-style sketch: hand-drawn links behind the cards and wobbly outlines around cards and groups above them.
 * Jitter is seeded per note so redraws don't shimmer.
 */
function drawSketch(links: SVGSVGElement, outlines: SVGSVGElement, root: HTMLElement, edges: Edge[]) {
    // Measure everything before touching the SVGs: a read after an SVG write forces a fresh layout of the whole
    // overlay, which made a redraw of ~70 cards take ~0.85 s.
    const g = root.getBoundingClientRect();
    const k = g.width / root.offsetWidth || 1; // undo the pan/zoom scale: the SVGs live inside the transformed root
    const width = String(root.scrollWidth), height = String(root.scrollHeight);
    const groups = Array.from(root.querySelectorAll<HTMLElement>(".compass-area:not(.compass-center)"));
    const cards = Array.from(root.querySelectorAll<HTMLElement>(".compass-card"));
    const boxes = new Map<HTMLElement, Box>();
    for (const el of [...groups, ...cards]) {
        const r = el.getBoundingClientRect();
        const l = (r.left - g.left) / k, t = (r.top - g.top) / k, w = r.width / k, h = r.height / k;
        boxes.set(el, { l, r: l + w, t, b: t + h, cx: l + w / 2, cy: t + h / 2 });
    }
    const sizes = new Map(cards.map((el) => [el, [el.offsetWidth, el.offsetHeight]] as const)); // layout size, before rotation
    const box = (el: HTMLElement) => boxes.get(el)!;

    links.empty();
    outlines.empty();
    const defs = links.createSvg("defs");
    for (const area of Object.keys(ARROW_END)) {
        const marker = defs.createSvg("marker", {
            attr: { id: `compass-arrow-${area}`, viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "12", markerHeight: "12", markerUnits: "userSpaceOnUse", orient: "auto-start-reverse" },
        });
        marker.createSvg("path", { cls: ["compass-arrow", `compass-link-${area}`], attr: { d: "M 1 1 L 9 5 L 1 9" } });
    }
    for (const svg of [links, outlines]) {
        svg.setAttribute("width", width);
        svg.setAttribute("height", height);
    }

    groups.forEach((el) => {
        outlines.createSvg("path", { cls: "compass-sketch-group", attr: { d: roughRect(rng(hash(el.className)), box(el), 1) } });
    });
    cards.forEach((el) => {
        const cls = [el.hasClass("is-center") ? "compass-sketch-center" : "compass-sketch-card", ...["is-unresolved", "is-tag", "is-url"].filter((c) => el.hasClass(c))];
        const j = rng(hash(el.dataset.path ?? ""));
        if (el.dataset.rot === undefined) {
            outlines.createSvg("path", { cls, attr: { d: roughRect(j, box(el), 2) } });
            return;
        }
        // Rotated label: outline its unrotated layout box around the shared center, then rotate the path the same way.
        const { cx, cy } = box(el);
        const [w, h] = sizes.get(el)!.map((x) => x / 2);
        const unrotated = { l: cx - w, r: cx + w, t: cy - h, b: cy + h, cx, cy };
        outlines.createSvg("path", { cls, attr: { d: roughRect(j, unrotated, 1), transform: `rotate(${el.dataset.rot} ${cx} ${cy})` } });
    });

    /** For a rotated label, the midpoint of its inner (toward the center) or outer end. */
    const labelEnd = (el: HTMLElement, b: Box, outer: boolean): [number, number] => {
        const a = Number(el.dataset.angle), d = (sizes.get(el)![0] / 2) * (outer ? 1 : -1);
        return [b.cx + d * Math.cos(a), b.cy + d * Math.sin(a)];
    };

    for (const { from, to, area, shape } of edges) {
        const c = box(from);
        const t = box(to);
        let p: number[];
        if (shape === "straight") {
            const [x1, y1] = from.dataset.angle !== undefined ? labelEnd(from, c, true) : edgePoint(c, t.cx, t.cy);
            const [x2, y2] = to.dataset.angle !== undefined ? labelEnd(to, t, false) : edgePoint(t, c.cx, c.cy);
            p = [x1, y1, x1 + (x2 - x1) / 3, y1 + (y2 - y1) / 3, x1 + (2 * (x2 - x1)) / 3, y1 + (2 * (y2 - y1)) / 3, x2, y2];
        } else if (area === "west" || area === "east") {
            const [x1, x2] = area === "west" ? [c.l, t.r] : [c.r, t.l];
            const mx = (x1 + x2) / 2;
            p = [x1, c.cy, mx, c.cy, mx, t.cy, x2, t.cy];
        } else {
            // Groups in the bottom row (south, plain links, tags) hang below the center; the rest sit above it.
            const [y1, y2] = ["south", "info", "plain", "tag"].includes(area) ? [c.b, t.t] : [c.t, t.b];
            const my = (y1 + y2) / 2;
            p = [c.cx, y1, c.cx, my, t.cx, my, t.cx, y2];
        }
        const attr: Record<string, string> = { d: roughCurve(rng(hash(to.dataset.path ?? "")), p) };
        if (ARROW_END[area]) attr[ARROW_END[area]] = `url(#compass-arrow-${area})`;
        links.createSvg("path", { cls: ["compass-link", `compass-link-${area}`], attr });
    }
}

/** Where the line from the center of `b` towards (x, y) leaves the box. */
function edgePoint(b: Box, x: number, y: number): [number, number] {
    const dx = x - b.cx, dy = y - b.cy;
    const s = Math.min((b.r - b.l) / 2 / Math.abs(dx || 1e-9), (b.b - b.t) / 2 / Math.abs(dy || 1e-9));
    return [b.cx + dx * s, b.cy + dy * s];
}

function hash(s: string) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return (h >>> 0) % 2147483646 + 1;
}

/** Park–Miller PRNG returning a jitter function in [-amount, amount]. */
function rng(seed: number) {
    return (amount: number) => {
        seed = (seed * 16807) % 2147483647;
        return (seed / 2147483647 - 0.5) * 2 * amount;
    };
}

/** A slightly bowed line with wobbly ends, like a rough.js stroke. */
function roughLine(j: (a: number) => number, x1: number, y1: number, x2: number, y2: number) {
    const bow = Math.min(Math.hypot(x2 - x1, y2 - y1) * 0.015, 2.5);
    return `M ${x1 + j(1.5)} ${y1 + j(1.5)} Q ${(x1 + x2) / 2 + j(bow)} ${(y1 + y2) / 2 + j(bow)} ${x2 + j(1.5)} ${y2 + j(1.5)} `;
}

/** A rectangle drawn `passes` times with independent wobble. */
function roughRect(j: (a: number) => number, b: Box, passes: number) {
    let d = "";
    for (let i = 0; i < passes; i++) {
        d += roughLine(j, b.l, b.t, b.r, b.t) + roughLine(j, b.r, b.t, b.r, b.b) + roughLine(j, b.r, b.b, b.l, b.b) + roughLine(j, b.l, b.b, b.l, b.t);
    }
    return d;
}

/** A cubic curve drawn twice with differently jittered control points; both passes keep exact ends so arrowheads line up. */
function roughCurve(j: (a: number) => number, [x1, y1, c1x, c1y, c2x, c2y, x2, y2]: number[]) {
    const pass = (amount: number) => `M ${x1} ${y1} C ${c1x + j(amount)} ${c1y + j(amount)}, ${c2x + j(amount)} ${c2y + j(amount)}, ${x2} ${y2}`;
    return `${pass(3)} ${pass(7)}`;
}

const FIELD_HINTS: [string, string][] = [
    ["北", "抽象（親）"],
    ["南", "具体（子）"],
    ["西", "依存元（材料・前提）"],
    ["東", "依存先（応用・発展）"],
    ["対", "競合・対比"],
    ["類", "類似"],
    ["情報", "情報源"],
];

/**
 * Typing `:::` offers the direction fields (filter by typing more, e.g. `:::抽象`).
 * At the start of a line it inserts `北:: [[]]`, mid-sentence `(北::[[]])`, leaving the cursor inside the link.
 * Typed right after a link (`[[X]]:::`), it wraps that link instead: `(北::[[X]])`, cursor after it.
 */
class DirectionSuggest extends EditorSuggest<[string, string]> {
    onTrigger(cursor: EditorPosition, editor: Editor): EditorSuggestTriggerInfo | null {
        const m = editor.getLine(cursor.line).slice(0, cursor.ch).match(/(\[\[[^[\]]+\]\])?:::(\S*)$/);
        if (!m) return null;
        return { start: { line: cursor.line, ch: cursor.ch - m[0].length }, end: cursor, query: m[2] };
    }

    getSuggestions(ctx: EditorSuggestContext) {
        return FIELD_HINTS.filter(([name, hint]) => (name + hint).includes(ctx.query));
    }

    renderSuggestion([name, hint]: [string, string], el: HTMLElement) {
        el.createSpan({ text: `${name}::`, cls: "compass-suggest-name" });
        el.createSpan({ text: ` ${hint}`, cls: "compass-suggest-hint" });
    }

    selectSuggestion([name]: [string, string]) {
        const ctx = this.context;
        if (!ctx) return;
        const link = ctx.editor.getRange(ctx.start, ctx.end).match(/^\[\[[^[\]]+\]\]/)?.[0];
        const atLineStart = ctx.editor.getLine(ctx.start.line).slice(0, ctx.start.ch).trim() === "";
        const inner = link ?? "[[]]";
        const text = atLineStart ? `${name}:: ${inner}` : `(${name}::${inner})`;
        ctx.editor.replaceRange(text, ctx.start, ctx.end);
        ctx.editor.setCursor({ line: ctx.start.line, ch: ctx.start.ch + (link ? text.length : text.indexOf("[[") + 2) });
    }
}
