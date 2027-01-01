const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

const ICON_192 = path.join(PUBLIC_DIR, 'icon-192.png');
const ICON_512 = path.join(PUBLIC_DIR, 'icon-512.png');

function isValidPngOfSize(filePath, expectedSize) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const buf = fs.readFileSync(filePath);
    if (buf.length < 1024) return false;
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    for (let i = 0; i < 8; i++) {
      if (buf[i] !== sig[i]) return false;
    }
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    return w === expectedSize && h === expectedSize;
  } catch {
    return false;
  }
}

// Keep committed studio Hill Climb PWA icons intact during Docker/Render builds.
if (isValidPngOfSize(ICON_192, 192) && isValidPngOfSize(ICON_512, 512)) {
  console.log('Verified committed Hill Climb PWA icons in', PUBLIC_DIR);
  process.exit(0);
}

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
    255,
  ];
}

function pwaHillClimbFallbackPixel(x, y, w, h) {
  const nx = (x + 0.5) / w;
  const ny = (y + 0.5) / h;
  const aa = 1 / w;

  let col = [22 + ny * 46, 158 + ny * 48, 240 + ny * 12, 255];
  const sunDist = Math.hypot(nx - 0.82, ny - 0.18);
  if (sunDist < 0.22) {
    col = blend(col, [255, 224, 112, 255], (1 - sunDist / 0.22) * 0.8);
  }
  const hillY = 0.82 - 0.42 * nx - 0.03 * Math.sin(nx * 10);
  if (ny > hillY + 0.055) col = [118, 76, 46, 255];
  else if (ny > hillY) col = [92, 188, 62, 255];

  const cx = nx - 0.49;
  const cy = ny - 0.54;
  const ang = 0.46;
  const rx = cx * Math.cos(ang) - cy * Math.sin(ang);
  const ry = cx * Math.sin(ang) + cy * Math.cos(ang);
  const dBody = sdRoundedRect(rx, ry, 0, -0.02, 0.17, 0.055, 0.02);
  if (dBody < aa) col = blend(col, [229, 53, 44, 255], 1 - smoothstep(-aa, aa, dBody));
  for (const wx of [-0.11, 0.11]) {
    const wd = Math.hypot(rx - wx, ry - 0.055);
    if (wd < 0.062 + aa) col = blend(col, [33, 33, 33, 255], 1 - smoothstep(0.062 - aa, 0.062 + aa, wd));
    if (wd < 0.028 + aa) col = blend(col, [226, 232, 240, 255], 1 - smoothstep(0.028 - aa, 0.028 + aa, wd));
  }
  return col;
}

writePng(ICON_192, 192, 192, pwaHillClimbFallbackPixel);
writePng(ICON_512, 512, 512, pwaHillClimbFallbackPixel);
console.log('Generated fallback Hill Climb PWA icons in', PUBLIC_DIR);
