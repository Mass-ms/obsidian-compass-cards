import { App, MarkdownView, Modal, Plugin, TFile, getLinkpath } from "obsidian";
import { DIRECTIONS, Direction, IMAGE_EXT, INVERSE, embedRefs, parseDirectionFields } from "./fields";

const AREA: Record<Direction, string> = { 北: "north", 南: "south", 西: "west", 東: "east", 対: "contrast", 類: "similar" };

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
    }

    onunload() {
        drawingCache.forEach((url) => URL.revokeObjectURL(url));
        drawingCache.clear();
    }
}

class CompassModal extends Modal {
    private resizeObserver: ResizeObserver | null = null;
    private grid: HTMLElement | null = null;
    private view = { x: 0, y: 0, k: 1 };

    constructor(app: App, private center: TFile) {
        super(app);
    }

    onOpen() {
        this.modalEl.addClass("compass-cards-modal");
        this.enablePanZoom(this.contentEl);
        void this.render();
    }

    onClose() {
        this.resizeObserver?.disconnect();
    }

    /** Wheel zooms around the cursor, dragging the background pans, double-click resets. */
    private enablePanZoom(el: HTMLElement) {
        el.addEventListener("wheel", (e) => {
            e.preventDefault();
            const r = el.getBoundingClientRect();
            const px = e.clientX - r.left;
            const py = e.clientY - r.top;
            const k = Math.min(3, Math.max(0.2, this.view.k * Math.exp(-e.deltaY * 0.0015)));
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
            this.view = { x: 0, y: 0, k: 1 };
            this.applyView();
        });
    }

    private applyView() {
        this.grid?.style.setProperty("transform", `translate(${this.view.x}px, ${this.view.y}px) scale(${this.view.k})`);
    }

    private async render() {
        const n = await neighbours(this.app, this.center);
        this.resizeObserver?.disconnect();
        this.contentEl.empty();
        const grid = this.contentEl.createDiv({ cls: "compass-grid" });
        this.grid = grid;
        this.view = { x: 0, y: 0, k: 1 };
        const links = grid.createSvg("svg", { cls: "compass-links" });
        const outlines = grid.createSvg("svg", { cls: "compass-outlines" });
        const centerCard = await this.card(grid.createDiv({ cls: "compass-area compass-center" }), this.center, true);
        for (const dir of DIRECTIONS) {
            const files = n.get(dir) ?? [];
            if (!files.length) continue;
            const area = grid.createDiv({ cls: `compass-area compass-${AREA[dir]}` });
            area.createDiv({ cls: "compass-label", text: `${dir} · ${files.length}` });
            const list = area.createDiv({ cls: "compass-cards" });
            for (const f of files) await this.card(list, f, false, AREA[dir]);
        }
        // Images load after layout and shift the cards, so redraw whenever the grid changes size.
        const redraw = () => requestAnimationFrame(() => drawSketch(links, outlines, grid, centerCard));
        this.resizeObserver = new ResizeObserver(redraw);
        this.resizeObserver.observe(grid);
        grid.querySelectorAll("img").forEach((img) => img.addEventListener("load", redraw));
    }

    private async card(parent: HTMLElement, file: TFile, isCenter: boolean, area = "center") {
        const el = parent.createDiv({ cls: `compass-card${isCenter ? " is-center" : ""}`, attr: { "data-area": area, "data-path": file.path } });
        el.createDiv({ cls: "compass-card-title", text: file.basename });
        const src = await imageSrc(this.app, file);
        if (src) el.createEl("img", { attr: { src, loading: "lazy" } });
        el.onclick = () => {
            if (isCenter) {
                void this.app.workspace.getLeaf(false).openFile(file);
                this.close();
            } else {
                this.center = file;
                void this.render();
            }
        };
        return el;
    }
}

