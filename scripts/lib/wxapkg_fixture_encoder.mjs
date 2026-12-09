const HEADER_LENGTH = 14;
const UINT32_MAX = 0xffff_ffff;

export function assertUint32(value, label) {
  if (!Number.isSafeInteger(value) || value < 0 || value > UINT32_MAX) {
    throw new Error(`${label} exceeds uint32: ${value}`);
  }
}

export function encodeWxapkgFixture(files) {
  const entries = files.map(([name, content]) => ({
    name,
    nameBytes: Buffer.from(name, "utf8"),
    content: Buffer.from(content, "utf8"),
  }));
  entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

  const indexLength = entries.reduce((size, entry) => size + 12 + entry.nameBytes.length, 4);
  const bodyLength = entries.reduce((size, entry) => size + entry.content.length, 0);
  assertUint32(indexLength, "index length");
  assertUint32(bodyLength, "body length");

  const index = Buffer.alloc(indexLength);
  index.writeUInt32BE(entries.length, 0);
  let indexCursor = 4;
  let bodyOffset = HEADER_LENGTH + indexLength;
  for (const entry of entries) {
    assertUint32(entry.nameBytes.length, `name length ${entry.name}`);
    assertUint32(entry.content.length, `content length ${entry.name}`);
    assertUint32(bodyOffset, `body offset ${entry.name}`);
    index.writeUInt32BE(entry.nameBytes.length, indexCursor);
    indexCursor += 4;
    entry.nameBytes.copy(index, indexCursor);
    indexCursor += entry.nameBytes.length;
    index.writeUInt32BE(bodyOffset, indexCursor);
    indexCursor += 4;
    index.writeUInt32BE(entry.content.length, indexCursor);
    indexCursor += 4;
    bodyOffset += entry.content.length;
  }
  if (indexCursor !== index.length) {
    throw new Error(`index cursor mismatch: ${indexCursor} != ${index.length}`);
  }

  const header = Buffer.alloc(HEADER_LENGTH);
  header[0] = 0xbe;
  header.writeUInt32BE(0, 1);
  header.writeUInt32BE(indexLength, 5);
  header.writeUInt32BE(bodyLength, 9);
  header[13] = 0xed;
  return Buffer.concat([header, index, ...entries.map(entry => entry.content)]);
}
