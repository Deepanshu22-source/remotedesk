/**
 * Maps DOM KeyboardEvent.code values to @nut-tree-fork/nut-js Key enum property names.
 * Pure module (no native imports) so it can be unit-tested in plain Node.
 */
const CODE_TO_NUT_KEY = {
  // Letters
  KeyA: 'A', KeyB: 'B', KeyC: 'C', KeyD: 'D', KeyE: 'E',
  KeyF: 'F', KeyG: 'G', KeyH: 'H', KeyI: 'I', KeyJ: 'J',
  KeyK: 'K', KeyL: 'L', KeyM: 'M', KeyN: 'N', KeyO: 'O',
  KeyP: 'P', KeyQ: 'Q', KeyR: 'R', KeyS: 'S', KeyT: 'T',
  KeyU: 'U', KeyV: 'V', KeyW: 'W', KeyX: 'X', KeyY: 'Y',
  KeyZ: 'Z',

  // Digits
  Digit0: 'Num0', Digit1: 'Num1', Digit2: 'Num2', Digit3: 'Num3', Digit4: 'Num4',
  Digit5: 'Num5', Digit6: 'Num6', Digit7: 'Num7', Digit8: 'Num8', Digit9: 'Num9',

  // Function keys
  F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6',
  F7: 'F7', F8: 'F8', F9: 'F9', F10: 'F10', F11: 'F11', F12: 'F12',

  // Navigation & editing
  Enter: 'Return',
  NumpadEnter: 'Return',
  Escape: 'Escape',
  Backspace: 'Backspace',
  Tab: 'Tab',
  Space: 'Space',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  CapsLock: 'CapsLock',
  NumLock: 'NumLock',
  ScrollLock: 'ScrollLock',
  PrintScreen: 'Print',
  Pause: 'Pause',

  // Punctuation
  Minus: 'Minus',
  Equal: 'Equal',
  BracketLeft: 'LeftBracket',
  BracketRight: 'RightBracket',
  Backslash: 'Backslash',
  Semicolon: 'Semicolon',
  Quote: 'Quote',
  Backquote: 'Grave',
  Comma: 'Comma',
  Period: 'Period',
  Slash: 'Slash',

  // Numpad
  Numpad0: 'NumPad0', Numpad1: 'NumPad1', Numpad2: 'NumPad2', Numpad3: 'NumPad3',
  Numpad4: 'NumPad4', Numpad5: 'NumPad5', Numpad6: 'NumPad6', Numpad7: 'NumPad7',
  Numpad8: 'NumPad8', Numpad9: 'NumPad9',
  NumpadAdd: 'Add',
  NumpadSubtract: 'Subtract',
  NumpadMultiply: 'Multiply',
  NumpadDivide: 'Divide',
  NumpadDecimal: 'Decimal',

  // Modifiers
  ShiftLeft: 'LeftShift',
  ShiftRight: 'RightShift',
  ControlLeft: 'LeftControl',
  ControlRight: 'RightControl',
  AltLeft: 'LeftAlt',
  AltRight: 'RightAlt',
  MetaLeft: 'LeftSuper',
  MetaRight: 'RightSuper',
};

const ALLOWED_MODIFIER_CODES = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]);

const CHAR_TO_KEY_TAP = {
  '-': { code: 'Minus', shift: false },
  '_': { code: 'Minus', shift: true },
  '=': { code: 'Equal', shift: false },
  '+': { code: 'Equal', shift: true },
  '[': { code: 'BracketLeft', shift: false },
  '{': { code: 'BracketLeft', shift: true },
  ']': { code: 'BracketRight', shift: false },
  '}': { code: 'BracketRight', shift: true },
  '\\': { code: 'Backslash', shift: false },
  '|': { code: 'Backslash', shift: true },
  ';': { code: 'Semicolon', shift: false },
  ':': { code: 'Semicolon', shift: true },
  "'": { code: 'Quote', shift: false },
  '"': { code: 'Quote', shift: true },
  '`': { code: 'Backquote', shift: false },
  '~': { code: 'Backquote', shift: true },
  ',': { code: 'Comma', shift: false },
  '<': { code: 'Comma', shift: true },
  '.': { code: 'Period', shift: false },
  '>': { code: 'Period', shift: true },
  '/': { code: 'Slash', shift: false },
  '?': { code: 'Slash', shift: true },
  ' ': { code: 'Space', shift: false },
};

