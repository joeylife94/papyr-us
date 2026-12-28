/**
 * Audit trail service (issue #124 X2).
 *
 * One append-only service for recording security-relevant events across auth, organization,
 * membership, permission and page lifecycle boundaries.
 *
 * Contract:
 * - Never blocks or fails a user request on a write error: failures are logged and counted via
 *   `papyrus_audit_write_failures_total` so operators can alert on them.
 * - Never writes secrets, tokens, passwords, cookies, or authorization headers into metadata.
 * - Organization isolation is enforced on every read/export; only the retention job deletes
 *   expired rows.
 */
import type { Request } from 'express';
import type { AuditEvent, AuditEventType, AuditTargetType } from '../../shared/schema.js';
import logger from './logger.js';
import { metrics } from './metrics.js';

const MAX_USER_AGENT_LENGTH = 512;
const MAX_IP_LENGTH = 128;
const MAX_TARGET_ID_LENGTH = 128;
const MAX_METADATA_STRING_LENGTH = 256;
const MAX_METADATA_KEYS = 24;
const MAX_METADATA_DEPTH = 3;

const SENSITIVE_KEY_PATTERN =
  /password|secret|token|cookie|authorization|apikey|api_key|credential|private.?key|hash/i;

export interface AuditRequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

export interface RecordAuditEventInput {
  organizationId?: number | null;
  actorUserId?: number | null;
  actorEmail?: string | null;
  eventType: AuditEventType;
  targetType: AuditTargetType;
  targetId?: string | number | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown>;
}

export interface AuditEventStorage {
  createAuditEvent?: (input: {
    organizationId: number;
    actorUserId: number | null;
    actorEmail: string | null;
    eventType: AuditEventType;
    targetType: AuditTargetType;
    targetId: string | null;
    ipAddress: string | null;
    userAgent: string | null;
    metadata: Record<string, unknown>;
  }) => Promise<AuditEvent>;
  getOrganizationMembership?: (
    userId: number
  ) => Promise<{ organizationId: number; role: string } | null | undefined>;
  getUserAccount?: (
    userId: number
  ) => Promise<{ id: number; email: string; isActive: boolean } | null | undefined>;
  purgeExpiredAuditEvents?: (now?: Date) => Promise<number>;
}

function trimTo(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/** Extract IP address and user agent from an Express request safely. */
export function requestAuditContext(req: Request): AuditRequestContext {
  const rawIp =
    typeof req.ip === 'string' && req.ip.trim().length > 0
      ? req.ip
      : req.socket?.remoteAddress ?? null;
  const rawUa = typeof req.get === 'function' ? req.get('user-agent') : req.headers['user-agent'];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return {
    ipAddress: trimTo(rawIp, MAX_IP_LENGTH),
    userAgent: trimTo(typeof ua === 'string' ? ua : null, MAX_USER_AGENT_LENGTH),
  };
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    return value.length > MAX_METADATA_STRING_LENGTH
      ? value.slice(0, MAX_METADATA_STRING_LENGTH)
      : value;
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (depth >= MAX_METADATA_DEPTH) return null;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_METADATA_KEYS) break;
      if (SENSITIVE_KEY_PATTERN.test(k)) continue;
      const sanitized = sanitizeValue(v, depth + 1);
      if (sanitized !== undefined) {
        out[k] = sanitized;
        count += 1;
      }
    }
    return out;
  }
  return null;
}

/** Strip sensitive keys and bound nesting/length before persisting audit metadata. */
export function sanitizeAuditMetadata(
  raw: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const cleaned = sanitizeValue(raw, 0);
  return cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)
    ? (cleaned as Record<string, unknown>)
    : {};
}

/**
 * Append one audit event. Resolves organizationId from the actor's membership when not supplied.
 * Never throws: any persistence error is logged and counted in `papyrus_audit_write_failures_total`.
 */
