import assert from "node:assert/strict";
import test from "node:test";

import { assertUint32, encodeWxapkgFixture } from "./wxapkg_fixture_encoder.mjs";

test("encodes canonical deterministic package layout", () => {
	const entries = [["z.js", "z"], ["a.json", "{}"]];
	const first = encodeWxapkgFixture(entries);
	const second = encodeWxapkgFixture(entries);
	assert.deepEqual(first, second);
	assert.equal(first[0], 0xbe);
	assert.equal(first[13], 0xed);
	assert.equal(first.readUInt32BE(5) + first.readUInt32BE(9) + 14, first.length);
});

test("rejects unsafe numeric layout ranges", () => {
	assert.equal(assertUint32(0xffff_ffff, "value"), undefined);
	for (const value of [-1, 0x1_0000_0000, Number.MAX_SAFE_INTEGER + 1, 1.5, NaN]) {
		assert.throws(() => assertUint32(value, "value"), /value exceeds uint32/);
	}
});
