const {
  ALLOWED_MODIFIER_CODES,
  resolveNutKeyName,
  mapNormalizedToDisplayPoint,
} = require('./keyMap');

const BUTTON_MAP = {
  0: 'LEFT',
  1: 'MIDDLE',
  2: 'RIGHT',
};

const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

class InputController {
  constructor(options = {}) {
    this.nut = options.nut || null;
    this.screenApi = options.screenApi || null;
    this.loadError = null;
    this.active = false;
    this.allowControl = false;
    this.paused = false;
    this.displayBounds = null;
    this.heldKeys = new Set();
    this.heldButtons = new Set();

    // Mousemove coalescing prevents event backlog on fast cursor sweeps.
    this.pendingMove = null;
    this.moveInFlight = false;
  }

  _getScreenApi() {
    if (!this.screenApi) {
      this.screenApi = require('electron').screen;
    }
    return this.screenApi;
  }

  load() {
    if (this.nut) return { ok: true };
    try {
      const nut = require('@nut-tree-fork/nut-js');
      nut.mouse.config.autoDelayMs = 0;
      nut.keyboard.config.autoDelayMs = 0;
      this.nut = nut;
      this.loadError = null;
      return { ok: true };
    } catch (err) {
      this.loadError = err?.message || String(err);
      return { ok: false, error: this.loadError };
    }
  }

  getStatus() {
    return {
      loaded: Boolean(this.nut),
      error: this.loadError,
      active: this.active,
      allowControl: this.allowControl,
      paused: this.paused,
      canExecute: this.canExecute(),
    };
  }

  canExecute() {
    return Boolean(this.nut && this.active && this.allowControl && !this.paused);
  }

