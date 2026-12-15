/** `buf` cut to at most `limit` bytes, backed up to a character boundary so a multi-byte character is never split. */
export function cutUtf8(buf: Buffer, limit: number): Buffer {
  if (buf.length <= limit) return buf;
  let cut = limit;
  while (cut > 0 && ((buf[cut] ?? 0) & 0xc0) === 0x80) cut--;
  return buf.subarray(0, cut);
}

/** `buf` without a trailing incomplete UTF-8 sequence (a cut-off lead byte and its continuation bytes). */
export function trimPartialUtf8(buf: Buffer): Buffer {
  for (let i = 1; i <= Math.min(3, buf.length); i++) {
    const b = buf[buf.length - i] as number;
    if ((b & 0xc0) === 0x80) continue;
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return need > i ? buf.subarray(0, buf.length - i) : buf;
  }
  return buf;
}
