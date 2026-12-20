const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PREFERRED_WIDTHS = [2560, 1920, 1680, 1440, 1280, 1024];

function findMacHelperPath() {
  const candidates = [
    process.resourcesPath
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'bin', 'mac-display-helper')
      : null,
    path.join(__dirname, '..', '..', 'bin', 'mac-display-helper'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function isValidMode(mode) {
  const w = Number(mode?.width);
  const h = Number(mode?.height);
  return (
    Number.isInteger(w) &&
    Number.isInteger(h) &&
    w >= 800 &&
    w <= 7680 &&
    h >= 600 &&
    h <= 4320
  );
}

function curateModes(current, rawModes) {
  const list = Array.isArray(rawModes) ? rawModes : [];
  const chosen = [];
  const seen = new Set();

  const add = (m) => {
    if (!isValidMode(m)) return;
    const key = `${m.width}x${m.height}@${m.hiDpi ? 2 : 1}`;
    if (seen.has(key)) return;
    seen.add(key);
    chosen.push({ width: m.width, height: m.height, hiDpi: Boolean(m.hiDpi) });
  };

  if (current) add(current);
  for (const prefW of PREFERRED_WIDTHS) {
    const match = list.find((m) => m.width === prefW && m.hiDpi) || list.find((m) => m.width === prefW);
    if (match) add(match);
  }
  for (const m of list) {
    if (chosen.length >= 10) break;
    add(m);
  }
  return chosen;
}

const WIN_LIST_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class RDDisp {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra; public int dmFields;
    public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;
    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
    public int dmDisplayFlags; public int dmDisplayFrequency;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool EnumDisplaySettingsW(string devName, int modeNum, ref DEVMODE dm);
}
"@
$dm = New-Object RDDisp+DEVMODE
$dm.dmSize = [Runtime.InteropServices.Marshal]::SizeOf($dm)
[RDDisp]::EnumDisplaySettingsW($null, -1, [ref]$dm) | Out-Null
$cur = @{ width = $dm.dmPelsWidth; height = $dm.dmPelsHeight; hiDpi = $false }
$seen = @{}
$modes = @()
$i = 0
while ([RDDisp]::EnumDisplaySettingsW($null, $i, [ref]$dm)) {
  $w = $dm.dmPelsWidth; $h = $dm.dmPelsHeight
  if ($w -ge 1024 -and $h -ge 600) {
    $k = "$($w)x$($h)"
    if (-not $seen.ContainsKey($k)) {
      $seen[$k] = $true
      $modes += @{ width = $w; height = $h; hiDpi = $false }
    }
  }
  $i++
}
@{ current = $cur; modes = $modes } | ConvertTo-Json -Compress
`;

const WIN_SET_SCRIPT = `
$targetW = [int]$env:RD_W
$targetH = [int]$env:RD_H
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class RDDispSet {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra; public int dmFields;
    public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;
    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
    public int dmDisplayFlags; public int dmDisplayFrequency;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool EnumDisplaySettingsW(string devName, int modeNum, ref DEVMODE dm);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int ChangeDisplaySettingsExW(string devName, ref DEVMODE dm, IntPtr hwnd, uint flags, IntPtr lParam);
}
"@
$dm = New-Object RDDispSet+DEVMODE
$dm.dmSize = [Runtime.InteropServices.Marshal]::SizeOf($dm)
if (-not [RDDispSet]::EnumDisplaySettingsW($null, -1, [ref]$dm)) { exit 1 }
$dm.dmPelsWidth = $targetW
$dm.dmPelsHeight = $targetH
$dm.dmFields = 0x00080000 -bor 0x00100000
$res = [RDDispSet]::ChangeDisplaySettingsExW($null, [ref]$dm, [IntPtr]::Zero, 0, [IntPtr]::Zero)
if ($res -ne 0) { exit 2 }
'{"ok":true}'
`;

function createDefaultBackend(platform) {
  return {
    list() {
      if (platform === 'darwin') {
        const helper = findMacHelperPath();
        if (!helper) return Promise.resolve({ supported: false, current: null, modes: [] });
        return new Promise((resolve, reject) => {
          execFile(helper, ['list'], { timeout: 6000 }, (err, stdout) => {
            if (err) return reject(err);
            try {
              const parsed = JSON.parse(stdout);
              resolve({
                supported: true,
                current: parsed.current,
                modes: parsed.modes || [],
              });
            } catch (parseErr) {
              reject(parseErr);
            }
          });
        });
      }
      if (platform === 'win32') {
        return new Promise((resolve, reject) => {
          execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', WIN_LIST_SCRIPT],
            { timeout: 10000, windowsHide: true },
            (err, stdout) => {
              if (err) return reject(err);
              try {
                const parsed = JSON.parse(stdout);
                resolve({
                  supported: true,
                  current: parsed.current,
                  modes: Array.isArray(parsed.modes) ? parsed.modes : parsed.modes ? [parsed.modes] : [],
                });
              } catch (parseErr) {
                reject(parseErr);
              }
            }
          );
        });
      }
      return Promise.resolve({ supported: false, current: null, modes: [] });
    },
    set({ width, height, hiDpi }) {
      if (platform === 'darwin') {
        const helper = findMacHelperPath();
        if (!helper) return Promise.reject(new Error('mac-display-helper binary missing'));
        return new Promise((resolve, reject) => {
          execFile(
            helper,
            ['set', String(width), String(height), hiDpi ? '1' : '0'],
            { timeout: 6000 },
            (err) => (err ? reject(err) : resolve({ ok: true }))
          );
        });
      }
      if (platform === 'win32') {
        return new Promise((resolve, reject) => {
          execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', WIN_SET_SCRIPT],
            {
              timeout: 10000,
              windowsHide: true,
              env: {
                ...process.env,
                RD_W: String(width),
                RD_H: String(height),
              },
            },
            (err) => (err ? reject(err) : resolve({ ok: true }))
          );
        });
      }
      return Promise.reject(new Error(`Display resize unsupported on ${platform}`));
    },
  };
}

class DisplayResizer {
  constructor({ platform = process.platform, backend = null } = {}) {
    this.platform = platform;
    this.backend = backend || createDefaultBackend(platform);
    this.originalMode = null;
  }

  hasOriginalMode() {
    return Boolean(this.originalMode);
  }

  async listModes() {
    try {
      const res = await this.backend.list();
      if (!res?.supported) {
        return { supported: false, current: null, modes: [], hasOriginal: this.hasOriginalMode() };
      }
      return {
        supported: true,
        current: res.current,
        modes: curateModes(res.current, res.modes),
        hasOriginal: this.hasOriginalMode(),
      };
    } catch (err) {
      return {
        supported: false,
        current: null,
        modes: [],
        hasOriginal: this.hasOriginalMode(),
        error: err?.message || String(err),
      };
    }
  }

  async applyMode(mode) {
    if (!isValidMode(mode)) {
      return { ok: false, error: 'Invalid resolution dimensions' };
    }
    const target = {
      width: Number(mode.width),
      height: Number(mode.height),
      hiDpi: Boolean(mode.hiDpi),
    };
    try {
      if (!this.originalMode) {
        const cur = await this.backend.list();
        if (cur?.supported && isValidMode(cur.current)) {
          this.originalMode = {
            width: Number(cur.current.width),
            height: Number(cur.current.height),
            hiDpi: Boolean(cur.current.hiDpi),
          };
        }
      }
      await this.backend.set(target);
      return { ok: true, current: target, hasOriginal: this.hasOriginalMode() };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async restoreOriginal() {
    if (!this.originalMode) {
      return { ok: true, restored: false };
    }
    const restoreTo = this.originalMode;
    this.originalMode = null;
    try {
      await this.backend.set(restoreTo);
      return { ok: true, restored: true, current: restoreTo };
    } catch (err) {
      return { ok: false, restored: false, error: err?.message || String(err) };
    }
  }
}

module.exports = {
  isValidMode,
  curateModes,
  DisplayResizer,
};
