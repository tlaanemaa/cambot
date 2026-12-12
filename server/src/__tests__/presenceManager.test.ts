import { describe, expect, it, vi } from 'vitest';
import { PresenceManager } from '../lifecycle/presenceManager.js';

describe('PresenceManager', () => {
  it('tracks activeCount strictly as visible && active while keeping totalCount accurate', () => {
    const manager = new PresenceManager();
    const events: Array<{ nextCount: number; prevCount: number }> = [];
    manager.on('activeCountChanged', (nextCount: number, prevCount: number) => {
      events.push({ nextCount, prevCount });
    });

    manager.addViewer('v1');
    expect(manager.getActiveCount()).toBe(1);
    expect(manager.getTotalCount()).toBe(1);

    manager.addViewer('v2', { visible: false, active: true });
    expect(manager.getActiveCount()).toBe(1);
    expect(manager.getTotalCount()).toBe(2);

    manager.setVisibility('v2', true);
    expect(manager.getActiveCount()).toBe(2);
    expect(manager.getTotalCount()).toBe(2);

    manager.setActivity('v1', false);
    expect(manager.getActiveCount()).toBe(1);
    expect(manager.getTotalCount()).toBe(2);

    // Hiding an already-idle viewer does not alter activeCount
    manager.setVisibility('v1', false);
    expect(manager.getActiveCount()).toBe(1);
    expect(manager.getTotalCount()).toBe(2);

    manager.removeViewer('v2');
    expect(manager.getActiveCount()).toBe(0);
    expect(manager.getTotalCount()).toBe(1);

    // Unknown viewer operations are safe no-ops
    manager.removeViewer('unknown');
    manager.setVisibility('unknown', true);
    manager.setActivity('unknown', true);
    manager.markPong('unknown');

    expect(events).toEqual([
      { nextCount: 1, prevCount: 0 },
      { nextCount: 2, prevCount: 1 },
      { nextCount: 1, prevCount: 2 },
      { nextCount: 0, prevCount: 1 },
    ]);
  });

  it('evicts stale viewers after 25s while keeping markPong-refreshed viewers alive', () => {
    let now = 1_000;
    const manager = new PresenceManager({ nowFn: () => now });
    const onChange = vi.fn();
    manager.on('activeCountChanged', onChange);

    manager.addViewer('stale-viewer');
    manager.addViewer('live-viewer');
    expect(manager.getActiveCount()).toBe(2);
    expect(manager.getTotalCount()).toBe(2);

    now = 16_000;
    manager.markPong('live-viewer');

    // Exactly at 25_000ms elapsed since t=1_000 (not strictly older than 25_000ms)
    now = 26_000;
    expect(manager.evictStale()).toEqual([]);
    expect(manager.getActiveCount()).toBe(2);

    // Older than 25_000ms -> evicts stale-viewer, preserves live-viewer
    now = 26_001;
    expect(manager.evictStale()).toEqual(['stale-viewer']);
    expect(manager.getActiveCount()).toBe(1);
    expect(manager.getTotalCount()).toBe(1);
    expect(onChange).toHaveBeenLastCalledWith(1, 2);

    // Once live-viewer passes 25s without pong, it is evicted too
    now = 41_001;
    expect(manager.evictStale()).toEqual(['live-viewer']);
    expect(manager.getActiveCount()).toBe(0);
    expect(manager.getTotalCount()).toBe(0);
    expect(onChange).toHaveBeenLastCalledWith(0, 1);
  });

  it('emits activeCountChanged once per evictStale batch and supports re-adding a viewer id', () => {
    let now = 0;
    const manager = new PresenceManager({ staleTimeoutMs: 10_000, nowFn: () => now });
    const onChange = vi.fn();
    manager.on('activeCountChanged', onChange);

    manager.addViewer('v1');
    manager.addViewer('v2');
    manager.addViewer('v3', { visible: false, active: true });
    expect(manager.getTotalCount()).toBe(3);
    expect(manager.getActiveCount()).toBe(2);

    // Re-adding existing viewer updates its state without duplicating totalCount
    manager.addViewer('v1', { visible: true, active: false });
    expect(manager.getTotalCount()).toBe(3);
    expect(manager.getActiveCount()).toBe(1);

    onChange.mockClear();
    now = 10_001;
    const evicted = manager.evictStale();
    expect(evicted).toEqual(['v1', 'v2', 'v3']);
    expect(manager.getTotalCount()).toBe(0);
    expect(manager.getActiveCount()).toBe(0);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(0, 1);
  });
});
