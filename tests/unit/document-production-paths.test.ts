import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { buildUniqueSlugCandidate, DBStorage } from '../../server/storage';

// Cover the two production regressions: alias resolution and duplicate slug insertion.
const pageInput = {
  title: 'Duplicate title',
  slug: 'duplicate-title',
  content: '',
  folder: 'docs',
  tags: [],
  author: 'test',
  isPublished: true,
};

describe('document production paths', () => {
  it('generates stable slug retry candidates', () => {
    expect(buildUniqueSlugCandidate('page', 0)).toBe('page');
    expect(buildUniqueSlugCandidate('page', 1)).toBe('page-2');
    expect(buildUniqueSlugCandidate('  ', 2)).toBe('untitled-3');
  });

  it('retries a page insert after a slug unique violation', async () => {
    const inserted: Array<Record<string, unknown>> = [];
    const storage = Object.create(DBStorage.prototype) as DBStorage;
    (storage as any).db = {
      insert: vi.fn(() => ({
        values: vi.fn((value: Record<string, unknown>) => ({
          returning: vi.fn(async () => {
            inserted.push(value);
            if (inserted.length === 1) {
              throw { code: '23505', constraint: 'wiki_pages_slug_unique' };
            }
            return [{ id: 7, ...value }];
          }),
        })),
      })),
    };
    // The page's organization (issue #124 X1) is looked up once, before the insert attempts
    // The create runs in a transaction whose savepoints are the same fake handle.
    const fake = (storage as any).db;
    fake.transaction = async (run: (tx: unknown) => unknown) => run(fake);
    (storage as any).organizationForNewPage = vi.fn(async () => 3);

    const created = await storage.createWikiPage(pageInput as any, { automation: true });
    expect(inserted.map((value) => value.slug)).toEqual(['duplicate-title', 'duplicate-title-2']);
    expect(inserted.map((value) => value.organizationId)).toEqual([3, 3]);
    expect(created.slug).toBe('duplicate-title-2');
  });

  it('also retries when the violation comes wrapped, as drizzle-orm throws it', async () => {
    const inserted: string[] = [];
    const storage = Object.create(DBStorage.prototype) as DBStorage;
    (storage as any).db = {
      insert: vi.fn(() => ({
        values: vi.fn((value: { slug: string }) => ({
          returning: vi.fn(async () => {
            inserted.push(value.slug);
            if (inserted.length === 1) {
              const pgError = Object.assign(new Error('duplicate key value'), {
                code: '23505',
                constraint: 'wiki_pages_slug_unique',
              });
              throw new DrizzleQueryError('insert into "wiki_pages" ...', [], pgError);
            }
            return [{ id: 8, ...value }];
          }),
        })),
      })),
    };
    // The create runs in a transaction whose savepoints are the same fake handle.
    const fake = (storage as any).db;
    fake.transaction = async (run: (tx: unknown) => unknown) => run(fake);
    (storage as any).organizationForNewPage = vi.fn(async () => 3);

    const created = await storage.createWikiPage(pageInput as any, { automation: true });
    expect(inserted).toEqual(['duplicate-title', 'duplicate-title-2']);
    expect(created.slug).toBe('duplicate-title-2');
  });

  it('uses production-resolvable and page-scoped version queries', () => {
    const scoped =
      /where\(and\(eq\(pageVersions\.id, versionId\), eq\(pageVersions\.pageId, pageId\)\)\)/g;
    const routes = readFileSync('server/routes.ts', 'utf8');
    expect(routes).not.toContain("import('@shared/schema')");
    // Reading one version, here; checking and restoring one are in storage.
    expect(routes.match(scoped)).toHaveLength(1);
    expect(readFileSync('server/storage.ts', 'utf8').match(scoped)).toHaveLength(2);
  });
});
