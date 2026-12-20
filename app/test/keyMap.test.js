const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  ALLOWED_MODIFIER_CODES,
  charToKeyTap,
  resolveNutKeyName,
  mapNormalizedToDisplayPoint,
  computeVideoNormalizedCoords,
} = require('../src/main/keyMap');

describe('keyMap & coordinate math', () => {
  it('maps standard DOM KeyboardEvent codes to nut-js Key names', () => {
    assert.equal(resolveNutKeyName('KeyA'), 'A');
    assert.equal(resolveNutKeyName('Digit5'), 'Num5');
    assert.equal(resolveNutKeyName('Enter'), 'Return');
    assert.equal(resolveNutKeyName('Space'), 'Space');
    assert.equal(resolveNutKeyName('ArrowUp'), 'Up');
    assert.equal(resolveNutKeyName('ShiftLeft'), 'LeftShift');
    assert.equal(resolveNutKeyName('ControlLeft'), 'LeftControl');
    assert.equal(resolveNutKeyName('MetaLeft'), 'LeftSuper');
    assert.equal(resolveNutKeyName('F12'), 'F12');
    assert.equal(resolveNutKeyName('UnknownKey'), null);
  });

  it('supports Ctrl/Cmd swap regardless of host platform (Mac <-> Windows)', () => {
    assert.equal(
      resolveNutKeyName('ControlLeft', { hostPlatform: 'darwin', swapCtrlMeta: true }),
      'LeftSuper'
    );
    assert.equal(
      resolveNutKeyName('MetaLeft', { hostPlatform: 'darwin', swapCtrlMeta: true }),
      'LeftControl'
    );
    assert.equal(
      resolveNutKeyName('ControlLeft', { hostPlatform: 'win32', swapCtrlMeta: true }),
      'LeftSuper'
    );
    assert.equal(
      resolveNutKeyName('MetaLeft', { hostPlatform: 'win32', swapCtrlMeta: true }),
      'LeftControl'
    );
    assert.equal(
      resolveNutKeyName('ControlLeft', { hostPlatform: 'win32', swapCtrlMeta: false }),
      'LeftControl'
    );
  });

  it('maps normalized coords to display bounds and clamps edges', () => {
    const bounds = { x: 100, y: 50, width: 1920, height: 1080 };
    assert.deepEqual(mapNormalizedToDisplayPoint(0, 0, bounds), { x: 100, y: 50 });
    assert.deepEqual(mapNormalizedToDisplayPoint(1, 1, bounds), { x: 2019, y: 1129 });
    assert.deepEqual(mapNormalizedToDisplayPoint(-0.5, 1.5, bounds), { x: 100, y: 1129 });
    assert.deepEqual(mapNormalizedToDisplayPoint(0.5, 0.5, bounds), { x: 1060, y: 590 });
  });

  it('accounts for object-fit: contain letterboxing (top/bottom bars)', () => {
    // 16:9 video (1920x1080) inside a square 1000x1000 container:
    // rendered video height = 1000 / (16/9) = 562.5, top bar = 218.75
    const rect = { left: 0, top: 0, width: 1000, height: 1000 };
    assert.equal(computeVideoNormalizedCoords(500, 100, rect, 1920, 1080), null);
    assert.equal(computeVideoNormalizedCoords(500, 900, rect, 1920, 1080), null);

    const center = computeVideoNormalizedCoords(500, 500, rect, 1920, 1080);
    assert.ok(Math.abs(center.x - 0.5) < 0.001);
    assert.ok(Math.abs(center.y - 0.5) < 0.001);

    const topLeft = computeVideoNormalizedCoords(0, 218.75, rect, 1920, 1080);
    assert.ok(Math.abs(topLeft.x - 0) < 0.001);
    assert.ok(Math.abs(topLeft.y - 0) < 0.001);
  });

  it('accounts for object-fit: contain pillarboxing (left/right bars)', () => {
    // 4:3 video (1200x900) inside wide 1600x900 container:
    // rendered video width = 1200, left/right bar = 200 each
    const rect = { left: 10, top: 20, width: 1600, height: 900 };
    assert.equal(computeVideoNormalizedCoords(100, 470, rect, 1200, 900), null);
    assert.equal(computeVideoNormalizedCoords(1500, 470, rect, 1200, 900), null);

    const mid = computeVideoNormalizedCoords(10 + 800, 20 + 450, rect, 1200, 900);
    assert.ok(Math.abs(mid.x - 0.5) < 0.001);
    assert.ok(Math.abs(mid.y - 0.5) < 0.001);
  });

  it('maps printable ASCII characters to DOM key codes for mobile sticky modifiers', () => {
    assert.deepEqual(charToKeyTap('c'), { code: 'KeyC', shift: false });
    assert.deepEqual(charToKeyTap('C'), { code: 'KeyC', shift: true });
    assert.deepEqual(charToKeyTap('5'), { code: 'Digit5', shift: false });
    assert.deepEqual(charToKeyTap('!'), { code: 'Digit1', shift: true });
    assert.deepEqual(charToKeyTap(' '), { code: 'Space', shift: false });
    assert.deepEqual(charToKeyTap('/'), { code: 'Slash', shift: false });
    assert.deepEqual(charToKeyTap('?'), { code: 'Slash', shift: true });
    assert.equal(charToKeyTap(''), null);
    assert.equal(charToKeyTap('ab'), null);
    assert.equal(charToKeyTap('é'), null);
    assert.equal(ALLOWED_MODIFIER_CODES.has('MetaLeft'), true);
    assert.equal(ALLOWED_MODIFIER_CODES.has('KeyA'), false);
  });
});
