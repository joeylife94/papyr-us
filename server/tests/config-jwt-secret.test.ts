/**
 * A production server refuses JWT secrets anyone can know: missing, published in this
 * repository's examples, or too short to be a real key. Tokens are signed with JWT_SECRET, so
 * with a known secret anyone could mint a session for any account.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

import { MIN_PRODUCTION_JWT_SECRET_LENGTH, productionJwtSecretProblem } from '../config.js';

const STRONG_SECRET = 'f3a1c9e07b5d42868e0b7c1d9a2f4e6b3c5d7e9f1a2b4c6d8e0f1a3b5c7d9e1f';

function exampleValue(file: string, key: string): string | undefined {
  const text = fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
  const line = text.split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
  return line === undefined ? undefined : line.slice(key.length + 1);
}

describe('productionJwtSecretProblem', () => {
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   '],
  ])('refuses a %s secret', (_label, value) => {
    expect(productionJwtSecretProblem(value)).toMatch(/must be set/);
  });

  it.each([
    'your-default-secret',
    'your-jwt-secret-change-in-production',
    'your-secret-key-here-change-in-production',
    'dev-only-secret-do-not-use-in-production',
    '__JWT_SECRET__',
  ])('refuses the published example value %s', (value) => {
    expect(productionJwtSecretProblem(value)).toMatch(/example value published/);
  });

  it('refuses a secret one character shorter than the minimum', () => {
    const value = 'x'.repeat(MIN_PRODUCTION_JWT_SECRET_LENGTH - 1);
    expect(productionJwtSecretProblem(value)).toMatch(/at least 32 characters/);
  });

  it('accepts a secret of the minimum length and a generated 64-character secret', () => {
    expect(productionJwtSecretProblem('x'.repeat(MIN_PRODUCTION_JWT_SECRET_LENGTH))).toBeNull();
    expect(productionJwtSecretProblem(STRONG_SECRET)).toBeNull();
  });

  it('refuses whatever the shipped environment templates hold', () => {
    // Copying a template without editing it must never yield a server that starts.
    expect(productionJwtSecretProblem(exampleValue('.env.example', 'JWT_SECRET'))).not.toBeNull();
    expect(
      productionJwtSecretProblem(exampleValue('.env.firebat.example', 'JWT_SECRET'))
    ).not.toBeNull();
  });
});

describe('production startup guard (config.ts) for JWT_SECRET', () => {
  const originalEnv = { ...process.env };
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: any): never => {
      throw new Error(`process.exit(${code}) called`);
    }) as any;
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.DATABASE_URL = 'postgresql://x:x@localhost/x';
    delete process.env.COLLAB_REQUIRE_AUTH;
    delete process.env.LOCAL_DEV_UNSAFE_CORS;
  });

  afterEach(() => {
    exitSpy.mockRestore();
    errorSpy.mockRestore();
    process.env = { ...originalEnv };
  });

  it('stops a production server that uses the .env.example secret', async () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'your-jwt-secret-change-in-production';
    vi.resetModules();

    await expect(import('../config.js')).rejects.toThrow('process.exit(1)');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy.mock.calls.flat().join('\n')).toMatch(/JWT_SECRET is an example value/);
  });

  it('stops a production server whose secret is too short', async () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'short-but-not-a-placeholder';
    vi.resetModules();

    await expect(import('../config.js')).rejects.toThrow('process.exit(1)');
    expect(errorSpy.mock.calls.flat().join('\n')).toMatch(/at least 32 characters/);
  });

  it('starts a production server with a generated secret', async () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = STRONG_SECRET;
    vi.resetModules();

    await expect(import('../config.js')).resolves.toBeDefined();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('leaves development alone: a placeholder or missing secret does not stop it', async () => {
    process.env.NODE_ENV = 'development';
    process.env.JWT_SECRET = 'your-jwt-secret-change-in-production';
    vi.resetModules();
    await expect(import('../config.js')).resolves.toBeDefined();

    delete process.env.JWT_SECRET;
    vi.resetModules();
    await expect(import('../config.js')).resolves.toBeDefined();
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
