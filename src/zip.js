// Streams a ZIP of files without holding them in memory.
// Files are stored as they are (photos and videos are already compressed), so the size is known up front
// and the browser can show real progress. Each file's checksum is worked out while it streams, then written
// just after it (a "data descriptor"). ZIP64 records are added only when the archive passes 4 GB.

const T = new Uint32Array(8 * 256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  T[n] = c >>> 0;
}
for (let n = 0; n < 256; n++) {
  let c = T[n];
  for (let s = 1; s < 8; s++) { c = T[c & 0xff] ^ (c >>> 8); T[s * 256 + n] = c >>> 0; }
}

export function crc32(crc, buf) {
  crc = ~crc;
  let i = 0;
  const len = buf.length;
  for (; i + 8 <= len; i += 8) {
    const a = (buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24)) ^ crc;
    crc = T[1792 + (a & 0xff)] ^ T[1536 + ((a >>> 8) & 0xff)] ^ T[1280 + ((a >>> 16) & 0xff)] ^ T[1024 + (a >>> 24)]
        ^ T[768 + buf[i + 4]] ^ T[512 + buf[i + 5]] ^ T[256 + buf[i + 6]] ^ T[buf[i + 7]];
  }
  for (; i < len; i++) crc = T[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

const MAX32 = 0xffffffff;
const enc = new TextEncoder();

// DOS date and time, in Singapore time so files sort by when they were shared
function dosTime(date) {
  const d = new Date((date instanceof Date ? date : new Date()).getTime() + 8 * 3600 * 1000);
  const y = Math.max(1980, d.getUTCFullYear());
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

function u64(view, at, n) {
  view.setUint32(at, n % 0x100000000, true);
  view.setUint32(at + 4, Math.floor(n / 0x100000000), true);
}

/**
 * entries: [{ name, size, mtime: Date, open: () => Promise<ReadableStream|Uint8Array> }]
 * Every size must be exact and under 4 GB. Returns { length, write(writable) }.
 */
export function planZip(entries, { forceZip64 = false } = {}) {
  let offset = 0;
  const items = entries.map((e) => {
    const name = enc.encode(e.name);
    const item = { ...e, nameBytes: name, offset, ...dosTime(e.mtime) };
    if (e.size > MAX32) throw new Error('A single file over 4 GB cannot be zipped here');
    offset += 30 + name.length + e.size + 16;
    return item;
  });
  const cdStart = offset;
  let cdSize = 0;
  for (const it of items) {
    it.offset64 = forceZip64 || it.offset >= MAX32;
    cdSize += 46 + it.nameBytes.length + (it.offset64 ? 12 : 0);
  }
  const zip64 = forceZip64 || items.length > 0xffff || cdStart >= MAX32 || cdSize >= MAX32 || cdStart + cdSize >= MAX32;
  const length = cdStart + cdSize + (zip64 ? 56 + 20 : 0) + 22;

  async function write(writable) {
    const w = writable.getWriter();
    try {
      for (const it of items) {
        const lh = new Uint8Array(30 + it.nameBytes.length);
        const v = new DataView(lh.buffer);
        v.setUint32(0, 0x04034b50, true);
        v.setUint16(4, 20, true);
        v.setUint16(6, 0x0808, true);     // sizes follow the data; names are UTF-8
        v.setUint16(8, 0, true);          // stored
        v.setUint16(10, it.time, true);
        v.setUint16(12, it.date, true);
        v.setUint16(26, it.nameBytes.length, true);
        lh.set(it.nameBytes, 30);
        await w.write(lh);

        let crc = 0, n = 0;
        const src = await it.open();
        if (src instanceof Uint8Array) {
          crc = crc32(0, src); n = src.length;
          await w.write(src);
        } else {
          const r = src.getReader();
          for (;;) {
            const { value, done } = await r.read();
            if (done) break;
            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
            crc = crc32(crc, chunk); n += chunk.length;
            await w.write(chunk);
          }
        }
        if (n !== it.size) throw new Error(`${it.name}: expected ${it.size} bytes, got ${n}`);
        it.crc = crc;

        const dd = new Uint8Array(16);
        const dv = new DataView(dd.buffer);
        dv.setUint32(0, 0x08074b50, true);
        dv.setUint32(4, crc, true);
        dv.setUint32(8, it.size, true);
        dv.setUint32(12, it.size, true);
        await w.write(dd);
      }

      const cd = new Uint8Array(cdSize);
      const cv = new DataView(cd.buffer);
      let p = 0;
      for (const it of items) {
        cv.setUint32(p, 0x02014b50, true);
        cv.setUint16(p + 4, 45, true);
        cv.setUint16(p + 6, it.offset64 ? 45 : 20, true);
        cv.setUint16(p + 8, 0x0808, true);
        cv.setUint16(p + 10, 0, true);
        cv.setUint16(p + 12, it.time, true);
        cv.setUint16(p + 14, it.date, true);
        cv.setUint32(p + 16, it.crc, true);
        cv.setUint32(p + 20, it.size, true);
        cv.setUint32(p + 24, it.size, true);
        cv.setUint16(p + 28, it.nameBytes.length, true);
        cv.setUint16(p + 30, it.offset64 ? 12 : 0, true);
        cv.setUint32(p + 42, it.offset64 ? MAX32 : it.offset, true);
        cd.set(it.nameBytes, p + 46);
        p += 46 + it.nameBytes.length;
        if (it.offset64) {
          cv.setUint16(p, 0x0001, true);
          cv.setUint16(p + 2, 8, true);
          u64(cv, p + 4, it.offset);
          p += 12;
        }
      }
      await w.write(cd);

      const end = new Uint8Array((zip64 ? 56 + 20 : 0) + 22);
      const ev = new DataView(end.buffer);
      let q = 0;
      if (zip64) {
        ev.setUint32(0, 0x06064b50, true);
        u64(ev, 4, 44);
        ev.setUint16(12, 45, true);
        ev.setUint16(14, 45, true);
        u64(ev, 24, items.length);
        u64(ev, 32, items.length);
        u64(ev, 40, cdSize);
        u64(ev, 48, cdStart);
        ev.setUint32(56, 0x07064b50, true);
        u64(ev, 64, cdStart + cdSize);
        ev.setUint32(72, 1, true);
        q = 76;
      }
      ev.setUint32(q, 0x06054b50, true);
      ev.setUint16(q + 8, Math.min(items.length, 0xffff), true);
      ev.setUint16(q + 10, Math.min(items.length, 0xffff), true);
      ev.setUint32(q + 12, zip64 ? Math.min(cdSize, MAX32) : cdSize, true);
      ev.setUint32(q + 16, zip64 ? MAX32 : cdStart, true);
      await w.write(end);
      await w.close();
    } catch (err) {
      console.error('zip failed:', err?.message || err);
      try { await w.abort(err); } catch {}
    }
  }

  return { length, write };
}
