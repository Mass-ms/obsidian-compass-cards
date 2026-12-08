/**
 * Inline field rendering for Reading mode and Live Preview.
 *
 * Ported from the ExcaliBrain fork; only registered when Dataview is not enabled.
 * - Parenthesized `(key:: value)` → shows only the value
 * - Bracketed  `[key:: value]`  → shows key + value with styling
 */
import { Plugin, editorLivePreviewField } from "obsidian";
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { EditorState, RangeSetBuilder } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";

// ─── Shared regex ────────────────────────────────────────────
// Parenthesized field: (key:: value)
// Value may contain ) inside [[wikilinks]] or <html tags>, so we
// match those constructs explicitly before falling back to [^)\n].
const PAREN_RE = /\(([^:()\n]+?)\s*::\s*((?:\[\[.*?\]\]|<[^>]*>|[^)\n])*)\)/g;
// Rendered HTML has <a>…</a> in place of [[…]], and its text may hold ")" too, e.g. [[FastSpeech ('19)]].
const PAREN_HTML_RE = /\(([^:()\n<>]+?)\s*::\s*((?:<a\b[^>]*>.*?<\/a>|<[^>]*>|[^)\n])*)\)/g;
// Bracketed field: [key:: value]  — but NOT wikilinks [[...]]
const BRACKET_RE = /(?<!\[)\[([^:\[\]\n]+?)\s*::\s*(.*?)\](?!\])/g;

// ─── Reading mode ────────────────────────────────────────────

/**
 * Replace inline field syntax in rendered HTML.
 * Uses innerHTML string replacement (same approach as Dataview).
 */
function readingPostProcessor(el: HTMLElement): void {
  const html = el.innerHTML;
  if (!html.includes("::")) return;

  interface Replacement {
    from: number;
    to: number;
    html: string;
  }
  const replacements: Replacement[] = [];

  // Collect parenthesized matches
  PAREN_HTML_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PAREN_HTML_RE.exec(html)) !== null) {
    const key = m[1].trim();
    const value = m[2].trim();
    replacements.push({
      from: m.index,
      to: m.index + m[0].length,
      html: `<span class="compass-inline-field-standalone-value" data-field-key="${escapeAttr(key)}">${value}</span>`,
    });
  }

  // Collect bracketed matches
  BRACKET_RE.lastIndex = 0;
  while ((m = BRACKET_RE.exec(html)) !== null) {
    const key = m[1].trim();
    const value = m[2].trim();
    replacements.push({
      from: m.index,
      to: m.index + m[0].length,
      html:
        `<span class="compass-inline-field">` +
        `<span class="compass-inline-field-key">${escapeHtml(key)}</span>` +
        `<span class="compass-inline-field-value">${value}</span>` +
        `</span>`,
    });
  }

  if (replacements.length === 0) return;

  // Apply in reverse order to keep offsets valid
  let newHtml = html;
  for (const r of disjoint(replacements).reverse()) {
    newHtml = newHtml.substring(0, r.from) + r.html + newHtml.substring(r.to);
  }
  el.innerHTML = newHtml;
}

/** Sorts matches into document order and drops any that overlap an earlier one; CodeMirror needs sorted, disjoint ranges. */
function disjoint<T extends { from: number; to: number }>(items: T[]): T[] {
  let end = -1;
  return items.sort((a, b) => a.from - b.from).filter((r) => r.from >= end && ((end = r.to), true));
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ─── Live preview (CM6) ─────────────────────────────────────

interface InlineFieldRange {
  from: number;
  to: number;
  key: string;
  value: string;
  wrapping: "(" | "[";
}

/** Find all inline fields in the editor document, skipping code blocks & frontmatter. */
function findInlineFields(state: EditorState): InlineFieldRange[] {
  const results: InlineFieldRange[] = [];
  const tree = syntaxTree(state);

  for (let i = 1; i <= state.doc.lines; i++) {
    const line = state.doc.line(i);

    // Skip code blocks and frontmatter (check syntax tree node type)
    let skip = false;
    tree.iterate({
      from: line.from,
      to: line.from + 1,
      enter(node) {
        const name = node.name;
        if (
          name.includes("codeblock") ||
          name.includes("CodeBlock") ||
          name.includes("FencedCode") ||
          name.includes("hmd-frontmatter") ||
          name.includes("HyperMD-codeblock")
        ) {
          skip = true;
        }
      },
    });
    if (skip) continue;

    const text = line.text;

    // Parenthesized
    PAREN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PAREN_RE.exec(text)) !== null) {
      results.push({
        from: line.from + m.index,
        to: line.from + m.index + m[0].length,
        key: m[1].trim(),
        value: m[2].trim(),
        wrapping: "(",
      });
    }

    // Bracketed (non-wikilink)
    BRACKET_RE.lastIndex = 0;
    while ((m = BRACKET_RE.exec(text)) !== null) {
      results.push({
        from: line.from + m.index,
        to: line.from + m.index + m[0].length,
        key: m[1].trim(),
        value: m[2].trim(),
        wrapping: "[",
      });
    }
  }
  return disjoint(results);
}

