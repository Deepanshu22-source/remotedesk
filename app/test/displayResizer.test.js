const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { DisplayResizer, isValidMode } = require('../src/main/displayResizer');

describe('DisplayResizer safety & auto-restore', () => {
  it('validates resolution bounds strictly as integers', () => {
    assert.equal(isValidMode({ width: 1280, height: 720 }), true);
    assert.equal(isValidMode({ width: 1920, height: 1080 }), true);
    assert.equal(isValidMode({ width: 100, height: 100 }), false);
    assert.equal(isValidMode({ width: 99999, height: 1080 }), false);
    assert.equal(isValidMode({ width: 1280.5, height: 720 }), false);
    assert.equal(isValidMode({ width: '1280; rm -rf /', height: 720 }), false);
  });

  it('preserves originalMode across multiple resizes and restores it on disconnect', async () => {
    const applied = [];
    let current = { width: 1728, height: 1117, hiDpi: true };
    const backend = {
      async list() {
        return {
          supported: true,
          current,
          modes: [
            { width: 1728, height: 1117, hiDpi: true },
            { width: 1440, height: 900, hiDpi: true },
            { width: 1280, height: 720, hiDpi: false },
          ],
        };
      },
      async set(mode) {
        applied.push(mode);
        current = mode;
        return { ok: true };
      },
    };

    const resizer = new DisplayResizer({ platform: 'darwin', backend });
    const bad = await resizer.applyMode({ width: 320, height: 240 });
    assert.equal(bad.ok, false);

    const r1 = await resizer.applyMode({ width: 1440, height: 900, hiDpi: true });
    assert.equal(r1.ok, true);
    assert.equal(resizer.hasOriginalMode(), true);

    const r2 = await resizer.applyMode({ width: 1280, height: 720, hiDpi: false });
    assert.equal(r2.ok, true);

    const restored = await resizer.restoreOriginal();
    assert.equal(restored.ok, true);
    assert.equal(restored.restored, true);
    assert.equal(resizer.hasOriginalMode(), false);

    assert.deepEqual(applied, [
      { width: 1440, height: 900, hiDpi: true },
      { width: 1280, height: 720, hiDpi: false },
      { width: 1728, height: 1117, hiDpi: true },
    ]);

    // Second restore is a harmless no-op.
    const second = await resizer.restoreOriginal();
    assert.equal(second.restored, false);
  });
});
