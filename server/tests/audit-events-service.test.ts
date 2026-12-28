/**
 * Audit trail service tests (issue #124 X2).
 *
 * Verifies:
 * - recordAuditEvent appends one sanitized event, resolves organizationId from membership when
 *   omitted, strips sensitive keys (password/token/secret/cookie/hash) from metadata, and
 *   truncates oversized strings;
 * - storage write errors never throw or block callers and increment the exported Prometheus
 *   counter `papyrus_audit_write_failures_total`;
 * - CSV formatting escapes quotes/newlines and neutralizes spreadsheet formula prefixes;
 * - retention purge helper counts removed rows and handles errors safely.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  escapeCsvCell,
  formatAuditEventsCsv,
  recordAuditEvent,
  requestAuditContext,
  runAuditRetentionPurge,
  sanitizeAuditMetadata,
  type AuditEventStorage,
} from '../services/audit-events.js';
import { register } from '../services/metrics.js';

describe('audit-events service (issue #124 X2)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('strips sensitive keys and bounds metadata depth and string length', () => {
    const cleaned = sanitizeAuditMetadata({
      role: 'admin',
      password: 'secret-value',
      resetToken: 'tok_123',
      nested: {
        ok: true,
        apiKey: 'sk-live',
        cookieHeader: 'a=b',
        longText: 'x'.repeat(400),
      },
    });

    expect(cleaned).toEqual({
      role: 'admin',
      nested: {
        ok: true,
        longText: 'x'.repeat(256),
      },
    });
  });

  it('extracts IP address and truncated user-agent from request', () => {
    const req = {
      ip: '203.0.113.10',
      get: (header: string) => (header.toLowerCase() === 'user-agent' ? 'A'.repeat(700) : undefined),
      headers: {},
    } as any;

    const ctx = requestAuditContext(req);
    expect(ctx.ipAddress).toBe('203.0.113.10');
    expect(ctx.userAgent).toHaveLength(512);
  });

  it('writes one event and resolves organizationId from actor membership when omitted', async () => {
    const createAuditEvent = vi.fn(async (input) => ({
      id: 1,
      ...input,
      createdAt: new Date('2026-12-29T00:00:00Z'),
    }));
    const storage: AuditEventStorage = {
      createAuditEvent,
      getOrganizationMembership: vi.fn(async () => ({ organizationId: 42, role: 'member' })),
      getUserAccount: vi.fn(async () => ({ id: 7, email: 'alice@example.com', isActive: true })),
    };

    const ok = await recordAuditEvent(storage, {
      actorUserId: 7,
      eventType: 'auth.login.succeeded',
      targetType: 'session',
      targetId: 7,
      ipAddress: '127.0.0.1',
      userAgent: 'TestAgent/1.0',
      metadata: { password: 'never', provider: 'local' },
    });

    expect(ok).toBe(true);
    expect(createAuditEvent).toHaveBeenCalledTimes(1);
    expect(createAuditEvent).toHaveBeenCalledWith({
      organizationId: 42,
      actorUserId: 7,
      actorEmail: 'alice@example.com',
      eventType: 'auth.login.succeeded',
      targetType: 'session',
      targetId: '7',
      ipAddress: '127.0.0.1',
      userAgent: 'TestAgent/1.0',
      metadata: { provider: 'local' },
    });
  });

  it('never throws on write failure and exports papyrus_audit_write_failures_total metric', async () => {
    const storage: AuditEventStorage = {
      createAuditEvent: vi.fn(async () => {
        throw new Error('database unavailable');
      }),
    };

    const beforeMetrics = await register.metrics();
    const matchBefore = beforeMetrics.match(
      /papyrus_audit_write_failures_total\{event_type="page\.deleted"\}\s+(\d+)/
    );
    const beforeCount = matchBefore ? Number(matchBefore[1]) : 0;

    const ok = await recordAuditEvent(storage, {
      organizationId: 10,
      actorUserId: 2,
      actorEmail: 'owner@example.com',
      eventType: 'page.deleted',
      targetType: 'page',
      targetId: 99,
    });

    expect(ok).toBe(false);

    const afterMetrics = await register.metrics();
    expect(afterMetrics).toContain('papyrus_audit_write_failures_total');
    const matchAfter = afterMetrics.match(
      /papyrus_audit_write_failures_total\{event_type="page\.deleted"\}\s+(\d+)/
    );
    expect(Number(matchAfter?.[1])).toBe(beforeCount + 1);
  });

  it('escapes CSV values and neutralizes formula injection prefixes', () => {
    expect(escapeCsvCell('=CMD()')).toBe("'=CMD()");
    expect(escapeCsvCell('+1+2')).toBe("'+1+2");
    expect(escapeCsvCell('-2+3')).toBe("'-2+3");
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell('hello, "world"')).toBe('"hello, ""world"""');

    const csv = formatAuditEventsCsv([
      {
        id: 12,
        createdAt: new Date('2026-12-29T01:00:00.000Z'),
        eventType: 'organization.settings.updated',
        actorUserId: 5,
        actorEmail: '=evil@example.com',
        targetType: 'organization',
        targetId: '1',
        ipAddress: '10.0.0.1',
        userAgent: 'Mozilla/5.0, Test',
        metadata: { auditRetentionDays: 90 },
      },
    ]);

    const lines = csv.trim().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      'id,created_at,event_type,actor_user_id,actor_email,target_type,target_id,ip_address,user_agent,metadata'
    );
    expect(lines[1]).toContain("'=evil@example.com");
    expect(lines[1]).toContain('"Mozilla/5.0, Test"');
    expect(lines[1]).toContain('"{""auditRetentionDays"":90}"');
  });

  it('runs retention purge safely and returns 0 on error', async () => {
    const okStorage: AuditEventStorage = {
      purgeExpiredAuditEvents: vi.fn(async () => 14),
    };
    expect(await runAuditRetentionPurge(okStorage, new Date('2026-12-29T00:00:00Z'))).toBe(14);

    const brokenStorage: AuditEventStorage = {
      purgeExpiredAuditEvents: vi.fn(async () => {
        throw new Error('purge failed');
      }),
    };
    expect(await runAuditRetentionPurge(brokenStorage)).toBe(0);
  });
});
