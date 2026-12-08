export const DIRECTIONS = ["北", "南", "西", "東", "対", "類"] as const;
export type Direction = (typeof DIRECTIONS)[number];

/** The relation a note gets when another note's field points at it. */
export const INVERSE: Record<Direction, Direction> = { 北: "南", 南: "北", 西: "東", 東: "西", 対: "対", 類: "類" };

// shortcut: only line-start inline fields (`北:: [[X]]`, optionally as a list item); bracketed mid-sentence fields are ignored.
const FIELD_LINE = /^[ \t]*(?:[-*][ \t]+)?(北|南|西|東|対|類)::(.*)$/gm;
const WIKILINK = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;

/** Wikilink targets per direction, in the order they appear. */
export function parseDirectionFields(text: string): Map<Direction, string[]> {
    const out = new Map<Direction, string[]>();
    for (const m of text.matchAll(FIELD_LINE)) {
        const dir = m[1] as Direction;
        const targets = [...m[2].matchAll(WIKILINK)].map((l) => l[1].trim());
        out.set(dir, [...(out.get(dir) ?? []), ...targets]);
    }
    return out;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;
const EMBED = /!\[\[([^\]|#]+)[^\]]*\]\]|!\[[^\]]*\]\(\s*<?([^)\s>]+)>?[^)]*\)/g;

/** The first image in a note: a wiki embed of an image file, or a markdown image URL. */
export function firstImageRef(text: string): { kind: "wiki" | "url"; target: string } | null {
    for (const m of text.matchAll(EMBED)) {
        if (m[1] !== undefined) {
            if (IMAGE_EXT.test(m[1].trim())) return { kind: "wiki", target: m[1].trim() };
        } else {
            return { kind: "url", target: m[2] };
        }
    }
    return null;
}
