// The part of CBOR (RFC 8949) that App Attest objects use: integers, byte and text strings, arrays and maps, all of
// definite length. Anything else (indefinite lengths, tags, floats, simple values) is refused, as is input that claims
// more than it holds: it comes from an unauthenticated client.

const MAX_DEPTH = 8;

const fail = () => {
  throw new Error('invalid CBOR');
};

function readHead(data, offset) {
  if (offset >= data.length) fail();
  const major = data[offset] >> 5;
  const info = data[offset] & 0x1f;
  if (info < 24) return { major, value: info, next: offset + 1 };
  if (info > 27) fail();
  const size = 1 << (info - 24);
  const next = offset + 1 + size;
  if (next > data.length) fail();
  let value = 0;
  for (let i = offset + 1; i < next; i += 1) value = value * 256 + data[i];
  if (!Number.isSafeInteger(value)) fail();
  return { major, value, next };
}

function readItem(data, offset, depth) {
  if (depth > MAX_DEPTH) fail();
  const { major, value, next } = readHead(data, offset);
  if (major === 0) return [value, next];
  if (major === 1) return [-1 - value, next];
  if (major === 2 || major === 3) {
    const end = next + value;
    if (end > data.length) fail();
    const bytes = data.subarray(next, end);
    return [major === 2 ? bytes : bytes.toString('utf8'), end];
  }
  if (major === 4) {
    const items = [];
    let at = next;
    // Each entry takes at least one byte, so a count beyond the input fails before it costs anything.
    for (let i = 0; i < value; i += 1) {
      const [item, end] = readItem(data, at, depth + 1);
      items.push(item);
      at = end;
    }
    return [items, at];
  }
  if (major === 5) {
    const map = new Map();
    let at = next;
    for (let i = 0; i < value; i += 1) {
      const [key, keyEnd] = readItem(data, at, depth + 1);
      if ((typeof key !== 'string' && typeof key !== 'number') || map.has(key)) fail();
      const [item, end] = readItem(data, keyEnd, depth + 1);
      map.set(key, item);
      at = end;
    }
    return [map, at];
  }
  return fail();
}

/** The item starting at `offset` of the Buffer `data`, and the offset after it. Maps decode to Map. */
export const decodeCborAt = (data, offset = 0) => readItem(data, offset, 0);

/** The one item the Buffer `data` holds, with nothing after it. */
export function decodeCbor(data) {
  const [item, end] = decodeCborAt(data);
  if (end !== data.length) fail();
  return item;
}
