const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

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
    raw[rowStart] = 0;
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
  ihdr[8] = 8;
  ihdr[9] = 6;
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

function pwaIconPixel(x, y, w, h) {
  const nx = x / w;
  const ny = y / h;
  const aa = 1 / w;

  // Full-bleed dark-blue-to-teal background suitable for maskable Android icons.
  const t = Math.max(0, Math.min(1, nx * 0.55 + ny * 0.65));
  let col = [14 + t * 28, 28 + t * 52, 58 + t * 118, 255];

  const sheen = Math.max(0, 1 - ny * 2.1) * 0.16;
  col = blend(col, [180, 220, 255, 255], sheen);

  const dMon = sdRoundedRect(nx, ny, 0.5, 0.45, 0.27, 0.19, 0.036);
  const monAlpha = 1 - smoothstep(-aa, aa, dMon);
  if (monAlpha > 0) {
    col = blend(col, [238, 245, 255, 255], monAlpha);
  }

  const dScreen = sdRoundedRect(nx, ny, 0.5, 0.45, 0.23, 0.15, 0.018);
  const screenAlpha = 1 - smoothstep(-aa, aa, dScreen);
  if (screenAlpha > 0) {
    const sGrad = Math.max(0, Math.min(1, (ny - 0.30) / 0.30));
    col = blend(col, [16 + sGrad * 18, 30 + sGrad * 44, 58 + sGrad * 78, 255], screenAlpha);

    const dCard = sdRoundedRect(nx, ny, 0.455, 0.445, 0.12, 0.082, 0.014);
    const cardAlpha = 1 - smoothstep(-aa, aa, dCard);
    if (cardAlpha > 0) {
      col = blend(col, [56, 189, 248, 255], cardAlpha * 0.34);
    }

    const dotDist = Math.hypot(nx - 0.62, ny - 0.50);
    const dotAlpha = 1 - smoothstep(0.035 - aa, 0.035 + aa, dotDist);
    if (dotAlpha > 0) {
      col = blend(col, [52, 211, 153, 255], dotAlpha);
    }
    const ringDist = Math.abs(dotDist - 0.064);
    const ringAlpha = 1 - smoothstep(0.008 - aa, 0.008 + aa, ringDist);
    if (ringAlpha > 0) {
      col = blend(col, [110, 231, 183, 255], ringAlpha * 0.65);
    }
  }

  const dNeck = sdRoundedRect(nx, ny, 0.5, 0.68, 0.045, 0.045, 0.008);
  const neckAlpha = 1 - smoothstep(-aa, aa, dNeck);
  if (neckAlpha > 0) {
    col = blend(col, [214, 228, 248, 255], neckAlpha);
  }

  const dBase = sdRoundedRect(nx, ny, 0.5, 0.73, 0.138, 0.022, 0.016);
  const baseAlpha = 1 - smoothstep(-aa, aa, dBase);
  if (baseAlpha > 0) {
    col = blend(col, [238, 245, 255, 255], baseAlpha);
  }

  col[3] = 255;
  return col;
}

writePng(path.join(PUBLIC_DIR, 'icon-192.png'), 192, 192, pwaIconPixel);
writePng(path.join(PUBLIC_DIR, 'icon-512.png'), 512, 512, pwaIconPixel);
console.log('Generated PWA icons in', PUBLIC_DIR);