export async function recordAuditEvent(
  storage: AuditEventStorage | null | undefined,
  input: RecordAuditEventInput
): Promise<boolean> {
  if (!storage || typeof storage.createAuditEvent !== 'function') {
    return false;
  }
  try {
    let organizationId =
      typeof input.organizationId === 'number' &&
      Number.isInteger(input.organizationId) &&
      input.organizationId > 0
        ? input.organizationId
        : null;

    const actorUserId =
      typeof input.actorUserId === 'number' &&
      Number.isInteger(input.actorUserId) &&
      input.actorUserId > 0
        ? input.actorUserId
        : null;

    if (organizationId === null && actorUserId !== null && storage.getOrganizationMembership) {
      const membership = await storage.getOrganizationMembership(actorUserId);
      if (membership && Number.isInteger(membership.organizationId) && membership.organizationId > 0) {
        organizationId = membership.organizationId;
      }
    }

    if (organizationId === null) {
      return false;
    }

    let actorEmail = trimTo(input.actorEmail, 255);
    if (actorEmail === null && actorUserId !== null && storage.getUserAccount) {
      const account = await storage.getUserAccount(actorUserId);
      actorEmail = trimTo(account?.email, 255);
    }

    const targetId =
      input.targetId === null || input.targetId === undefined
        ? null
        : trimTo(String(input.targetId), MAX_TARGET_ID_LENGTH);

    await storage.createAuditEvent({
      organizationId,
      actorUserId,
      actorEmail,
      eventType: input.eventType,
      targetType: input.targetType,
      targetId,
      ipAddress: trimTo(input.ipAddress, MAX_IP_LENGTH),
      userAgent: trimTo(input.userAgent, MAX_USER_AGENT_LENGTH),
      metadata: sanitizeAuditMetadata(input.metadata),
    });

    metrics.trackAuditEventWritten(input.eventType);
    return true;
  } catch (error) {
    metrics.trackAuditWriteFailure(input.eventType);
    logger.error('Failed to record audit event', {
      eventType: input.eventType,
      targetType: input.targetType,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Escape a CSV cell per RFC 4180 and neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`,
 * tab, CR) so exported audit logs cannot trigger formula execution when opened in spreadsheet tools.
 */
export function escapeCsvCell(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  let str = typeof raw === 'string' ? raw : String(raw);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const CSV_HEADER = [
  'id',
  'created_at',
  'event_type',
  'actor_user_id',
  'actor_email',
  'target_type',
  'target_id',
  'ip_address',
  'user_agent',
  'metadata',
].join(',');

/** Serialize audit events to RFC 4180 CSV with formula-injection protection. */
export function formatAuditEventsCsv(
  events: ReadonlyArray<{
    id: number;
    createdAt: Date | string;
    eventType: string;
    actorUserId: number | null;
    actorEmail: string | null;
    targetType: string;
    targetId: string | null;
    ipAddress: string | null;
    userAgent: string | null;
    metadata: Record<string, unknown>;
  }>
): string {
  const lines = [CSV_HEADER];
  for (const event of events) {
    const createdAt =
      event.createdAt instanceof Date ? event.createdAt.toISOString() : String(event.createdAt);
    lines.push(
      [
        escapeCsvCell(event.id),
        escapeCsvCell(createdAt),
        escapeCsvCell(event.eventType),
        escapeCsvCell(event.actorUserId),
        escapeCsvCell(event.actorEmail),
        escapeCsvCell(event.targetType),
        escapeCsvCell(event.targetId),
        escapeCsvCell(event.ipAddress),
        escapeCsvCell(event.userAgent),
        escapeCsvCell(JSON.stringify(event.metadata ?? {})),
      ].join(',')
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

const DEFAULT_RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Run one retention purge pass, counting deleted rows and reporting failures cleanly.
 */
export async function runAuditRetentionPurge(
  storage: AuditEventStorage,
  now?: Date
): Promise<number> {
  if (typeof storage.purgeExpiredAuditEvents !== 'function') return 0;
  try {
    const deleted = await storage.purgeExpiredAuditEvents(now);
    metrics.trackAuditRetentionPurged(deleted);
    if (deleted > 0) {
      logger.info('Audit retention purge removed expired events', { deleted });
    }
    return deleted;
  } catch (error) {
    logger.error('Audit retention purge failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

/**
 * Start a background periodic audit retention cleanup job (unref'd so it never holds the process).
 */
export function startAuditRetentionScheduler(
  storage: AuditEventStorage,
  intervalMs: number = DEFAULT_RETENTION_INTERVAL_MS
): { stop: () => void } {
  if (process.env.NODE_ENV === 'test' || intervalMs <= 0) {
    return { stop: () => {} };
  }
  const timer = setInterval(() => {
    void runAuditRetentionPurge(storage);
  }, intervalMs);
  timer.unref();
  return {
    stop: () => clearInterval(timer),
  };
}
