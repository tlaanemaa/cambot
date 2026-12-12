import fs from 'node:fs/promises';
import os from 'node:os';
import type { HostTelemetry } from '@cambot/shared';

interface CpuSnapshot {
  idle: number;
  total: number;
}

const DEFAULT_THERMAL_PATH = '/sys/class/thermal/thermal_zone0/temp';
const BYTES_PER_MIB = 1024 * 1024;

function readCpuSnapshot(): CpuSnapshot {
  let idle = 0;
  let total = 0;

  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total +=
      cpu.times.user +
      cpu.times.nice +
      cpu.times.sys +
      cpu.times.idle +
      cpu.times.irq;
  }

  return { idle, total };
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const rounded = Math.round(value * 10) / 10;
  return Math.min(100, Math.max(0, rounded));
}

async function readMemAvailableBytes(): Promise<number | null> {
  try {
    const raw = await fs.readFile('/proc/meminfo', 'utf8');
    const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(raw);
    if (!match) {
      return null;
    }
    const kb = Number(match[1]);
    return Number.isFinite(kb) ? kb * 1024 : null;
  } catch {
    return null;
  }
}

/**
 * Samples host CPU utilization (via `os.cpus()` deltas), SoC thermal sensor,
 * memory consumption, and host/application uptime.
 */
export class HostTelemetrySampler {
  private readonly thermalPath: string;
  private readonly startTimeMs: number;
  private prevCpu: CpuSnapshot;

  constructor(options?: { thermalPath?: string; startTimeMs?: number }) {
    this.thermalPath = options?.thermalPath ?? DEFAULT_THERMAL_PATH;
    this.startTimeMs = options?.startTimeMs ?? Date.now();
    this.prevCpu = readCpuSnapshot();
  }

  private sampleCpuPercent(): number {
    const current = readCpuSnapshot();
    const deltaTotal = current.total - this.prevCpu.total;
    const deltaIdle = current.idle - this.prevCpu.idle;
    this.prevCpu = current;

    if (deltaTotal > 0) {
      return clampPercent(((deltaTotal - deltaIdle) / deltaTotal) * 100);
    }
    if (current.total > 0) {
      return clampPercent(((current.total - current.idle) / current.total) * 100);
    }
    return 0;
  }

  private async sampleCpuTempC(): Promise<number | null> {
    try {
      const raw = await fs.readFile(this.thermalPath, 'utf8');
      const trimmed = raw.trim();
      if (trimmed.length === 0) {
        return null;
      }
      const milliC = Number(trimmed);
      if (!Number.isFinite(milliC)) {
        return null;
      }
      return Math.round((milliC / 1000) * 10) / 10;
    } catch {
      return null;
    }
  }

  async sample(): Promise<HostTelemetry> {
    const cpuPercent = this.sampleCpuPercent();
    const [cpuTempC, memAvailableBytes] = await Promise.all([
      this.sampleCpuTempC(),
      readMemAvailableBytes(),
    ]);

    const totalBytes = os.totalmem();
    const freeBytes = memAvailableBytes ?? os.freemem();
    const memTotalMb = Math.max(1, Math.round(totalBytes / BYTES_PER_MIB));
    const memUsedMb = Math.min(
      memTotalMb,
      Math.max(0, Math.round((totalBytes - freeBytes) / BYTES_PER_MIB)),
    );

    const hostUptimeSec = Math.max(0, Math.floor(os.uptime()));
    const appUptimeSec = Math.max(0, Math.floor((Date.now() - this.startTimeMs) / 1000));

    return {
      cpuPercent,
      cpuTempC,
      memUsedMb,
      memTotalMb,
      hostUptimeSec,
      appUptimeSec,
    };
  }
}
