const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { InputController } = require('../src/main/inputController');

function createMockNut({ failOnPressKey = null } = {}) {
  const calls = [];
  const Key = {
    A: 'Key.A',
    C: 'Key.C',
    Return: 'Key.Return',
    LeftSuper: 'Key.LeftSuper',
    RightSuper: 'Key.RightSuper',
    LeftShift: 'Key.LeftShift',
    RightShift: 'Key.RightShift',
    LeftControl: 'Key.LeftControl',
    RightControl: 'Key.RightControl',
    LeftAlt: 'Key.LeftAlt',
    RightAlt: 'Key.RightAlt',
  };
  const Button = { LEFT: 'Btn.LEFT', MIDDLE: 'Btn.MIDDLE', RIGHT: 'Btn.RIGHT' };
  class Point {
    constructor(x, y) {
      this.x = x;
      this.y = y;
    }
  }
  return {
    calls,
    Key,
    Button,
    Point,
    mouse: {
      config: { autoDelayMs: 0 },
      async setPosition(pt) {
        calls.push(['setPosition', pt.x, pt.y]);
      },
      async click(btn) {
        calls.push(['click', btn]);
      },
      async doubleClick(btn) {
        calls.push(['doubleClick', btn]);
      },
      async pressButton(btn) {
        calls.push(['pressButton', btn]);
      },
      async releaseButton(btn) {
        calls.push(['releaseButton', btn]);
      },
      async scrollUp(n) {
        calls.push(['scrollUp', n]);
      },
      async scrollDown(n) {
        calls.push(['scrollDown', n]);
      },
      async scrollLeft(n) {
        calls.push(['scrollLeft', n]);
      },
      async scrollRight(n) {
        calls.push(['scrollRight', n]);
      },
    },
    keyboard: {
      config: { autoDelayMs: 0 },
      async pressKey(k) {
        calls.push(['pressKey', k]);
        if (failOnPressKey && k === failOnPressKey) {
          throw new Error('simulated key error');
        }
      },
      async releaseKey(k) {
        calls.push(['releaseKey', k]);
      },
      async type(text) {
        calls.push(['type', text]);
      },
    },
  };
}

function createController(nut) {
  const ctrl = new InputController({
    nut,
    screenApi: {
      getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1001, height: 501 } }),
    },
  });
  ctrl.setDisplayBounds({ x: 0, y: 0, width: 1001, height: 501 });
  ctrl.setSessionState({ active: true, allowControl: true, paused: false });
  return ctrl;
}

describe('InputController mobile events', () => {
  it('handles atomic single click and double click with optional coordinates', async () => {
    const nut = createMockNut();
    const ctrl = createController(nut);

    const r1 = await ctrl.handleEvent({ type: 'click', button: 0, x: 0.5, y: 0.5 });
    assert.equal(r1.ok, true);
    const r2 = await ctrl.handleEvent({ type: 'click', button: 2, double: true, x: 1, y: 0 });
    assert.equal(r2.ok, true);
    const r3 = await ctrl.handleEvent({ type: 'click', button: 0 });
    assert.equal(r3.ok, true);

    assert.deepEqual(nut.calls, [
      ['setPosition', 500, 250],
      ['click', 'Btn.LEFT'],
      ['setPosition', 1000, 0],
      ['doubleClick', 'Btn.RIGHT'],
      ['click', 'Btn.LEFT'],
    ]);
  });

  it('presses and releases keytap modifiers in strict reverse order and filters non-modifiers', async () => {
    const nut = createMockNut();
    const ctrl = createController(nut);

    const res = await ctrl.handleEvent({
      type: 'keytap',
      code: 'KeyC',
      modifiers: ['MetaLeft', 'ShiftLeft', 'KeyA'],
    });
    assert.equal(res.ok, true);
    assert.deepEqual(nut.calls, [
      ['pressKey', 'Key.LeftSuper'],
      ['pressKey', 'Key.LeftShift'],
      ['pressKey', 'Key.C'],
      ['releaseKey', 'Key.C'],
      ['releaseKey', 'Key.LeftShift'],
      ['releaseKey', 'Key.LeftSuper'],
    ]);
  });

  it('releases modifiers in finally even if target key press throws', async () => {
    const nut = createMockNut({ failOnPressKey: 'Key.C' });
    const ctrl = createController(nut);

    const res = await ctrl.handleEvent({
      type: 'keytap',
      code: 'KeyC',
      modifiers: ['MetaLeft', 'AltLeft'],
    });
    assert.equal(res.ok, false);
    assert.deepEqual(nut.calls, [
      ['pressKey', 'Key.LeftSuper'],
      ['pressKey', 'Key.LeftAlt'],
      ['pressKey', 'Key.C'],
      ['releaseKey', 'Key.LeftAlt'],
      ['releaseKey', 'Key.LeftSuper'],
    ]);
  });

  it('sanitizes control chars, caps length at 200, and splits newlines into Return taps', async () => {
    const nut = createMockNut();
    const ctrl = createController(nut);

    const res = await ctrl.handleEvent({
      type: 'text',
      text: 'hi\x07\x00!\r\nbye',
    });
    assert.equal(res.ok, true);
    assert.deepEqual(nut.calls, [
      ['type', 'hi!'],
      ['pressKey', 'Key.Return'],
      ['releaseKey', 'Key.Return'],
      ['type', 'bye'],
    ]);

    nut.calls.length = 0;
    const longText = 'x'.repeat(250);
    await ctrl.handleEvent({ type: 'text', text: longText });
    assert.equal(nut.calls.length, 1);
    assert.equal(nut.calls[0][1].length, 200);
  });

  it('strictly blocks click, keytap, and text when paused or view-only', async () => {
    const nut = createMockNut();
    const ctrl = createController(nut);

    ctrl.setSessionState({ active: true, allowControl: true, paused: true });
    assert.equal((await ctrl.handleEvent({ type: 'click', button: 0 })).ok, false);
    assert.equal((await ctrl.handleEvent({ type: 'keytap', code: 'KeyA' })).ok, false);
    assert.equal((await ctrl.handleEvent({ type: 'text', text: 'secret' })).ok, false);

    ctrl.setSessionState({ active: true, allowControl: false, paused: false });
    assert.equal((await ctrl.handleEvent({ type: 'click', button: 0 })).ok, false);
    assert.equal((await ctrl.handleEvent({ type: 'keytap', code: 'KeyA' })).ok, false);
    assert.equal((await ctrl.handleEvent({ type: 'text', text: 'secret' })).ok, false);

    assert.equal(nut.calls.length, 0);
  });

  it('applies swapCtrlMeta to keydown, keyup, and keytap modifiers', async () => {
    const nut = createMockNut();
    const ctrl = createController(nut);

    await ctrl.handleEvent({ type: 'keydown', code: 'MetaLeft', swapCtrlMeta: true });
    await ctrl.handleEvent({ type: 'keyup', code: 'MetaLeft', swapCtrlMeta: true });
    await ctrl.handleEvent({
      type: 'keytap',
      code: 'KeyC',
      modifiers: ['ControlLeft'],
      swapCtrlMeta: true,
    });

    assert.deepEqual(nut.calls, [
      ['pressKey', 'Key.LeftControl'],
      ['releaseKey', 'Key.LeftControl'],
      ['pressKey', 'Key.LeftSuper'],
      ['pressKey', 'Key.C'],
      ['releaseKey', 'Key.C'],
      ['releaseKey', 'Key.LeftSuper'],
    ]);
  });
});