const SHIFTED_DIGITS = {
  '!': 'Digit1',
  '@': 'Digit2',
  '#': 'Digit3',
  '$': 'Digit4',
  '%': 'Digit5',
  '^': 'Digit6',
  '&': 'Digit7',
  '*': 'Digit8',
  '(': 'Digit9',
  ')': 'Digit0',
};

/**
 * Maps a single printable ASCII character to a DOM KeyboardEvent.code + shift flag.
 * Useful when a mobile sticky modifier (e.g. Cmd/Ctrl) is armed alongside soft-keyboard input.
 */
function charToKeyTap(char) {
  if (typeof char !== 'string' || char.length !== 1) return null;
  if (char >= 'a' && char <= 'z') {
    return { code: `Key${char.toUpperCase()}`, shift: false };
  }
  if (char >= 'A' && char <= 'Z') {
    return { code: `Key${char}`, shift: true };
  }
  if (char >= '0' && char <= '9') {
    return { code: `Digit${char}`, shift: false };
  }
  if (SHIFTED_DIGITS[char]) {
    return { code: SHIFTED_DIGITS[char], shift: true };
  }
  return CHAR_TO_KEY_TAP[char] || null;
}

/**
 * Resolves a DOM KeyboardEvent.code to the nut-js Key enum name,
 * handling macOS/Windows modifier normalization cleanly when needed.
 */
function resolveNutKeyName(code, opts = {}) {
  if (typeof code !== 'string') return null;
  let name = CODE_TO_NUT_KEY[code] || null;
  if (!name) return null;

  // Optional convenience mapping: swap Ctrl <-> Cmd/Super regardless of host OS
  // when explicitly enabled (e.g. controlling Windows from Mac or Mac from Windows).
  if (opts.swapCtrlMeta) {
    if (name === 'LeftControl') name = 'LeftSuper';
    else if (name === 'RightControl') name = 'RightSuper';
    else if (name === 'LeftSuper') name = 'LeftControl';
    else if (name === 'RightSuper') name = 'RightControl';
  }
  return name;
}

/**
 * Clamps a value to [min, max].
 */
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Maps normalized coordinates (0.0..1.0) onto a display's bounds rectangle.
 */
function mapNormalizedToDisplayPoint(nx, ny, bounds) {
  const safeX = clamp(Number(nx) || 0, 0, 1);
  const safeY = clamp(Number(ny) || 0, 0, 1);
  const originX = Number(bounds?.x) || 0;
  const originY = Number(bounds?.y) || 0;
  const width = Math.max(1, Number(bounds?.width) || 1);
  const height = Math.max(1, Number(bounds?.height) || 1);

  return {
    x: Math.round(originX + safeX * (width - 1)),
    y: Math.round(originY + safeY * (height - 1)),
  };
}

/**
 * Computes normalized (0..1) coordinates inside the actual rendered video frame,
 * accounting for `object-fit: contain` letterboxing inside a <video> element.
 * Returns null if the pointer is outside the rendered frame (on black bars).
 */
function computeVideoNormalizedCoords(clientX, clientY, videoRect, videoWidth, videoHeight) {
  if (!videoRect || videoRect.width <= 0 || videoRect.height <= 0) return null;
  if (!videoWidth || !videoHeight || videoWidth <= 0 || videoHeight <= 0) return null;

  const containerAspect = videoRect.width / videoRect.height;
  const videoAspect = videoWidth / videoHeight;

  let renderWidth = videoRect.width;
  let renderHeight = videoRect.height;
  let offsetX = 0;
  let offsetY = 0;

  if (videoAspect > containerAspect) {
    // Letterboxed top & bottom
    renderHeight = videoRect.width / videoAspect;
    offsetY = (videoRect.height - renderHeight) / 2;
  } else {
    // Pillarboxed left & right
    renderWidth = videoRect.height * videoAspect;
    offsetX = (videoRect.width - renderWidth) / 2;
  }

  const localX = clientX - videoRect.left - offsetX;
  const localY = clientY - videoRect.top - offsetY;

  if (localX < 0 || localX > renderWidth || localY < 0 || localY > renderHeight) {
    return null;
  }

  return {
    x: clamp(localX / renderWidth, 0, 1),
    y: clamp(localY / renderHeight, 0, 1),
  };
}

module.exports = {
  CODE_TO_NUT_KEY,
  ALLOWED_MODIFIER_CODES,
  charToKeyTap,
  resolveNutKeyName,
  mapNormalizedToDisplayPoint,
  computeVideoNormalizedCoords,
};
