const pdfHeader = "%PDF-";

export function repairEscapedNewlinePdf(data: ArrayBuffer): ArrayBuffer {
  const bytes = new Uint8Array(data);
  if (bytes.byteLength === 0 || bytes.byteLength > 64 * 1024) {
    return data;
  }
  if (
    !hasPrefix(bytes, pdfHeader) ||
    bytes.includes(0x0a) ||
    bytes.includes(0x0d)
  ) {
    return data;
  }

  const repaired = new Uint8Array(bytes.byteLength);
  let written = 0;
  for (let index = 0; index < bytes.byteLength; index += 1) {
    if (
      bytes[index] === 0x5c &&
      index + 1 < bytes.byteLength &&
      bytes[index + 1] === 0x6e
    ) {
      repaired[written++] = 0x0a;
      index += 1;
    } else {
      repaired[written++] = bytes[index]!;
    }
  }
  return written === bytes.byteLength
    ? data
    : repaired.buffer.slice(0, written);
}

function hasPrefix(bytes: Uint8Array, prefix: string) {
  if (bytes.byteLength < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix.charCodeAt(index)) return false;
  }
  return true;
}
