/**
 * Tests for MetricsCollector - Real Metrics Collection
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MetricsCollector } from '../../../../src/mcp/metrics';

describe('MetricsCollector', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MetricsCollector.reset();
    MetricsCollector.initialize();
  });

  afterEach(() => {
    MetricsCollector.shutdown();
    vi.useRealTimers();
  });

  describe('initialization', () => {
    it('should initialize without error', () => {
      expect(() => MetricsCollector.initialize()).not.toThrow();
    });

    it('should handle multiple initialize calls gracefully', () => {
      MetricsCollector.initialize();
      MetricsCollector.initialize();
      expect(true).toBe(true);
    });
  });

  describe('resource stats', () => {
    it('should return CPU usage as a percentage', () => {
      const stats = MetricsCollector.getProcessResourceStats();
      expect(stats.cpu).toBeGreaterThanOrEqual(0);
      expect(stats.cpu).toBeLessThanOrEqual(100);
    });

    it('should return memory usage as a percentage', () => {
      const stats = MetricsCollector.getProcessResourceStats();
      expect(stats.memory).toBeGreaterThanOrEqual(0);
      expect(stats.memory).toBeLessThanOrEqual(100);
    });

    it('should return numeric values for CPU and memory', () => {
      const stats = MetricsCollector.getProcessResourceStats();
      expect(typeof stats.cpu).toBe('number');
      expect(typeof stats.memory).toBe('number');
      expect(Number.isNaN(stats.cpu)).toBe(false);
      expect(Number.isNaN(stats.memory)).toBe(false);
    });
  });

  // #1763: the task-tracking API (startTask/completeTask, createTaskTracker,
  // getAgentTaskStats, worker and retry figures) had no caller in the task
  // path and was removed. Only the process resource figures remain.
  it('no longer exposes the unfed task-tracking API', () => {
    const api = MetricsCollector as unknown as Record<string, unknown>;
    for (const name of [
      'startTask', 'completeTask', 'recordRetry', 'getAgentTaskStats', 'getRetryStats',
      'getWorkersUsed', 'getWorkerEfficiency', 'getLoadBalanceScore', 'getRecordedTaskCount',
      'getAverageExecutionTime', 'recordSuccessfulRetry', 'recordMaxRetriesReached',
    ]) {
      expect(api[name], name).toBeUndefined();
    }
  });

  it('reset keeps the collector usable', () => {
    MetricsCollector.reset();
    const stats = MetricsCollector.getProcessResourceStats();
    expect(Number.isFinite(stats.cpu)).toBe(true);
    expect(Number.isFinite(stats.memory)).toBe(true);
  });
});
