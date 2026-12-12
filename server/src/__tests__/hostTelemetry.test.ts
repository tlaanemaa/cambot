import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostTelemetrySampler } from '../telemetry/hostTelemetry.js';

describe('HostTelemetrySampler', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it('reads thermal file millidegrees and converts to Celsius rounded to 0.1C', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-telemetry-'));
    tempDirs.push(dir);
    const thermalPath = path.join(dir, 'temp');
    await fs.writeFile(thermalPath, '48215\n', 'utf8');

    const sampler = new HostTelemetrySampler({ thermalPath });
    const sample = await sampler.sample();

    expect(sample.cpuTempC).toBe(48.2);
  });

  it('returns cpuTempC: null when thermal file is missing or empty/invalid', async () => {
    const missingSampler = new HostTelemetrySampler({
      thermalPath: path.join(os.tmpdir(), 'nonexistent-cambot-thermal-file-xyz'),
    });
    expect((await missingSampler.sample()).cpuTempC).toBeNull();

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cambot-telemetry-'));
    tempDirs.push(dir);
    const emptyPath = path.join(dir, 'empty-temp');
    await fs.writeFile(emptyPath, '   \n', 'utf8');
    const emptySampler = new HostTelemetrySampler({ thermalPath: emptyPath });
    expect((await emptySampler.sample()).cpuTempC).toBeNull();
  });

  it('returns finite CPU %, positive memory, and non-negative uptimes', async () => {
    const sampler = new HostTelemetrySampler({
      thermalPath: path.join(os.tmpdir(), 'nonexistent-cambot-thermal-file-xyz'),
      startTimeMs: Date.now() - 5000,
    });
    const sample = await sampler.sample();

    expect(Number.isFinite(sample.cpuPercent)).toBe(true);
    expect(sample.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(sample.cpuPercent).toBeLessThanOrEqual(100);
    expect(sample.memTotalMb).toBeGreaterThan(0);
    expect(sample.memUsedMb).toBeGreaterThanOrEqual(0);
    expect(sample.hostUptimeSec).toBeGreaterThanOrEqual(0);
    expect(sample.appUptimeSec).toBeGreaterThanOrEqual(4);
  });
});
