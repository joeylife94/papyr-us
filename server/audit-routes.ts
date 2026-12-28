/**
 * Organization audit trail routes (issue #124 X2).
 *
 * Registered in server/index.ts before the legacy route bundle, behind authMiddleware and
 * requireOrganizationRole(['owner', 'admin']). Strictly append-only: only read and export
 * endpoints exist; no update or delete endpoints are exposed.
 *
 * Organization scoping is enforced unconditionally from req.organization.id (read from the
 * database by requireOrganizationRole). Unknown query keys (including organizationId) are
 * refused with 400.
 */
import type { Express, Response } from 'express';
import { z } from 'zod';
import {
  AUDIT_RETENTION_DEFAULT_DAYS,
  auditEventTypes,
  auditTargetTypes,
  type AuditEventType,
  type AuditTargetType,
} from '../shared/schema.js';
import { authMiddleware, buildRateLimiter } from './middleware.js';
import { requireOrganizationRole, type OrganizationRequest } from './organization-guards.js';
import type { DBStorage } from './storage.js';
import { formatAuditEventsCsv } from './services/audit-events.js';
import logger from './services/logger.js';

const MANAGERS = ['owner', 'admin'] as const;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const DEFAULT_EXPORT_LIMIT = 1000;
const MAX_EXPORT_LIMIT = 5000;

function parsePositiveInt(raw: unknown): number | undefined | 'invalid' {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) return 'invalid';
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 'invalid';
}

function parseIsoDate(raw: unknown): Date | undefined | 'invalid' {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') return 'invalid';
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? 'invalid' : d;
}

const listQuerySchema = z
  .object({
    eventType: z.enum(auditEventTypes).optional(),
    targetType: z.enum(auditTargetTypes).optional(),
    actorUserId: z.string().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    q: z.string().trim().max(100).optional(),
    limit: z.string().optional(),
    beforeId: z.string().optional(),
  })
  .strict();

const exportQuerySchema = z
  .object({
    format: z.enum(['json', 'csv']).optional(),
    eventType: z.enum(auditEventTypes).optional(),
    targetType: z.enum(auditTargetTypes).optional(),
    actorUserId: z.string().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    q: z.string().trim().max(100).optional(),
    limit: z.string().optional(),
  })
  .strict();

interface ParsedAuditFilter {
  eventType?: AuditEventType;
  targetType?: AuditTargetType;
  actorUserId?: number;
  from?: Date;
  to?: Date;
  q?: string;
  beforeId?: number;
  limit: number;
}

function parseFilterValues(
  data: {
    eventType?: AuditEventType;
    targetType?: AuditTargetType;
    actorUserId?: string;
    from?: string;
    to?: string;
    q?: string;
    beforeId?: string;
    limit?: string;
  },
  defaultLimit: number,
  maxLimit: number
): { ok: true; filter: ParsedAuditFilter } | { ok: false; message: string } {
  const actorUserId = parsePositiveInt(data.actorUserId);
  if (actorUserId === 'invalid') return { ok: false, message: 'Invalid actorUserId' };

  const beforeId = parsePositiveInt(data.beforeId);
  if (beforeId === 'invalid') return { ok: false, message: 'Invalid beforeId' };

  const limitParsed = parsePositiveInt(data.limit);
  if (limitParsed === 'invalid') return { ok: false, message: 'Invalid limit' };
  if (limitParsed !== undefined && limitParsed > maxLimit) {
    return { ok: false, message: `limit must be between 1 and ${maxLimit}` };
  }

  const from = parseIsoDate(data.from);
  if (from === 'invalid') return { ok: false, message: 'Invalid from timestamp' };

  const to = parseIsoDate(data.to);
  if (to === 'invalid') return { ok: false, message: 'Invalid to timestamp' };

  if (from && to && from.getTime() > to.getTime()) {
    return { ok: false, message: 'from must not be after to' };
  }

  return {
    ok: true,
    filter: {
      eventType: data.eventType,
      targetType: data.targetType,
      actorUserId,
      from,
      to,
      q: data.q && data.q.length > 0 ? data.q : undefined,
      beforeId,
      limit: limitParsed ?? defaultLimit,
    },
  };
}

export function registerAuditRoutes(app: Express, storage: DBStorage) {
  const rlAuditRead = buildRateLimiter({ windowMs: 60_000, max: 60 });
  const rlAuditExport = buildRateLimiter({ windowMs: 60_000, max: 15 });

  app.get(
    '/api/organization/audit-events',
    authMiddleware,
    requireOrganizationRole([...MANAGERS]),
    rlAuditRead,
    async (req: OrganizationRequest, res: Response) => {
      res.set('Cache-Control', 'no-store');
      const rawQuery = listQuerySchema.safeParse(req.query);
      if (!rawQuery.success) {
        return res.status(400).json({ message: 'Invalid audit filter parameters' });
      }
      const parsed = parseFilterValues(rawQuery.data, DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT);
      if (!parsed.ok) {
        return res.status(400).json({ message: parsed.message });
      }

      try {
        const organizationId = req.organization!.id;
        // Request limit + 1 to detect whether another page exists.
        const rows = await storage.listAuditEvents(organizationId, {
          ...parsed.filter,
          limit: parsed.filter.limit + 1,
        });
        const hasMore = rows.length > parsed.filter.limit;
        const events = hasMore ? rows.slice(0, parsed.filter.limit) : rows;
        const nextCursor = hasMore && events.length > 0 ? events[events.length - 1].id : null;

        const org = await storage.getOrganization(organizationId);
        const retentionDays = org?.auditRetentionDays ?? AUDIT_RETENTION_DEFAULT_DAYS;

        return res.json({ events, nextCursor, retentionDays });
      } catch (error) {
        logger.error('Failed to list organization audit events', {
          error: error instanceof Error ? error.message : String(error),
        });
        return res.status(500).json({ message: 'Failed to load audit events' });
      }
    }
  );

  app.get(
    '/api/organization/audit-events/export',
    authMiddleware,
    requireOrganizationRole([...MANAGERS]),
    rlAuditExport,
    async (req: OrganizationRequest, res: Response) => {
      res.set('Cache-Control', 'no-store');
      const rawQuery = exportQuerySchema.safeParse(req.query);
      if (!rawQuery.success) {
        return res.status(400).json({ message: 'Invalid export parameters' });
      }
      const parsed = parseFilterValues(rawQuery.data, DEFAULT_EXPORT_LIMIT, MAX_EXPORT_LIMIT);
      if (!parsed.ok) {
        return res.status(400).json({ message: parsed.message });
      }
      const format = rawQuery.data.format ?? 'json';

      try {
        const organizationId = req.organization!.id;
        const events = await storage.listAuditEvents(organizationId, parsed.filter);

        if (format === 'csv') {
          res.set('Content-Type', 'text/csv; charset=utf-8');
          res.set('Content-Disposition', 'attachment; filename="audit-events.csv"');
          return res.send(formatAuditEventsCsv(events));
        }

        res.set('Content-Type', 'application/json; charset=utf-8');
        res.set('Content-Disposition', 'attachment; filename="audit-events.json"');
        return res.json({
          exportedAt: new Date().toISOString(),
          organizationId,
          count: events.length,
          events,
        });
      } catch (error) {
        logger.error('Failed to export organization audit events', {
          error: error instanceof Error ? error.message : String(error),
        });
        return res.status(500).json({ message: 'Failed to export audit events' });
      }
    }
  );
}
