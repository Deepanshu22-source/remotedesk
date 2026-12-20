const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ASSETS_DIR = path.join(__dirname, '..', 'assets');
fs.mkdirSync(ASSETS_DIR, { recursive: true });

// Precompute CRC32 table for PNG chunks.
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function writePng(filePath, width, height, pixelFn) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelFn(x, y, width, height);
      const offset = rowStart + 1 + x * 4;
      raw[offset] = Math.max(0, Math.min(255, Math.round(r)));
      raw[offset + 1] = Math.max(0, Math.min(255, Math.round(g)));
      raw[offset + 2] = Math.max(0, Math.min(255, Math.round(b)));
      raw[offset + 3] = Math.max(0, Math.min(255, Math.round(a)));
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const compressed = zlib.deflateSync(raw, { level: 9 });
  const png = Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(filePath, png);
}

function sdRoundedRect(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - (hw - r);
  const dy = Math.abs(py - cy) - (hh - r);
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - r;
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function blend(bg, fg, alpha) {
  const a = Math.max(0, Math.min(1, alpha));
  return [
    bg[0] * (1 - a) + fg[0] * a,
    bg[1] * (1 - a) + fg[1] * a,
    bg[2] * (1 - a) + fg[2] * a,
    Math.min(255, bg[3] + fg[3] * a * (1 - bg[3] / 255)),
  ];
}

// 1024x1024 App Icon: rounded slate-to-indigo squircle with crisp monitor + active peer glyph.
function appIconPixel(x, y, w, h) {
  const nx = x / w;
  const ny = y / h;
  const dOuter = sdRoundedRect(nx, ny, 0.5, 0.5, 0.44, 0.44, 0.105);
  const aa = 1 / w;
  const outerAlpha = 1 - smoothstep(-aa, aa, dOuter);
  if (outerAlpha <= 0) return [0, 0, 0, 0];

  // Diagonal gradient from deep midnight blue to vibrant indigo/teal.
  const t = Math.max(0, Math.min(1, nx * 0.55 + ny * 0.65));
  const baseR = 14 + t * 28;
  const baseG = 28 + t * 52;
  const baseB = 58 + t * 118;
  let col = [baseR, baseG, baseB, 255 * outerAlpha];

  // Subtle top sheen.
  const sheen = Math.max(0, 1 - ny * 2.2) * 0.16;
  col = blend(col, [180, 220, 255, 255], sheen * outerAlpha);

  // Outer monitor frame (white rounded rect).
  const dMon = sdRoundedRect(nx, ny, 0.5, 0.45, 0.285, 0.20, 0.036);
  const monAlpha = 1 - smoothstep(-aa, aa, dMon);
  if (monAlpha > 0) {
    col = blend(col, [238, 245, 255, 255], monAlpha * outerAlpha);
  }

  // Inner monitor screen (dark slate).
  const dScreen = sdRoundedRect(nx, ny, 0.5, 0.45, 0.242, 0.158, 0.018);
  const screenAlpha = 1 - smoothstep(-aa, aa, dScreen);
  if (screenAlpha > 0) {
    const sGrad = Math.max(0, Math.min(1, (ny - 0.29) / 0.32));
    col = blend(col, [16 + sGrad * 18, 30 + sGrad * 44, 58 + sGrad * 78, 255], screenAlpha * outerAlpha);

    // Mini remote-window card inside screen.
    const dCard = sdRoundedRect(nx, ny, 0.455, 0.445, 0.13, 0.088, 0.014);
    const cardAlpha = 1 - smoothstep(-aa, aa, dCard);
    if (cardAlpha > 0) {
      col = blend(col, [56, 189, 248, 255], cardAlpha * 0.32 * outerAlpha);
    }

    // Crisp signal dot in bottom-right of screen.
    const dotDist = Math.hypot(nx - 0.625, ny - 0.505);
    const dotAlpha = 1 - smoothstep(0.036 - aa, 0.036 + aa, dotDist);
    if (dotAlpha > 0) {
      col = blend(col, [52, 211, 153, 255], dotAlpha * outerAlpha);
    }
    // Soft glow ring around signal dot.
    const ringDist = Math.abs(dotDist - 0.068);
    const ringAlpha = 1 - smoothstep(0.009 - aa, 0.009 + aa, ringDist);
    if (ringAlpha > 0) {
      col = blend(col, [110, 231, 183, 255], ringAlpha * 0.65 * outerAlpha);
    }
  }

  // Stand neck.
  const dNeck = sdRoundedRect(nx, ny, 0.5, 0.69, 0.048, 0.048, 0.008);
  const neckAlpha = 1 - smoothstep(-aa, aa, dNeck);
  if (neckAlpha > 0) {
    col = blend(col, [214, 228, 248, 255], neckAlpha * outerAlpha);
  }

  // Stand base.
  const dBase = sdRoundedRect(nx, ny, 0.5, 0.742, 0.145, 0.022, 0.018);
  const baseAlpha = 1 - smoothstep(-aa, aa, dBase);
  if (baseAlpha > 0) {
    col = blend(col, [238, 245, 255, 255], baseAlpha * outerAlpha);
  }

  // Inner subtle border stroke.
  const borderAlpha = Math.max(0, 1 - Math.abs(dOuter + 0.008) / 0.008) * 0.18;
  col = blend(col, [255, 255, 255, 255], borderAlpha * outerAlpha);

  col[3] = 255 * outerAlpha;
  return col;
}

// Tray icon: crisp minimal monitor outline (template black for idle, emerald dot for active).
function makeTrayPixel(active) {
  return (x, y, w, h) => {
    const nx = x / w;
    const ny = y / h;
    const aa = 1 / w;

    const dOuter = sdRoundedRect(nx, ny, 0.5, 0.43, 0.38, 0.27, 0.07);
    const dInner = sdRoundedRect(nx, ny, 0.5, 0.43, 0.27, 0.16, 0.03);
    const frameAlpha = (1 - smoothstep(-aa, aa, dOuter)) * smoothstep(-aa, aa, dInner);

    const dStand = sdRoundedRect(nx, ny, 0.5, 0.74, 0.08, 0.06, 0.01);
    const dBase = sdRoundedRect(nx, ny, 0.5, 0.82, 0.22, 0.05, 0.035);
    const standAlpha = Math.max(
      1 - smoothstep(-aa, aa, dStand),
      1 - smoothstep(-aa, aa, dBase)
    );

    const shapeAlpha = Math.max(frameAlpha, standAlpha);
    let col = [0, 0, 0, 0];
    if (shapeAlpha > 0) {
      col = active ? [240, 249, 255, shapeAlpha * 255] : [0, 0, 0, shapeAlpha * 255];
    }

    if (active) {
      const dotDist = Math.hypot(nx - 0.77, ny - 0.25);
      const dotAlpha = 1 - smoothstep(0.19 - aa, 0.19 + aa, dotDist);
      if (dotAlpha > 0) {
        col = blend(col, [16, 185, 129, 255], dotAlpha);
        col[3] = Math.max(col[3], dotAlpha * 255);
      }
    }

    return col;
  };
}

writePng(path.join(ASSETS_DIR, 'icon.png'), 1024, 1024, appIconPixel);
writePng(path.join(ASSETS_DIR, 'trayTemplate.png'), 16, 16, makeTrayPixel(false));
writePng(path.join(ASSETS_DIR, 'trayTemplate@2x.png'), 32, 32, makeTrayPixel(false));
writePng(path.join(ASSETS_DIR, 'trayActive.png'), 16, 16, makeTrayPixel(true));
writePng(path.join(ASSETS_DIR, 'trayActive@2x.png'), 32, 32, makeTrayPixel(true));

// High-contrast light-slate/cyan idle tray icon for Windows dark taskbars.
function makeWinIdleTrayPixel(x, y, w, h) {
  const nx = x / w;
  const ny = y / h;
  const aa = 1 / w;

  const dOuter = sdRoundedRect(nx, ny, 0.5, 0.43, 0.38, 0.27, 0.07);
  const dInner = sdRoundedRect(nx, ny, 0.5, 0.43, 0.27, 0.16, 0.03);
  const frameAlpha = (1 - smoothstep(-aa, aa, dOuter)) * smoothstep(-aa, aa, dInner);

  const dStand = sdRoundedRect(nx, ny, 0.5, 0.74, 0.08, 0.06, 0.01);
  const dBase = sdRoundedRect(nx, ny, 0.5, 0.82, 0.22, 0.05, 0.035);
  const standAlpha = Math.max(
    1 - smoothstep(-aa, aa, dStand),
    1 - smoothstep(-aa, aa, dBase)
  );

  const shapeAlpha = Math.max(frameAlpha, standAlpha);
  let col = [0, 0, 0, 0];
  if (shapeAlpha > 0) {
    col = [226, 238, 255, shapeAlpha * 255];
  }

  const dotDist = Math.hypot(nx - 0.77, ny - 0.25);
  const dotAlpha = 1 - smoothstep(0.16 - aa, 0.16 + aa, dotDist);
  if (dotAlpha > 0) {
    col = blend(col, [56, 189, 248, 255], dotAlpha);
    col[3] = Math.max(col[3], dotAlpha * 255);
  }
  return col;
}

writePng(path.join(ASSETS_DIR, 'trayIdleWin.png'), 32, 32, makeWinIdleTrayPixel);

console.log('Generated icons in', ASSETS_DIR);
