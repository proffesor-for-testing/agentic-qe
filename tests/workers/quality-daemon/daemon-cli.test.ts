/**
 * Tests for the QE Quality Daemon CLI commands (IMP-10).
 */

import { describe, it, expect } from 'vitest';
import { createDaemonCommand, formatCIHealth, formatCoverageHealth } from '../../../src/cli/commands/daemon';

describe('Daemon CLI Command', () => {
  it('creates a commander Command with name "daemon"', () => {
    const cmd = createDaemonCommand();
    expect(cmd.name()).toBe('daemon');
  });

  it('has start, stop, status, notifications, and clear-notifications subcommands', () => {
    const cmd = createDaemonCommand();
    const subcommands = cmd.commands.map((c) => c.name());

    expect(subcommands).toContain('start');
    expect(subcommands).toContain('stop');
    expect(subcommands).toContain('status');
    expect(subcommands).toContain('notifications');
    expect(subcommands).toContain('clear-notifications');
  });

  it('start command has --tick-interval and --ci-interval options', () => {
    const cmd = createDaemonCommand();
    const start = cmd.commands.find((c) => c.name() === 'start')!;
    const optionNames = start.options.map((o) => o.long);

    expect(optionNames).toContain('--tick-interval');
    expect(optionNames).toContain('--ci-interval');
  });

  it('notifications command has --unread, --limit, and --type options', () => {
    const cmd = createDaemonCommand();
    const notifs = cmd.commands.find((c) => c.name() === 'notifications')!;
    const optionNames = notifs.options.map((o) => o.long);

    expect(optionNames).toContain('--unread');
    expect(optionNames).toContain('--limit');
    expect(optionNames).toContain('--type');
  });

  // #1610: an unknown CI health is shown as unknown with its reason, never as a percentage.
  describe('formatCIHealth', () => {
    const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');

    it('shows a measured score as a percentage', () => {
      expect(strip(formatCIHealth({ ciHealth: 87, ciHealthReason: undefined }))).toBe('87%');
    });

    it('shows an unknown score as unknown with the reason', () => {
      const out = strip(formatCIHealth({ ciHealth: null, ciHealthReason: 'gh_missing: gh CLI not found on PATH' }));
      expect(out).toBe('unknown (gh_missing: gh CLI not found on PATH)');
      expect(out).not.toMatch(/\d+%/);
    });

    it('shows an unknown score before the first check', () => {
      expect(strip(formatCIHealth({ ciHealth: null, ciHealthReason: undefined }))).toBe('unknown (not checked yet)');
    });
  });

  // #1624: an unknown coverage health is shown as unknown with its reason, never as a percentage.
  describe('formatCoverageHealth', () => {
    const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');

    it('shows a measured score as a percentage', () => {
      expect(strip(formatCoverageHealth({ coverageHealth: 72, coverageHealthReason: undefined }))).toBe('72%');
    });

    it('shows an unknown score as unknown with the reason', () => {
      const out = strip(formatCoverageHealth({ coverageHealth: null, coverageHealthReason: 'not measured yet' }));
      expect(out).toBe('unknown (not measured yet)');
      expect(out).not.toMatch(/\d+%/);
    });

    it('defaults the reason when none is given', () => {
      expect(strip(formatCoverageHealth({ coverageHealth: null, coverageHealthReason: undefined }))).toBe('unknown (not measured yet)');
    });
  });
});
