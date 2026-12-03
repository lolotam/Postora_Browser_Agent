// A ZIP reader of our own, with no tools and no libraries.
//
// An archive is never trusted. A name can point outside the folder it is
// unpacked into, a file can be a link, and a small file can expand into
// gigabytes. Every one of those is refused here, before a byte is written.
//
// The reader reads the central directory, which is the list the archive makes
// of itself, and it writes only the names that pass every check.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

// The limits of one archive.
export const MAX_ENTRIES = 2000;
export const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
export const MAX_RATIO = 100;
// A file below this size is not a bomb on its own: a short file may compress
// very well without being an attack. The whole archive is checked as well.
const RATIO_FLOOR_BYTES = 1024 * 1024;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// CRC-32 (IEEE), the checksum every ZIP entry carries.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** The name of an entry, as the archive wrote it. */
function decodeName(bytes, flags) {
  const text = flags & 0x0800 ? bytes.toString('utf8') : bytes.toString('latin1');
  return text.replace(/\0+$/, '');
}

/**
 * The name as the disk holds it: Windows does not tell the case of a name
 * apart, and two names that differ only in their letters are one name.
 */
function diskName(name) {
  return name.normalize('NFC').toLowerCase();
}

// The names a Windows folder cannot hold, with or without an extension:
// the devices of Windows, and the ports with a superscript number.
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/iu;
// The limits of a name and of a path inside the archive.
const MAX_NAME_LENGTH = 255;
const MAX_PATH_DEPTH = 32;
const MAX_PATH_LENGTH = 4096;

/**
 * A name that stays inside the folder it is unpacked into: no absolute path,
 * no drive letter, no "..", no backslash, no empty part, no control
 * character, no name of a device, and no name Windows would change.
 */
function safeName(name) {
  if (!name) throw fail('zip-unsafe', 'A file of the archive has no name.');
  if (name.includes('\\')) throw fail('zip-unsafe', 'A file of the archive has a backslash in its name.');
  if (name.includes(':')) throw fail('zip-unsafe', 'A file of the archive has a colon in its name.');
  if (/[\u0000-\u001f]/.test(name)) throw fail('zip-unsafe', 'A file of the archive has a control character in its name.');
  const directory = name.endsWith('/');
  const relative = directory ? name.slice(0, -1) : name;
  if (!relative) throw fail('zip-unsafe', 'A file of the archive has an empty name.');
  if (relative.startsWith('/')) throw fail('zip-unsafe', 'A file of the archive has an absolute name.');
  if (relative.length > MAX_PATH_LENGTH) throw fail('zip-unsafe', 'A file of the archive has a name that is too long.');
  const parts = relative.split('/');
  if (parts.length > MAX_PATH_DEPTH) throw fail('zip-unsafe', 'A file of the archive is too deep in a folder.');
  for (const part of parts) {
    if (!part) throw fail('zip-unsafe', 'A file of the archive has an empty part in its name.');
    if (part === '.' || part === '..') throw fail('zip-unsafe', 'A file of the archive points outside the folder.');
    if (part.length > MAX_NAME_LENGTH) throw fail('zip-unsafe', 'A file of the archive has a name that is too long.');
    // Windows cannot write a name that ends in a space or a dot, and two
    // names that differ only there would be one file there.
    if (/[ .]$/.test(part)) throw fail('zip-unsafe', 'A file of the archive has a name Windows cannot write.');
    // The devices of Windows cannot be files of an archive.
    if (RESERVED.test(part.split('.')[0])) throw fail('zip-unsafe', 'A file of the archive has the name of a device.');
  }
  return { name: relative, directory };
}

/** The attributes of an entry: a link or a special file is refused. */
function checkAttributes(madeBy, external) {
  const host = madeBy >> 8;
  if (host === 3 || host === 19) {
    const mode = (external >>> 16) & 0xffff;
    const type = mode & 0xf000;
    if (type === 0xa000) throw fail('zip-unsafe', 'The archive holds a link.');
    if (type !== 0 && type !== 0x8000 && type !== 0x4000) throw fail('zip-unsafe', 'The archive holds a special file.');
    return;
  }
  const attributes = external & 0xff;
  if (attributes & ~0x10) throw fail('zip-unsafe', 'The archive holds a file with unusual attributes.');
}

