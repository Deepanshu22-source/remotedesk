const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FileReceiver, sanitizeFileName } = require('../src/main/fileReceiver');

const tempDirs = [];
function makeTempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'remotedesk-fr-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('FileReceiver safety & streaming', () => {
  it('sanitizes path traversal attempts and reserved filename characters', () => {
    assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeFileName('..\\..\\Windows\\win.ini'), 'win.ini');
    assert.equal(sanitizeFileName('my:bad*file?"name<.txt'), 'my_bad_file__name_.txt');
    assert.equal(sanitizeFileName('...'), 'received-file');
    assert.equal(sanitizeFileName(''), 'received-file');
  });

  it('streams multi-chunk binary files accurately and removes .part temp file', async () => {
    const dir = makeTempDir();
    const rx = new FileReceiver({ baseDir: dir });

    const partA = Buffer.from('Hello, ');
    const partB = Buffer.from([0x00, 0x01, 0x02, 0xff]);
    const partC = Buffer.from(' RemoteDesk!');
    const expected = Buffer.concat([partA, partB, partC]);

    assert.equal(rx.begin({ id: 't1', name: 'sample.bin', size: expected.length }).ok, true);
    assert.equal((await rx.writeChunk({ id: 't1', chunk: partA })).ok, true);
    assert.equal((await rx.writeChunk({ id: 't1', chunk: partB.buffer.slice(partB.byteOffset, partB.byteOffset + partB.byteLength) })).ok, true);
    assert.equal((await rx.writeChunk({ id: 't1', chunk: new Uint8Array(partC) })).ok, true);

    const done = await rx.finish({ id: 't1' });
    assert.equal(done.ok, true);
    assert.equal(done.fileName, 'sample.bin');
    assert.equal(done.size, expected.length);
    assert.deepEqual(fs.readFileSync(done.savedPath), expected);
    assert.deepEqual(fs.readdirSync(dir), ['sample.bin']);
  });

  it('deduplicates duplicate filenames instead of overwriting existing files', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'doc.txt'), 'original');

    const rx = new FileReceiver({ baseDir: dir });
    const data = Buffer.from('updated');
    rx.begin({ id: 't2', name: 'doc.txt', size: data.length });
    await rx.writeChunk({ id: 't2', chunk: data });
    const done = await rx.finish({ id: 't2' });

    assert.equal(done.ok, true);
    assert.equal(done.fileName, 'doc (1).txt');
    assert.equal(fs.readFileSync(path.join(dir, 'doc.txt'), 'utf8'), 'original');
    assert.equal(fs.readFileSync(done.savedPath, 'utf8'), 'updated');
  });

  it('enforces maxFileBytes and cleans up .part files on overflow or abort', async () => {
    const dir = makeTempDir();
    const rx = new FileReceiver({ baseDir: dir, maxFileBytes: 10 });

    assert.equal(rx.begin({ id: 'too-big', name: 'big.bin', size: 11 }).ok, false);

    assert.equal(rx.begin({ id: 'ovf', name: 'ovf.bin', size: 10 }).ok, true);
    assert.equal((await rx.writeChunk({ id: 'ovf', chunk: Buffer.alloc(6) })).ok, true);
    assert.equal((await rx.writeChunk({ id: 'ovf', chunk: Buffer.alloc(6) })).ok, false);

    assert.equal(rx.begin({ id: 'ab', name: 'ab.bin', size: 5 }).ok, true);
    await rx.writeChunk({ id: 'ab', chunk: Buffer.from('hi') });
    assert.equal(rx.abort('ab'), true);

    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('prefixes Windows reserved device names and limits concurrent transfers', () => {
    assert.equal(sanitizeFileName('CON.txt'), '_CON.txt');
    assert.equal(sanitizeFileName('NUL'), '_NUL');
    assert.equal(sanitizeFileName('COM1.log'), '_COM1.log');

    const dir = makeTempDir();
    const rx = new FileReceiver({ baseDir: dir });
    for (let i = 1; i <= 5; i++) {
      assert.equal(rx.begin({ id: `c${i}`, name: `f${i}.bin`, size: 4 }).ok, true);
    }
    const sixth = rx.begin({ id: 'c6', name: 'f6.bin', size: 4 });
    assert.equal(sixth.ok, false);
    assert.match(sixth.error, /Too many concurrent/i);
    rx.abortAll();
  });
});