/** Notes related to `center` by direction, from its own fields and from fields in notes that link to it. */
async function neighbours(app: App, center: TFile): Promise<Map<Direction, TFile[]>> {
    const result = new Map<Direction, TFile[]>(DIRECTIONS.map((d) => [d, []]));
    const add = (dir: Direction, f: TFile | null) => {
        const list = result.get(dir)!;
        if (f && f.path !== center.path && !list.includes(f)) list.push(f);
    };
    const resolve = (link: string, from: TFile) => app.metadataCache.getFirstLinkpathDest(getLinkpath(link), from.path);

    for (const [dir, links] of await fieldsOf(app, center)) links.forEach((l) => add(dir, resolve(l, center)));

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
    return result;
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

async function fieldsOf(app: App, file: TFile) {
    return file.extension === "md" ? parseDirectionFields(await readText(app, file)) : new Map<Direction, string[]>();
}

/** Thumbnail for a card: the note's own drawing if it is an Excalidraw file, else its first image or embedded drawing. */
async function imageSrc(app: App, file: TFile): Promise<string | undefined> {
    if (file.extension !== "md") return undefined;
    if (isDrawing(app, file)) return drawingSrc(file);
    for (const ref of embedRefs(await readText(app, file))) {
        // shortcut: relative markdown image paths are not resolved; only http(s) URLs and wiki embeds.
        if (ref.kind === "url") {
            if (/^https?:\/\//.test(ref.target)) return ref.target;
            continue;
        }
        const target = app.metadataCache.getFirstLinkpathDest(ref.target, file.path);
        if (!target) continue;
        if (IMAGE_EXT.test(target.name)) return app.vault.getResourcePath(target);
        if (target.extension === "md" && isDrawing(app, target)) return drawingSrc(target);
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

async function drawingSrc(file: TFile): Promise<string | undefined> {
    const key = `${file.path}:${file.stat.mtime}`;
    const cached = drawingCache.get(key);
    if (cached) return cached;
    const global = excalidrawAPI();
    if (!global) return undefined;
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
    }
}

type Box = { l: number; r: number; t: number; b: number; cx: number; cy: number };

/**
 * Excalidraw-style sketch: hand-drawn curves from the center card to every other card (behind the cards),
 * and wobbly outlines around cards and groups (above them). Jitter is seeded per note so redraws don't shimmer.
 */
function drawSketch(links: SVGSVGElement, outlines: SVGSVGElement, grid: HTMLElement, centerCard: HTMLElement) {
    links.empty();
    outlines.empty();
    const defs = links.createSvg("defs");
    for (const area of Object.keys(ARROW_END)) {
        const marker = defs.createSvg("marker", {
            attr: { id: `compass-arrow-${area}`, viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "12", markerHeight: "12", markerUnits: "userSpaceOnUse", orient: "auto-start-reverse" },
        });
        marker.createSvg("path", { cls: ["compass-arrow", `compass-link-${area}`], attr: { d: "M 1 1 L 9 5 L 1 9" } });
    }
    const g = grid.getBoundingClientRect();
    const k = g.width / grid.offsetWidth || 1; // undo the pan/zoom scale: the SVGs live inside the transformed grid
    for (const svg of [links, outlines]) {
        svg.setAttribute("width", String(grid.scrollWidth));
        svg.setAttribute("height", String(grid.scrollHeight));
    }
    const box = (el: HTMLElement): Box => {
        const r = el.getBoundingClientRect();
        const l = (r.left - g.left) / k, t = (r.top - g.top) / k, w = r.width / k, h = r.height / k;
        return { l, r: l + w, t, b: t + h, cx: l + w / 2, cy: t + h / 2 };
    };

    grid.querySelectorAll<HTMLElement>(".compass-area:not(.compass-center)").forEach((el) => {
        const b = box(el);
        outlines.createSvg("path", { cls: "compass-sketch-group", attr: { d: roughRect(rng(hash(el.className)), b, 1) } });
    });
    grid.querySelectorAll<HTMLElement>(".compass-card").forEach((el) => {
        const cls = el.hasClass("is-center") ? "compass-sketch-center" : "compass-sketch-card";
        outlines.createSvg("path", { cls, attr: { d: roughRect(rng(hash(el.dataset.path ?? "")), box(el), 2) } });
    });

    const c = box(centerCard);
    grid.querySelectorAll<HTMLElement>(".compass-card:not(.is-center)").forEach((el) => {
        const area = el.dataset.area!;
        const t = box(el);
        let p: number[];
        if (area === "west" || area === "east") {
            const [x1, x2] = area === "west" ? [c.l, t.r] : [c.r, t.l];
            const mx = (x1 + x2) / 2;
            p = [x1, c.cy, mx, c.cy, mx, t.cy, x2, t.cy];
        } else {
            const [y1, y2] = area === "south" ? [c.b, t.t] : [c.t, t.b];
            const my = (y1 + y2) / 2;
            p = [c.cx, y1, c.cx, my, t.cx, my, t.cx, y2];
        }
        const attr: Record<string, string> = { d: roughCurve(rng(hash(el.dataset.path ?? "")), p) };
        if (ARROW_END[area]) attr[ARROW_END[area]] = `url(#compass-arrow-${area})`;
        links.createSvg("path", { cls: ["compass-link", `compass-link-${area}`], attr });
    });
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
