import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

const sharedTypesPath = path.join(repoRoot, 'shared', 'dist', 'types.js');
if (!fs.existsSync(sharedTypesPath)) {
  console.log('[dev] shared/dist/types.js missing; building @cambot/shared...');
  const buildResult = spawnSync(npmCmd, ['run', 'build', '--workspace=shared'], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: isWin,
  });
  if (buildResult.status !== 0) {
    process.exit(buildResult.status ?? 1);
  }
}

function attachPrefixedOutput(stream, prefix, target) {
  if (!stream) {
    return;
  }
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      target.write(`${prefix} ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (buffer.length > 0) {
      target.write(`${prefix} ${buffer}\n`);
      buffer = '';
    }
  });
}

function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) {
    return;
  }
  if (isWin) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  child.kill('SIGTERM');
}

const serverChild = spawn(npmCmd, ['run', 'dev', '--workspace=server'], {
  cwd: repoRoot,
  stdio: ['ignore', 'pipe', 'pipe'],
  shell: isWin,
});

const webChild = spawn(npmCmd, ['run', 'dev', '--workspace=web'], {
  cwd: repoRoot,
  stdio: ['ignore', 'pipe', 'pipe'],
  shell: isWin,
});

attachPrefixedOutput(serverChild.stdout, '[server]', process.stdout);
attachPrefixedOutput(serverChild.stderr, '[server]', process.stderr);
attachPrefixedOutput(webChild.stdout, '[web]', process.stdout);
attachPrefixedOutput(webChild.stderr, '[web]', process.stderr);

let shuttingDown = false;
let remaining = 2;
let forceExitTimer = null;

function shutdown(reason, code = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  process.exitCode = code;
  if (reason) {
    console.log(`[dev] Stopping processes (${reason})...`);
  }
  terminateChild(serverChild);
  terminateChild(webChild);

  forceExitTimer = setTimeout(() => {
    process.exit(process.exitCode ?? code);
  }, 5000);
  forceExitTimer.unref();
}

function watchChild(name, child) {
  let settled = false;
  const finishChild = () => {
    if (settled) {
      return;
    }
    settled = true;
    remaining -= 1;
    if (remaining <= 0 && forceExitTimer) {
      clearTimeout(forceExitTimer);
      forceExitTimer = null;
    }
  };

  child.on('close', (code, signal) => {
    if (!shuttingDown) {
      const detail = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      const unexpectedCode = code && code !== 0 ? code : 1;
      shutdown(`${name} exited with ${detail}`, unexpectedCode);
    }
    finishChild();
  });

  child.on('error', (err) => {
    console.error(`[dev] Failed to start ${name}: ${err.message}`);
    shutdown(`${name} spawn error`, 1);
    finishChild();
  });
}

watchChild('server', serverChild);
watchChild('web', webChild);

process.once('SIGINT', () => shutdown('SIGINT', 0));
process.once('SIGTERM', () => shutdown('SIGTERM', 0));
