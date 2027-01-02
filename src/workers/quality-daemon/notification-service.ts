/**
 * IMP-10: QE Quality Daemon — Notification Service
 *
 * Delivers notifications via:
 * - File-based: JSON files in `.agentic-qe/notifications/`
 * - Webhook: POST to configured URL through the shared outbound URL guard
 *   (#1781): all DNS records checked and the connection pinned to them,
 *   redirects re-checked on each hop, deadline and body cap. Loopback and
 *   private receivers need AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1; link-local and
 *   metadata addresses are always refused.
 *
 * Notification types: gate_failure, coverage_drop, flaky_detected, suggestion_available,
 * ci_failure, ci_recovered, daemon_health
 */

import { writeFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { getProjectStorePath } from '../../kernel/project-root.js';
import {
  guardedFetch,
  privateOutboundUrlsAllowed,
  type OutboundGuard,
} from '../../shared/security/outbound-url-guard.js';

export type NotificationType =
  | 'gate_failure'
  | 'coverage_drop'
  | 'flaky_detected'
  | 'suggestion_available'
  | 'ci_failure'
  | 'ci_recovered'
  | 'daemon_health';

export interface Notification {
  readonly id: string;
  readonly type: NotificationType;
  readonly title: string;
  readonly message: string;
  readonly severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  readonly timestamp: number;
  readonly metadata?: Record<string, unknown>;
  readonly read: boolean;
}

export interface NotificationServiceOptions {
  /** Directory for file-based notifications */
  notificationsDir?: string;
  /** Maximum stored notifications (oldest pruned) */
  maxNotifications?: number;
  /** Webhook URL for push notifications (optional) */
  webhookUrl?: string;
  /** Test seam: the outbound guard to send webhooks through. */
  outboundGuard?: Pick<OutboundGuard, 'fetch'>;
}

const WEBHOOK_TIMEOUT_MS = 5000;
/** A webhook reply is only checked for its status; keep the body small. */
const WEBHOOK_MAX_RESPONSE_BYTES = 64 * 1024;

const DEFAULTS = {
  maxNotifications: 200,
};

export class NotificationService {
  private notificationsDir: string;
  private maxNotifications: number;
  private webhookUrl: string | undefined;
  private readonly webhookFetch: OutboundGuard['fetch'];
  private _sentCount = 0;

  constructor(options?: NotificationServiceOptions) {
    this.notificationsDir = options?.notificationsDir ?? getProjectStorePath('notifications');
    this.maxNotifications = options?.maxNotifications ?? DEFAULTS.maxNotifications;
    this.webhookUrl = options?.webhookUrl;
    this.webhookFetch = options?.outboundGuard?.fetch ?? guardedFetch;
  }

  get sentCount(): number {
    return this._sentCount;
  }

  /**
   * Initialize the notifications directory.
   */
  initialize(): void {
    mkdirSync(this.notificationsDir, { recursive: true });
  }

  /**
   * Send a notification.
   */
  async send(notification: Omit<Notification, 'id' | 'timestamp' | 'read'>): Promise<Notification> {
    const full: Notification = {
      ...notification,
      id: `notif-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now(),
      read: false,
    };

    // File-based delivery
    this.writeToFile(full);

    // Webhook delivery (if configured)
    if (this.webhookUrl) {
      await this.sendWebhook(full);
    }

    this._sentCount++;
    this.pruneOldNotifications();

    return full;
  }

  /**
   * List recent notifications.
   */
  list(options?: { unreadOnly?: boolean; limit?: number; type?: NotificationType }): Notification[] {
    const limit = options?.limit ?? 50;

    try {
      const files = readdirSync(this.notificationsDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .reverse(); // newest first

      const notifications: Notification[] = [];
      for (const file of files) {
        if (notifications.length >= limit) break;

        try {
          const content = readFileSync(
            join(this.notificationsDir, file),
            'utf-8'
          );
          const notif = JSON.parse(content) as Notification;

          if (options?.unreadOnly && notif.read) continue;
          if (options?.type && notif.type !== options.type) continue;

          notifications.push(notif);
        } catch {
          // corrupt file, skip
        }
      }

      return notifications;
    } catch {
      return [];
    }
  }

  /**
   * Mark a notification as read.
   */
  markRead(id: string): boolean {
    try {
      // Exact suffix match to prevent substring collisions (Finding 4)
      const files = readdirSync(this.notificationsDir).filter((f) =>
        f.endsWith(`-${id}.json`)
      );
      if (files.length === 0) return false;

      const filePath = join(this.notificationsDir, files[0]);
      const content = JSON.parse(readFileSync(filePath, 'utf-8')) as Notification;
      const updated = { ...content, read: true };
      writeFileSync(filePath, JSON.stringify(updated, null, 2));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Clear all notifications.
   */
  clear(): number {
    try {
      const files = readdirSync(this.notificationsDir).filter((f) =>
        f.endsWith('.json')
      );
      for (const file of files) {
        unlinkSync(join(this.notificationsDir, file));
      }
      return files.length;
    } catch {
      return 0;
    }
  }

  // ============================================================================
  // Private
  // ============================================================================

  private writeToFile(notification: Notification): void {
    try {
      mkdirSync(this.notificationsDir, { recursive: true });
      const filename = `${notification.timestamp}-${notification.id}.json`;
      const filePath = join(this.notificationsDir, filename);
      writeFileSync(filePath, JSON.stringify(notification, null, 2));
    } catch (err) {
      console.debug('[NotificationService] Failed to write notification:', err);
    }
  }

  private async sendWebhook(notification: Notification): Promise<void> {
    if (!this.webhookUrl) return;

    try {
      // #1781: one guard for the CLI daemon and the MCP background worker.
      // The opt-in is read per send, from the operator's environment.
      const response = await this.webhookFetch(
        this.webhookUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(notification),
        },
        {
          allowPrivateNetwork: privateOutboundUrlsAllowed(),
          timeoutMs: WEBHOOK_TIMEOUT_MS,
          maxResponseBytes: WEBHOOK_MAX_RESPONSE_BYTES,
        },
      );

      if (!response.ok) {
        console.debug(
          `[NotificationService] Webhook returned ${response.status}`
        );
      }
    } catch (err) {
      if ((err as { code?: unknown })?.code === 'OUTBOUND_URL_BLOCKED') {
        // The URL can carry a token; report the origin only.
        console.warn(
          `[NotificationService] Webhook to ${safeOrigin(this.webhookUrl)} refused: ${(err as Error).message}. ` +
            'Set AQE_ALLOW_PRIVATE_OUTBOUND_URLS=1 to deliver to a loopback or private-network receiver.',
        );
        return;
      }
      console.debug('[NotificationService] Webhook delivery failed:', err);
    }
  }

  private pruneOldNotifications(): void {
    try {
      const files = readdirSync(this.notificationsDir)
        .filter((f) => f.endsWith('.json'))
        .sort();

      if (files.length <= this.maxNotifications) return;

      const toRemove = files.slice(0, files.length - this.maxNotifications);
      for (const file of toRemove) {
        unlinkSync(join(this.notificationsDir, file));
      }
    } catch {
      // best-effort pruning
    }
  }
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '(invalid url)';
  }
}