  setDisplayBounds(bounds) {
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      this.displayBounds = {
        x: Number(bounds.x) || 0,
        y: Number(bounds.y) || 0,
        width: Number(bounds.width),
        height: Number(bounds.height),
      };
    } else {
      this.displayBounds = null;
    }
  }

  setSessionState({ active, allowControl, paused }) {
    const wasAllowed = this.canExecute();
    this.active = Boolean(active);
    this.allowControl = Boolean(allowControl);
    this.paused = Boolean(paused);

    // Always release held keys/buttons when control stops or pauses so nothing gets stuck.
    if (wasAllowed && !this.canExecute()) {
      this.pendingMove = null;
      this.releaseAllInputs().catch(() => {});
    }
  }

  _toPlatformPoint(nx, ny) {
    const screen = this._getScreenApi();
    const bounds = this.displayBounds || screen.getPrimaryDisplay().bounds;
    const dipPoint = mapNormalizedToDisplayPoint(nx, ny, bounds);
    if (process.platform === 'win32' && typeof screen.dipToScreenPoint === 'function') {
      const phys = screen.dipToScreenPoint(dipPoint);
      return new this.nut.Point(Math.round(phys.x), Math.round(phys.y));
    }
    return new this.nut.Point(dipPoint.x, dipPoint.y);
  }

  async _drainMouseMove() {
    if (this.moveInFlight) return;
    this.moveInFlight = true;
    try {
      while (this.pendingMove && this.canExecute()) {
        const next = this.pendingMove;
        this.pendingMove = null;
        const point = this._toPlatformPoint(next.x, next.y);
        await this.nut.mouse.setPosition(point);
      }
    } catch {
      // Ignore transient OS permission errors; permission UI alerts the user.
    } finally {
      this.moveInFlight = false;
    }
  }

  async handleEvent(payload) {
    if (!this.canExecute()) return { ok: false, reason: 'Input blocked' };
    if (!payload || typeof payload !== 'object') return { ok: false, reason: 'Invalid payload' };

    const { type } = payload;

    try {
      if (type === 'mousemove') {
        const x = Number(payload.x);
        const y = Number(payload.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: 'Bad coordinates' };
        this.pendingMove = { x, y };
        this._drainMouseMove();
        return { ok: true };
      }

      if (type === 'click') {
        const btnName = BUTTON_MAP[payload.button];
        if (!btnName) return { ok: false, reason: 'Unsupported button' };
        const btn = this.nut.Button[btnName];
        if (btn === undefined) return { ok: false, reason: 'Button enum missing' };

        this.pendingMove = null;
        if (
          payload.x !== undefined &&
          payload.y !== undefined &&
          Number.isFinite(Number(payload.x)) &&
          Number.isFinite(Number(payload.y))
        ) {
          const point = this._toPlatformPoint(Number(payload.x), Number(payload.y));
          await this.nut.mouse.setPosition(point);
        }

        if (payload.double === true) {
          await this.nut.mouse.doubleClick(btn);
        } else {
          await this.nut.mouse.click(btn);
        }
        return { ok: true };
      }

      if (type === 'mousedown' || type === 'mouseup') {
        const btnName = BUTTON_MAP[payload.button];
        if (!btnName) return { ok: false, reason: 'Unsupported button' };
        const btn = this.nut.Button[btnName];
        if (btn === undefined) return { ok: false, reason: 'Button enum missing' };

        this.pendingMove = null;
        if (Number.isFinite(Number(payload.x)) && Number.isFinite(Number(payload.y))) {
          const point = this._toPlatformPoint(Number(payload.x), Number(payload.y));
          await this.nut.mouse.setPosition(point);
        }

        if (type === 'mousedown') {
          this.heldButtons.add(btnName);
          await this.nut.mouse.pressButton(btn);
        } else {
          this.heldButtons.delete(btnName);
          await this.nut.mouse.releaseButton(btn);
        }
        return { ok: true };
      }

      if (type === 'wheel') {
        const dy = Number(payload.deltaY) || 0;
        const dx = Number(payload.deltaX) || 0;
        const stepsY = Math.max(-10, Math.min(10, Math.round(dy / 40)));
        const stepsX = Math.max(-10, Math.min(10, Math.round(dx / 40)));
        if (stepsY > 0) await this.nut.mouse.scrollDown(stepsY);
        else if (stepsY < 0) await this.nut.mouse.scrollUp(Math.abs(stepsY));
        if (stepsX > 0) await this.nut.mouse.scrollRight(stepsX);
        else if (stepsX < 0) await this.nut.mouse.scrollLeft(Math.abs(stepsX));
        return { ok: true };
      }

      if (type === 'keydown' || type === 'keyup') {
        const swapCtrlMeta = Boolean(payload.swapCtrlMeta);
        const keyName = resolveNutKeyName(payload.code, {
          hostPlatform: process.platform,
          swapCtrlMeta,
        });
        if (!keyName) return { ok: false, reason: `Unmapped key: ${String(payload.code).slice(0, 32)}` };
        const nutKey = this.nut.Key[keyName];
        if (nutKey === undefined) return { ok: false, reason: `Key enum missing: ${keyName}` };

        if (type === 'keydown') {
          this.heldKeys.add(keyName);
          await this.nut.keyboard.pressKey(nutKey);
        } else {
          this.heldKeys.delete(keyName);
          await this.nut.keyboard.releaseKey(nutKey);
        }
        return { ok: true };
      }

      if (type === 'keytap') {
        const swapCtrlMeta = Boolean(payload.swapCtrlMeta);
        const keyName = resolveNutKeyName(payload.code, {
          hostPlatform: process.platform,
          swapCtrlMeta,
        });
        if (!keyName) return { ok: false, reason: `Unmapped key: ${String(payload.code).slice(0, 32)}` };
        const nutKey = this.nut.Key[keyName];
        if (nutKey === undefined) return { ok: false, reason: `Key enum missing: ${keyName}` };

        const rawMods = Array.isArray(payload.modifiers) ? payload.modifiers.slice(0, 4) : [];
        const modKeys = [];
        for (const modCode of rawMods) {
          if (!ALLOWED_MODIFIER_CODES.has(modCode)) continue;
          const modName = resolveNutKeyName(modCode, {
            hostPlatform: process.platform,
            swapCtrlMeta,
          });
          const modKey = modName ? this.nut.Key[modName] : undefined;
          if (modKey !== undefined && !modKeys.includes(modKey)) {
            modKeys.push(modKey);
          }
        }

        const pressedMods = [];
        try {
          for (const modKey of modKeys) {
            await this.nut.keyboard.pressKey(modKey);
            pressedMods.push(modKey);
          }
          await this.nut.keyboard.pressKey(nutKey);
          await this.nut.keyboard.releaseKey(nutKey);
        } finally {
          for (let i = pressedMods.length - 1; i >= 0; i--) {
            try {
              await this.nut.keyboard.releaseKey(pressedMods[i]);
            } catch {
              // best effort so modifiers never stick
            }
          }
        }
        return { ok: true };
      }

      if (type === 'text') {
        if (typeof payload.text !== 'string') return { ok: false, reason: 'Invalid text payload' };
        const sanitized = payload.text.slice(0, 200).replace(CONTROL_CHARS_RE, '');
        if (!sanitized) return { ok: true };

        const segments = sanitized.split(/\r?\n/);
        for (let i = 0; i < segments.length; i++) {
          const segment = segments[i];
          if (segment.length > 0) {
            await this.nut.keyboard.type(segment);
          }
          if (i < segments.length - 1) {
            const retKey = this.nut.Key.Return;
            if (retKey !== undefined) {
              await this.nut.keyboard.pressKey(retKey);
              await this.nut.keyboard.releaseKey(retKey);
            }
          }
        }
        return { ok: true };
      }

      if (type === 'release-all') {
        await this.releaseAllInputs();
        return { ok: true };
      }

      return { ok: false, reason: `Unknown event type: ${String(type).slice(0, 24)}` };
    } catch (err) {
      return { ok: false, reason: err?.message || String(err) };
    }
  }

  async releaseAllInputs() {
    if (!this.nut) return;
    const keys = Array.from(this.heldKeys);
    this.heldKeys.clear();
    for (const keyName of keys) {
      const nutKey = this.nut.Key[keyName];
      if (nutKey !== undefined) {
        try {
          await this.nut.keyboard.releaseKey(nutKey);
        } catch {
          // best effort
        }
      }
    }

    const buttons = Array.from(this.heldButtons);
    this.heldButtons.clear();
    for (const btnName of buttons) {
      const btn = this.nut.Button[btnName];
      if (btn !== undefined) {
        try {
          await this.nut.mouse.releaseButton(btn);
        } catch {
          // best effort
        }
      }
    }
  }
}

module.exports = { InputController };
