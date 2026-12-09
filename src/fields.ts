export const DIRECTIONS = ["北", "南", "西", "東", "対", "類"] as const;
export type Direction = (typeof DIRECTIONS)[number];

/** The relation a note gets when another note's field points at it. */
export const INVERSE: Record<Direction, Direction> = { 北: "南", 南: "北", 西: "東", 東: "西", 対: "対", 類: "類" };

// Dataview inline field forms: a whole line (`北:: [[X]]`, optionally a list item),
// or mid-sentence in parentheses / brackets (`(北::[[X]])`, `[北:: [[X]]]`), whose value may contain [[links]].
const FIELD_LINE = /^[ \t]*(?:[-*][ \t]+)?(北|南|西|東|対|類)::(.*)$/gm;
const FIELD_INLINE = /[([](北|南|西|東|対|類)::((?:\[\[[^\]]*\]\]|[^\])\n])*)[)\]]/g;
// 情報:: (source) uses the same forms but is kept apart from the directions, so refiling a direction never touches it.
const INFO_LINE = /^[ \t]*(?:[-*][ \t]+)?(情報)::(.*)$/gm;
const INFO_INLINE = /[([](情報)::((?:\[\[[^\]]*\]\]|[^\])\n])*)[)\]]/g;
const ANY_INLINE = /[([](北|南|西|東|対|類|情報)::((?:\[\[[^\]]*\]\]|[^\])\n])*)[)\]]/g;
const WIKILINK = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
// A markdown link to a web page ([title](https://…)) or a bare / <angle-bracketed> URL.
const WEBLINK = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)|<?(https?:\/\/[^\s)>,，]+)>?/g;

