const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_FILE_BYTES = 500 * 1024 * 1024; // 500 MB default limit
const MAX_CONCURRENT_TRANSFERS = 5;
const UNSAFE_NAME_RE = /[<>:"/\\|?*\x00-\x1F]/g;
const WIN_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Strips any directory components and unsafe filesystem characters from a remote filename.
 */
function sanitizeFileName(rawName) {
  if (typeof rawName !== 'string') return 'received-file';
  const normalized = rawName.replace(/\\/g, '/');
  let base = path.posix.basename(normalized);
  base = base.replace(UNSAFE_NAME_RE, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!base || base === '.' || base === '..') {
    return 'received-file';
  }
  if (WIN_RESERVED_NAME_RE.test(base)) {
    base = `_${base}`;
  }
  if (base.length > 180) {
    const ext = path.extname(base).slice(0, 24);
    const stem = base.slice(0, 180 - ext.length).replace(/[.\s]+$/g, '');
    base = `${stem || 'received-file'}${ext}`;
  }
  return base;
}

/**
 * Returns a non-existing path inside `dir`, appending ` (1)`, ` (2)`, etc. when needed
 * so incoming transfers never overwrite existing user files.
 */
function resolveUniquePath(dir, safeName) {
  const candidate = path.join(dir, safeName);
  if (!fs.existsSync(candidate)) {
    return candidate;
  }
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let i = 1; i < 10000; i++) {
    const next = path.join(dir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(next)) {
      return next;
    }
  }
  const fallback = path.join(dir, `${stem}-${crypto.randomBytes(4).toString('hex')}${ext}`);
  return fallback;
}

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return null;
}

/**
 * Streams incoming WebRTC file chunks to a safe directory (`Downloads/RemoteDesk`)
 * using temporary `.part` files and atomic rename upon completion.
 */
class FileReceiver {
  constructor({ baseDir, maxFileBytes = MAX_FILE_BYTES }) {
    this.baseDir = path.resolve(baseDir);
    this.maxFileBytes = maxFileBytes;
    /** @type {Map<string, { id: string, safeName: string, expectedSize: number, receivedBytes: number, tempPath: string, stream: fs.WriteStream }>} */
    this.active = new Map();
  }

  begin({ id, name, size }) {
    if (typeof id !== 'string' || !id || id.length > 100) {
      return { ok: false, error: 'Invalid transfer id' };
    }
    const expectedSize = Number(size);
    if (!Number.isFinite(expectedSize) || expectedSize < 0 || expectedSize > this.maxFileBytes) {
      return { ok: false, error: `File size exceeds limit (${this.maxFileBytes} bytes)` };
    }
    if (this.active.has(id)) {
      this.abort(id);
    } else if (this.active.size >= MAX_CONCURRENT_TRANSFERS) {
      return { ok: false, error: 'Too many concurrent file transfers' };
    }

    fs.mkdirSync(this.baseDir, { recursive: true });
    const safeName = sanitizeFileName(name);
    const initialFinal = resolveUniquePath(this.baseDir, safeName);
    const tempPath = `${initialFinal}.${crypto.randomBytes(4).toString('hex')}.part`;
    const stream = fs.createWriteStream(tempPath);
    // Prevent unhandled stream 'error' events if aborted before async open completes.
    stream.on('error', () => {});

    this.active.set(id, {
      id,
      safeName,
      expectedSize,
      receivedBytes: 0,
      tempPath,
      stream,
    });

    return { ok: true, id, safeName };
  }

  async writeChunk({ id, chunk }) {
    const entry = this.active.get(id);
    if (!entry) return { ok: false, error: 'Unknown transfer' };

    const buf = toBuffer(chunk);
    if (!buf) {
      this.abort(id);
      return { ok: false, error: 'Invalid chunk data' };
    }

    const nextSize = entry.receivedBytes + buf.length;
    if (nextSize > this.maxFileBytes || (entry.expectedSize > 0 && nextSize > entry.expectedSize)) {
      this.abort(id);
      return { ok: false, error: 'File exceeded expected size limit' };
    }

    try {
      const canContinue = entry.stream.write(buf);
      if (!canContinue) {
        await new Promise((resolve, reject) => {
          const onDrain = () => {
            entry.stream.removeListener('error', onErr);
            resolve();
          };
          const onErr = (err) => {
            entry.stream.removeListener('drain', onDrain);
            reject(err);
          };
          entry.stream.once('drain', onDrain);
          entry.stream.once('error', onErr);
        });
      }
      entry.receivedBytes = nextSize;
      return { ok: true, receivedBytes: entry.receivedBytes };
    } catch (err) {
      this.abort(id);
      return { ok: false, error: err?.message || 'Write failed' };
    }
  }

  async finish({ id }) {
    const entry = this.active.get(id);
    if (!entry) return { ok: false, error: 'Unknown transfer' };
    this.active.delete(id);

    try {
      await new Promise((resolve, reject) => {
        entry.stream.once('error', reject);
        entry.stream.end(() => resolve());
      });
    } catch (err) {
      safeUnlink(entry.tempPath);
      return { ok: false, error: err?.message || 'Failed to close file' };
    }

    if (entry.expectedSize > 0 && entry.receivedBytes !== entry.expectedSize) {
      safeUnlink(entry.tempPath);
      return { ok: false, error: 'Size mismatch' };
    }

    fs.mkdirSync(this.baseDir, { recursive: true });
    const finalPath = resolveUniquePath(this.baseDir, entry.safeName);
    const resolvedFinal = path.resolve(finalPath);
    if (!resolvedFinal.startsWith(this.baseDir + path.sep)) {
      safeUnlink(entry.tempPath);
      return { ok: false, error: 'Blocked unsafe destination path' };
    }

    try {
      fs.renameSync(entry.tempPath, resolvedFinal);
    } catch (err) {
      safeUnlink(entry.tempPath);
      return { ok: false, error: err?.message || 'Rename failed' };
    }

    return {
      ok: true,
      savedPath: resolvedFinal,
      fileName: path.basename(resolvedFinal),
      size: entry.receivedBytes,
    };
  }

  abort(id) {
    const entry = this.active.get(id);
    if (!entry) return false;
    this.active.delete(id);
    try {
      entry.stream.destroy();
    } catch {
      // ignore
    }
    safeUnlink(entry.tempPath);
    return true;
  }

  abortAll() {
    for (const id of Array.from(this.active.keys())) {
      this.abort(id);
    }
  }
}

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore cleanup errors
  }
}

module.exports = {
  MAX_FILE_BYTES,
  sanitizeFileName,
  resolveUniquePath,
  FileReceiver,
};