function findEndOfCentralDirectory(buffer) {
  const lowest = Math.max(0, buffer.length - (0xffff + 22));
  for (let offset = buffer.length - 22; offset >= lowest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  throw fail('zip-unsafe', 'The archive has no central directory.');
}

/**
 * The list of the files of the archive, every one of them checked.
 *
 * The limits are the ones a private build needs: a few thousand files, a few
 * hundred megabytes, and no file that expands a hundred times over its size.
 */
export function readEntries(buffer, { maxEntries = MAX_ENTRIES, maxTotalBytes = MAX_TOTAL_BYTES, maxRatio = MAX_RATIO } = {}) {
  if (!Buffer.isBuffer(buffer)) throw fail('zip-unsafe', 'The archive is not readable.');
  const end = findEndOfCentralDirectory(buffer);
  const count = buffer.readUInt16LE(end + 10);
  const size = buffer.readUInt32LE(end + 12);
  const offset = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw fail('zip-unsafe', 'The archive is too large for this reader.');
  if (count > maxEntries) throw fail('zip-too-many', 'The archive holds too many files.');
  if (offset + size > buffer.length) throw fail('zip-unsafe', 'The archive is cut short.');

  const entries = [];
  const files = new Set();
  const folders = new Set();
  // The folders every file is in: a name here is a folder, so no file has it.
  const parents = new Set();
  let cursor = offset;
  let totalBytes = 0;
  let totalCompressed = 0;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw fail('zip-unsafe', 'The archive is not readable.');
    }
    const madeBy = buffer.readUInt16LE(cursor + 4);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const uncompressed = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const external = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;

    if (flags & 0x0001) throw fail('zip-unsafe', 'The archive is encrypted.');
    if (method !== 0 && method !== 8) throw fail('zip-unsafe', 'The archive uses a compression this reader does not know.');
    checkAttributes(madeBy, external);
    const safe = safeName(decodeName(rawName, flags));
    // The names are compared as the disk holds them: two names that differ
    // only in their case are one file on Windows, and a file may not be a
    // folder of another file.
    const key = diskName(safe.name);
    if (safe.directory) {
      if (files.has(key)) throw fail('zip-unsafe', 'A file and a folder of the archive have the same name.');
      folders.add(key);
    } else {
      if (files.has(key)) throw fail('zip-unsafe', 'The archive holds two files with the same name.');
      if (folders.has(key)) throw fail('zip-unsafe', 'A file and a folder of the archive have the same name.');
      // The folders the file is in are folders of the archive now: a file may
      // not be one of them.
      const parts = safe.name.split('/');
      parts.pop();
      let prefix = '';
      for (const part of parts) {
        prefix = prefix ? prefix + '/' + part : part;
        const folder = diskName(prefix);
        if (files.has(folder)) throw fail('zip-unsafe', 'A file of the archive is a folder of another file.');
      }
      // And this file may not be the folder of a file that is already there.
      if (parents.has(key)) throw fail('zip-unsafe', 'A file of the archive is a folder of another file.');
      for (let index = key.indexOf('/'); index !== -1; index = key.indexOf('/', index + 1)) parents.add(key.slice(0, index));
      files.add(key);
    }
    if (uncompressed > maxTotalBytes || totalBytes + uncompressed > maxTotalBytes) {
      throw fail('zip-too-large', 'The archive is bigger than the limit.');
    }
    if (uncompressed >= RATIO_FLOOR_BYTES && uncompressed / Math.max(compressed, 1) > maxRatio) {
      throw fail('zip-bomb', 'The archive expands far beyond its size.');
    }
    totalBytes += uncompressed;
    totalCompressed += compressed;
    entries.push({
      name: safe.name,
      directory: safe.directory,
      method,
      crc,
      compressed,
      uncompressed,
      localOffset,
      flags,
    });
  }
  if (totalBytes / Math.max(totalCompressed, 1) > maxRatio) {
    throw fail('zip-bomb', 'The archive expands far beyond its size.');
  }
  return entries;
}

/** The bytes of one entry, checked against the size and the checksum. */
function readEntryData(buffer, entry) {
  const start = entry.localOffset;
  if (start + 30 > buffer.length || buffer.readUInt32LE(start) !== LOCAL_SIGNATURE) {
    throw fail('zip-unsafe', 'A file of the archive has no header.');
  }
  const nameLength = buffer.readUInt16LE(start + 26);
  const extraLength = buffer.readUInt16LE(start + 28);
  const name = buffer.subarray(start + 30, start + 30 + nameLength);
  // The name of the file itself has to be the name of the list: an archive
  // that names a file twice is not one this reader opens.
  const localName = (entry.flags & 0x0800) ? name.toString('utf8') : name.toString('latin1');
  if (localName.replace(/\0+$/, '') !== entry.name) {
    throw fail('zip-unsafe', 'A file of the archive has two names.');
  }
  const from = start + 30 + nameLength + extraLength;
  const to = from + entry.compressed;
  if (to > buffer.length) throw fail('zip-unsafe', 'A file of the archive is cut short.');
  const raw = buffer.subarray(from, to);
  let data;
  if (entry.method === 0) {
    data = Buffer.from(raw);
  } else if (entry.uncompressed === 0) {
    // An empty file has nothing to inflate.
    data = Buffer.alloc(0);
  } else {
    try {
      // The file may not grow beyond the size it says: a file that claims to
      // be small may not cost a large allocation.
      data = zlib.inflateRawSync(raw, { maxOutputLength: entry.uncompressed });
    } catch {
      throw fail('zip-unsafe', 'A file of the archive could not be unpacked.');
    }
  }
  if (data.length !== entry.uncompressed) throw fail('zip-unsafe', 'A file of the archive has another size than it says.');
  if (crc32(data) !== entry.crc) throw fail('zip-unsafe', 'A file of the archive does not match its checksum.');
  return data;
}

/**
 * Unpacks an archive into a folder. The folder is made empty first, and only
 * the names that pass every check are written.
 */
export function extractZip(buffer, destination, options = {}) {
  const entries = readEntries(buffer, options);
  const root = path.resolve(destination);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  for (const entry of entries) {
    const target = path.resolve(root, entry.name);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw fail('zip-unsafe', 'A file of the archive points outside the folder.');
    }
    if (entry.directory) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // The file is made once: a name that is already there is not overwritten.
    try {
      fs.writeFileSync(target, readEntryData(buffer, entry), { flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') throw fail('zip-unsafe', 'The archive holds two files with the same name.');
      throw fail('zip-unsafe', 'A file of the archive could not be written.');
    }
  }
  return entries;
}
