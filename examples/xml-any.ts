import assert from "node:assert/strict";
import { Option } from "effect";
import { XmlAny } from "effect-wsdl/runtime";

const b = XmlAny.namespace("urn:boxes");
const box = b("Box", { id: "1" }, [b("Lid", "blue"), b("Item", "nut"), b("Item", "bolt")]);

const [id, colour] = ["1", "blue"];
const pasted = XmlAny.xml`<x:Box xmlns:x="urn:boxes" id=${id}><x:Lid>${colour}</x:Lid>${XmlAny.children(box, b.name("Item"))}</x:Box>`;
assert.deepEqual(pasted, box);

assert.deepEqual(XmlAny.text(box, b.name("Lid")), Option.some("blue"));
assert.equal(XmlAny.children(box, b.name("Item")).length, 2);
console.log(XmlAny.toString(box));
