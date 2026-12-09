import assert from "node:assert/strict";
import { addLink, embedRefs, parseDirectionFields, parseInfoLinks, parseInfoUrls, refileLink } from "./fields";

const note = `本文 [[本文中のリンク]]
---
北:: [[記数法]]
西:: [[A]], [[B|別名]]
- 類:: [[C#見出し]]
北:: [[二つ目の北]]
候補:: [[無視される]]
`;
const f = parseDirectionFields(note);
assert.deepEqual(f.get("北"), ["記数法", "二つ目の北"]);
assert.deepEqual(f.get("西"), ["A", "B"]);
assert.deepEqual(f.get("類"), ["C"]);
assert.equal(f.has("南"), false);

const inline = parseDirectionFields(
    "勾配の推移を実現する(北::[[Optimizer]])．(北:: [[Adam ('14)]]) と [東:: [[AdamW|W]], [[Lion]]] を参照\n" +
    "西:: [[前提]] (類::[[似たもの]])\n" +
    "(北:: 閉じていない\n(対::[[X]])",
);
assert.deepEqual(inline.get("北"), ["Optimizer", "Adam ('14)"]);
assert.deepEqual(inline.get("東"), ["AdamW", "Lion"]);
assert.deepEqual(inline.get("西"), ["前提"]);
assert.deepEqual(inline.get("類"), ["似たもの"]);
assert.deepEqual(inline.get("対"), ["X"]);

assert.deepEqual(embedRefs("![[drawing.excalidraw]]\n![[pic 1.png|200]]"), [
    { kind: "wiki", target: "drawing.excalidraw" },
    { kind: "wiki", target: "pic 1.png" },
]);
assert.deepEqual(embedRefs("text ![alt](https://x.test/a.jpg \"t\") ![[b.png]]"), [
    { kind: "url", target: "https://x.test/a.jpg" },
    { kind: "wiki", target: "b.png" },
]);
assert.deepEqual(embedRefs("no images [[link]]"), []);

const isX = (lp: string) => lp === "X";
const footer = "本文\n\n---\n北:: [[A]], [[X]]\n東:: [[B]]\n";
// Line field: X leaves 北 and joins 東; the other links stay.
assert.deepEqual(refileLink(footer, isX, "東"), { text: "本文\n\n---\n北:: [[A]]\n東:: [[B]], [[X]]\n", found: true });
assert.deepEqual(refileLink("---\n北:: [[X|別名]], [[A]]\n", isX, "南"), { text: "---\n北:: [[A]]\n南:: [[X|別名]]\n", found: true });
assert.deepEqual(refileLink("---\n- 北:: [[X]]\n", isX, null), { text: "---\n- 北::\n", found: true });
assert.deepEqual(refileLink(footer, isX, "北"), { text: footer, found: true });
assert.deepEqual(refileLink(footer, (lp) => lp === "Y", "北"), { text: footer, found: false });
// Inline field: direction changes in place, or unwraps to the bare link.
assert.deepEqual(refileLink("前(北::[[X]])後", isX, "類"), { text: "前(類::[[X]])後", found: true });
assert.deepEqual(refileLink("前(北:: [[X]])後", isX, null), { text: "前[[X]]後", found: true });
// An inline field on a line field's line belongs to the inline field only.
assert.equal(refileLink("西:: [[A]] (類::[[X]])\n", isX, null).text, "西:: [[A]] [[X]]\n");
// addLink: existing line, empty line, after the last field, new footer (not the frontmatter's closing rule).
assert.equal(addLink("---\n東:: [[B]]\n", "東", "[[X]]"), "---\n東:: [[B]], [[X]]\n");
assert.equal(addLink("---\n東::\n北:: [[A]]\n", "東", "[[X]]"), "---\n東:: [[X]]\n北:: [[A]]\n");
assert.equal(addLink("---\n北:: [[A]]\n", "対", "[[X]]"), "---\n北:: [[A]]\n対:: [[X]]\n");
assert.equal(addLink("本文\n", "対", "[[X]]"), "本文\n\n---\n対:: [[X]]\n");
assert.equal(addLink("本文\n\n---\n", "対", "[[X]]"), "本文\n\n---\n対:: [[X]]\n");
assert.equal(addLink("---\ntags: a\n---\n", "対", "[[X]]"), "---\ntags: a\n---\n\n---\n対:: [[X]]\n");

// 情報:: is read separately: its links don't leak into the directions, nor an inline direction's into it.
const info = "本文(情報::[[記事A]])．\n---\n情報:: [[本B|別名]], https://x.test (北::[[親]])\n北:: [[親2]]\n";
assert.deepEqual(parseInfoLinks(info), ["記事A", "本B"]);
assert.deepEqual(parseDirectionFields(info).get("北"), ["親", "親2"]);
assert.equal(parseDirectionFields(info).size, 1);
assert.deepEqual(parseInfoUrls(info), [{ url: "https://x.test", title: "" }]);
// shortcut: a URL with its own parentheses is cut at the first ")"; fine for the sources in this vault.
assert.deepEqual(parseInfoUrls("---\n情報:: [How to (Ahrens)](https://a.test/p_(x)), <https://b.test/q>\n本文 https://c.test\n"), [
    { url: "https://a.test/p_(x", title: "How to (Ahrens)" },
    { url: "https://b.test/q", title: "" },
]);

// Fields written as code examples are not fields.
const code = "例：`(北::[[A]])` と\n```\n北:: [[B]]\n```\n北:: [[本物]]\n";
assert.deepEqual(parseDirectionFields(code).get("北"), ["本物"]);

console.log("fields: ok");