const CODE = /(`{3,}|~{3,})[\s\S]*?\1|`[^`\n]*`/g;

/** Blank out code blocks and inline code (keeping line breaks), so field examples written as code aren't read. */
const maskCode = (text: string) => text.replace(CODE, (m) => m.replace(/[^\n]/g, " "));

const wikiTargets = (value: string) => [...value.matchAll(WIKILINK)].map((l) => l[1].trim());

/** What `extract` finds in each field's value (by default wikilink targets), per field name, in the order they appear. */
function parseFields<T = string>(source: string, line: RegExp, inline: RegExp, extract = wikiTargets as (value: string) => T[]): Map<string, T[]> {
    const text = maskCode(source);
    const out = new Map<string, T[]>();
    const matches = [...text.matchAll(line), ...text.matchAll(inline)].sort((a, b) => a.index! - b.index!);
    for (const m of matches) {
        // A whole-line field may itself contain an inline field; those links belong to the inline one.
        const value = "([".includes(m[0][0]) ? m[2] : m[2].replace(ANY_INLINE, "");
        const targets = extract(value);
        out.set(m[1], [...(out.get(m[1]) ?? []), ...targets]);
    }
    return out;
}

/** Wikilink targets per direction, in the order they appear. */
export function parseDirectionFields(text: string): Map<Direction, string[]> {
    return parseFields(text, FIELD_LINE, FIELD_INLINE) as Map<Direction, string[]>;
}

/** Wikilink targets of `情報::` (source) fields, in the order they appear. */
export function parseInfoLinks(text: string): string[] {
    return parseFields(text, INFO_LINE, INFO_INLINE).get("情報") ?? [];
}

export type WebLink = { url: string; title: string };

/** Web pages named in `情報::` fields: markdown links keep their text as the title, bare URLs get an empty one. */
export function parseInfoUrls(text: string): WebLink[] {
    const links = (value: string) => [...value.matchAll(WEBLINK)].map((m) => ({ url: m[2] ?? m[3], title: (m[1] ?? "").trim() }));
    return parseFields(text, INFO_LINE, INFO_INLINE, links).get("情報") ?? [];
}

export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;
const EMBED = /!\[\[([^\]|#]+)[^\]]*\]\]|!\[[^\]]*\]\(\s*<?([^)\s>]+)>?[^)]*\)/g;

export type EmbedRef = { kind: "wiki" | "url"; target: string };

/** Every embed in a note, in order: wiki embeds (`![[x]]`, any file type) and markdown image URLs. */
export function embedRefs(text: string): EmbedRef[] {
    return [...text.matchAll(EMBED)].map((m) => (m[1] !== undefined ? { kind: "wiki", target: m[1].trim() } : { kind: "url", target: m[2] }));
}

export type LinkTest = (linkpath: string) => boolean;
type Refiled = { text: string; found: boolean };
const SEP_BEFORE = /[ \t]*[,，、][ \t]*$/;
const SEP_AFTER = /^[ \t]*[,，、][ \t]*/;

/**
 * Re-file every direction-field link to the target under `dir`, or with `dir` null drop the relation (LF text only).
 * Inline fields change their direction in place, or unwrap to the bare link so the sentence keeps it.
 * A link in a whole-line field leaves that line (an emptied field stays as `北::`) and joins `dir`'s line.
 * `found` says whether any field pointed at the target, including one already filed under `dir`.
 */
export function refileLink(text: string, isTarget: LinkTest, dir: Direction | null): Refiled {
    let found = false;
    let moved: string | undefined;
    const hits = (value: string) => [...value.matchAll(WIKILINK)].filter((l) => isTarget(l[1].trim()));

    text = text.replace(FIELD_LINE, (m, d: Direction, value: string) => {
        // Links inside an inline field on this line are handled below; mask them so only the line's own links count.
        const own = hits(value.replace(FIELD_INLINE, (x) => " ".repeat(x.length)));
        if (!own.length) return m;
        found = true;
        if (d === dir) return m;
        moved ??= own[0][0];
        for (const l of own.reverse()) {
            const s = l.index!, e = s + l[0].length;
            const before = value.slice(0, s).match(SEP_BEFORE)?.[0].length ?? 0;
            const after = before ? 0 : (value.slice(e).match(SEP_AFTER)?.[0].length ?? 0);
            value = value.slice(0, s - before) + value.slice(e + after);
        }
        return `${m.slice(0, m.indexOf(`${d}::`))}${d}::${value.trimEnd()}`;
    });

    // shortcut: an inline field holding several links moves as a whole; none in the vault had more than one (2026-12).
    text = text.replace(FIELD_INLINE, (m, d: Direction, value: string) => {
        if (!hits(value).length) return m;
        found = true;
        if (d === dir) return m;
        return dir ? `${m[0]}${dir}::${value}${m[m.length - 1]}` : value.trim();
    });

    return { text: dir && moved ? addLink(text, dir, moved) : text, found };
}

/**
 * Add `link` under `dir`: appended to the first `dir::` line, else on a new line after the last field line,
 * else in a new `---` footer at the end of the note (LF text only).
 */
export function addLink(text: string, dir: Direction, link: string): string {
    const lines = [...text.matchAll(FIELD_LINE)];
    const same = lines.find((m) => m[1] === dir);
    if (same) {
        const value = same[2].trimEnd();
        const line = value.trim() ? `${same[0].slice(0, same[0].length - same[2].length)}${value}, ${link}` : `${same[0].trimEnd()} ${link}`;
        return text.slice(0, same.index) + line + text.slice(same.index! + same[0].length);
    }
    const last = lines[lines.length - 1];
    if (last) {
        const end = last.index! + last[0].length;
        return `${text.slice(0, end)}\n${dir}:: ${link}${text.slice(end)}`;
    }
    const body = text.replace(/\s+$/, "");
    // A trailing `---` only counts as the footer rule if it isn't the frontmatter's closing line.
    const fmEnd = body.startsWith("---\n") ? body.indexOf("\n---", 3) : -1;
    const hasRule = /(^|\n)---$/.test(body) && body.length - 3 > fmEnd + 1;
    return `${body}${hasRule ? "" : `${body ? "\n\n" : ""}---`}\n${dir}:: ${link}\n`;
}
