import { EventEmitter } from 'node:events';

export interface PresenceManagerOptions {
  staleTimeoutMs?: number;
  nowFn?: () => number;
}

export interface ViewerStateInput {
  visible?: boolean;
  active?: boolean;
}

interface ViewerRecord {
  visible: boolean;
  active: boolean;
  lastPongAt: number;
}

const DEFAULT_STALE_TIMEOUT_MS = 25_000;

/**
 * Tracks connected viewer WebSocket sessions, computing `activeCount` strictly
 * from viewers that are both `visible` and `active`, and evicting stale clients
 * whose last heartbeat pong exceeds `staleTimeoutMs`.
 */
export class PresenceManager extends EventEmitter {
  private readonly staleTimeoutMs: number;
  private readonly nowFn: () => number;
  private readonly viewers = new Map<string, ViewerRecord>();

  constructor(options: PresenceManagerOptions = {}) {
    super();
    this.staleTimeoutMs = options.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  addViewer(id: string, initial: ViewerStateInput = {}): void {
    const prevCount = this.getActiveCount();
    this.viewers.set(id, {
      visible: initial.visible ?? true,
      active: initial.active ?? true,
      lastPongAt: this.nowFn(),
    });
    this.emitIfChanged(prevCount);
  }

  removeViewer(id: string): void {
    if (!this.viewers.has(id)) {
      return;
    }
    const prevCount = this.getActiveCount();
    this.viewers.delete(id);
    this.emitIfChanged(prevCount);
  }

  setVisibility(id: string, visible: boolean): void {
    const viewer = this.viewers.get(id);
    if (!viewer || viewer.visible === visible) {
      return;
    }
    const prevCount = this.getActiveCount();
    viewer.visible = visible;
    this.emitIfChanged(prevCount);
  }

  setActivity(id: string, active: boolean): void {
    const viewer = this.viewers.get(id);
    if (!viewer || viewer.active === active) {
      return;
    }
    const prevCount = this.getActiveCount();
    viewer.active = active;
    this.emitIfChanged(prevCount);
  }

  markPong(id: string): void {
    const viewer = this.viewers.get(id);
    if (!viewer) {
      return;
    }
    viewer.lastPongAt = this.nowFn();
  }

  evictStale(nowMs?: number): string[] {
    const now = nowMs ?? this.nowFn();
    const prevCount = this.getActiveCount();
    const evicted: string[] = [];

    for (const [id, viewer] of this.viewers.entries()) {
      if (now - viewer.lastPongAt > this.staleTimeoutMs) {
        this.viewers.delete(id);
        evicted.push(id);
      }
    }

    if (evicted.length > 0) {
      this.emitIfChanged(prevCount);
    }

    return evicted;
  }

  getActiveCount(): number {
    let count = 0;
    for (const viewer of this.viewers.values()) {
      if (viewer.visible && viewer.active) {
        count += 1;
      }
    }
    return count;
  }

  getTotalCount(): number {
    return this.viewers.size;
  }

  private emitIfChanged(prevCount: number): void {
    const nextCount = this.getActiveCount();
    if (nextCount !== prevCount) {
      this.emit('activeCountChanged', nextCount, prevCount);
    }
  }
}
