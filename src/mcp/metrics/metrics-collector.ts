/**
 * Agentic QE v3 - Real Metrics Collector
 * Collects actual process resource metrics instead of fake Math.random() values
 *
 * Tracks:
 * - CPU usage via process.cpuUsage()
 * - Memory usage via process.memoryUsage()
 *
 * Per-agent task figures come from the Queen's task records, not from this
 * collector (#1748, #1755). Its task-tracking API had no caller in the task
 * path, so it was removed (#1763).
 */

export interface ResourceSnapshot {
  timestamp: number;
  cpuUser: number; // microseconds
  cpuSystem: number; // microseconds
  memoryHeapUsed: number; // bytes
  memoryHeapTotal: number; // bytes
  memoryExternal: number; // bytes
  memoryRss: number; // bytes
}

// Configuration
const RESOURCE_SNAPSHOT_INTERVAL_MS = 1000;
const MAX_RESOURCE_SNAPSHOTS = 60; // Keep 1 minute of snapshots

/**
 * Singleton MetricsCollector for tracking real metrics across the system
 */
class MetricsCollectorImpl {
  private resourceSnapshots: ResourceSnapshot[] = [];
  private lastCpuUsage: NodeJS.CpuUsage | null = null;
  private snapshotInterval: ReturnType<typeof setInterval> | null = null;
  private initialized = false;

  /**
   * Initialize the metrics collector and start resource monitoring
   */
  initialize(): void {
    if (this.initialized) return;
    this.initialized = true;

    // Take initial CPU snapshot
    this.lastCpuUsage = process.cpuUsage();

    // Start periodic resource snapshots
    this.snapshotInterval = setInterval(() => {
      this.takeResourceSnapshot();
    }, RESOURCE_SNAPSHOT_INTERVAL_MS);

    // Don't prevent process from exiting
    if (this.snapshotInterval.unref) {
      this.snapshotInterval.unref();
    }
  }

  /**
   * Stop the metrics collector
   */
  shutdown(): void {
    if (this.snapshotInterval) {
      clearInterval(this.snapshotInterval);
      this.snapshotInterval = null;
    }
    this.initialized = false;
  }

  /**
   * Get current CPU usage percentage
   */
  getCpuUsagePercent(): number {
    this.ensureInitialized();

    if (!this.lastCpuUsage) {
      this.lastCpuUsage = process.cpuUsage();
      return 0;
    }

    const currentUsage = process.cpuUsage(this.lastCpuUsage);
    this.lastCpuUsage = process.cpuUsage();

    // Total CPU time in microseconds
    const totalCpuTime = currentUsage.user + currentUsage.system;

    // Convert to percentage (assuming 1 second sample interval)
    // CPU usage = (cpu time / elapsed time) * 100
    const elapsedMs = RESOURCE_SNAPSHOT_INTERVAL_MS;
    const elapsedMicros = elapsedMs * 1000;

    const cpuPercent = (totalCpuTime / elapsedMicros) * 100;

    // Cap at 100% and floor at 0%
    return Math.min(100, Math.max(0, cpuPercent));
  }

  /**
   * Get current memory usage percentage
   */
  getMemoryUsagePercent(): number {
    const memUsage = process.memoryUsage();

    // Heap usage as percentage of heap total
    const heapUsedPercent = (memUsage.heapUsed / memUsage.heapTotal) * 100;

    return Math.min(100, Math.max(0, heapUsedPercent));
  }

  /**
   * CPU and heap usage of this (MCP server) process. Agents run in-process,
   * so this is not a per-agent measurement (#1695).
   */
  getProcessResourceStats(): { cpu: number; memory: number } {
    return {
      cpu: this.getCpuUsagePercent(),
      memory: this.getMemoryUsagePercent(),
    };
  }

  /**
   * Reset all metrics (useful for testing)
   */
  reset(): void {
    this.resourceSnapshots = [];
    this.lastCpuUsage = null;
  }

  // Private helper methods

  private ensureInitialized(): void {
    if (!this.initialized) {
      this.initialize();
    }
  }

  private takeResourceSnapshot(): void {
    const memUsage = process.memoryUsage();
    const cpuUsage = process.cpuUsage();

    const snapshot: ResourceSnapshot = {
      timestamp: Date.now(),
      cpuUser: cpuUsage.user,
      cpuSystem: cpuUsage.system,
      memoryHeapUsed: memUsage.heapUsed,
      memoryHeapTotal: memUsage.heapTotal,
      memoryExternal: memUsage.external,
      memoryRss: memUsage.rss,
    };

    this.resourceSnapshots.push(snapshot);

    // Keep only the most recent snapshots
    if (this.resourceSnapshots.length > MAX_RESOURCE_SNAPSHOTS) {
      this.resourceSnapshots.shift();
    }
  }
}

// Export singleton instance
export const MetricsCollector = new MetricsCollectorImpl();

// Export class for testing
export { MetricsCollectorImpl };
