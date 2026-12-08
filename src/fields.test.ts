import assert from "node:assert/strict";
import { firstImageRef, parseDirectionFields } from "./fields";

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

assert.deepEqual(firstImageRef("![[drawing.excalidraw]]\n![[pic 1.png|200]]"), { kind: "wiki", target: "pic 1.png" });
assert.deepEqual(firstImageRef("text ![alt](https://x.test/a.jpg \"t\") ![[b.png]]"), { kind: "url", target: "https://x.test/a.jpg" });
assert.equal(firstImageRef("no images [[link]]"), null);

console.log("fields: ok");
