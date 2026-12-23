import { inflateRawSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d: Date): { time: number; date: number } {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const date = (((Math.max(1980, d.getFullYear()) - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

/** Create a simple stored (uncompressed) ZIP archive from binary files. */
export function createZipFiles(files: { path: string; data: Buffer }[]): Buffer {
  const { time, date } = dosDateTime(new Date());
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.path.replace(/\\/g, "/"), "utf8");
    const data = file.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

/** Create a simple stored (uncompressed) ZIP archive from text files. */
export function createZip(files: { path: string; content: string }[]): Buffer {
  return createZipFiles(files.map((f) => ({ path: f.path, data: Buffer.from(f.content, "utf8") })));
}

export interface SafeZipLimits {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxArchiveBytes?: number;
}

/** Check an entry name for path traversal and unsafe shapes before use. */
export function isSafeZipPath(name: string): boolean {
  if (!name || name.length > 300 || name.includes("\u0000") || name.includes("\\")) return false;
  if (name.startsWith("/") || /^[a-zA-Z]:/.test(name)) return false;
  const parts = name.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) return false;
  if (parts.some((p) => p === "." || p === ".." || p === "")) return false;
  return true;
}

/** Read a ZIP archive with strict safety limits: no traversal, no symlinks, no encryption, size caps. */
export function readZipFiles(buf: Buffer, limits: SafeZipLimits = {}): { path: string; data: Buffer }[] {
  const maxEntries = limits.maxEntries ?? 200;
  const maxEntryBytes = limits.maxEntryBytes ?? 256 * 1024;
  const maxTotalBytes = limits.maxTotalBytes ?? 2 * 1024 * 1024;
  const maxArchiveBytes = limits.maxArchiveBytes ?? 8 * 1024 * 1024;
  const fail = (msg: string): never => {
    throw new Error(msg);
  };
  if (buf.length < 22 || buf.length > maxArchiveBytes) fail("The zip file is empty or too large.");
  let eocd = -1;
  const scanStart = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= scanStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail("The file is not a valid zip archive.");
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (totalEntries > maxEntries) fail(`The zip file has too many entries (limit ${maxEntries}).`);
  if (cdOffset + cdSize > buf.length) fail("The zip archive is damaged.");
  const out: { path: string; data: Buffer }[] = [];
  let total = 0;
  let cursor = cdOffset;
  for (let n = 0; n < totalEntries; n++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) fail("The zip archive directory is damaged.");
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);
    if (flags & 0x1) fail("Encrypted zip entries are not allowed.");
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    const mode = (externalAttrs >>> 16) & 0xffff;
    const fileType = mode & 0o170000;
    const isDir = name.endsWith("/") || fileType === 0o040000;
    if (fileType === 0o120000) fail("The zip contains a symbolic link, which is not allowed.");
    cursor += 46 + nameLen + extraLen + commentLen;
    if (isDir) continue;
    if (!isSafeZipPath(name)) fail(`Unsafe path in zip: ${name.slice(0, 80)}`);
    if (method !== 0 && method !== 8) fail("The zip uses an unsupported compression method.");
    if (uncompSize > maxEntryBytes) fail(`Zip entry is too large: ${name.slice(0, 80)}`);
    total += uncompSize;
    if (total > maxTotalBytes) fail("The zip content is too large.");
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) fail("The zip entry header is damaged.");
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) fail("The zip entry data is damaged.");
    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else {
      try {
        data = inflateRawSync(raw, { maxOutputLength: maxEntryBytes });
      } catch {
        fail(`Could not unpack zip entry: ${name.slice(0, 80)}`);
        data = Buffer.alloc(0);
      }
    }
    if (data.length !== uncompSize) fail("The zip entry size does not match its header.");
    if (crc32(data) !== crc) fail("The zip entry checksum does not match.");
    out.push({ path: name, data });
  }
  return out;
}

export function readZip(buf: Buffer, limits: SafeZipLimits = {}): { path: string; content: string }[] {
  return readZipFiles(buf, limits).map((f) => ({ path: f.path, content: f.data.toString("utf8") }));
}
