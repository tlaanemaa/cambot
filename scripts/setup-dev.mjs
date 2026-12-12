import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GO2RTC_VERSION = 'v1.9.9';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const toolsDir = path.join(repoRoot, '.tools');

const isWin = process.platform === 'win32';
const binaryName = isWin ? 'go2rtc.exe' : 'go2rtc';
const targetBinaryPath = path.join(toolsDir, binaryName);

function resolveReleaseAsset(platform, arch) {
  if (platform === 'win32' && arch === 'x64') {
    return { asset: 'go2rtc_win64.zip', isZip: true };
  }
  if (platform === 'linux' && arch === 'x64') {
    return { asset: 'go2rtc_linux_amd64', isZip: false };
  }
  if (platform === 'linux' && arch === 'arm64') {
    return { asset: 'go2rtc_linux_arm64', isZip: false };
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return { asset: 'go2rtc_mac_arm64', isZip: false };
  }
  if (platform === 'darwin' && arch === 'x64') {
    return { asset: 'go2rtc_mac_amd64', isZip: false };
  }
  return null;
}

async function downloadFile(url, destPath) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} while downloading ${url}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  fs.writeFileSync(destPath, Buffer.from(arrayBuffer));
}

function escapePowerShellLiteral(value) {
  return value.replace(/'/g, "''");
}

function checkFfmpeg() {
  const result = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  if (!result.error && result.status === 0) {
    console.log('[setup:dev] ffmpeg is available on PATH.');
    return;
  }

  console.warn('[setup:dev] ffmpeg was not found on PATH.');
  if (process.platform === 'win32') {
    console.warn('  Install on Windows: winget install Gyan.FFmpeg');
    console.warn('  Then restart your terminal so PATH refreshes (or run with CAMERA_MODE=mock).');
  } else if (process.platform === 'linux') {
    console.warn('  Install on Debian/Ubuntu/Raspberry Pi OS: sudo apt install ffmpeg');
  } else if (process.platform === 'darwin') {
    console.warn('  Install on macOS: brew install ffmpeg');
  } else {
    console.warn('  Install ffmpeg and ensure it is available on PATH, or run with CAMERA_MODE=mock.');
  }
}

async function ensureGo2rtc() {
  fs.mkdirSync(toolsDir, { recursive: true });

  if (fs.existsSync(targetBinaryPath)) {
    console.log(`[setup:dev] go2rtc is ready at ${targetBinaryPath}`);
    return;
  }

  const release = resolveReleaseAsset(process.platform, process.arch);
  if (!release) {
    throw new Error(
      `Unsupported platform/architecture (${process.platform}/${process.arch}) for automatic go2rtc download.`,
    );
  }

  const url = `https://github.com/AlexxIT/go2rtc/releases/download/${GO2RTC_VERSION}/${release.asset}`;
  console.log(`[setup:dev] Downloading go2rtc ${GO2RTC_VERSION} (${release.asset})...`);

  if (release.isZip) {
    const zipPath = path.join(toolsDir, release.asset);
    try {
      await downloadFile(url, zipPath);
      const psCommand = `Expand-Archive -LiteralPath '${escapePowerShellLiteral(zipPath)}' -DestinationPath '${escapePowerShellLiteral(toolsDir)}' -Force`;
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCommand], {
        stdio: 'inherit',
      });
    } finally {
      if (fs.existsSync(zipPath)) {
        fs.unlinkSync(zipPath);
      }
    }
    if (!fs.existsSync(targetBinaryPath)) {
      throw new Error(`Expected ${targetBinaryPath} after extracting ${release.asset}`);
    }
  } else {
    await downloadFile(url, targetBinaryPath);
    fs.chmodSync(targetBinaryPath, 0o755);
  }

  console.log(`[setup:dev] Installed go2rtc ${GO2RTC_VERSION} to ${targetBinaryPath}`);
}

async function main() {
  try {
    await ensureGo2rtc();
    checkFfmpeg();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[setup:dev] Error: ${message}`);
    process.exit(1);
  }
}

await main();