/** Check if any cursor selection overlaps the given range. */
function selectionOverlaps(
  state: EditorState,
  from: number,
  to: number,
): boolean {
  for (const range of state.selection.ranges) {
    if (range.to >= from && range.from <= to) return true;
  }
  return false;
}

/** Parse raw value text, converting [[wikilinks]] to clickable <a> elements. */
function renderValueWithLinks(container: HTMLElement, value: string): void {
  const linkRe = /\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = linkRe.exec(value)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(
        document.createTextNode(value.substring(lastIndex, match.index)),
      );
    }

    const target = match[1].trim();
    const alias = match[2]?.trim() || target.split("/").pop() || target;

    const a = document.createElement("a");
    a.className = "internal-link";
    a.dataset.href = target;
    a.href = target;
    a.textContent = alias;
    container.appendChild(a);

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex === 0) {
    container.textContent = value;
  } else if (lastIndex < value.length) {
    container.appendChild(
      document.createTextNode(value.substring(lastIndex)),
    );
  }
}

/** Widget that renders the visible replacement for an inline field. */
class InlineFieldWidget extends WidgetType {
  constructor(
    private key: string,
    private value: string,
    private wrapping: "(" | "[",
  ) {
    super();
  }

  eq(other: InlineFieldWidget): boolean {
    return (
      this.key === other.key &&
      this.value === other.value &&
      this.wrapping === other.wrapping
    );
  }

  toDOM(): HTMLElement {
    const container = document.createElement("span");

    if (this.wrapping === "(") {
      // Parenthesized: show only value with clickable links
      container.className = "compass-inline-field-standalone-value";
      container.dataset.fieldKey = this.key;
      renderValueWithLinks(container, this.value);
    } else {
      // Bracketed: show key + value with clickable links
      container.className = "compass-inline-field";

      const keyEl = document.createElement("span");
      keyEl.className = "compass-inline-field-key";
      keyEl.textContent = this.key;
      container.appendChild(keyEl);

      const valEl = document.createElement("span");
      valEl.className = "compass-inline-field-value";
      renderValueWithLinks(valEl, this.value);
      container.appendChild(valEl);
    }

    return container;
  }
}

/** Build decorations for visible inline fields (skip when cursor is inside). */
function buildDecorations(view: EditorView): DecorationSet {
  // Only apply in live preview mode, not source mode
  if (!view.state.field(editorLivePreviewField, false)) return Decoration.none;

  const fields = findInlineFields(view.state);
  const builder = new RangeSetBuilder<Decoration>();

  // Decorations must be added in document order
  for (const f of fields) {
    // Only process visible ranges
    const visible = view.visibleRanges.some(
      (r) => f.from < r.to && f.to > r.from,
    );
    if (!visible) continue;

    // Show raw text when cursor is inside
    if (selectionOverlaps(view.state, f.from, f.to)) continue;

    builder.add(
      f.from,
      f.to,
      Decoration.replace({
        widget: new InlineFieldWidget(f.key, f.value, f.wrapping),
      }),
    );
  }
  return builder.finish();
}

const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildDecorations(view);
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.selectionSet
      ) {
        this.decorations = buildDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  },
);

// ─── Registration ────────────────────────────────────────────

/**
 * Register inline field rendering (reading mode + live preview).
 * Call this only when Dataview is not active.
 */
export function registerInlineFieldRendering(plugin: Plugin): void {
  // Reading mode
  plugin.registerMarkdownPostProcessor(readingPostProcessor);

  // Live preview (CM6)
  plugin.registerEditorExtension(livePreviewPlugin);
}
