import { App, Modal, Plugin, TFile, getLinkpath } from "obsidian";
import { DIRECTIONS, Direction, INVERSE, firstImageRef, parseDirectionFields } from "./fields";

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
        const svg = grid.createSvg("svg", { cls: "compass-links" });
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
        const redraw = () => requestAnimationFrame(() => drawLinks(svg, grid, centerCard));
        this.resizeObserver = new ResizeObserver(redraw);
        this.resizeObserver.observe(grid);
        grid.querySelectorAll("img").forEach((img) => img.addEventListener("load", redraw));
    }

    private async card(parent: HTMLElement, file: TFile, isCenter: boolean, area = "center") {
        const el = parent.createDiv({ cls: `compass-card${isCenter ? " is-center" : ""}`, attr: { "data-area": area } });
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

    for (const [path, targets] of Object.entries(app.metadataCache.resolvedLinks)) {
        if (!targets[center.path]) continue;
        const src = app.vault.getFileByPath(path);
        if (!src) continue;
        for (const [dir, links] of await fieldsOf(app, src)) {
            if (links.some((l) => resolve(l, src)?.path === center.path)) add(INVERSE[dir], src);
        }
    }
    return result;
}

async function fieldsOf(app: App, file: TFile) {
    return file.extension === "md" ? parseDirectionFields(await app.vault.cachedRead(file)) : new Map<Direction, string[]>();
}

async function imageSrc(app: App, file: TFile): Promise<string | undefined> {
    if (file.extension !== "md") return undefined;
    const ref = firstImageRef(await app.vault.cachedRead(file));
    if (!ref) return undefined;
    // shortcut: relative markdown image paths are not resolved; only http(s) URLs and wiki embeds.
    if (ref.kind === "url") return /^https?:\/\//.test(ref.target) ? ref.target : undefined;
    const img = app.metadataCache.getFirstLinkpathDest(ref.target, file.path);
    return img ? app.vault.getResourcePath(img) : undefined;
}

/** Curves from the center card to every other card, leaving the side that faces it. */
function drawLinks(svg: SVGSVGElement, grid: HTMLElement, centerCard: HTMLElement) {
    svg.empty();
    const defs = svg.createSvg("defs");
    for (const area of Object.keys(ARROW_END)) {
        const marker = defs.createSvg("marker", {
            attr: { id: `compass-arrow-${area}`, viewBox: "0 0 10 10", refX: "10", refY: "5", markerWidth: "6", markerHeight: "6", orient: "auto-start-reverse" },
        });
        marker.createSvg("path", { cls: ["compass-arrow", `compass-link-${area}`], attr: { d: "M 0 0 L 10 5 L 0 10 z" } });
    }
    const g = grid.getBoundingClientRect();
    const k = g.width / grid.offsetWidth || 1; // undo the pan/zoom scale: the SVG lives inside the transformed grid
    svg.setAttribute("width", String(grid.scrollWidth));
    svg.setAttribute("height", String(grid.scrollHeight));
    const box = (el: HTMLElement) => {
        const r = el.getBoundingClientRect();
        const l = (r.left - g.left) / k, t = (r.top - g.top) / k, w = r.width / k, h = r.height / k;
        return { l, r: l + w, t, b: t + h, cx: l + w / 2, cy: t + h / 2 };
    };
    const c = box(centerCard);
    grid.querySelectorAll<HTMLElement>(".compass-card:not(.is-center)").forEach((el) => {
        const area = el.dataset.area!;
        const t = box(el);
        let d: string;
        if (area === "west" || area === "east") {
            const [x1, x2] = area === "west" ? [c.l, t.r] : [c.r, t.l];
            const mx = (x1 + x2) / 2;
            d = `M ${x1} ${c.cy} C ${mx} ${c.cy}, ${mx} ${t.cy}, ${x2} ${t.cy}`;
        } else {
            const [y1, y2] = area === "south" ? [c.b, t.t] : [c.t, t.b];
            const my = (y1 + y2) / 2;
            d = `M ${c.cx} ${y1} C ${c.cx} ${my}, ${t.cx} ${my}, ${t.cx} ${y2}`;
        }
        const attr: Record<string, string> = { d };
        if (ARROW_END[area]) attr[ARROW_END[area]] = `url(#compass-arrow-${area})`;
        svg.createSvg("path", { cls: ["compass-link", `compass-link-${area}`], attr });
    });
}
