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

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) throw new Error('Invalid PNG signature');
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts = [];

  let offset = 8;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!width || !height || bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format (depth=${bitDepth}, colorType=${colorType}, interlace=${interlace})`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const rowBytes = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  const unfiltered = new Uint8Array(height * rowBytes);

  for (let y = 0; y < height; y++) {
    const srcRow = y * (rowBytes + 1);
    const filter = inflated[srcRow];
    const dstRow = y * rowBytes;
    const prevRow = (y - 1) * rowBytes;

    for (let i = 0; i < rowBytes; i++) {
      const rawByte = inflated[srcRow + 1 + i];
      const left = i >= bpp ? unfiltered[dstRow + i - bpp] : 0;
      const up = y > 0 ? unfiltered[prevRow + i] : 0;
      const upLeft = (y > 0 && i >= bpp) ? unfiltered[prevRow + i - bpp] : 0;
      let val = rawByte;
      if (filter === 1) val = (rawByte + left) & 0xff;
      else if (filter === 2) val = (rawByte + up) & 0xff;
      else if (filter === 3) val = (rawByte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
      unfiltered[dstRow + i] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    rgba[p * 4] = unfiltered[p * bpp];
    rgba[p * 4 + 1] = unfiltered[p * bpp + 1];
    rgba[p * 4 + 2] = unfiltered[p * bpp + 2];
    rgba[p * 4 + 3] = bpp === 4 ? unfiltered[p * 4 + 3] : 255;
  }
  return { width, height, rgba };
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

function sampleMasterBilinear(master, u, v) {
  const fx = Math.max(0, Math.min(master.width - 1, u * (master.width - 1)));
  const fy = Math.max(0, Math.min(master.height - 1, v * (master.height - 1)));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(master.width - 1, x0 + 1);
  const y1 = Math.min(master.height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;

  const idx00 = (y0 * master.width + x0) * 4;
  const idx10 = (y0 * master.width + x1) * 4;
  const idx01 = (y1 * master.width + x0) * 4;
  const idx11 = (y1 * master.width + x1) * 4;

  const out = [0, 0, 0, 255];
  for (let c = 0; c < 4; c++) {
    const top = master.rgba[idx00 + c] * (1 - tx) + master.rgba[idx10 + c] * tx;
    const bot = master.rgba[idx01 + c] * (1 - tx) + master.rgba[idx11 + c] * tx;
    out[c] = top * (1 - ty) + bot * ty;
  }
  return out;
}

// Fallback procedural Hill Climb renderer if icon-master.png is ever absent.
function proceduralHillClimbPixel(nx, ny, aa) {
  // Sunny sky gradient
  let col = [
    22 + ny * 46,
    158 + ny * 48,
    240 + ny * 12,
    255,
  ];
  // Sun in top-right
  const sunDist = Math.hypot(nx - 0.82, ny - 0.18);
  if (sunDist < 0.22) {
    col = blend(col, [255, 224, 112, 255], (1 - sunDist / 0.22) * 0.8);
  }
  // Steep hill curve
  const hillY = 0.82 - 0.42 * nx - 0.03 * Math.sin(nx * 10);
  if (ny > hillY + 0.055) {
    col = [118, 76, 46, 255];
  } else if (ny > hillY) {
    col = [92, 188, 62, 255];
  }
  // Tilted red climber jeep
  const cx = nx - 0.49;
  const cy = ny - 0.54;
  const ang = 0.46;
  const rx = cx * Math.cos(ang) - cy * Math.sin(ang);
  const ry = cx * Math.sin(ang) + cy * Math.cos(ang);
  const dBody = sdRoundedRect(rx, ry, 0, -0.02, 0.17, 0.055, 0.02);
  if (dBody < aa) {
    col = blend(col, [229, 53, 44, 255], 1 - smoothstep(-aa, aa, dBody));
  }
  for (const wx of [-0.11, 0.11]) {
    const wd = Math.hypot(rx - wx, ry - 0.055);
    if (wd < 0.062 + aa) col = blend(col, [33, 33, 33, 255], 1 - smoothstep(0.062 - aa, 0.062 + aa, wd));
    if (wd < 0.028 + aa) col = blend(col, [226, 232, 240, 255], 1 - smoothstep(0.028 - aa, 0.028 + aa, wd));
  }
  return col;
}

const MASTER_PATH = path.join(ASSETS_DIR, 'icon-master.png');
let masterImg = null;
if (fs.existsSync(MASTER_PATH)) {
  try {
    masterImg = decodePng(fs.readFileSync(MASTER_PATH));
  } catch (err) {
    console.warn('Warning: Could not decode icon-master.png, using procedural Hill Climb icon:', err.message);
  }
}

// 1024x1024 App Icon: Hill Climb master artwork inside a crisp macOS/Windows rounded squircle.
function appIconPixel(x, y, w, h) {
  const nx = (x + 0.5) / w;
  const ny = (y + 0.5) / h;
  const dOuter = sdRoundedRect(nx, ny, 0.5, 0.5, 0.445, 0.445, 0.106);
  const aa = 1.2 / w;
  const outerAlpha = 1 - smoothstep(-aa, aa, dOuter);
  if (outerAlpha <= 0) return [0, 0, 0, 0];

  // Map squircle interior [0.055..0.945] smoothly across the center of the master artwork.
  const u = Math.max(0, Math.min(1, (nx - 0.055) / 0.89));
  const v = Math.max(0, Math.min(1, (ny - 0.055) / 0.89));
  let col = masterImg ? sampleMasterBilinear(masterImg, u, v) : proceduralHillClimbPixel(u, v, aa);

  // Subtle crisp highlight rim around squircle edge.
  const borderAlpha = Math.max(0, 1 - Math.abs(dOuter + 0.006) / 0.006) * 0.22;
  col = blend(col, [255, 255, 255, 255], borderAlpha);
  col[3] = 255 * outerAlpha;
  return col;
}

// Tray icon: crisp Hill Climb slope + climbing jeep silhouette (template black for macOS idle, live emerald dot when active).
function hillTrayAlpha(nx, ny, aa) {
  // Diagonal hill slope stripe near bottom
  const slopeDist = Math.abs((ny - (0.86 - 0.36 * (nx - 0.12))) );
  const inSlopeX = nx >= 0.10 && nx <= 0.90;
  const slopeAlpha = inSlopeX ? (1 - smoothstep(0.055 - aa, 0.055 + aa, slopeDist)) : 0;

  // Tilted jeep body + two wheels climbing the slope
  const cx = nx - 0.48;
  const cy = ny - 0.50;
  const ang = 0.36;
  const rx = cx * Math.cos(ang) - cy * Math.sin(ang);
  const ry = cx * Math.sin(ang) + cy * Math.cos(ang);

  const dBody = sdRoundedRect(rx, ry, 0, -0.02, 0.23, 0.085, 0.035);
  const dCab = sdRoundedRect(rx, ry, -0.01, -0.11, 0.13, 0.065, 0.025);
  const bodyAlpha = Math.max(
    1 - smoothstep(-aa, aa, dBody),
    1 - smoothstep(-aa, aa, dCab)
  );

  const w1 = 1 - smoothstep(0.085 - aa, 0.085 + aa, Math.hypot(rx + 0.14, ry - 0.08));
  const w2 = 1 - smoothstep(0.085 - aa, 0.085 + aa, Math.hypot(rx - 0.14, ry - 0.08));

  return Math.max(slopeAlpha, bodyAlpha, w1, w2);
}

function makeTrayPixel(active) {
  return (x, y, w, h) => {
    const nx = (x + 0.5) / w;
    const ny = (y + 0.5) / h;
    const aa = 1 / w;

    const shapeAlpha = hillTrayAlpha(nx, ny, aa);
    let col = [0, 0, 0, 0];
    if (shapeAlpha > 0) {
      col = active ? [240, 249, 255, shapeAlpha * 255] : [0, 0, 0, shapeAlpha * 255];
    }

    if (active) {
      const dotDist = Math.hypot(nx - 0.80, ny - 0.22);
      const dotAlpha = 1 - smoothstep(0.18 - aa, 0.18 + aa, dotDist);
      if (dotAlpha > 0) {
        col = blend(col, [16, 185, 129, 255], dotAlpha);
        col[3] = Math.max(col[3], dotAlpha * 255);
      }
    }
    return col;
  };
}

function makeWinIdleTrayPixel(x, y, w, h) {
  const nx = (x + 0.5) / w;
  const ny = (y + 0.5) / h;
  const aa = 1 / w;

  const shapeAlpha = hillTrayAlpha(nx, ny, aa);
  let col = [0, 0, 0, 0];
  if (shapeAlpha > 0) {
    col = [235, 244, 255, shapeAlpha * 255];
  }
  const dotDist = Math.hypot(nx - 0.80, ny - 0.22);
  const dotAlpha = 1 - smoothstep(0.15 - aa, 0.15 + aa, dotDist);
  if (dotAlpha > 0) {
    col = blend(col, [239, 68, 68, 255], dotAlpha);
    col[3] = Math.max(col[3], dotAlpha * 255);
  }
  return col;
}

writePng(path.join(ASSETS_DIR, 'icon.png'), 1024, 1024, appIconPixel);
writePng(path.join(ASSETS_DIR, 'trayTemplate.png'), 16, 16, makeTrayPixel(false));
writePng(path.join(ASSETS_DIR, 'trayTemplate@2x.png'), 32, 32, makeTrayPixel(false));
writePng(path.join(ASSETS_DIR, 'trayActive.png'), 16, 16, makeTrayPixel(true));
writePng(path.join(ASSETS_DIR, 'trayActive@2x.png'), 32, 32, makeTrayPixel(true));
writePng(path.join(ASSETS_DIR, 'trayIdleWin.png'), 32, 32, makeWinIdleTrayPixel);

console.log('Generated Hill Climb icons in', ASSETS_DIR, masterImg ? '(from icon-master.png)' : '(procedural fallback)');
