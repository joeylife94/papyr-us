/**
 * /metrics exposes process, route and traffic details. Outside production it stays open for
 * local scraping; in production it is served only with `Authorization: Bearer <METRICS_TOKEN>`,
 * and not at all without a usable token. METRICS_ENABLED=false serves nothing anywhere.
 */
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';

import { MIN_METRICS_TOKEN_LENGTH, setupMetrics, type MetricsAccess } from '../services/metrics.js';

const TOKEN = '9b2f6c1e4a7d0358b6e9f2c5a8d1e4b7c0f3a6d9e2b5c8f1a4d7e0b3c6f9a2d5';

function appWith(access: MetricsAccess) {
  const app = express();
  setupMetrics(app, access);
  // Stands in for the single-page app fallback (server/static.ts), which answers every
  // other non-API path with index.html.
  app.get('*', (_req, res) => {
    res.status(200).send('<!doctype html><title>spa</title>');
  });
  return app;
}

const production = (token: string | undefined): MetricsAccess => ({
  enabled: true,
  production: true,
  token,
});

describe('/metrics outside production', () => {
  it('is served without credentials', async () => {
    const res = await request(appWith({ enabled: true, production: false, token: undefined })).get(
      '/metrics'
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.text).toContain('papyrus_http_requests_total');
  });
});

describe('/metrics in production', () => {
  it('answers 404 when METRICS_TOKEN is not set, instead of falling through to the app', async () => {
    const res = await request(appWith(production(undefined))).get('/metrics');
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('papyrus_');
    expect(res.text).not.toContain('<title>spa</title>');
  });

  it('answers 404 when METRICS_TOKEN is shorter than the minimum, even to that token', async () => {
    const short = 'x'.repeat(MIN_METRICS_TOKEN_LENGTH - 1);
    const res = await request(appWith(production(short)))
      .get('/metrics')
      .set('Authorization', `Bearer ${short}`);
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('papyrus_');
  });

  it('asks for a bearer token when none is sent', async () => {
    const res = await request(appWith(production(TOKEN))).get('/metrics');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer realm="metrics"');
    expect(res.text).not.toContain('papyrus_');
  });

  it.each([
    ['a wrong token', `Bearer ${TOKEN.slice(0, -1)}0`],
    ['a longer token that starts with the right one', `Bearer ${TOKEN}extra`],
    ['the token without the Bearer scheme', TOKEN],
    ['the token under another scheme', `Basic ${TOKEN}`],
    ['an empty bearer value', 'Bearer '],
  ])('refuses %s', async (_label, authorization) => {
    const res = await request(appWith(production(TOKEN)))
      .get('/metrics')
      .set('Authorization', authorization);
    expect(res.status).toBe(401);
    expect(res.text).not.toContain('papyrus_');
  });

  it('does not accept the token in the query string', async () => {
    const res = await request(appWith(production(TOKEN))).get(`/metrics?token=${TOKEN}`);
    expect(res.status).toBe(401);
  });

  it('serves the metrics to the configured bearer token', async () => {
    const res = await request(appWith(production(TOKEN)))
      .get('/metrics')
      .set('Authorization', `bearer ${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.text).toContain('papyrus_http_requests_total');
  });
});

describe('METRICS_ENABLED=false', () => {
  it.each([true, false])(
    'answers 404 and serves no metrics (production: %s)',
    async (isProduction) => {
      const res = await request(appWith({ enabled: false, production: isProduction, token: TOKEN }))
        .get('/metrics')
        .set('Authorization', `Bearer ${TOKEN}`);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('papyrus_');
      expect(res.text).not.toContain('<title>spa</title>');
    }
  );
});
