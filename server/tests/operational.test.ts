import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

vi.mock('../services/redis.js', () => ({
  isRedisEnabled: vi.fn(() => true),
  getRedisClient: vi.fn(async () => ({ ping: async () => 'PONG' })),
}));

vi.mock('../services/ai.js', () => ({
  isAIAvailable: vi.fn(() => false),
}));

import { markShuttingDown, registerOperationalRoutes, resetShutdownState } from '../operational.js';

let uploadsDir: string;
const originalEnv = { ...process.env };

beforeEach(async () => {
  uploadsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'papyr-operational-'));
  process.env.APP_VERSION = 'test-version';
  process.env.GIT_REVISION = 'test-revision';
  process.env.UPLOADS_DIR = uploadsDir;
  process.env.REDIS_URL = 'redis://redis:6379';
});

afterEach(async () => {
  process.env = { ...originalEnv };
  await fs.rm(uploadsDir, { recursive: true, force: true });
  vi.clearAllMocks();
  resetShutdownState();
});

function createApp(query: (sql?: string) => Promise<unknown>) {
  const app = express();
  registerOperationalRoutes(app, { pool: { query } } as any);
  return app;
}

// A reachable database whose schema sync has run, and one where it has not.
const migrated = async () => ({ rows: [{ schema_ready: true }] });
const unmigrated = async () => ({ rows: [{ schema_ready: false }] });

describe('operational endpoints', () => {
  it('reports build identity through /version', async () => {
    const response = await request(createApp(async () => ({ rows: [] }))).get('/version');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: 'ok',
      service: 'papyr-us',
      version: 'test-version',
      revision: 'test-revision',
    });
  });

  it('reports ready dependencies through /health', async () => {
    const response = await request(createApp(migrated)).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: 'healthy',
      database: 'ready',
      schema: 'ready',
      redis: 'ready',
      uploads: 'ready',
      ai: 'optional',
    });
  });

  it('returns 503 when PostgreSQL is unavailable', async () => {
    const response = await request(
      createApp(async () => {
        throw new Error('database unavailable');
      })
    ).get('/health');

    expect(response.status).toBe(503);
    expect(response.body.status).toBe('degraded');
    expect(response.body.database).toBe('degraded');
  });

  it('is degraded when PostgreSQL answers but the schema sync has not run', async () => {
    const response = await request(createApp(unmigrated)).get('/health');

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      status: 'degraded',
      database: 'ready',
      schema: 'missing',
    });
  });

  it('checks for the tables every request path needs, through the search path', async () => {
    const seen: string[] = [];
    await request(
      createApp(async (sql?: string) => {
        seen.push(String(sql));
        return { rows: [{ schema_ready: true }] };
      })
    ).get('/health');

    expect(seen).toHaveLength(1);
    for (const table of ['users', 'organizations', 'teams', 'wiki_pages']) {
      expect(seen[0]).toContain(`to_regclass('${table}') IS NOT NULL`);
    }
  });

  it('reports a ready instance through /ready with a minimal body', async () => {
    const response = await request(createApp(migrated)).get('/ready');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ready' });
  });

  it('is not ready while PostgreSQL is unavailable', async () => {
    const response = await request(
      createApp(async () => {
        throw new Error('database unavailable');
      })
    ).get('/ready');

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ status: 'not_ready', database: 'degraded' });
  });

  it('is not ready while the schema is missing, so no traffic reaches an unmigrated database', async () => {
    const response = await request(createApp(unmigrated)).get('/ready');

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      status: 'not_ready',
      database: 'ready',
      schema: 'missing',
    });
  });

  it('stops taking traffic once shutdown starts, while /health still reports dependencies', async () => {
    const app = createApp(migrated);
    markShuttingDown();

    const ready = await request(app).get('/ready');
    const health = await request(app).get('/health');

    expect(ready.status).toBe(503);
    expect(ready.body).toEqual({ status: 'not_ready', reason: 'shutting_down' });
    expect(health.status).toBe(200);
  });
});
