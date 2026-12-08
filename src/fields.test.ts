import assert from "node:assert/strict";
import { embedRefs, parseDirectionFields } from "./fields";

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

console.log("fields: ok");
