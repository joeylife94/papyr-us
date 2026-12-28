import crypto from 'crypto';
import {
  wikiPages,
  pageLinks,
  pageVersions,
  pageYjsStates,
  pageViews,
  type WikiPage,
  type NewPage,
  type UpdateWikiPage,
  type Tag,
  type SearchParams,
  type CalendarEvent,
  type InsertCalendarEvent,
  type UpdateCalendarEvent,
  type Directory,
  type InsertDirectory,
  type UpdateDirectory,
  type Comment,
  type InsertComment,
  type UpdateComment,
  type Member,
  type InsertMember,
  type UpdateMember,
  type Task,
  type InsertTask,
  type UpdateTask,
  type Notification,
  type InsertNotification,
  type UpdateNotification,
  type Template,
  type InsertTemplate,
  type UpdateTemplate,
  type TemplateCategory,
  type InsertTemplateCategory,
  type UpdateTemplateCategory,
  type Team,
  type InsertTeam,
  type UpdateTeam,
  type SavedView,
  type InsertSavedView,
  type UpdateSavedView,
  type Workflow,
  type InsertWorkflow,
  type UpdateWorkflow,
  type WorkflowRun,
  type TriggerType,
  type PagePermission,
  type InsertPagePermission,
  type UpdatePagePermission,
  type PublicLink,
  type InsertPublicLink,
  type UpdatePublicLink,
  type PermissionLevel,
  type TeamMember,
  type TeamRole,
  teamRoles,
  type DatabaseSchema,
  type DatabaseRow,
  type DatabaseRelation,
  type SyncedBlock,
  type PageCover,
  databaseSchemas,
  databaseRows,
  databaseRelations,
  syncedBlocks,
  syncedBlockReferences,
  users,
  passwordResetTokens,
  calendarEvents,
  directories,
  comments,
  members,
  tasks,
  notifications,
  templates,
  templateCategories,
  teams,
  savedViews,
  workflows,
  workflowRuns,
  pagePermissions,
  publicLinks,
  teamMembers,
  organizationInvitations,
  organizationMembers,
  organizations,
  organizationRoles,
  type Organization,
  type OrganizationRole,
  auditEvents,
  type AuditEvent,
  type AuditEventType,
  type AuditTargetType,
  organizationDomains,
  type OrganizationDomain,
  organizationOidcConfigs,
  type OrganizationOidcConfig,
  pageFavorites,
  type PageFavorite,
  activityFeed,
  type ActivityFeedEntry,
} from '../shared/schema.js';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  eq,
  like,
  ilike,
  and,
  or,
  sql,
  desc,
  asc,
  lt,
  lte,
  gte,
  isNull,
  isNotNull,
  inArray,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import bcrypt from 'bcryptjs';
import type { RetrievedPageRow } from './services/retrieval.js';
import type { PageTreeRow } from './services/page-tree.js';
import type { TagPaneRow } from './services/tag-pane.js';
import { postgresErrorOf } from './db-errors.js';
import { defaultOrganizationId, lockAddressAndCheckTaken } from './organizations.js';
import {
  MAX_PENDING_INVITATIONS,
  decideInvitationAcceptance,
  decideInvitationCreate,
  decideInvitationRegistration,
  decideInvitationRevoke,
  digestsEqual,
  generateInvitationToken,
  hashInvitationToken,
  invitationStatusOf,
  invitationUsable,
  isPlausibleInvitationToken,
  maskInvitationEmail,
  grantableInvitationRoles,
  type InvitationState,
  type InvitationStatus,
} from './organization-invitations.js';
import { PageRevisionConflictError, pageRevision } from './services/page-revision.js';
import { hasStoredBlocks, threadsOffTheirBlock } from './services/comment-threads.js';
import logger from './services/logger.js';
import { MENTION_SEARCH_LIMIT, MENTION_SEARCH_MIN_LENGTH } from '../shared/comment-mentions.js';
import {
  MAX_INDEXED_LINKS,
  extractPageLinkIds,
  hasPageLinks,
  isPageId,
} from '../shared/page-links.js';
import { isReservedDailyNoteSlug } from '../shared/daily-notes.js';
import { blocksToMarkdown } from '../shared/block-markdown.js';
import { normalizeBlockTree } from '../shared/block-tree.js';
import { snippetText } from '../shared/page-excerpt.js';
import { TEAM_CANDIDATE_LIMIT, TEAM_CANDIDATE_MIN_QUERY_LENGTH } from '../shared/team-members.js';
import {
  SHARE_CANDIDATE_LIMIT,
  SHARE_CANDIDATE_MIN_QUERY_LENGTH,
  isPermissionLevel,
  strongestPublicLevel,
  type PageSharingView,
} from '../shared/page-sharing.js';
import {
  DATABASE_LIMITS,
  checkRowData,
  databaseBlockSchemaIds,
  parseStoredFields,
  presentValues,
  remapDatabaseBlocks,
  type DatabaseCellValue,
  type DatabaseField,
  type DatabaseRowData,
  type FieldPlan,
} from '../shared/inline-database.js';
import type { VaultExportRow } from './services/vault-export.js';

// Helper: detect if a string looks like a bcrypt hash
function isBcryptHash(value: string): boolean {
  // bcrypt hashes typically start with $2a$, $2b$, or $2y$ and are ~60 chars
  return typeof value === 'string' && /^\$2[aby]?\$\d{2}\$[./A-Za-z0-9]{53}$/.test(value);
}

/**
 * A caller listing pages: identity, organization and current team memberships (see
 * DBStorage.readableBy). Only pages of `organizationId` are ever listed for them; without an
 * organization (signed out, or a user in none) nothing is listed and only public pages read.
 */
export interface PageViewer {
  userId?: number;
  email?: string;
  organizationId?: number | null;
  teamIds: number[];
}

/**
 * Thrown when something must be placed in an organization (issue #124 X1) and none follows from
 * the request: a team-less page or a team created without a creator who belongs to one.
 */
export class OrganizationRequiredError extends Error {
  constructor() {
    super('An organization is required');
    this.name = 'OrganizationRequiredError';
  }
}

// ---- WP0b: the account a page records as its creator ----

/**
 * Who a page is recorded as created by. Every path that creates a page names one, so the
 * compiler finds a path that does not: an account (the session's, never the request's), or
 * automation (a workflow), which has no account.
 */
export type PageCreator = { userId: number } | { automation: true };

/**
 * Thrown, with nothing written, when the account that is to create a page is unknown or inactive.
 * Routes answer it with one fixed 403.
 */
export class PageCreatorUnavailableError extends Error {
  constructor() {
    super('This account cannot create pages');
    this.name = 'PageCreatorUnavailableError';
  }
}

/** The author text of a page created by automation. */
export const AUTOMATION_AUTHOR = 'Automation';

// ---- end WP0b ----

/** A trashed page as the trash list shows it: no body. */
export type TrashedPage = Pick<
  WikiPage,
  'id' | 'title' | 'slug' | 'icon' | 'folder' | 'author' | 'teamId' | 'deletedAt' | 'updatedAt'
>;

/**
 * Thrown by a row write whose values no longer fit the database's properties: a property was
 * deleted or changed type after the caller validated against it. Nothing is written.
 */
export class DatabasePropertiesChanged extends Error {
  constructor() {
    super("The database's properties changed; reload and try again");
    this.name = 'DatabasePropertiesChanged';
  }
}

/** Whether row values still fit a database's stored properties (read under the schema lock). */
function fitsDatabaseFields(storedFields: unknown, values: Record<string, unknown>): boolean {
  const fields = parseStoredFields(storedFields);
  return fields !== null && checkRowData(fields, values).ok;
}

/** A caller without a session: only public or permission-free team-less pages are readable. */
export const ANONYMOUS_PAGE_VIEWER: PageViewer = Object.freeze({ teamIds: [] as number[] });

const MAX_SLUG_INSERT_ATTEMPTS = 100;
/** Ids per query when resolving many link targets (`resolveReadablePageLinks`). */
const RESOLVE_LINKS_BATCH = 1000;
/** Most synced blocks the picker list returns (`getReadableSyncedBlocks`). */
const SYNCED_BLOCK_LIST_LIMIT = 200;
/** Mention picker: name matches read per batch and in all while looking for readers of the page. */
const MENTION_SCAN_BATCH = 50;
const MENTION_SCAN_LIMIT = 200;

function isTeamPagesForeignKeyViolation(error: unknown): boolean {
  const dbError = postgresErrorOf(error);
  return dbError?.code === '23503' && dbError.constraint === 'wiki_pages_team_id_teams_id_fk';
}

function isSlugUniqueViolation(error: unknown): boolean {
  const dbError = postgresErrorOf(error);
  if (dbError?.code !== '23505') return false;
  return !dbError.constraint || dbError.constraint.toLowerCase().includes('slug');
}

export function buildUniqueSlugCandidate(baseSlug: string, attempt: number): string {
  const normalizedBase = baseSlug.trim() || 'untitled';
  return attempt === 0 ? normalizedBase : `${normalizedBase}-${attempt + 1}`;
}

/** The handle a transaction callback receives (db.transaction), as withOrganizationLocks gives it. */
export type OrganizationTx = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];
/** Where an organization read runs: the pool, or the locked transaction's handle. */
export type OrganizationExecutor = NodePgDatabase | OrganizationTx;

// ---- X1c P1 types ----
export const FOOTPRINT_REASONS = [
  'holds_role',
  'team_memberships',
  'authored_pages',
  'page_grants',
  'comments',
  'roster_rows',
] as const;
export type FootprintReason = (typeof FOOTPRINT_REASONS)[number];

export interface OrganizationAdminRow {
  id: number;
  slug: string;
  name: string;
  isActive: boolean;
  aiEnabled: boolean;
  memberCount: number;
  ownerCount: number;
  createdAt: Date;
}

export type CreateOrganizationWithOwnerResult =
  | { kind: 'created'; organization: Organization; owner: { userId: number; email: string } }
  | { kind: 'user_not_found' }
  | { kind: 'not_eligible'; reasons: FootprintReason[] };

export type PromoteFirstOwnerResult =
  | { kind: 'promoted'; userId: number; email: string }
  | { kind: 'organization_not_found' }
  | { kind: 'member_not_found' }
  | { kind: 'has_owner' };

/** Thrown inside the placement transaction so the new organization is rolled back. */
class FootprintRefusal extends Error {
  constructor(readonly reasons: FootprintReason[]) {
    super('account_not_eligible');
  }
}
// ---- end X1c P1 types ----

// ---- X1d: invitations (organization-invitation-routes.ts) ----

/** The outcome of an invitation mutation: a value, or the refusal to answer with. */
export type InvitationMutationResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; body: { message: string; code?: string } };

/** One invitation as the inviter's list shows it. The token and its hash are never part of it. */
export interface InvitationListRow {
  id: number;
  email: string | null;
  role: 'member' | 'admin';
  status: InvitationStatus;
  createdAt: Date;
  expiresAt: Date;
  createdByName: string | null;
  acceptedAt: Date | null;
  acceptedByName: string | null;
  revokedAt: Date | null;
}

export type AcceptInvitationResult =
  | { kind: 'joined'; organizationId: number; organizationName: string; role: 'member' | 'admin' }
  | { kind: 'already_member'; organizationId: number; organizationName: string }
  | { kind: 'invalid' }
  | { kind: 'account_inactive' }
  | { kind: 'email_mismatch' }
  | { kind: 'other_organization' };

export type RegisterWithInvitationResult =
  | {
      kind: 'registered';
      user: typeof users.$inferSelect;
      organizationId: number;
      role: 'member' | 'admin';
    }
  | { kind: 'invalid' }
  | { kind: 'email_mismatch' }
  | { kind: 'email_taken' };

/** An invitation row as read by token hash, with what the acceptance rules need. */
interface InvitationRead {
  id: number;
  organizationName: string;
  state: InvitationState;
}
// ---- end X1d types ----

const ORGANIZATION_LOCK_TIMEOUT_MS = 5000;

const ORGANIZATION_ROLE_RANK: Record<OrganizationRole, number> = { owner: 3, admin: 2, member: 1 };

/** A stored role outside organizationRoles counts as 'member'. */
function normalizeOrganizationRole(role: unknown): OrganizationRole {
  return (organizationRoles as readonly unknown[]).includes(role)
    ? (role as OrganizationRole)
    : 'member';
}

function isOrganizationManager(role: OrganizationRole): boolean {
  return role === 'owner' || role === 'admin';
}

/** One member of an organization as read inside its lock. */
export interface OrganizationMemberState {
  userId: number;
  role: OrganizationRole;
  isActive: boolean;
}

/** A member as read for an AI access decision: the role state plus the current grant. */
export interface OrganizationMemberAiState extends OrganizationMemberState {
  aiAllowed: boolean;
}

export type OrganizationDecision =
  | { ok: true; write: boolean }
  | { ok: false; status: number; body: { message: string } };

/** The outcome of an organization member mutation: a value, or the refusal to answer with. */
export type OrganizationMutationResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; body: { message: string } };

function refuseOrganization(
  status: number,
  message: string
): { ok: false; status: number; body: { message: string } } {
  return { ok: false, status, body: { message } };
}
const ORG_MEMBER_NOT_FOUND = refuseOrganization(404, 'Member not found');
const ORG_NO_ORGANIZATION = refuseOrganization(
  403,
  'Your account does not belong to an organization'
);
const ORG_MANAGER_REQUIRED = refuseOrganization(403, 'Organization owner or admin role required');
const ORG_LAST_OWNER = refuseOrganization(409, 'Cannot remove the last organization owner');

/** Whether taking the target out of the owners would leave the organization without an active owner. */
function lastActiveOwner(activeOwnerCount: number, target: OrganizationMemberState): boolean {
  return activeOwnerCount - (target.isActive ? 1 : 0) < 1;
}

/** Thrown inside an invitation transaction so everything it did is rolled back. */
class InvitationNotPending extends Error {
  constructor() {
    super('invitation_not_pending');
  }
}

/** Another request holds the organization's member lock for too long; routes answer 503. */
export class OrganizationBusyError extends Error {
  constructor() {
    super('Organization is busy');
    this.name = 'OrganizationBusyError';
  }
}

// ---- WP2: team members (team-membership-routes.ts) ----

const TEAM_LOCK_TIMEOUT_MS = 5000;

const TEAM_ROLE_RANK: Record<TeamRole, number> = { owner: 3, admin: 2, member: 1 };

/** A stored role outside teamRoles counts as 'member'. */
function normalizeTeamRole(role: unknown): TeamRole {
  return (teamRoles as readonly unknown[]).includes(role) ? (role as TeamRole) : 'member';
}

function isTeamManager(role: TeamRole): boolean {
  return role === 'owner' || role === 'admin';
}

/** One member of a team as read inside its lock. */
export interface TeamMemberState {
  userId: number;
  role: TeamRole;
  isActive: boolean;
}

export type TeamDecision = OrganizationDecision;
export type TeamMutationResult<T> = OrganizationMutationResult<T>;

const TEAM_MEMBER_NOT_FOUND = refuseOrganization(404, 'Membership not found');
const TEAM_MANAGER_REQUIRED = refuseOrganization(403, 'Owner or admin role required');
const TEAM_LAST_OWNER_REMOVAL = refuseOrganization(409, 'Cannot remove the sole team owner');
const TEAM_LAST_OWNER_DEMOTION = refuseOrganization(409, 'Cannot demote the sole team owner');

/** Another request holds the team's member lock for too long; routes answer 503. */
export class TeamBusyError extends Error {
  constructor() {
    super('Team is busy');
    this.name = 'TeamBusyError';
  }
}

// Simplified and unified DBStorage
export class DBStorage {
  public db: any;
  public pool: Pool;

  constructor() {
    if (!process.env.DATABASE_URL) {
      console.error('\n========================================');
      console.error('  DATABASE_URL is not set.');
      console.error('  Papyr.us requires a PostgreSQL database.');
      console.error('');
      console.error('  Quick start:');
      console.error('    1. cp .env.example .env');
      console.error('    2. Set DATABASE_URL in .env');
      console.error('       Example: postgresql://user:pass@localhost:5432/papyrus');
      console.error('    3. Run: npm run db:push');
      console.error('');
      console.error('  Or use Docker: docker-compose up -d');
      console.error('========================================\n');
      throw new Error('DATABASE_URL is required. See .env.example for setup instructions.');
    }

    this.pool = new Pool({
      connectionString: process.env.DATABASE_URL,
    });

    // Prevent idle-client errors from crashing the process
    this.pool.on('error', (err) => {
      console.error('[DB Pool] Unexpected error on idle client:', err.message);
    });

    this.db = drizzle(this.pool);
  }

  // All method implementations remain the same as before...
  async getWikiPage(id: number): Promise<WikiPage | undefined> {
    const result = await this.db
      .select()
      .from(wikiPages)
      .where(and(eq(wikiPages.id, id), isNull(wikiPages.deletedAt)));
    return result[0];
  }

  /**
   * The stored realtime document state of a page (a cache; see services/yjs-collaboration.ts).
   * It carries no access rule of its own: the caller has decided access to the page.
   */
  async getPageYjsState(pageId: number): Promise<{ state: Buffer; epoch: string } | undefined> {
    const [row] = await this.db
      .select({ state: pageYjsStates.state, epoch: pageYjsStates.epoch })
      .from(pageYjsStates)
      .where(eq(pageYjsStates.pageId, pageId));
    return row;
  }

  async savePageYjsState(pageId: number, state: Buffer, epoch: string): Promise<void> {
    await this.db
      .insert(pageYjsStates)
      .values({ pageId, state, epoch })
      .onConflictDoUpdate({
        target: pageYjsStates.pageId,
        set: { state, epoch, updatedAt: sql`now()` },
      });
  }

  async deletePageYjsState(pageId: number): Promise<void> {
    await this.db.delete(pageYjsStates).where(eq(pageYjsStates.pageId, pageId));
  }

  async getWikiPageBySlug(slug: string): Promise<WikiPage | undefined> {
    const result = await this.db
      .select()
      .from(wikiPages)
      .where(and(eq(wikiPages.slug, slug), isNull(wikiPages.deletedAt)));
    return result[0];
  }

  /**
   * Inserts a page under its slug or, while that is taken, the next candidate
   * (`buildUniqueSlugCandidate`). `insert` runs once per candidate; inside a transaction it must
   * run in a savepoint, so a slug conflict leaves the transaction usable.
   */
  private async insertWithUniqueSlug(
    baseSlug: string,
    insert: (slug: string) => Promise<WikiPage | undefined>
  ): Promise<WikiPage> {
    // A daily note's slug (#111) is only created by findOrCreateDailyNote; any other create
    // starts from the next candidate, as it would after a slug conflict.
    const firstAttempt = isReservedDailyNoteSlug(baseSlug) ? 1 : 0;
    for (let attempt = firstAttempt; attempt < MAX_SLUG_INSERT_ATTEMPTS; attempt += 1) {
      try {
        const created = await insert(buildUniqueSlugCandidate(baseSlug, attempt));
        if (created) return created;
        break;
      } catch (error) {
        if (!isSlugUniqueViolation(error) || attempt === MAX_SLUG_INSERT_ATTEMPTS - 1) {
          throw error;
        }
      }
    }
    throw new Error('Failed to allocate a unique page slug');
  }

  /**
   * Creates `page` for `creator`. The page records the creating account and its name as author
   * (or, for automation, no account and the author "Automation"): both come from `creator`, so
   * an `author` or `createdByUserId` carried by `page` is overwritten. An unknown or inactive
   * account creates nothing. The creator id is provenance only; an account's owner grant, written
   * right after the page, is what makes it the page's owner.
   */
  async createWikiPage(page: NewPage, creator: PageCreator): Promise<WikiPage> {
    await this.assertPageCreatorActive(creator);
    // Nesting is made consistent on every write of blocks (shared/block-tree.ts).
    if (page.blocks !== undefined) page = { ...page, blocks: normalizeBlockTree(page.blocks) };
    // Looked up before the transaction: a transaction never waits for a second pool connection.
    const organizationId = await this.organizationForNewPage(
      page.teamId,
      'userId' in creator ? creator.userId : undefined
    );
    // The account row is read under a share lock in the same transaction as the insert, so an
    // account deactivated meanwhile waits for the page and cannot slip one in afterwards.
    const { createdPage, recorded } = await this.db.transaction(async (tx: any) => {
      const recorded = await this.recordedPageCreator(tx, creator);
      const createdPage = await this.insertWithUniqueSlug(page.slug, (slug) =>
        tx.transaction(async (savepoint: any) => {
          const result = await savepoint
            .insert(wikiPages)
            .values({ ...page, slug, organizationId, ...recorded })
            .returning();
          return result[0];
        })
      );
      return { createdPage, recorded };
    });

    if (recorded.createdByUserId !== undefined) {
      const creatorUserId = recorded.createdByUserId;
      try {
        await this.setPageOwner(createdPage.id, creatorUserId, creatorUserId);
      } catch (error) {
        console.error('Failed to set page owner permission:', error);
      }
    }

    // A new page has no link rows yet, so only content with links needs indexing.
    if (hasPageLinks(createdPage.content)) {
      await this.replacePageLinks(createdPage.id, createdPage.content);
    }
    return createdPage;
  }

  /** Refuses an unknown or inactive account before anything else about the page is looked up. */
  private async assertPageCreatorActive(creator: PageCreator): Promise<void> {
    if (!('userId' in creator)) return;
    const [account] = await this.db
      .select({ isActive: users.isActive })
      .from(users)
      .where(eq(users.id, creator.userId));
    if (!account || account.isActive !== true) throw new PageCreatorUnavailableError();
  }

  /**
   * What a new page records about its creator: the account's id and name, or for automation no
   * account and the author "Automation". Throws, so nothing is written, when the account is
   * unknown or inactive. Pass the transaction handle to read inside one.
   */
  private async recordedPageCreator(
    executor: any,
    creator: PageCreator
  ): Promise<{ author: string; createdByUserId: number | undefined }> {
    if (!('userId' in creator)) return { author: AUTOMATION_AUTHOR, createdByUserId: undefined };
    // Share-locked: a deactivation of this account waits for the transaction that creates the page.
    const [account] = await executor
      .select({ name: users.name, isActive: users.isActive })
      .from(users)
      .where(eq(users.id, creator.userId))
      .for('share');
    if (!account || account.isActive !== true) throw new PageCreatorUnavailableError();
    return { author: account.name, createdByUserId: creator.userId };
  }

  /**
   * Creates `page`, a copy of page `sourcePageId` (POST /api/pages/:id/duplicate), the way
   * createWikiPage does, with copies of the source's inline databases (#113 §4), all in one
   * transaction: a failure leaves no copy behind.
   *
   * A database belongs to its page, so a `database_inline` block of `page.blocks` whose database
   * is owned by the source page points at a new database on the copy, with the same properties,
   * the same rows and the relations between those rows; blocks that share a database share its
   * copy. Relations to rows that are not copied stay behind (linking to a row needs editor on its
   * page). Any other database block loses its `schemaId`, so nothing is read from a database of
   * another page, and the editor creates a new, empty one. The source databases are share-locked
   * while they are copied, so properties, rows and their order are copied as of one moment.
   */
  async duplicateWikiPage(
    sourcePageId: number,
    page: NewPage,
    creator: { userId: number }
  ): Promise<WikiPage> {
    const referenced = databaseBlockSchemaIds(page.blocks);
    const creatorUserId = creator.userId;
    await this.assertPageCreatorActive(creator);
    const organizationId = await this.organizationForNewPage(page.teamId, creatorUserId);
    return this.db.transaction(async (tx: any) => {
      const recorded = await this.recordedPageCreator(tx, creator);
      const sources: DatabaseSchema[] =
        referenced.length === 0
          ? []
          : await tx
              .select()
              .from(databaseSchemas)
              .where(
                and(
                  inArray(databaseSchemas.id, referenced),
                  eq(databaseSchemas.pageId, sourcePageId)
                )
              )
              .orderBy(asc(databaseSchemas.id))
              .for('share');

      // The page needs an id before its databases can, so it is inserted without database ids
      // and pointed at the copies before the transaction commits.
      const blocks = normalizeBlockTree(remapDatabaseBlocks(page.blocks, new Map()));
      let copy = await this.insertWithUniqueSlug(page.slug, (slug) =>
        tx.transaction(async (savepoint: any) => {
          const result = await savepoint
            .insert(wikiPages)
            .values({ ...page, slug, blocks, organizationId, ...recorded })
            .returning();
          return result[0];
        })
      );

      const schemaIds = new Map<number, number>();
      for (const source of sources) {
        const [created] = await tx
          .insert(databaseSchemas)
          .values({
            pageId: copy.id,
            name: source.name,
            description: source.description,
            fields: source.fields,
          })
          .returning({ id: databaseSchemas.id });
        schemaIds.set(source.id, created.id);
      }

      if (schemaIds.size > 0) {
        const schemaMap = [...schemaIds].map(([from, to]) => ({ from, to }));
        // Row ids are drawn up front (in the source order), so the relations between copied
        // rows are remapped in the same statement. A relation's ends are judged by the rows,
        // not by its stored schema ids.
        await tx.execute(sql`
          WITH schema_map AS (
            SELECT * FROM jsonb_to_recordset(${JSON.stringify(schemaMap)}::jsonb)
              AS m("from" integer, "to" integer)
          ),
          row_map AS MATERIALIZED (
            SELECT r.id AS old_id,
                   nextval(pg_get_serial_sequence('database_rows', 'id'))::integer AS new_id,
                   m."to" AS schema_id, r.data, r.order_index, r.created_by
              FROM database_rows r
              JOIN schema_map m ON m."from" = r.schema_id
             ORDER BY r.schema_id, r.order_index, r.id
          ),
          copied_rows AS (
            INSERT INTO database_rows (id, schema_id, data, order_index, created_by)
            SELECT new_id, schema_id, data, order_index, created_by FROM row_map
          )
          INSERT INTO database_relations
            (from_schema_id, from_row_id, to_schema_id, to_row_id, property_name)
          SELECT f.schema_id, f.new_id, t.schema_id, t.new_id, rel.property_name
            FROM database_relations rel
            JOIN row_map f ON f.old_id = rel.from_row_id
            JOIN row_map t ON t.old_id = rel.to_row_id
           ORDER BY rel.id
        `);
        const result = await tx
          .update(wikiPages)
          .set({ blocks: normalizeBlockTree(remapDatabaseBlocks(page.blocks, schemaIds)) })
          .where(eq(wikiPages.id, copy.id))
          .returning();
        copy = result[0];
      }

      // As in createWikiPage, a failed owner grant is logged and does not undo the page.
      try {
        await tx.transaction((savepoint: any) =>
          savepoint.insert(pagePermissions).values({
            pageId: copy.id,
            entityType: 'user',
            entityId: creatorUserId,
            permission: 'owner',
            grantedBy: creatorUserId,
          })
        );
      } catch (error) {
        console.error('Failed to set page owner permission:', error);
      }

      if (hasPageLinks(copy.content)) await this.writePageLinks(tx, copy.id, copy.content);
      return copy;
    });
  }

  /**
   * Updates a page that is not in the trash; undefined when there is no such page. A page in the
   * trash is changed only by restoring it (restorePages / restoreWikiPage), so every writer
   * (REST saves, autosave, Yjs, version restore, bulk edits, workflows) leaves it untouched.
   */
  async updateWikiPage(
    id: number,
    page: UpdateWikiPage,
    options?: { ifRevision?: string }
  ): Promise<WikiPage | undefined> {
    // Only the daily-note route gives out daily note slugs (#111).
    if (page.slug !== undefined && isReservedDailyNoteSlug(page.slug)) {
      throw new Error('This slug is reserved for daily notes');
    }
    // Every write of blocks (REST, autosave, Yjs, restore, workflows) keeps the nesting
    // consistent (shared/block-tree.ts).
    if (page.blocks !== undefined) page = { ...page, blocks: normalizeBlockTree(page.blocks) };
    if (options?.ifRevision !== undefined) {
      const { ifRevision } = options;
      // A save based on a revision (WP1): the page row is locked, its revision compared and the
      // write made in one transaction, so of two saves based on the same revision only the first
      // is written and the second sees the page it changed and is refused.
      return this.db.transaction(async (tx: any) => {
        const [locked] = await tx
          .select()
          .from(wikiPages)
          .where(eq(wikiPages.id, id))
          .for('update');
        // A trashed page is not found, as for a read: no answer, no write, nothing recorded.
        if (!locked || locked.deletedAt) return undefined;
        if (pageRevision(locked) !== ifRevision) throw new PageRevisionConflictError(locked);
        if (hasStoredBlocks(page)) await this.settleSeededAnchors(tx, locked);
        const result = await tx.update(wikiPages).set(page).where(eq(wikiPages.id, id)).returning();
        if (result[0] && page.content !== undefined) {
          await this.writePageLinks(tx, id, result[0].content);
        }
        return result[0];
      });
    }
    const live = and(eq(wikiPages.id, id), isNull(wikiPages.deletedAt));
    const storesBlocks = hasStoredBlocks(page);
    if (page.content === undefined && !storesBlocks) {
      const result = await this.db.update(wikiPages).set(page).where(live).returning();
      return result[0];
    }
    // Every content write (REST, autosave, Yjs, restore) passes through here. The content and
    // its link index change in one transaction: the row lock taken by the UPDATE orders
    // concurrent saves of the same page, so the index always matches the content that won.
    return this.db.transaction(async (tx: any) => {
      if (storesBlocks) {
        const [unstored] = await tx
          .select()
          .from(wikiPages)
          .where(and(live, sql`COALESCE(${wikiPages.blocks}, '[]'::jsonb) = '[]'::jsonb`))
          .for('update');
        if (unstored) await this.settleSeededAnchors(tx, unstored);
      }
      const result = await tx.update(wikiPages).set(page).where(live).returning();
      if (result[0] && page.content !== undefined) {
        await this.writePageLinks(tx, id, result[0].content);
      }
      return result[0];
    });
  }

  /**
   * Called on the locked row of a page that is about to get stored blocks. When these are its
   * first, its comment threads stop being anchored by position (services/comment-threads.ts): a
   * thread whose block has already moved away gets an id no block has, so that it is not attached
   * to the block stored at that position.
   */
  private async settleSeededAnchors(tx: any, before: WikiPage): Promise<void> {
    if (hasStoredBlocks(before)) return;
    const threads = await tx
      .select({
        id: comments.id,
        blockId: comments.blockId,
        blockExcerpt: comments.blockExcerpt,
      })
      .from(comments)
      .where(and(eq(comments.pageId, before.id), isNotNull(comments.blockId)));
    for (const { id } of threadsOffTheirBlock<any>(threads, before)) {
      await tx
        .update(comments)
        .set({ blockId: `block_gone_${id}` })
        .where(eq(comments.id, id));
    }
  }

  /**
   * Restore a version of a page. In one transaction on the locked page row, the page as it is at
   * that moment is kept as a "Before restore" version and then replaced by the version's title and
   * body, so a save that landed just before is in that version and a save that lands after waits
   * for the restore instead of being overwritten unseen. Not guarded by a base revision: restoring
   * is a deliberate act on a chosen version, and the state it replaces is kept.
   */
  async restorePageVersion(
    pageId: number,
    versionId: number
  ): Promise<{ page: WikiPage } | { missing: 'page' | 'version' }> {
    return this.db.transaction(async (tx: any) => {
      const [locked] = await tx
        .select()
        .from(wikiPages)
        .where(eq(wikiPages.id, pageId))
        .for('update');
      // A page in the trash is changed only by restoring it from there
      if (!locked || locked.deletedAt) return { missing: 'page' as const };
      const [version] = await tx
        .select()
        .from(pageVersions)
        .where(and(eq(pageVersions.id, versionId), eq(pageVersions.pageId, pageId)));
      if (!version) return { missing: 'version' as const };

      const [latest] = await tx
        .select({ maxVersion: sql<number>`COALESCE(MAX(${pageVersions.versionNumber}), 0)` })
        .from(pageVersions)
        .where(eq(pageVersions.pageId, pageId));
      await tx.insert(pageVersions).values({
        pageId,
        title: locked.title,
        content: locked.content,
        blocks: locked.blocks || [],
        author: locked.author,
        versionNumber: Number(latest?.maxVersion || 0) + 1,
        changeDescription: 'Before restore',
      });
      // A version's nesting is made consistent like any other write; content follows the blocks
      // when that changed them (versions from before nesting was normalised).
      const blocks = normalizeBlockTree(version.blocks as any);
      const content = blocks === version.blocks ? version.content : blocksToMarkdown(blocks);
      if (hasStoredBlocks({ blocks })) await this.settleSeededAnchors(tx, locked);
      const [restored] = await tx
        .update(wikiPages)
        .set({ title: version.title, content, blocks })
        .where(eq(wikiPages.id, pageId))
        .returning();
      await this.writePageLinks(tx, pageId, restored.content);
      // A client's copy of the realtime document from before the restore must not merge into the
      // restored page: the stored state goes with the restore (an open document is stored anew).
      await tx.delete(pageYjsStates).where(eq(pageYjsStates.pageId, pageId));
      return { page: restored as WikiPage };
    });
  }

  /** A version of a page, or undefined when there is none with that id on that page. */
  async getPageVersion(pageId: number, versionId: number) {
    const [version] = await this.db
      .select()
      .from(pageVersions)
      .where(and(eq(pageVersions.id, versionId), eq(pageVersions.pageId, pageId)));
    return version;
  }

  /**
   * Add and remove tags in one statement, against the tags the row has at that moment (a tag saved
   * by someone else a moment ago is kept). It gives the result the read-modify-write it replaces
   * gave: when `add` is passed (even empty) the list is collapsed to its first occurrences with the
   * added tags after them; without `add` the existing tags, duplicates included, are kept as they
   * are; a tag that is both added and removed is removed. A trashed page is not touched and not
   * answered. Nothing else on the page changes.
   */
  async mergePageTags(
    id: number,
    change: { add?: string[]; remove?: string[] }
  ): Promise<WikiPage | undefined> {
    const list = (values: unknown[]) =>
      values.length > 0
        ? sql`ARRAY[${sql.join(
            values.map((tag) => sql`${String(tag)}`),
            sql`, `
          )}]::text[]`
        : sql`ARRAY[]::text[]`;
    const usable = (values: string[] | undefined) =>
      (values ?? []).filter((tag) => typeof tag === 'string' || typeof tag === 'number');
    const remove = list(usable(change.remove));
    const kept = Array.isArray(change.add)
      ? sql`SELECT merged.tag FROM (
              SELECT u.tag, MIN(u.position) AS position
                FROM unnest(${wikiPages.tags} || ${list(usable(change.add))}) WITH ORDINALITY AS u(tag, position)
               GROUP BY u.tag
            ) AS merged
           WHERE NOT (merged.tag = ANY(${remove}))
           ORDER BY merged.position`
      : sql`SELECT u.tag FROM unnest(${wikiPages.tags}) WITH ORDINALITY AS u(tag, position)
           WHERE NOT (u.tag = ANY(${remove}))
           ORDER BY u.position`;
    const [updated] = await this.db
      .update(wikiPages)
      .set({ tags: sql`ARRAY(${kept})` })
      .where(and(eq(wikiPages.id, id), isNull(wikiPages.deletedAt)))
      .returning();
    return updated;
  }

  /**
   * Keep page_links in step with a page's content (issue #103 E6): the targets of its
   * `[[page:<id>]]` tokens that exist, other than itself. Unknown ids are skipped, not refused:
   * a token to a page that is gone still renders, as an inaccessible link.
   */
  async replacePageLinks(sourcePageId: number, content: string | null | undefined): Promise<void> {
    await this.db.transaction((tx: any) => this.writePageLinks(tx, sourcePageId, content));
  }

  /**
   * Rewrite a page's link rows inside the caller's transaction, in a savepoint: if the index
   * cannot be written, the content still saves and the error is logged (a stale index only
   * affects backlinks until the next save).
   */
  private async writePageLinks(
    tx: any,
    sourcePageId: number,
    content: string | null | undefined
  ): Promise<void> {
    const targets = extractPageLinkIds(content).filter((id) => id !== sourcePageId);
    try {
      await tx.transaction(async (savepoint: any) => {
        await savepoint.execute(sql`DELETE FROM page_links WHERE source_page_id = ${sourcePageId}`);
        if (targets.length > 0) {
          await savepoint.execute(sql`
            INSERT INTO page_links (source_page_id, target_page_id)
            SELECT ${sourcePageId}, id FROM wiki_pages
             WHERE id IN (${sql.join(
               targets.map((target) => sql`${target}`),
               sql`, `
             )})
            ON CONFLICT DO NOTHING`);
        }
      });
    } catch (error) {
      console.error('Failed to update page links:', (error as Error)?.message);
    }
  }

  /** Pages linking to `targetPageId` that the viewer may list, live ones only. */
  async getReadableBacklinks(
    userId: number | undefined,
    targetPageId: number
  ): Promise<Array<{ id: number; title: string; slug: string; icon: string | null }>> {
    const viewer = await this.getPageViewer(userId);
    return this.db
      .select({
        id: wikiPages.id,
        title: wikiPages.title,
        slug: wikiPages.slug,
        icon: wikiPages.icon,
      })
      .from(pageLinks)
      .innerJoin(wikiPages, eq(pageLinks.sourcePageId, wikiPages.id))
      .where(
        and(
          eq(pageLinks.targetPageId, targetPageId),
          isNull(wikiPages.deletedAt),
          this.listableBy(viewer)
        )
      )
      .orderBy(asc(wikiPages.title), asc(wikiPages.id))
      .limit(200);
  }

  /**
   * Titles of the pages among `ids` that are live and readable by the viewer, for exports that
   * write links as titles (#113 vault and single-page export). An id missing from the result is
   * deleted, unknown or unreadable; callers must not tell those apart. These are pages asked for
   * by id, so the rule is GET /api/pages/:id's (`readableBy`, like the link preview), not the
   * workspace listing scope.
   */
  async resolveReadablePageLinks(
    viewer: PageViewer,
    ids: number[]
  ): Promise<Array<{ id: number; title: string; slug: string; icon: string | null }>> {
    const unique = Array.from(new Set(ids.filter(isPageId)));
    const found: Array<{ id: number; title: string; slug: string; icon: string | null }> = [];
    // Batches keep every query far below Postgres' bind-parameter limit.
    for (let at = 0; at < unique.length; at += RESOLVE_LINKS_BATCH) {
      const rows = await this.db
        .select({
          id: wikiPages.id,
          title: wikiPages.title,
          slug: wikiPages.slug,
          icon: wikiPages.icon,
        })
        .from(wikiPages)
        .where(
          and(
            inArray(wikiPages.id, unique.slice(at, at + RESOLVE_LINKS_BATCH)),
            isNull(wikiPages.deletedAt),
            this.readableBy(viewer)
          )
        );
      for (const row of rows) found.push(row);
    }
    return found;
  }

  /**
   * Link picker and quick switcher results (issue #103 E6, #111): live pages the viewer may list
   * whose title contains `query`, in one team or among personal pages. An exact title comes
   * first, then titles starting with the query, then the most recently updated, so the switcher
   * always sees an existing page of the typed name before it offers to create one.
   */
  async searchLinkTargets(
    userId: number | undefined,
    scope: { teamId?: number; personalOnly?: boolean },
    query: string,
    limit = 20
  ): Promise<
    Array<{ id: number; title: string; slug: string; icon: string | null; updatedAt: Date }>
  > {
    const viewer = await this.getPageViewer(userId);
    const conditions: SQL[] = [isNull(wikiPages.deletedAt), this.listableBy(viewer)];
    if (scope.teamId !== undefined) conditions.push(eq(wikiPages.teamId, scope.teamId));
    if (scope.personalOnly) conditions.push(isNull(wikiPages.teamId));
    const q = query.trim();
    const order: SQL[] = [];
    if (q) {
      // LIKE wildcards in the query match literally.
      const escaped = q.replace(/[\\%_]/g, (c) => `\\${c}`);
      conditions.push(sql`${wikiPages.title} ILIKE ${'%' + escaped + '%'}`);
      const lowered = q.toLowerCase();
      const loweredEscaped = lowered.replace(/[\\%_]/g, (c) => `\\${c}`);
      order.push(sql`CASE WHEN lower(${wikiPages.title}) = ${lowered} THEN 0
        WHEN lower(${wikiPages.title}) LIKE ${loweredEscaped + '%'} THEN 1 ELSE 2 END`);
    }
    return this.db
      .select({
        id: wikiPages.id,
        title: wikiPages.title,
        slug: wikiPages.slug,
        icon: wikiPages.icon,
        updatedAt: wikiPages.updatedAt,
      })
      .from(wikiPages)
      .where(and(...conditions))
      .orderBy(...order, desc(wikiPages.updatedAt))
      .limit(Math.min(Math.max(limit, 1), 50));
  }

  async deleteWikiPage(id: number): Promise<boolean> {
    // Soft delete: set deletedAt timestamp
    const result = await this.db
      .update(wikiPages)
      .set({ deletedAt: new Date() })
      .where(and(eq(wikiPages.id, id), isNull(wikiPages.deletedAt)))
      .returning();
    return result.length > 0;
  }

  /** Hard delete, only for a page that is already in the trash (soft-deleted). */
  async permanentlyDeleteWikiPage(id: number): Promise<boolean> {
    const result = await this.db
      .delete(wikiPages)
      .where(and(eq(wikiPages.id, id), sql`${wikiPages.deletedAt} IS NOT NULL`))
      .returning();
    return result.length > 0;
  }

  async restoreWikiPage(id: number): Promise<WikiPage | undefined> {
    return this.db.transaction(async (tx: any) => {
      const result = await tx
        .update(wikiPages)
        .set({ deletedAt: null })
        .where(eq(wikiPages.id, id))
        .returning();
      await tx.delete(pageYjsStates).where(eq(pageYjsStates.pageId, id));
      return result[0];
    });
  }

  /**
   * The trash as one viewer may list it: trashed pages they can read (the listing rule, minus the
   * live-page filter), newest first, optionally of one team. Never the body: a list does not need
   * it, and a trashed page is only read through its own routes.
   */
  async getTrashPages(viewer: PageViewer, teamId?: number): Promise<TrashedPage[]> {
    const conditions: SQL[] = [sql`${wikiPages.deletedAt} IS NOT NULL`, this.listableBy(viewer)];
    if (teamId) {
      conditions.push(eq(wikiPages.teamId, teamId));
    }
    return this.db
      .select({
        id: wikiPages.id,
        title: wikiPages.title,
        slug: wikiPages.slug,
        icon: wikiPages.icon,
        folder: wikiPages.folder,
        author: wikiPages.author,
        teamId: wikiPages.teamId,
        deletedAt: wikiPages.deletedAt,
        updatedAt: wikiPages.updatedAt,
      })
      .from(wikiPages)
      .where(and(...conditions))
      .orderBy(desc(wikiPages.deletedAt));
  }

  async emptyTrash(teamId?: number): Promise<number> {
    const conditions = [sql`${wikiPages.deletedAt} IS NOT NULL`];
    if (teamId) {
      conditions.push(eq(wikiPages.teamId, teamId));
    }
    const result = await this.db
      .delete(wikiPages)
      .where(and(...conditions))
      .returning();
    return result.length;
  }

  async searchWikiPages(
    params: SearchParams,
    options: { readableBy?: PageViewer } = {}
  ): Promise<{ pages: WikiPage[]; total: number }> {
    // Enable FTS by default (can be disabled with SEARCH_USE_FTS=false)
    const useFts = (process.env.SEARCH_USE_FTS || 'true').toLowerCase() === 'true';
    const hasQuery = !!(params.query && params.query.trim().length > 0);

    // Sanitize query for FTS
    const sanitizeQuery = (q: string) =>
      q
        .trim()
        .replace(/[:&|!()]/g, ' ')
        .replace(/\s+/g, ' ');

    // The full-text query, with the search text as a bound parameter.
    const tsQuery =
      useFts && hasQuery ? sql`plainto_tsquery('simple', ${sanitizeQuery(params.query!)})` : null;

    const query = this.db.select({ ...wikiPages }).from(wikiPages);
    const countQuery = this.db.select({ count: sql`count(*)` }).from(wikiPages);

    const conditions = [];

    // Always exclude soft-deleted pages
    conditions.push(isNull(wikiPages.deletedAt));

    if (hasQuery) {
      if (tsQuery) {
        conditions.push(sql`search_vector @@ ${tsQuery}`);
      } else {
        // Fallback to LIKE search on title and content
        conditions.push(
          sql`(${wikiPages.title} ILIKE ${'%' + params.query + '%'} OR ${wikiPages.content} ILIKE ${'%' + params.query + '%'})`
        );
      }
    }
    if (params.folder) {
      conditions.push(eq(wikiPages.folder, params.folder));
    }
    if (params.teamId === 'null') {
      // Special sentinel: only return pages with no team (global/personal pages)
      conditions.push(isNull(wikiPages.teamId));
    } else if (params.teamId) {
      conditions.push(eq(wikiPages.teamId, Number(params.teamId)));
    }
    if (params.tags && params.tags.length > 0) {
      // Use ARRAY constructor to ensure proper type casting
      conditions.push(
        sql`${wikiPages.tags} && ARRAY[${sql.join(
          params.tags.map((t) => sql`${t}`),
          sql`, `
        )}]::text[]`
      );
    }
    if (options.readableBy) {
      // Applied in SQL so totals and pagination never count pages the viewer cannot list: other
      // organizations' pages included (issue #124 X1).
      conditions.push(this.listableBy(options.readableBy));
    }

    if (conditions.length > 0) {
      query.where(and(...conditions));
      countQuery.where(and(...conditions));
    }

    const totalResult = await countQuery;
    const total = Number(totalResult[0].count);

    // Apply ordering and pagination
    if (tsQuery && params.sort === 'rank') {
      // Relevance first, newest first among equals (#131). The rank is an ORDER BY expression
      // only: it is not selected, so rows keep the shape of the other sorts.
      query
        .limit(params.limit || 20)
        .offset(params.offset || 0)
        .orderBy(desc(sql`ts_rank(search_vector, ${tsQuery})`), desc(wikiPages.updatedAt));
    } else {
      // Default: order by update time
      query
        .limit(params.limit || 20)
        .offset(params.offset || 0)
        .orderBy(desc(wikiPages.updatedAt));
    }

    const pages = await query;
    return { pages, total };
  }

  /**
   * Team-scoped full-text retrieval over wiki pages.
   *
   * Ranking, snippet extraction and the top-k cut all happen in Postgres so the
   * caller never materialises a workspace in memory. Backing index:
   * `idx_wiki_pages_search_vector` (see drizzle/0005_add_wiki_pages_fts.sql).
   *
   * Guarantees enforced here:
   *   - only pages whose `team_id` is in `teamIds` are considered;
   *   - soft-deleted pages (`deleted_at IS NOT NULL`) are excluded;
   *   - at most `limit` rows are returned.
   */
  async retrieveTeamScopedPages(params: {
    query: string;
    teamIds: number[];
    limit: number;
  }): Promise<RetrievedPageRow[]> {
    // An empty team set can never match anything; avoid emitting `IN ()`.
    if (params.teamIds.length === 0) return [];

    const tsquery = sql`plainto_tsquery('simple', ${params.query})`;
    const rank = sql<number>`ts_rank(search_vector, ${tsquery})`;

    const rows: RetrievedPageRow[] = await this.db
      .select({
        pageId: wikiPages.id,
        teamId: wikiPages.teamId,
        slug: wikiPages.slug,
        title: wikiPages.title,
        // StartSel/StopSel are quoted empty strings so no highlight markers are
        // emitted. Writing them unquoted (`StartSel=`) does NOT mean "empty" —
        // Postgres consumes the rest of the option string as the value and the
        // default `</b>` stop marker survives into the snippet.
        //
        // ts_headline still does not sanitise the document: content such as
        // `<img src=x onerror=...>` can appear verbatim in the output. Snippets are
        // therefore untrusted plain text and must never be rendered as HTML.
        snippet: sql<string>`ts_headline('simple', ${wikiPages.content}, ${tsquery}, 'MaxFragments=1,MaxWords=40,MinWords=15,ShortWord=3,StartSel="",StopSel=""')`,
        score: rank,
      })
      .from(wikiPages)
      .where(
        and(
          isNull(wikiPages.deletedAt),
          inArray(wikiPages.teamId, params.teamIds),
          sql`search_vector @@ ${tsquery}`
        )
      )
      .orderBy(desc(rank), desc(wikiPages.updatedAt))
      .limit(params.limit);
    // Toggles are `<details>`/`<summary>` in content; a snippet shows their text, not the markup.
    return rows.map((row) => ({
      ...row,
      snippet: row.snippet == null ? row.snippet : snippetText(row.snippet),
    }));
  }

  /** Who is listing pages: identity plus current team memberships, loaded from the database. */
  async getPageViewer(userId?: number): Promise<PageViewer> {
    if (!userId) return ANONYMOUS_PAGE_VIEWER;
    const [user] = await this.db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId));
    return {
      userId,
      email: user?.email,
      organizationId: await this.getUserOrganizationId(userId),
      teamIds: await this.getUserTeamIds(userId),
    };
  }

  /** Pages of the viewer's organization; nothing for a viewer without one (issue #124 X1). */
  private inViewerOrganization(viewer: PageViewer): SQL {
    return viewer.organizationId == null
      ? sql`false`
      : eq(wikiPages.organizationId, viewer.organizationId);
  }

  /**
   * SQL form of `checkPagePermission(viewer, page, 'viewer')`, for listings that must never
   * reveal a page GET /api/pages/:id would refuse:
   * - any page with a public grant of one of the four levels (a public grant is honoured as
   *   viewer or commenter at most, so every one of them reads: effectivePublicLevel);
   * - otherwise only pages of the viewer's own organization (issue #124 X1), and among those:
   *   - team pages: current members of the team, or a grant to one of the viewer's teams;
   *     authorship and user grants need membership, so they add nothing here;
   *   - team-less pages: (signed in) open without explicit permissions; otherwise authorship,
   *     a user grant, or a grant to one of the viewer's teams.
   */
  private readableBy(viewer: PageViewer): SQL {
    const validPermission = sql`pp.permission IN ('viewer', 'commenter', 'editor', 'owner')`;
    const grant = (clause: SQL) =>
      sql`EXISTS (SELECT 1 FROM page_permissions pp WHERE pp.page_id = ${wikiPages.id} AND ${validPermission} AND ${clause})`;
    const hasPermissions = sql`EXISTS (SELECT 1 FROM page_permissions pp WHERE pp.page_id = ${wikiPages.id})`;
    const teamless = isNull(wikiPages.teamId);

    const publicGrant = grant(sql`pp.entity_type = 'public'`);
    if (!viewer.userId || viewer.organizationId == null) return publicGrant;

    const conditions: SQL[] = [
      and(sql`NOT ${hasPermissions}`, teamless)!,
      and(teamless, grant(sql`pp.entity_type = 'user' AND pp.entity_id = ${viewer.userId}`))!,
    ];
    if (viewer.email) {
      // The author text names an owner only on a page with no recorded creator (older pages).
      conditions.push(
        and(
          teamless,
          hasPermissions,
          isNull(wikiPages.createdByUserId),
          eq(wikiPages.author, viewer.email)
        )!
      );
    }
    if (viewer.teamIds.length > 0) {
      conditions.push(inArray(wikiPages.teamId, viewer.teamIds));
      conditions.push(
        grant(
          sql`pp.entity_type = 'team' AND pp.entity_id IN (${sql.join(
            viewer.teamIds.map((teamId) => sql`${teamId}`),
            sql`, `
          )})`
        )
      );
    }
    return or(publicGrant, and(this.inViewerOrganization(viewer), or(...conditions)))!;
  }

  /**
   * Listing scope: the viewer's organization (issue #124 X1), and in it the viewer's teams plus
   * team-less pages (the scope GET /api/pages already applies), narrowed to pages the viewer
   * can read. A publicly shared page of another organization opens by link but is never listed.
   * Listings therefore also honour team revocation immediately.
   */
  private listableBy(viewer: PageViewer): SQL {
    const teamScope =
      viewer.teamIds.length > 0
        ? or(isNull(wikiPages.teamId), inArray(wikiPages.teamId, viewer.teamIds))!
        : isNull(wikiPages.teamId);
    return and(this.inViewerOrganization(viewer), teamScope, this.readableBy(viewer))!;
  }

  /**
   * `listableBy` for read paths outside this class (the knowledge graph, local graph, unlinked
   * mentions and daily notes, #111): every page such a path lists must satisfy it.
   */
  readablePageCondition(viewer: PageViewer): SQL {
    return this.listableBy(viewer);
  }

  /**
   * Live pages of one workspace scope (a team, or `null` for team-less pages) that the viewer can
   * read: the base condition of the #111 read paths.
   */
  readablePagesInScope(viewer: PageViewer, teamId: number | null): SQL {
    return and(
      isNull(wikiPages.deletedAt),
      teamId === null ? isNull(wikiPages.teamId) : eq(wikiPages.teamId, teamId),
      this.listableBy(viewer)
    )!;
  }

  async getReadableWikiPagesByFolder(folder: string, userId: number): Promise<WikiPage[]> {
    const viewer = await this.getPageViewer(userId);
    return this.db
      .select()
      .from(wikiPages)
      .where(
        and(eq(wikiPages.folder, folder), isNull(wikiPages.deletedAt), this.listableBy(viewer))
      )
      .orderBy(desc(wikiPages.updatedAt));
  }

  async getReadableChildPages(parentId: number, userId?: number): Promise<WikiPage[]> {
    const viewer = await this.getPageViewer(userId);
    return this.db
      .select()
      .from(wikiPages)
      .where(
        and(eq(wikiPages.parentId, parentId), isNull(wikiPages.deletedAt), this.listableBy(viewer))
      )
      .orderBy(desc(wikiPages.updatedAt));
  }

  /**
   * Rows for the page tree (issue #103 E5): live pages the viewer may list, optionally limited to
   * one team or to personal (team-less) pages. Nesting and the hidden-parent rule live in
   * server/services/page-tree.ts.
   */
  async getReadablePageTreeRows(
    userId: number | undefined,
    scope: { teamId?: number; personalOnly?: boolean } = {},
    viewerOverride?: PageViewer
  ): Promise<PageTreeRow[]> {
    const viewer = viewerOverride ?? (await this.getPageViewer(userId));
    const conditions: SQL[] = [isNull(wikiPages.deletedAt), this.listableBy(viewer)];
    if (scope.teamId !== undefined) conditions.push(eq(wikiPages.teamId, scope.teamId));
    if (scope.personalOnly) conditions.push(isNull(wikiPages.teamId));
    return this.db
      .select({
        id: wikiPages.id,
        title: wikiPages.title,
        slug: wikiPages.slug,
        icon: wikiPages.icon,
        parentId: wikiPages.parentId,
        position: wikiPages.position,
        folder: wikiPages.folder,
        teamId: wikiPages.teamId,
        updatedAt: wikiPages.updatedAt,
        createdAt: wikiPages.createdAt,
      })
      .from(wikiPages)
      .where(and(...conditions))
      .limit(5000);
  }

  /** Ids of every live descendant of a page, readable or not (for move and trash rules). */
  async getLiveDescendantIds(pageId: number): Promise<number[]> {
    const { rows } = await this.pool.query(
      `WITH RECURSIVE sub AS (
         SELECT id FROM wiki_pages WHERE parent_id = $1 AND deleted_at IS NULL
         UNION
         SELECT w.id FROM wiki_pages w JOIN sub ON w.parent_id = sub.id
          WHERE w.deleted_at IS NULL
       )
       SELECT id FROM sub`,
      [pageId]
    );
    return rows.map((r: { id: number }) => r.id).filter((id: number) => id !== pageId);
  }

  /**
   * Ids of every descendant of a page, trashed ones included (restoring a trashed page brings
   * its links back, so cycle checks must see through it).
   */
  async getAllDescendantIds(pageId: number): Promise<number[]> {
    const { rows } = await this.pool.query(
      `WITH RECURSIVE sub AS (
         SELECT id FROM wiki_pages WHERE parent_id = $1
         UNION
         SELECT w.id FROM wiki_pages w JOIN sub ON w.parent_id = sub.id
       )
       SELECT id FROM sub`,
      [pageId]
    );
    return rows.map((r: { id: number }) => r.id).filter((id: number) => id !== pageId);
  }

  /**
   * The siblings the viewer can see under `parentId` (null = root) in one team or among personal
   * pages, in tree order. Only these are renumbered on a move, so a move never writes to pages
   * the viewer cannot read.
   */
  async getReadableSiblingIds(
    userId: number | undefined,
    parentId: number | null,
    teamId: number | null
  ): Promise<number[]> {
    const viewer = await this.getPageViewer(userId);
    const rows = await this.db
      .select({ id: wikiPages.id })
      .from(wikiPages)
      .where(
        and(
          isNull(wikiPages.deletedAt),
          parentId === null ? isNull(wikiPages.parentId) : eq(wikiPages.parentId, parentId),
          teamId === null ? isNull(wikiPages.teamId) : eq(wikiPages.teamId, teamId),
          this.listableBy(viewer)
        )
      )
      .orderBy(
        sql`${wikiPages.position} ASC NULLS LAST`,
        asc(wikiPages.createdAt),
        asc(wikiPages.id)
      );
    return rows.map((r: { id: number }) => r.id);
  }

  /** Put `pageId` under `parentId` and number `orderedIds` (its new siblings, itself included). */
  async placePageInTree(
    pageId: number,
    parentId: number | null,
    orderedIds: number[]
  ): Promise<void> {
    await this.db.transaction(async (tx: any) => {
      await tx.update(wikiPages).set({ parentId }).where(eq(wikiPages.id, pageId));
      for (const [index, id] of orderedIds.entries()) {
        await tx.update(wikiPages).set({ position: index }).where(eq(wikiPages.id, id));
      }
    });
  }

  /** Trash several pages at one instant, so a later restore can tell they went together. */
  async trashPages(ids: number[]): Promise<number> {
    if (ids.length === 0) return 0;
    const result = await this.db
      .update(wikiPages)
      .set({ deletedAt: new Date() })
      .where(and(inArray(wikiPages.id, ids), isNull(wikiPages.deletedAt)))
      .returning({ id: wikiPages.id });
    return result.length;
  }

  /** A trashed page plus the descendants trashed in the same delete (same deleted_at). */
  async getTrashedTogetherIds(pageId: number): Promise<number[]> {
    const { rows } = await this.pool.query(
      `WITH RECURSIVE sub AS (
         SELECT id, deleted_at FROM wiki_pages WHERE id = $1
         UNION
         SELECT w.id, w.deleted_at FROM wiki_pages w JOIN sub ON w.parent_id = sub.id
       )
       SELECT id FROM sub
        WHERE deleted_at IS NOT NULL
          AND deleted_at = (SELECT deleted_at FROM wiki_pages WHERE id = $1)`,
      [pageId]
    );
    return rows.map((r: { id: number }) => r.id);
  }

  async restorePages(ids: number[]): Promise<number> {
    if (ids.length === 0) return 0;
    // A restored page's realtime document starts over (see restorePageVersion): its stored state
    // goes in the same transaction, whether or not a collaboration server is running.
    return this.db.transaction(async (tx: any) => {
      const result = await tx
        .update(wikiPages)
        .set({ deletedAt: null })
        .where(inArray(wikiPages.id, ids))
        .returning({ id: wikiPages.id });
      await tx.delete(pageYjsStates).where(inArray(pageYjsStates.pageId, ids));
      return result.length;
    });
  }

  async getReadableTags(userId: number): Promise<Tag[]> {
    const viewer = await this.getPageViewer(userId);
    const allPages = await this.db
      .select({ tags: wikiPages.tags })
      .from(wikiPages)
      .where(and(isNull(wikiPages.deletedAt), this.listableBy(viewer)));
    const tagCounts = new Map<string, number>();
    allPages.forEach((page: { tags: string[] }) => {
      page.tags?.forEach((tag: string) => {
        tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      });
    });
    return Array.from(tagCounts.entries()).map(([name, count]) => ({ name, count }));
  }

  /**
   * Pages the tag pane (#137) reads: live pages of one scope (a team, or `null` for team-less
   * pages) the viewer can list (`readablePagesInScope`), most recently updated first, at most
   * `limit`. No body; `getTagPaneContent` loads the content in batches.
   */
  async getTagPaneRows(
    viewer: PageViewer,
    teamId: number | null,
    limit: number
  ): Promise<TagPaneRow[]> {
    return this.db
      .select({
        id: wikiPages.id,
        title: wikiPages.title,
        slug: wikiPages.slug,
        icon: wikiPages.icon,
        teamId: wikiPages.teamId,
        updatedAt: wikiPages.updatedAt,
        tags: wikiPages.tags,
      })
      .from(wikiPages)
      .where(this.readablePagesInScope(viewer, teamId))
      .orderBy(desc(wikiPages.updatedAt), desc(wikiPages.id))
      .limit(limit);
  }

  /**
   * The first `maxChars` characters of the content of the given pages, for their inline `#tags`
   * (#137). The scope and read rule are applied again, so a page that left them since
   * `getTagPaneRows` gives nothing. Pages whose content has no `#` followed by a character that
   * can start a tag name (only headings, say) are skipped.
   */
  async getTagPaneContent(
    viewer: PageViewer,
    teamId: number | null,
    ids: number[],
    maxChars: number
  ): Promise<Array<{ id: number; content: string }>> {
    if (ids.length === 0) return [];
    return this.db
      .select({
        id: wikiPages.id,
        content: sql<string>`left(${wikiPages.content}, ${maxChars})`,
      })
      .from(wikiPages)
      .where(
        and(
          inArray(wikiPages.id, ids),
          this.readablePagesInScope(viewer, teamId),
          sql`${wikiPages.content} ~ '#[^[:space:]#]'`
        )
      );
  }

  /**
   * Source rows of the knowledge graph (#111 §1): live pages of the given teams the viewer can
   * read (most recently updated first, capped), and the `page_links` rows whose both ends are
   * among them. `content` feeds legacy `[[Title]]` edges and AI suggestions only; the graph
   * response never carries it.
   */
  async getKnowledgeGraphSource(
    viewer: PageViewer,
    teamIds: number[],
    limit = 2000
  ): Promise<{
    pages: Array<{
      id: number;
      title: string;
      slug: string;
      icon: string | null;
      tags: string[] | null;
      content: string | null;
    }>;
    links: Array<{ sourcePageId: number; targetPageId: number }>;
  }> {
    if (teamIds.length === 0) return { pages: [], links: [] };
    // Equivalent to OR-ing readablePagesInScope over the teams, without repeating the ACL SQL.
    const pages = await this.db
      .select({
        id: wikiPages.id,
        title: wikiPages.title,
        slug: wikiPages.slug,
        icon: wikiPages.icon,
        tags: wikiPages.tags,
        content: wikiPages.content,
      })
      .from(wikiPages)
      .where(
        and(
          isNull(wikiPages.deletedAt),
          inArray(wikiPages.teamId, teamIds),
          this.readablePageCondition(viewer)
        )
      )
      .orderBy(desc(wikiPages.updatedAt))
      .limit(limit);
    if (pages.length === 0) return { pages, links: [] };
    const ids = pages.map((page: { id: number }) => page.id);
    const links = await this.db
      .select({ sourcePageId: pageLinks.sourcePageId, targetPageId: pageLinks.targetPageId })
      .from(pageLinks)
      .where(and(inArray(pageLinks.sourcePageId, ids), inArray(pageLinks.targetPageId, ids)));
    return { pages, links };
  }

  /**
   * Readable neighbourhood of a page in `page_links` (#111 §2 local graph): pages it links to and
   * pages linking to it, up to `depth` hops, then every link among those pages. Traversal only
   * passes through live pages the viewer can read, so an unreadable or trashed page is neither
   * shown nor used as a bridge. The centre page itself is the caller's (already checked) page.
   */
  async getLocalPageGraph(
    viewer: PageViewer,
    pageId: number,
    depth: 1 | 2,
    maxNodes = 150
  ): Promise<{
    neighbours: Array<{ id: number; title: string; slug: string; icon: string | null }>;
    links: Array<{ sourcePageId: number; targetPageId: number }>;
  }> {
    const neighbours: Array<{ id: number; title: string; slug: string; icon: string | null }> = [];
    const known = new Set<number>([pageId]);
    let frontier = [pageId];
    for (let level = 0; level < depth && frontier.length > 0 && known.size < maxNodes; level++) {
      const rows = await this.db
        .select({
          id: wikiPages.id,
          title: wikiPages.title,
          slug: wikiPages.slug,
          icon: wikiPages.icon,
        })
        .from(wikiPages)
        .where(
          and(
            or(
              inArray(
                wikiPages.id,
                this.db
                  .select({ id: pageLinks.targetPageId })
                  .from(pageLinks)
                  .where(inArray(pageLinks.sourcePageId, frontier))
              ),
              inArray(
                wikiPages.id,
                this.db
                  .select({ id: pageLinks.sourcePageId })
                  .from(pageLinks)
                  .where(inArray(pageLinks.targetPageId, frontier))
              )
            ),
            sql`${wikiPages.id} NOT IN (${sql.join(
              [...known].map((id) => sql`${id}`),
              sql`, `
            )})`,
            isNull(wikiPages.deletedAt),
            this.readablePageCondition(viewer)
          )
        )
        .orderBy(asc(wikiPages.title), asc(wikiPages.id))
        .limit(maxNodes - known.size);
      frontier = [];
      for (const row of rows) {
        known.add(row.id);
        neighbours.push(row);
        frontier.push(row.id);
      }
    }
    if (neighbours.length === 0) return { neighbours, links: [] };
    const ids = [...known];
    const links = await this.db
      .select({ sourcePageId: pageLinks.sourcePageId, targetPageId: pageLinks.targetPageId })
      .from(pageLinks)
      .where(and(inArray(pageLinks.sourcePageId, ids), inArray(pageLinks.targetPageId, ids)));
    return { neighbours, links };
  }

  /**
   * Unlinked mentions of a page (#111 §5): live pages of the same scope (its team, or team-less
   * pages) the viewer can read, whose content contains the page title (case-insensitive,
   * literal) but which do not link to it in `page_links`. Each row carries a ~240-character
   * content window around the first mention (`excerpt`, starting at character `offset`) for
   * the snippet; titles shorter than two characters match nothing.
   */
  async getUnlinkedMentions(
    viewer: PageViewer,
    page: { id: number; title: string; teamId: number | null },
    limit = 20
  ): Promise<
    Array<{
      id: number;
      title: string;
      slug: string;
      icon: string | null;
      excerpt: string;
      offset: number;
      contentLength: number;
    }>
  > {
    const title = page.title.trim();
    if ([...title].length < 2) return [];
    const lowered = title.toLowerCase();
    // ILIKE/LIKE treat % and _ as wildcards; the title must match literally.
    const escaped = lowered.replace(/[\\%_]/g, (c) => `\\${c}`);
    const windowStart = sql`greatest(strpos(lower(${wikiPages.content}), ${lowered}) - 60, 1)`;
    return this.db
      .select({
        id: wikiPages.id,
        title: wikiPages.title,
        slug: wikiPages.slug,
        icon: wikiPages.icon,
        excerpt: sql<string>`substring(${wikiPages.content} from ${windowStart} for 240)`,
        offset: sql<number>`(${windowStart} - 1)::int`,
        contentLength: sql<number>`char_length(${wikiPages.content})::int`,
      })
      .from(wikiPages)
      .where(
        and(
          this.readablePagesInScope(viewer, page.teamId),
          sql`${wikiPages.id} <> ${page.id}`,
          sql`${wikiPages.content} ILIKE ${`%${escaped}%`}`,
          sql`NOT EXISTS (SELECT 1 FROM ${pageLinks} WHERE ${pageLinks.sourcePageId} = ${wikiPages.id} AND ${pageLinks.targetPageId} = ${page.id})`
        )
      )
      .orderBy(desc(wikiPages.updatedAt))
      .limit(Math.min(Math.max(limit, 1), 50));
  }

  /**
   * Folder names the caller may see (#130), sorted by name: folders holding at least one live page
   * the caller may list, the rule of `getReadableWikiPagesByFolder`. A folder holding only other
   * teams' pages, pages whose explicit permissions deny the caller, or trashed pages is left out.
   */
  async getReadableFolders(userId: number): Promise<string[]> {
    const viewer = await this.getPageViewer(userId);
    const result = await this.db
      .selectDistinct({ folder: wikiPages.folder })
      .from(wikiPages)
      .where(and(isNull(wikiPages.deletedAt), this.listableBy(viewer)))
      .orderBy(asc(wikiPages.folder));
    return result.map((r: { folder: string }) => r.folder);
  }

  /**
   * The most viewed pages of the last `days` days (#141), most views first: only live pages the
   * viewer may list (`listableBy`, the rule of the page lists). Views of another team's page, of
   * a page whose explicit permissions deny the viewer, of another organization's page or of a
   * trashed page never put that page in the list. Counts are over all recorded views of a listed
   * page, as before.
   */
  async getPopularPages(
    viewer: PageViewer,
    options: { days: number; limit: number }
  ): Promise<
    Array<{
      pageId: number;
      pageTitle: string;
      pageSlug: string;
      viewCount: number;
      uniqueViewers: number;
    }>
  > {
    const days = Math.max(options.days, 1);
    const limit = Math.max(options.limit, 1);
    return this.db
      .select({
        pageId: pageViews.pageId,
        pageTitle: wikiPages.title,
        pageSlug: wikiPages.slug,
        viewCount: sql<number>`COUNT(*)`,
        uniqueViewers: sql<number>`COUNT(DISTINCT ${pageViews.userId})`,
      })
      .from(pageViews)
      .innerJoin(wikiPages, eq(pageViews.pageId, wikiPages.id))
      .where(
        and(
          sql`${pageViews.viewedAt} > NOW() - MAKE_INTERVAL(days => ${days})`,
          isNull(wikiPages.deletedAt),
          this.listableBy(viewer)
        )
      )
      .groupBy(pageViews.pageId, wikiPages.title, wikiPages.slug)
      .orderBy(sql`COUNT(*) DESC`, asc(pageViews.pageId))
      .limit(limit);
  }

  /**
   * Tasks the viewer may count: those of their own teams. `tasks.team_id` is text, and a
   * team-less task belongs to no team the viewer could be in, so it is never counted.
   */
  private tasksOfViewerTeams(viewer: PageViewer): SQL {
    return viewer.teamIds.length > 0
      ? inArray(
          tasks.teamId,
          viewer.teamIds.map((teamId) => String(teamId))
        )
      : sql`false`;
  }

  /** Accounts of the viewer's organization; none for a viewer without one. */
  private async countOrganizationUsers(viewer: PageViewer): Promise<number> {
    if (viewer.organizationId == null) return 0;
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(organizationMembers)
      .where(eq(organizationMembers.organizationId, viewer.organizationId));
    return Number(row?.count ?? 0);
  }

  /**
   * Numbers of GET /api/stats/dashboard, over what the viewer may list (issue #124 X1b): live
   * pages they can list (`listableBy`), the comments on those pages, tasks of their own teams
   * and the accounts of their organization. A viewer without an organization gets zeros.
   */
  async getDashboardStats(viewer: PageViewer): Promise<{
    totals: { pages: number; tasks: number; comments: number; users: number };
    recent: { pagesThisWeek: number; tasksCompletedThisWeek: number };
    pageGrowth: Array<{ date: unknown; count: number }>;
    topContributors: Array<{ author: string; pages_created: number }>;
    taskBreakdown: Array<{ status: string; count: number }>;
  }> {
    const livePages = and(isNull(wikiPages.deletedAt), this.listableBy(viewer))!;
    const ownTasks = this.tasksOfViewerTeams(viewer);
    const int = sql<number>`count(*)::int`;

    const [
      [pageCount],
      [taskCount],
      [commentCount],
      userCount,
      [recentPages],
      [recentTasks],
      pageGrowth,
      topContributors,
      taskBreakdown,
    ] = await Promise.all([
      this.db.select({ count: int }).from(wikiPages).where(livePages),
      this.db.select({ count: int }).from(tasks).where(ownTasks),
      this.db
        .select({ count: int })
        .from(comments)
        .innerJoin(wikiPages, eq(comments.pageId, wikiPages.id))
        .where(livePages),
      this.countOrganizationUsers(viewer),
      this.db
        .select({ count: int })
        .from(wikiPages)
        .where(and(livePages, sql`${wikiPages.createdAt} > NOW() - INTERVAL '7 days'`)),
      this.db
        .select({ count: int })
        .from(tasks)
        .where(
          and(
            ownTasks,
            sql`${tasks.status} = 'done' AND ${tasks.updatedAt} > NOW() - INTERVAL '7 days'`
          )
        ),
      this.db
        .select({ date: sql<unknown>`DATE(${wikiPages.createdAt})`, count: int })
        .from(wikiPages)
        .where(and(livePages, sql`${wikiPages.createdAt} > NOW() - INTERVAL '30 days'`))
        .groupBy(sql`DATE(${wikiPages.createdAt})`)
        .orderBy(sql`DATE(${wikiPages.createdAt})`),
      this.db
        .select({ author: wikiPages.author, pages_created: int })
        .from(wikiPages)
        .where(livePages)
        .groupBy(wikiPages.author)
        .orderBy(sql`count(*) DESC`, asc(wikiPages.author))
        .limit(10),
      this.db
        .select({ status: tasks.status, count: int })
        .from(tasks)
        .where(ownTasks)
        .groupBy(tasks.status)
        .orderBy(sql`count(*) DESC`, asc(tasks.status)),
    ]);

    return {
      totals: {
        pages: pageCount.count,
        tasks: taskCount.count,
        comments: commentCount.count,
        users: userCount,
      },
      recent: { pagesThisWeek: recentPages.count, tasksCompletedThisWeek: recentTasks.count },
      pageGrowth,
      topContributors,
      taskBreakdown,
    };
  }

  /**
   * Numbers of GET /api/stats/overview, over what the viewer may list (issue #124 X1b). Pages
   * and their comments include trashed ones, as before; only the scope changed: pages the
   * viewer can list, tasks of their own teams, accounts of their organization.
   */
  async getStatsOverview(viewer: PageViewer): Promise<{
    totalPages: number;
    totalUsers: number;
    totalTasks: number;
    totalComments: number;
    pagesThisWeek: number;
    tasksByStatus: Record<string, number>;
  }> {
    const pages = this.listableBy(viewer);
    const ownTasks = this.tasksOfViewerTeams(viewer);
    const total = sql<number>`COUNT(*)`;

    const [[pageCount], totalUsers, [taskCount], [commentCount], [weeklyPages], byStatus] =
      await Promise.all([
        this.db.select({ count: total }).from(wikiPages).where(pages),
        this.countOrganizationUsers(viewer),
        this.db.select({ count: total }).from(tasks).where(ownTasks),
        this.db
          .select({ count: total })
          .from(comments)
          .innerJoin(wikiPages, eq(comments.pageId, wikiPages.id))
          .where(pages),
        this.db
          .select({ count: total })
          .from(wikiPages)
          .where(and(pages, sql`${wikiPages.createdAt} > NOW() - INTERVAL '7 days'`)),
        this.db
          .select({ status: tasks.status, count: total })
          .from(tasks)
          .where(ownTasks)
          .groupBy(tasks.status),
      ]);

    return {
      totalPages: Number(pageCount?.count || 0),
      totalUsers,
      totalTasks: Number(taskCount?.count || 0),
      totalComments: Number(commentCount?.count || 0),
      pagesThisWeek: Number(weeklyPages?.count || 0),
      tasksByStatus: byStatus.reduce(
        (acc: Record<string, number>, row: { status: string; count: unknown }) => {
          acc[row.status] = Number(row.count);
          return acc;
        },
        {}
      ),
    };
  }

  /** Records one view of a page (`userId` null for a signed-out reader). */
  async recordPageView(pageId: number, userId: number | null): Promise<void> {
    await this.db.insert(pageViews).values({ pageId, userId });
  }

  /**
   * View counts of one page, as GET /api/pages/:id/analytics reports them. Who may read them is
   * decided by the route (the page read rule), not here.
   */
  async getPageViewStats(pageId: number): Promise<{
    totalViews: number;
    uniqueViewers: number;
    viewsLast7Days: number;
    dailyViews: Array<{ date: string; count: number }>;
  }> {
    const ofPage = eq(pageViews.pageId, pageId);
    const [[total], [unique], [week], dailyViews] = await Promise.all([
      this.db
        .select({ count: sql<number>`COUNT(*)` })
        .from(pageViews)
        .where(ofPage),
      this.db
        .select({ count: sql<number>`COUNT(DISTINCT ${pageViews.userId})` })
        .from(pageViews)
        .where(ofPage),
      this.db
        .select({ count: sql<number>`COUNT(*)` })
        .from(pageViews)
        .where(and(ofPage, sql`${pageViews.viewedAt} > NOW() - INTERVAL '7 days'`)),
      this.db
        .select({
          date: sql<string>`DATE(${pageViews.viewedAt})`,
          count: sql<number>`COUNT(*)`,
        })
        .from(pageViews)
        .where(and(ofPage, sql`${pageViews.viewedAt} > NOW() - INTERVAL '30 days'`))
        .groupBy(sql`DATE(${pageViews.viewedAt})`)
        .orderBy(sql`DATE(${pageViews.viewedAt})`),
    ]);
    return {
      totalViews: Number(total?.count || 0),
      uniqueViewers: Number(unique?.count || 0),
      viewsLast7Days: Number(week?.count || 0),
      dailyViews,
    };
  }

  /**
   * The caller's favorites, newest first, for GET /api/favorites: only rows whose page is live
   * and listable for them (`listableBy`). A favorite of a page the caller can no longer list, or
   * of a trashed page, is hidden, not deleted.
   */
  async getFavoritePages(viewer: PageViewer): Promise<
    Array<{
      id: number;
      pageId: number;
      createdAt: Date;
      pageTitle: string;
      pageSlug: string;
      pageFolder: string;
      pageUpdatedAt: Date;
    }>
  > {
    if (!viewer.userId) return [];
    return this.db
      .select({
        id: pageFavorites.id,
        pageId: pageFavorites.pageId,
        createdAt: pageFavorites.createdAt,
        pageTitle: wikiPages.title,
        pageSlug: wikiPages.slug,
        pageFolder: wikiPages.folder,
        pageUpdatedAt: wikiPages.updatedAt,
      })
      .from(pageFavorites)
      .innerJoin(wikiPages, eq(pageFavorites.pageId, wikiPages.id))
      .where(
        and(
          eq(pageFavorites.userId, viewer.userId),
          isNull(wikiPages.deletedAt),
          this.listableBy(viewer)
        )
      )
      .orderBy(desc(pageFavorites.createdAt));
  }

  /** Whether the page is live and listable for the viewer: the rule of what may be favorited. */
  async isPageListableBy(viewer: PageViewer, pageId: number): Promise<boolean> {
    const rows = await this.db
      .select({ id: wikiPages.id })
      .from(wikiPages)
      .where(and(eq(wikiPages.id, pageId), isNull(wikiPages.deletedAt), this.listableBy(viewer)))
      .limit(1);
    return rows.length > 0;
  }

  /**
   * Adds a favorite for the user. `null` when the page is already one of theirs. Whether the
   * user may favorite the page is decided by the caller (`isPageListableBy`).
   */
  async addPageFavorite(userId: number, pageId: number): Promise<PageFavorite | null> {
    const existing = await this.db
      .select({ id: pageFavorites.id })
      .from(pageFavorites)
      .where(and(eq(pageFavorites.userId, userId), eq(pageFavorites.pageId, pageId)));
    if (existing.length > 0) return null;
    const [favorite] = await this.db.insert(pageFavorites).values({ userId, pageId }).returning();
    return favorite;
  }

  /**
   * The activity feed, newest first, for GET /api/activity. A row is visible to the viewer when
   * it belongs to one of their teams, or when it has no team and its target is a page they may
   * list (`listableBy`). Any other team-less row is hidden: it has no column that places it in
   * an organization, so it fails closed.
   */
  async getActivityFeed(
    viewer: PageViewer,
    options: { limit: number; offset: number; action?: string; targetType?: string }
  ): Promise<ActivityFeedEntry[]> {
    const ofViewerTeams =
      viewer.teamIds.length > 0 ? inArray(activityFeed.teamId, viewer.teamIds) : undefined;
    const aboutListablePage = and(
      isNull(activityFeed.teamId),
      eq(activityFeed.targetType, 'page'),
      sql`${wikiPages.id} IS NOT NULL`,
      isNull(wikiPages.deletedAt),
      this.listableBy(viewer)
    );
    const conditions: SQL[] = [or(ofViewerTeams, aboutListablePage)!];
    if (options.action) conditions.push(eq(activityFeed.action, options.action));
    if (options.targetType) conditions.push(eq(activityFeed.targetType, options.targetType));

    const rows = await this.db
      .select({ activity: activityFeed })
      .from(activityFeed)
      .leftJoin(
        wikiPages,
        and(eq(activityFeed.targetType, 'page'), eq(wikiPages.id, activityFeed.targetId))
      )
      .where(and(...conditions))
      .orderBy(desc(activityFeed.createdAt), desc(activityFeed.id))
      .limit(Math.max(options.limit, 1))
      .offset(Math.max(options.offset, 0));
    return rows.map((row: { activity: ActivityFeedEntry }) => row.activity);
  }

  async getCalendarEvents(teamId?: number): Promise<CalendarEvent[]> {
    const query = this.db.select().from(calendarEvents);
    if (teamId) {
      query.where(eq(calendarEvents.teamId, String(teamId)));
    }
    return query.orderBy(asc(calendarEvents.startDate));
  }

  async getCalendarEvent(id: number): Promise<CalendarEvent | undefined> {
    const result = await this.db.select().from(calendarEvents).where(eq(calendarEvents.id, id));
    return result[0];
  }

  async createCalendarEvent(event: InsertCalendarEvent): Promise<CalendarEvent> {
    const result = await this.db.insert(calendarEvents).values(event).returning();
    return result[0];
  }

  async updateCalendarEvent(
    id: number,
    event: UpdateCalendarEvent
  ): Promise<CalendarEvent | undefined> {
    const result = await this.db
      .update(calendarEvents)
      .set(event)
      .where(eq(calendarEvents.id, id))
      .returning();
    return result[0];
  }

  async deleteCalendarEvent(id: number): Promise<boolean> {
    const result = await this.db
      .delete(calendarEvents)
      .where(eq(calendarEvents.id, id))
      .returning();
    return result.length > 0;
  }

  async getDirectories(): Promise<Directory[]> {
    return this.db.select().from(directories).orderBy(asc(directories.order));
  }

  async getDirectory(id: number): Promise<Directory | undefined> {
    const result = await this.db.select().from(directories).where(eq(directories.id, id));
    return result[0];
  }

  async createDirectory(directory: InsertDirectory): Promise<Directory> {
    if (directory.password) {
      // Hash plaintext password before saving
      directory.password = await bcrypt.hash(directory.password, 10);
    }
    const result = await this.db.insert(directories).values(directory).returning();
    return result[0];
  }

  async updateDirectory(id: number, directory: UpdateDirectory): Promise<Directory | undefined> {
    if (directory.password) {
      // Hash only if it's not already a bcrypt hash
      if (!isBcryptHash(directory.password)) {
        directory.password = await bcrypt.hash(directory.password, 10);
      }
    }
    const result = await this.db
      .update(directories)
      .set(directory)
      .where(eq(directories.id, id))
      .returning();
    return result[0];
  }

  async deleteDirectory(id: number): Promise<boolean> {
    const result = await this.db.delete(directories).where(eq(directories.id, id)).returning();
    return result.length > 0;
  }

  async verifyDirectoryPassword(directoryName: string, password: string): Promise<boolean> {
    const result = await this.db
      .select({ password: directories.password })
      .from(directories)
      .where(eq(directories.name, directoryName));
    const dir = result[0];
    // A directory that does not exist is not verified. An existing directory without a password
    // has nothing to verify, so it answers true (it asks for no password).
    if (!dir) return false;
    if (!dir.password) return true;

    // Only accept bcrypt hashed passwords (no plaintext fallback)
    if (!isBcryptHash(dir.password)) {
      console.error(
        `[Security Warning] Directory "${directoryName}" has unhashed password. Run migration script.`
      );
      return false; // Reject plaintext passwords
    }

    return await bcrypt.compare(password, dir.password);
  }

  async getCommentsByPageId(
    pageId: number
  ): Promise<Array<Comment & { resolvedByName: string | null }>> {
    // P4: LEFT JOIN with users to resolve the current display name.
    // Priority: User Table current name (users.name) > fallback 'Unknown User'.
    // This prevents stale author names when a user later updates their profile.
    // Users that are inactive/withdrawn are treated the same as deleted users.
    const resolver = alias(users, 'comment_resolver');
    const rows = await this.db
      .select({
        id: comments.id,
        content: comments.content,
        author: comments.author,
        authorUserId: comments.authorUserId,
        pageId: comments.pageId,
        parentId: comments.parentId,
        createdAt: comments.createdAt,
        updatedAt: comments.updatedAt,
        blockId: comments.blockId,
        blockExcerpt: comments.blockExcerpt,
        resolvedAt: comments.resolvedAt,
        resolvedByUserId: comments.resolvedByUserId,
        _resolvedName: users.name,
        _resolvedIsActive: users.isActive,
        _resolverName: resolver.name,
        _resolverIsActive: resolver.isActive,
      })
      .from(comments)
      .leftJoin(users, eq(comments.authorUserId, users.id))
      .leftJoin(resolver, eq(comments.resolvedByUserId, resolver.id))
      .where(eq(comments.pageId, pageId))
      .orderBy(asc(comments.createdAt));

    return rows.map((row: (typeof rows)[number]) => ({
      id: row.id,
      content: row.content,
      // Treat inactive/withdrawn users the same as deleted users: return 'Unknown User'.
      // - row._resolvedName == null  → user account deleted (ON DELETE SET NULL)
      // - row._resolvedIsActive === false → user account deactivated/withdrawn
      author:
        row._resolvedName == null || row._resolvedIsActive === false
          ? 'Unknown User'
          : row._resolvedName,
      authorUserId: row.authorUserId,
      pageId: row.pageId,
      parentId: row.parentId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      blockId: row.blockId,
      blockExcerpt: row.blockExcerpt,
      resolvedAt: row.resolvedAt,
      resolvedByUserId: row.resolvedByUserId,
      // The resolver is shown by current name, like an author; a deleted or deactivated account
      // is not named.
      resolvedByName:
        row.resolvedAt == null || row._resolverName == null || row._resolverIsActive === false
          ? null
          : row._resolverName,
    }));
  }

  /**
   * Marks a top-level comment's thread resolved by this account, or open again (`null`). Only a
   * change is written: resolving a resolved thread keeps who resolved it and when, reopening an
   * open one writes nothing. Returns the comment as it now stands.
   */
  async setCommentResolved(
    id: number,
    resolvedByUserId: number | null
  ): Promise<Comment | undefined> {
    if (resolvedByUserId === null) {
      await this.db
        .update(comments)
        .set({ resolvedAt: null, resolvedByUserId: null })
        .where(and(eq(comments.id, id), isNotNull(comments.resolvedAt)));
    } else {
      await this.db
        .update(comments)
        .set({ resolvedAt: new Date(), resolvedByUserId })
        .where(and(eq(comments.id, id), isNull(comments.resolvedAt)));
    }
    return this.getComment(id);
  }

  /** Current name of an account for display, or null when it is gone or deactivated. */
  async getAccountDisplayName(userId: number): Promise<string | null> {
    const [row] = await this.db
      .select({ name: users.name, isActive: users.isActive })
      .from(users)
      .where(eq(users.id, userId));
    return row && row.isActive !== false ? row.name : null;
  }

  async getComment(id: number): Promise<Comment | undefined> {
    const result = await this.db.select().from(comments).where(eq(comments.id, id));
    return result[0];
  }

  async createComment(comment: InsertComment): Promise<Comment> {
    const result = await this.db.insert(comments).values(comment).returning();
    return result[0];
  }

  async updateComment(id: number, comment: UpdateComment): Promise<Comment | undefined> {
    const result = await this.db
      .update(comments)
      .set(comment)
      .where(eq(comments.id, id))
      .returning();
    return result[0];
  }

  async deleteComment(id: number): Promise<boolean> {
    const result = await this.db.delete(comments).where(eq(comments.id, id)).returning();
    return result.length > 0;
  }

  // ==================== Comment mentions and notifications (WP6) ====================

  /** Ids, parents and author accounts of every comment of the page, for thread participants. */
  async getPageCommentThreadRows(
    pageId: number
  ): Promise<Array<{ id: number; parentId: number | null; authorUserId: number | null }>> {
    return this.db
      .select({
        id: comments.id,
        parentId: comments.parentId,
        authorUserId: comments.authorUserId,
      })
      .from(comments)
      .where(eq(comments.pageId, pageId));
  }

  /**
   * The accounts among `userIds` that are active members of the organization (and the
   * organization is active) and may read the page, with their current names. Membership comes
   * first: a page shared publicly is readable by anyone, which makes nobody outside the
   * organization eligible. Account names only; never an email.
   *
   * A fixed number of queries whatever the number of ids (page, grants, members, team
   * memberships): the viewer-level rules of `checkPagePermission` evaluated in memory for all
   * ids at once. tests/integration-layer4/comment-notifications.test.ts compares the two over a
   * matrix of pages and accounts, so they cannot drift apart unnoticed. An unknown page, or a
   * page of another organization, gives nobody. Reads only, on the pool, so it must be called
   * before a transaction is opened, never inside one.
   */
  async getReadableOrganizationMembers(
    organizationId: number,
    pageId: number,
    userIds: number[]
  ): Promise<Map<number, string>> {
    const result = new Map<number, string>();
    const wanted = [...new Set(userIds.filter((id) => Number.isInteger(id) && id > 0))];
    if (wanted.length === 0) return result;

    const [page] = await this.db
      .select({
        organizationId: wikiPages.organizationId,
        teamId: wikiPages.teamId,
        createdByUserId: wikiPages.createdByUserId,
        author: wikiPages.author,
      })
      .from(wikiPages)
      .where(eq(wikiPages.id, pageId));
    if (!page || Number(page.organizationId) !== organizationId) return result;

    const members = await this.db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(organizationMembers)
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
      .where(
        and(
          eq(organizationMembers.organizationId, organizationId),
          eq(organizations.isActive, true),
          eq(users.isActive, true),
          inArray(users.id, wanted)
        )
      );
    if (members.length === 0) return result;

    const grants: PagePermission[] = await this.db
      .select()
      .from(pagePermissions)
      .where(eq(pagePermissions.pageId, pageId));
    const levels: Record<string, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };
    const reads = (permission: string) => (levels[permission] ?? 0) >= levels.viewer;
    const pageTeamId = page.teamId ? Number(page.teamId) : null;
    // The public rows read at the strongest level they are honoured as (strongestPublicLevel),
    // which is viewer or more for every stored level that is one of the four.
    const publicLevel = strongestPublicLevel(
      grants.filter((grant) => grant.entityType === 'public')
    );
    const everyone = publicLevel !== null && reads(publicLevel);

    const teamsOf = new Map<number, number[]>();
    if (!everyone && !(grants.length === 0 && pageTeamId === null)) {
      const rows = await this.db
        .select({ userId: teamMembers.userId, teamId: teamMembers.teamId })
        .from(teamMembers)
        .innerJoin(teams, eq(teams.id, teamMembers.teamId))
        .where(
          and(
            eq(teams.organizationId, organizationId),
            inArray(
              teamMembers.userId,
              members.map((member: { id: number }) => Number(member.id))
            )
          )
        );
      for (const row of rows) {
        const list = teamsOf.get(Number(row.userId)) ?? [];
        list.push(Number(row.teamId));
        teamsOf.set(Number(row.userId), list);
      }
    }

    for (const member of members) {
      const id = Number(member.id);
      const userTeamIds = teamsOf.get(id) ?? [];
      const isPageTeamMember = pageTeamId !== null && userTeamIds.includes(pageTeamId);
      let readable = everyone || (grants.length === 0 && pageTeamId === null) || isPageTeamMember;
      if (!readable && (pageTeamId === null || isPageTeamMember)) {
        // A page with no recorded creator is owned by the account whose email is its author text.
        if (page.createdByUserId == null && page.author === member.email) readable = true;
        const userGrant = grants.find(
          (grant) => grant.entityType === 'user' && grant.entityId === id
        );
        if (userGrant && reads(userGrant.permission)) readable = true;
      }
      if (!readable) {
        const teamGrant = grants.find(
          (grant) =>
            grant.entityType === 'team' &&
            grant.entityId !== null &&
            userTeamIds.includes(grant.entityId)
        );
        if (teamGrant && reads(teamGrant.permission)) readable = true;
      }
      if (readable) result.set(id, String(member.name));
    }
    return result;
  }

  /** The current names of active accounts (no organization condition), for naming a sender. */
  async getActiveAccountNames(userIds: number[]): Promise<Map<number, string>> {
    const wanted = [...new Set(userIds.filter((id) => Number.isInteger(id) && id > 0))];
    const result = new Map<number, string>();
    if (wanted.length === 0) return result;
    const rows = await this.db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(and(inArray(users.id, wanted), eq(users.isActive, true)));
    for (const row of rows) result.set(Number(row.id), String(row.name));
    return result;
  }

  /**
   * Active members of the page's organization who may read the page and whose name contains the
   * search (at least MENTION_SEARCH_MIN_LENGTH characters, else nothing is read), by name, at
   * most MENTION_SEARCH_LIMIT of them, and whether there were more. Name matches are taken from
   * the organization in batches and each batch is filtered with `getReadableOrganizationMembers`
   * (a fixed number of queries per batch), so an account that cannot read the page is never
   * returned. The scan covers at most MENTION_SCAN_LIMIT name matches; when it stops before the
   * matches ran out and fewer than a full list was found, `truncated` is true so the caller can
   * ask for a longer search instead of silently missing a reader. Id and name only. Reads only.
   */
  async listMentionCandidates(
    organizationId: number,
    pageId: number,
    query: string,
    excludeUserId: number
  ): Promise<{
    candidates: Array<{ id: number; name: string }>;
    more: boolean;
    truncated: boolean;
  }> {
    const trimmed = query.trim();
    if ([...trimmed].length < MENTION_SEARCH_MIN_LENGTH) {
      return { candidates: [], more: false, truncated: false };
    }
    const needle = '%' + trimmed.replace(/[\\%_]/g, (character) => `\\${character}`) + '%';
    const found: Array<{ id: number; name: string }> = [];
    let offset = 0;
    let exhausted = false;
    while (offset < MENTION_SCAN_LIMIT && found.length <= MENTION_SEARCH_LIMIT) {
      const rows = await this.db
        .select({ id: users.id, name: users.name })
        .from(organizationMembers)
        .innerJoin(users, eq(users.id, organizationMembers.userId))
        .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
        .where(
          and(
            eq(organizationMembers.organizationId, organizationId),
            eq(organizations.isActive, true),
            eq(users.isActive, true),
            sql`${users.id} <> ${excludeUserId}`,
            sql`${users.name} ILIKE ${needle}`
          )
        )
        .orderBy(asc(users.name), asc(users.id))
        .limit(MENTION_SCAN_BATCH)
        .offset(offset);
      offset += rows.length;
      if (rows.length < MENTION_SCAN_BATCH) exhausted = true;
      if (rows.length === 0) break;
      const readers = await this.getReadableOrganizationMembers(
        organizationId,
        pageId,
        rows.map((row: { id: number }) => Number(row.id))
      );
      for (const row of rows) {
        if (found.length > MENTION_SEARCH_LIMIT) break;
        if (readers.has(Number(row.id))) found.push({ id: Number(row.id), name: String(row.name) });
      }
      if (exhausted) break;
    }
    const more = found.length > MENTION_SEARCH_LIMIT;
    return {
      candidates: found.slice(0, MENTION_SEARCH_LIMIT),
      more,
      truncated: !more && !exhausted,
    };
  }

  /**
   * Writes notifications on the transaction `tx`, only for recipients that are, at the moment of
   * the write, an active account and an active member of the notification's active organization
   * (`INSERT ... SELECT ... WHERE EXISTS`), so one recipient who left or was deleted since the
   * plan was made is skipped without costing the others theirs. What this cannot close: a page
   * grant revoked in the same instant, since read access was decided when the plan was made.
   * Never logs content. Returns the rows written.
   */
  private async insertCommentNotifications(
    tx: any,
    commentId: number,
    drafts: Array<Omit<InsertNotification, 'relatedCommentId'>>
  ): Promise<Notification[]> {
    const written: Notification[] = [];
    // Drafts of one comment share organization, page and sender; group defensively anyway.
    const groups = new Map<string, typeof drafts>();
    for (const draft of drafts) {
      const key = `${draft.organizationId}|${draft.relatedPageId ?? ''}|${draft.senderUserId ?? ''}`;
      groups.set(key, [...(groups.get(key) ?? []), draft]);
    }
    for (const group of groups.values()) {
      const first = group[0];
      const result = await tx.execute(sql`
        INSERT INTO notifications
          (type, title, content, recipient_user_id, organization_id, sender_user_id,
           related_page_id, related_comment_id, is_read)
        SELECT d.type, d.title, d.content, d.recipient_user_id, ${first.organizationId},
               ${first.senderUserId ?? null}, ${first.relatedPageId ?? null}, ${commentId}, FALSE
        FROM unnest(
          ARRAY[${sql.join(
            group.map((draft) => sql`${draft.type}`),
            sql`, `
          )}]::text[],
          ARRAY[${sql.join(
            group.map((draft) => sql`${draft.title}`),
            sql`, `
          )}]::text[],
          ARRAY[${sql.join(
            group.map((draft) => sql`${draft.content}`),
            sql`, `
          )}]::text[],
          ARRAY[${sql.join(
            group.map((draft) => sql`${draft.recipientUserId}`),
            sql`, `
          )}]::int[]
        ) AS d(type, title, content, recipient_user_id)
        WHERE (d.type <> 'mention' OR NOT EXISTS (
          -- at most one mention notification per comment and person, ever
          SELECT 1 FROM notifications n
          WHERE n.related_comment_id = ${commentId}
            AND n.recipient_user_id = d.recipient_user_id AND n.type = 'mention'
        )) AND EXISTS (
          SELECT 1
          FROM users u
          JOIN organization_members om ON om.user_id = u.id
          JOIN organizations o ON o.id = om.organization_id
          WHERE u.id = d.recipient_user_id AND u.is_active = TRUE
            AND om.organization_id = ${first.organizationId} AND o.is_active = TRUE
        )
        RETURNING id, type, title, content, recipient_user_id, organization_id, sender_user_id,
                  related_page_id, related_task_id, related_comment_id, is_read, created_at
      `);
      for (const row of result.rows as any[]) {
        written.push({
          id: Number(row.id),
          type: row.type,
          title: row.title,
          content: row.content,
          recipientUserId: Number(row.recipient_user_id),
          organizationId: Number(row.organization_id),
          senderUserId: row.sender_user_id === null ? null : Number(row.sender_user_id),
          relatedPageId: row.related_page_id === null ? null : Number(row.related_page_id),
          relatedTaskId: row.related_task_id === null ? null : Number(row.related_task_id),
          relatedCommentId: row.related_comment_id === null ? null : Number(row.related_comment_id),
          isRead: row.is_read === true,
          createdAt: row.created_at,
        } as Notification);
      }
    }
    return written;
  }

  /** The savepoint around `insertCommentNotifications`: a failure drops them all, never the comment. */
  private async writeCommentNotifications(
    tx: any,
    commentId: number,
    drafts: Array<Omit<InsertNotification, 'relatedCommentId'>>
  ): Promise<{ notifications: Notification[]; notificationsFailed: boolean }> {
    if (drafts.length === 0) return { notifications: [], notificationsFailed: false };
    try {
      const notificationRows = await tx.transaction((savepoint: any) =>
        this.insertCommentNotifications(savepoint, commentId, drafts)
      );
      return { notifications: notificationRows, notificationsFailed: false };
    } catch (error) {
      // Only the comment id and the database error code: the driver's message carries the text.
      logger.warn('Comment notifications were not written', {
        commentId,
        code: postgresErrorOf(error)?.code ?? 'unknown',
      });
      return { notifications: [], notificationsFailed: true };
    }
  }

  /**
   * Creates a comment and, in the same transaction, the notifications decided for it. The
   * notifications are written inside a savepoint: if writing them fails they are all dropped and
   * the comment is still committed, so notifying never fails a comment. Every query runs on the
   * transaction handle; the recipients were resolved before it was opened.
   */
  async createCommentWithNotifications(
    comment: InsertComment,
    drafts: Array<Omit<InsertNotification, 'relatedCommentId'>>
  ): Promise<{ comment: Comment; notifications: Notification[]; notificationsFailed: boolean }> {
    return this.db.transaction(async (tx: any) => {
      const [created] = await tx.insert(comments).values(comment).returning();
      return {
        comment: created,
        ...(await this.writeCommentNotifications(tx, created.id, drafts)),
      };
    });
  }

  /**
   * Updates a comment's text and, in the same transaction, writes the `mention` notifications for
   * mentions the edit added (decided by the caller). Notifications are never rewritten on edit:
   * those already sent stay as they were. Same savepoint rule as `createCommentWithNotifications`.
   */
  async updateCommentWithNotifications(
    id: number,
    changes: UpdateComment,
    drafts: Array<Omit<InsertNotification, 'relatedCommentId'>>
  ): Promise<{
    comment: Comment | undefined;
    notifications: Notification[];
    notificationsFailed: boolean;
  }> {
    return this.db.transaction(async (tx: any) => {
      const [updated] = await tx
        .update(comments)
        .set(changes)
        .where(eq(comments.id, id))
        .returning();
      if (!updated) return { comment: undefined, notifications: [], notificationsFailed: false };
      return { comment: updated, ...(await this.writeCommentNotifications(tx, id, drafts)) };
    });
  }

  async getTeams(): Promise<Team[]> {
    return this.db.select().from(teams).where(eq(teams.isActive, true)).orderBy(asc(teams.order));
  }

  async getTeam(id: number): Promise<Team | undefined> {
    const result = await this.db.select().from(teams).where(eq(teams.id, id));
    return result[0];
  }

  async getTeamByName(name: string): Promise<Team | undefined> {
    const result = await this.db.select().from(teams).where(eq(teams.name, name));
    return result[0];
  }

  /** Creates a team in `organizationId` with no owner (issue #124 X1: the caller picks the org). */
  async createTeam(team: InsertTeam, organizationId: number): Promise<Team> {
    // A team is created with "members can edit team pages" on, whatever the input says (WP7)
    const teamValues = { ...team, organizationId, membersCanEdit: true };
    if (teamValues.password) {
      teamValues.password = await bcrypt.hash(teamValues.password, 10);
    }
    const result = await this.db.insert(teams).values(teamValues).returning();
    return result[0];
  }

  /**
   * Creates a team in its creator's organization with the creator as owner. Throws
   * OrganizationRequiredError when the creator belongs to no organization.
   */
  async createTeamWithOwner(team: InsertTeam, creatorUserId: number): Promise<Team> {
    const organizationId = await this.getUserOrganizationId(creatorUserId);
    if (organizationId === null) throw new OrganizationRequiredError();
    // A team is created with "members can edit team pages" on, whatever the input says (WP7)
    const teamValues = { ...team, organizationId, membersCanEdit: true };
    if (teamValues.password) {
      teamValues.password = await bcrypt.hash(teamValues.password, 10);
    }

    return this.db.transaction(async (tx: any) => {
      const teamResult = await tx.insert(teams).values(teamValues).returning();
      const createdTeam = teamResult[0];
      await tx.insert(teamMembers).values({
        teamId: createdTeam.id,
        userId: creatorUserId,
        role: 'owner',
        invitedBy: null,
      });
      return createdTeam;
    });
  }

  async updateTeam(id: number, team: UpdateTeam): Promise<Team | undefined> {
    if (team.password) {
      team.password = await bcrypt.hash(team.password, 10);
    }
    const result = await this.db.update(teams).set(team).where(eq(teams.id, id)).returning();
    return result[0];
  }

  /**
   * Deletes a team unless pages, trashed ones included, still belong to it. Those pages would
   * otherwise lose their team and fall back to the team-less access rules, so they must be moved
   * or deleted first. The wiki_pages.team_id foreign key (ON DELETE RESTRICT) backs this up when
   * a page is added concurrently.
   */
  async deleteTeam(id: number): Promise<'deleted' | 'not-found' | 'has-pages'> {
    const [page] = await this.db
      .select({ id: wikiPages.id })
      .from(wikiPages)
      .where(eq(wikiPages.teamId, id))
      .limit(1);
    if (page) return 'has-pages';

    try {
      const result = await this.db.delete(teams).where(eq(teams.id, id)).returning();
      return result.length > 0 ? 'deleted' : 'not-found';
    } catch (error) {
      if (isTeamPagesForeignKeyViolation(error)) return 'has-pages';
      throw error;
    }
  }

  /**
   * Whether `password` is the password of the team named `teamName` in `organizationId`. A team
   * of another organization, a missing team and a team without a password all answer false.
   */
  async verifyTeamPassword(
    teamName: string,
    password: string,
    organizationId: number
  ): Promise<boolean> {
    const [team] = await this.db
      .select({ password: teams.password })
      .from(teams)
      .where(and(eq(teams.name, teamName), eq(teams.organizationId, organizationId)))
      .limit(1);
    if (!team || !team.password) return false;
    return bcrypt.compare(password, team.password);
  }

  // Passwords and reset links (WP16a). Each writer locks the account's row first and its reset
  // links second, so two of them never wait on each other in a circle.

  /**
   * The account a reset request names: the address as written, else the only account whose
   * address matches it ignoring case (none when several do).
   */
  async findAccountForPasswordReset(
    email: string
  ): Promise<{ id: number; email: string; isActive: boolean; hasPassword: boolean } | undefined> {
    const matches = await this.db
      .select({
        id: users.id,
        email: users.email,
        isActive: users.isActive,
        hashedPassword: users.hashedPassword,
      })
      .from(users)
      .where(sql`lower(${users.email}) = ${email.toLowerCase()}`);
    const match =
      matches.find((row: { email: string }) => row.email === email) ??
      (matches.length === 1 ? matches[0] : undefined);
    if (!match) return undefined;
    const { hashedPassword, ...account } = match;
    return { ...account, hasPassword: Boolean(hashedPassword) };
  }

  /**
   * Stores a new reset link for an active account that has a password. Earlier links stay usable:
   * anyone can ask for a link, and asking must not end one the account holder has. A use and a
   * password change end them all. False when the account may not have one.
   */
  async issuePasswordResetToken(
    userId: number,
    tokenHash: string,
    lifetimeMs: number
  ): Promise<boolean> {
    return this.db.transaction(async (tx: any) => {
      const [account] = await tx
        .select({ isActive: users.isActive, hashedPassword: users.hashedPassword })
        .from(users)
        .where(eq(users.id, userId))
        .for('no key update');
      if (!account?.isActive || !account.hashedPassword) return false;
      const now = new Date();
      await tx.insert(passwordResetTokens).values({
        userId,
        tokenHash,
        createdAt: now,
        expiresAt: new Date(now.getTime() + lifetimeMs),
      });
      return true;
    });
  }

  /**
   * Uses a reset link: sets the password, records when, and invalidates every link of the account,
   * in one transaction. Returns the account's id, or null when the link is unknown, used or
   * expired, or its account is not active or has no password; nothing changes then.
   */
  async resetPasswordWithToken(tokenHash: string, hashedPassword: string): Promise<number | null> {
    return this.db.transaction(async (tx: any) => {
      const [named] = await tx
        .select({ userId: passwordResetTokens.userId })
        .from(passwordResetTokens)
        .where(eq(passwordResetTokens.tokenHash, tokenHash));
      if (!named) return null;
      const [account] = await tx
        .select({ isActive: users.isActive, hashedPassword: users.hashedPassword })
        .from(users)
        .where(eq(users.id, named.userId))
        .for('no key update');
      // Read under the lock: another use of the link may have committed meanwhile
      const [link] = await tx
        .select({ expiresAt: passwordResetTokens.expiresAt, usedAt: passwordResetTokens.usedAt })
        .from(passwordResetTokens)
        .where(eq(passwordResetTokens.tokenHash, tokenHash))
        .for('update');
      if (!account?.isActive || !account.hashedPassword) return null;
      if (!link || link.usedAt || link.expiresAt.getTime() <= Date.now()) return null;
      await this.writePassword(tx, named.userId, hashedPassword);
      return named.userId;
    });
  }

  /**
   * Replaces the password an account had when its current one was checked, and returns the time
   * of the change. Null, changing nothing, when it is no longer that one (another change or a
   * reset came first).
   */
  async changePassword(
    userId: number,
    checkedHashedPassword: string,
    hashedPassword: string
  ): Promise<Date | null> {
    return this.db.transaction(async (tx: any) => {
      const [account] = await tx
        .select({ isActive: users.isActive, hashedPassword: users.hashedPassword })
        .from(users)
        .where(eq(users.id, userId))
        .for('no key update');
      if (!account?.isActive || account.hashedPassword !== checkedHashedPassword) return null;
      return this.writePassword(tx, userId, hashedPassword);
    });
  }

  /**
   * The new password, the time of the change and the end of the account's reset links. The time
   * is the version sessions carry, so it is always later than the one stored before, also within
   * one millisecond or with a clock set back. The caller holds the account's row lock.
   */
  private async writePassword(tx: any, userId: number, hashedPassword: string): Promise<Date> {
    const [{ previous }] = await tx
      .select({ previous: users.passwordChangedAt })
      .from(users)
      .where(eq(users.id, userId));
    const now = new Date(Math.max(Date.now(), (previous?.getTime() ?? 0) + 1));
    await tx
      .update(users)
      .set({ hashedPassword, passwordChangedAt: now, updatedAt: now })
      .where(eq(users.id, userId));
    await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.usedAt)));
    return now;
  }

  /** The account behind a token's user id, for checks made at request time (issue #124 X0). */
  async getUserAccount(
    userId: number
  ): Promise<
    { id: number; email: string; isActive: boolean; passwordChangedAt: Date | null } | undefined
  > {
    const [account] = await this.db
      .select({
        id: users.id,
        email: users.email,
        isActive: users.isActive,
        passwordChangedAt: users.passwordChangedAt,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return account;
  }

  // ==================== Organizations (issue #124 X1) ====================

  /** The organization the user belongs to, or null when they belong to none. */
  async getUserOrganizationId(userId: number): Promise<number | null> {
    const [row] = await this.db
      .select({ organizationId: organizationMembers.organizationId })
      .from(organizationMembers)
      .where(eq(organizationMembers.userId, userId))
      .limit(1);
    return row ? Number(row.organizationId) : null;
  }

  /** The team's organization, or null for an unknown team. */
  async getTeamOrganizationId(teamId: number): Promise<number | null> {
    const [row] = await this.db
      .select({ organizationId: teams.organizationId })
      .from(teams)
      .where(eq(teams.id, teamId))
      .limit(1);
    return row ? Number(row.organizationId) : null;
  }

  /** The default organization's id; the organization is created on first use. */
  async getDefaultOrganizationId(): Promise<number> {
    return defaultOrganizationId(this.db);
  }

  /**
   * Places a new account in the default organization as a member: the sign-up policy until
   * invitations arrive (#124 X1d). An account that already belongs to an organization keeps it.
   * Returns the organization the account belongs to afterwards.
   */
  async joinDefaultOrganization(userId: number): Promise<number> {
    const organizationId = await this.getDefaultOrganizationId();
    await this.db
      .insert(organizationMembers)
      .values({ organizationId, userId, role: 'member', aiAllowed: true })
      .onConflictDoNothing({ target: organizationMembers.userId });
    return (await this.getUserOrganizationId(userId)) ?? organizationId;
  }

  /**
   * The account's organization and role; null without one or for an inactive account. A role
   * outside organizationRoles counts as 'member' (X1c).
   */
  async getOrganizationMembership(
    userId: number,
    executor: OrganizationExecutor = this.db
  ): Promise<{ organizationId: number; role: OrganizationRole; aiAllowed: boolean } | null> {
    const [row] = await executor
      .select({
        organizationId: organizationMembers.organizationId,
        role: organizationMembers.role,
        aiAllowed: organizationMembers.aiAllowed,
      })
      .from(organizationMembers)
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .where(and(eq(organizationMembers.userId, userId), eq(users.isActive, true)))
      .limit(1);
    if (!row) return null;
    const role = (organizationRoles as readonly string[]).includes(row.role)
      ? (row.role as OrganizationRole)
      : 'member';
    return { organizationId: Number(row.organizationId), role, aiAllowed: row.aiAllowed === true };
  }

  /** The organization row, or undefined. Pass the handle of withOrganizationLocks inside it. */
  async getOrganization(
    organizationId: number,
    executor: OrganizationExecutor = this.db
  ): Promise<Organization | undefined> {
    const [row] = await executor
      .select()
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);
    return row;
  }

  /** Whether the organization has AI turned on. False for null or an unknown id. */
  async isOrganizationAiEnabled(organizationId: number | null): Promise<boolean> {
    if (organizationId === null || organizationId === undefined) return false;
    const [row] = await this.db
      .select({ aiEnabled: organizations.aiEnabled })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1);
    return row?.aiEnabled === true;
  }

  /**
   * Runs fn in a transaction after taking, in ascending id order, the advisory lock
   * pg_advisory_xact_lock(hashtextextended('organization-members:' || id, 0)) of each id. Every
   * write to organization_members goes through this (DESIGN.md section 3, Concurrency).
   * Contract: every read and write the decision depends on goes through the handle fn receives;
   * nothing inside fn may use this.db or a storage method that does not take the handle; the
   * lock ends with the transaction. A wait longer than the lock timeout (5 s unless
   * options.lockTimeoutMs says otherwise) throws OrganizationBusyError; an empty id list throws.
   */
  async withOrganizationLocks<T>(
    organizationIds: number[],
    fn: (tx: OrganizationTx) => Promise<T>,
    options: { lockTimeoutMs?: number } = {}
  ): Promise<T> {
    const ids = Array.from(new Set(organizationIds)).sort((a, b) => a - b);
    if (ids.length === 0) throw new Error('withOrganizationLocks needs at least one organization');
    const timeoutMs = options.lockTimeoutMs ?? ORGANIZATION_LOCK_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error('lockTimeoutMs must be a positive integer');
    }
    try {
      return await this.db.transaction(async (tx: OrganizationTx) => {
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${timeoutMs}ms'`));
        for (const id of ids) {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${'organization-members:' + id}, 0))`
          );
        }
        // The timeout bounds the wait for the locks only, not the work inside fn.
        await tx.execute(sql`SET LOCAL lock_timeout = 0`);
        return fn(tx);
      });
    } catch (error) {
      // 55P03 lock_not_available: the lock timeout expired while waiting.
      if (postgresErrorOf(error)?.code === '55P03') throw new OrganizationBusyError();
      throw error;
    }
  }

  // ---- X1c P1: platform admin organization management (organization-admin-routes.ts) ----

  /** Every organization with its member and owner counts, by id. No member names or emails. */
  async listOrganizationsForAdmin(): Promise<OrganizationAdminRow[]> {
    const result = await this.db.execute(sql`
      SELECT o.id, o.slug, o.name, o.is_active, o.ai_enabled, o.created_at,
        (SELECT count(*)::int FROM organization_members m WHERE m.organization_id = o.id) AS member_count,
        (SELECT count(*)::int FROM organization_members m
           WHERE m.organization_id = o.id AND m.role = 'owner') AS owner_count
      FROM organizations o
      ORDER BY o.id
    `);
    return (result.rows as any[]).map((row) => ({
      id: Number(row.id),
      slug: String(row.slug),
      name: String(row.name),
      isActive: row.is_active === true,
      aiEnabled: row.ai_enabled === true,
      memberCount: Number(row.member_count),
      ownerCount: Number(row.owner_count),
      createdAt: new Date(row.created_at),
    }));
  }

  /**
   * What an account holds outside organization `organizationId`, as reason codes (empty: it can
   * be named first owner of that organization). Pass the handle of withOrganizationLocks to read
   * inside the transaction.
   */
  async getAccountFootprintOutside(
    userId: number,
    organizationId: number,
    executor: OrganizationExecutor = this.db
  ): Promise<FootprintReason[]> {
    const result = await executor.execute(sql`
      SELECT
        EXISTS (SELECT 1 FROM organization_members om
          WHERE om.user_id = u.id AND om.organization_id <> ${organizationId}
            AND om.role <> 'member') AS holds_role,
        EXISTS (SELECT 1 FROM team_members tm JOIN teams t ON t.id = tm.team_id
          WHERE tm.user_id = u.id AND t.organization_id <> ${organizationId}) AS team_memberships,
        EXISTS (SELECT 1 FROM wiki_pages w
          WHERE w.organization_id <> ${organizationId}
            AND (w.created_by_user_id = u.id
                 OR (w.created_by_user_id IS NULL AND w.author = u.email))) AS authored_pages,
        EXISTS (SELECT 1 FROM page_permissions pp JOIN wiki_pages w ON w.id = pp.page_id
          WHERE pp.entity_type = 'user' AND pp.entity_id = u.id
            AND w.organization_id <> ${organizationId}) AS page_grants,
        EXISTS (SELECT 1 FROM comments c JOIN wiki_pages w ON w.id = c.page_id
          WHERE c.author_user_id = u.id AND w.organization_id <> ${organizationId}) AS comments,
        EXISTS (SELECT 1 FROM members r LEFT JOIN teams t ON t.id = r.team_id
          WHERE r.email = u.email
            AND (r.team_id IS NULL OR t.organization_id <> ${organizationId})) AS roster_rows
      FROM users u
      WHERE u.id = ${userId}
    `);
    const row = (result.rows as any[])[0];
    // An unknown account has nothing to judge; callers look the account up first.
    if (!row) return [];
    return FOOTPRINT_REASONS.filter((reason) => row[reason] === true);
  }

  /**
   * Creates an organization (AI off) and makes the account with exactly this email its first
   * owner, in one transaction: the account's organization_members row moves to the new
   * organization as `owner`, or is created when it has none. Refuses, leaving nothing behind,
   * when the account is unknown or inactive, or holds anything outside the new organization
   * (getAccountFootprintOutside). A taken slug throws the unique violation (23505) of the insert.
   * The source organization's lock is held while the footprint is checked and the row moves.
   * The "nothing elsewhere" rule is checked at the moment of the move, under that lock; it is not
   * a database invariant.
   */
  async createOrganizationWithOwner(input: {
    name: string;
    slug: string;
    ownerEmail: string;
  }): Promise<CreateOrganizationWithOwnerResult> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const [account] = await this.db
        .select({ id: users.id, email: users.email, isActive: users.isActive })
        .from(users)
        .where(eq(users.email, input.ownerEmail))
        .limit(1);
      if (!account || !account.isActive) return { kind: 'user_not_found' };
      const source = await this.getOrganizationMembership(account.id);

      const work = async (
        tx: OrganizationTx
      ): Promise<CreateOrganizationWithOwnerResult | null> => {
        // Decide from the user row as it is now, held until the transaction ends: the account
        // may have been removed or deactivated since the lookup above.
        const [locked] = await tx
          .select({ id: users.id, email: users.email, isActive: users.isActive })
          .from(users)
          .where(eq(users.id, account.id))
          .for('update');
        if (!locked || !locked.isActive) return { kind: 'user_not_found' };
        // The membership may have changed between the read above and the lock: start over.
        const current = await this.getOrganizationMembership(account.id, tx);
        if ((current?.organizationId ?? null) !== (source?.organizationId ?? null)) return null;

        const [organization] = await tx
          .insert(organizations)
          .values({ name: input.name, slug: input.slug })
          .returning();
        const reasons = await this.getAccountFootprintOutside(account.id, organization.id, tx);
        if (reasons.length > 0) {
          // Rolls back the insert above: no organization is left behind.
          throw new FootprintRefusal(reasons);
        }
        const moved = await tx
          .update(organizationMembers)
          .set({
            organizationId: organization.id,
            role: 'owner',
            aiAllowed: true,
            createdAt: new Date(),
          })
          .where(eq(organizationMembers.userId, account.id))
          .returning({ id: organizationMembers.id });
        if (moved.length === 0) {
          await tx.insert(organizationMembers).values({
            organizationId: organization.id,
            userId: account.id,
            role: 'owner',
            aiAllowed: true,
          });
        }
        return {
          kind: 'created',
          organization,
          owner: { userId: locked.id, email: locked.email },
        };
      };

      try {
        const outcome = source
          ? await this.withOrganizationLocks([source.organizationId], work)
          : await this.db.transaction(work);
        if (outcome) return outcome;
      } catch (error) {
        if (error instanceof FootprintRefusal) {
          return { kind: 'not_eligible', reasons: error.reasons };
        }
        throw error;
      }
    }
    throw new Error('The account kept changing organization while it was being placed');
  }

  /**
   * Makes an existing member of the organization its owner, only while it has none. Never moves
   * an account. The decision is made under the organization's lock, so of two concurrent calls
   * exactly one succeeds.
   */
  async promoteFirstOrganizationOwner(
    organizationId: number,
    email: string
  ): Promise<PromoteFirstOwnerResult> {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      if (!(await this.getOrganization(organizationId, tx))) {
        return { kind: 'organization_not_found' };
      }
      const [account] = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.email, email))
        .limit(1)
        .for('update');
      const membership = account ? await this.getOrganizationMembership(account.id, tx) : null;
      if (!account || membership?.organizationId !== organizationId) {
        return { kind: 'member_not_found' };
      }
      const [owners] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(organizationMembers)
        .where(
          and(
            eq(organizationMembers.organizationId, organizationId),
            eq(organizationMembers.role, 'owner')
          )
        );
      if (Number(owners?.count ?? 0) > 0) return { kind: 'has_owner' };
      await tx
        .update(organizationMembers)
        .set({ role: 'owner' })
        .where(
          and(
            eq(organizationMembers.userId, account.id),
            eq(organizationMembers.organizationId, organizationId)
          )
        );
      return { kind: 'promoted', userId: account.id, email: account.email };
    });
  }
  // ---- end X1c P1 ----

  // ---- X1c P2: organization members and settings (organization-routes.ts) ----

  /**
   * The role rules for changing a member's role (DESIGN.md section 3). Pure: the caller reads the
   * actor, the target and the owner count inside the organization lock and passes them in.
   * The order is the contract: the target is looked up first, so no role-specific answer
   * reveals anything about accounts outside the organization.
   */
  static decideOrganizationRoleChange(input: {
    actor: OrganizationMemberState | null;
    target: OrganizationMemberState | null;
    requested: OrganizationRole;
    /** Active owners of the organization, the target included when it is one. */
    activeOwnerCount: number;
  }): OrganizationDecision {
    const { actor, target, requested } = input;
    if (!target) return ORG_MEMBER_NOT_FOUND;
    if (!actor || !isOrganizationManager(actor.role)) return ORG_MANAGER_REQUIRED;
    if ((target.role === 'owner' || requested === 'owner') && actor.role !== 'owner') {
      return refuseOrganization(
        403,
        'Only an organization owner can grant or change the owner role'
      );
    }
    if (target.role === 'admin' && target.userId !== actor.userId && actor.role !== 'owner') {
      return refuseOrganization(403, 'Only an organization owner can change an admin');
    }
    if (
      target.userId === actor.userId &&
      ORGANIZATION_ROLE_RANK[requested] > ORGANIZATION_ROLE_RANK[target.role]
    ) {
      return refuseOrganization(403, 'You cannot raise your own role');
    }
    if (requested === target.role) return { ok: true, write: false };
    if (target.role === 'owner' && lastActiveOwner(input.activeOwnerCount, target)) {
      return ORG_LAST_OWNER;
    }
    return { ok: true, write: true };
  }

  /** The role rules for removing a member, same contract as decideOrganizationRoleChange. */
  static decideOrganizationMemberRemoval(input: {
    actor: OrganizationMemberState | null;
    actorUserId: number;
    targetUserId: number;
    target: OrganizationMemberState | null;
    activeOwnerCount: number;
  }): OrganizationDecision {
    const { actor, target } = input;
    if (input.targetUserId === input.actorUserId) {
      return refuseOrganization(403, 'You cannot remove yourself from the organization');
    }
    if (!target) return ORG_MEMBER_NOT_FOUND;
    if (!actor || !isOrganizationManager(actor.role)) return ORG_MANAGER_REQUIRED;
    if ((target.role === 'owner' || target.role === 'admin') && actor.role !== 'owner') {
      return refuseOrganization(403, 'Only an organization owner can remove an owner or admin');
    }
    if (target.role === 'owner' && lastActiveOwner(input.activeOwnerCount, target)) {
      return ORG_LAST_OWNER;
    }
    return { ok: true, write: true };
  }

  /** Members of one organization, highest role first, then by name. */
  async listOrganizationMembers(organizationId: number): Promise<
    Array<{
      userId: number;
      name: string;
      email: string;
      role: OrganizationRole;
      isActive: boolean;
      joinedAt: Date;
      aiAllowed: boolean;
    }>
  > {
    const rows = await this.db
      .select({
        userId: organizationMembers.userId,
        name: users.name,
        email: users.email,
        role: organizationMembers.role,
        isActive: users.isActive,
        joinedAt: organizationMembers.createdAt,
        aiAllowed: organizationMembers.aiAllowed,
      })
      .from(organizationMembers)
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .where(eq(organizationMembers.organizationId, organizationId));
    return rows
      .map((row: any) => ({
        userId: Number(row.userId),
        name: row.name,
        email: row.email,
        role: normalizeOrganizationRole(row.role),
        isActive: row.isActive === true,
        joinedAt: row.joinedAt,
        aiAllowed: row.aiAllowed === true,
      }))
      .sort(
        (
          a: { userId: number; name: string; role: OrganizationRole },
          b: { userId: number; name: string; role: OrganizationRole }
        ) =>
          ORGANIZATION_ROLE_RANK[b.role] - ORGANIZATION_ROLE_RANK[a.role] ||
          String(a.name).localeCompare(String(b.name)) ||
          a.userId - b.userId
      );
  }

  /** Every team of one organization, inactive ones included, with its member and owner counts. */
  async listOrganizationTeams(organizationId: number): Promise<
    Array<{
      id: number;
      name: string;
      displayName: string;
      isActive: boolean;
      memberCount: number;
      ownerCount: number;
    }>
  > {
    const rows = await this.db
      .select({
        id: teams.id,
        name: teams.name,
        displayName: teams.displayName,
        isActive: teams.isActive,
        memberCount: sql<number>`(select count(*) from team_members tm where tm.team_id = "teams"."id")`,
        ownerCount: sql<number>`(select count(*) from team_members tm where tm.team_id = "teams"."id" and tm.role = 'owner')`,
      })
      .from(teams)
      .where(eq(teams.organizationId, organizationId))
      .orderBy(asc(teams.id));
    return rows.map((row: any) => ({
      id: Number(row.id),
      name: row.name,
      displayName: row.displayName,
      isActive: row.isActive === true,
      memberCount: Number(row.memberCount),
      ownerCount: Number(row.ownerCount),
    }));
  }

  /**
   * Renames the organization and/or switches its AI setting inside the organization lock. The
   * actor's membership is read again through the handle: it must still be an active owner or
   * admin of this organization, else the refusal is 403. Throws OrganizationBusyError when the
   * lock is not available.
   */
  async updateOrganizationSettings(
    organizationId: number,
    actorUserId: number,
    patch: { name?: string; aiEnabled?: boolean; auditRetentionDays?: number }
  ): Promise<
    OrganizationMutationResult<{
      organization: Organization;
      role: OrganizationRole;
      aiAllowed: boolean;
    }>
  > {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const membership = await this.getOrganizationMembership(actorUserId, tx);
      if (!membership || membership.organizationId !== organizationId) return ORG_NO_ORGANIZATION;
      if (!isOrganizationManager(membership.role)) return ORG_MANAGER_REQUIRED;
      const values: Partial<typeof organizations.$inferInsert> = { updatedAt: new Date() };
      if (patch.name !== undefined) values.name = patch.name;
      if (patch.aiEnabled !== undefined) values.aiEnabled = patch.aiEnabled;
      if (patch.auditRetentionDays !== undefined) {
        values.auditRetentionDays = patch.auditRetentionDays;
      }
      const [row] = await tx
        .update(organizations)
        .set(values)
        .where(eq(organizations.id, organizationId))
        .returning();
      if (!row) return ORG_NO_ORGANIZATION;
      return {
        ok: true as const,
        value: { organization: row, role: membership.role, aiAllowed: membership.aiAllowed },
      };
    });
  }

  /**
   * Members of the organization among `userIds`, plus the number of active owners, read through
   * the handle of withOrganizationLocks. The actor counts only while its account is active.
   */
  private async readOrganizationRoles(
    executor: OrganizationExecutor,
    organizationId: number,
    actorUserId: number,
    targetUserId: number
  ): Promise<{
    actor: OrganizationMemberState | null;
    target: OrganizationMemberState | null;
    activeOwnerCount: number;
  }> {
    const rows = await executor
      .select({
        userId: organizationMembers.userId,
        role: organizationMembers.role,
        isActive: users.isActive,
      })
      .from(organizationMembers)
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .where(eq(organizationMembers.organizationId, organizationId));
    const states = rows.map((row: any) => ({
      userId: Number(row.userId),
      role: normalizeOrganizationRole(row.role),
      isActive: row.isActive === true,
    }));
    const find = (id: number) => states.find((state: any) => state.userId === id) ?? null;
    const actor = find(actorUserId);
    return {
      actor: actor && actor.isActive ? actor : null,
      target: find(targetUserId),
      activeOwnerCount: states.filter((state: any) => state.role === 'owner' && state.isActive)
        .length,
    };
  }

  /**
   * Changes one member's role inside the organization lock. The actor's role, the target's role
   * and the owner count are read after the lock is taken, and the answer follows
   * decideOrganizationRoleChange. Throws OrganizationBusyError when the lock is not available.
   */
  async changeOrganizationMemberRole(
    organizationId: number,
    actorUserId: number,
    targetUserId: number,
    requested: OrganizationRole
  ): Promise<OrganizationMutationResult<{ userId: number; role: OrganizationRole }>> {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const state = await this.readOrganizationRoles(tx, organizationId, actorUserId, targetUserId);
      const decision = DBStorage.decideOrganizationRoleChange({ ...state, requested });
      if (!decision.ok) return decision;
      if (decision.write) {
        await tx
          .update(organizationMembers)
          .set({ role: requested })
          .where(
            and(
              eq(organizationMembers.organizationId, organizationId),
              eq(organizationMembers.userId, targetUserId)
            )
          );
        // Invitations the target could no longer create go with the role.
        await this.revokeInvitationsBeyondRole(tx, organizationId, targetUserId, requested);
      }
      return { ok: true as const, value: { userId: targetUserId, role: requested } };
    });
  }

  /**
   * Removes a member from the organization inside the organization lock: the membership row, the
   * account's memberships in this organization's teams and the user grants it holds on this
   * organization's pages. Pages it wrote, comments, roster rows, notifications and favorites are
   * left. Reports the teams of the organization that have no owner left.
   */
  async removeOrganizationMember(
    organizationId: number,
    actorUserId: number,
    targetUserId: number
  ): Promise<
    OrganizationMutationResult<{
      teamsLeftWithoutOwner: Array<{ id: number; name: string; displayName: string }>;
    }>
  > {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const state = await this.readOrganizationRoles(tx, organizationId, actorUserId, targetUserId);
      const decision = DBStorage.decideOrganizationMemberRemoval({
        ...state,
        actorUserId,
        targetUserId,
      });
      if (!decision.ok) return decision;

      // The target's teams, locked in id order after the organization lock (team paths never take
      // an organization lock, so this order cannot deadlock). Their owners are read once the
      // locks are held, so a change made under a team lock is either finished or waits.
      const targetTeams: Array<{ id: number; role: string }> = await tx
        .select({ id: teams.id, role: teamMembers.role })
        .from(teams)
        .innerJoin(teamMembers, eq(teamMembers.teamId, teams.id))
        .where(and(eq(teams.organizationId, organizationId), eq(teamMembers.userId, targetUserId)))
        .orderBy(asc(teams.id));
      await this.lockTeamsInTransaction(
        tx,
        targetTeams.map((team) => Number(team.id))
      );
      const ownedTeamIds = (
        await tx
          .select({ id: teams.id })
          .from(teams)
          .innerJoin(teamMembers, eq(teamMembers.teamId, teams.id))
          .where(
            and(
              eq(teams.organizationId, organizationId),
              eq(teamMembers.userId, targetUserId),
              eq(teamMembers.role, 'owner')
            )
          )
          .orderBy(asc(teams.id))
      ).map((row: { id: number }) => Number(row.id));

      await tx
        .delete(organizationMembers)
        .where(
          and(
            eq(organizationMembers.organizationId, organizationId),
            eq(organizationMembers.userId, targetUserId)
          )
        );
      await this.revokeInvitationsBeyondRole(tx, organizationId, targetUserId, null);
      await tx
        .delete(teamMembers)
        .where(
          and(
            eq(teamMembers.userId, targetUserId),
            sql`${teamMembers.teamId} in (select id from teams where organization_id = ${organizationId})`
          )
        );
      await tx
        .delete(pagePermissions)
        .where(
          and(
            eq(pagePermissions.entityType, 'user'),
            eq(pagePermissions.entityId, targetUserId),
            sql`${pagePermissions.pageId} in (select id from wiki_pages where organization_id = ${organizationId})`
          )
        );

      // Teams the target owned that now have no active owner who is a member of the organization
      const ownerless: Array<{ id: number; name: string; displayName: string }> =
        ownedTeamIds.length === 0
          ? []
          : await tx
              .select({ id: teams.id, name: teams.name, displayName: teams.displayName })
              .from(teams)
              .where(
                and(
                  inArray(teams.id, ownedTeamIds),
                  sql`NOT EXISTS (
                    SELECT 1 FROM team_members o
                    JOIN users u ON u.id = o.user_id
                    JOIN organization_members om
                      ON om.user_id = o.user_id AND om.organization_id = ${organizationId}
                    WHERE o.team_id = ${teams.id} AND o.role = 'owner' AND u.is_active = true
                  )`
                )
              )
              .orderBy(asc(teams.id));

      return {
        ok: true as const,
        value: {
          teamsLeftWithoutOwner: ownerless.map((row: any) => ({
            id: Number(row.id),
            name: row.name,
            displayName: row.displayName,
          })),
        },
      };
    });
  }

  // ---- end X1c P2 ----

  // ---- X1c P5: AI access per organization member (organization-routes.ts) ----

  /**
   * The rules for granting or revoking a member's AI access. Pure: the caller reads the actor
   * and the target inside the organization lock and passes them in. The order is the contract:
   * the target is looked up first (a target outside the organization is not found, whoever asks),
   * then the actor's role, then who may change an owner or admin, then the admin self-grant rule
   * (granting is a raise, as for roles), and only then the no-op.
   */
  static decideOrganizationAiAccessChange(input: {
    actor: OrganizationMemberAiState | null;
    target: OrganizationMemberAiState | null;
    requested: boolean;
  }): OrganizationDecision {
    const { actor, target, requested } = input;
    if (!target) return ORG_MEMBER_NOT_FOUND;
    if (!actor || !isOrganizationManager(actor.role)) return ORG_MANAGER_REQUIRED;
    const self = target.userId === actor.userId;
    if (!self && (target.role === 'owner' || target.role === 'admin') && actor.role !== 'owner') {
      return refuseOrganization(
        403,
        'Only an organization owner can change AI access for an owner or admin'
      );
    }
    if (self && actor.role === 'admin' && requested === true && target.aiAllowed !== true) {
      return refuseOrganization(403, 'You cannot grant AI access to yourself');
    }
    if (requested === (target.aiAllowed === true)) return { ok: true, write: false };
    return { ok: true, write: true };
  }

  /**
   * Grants or revokes one member's AI access inside the organization lock. The actor and the
   * target, with their roles and current grant, are read through the handle after the lock is
   * taken, from this organization only; the answer follows decideOrganizationAiAccessChange.
   * Throws OrganizationBusyError when the lock is not available.
   */
  async setOrganizationMemberAiAccess(
    organizationId: number,
    actorUserId: number,
    targetUserId: number,
    aiAllowed: boolean
  ): Promise<OrganizationMutationResult<{ userId: number; aiAllowed: boolean }>> {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const rows = await tx
        .select({
          userId: organizationMembers.userId,
          role: organizationMembers.role,
          aiAllowed: organizationMembers.aiAllowed,
          isActive: users.isActive,
        })
        .from(organizationMembers)
        .innerJoin(users, eq(users.id, organizationMembers.userId))
        .where(
          and(
            eq(organizationMembers.organizationId, organizationId),
            inArray(organizationMembers.userId, [actorUserId, targetUserId])
          )
        );
      const states: OrganizationMemberAiState[] = rows.map((row: any) => ({
        userId: Number(row.userId),
        role: normalizeOrganizationRole(row.role),
        isActive: row.isActive === true,
        aiAllowed: row.aiAllowed === true,
      }));
      const find = (id: number) => states.find((state) => state.userId === id) ?? null;
      const actor = find(actorUserId);
      const decision = DBStorage.decideOrganizationAiAccessChange({
        actor: actor && actor.isActive ? actor : null,
        target: find(targetUserId),
        requested: aiAllowed,
      });
      if (!decision.ok) return decision;
      if (decision.write) {
        await tx
          .update(organizationMembers)
          .set({ aiAllowed })
          .where(
            and(
              eq(organizationMembers.organizationId, organizationId),
              eq(organizationMembers.userId, targetUserId)
            )
          );
      }
      return { ok: true as const, value: { userId: targetUserId, aiAllowed } };
    });
  }

  // ---- end X1c P5 ----

  // ---- X1d: invitations and acceptance (organization-invitation-routes.ts) ----
  //
  // Every write runs in withOrganizationLocks on the invitation's organization, and decides from
  // values read through its handle after the lock is taken. The invitation row is read again
  // FOR UPDATE inside the lock, so two requests holding the same token are serialized and only
  // the first finds it pending.

  /**
   * Revokes the pending invitations `userId` created in this organization that a member holding
   * `role` (null: no longer a member) could not create. Runs inside the same organization lock as
   * the change of role or removal, so a later promotion cannot revive them.
   */
  private async revokeInvitationsBeyondRole(
    tx: OrganizationTx,
    organizationId: number,
    userId: number,
    role: OrganizationRole | null
  ): Promise<void> {
    const allowed: string[] = role === null ? [] : grantableInvitationRoles(role);
    await tx.execute(sql`
      UPDATE organization_invitations SET revoked_at = now()
       WHERE organization_id = ${organizationId} AND created_by_user_id = ${userId}
         AND accepted_at IS NULL AND revoked_at IS NULL
         AND role <> ALL (${sql.raw(allowed.length === 0 ? `ARRAY[]::text[]` : `ARRAY[${allowed.map((r) => `'${r}'`).join(',')}]::text[]`)})
    `);
  }

  private invitationStateFromRow(row: any): InvitationState {
    const creatorRole =
      row.creator_role === null || row.creator_role === undefined
        ? null
        : normalizeOrganizationRole(row.creator_role);
    return {
      organizationId: Number(row.organization_id),
      role: String(row.role),
      email: row.email === null || row.email === undefined ? null : String(row.email),
      status: invitationStatusOf({
        acceptedAt: row.accepted_at,
        revokedAt: row.revoked_at,
        expired: row.expired === true,
      }),
      organizationActive: row.organization_active === true,
      creator:
        creatorRole !== null && row.creator_active !== null && row.creator_active !== undefined
          ? { role: creatorRole, isActive: row.creator_active === true }
          : null,
    };
  }

  /**
   * The invitation whose token has this hash, with its creator's membership in its organization.
   * The stored hash is compared to the given one in constant time once more after the lookup.
   * Pass the handle of withOrganizationLocks to read FOR UPDATE inside it.
   */
  private async readInvitationByHash(
    tokenHash: string,
    executor: OrganizationExecutor,
    lock: boolean
  ): Promise<InvitationRead | null> {
    const result = await executor.execute(sql`
      SELECT i.id, i.organization_id, i.email, i.role, i.token_hash, i.accepted_at, i.revoked_at,
             (i.expires_at <= now()) AS expired,
             o.is_active AS organization_active, o.name AS organization_name,
             cm.role AS creator_role, cu.is_active AS creator_active
        FROM organization_invitations i
        JOIN organizations o ON o.id = i.organization_id
        LEFT JOIN users cu ON cu.id = i.created_by_user_id
        LEFT JOIN organization_members cm
          ON cm.user_id = i.created_by_user_id AND cm.organization_id = i.organization_id
       WHERE i.token_hash = ${tokenHash}
       ${lock ? sql`FOR UPDATE OF i` : sql``}
    `);
    const row = (result.rows as any[])[0];
    if (!row || !digestsEqual(String(row.token_hash), tokenHash)) return null;
    return {
      id: Number(row.id),
      organizationName: String(row.organization_name),
      state: this.invitationStateFromRow(row),
    };
  }

  /** The organization an invitation token belongs to, to take its lock; null for an unknown token. */
  private async invitationOrganizationId(tokenHash: string): Promise<number | null> {
    const [row] = await this.db
      .select({ organizationId: organizationInvitations.organizationId })
      .from(organizationInvitations)
      .where(eq(organizationInvitations.tokenHash, tokenHash))
      .limit(1);
    return row ? Number(row.organizationId) : null;
  }

  /** Marks a pending invitation used by this account. False when it was not pending after all. */
  private async consumeInvitation(
    tx: OrganizationTx,
    invitationId: number,
    userId: number
  ): Promise<boolean> {
    const result = await tx.execute(sql`
      UPDATE organization_invitations
         SET accepted_at = now(), accepted_by_user_id = ${userId}
       WHERE id = ${invitationId} AND accepted_at IS NULL AND revoked_at IS NULL
         AND expires_at > now()
       RETURNING id
    `);
    return (result.rows as any[]).length === 1;
  }

  /**
   * What the page for an invitation link may say before anything is accepted: the organization,
   * the role and the address it was made for. Null for every token that cannot be used.
   */
  async previewOrganizationInvitation(token: unknown): Promise<{
    organizationName: string;
    role: 'member' | 'admin';
    emailHint: string | null;
  } | null> {
    if (!isPlausibleInvitationToken(token)) return null;
    const found = await this.readInvitationByHash(hashInvitationToken(token), this.db, false);
    if (!found || !invitationUsable(found.state)) return null;
    return {
      organizationName: found.organizationName,
      role: found.state.role as 'member' | 'admin',
      // Never the whole address: the first character and the domain.
      emailHint: found.state.email === null ? null : maskInvitationEmail(found.state.email),
    };
  }

  /**
   * Creates an invitation inside the organization lock. The actor's role is read again through
   * the handle: an admin may invite a member, an owner a member or an admin, nobody an owner.
   * Returns the token, which is not stored and cannot be read again.
   */
  async createOrganizationInvitation(
    organizationId: number,
    actorUserId: number,
    input: { email: string | null; role: 'member' | 'admin'; expiresInDays: number }
  ): Promise<
    InvitationMutationResult<{
      invitation: InvitationListRow;
      token: string;
      organizationName: string;
      inviterName: string;
    }>
  > {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const membership = await this.getOrganizationMembership(actorUserId, tx);
      if (!membership || membership.organizationId !== organizationId) return ORG_NO_ORGANIZATION;
      const decision = decideInvitationCreate({
        actor: { role: membership.role, isActive: true },
        role: input.role,
      });
      if (!decision.ok) return decision;
      const organization = await this.getOrganization(organizationId, tx);
      if (!organization) return ORG_NO_ORGANIZATION;
      if (!organization.isActive) {
        return {
          ok: false as const,
          status: 403,
          body: { code: 'organization_inactive', message: 'The organization is switched off' },
        };
      }

      const email = input.email === null ? null : input.email.trim().toLowerCase();
      if (email !== null) {
        const existing = await tx.execute(sql`
          SELECT 1 FROM users u
            JOIN organization_members m ON m.user_id = u.id
           WHERE lower(u.email) = ${email} AND m.organization_id = ${organizationId}
           LIMIT 1
        `);
        if ((existing.rows as any[]).length > 0) {
          return {
            ok: false as const,
            status: 409,
            body: { code: 'already_member', message: 'This address already belongs to a member' },
          };
        }
      }
      const pending = await tx.execute(sql`
        SELECT count(*)::int AS n FROM organization_invitations
         WHERE organization_id = ${organizationId}
           AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
      `);
      if (Number((pending.rows as any[])[0]?.n ?? 0) >= MAX_PENDING_INVITATIONS) {
        return {
          ok: false as const,
          status: 409,
          body: { code: 'too_many_pending', message: 'Too many pending invitations' },
        };
      }

      const token = generateInvitationToken();
      const inserted = await tx.execute(sql`
        INSERT INTO organization_invitations
          (organization_id, email, role, token_hash, created_by_user_id, expires_at)
        VALUES (${organizationId}, ${email}, ${input.role}, ${hashInvitationToken(token)},
                ${actorUserId}, now() + make_interval(days => ${input.expiresInDays}))
        RETURNING id
      `);
      const id = Number((inserted.rows as any[])[0].id);
      const [row] = await this.listInvitationRows(tx, organizationId, id);
      const [inviter] = await tx
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, actorUserId))
        .limit(1);
      return {
        ok: true as const,
        value: {
          invitation: row,
          token,
          organizationName: organization.name,
          inviterName: inviter?.name ?? '',
        },
      };
    });
  }

  private async listInvitationRows(
    executor: OrganizationExecutor,
    organizationId: number,
    onlyId?: number
  ): Promise<InvitationListRow[]> {
    const result = await executor.execute(sql`
      SELECT i.id, i.email, i.role, i.created_at, i.expires_at, i.accepted_at, i.revoked_at,
             (i.expires_at <= now()) AS expired,
             cu.name AS created_by_name, au.name AS accepted_by_name
        FROM organization_invitations i
        LEFT JOIN users cu ON cu.id = i.created_by_user_id
        LEFT JOIN users au ON au.id = i.accepted_by_user_id
       WHERE i.organization_id = ${organizationId}
         ${onlyId === undefined ? sql`` : sql`AND i.id = ${onlyId}`}
       ORDER BY i.created_at DESC, i.id DESC
       LIMIT 500
    `);
    return (result.rows as any[]).map((row) => ({
      id: Number(row.id),
      email: row.email === null ? null : String(row.email),
      role: row.role === 'admin' ? 'admin' : 'member',
      status: invitationStatusOf({
        acceptedAt: row.accepted_at,
        revokedAt: row.revoked_at,
        expired: row.expired === true,
      }),
      createdAt: new Date(row.created_at),
      expiresAt: new Date(row.expires_at),
      createdByName: row.created_by_name ?? null,
      acceptedAt: row.accepted_at ? new Date(row.accepted_at) : null,
      acceptedByName: row.accepted_by_name ?? null,
      revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
    }));
  }

  /** The organization's invitations, newest first. Never includes a token or its hash. */
  async listOrganizationInvitations(organizationId: number): Promise<InvitationListRow[]> {
    return this.listInvitationRows(this.db, organizationId);
  }

  /**
   * Revokes a pending invitation of this organization inside its lock. An invitation of another
   * organization is not found. An admin may revoke invitations for members only.
   */
  async revokeOrganizationInvitation(
    organizationId: number,
    actorUserId: number,
    invitationId: number
  ): Promise<InvitationMutationResult<{ id: number }>> {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const result = await tx.execute(sql`
        SELECT id, role, accepted_at, revoked_at, (expires_at <= now()) AS expired
          FROM organization_invitations
         WHERE id = ${invitationId} AND organization_id = ${organizationId}
         FOR UPDATE
      `);
      const row = (result.rows as any[])[0];
      const membership = await this.getOrganizationMembership(actorUserId, tx);
      const decision = decideInvitationRevoke({
        actor:
          membership && membership.organizationId === organizationId
            ? { role: membership.role, isActive: true }
            : null,
        invitationRole: row ? String(row.role) : 'member',
        status: row
          ? invitationStatusOf({
              acceptedAt: row.accepted_at,
              revokedAt: row.revoked_at,
              expired: row.expired === true,
            })
          : null,
      });
      if (!decision.ok) return decision;
      await tx.execute(sql`
        UPDATE organization_invitations SET revoked_at = now()
         WHERE id = ${invitationId} AND accepted_at IS NULL AND revoked_at IS NULL
      `);
      return { ok: true as const, value: { id: invitationId } };
    });
  }

  /**
   * An existing account accepts an invitation. Decided inside the invitation's organization lock
   * from the invitation row, the account row and the account's membership as they are then (see
   * decideInvitationAcceptance); the membership starts without AI access. An account already in
   * the organization uses the invitation up and nothing else changes; an account in another
   * organization changes nothing and does not use the invitation up.
   */
  async acceptOrganizationInvitation(
    token: unknown,
    userId: number
  ): Promise<AcceptInvitationResult> {
    if (!isPlausibleInvitationToken(token)) return { kind: 'invalid' };
    const tokenHash = hashInvitationToken(token);
    const organizationId = await this.invitationOrganizationId(tokenHash);
    if (organizationId === null) return { kind: 'invalid' };
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const invitation = await this.readInvitationByHash(tokenHash, tx, true);
      const [account] = await tx
        .select({ id: users.id, email: users.email, isActive: users.isActive })
        .from(users)
        .where(eq(users.id, userId))
        .for('update');
      const [membership] = await tx
        .select({ organizationId: organizationMembers.organizationId })
        .from(organizationMembers)
        .where(eq(organizationMembers.userId, userId))
        .limit(1);
      if (!invitation || !invitationUsable(invitation.state)) return { kind: 'invalid' as const };
      if (!account) return { kind: 'account_inactive' as const };
      let decision = decideInvitationAcceptance({
        invitation: invitation.state,
        accepter: {
          isActive: account.isActive === true,
          email: account.email,
          organizationId: membership ? Number(membership.organizationId) : null,
        },
      });
      if (decision.kind === 'join') {
        const placed = await tx
          .insert(organizationMembers)
          .values({
            organizationId,
            userId,
            role: decision.role,
            // Invited members start without AI access; an owner or admin grants it.
            aiAllowed: false,
          })
          .onConflictDoNothing({ target: organizationMembers.userId })
          .returning({ id: organizationMembers.id });
        if (placed.length === 0) {
          // The account was placed elsewhere since it was read: nothing is changed.
          const [now] = await tx
            .select({ organizationId: organizationMembers.organizationId })
            .from(organizationMembers)
            .where(eq(organizationMembers.userId, userId))
            .limit(1);
          decision = {
            kind:
              Number(now?.organizationId) === organizationId
                ? 'already_member'
                : 'other_organization',
          };
        }
      }
      if (decision.kind === 'join' || decision.kind === 'already_member') {
        if (!(await this.consumeInvitation(tx, invitation.id, userId))) {
          // Not pending after all: undo the placement above by rolling the transaction back.
          throw new InvitationNotPending();
        }
      }
      switch (decision.kind) {
        case 'join':
          return {
            kind: 'joined' as const,
            organizationId,
            organizationName: invitation.organizationName,
            role: decision.role,
          };
        case 'already_member':
          return {
            kind: 'already_member' as const,
            organizationId,
            organizationName: invitation.organizationName,
          };
        default:
          return decision;
      }
    }).catch((error) => {
      if (error instanceof InvitationNotPending) return { kind: 'invalid' as const };
      throw error;
    });
  }

  /**
   * Creates an account that joins the invitation's organization with the invited role, in one
   * transaction under that organization's lock: the account, its membership (without AI access)
   * and the use of the invitation commit together or not at all. The address of an account that
   * exists is refused without using the invitation up. With `requireVerifiedEmail` (social
   * sign-in), an invitation made for an address is accepted only when the provider verified it.
   */
  async registerWithOrganizationInvitation(
    token: unknown,
    values: typeof users.$inferInsert,
    options: { emailVerified?: boolean } = {}
  ): Promise<RegisterWithInvitationResult> {
    if (!isPlausibleInvitationToken(token)) return { kind: 'invalid' };
    const tokenHash = hashInvitationToken(token);
    const organizationId = await this.invitationOrganizationId(tokenHash);
    if (organizationId === null) return { kind: 'invalid' };
    try {
      return await this.withOrganizationLocks([organizationId], async (tx) => {
        const invitation = await this.readInvitationByHash(tokenHash, tx, true);
        const decision = decideInvitationRegistration({
          invitation: invitation?.state ?? null,
          email: values.email,
        });
        if (!invitation || decision.kind === 'invalid') return { kind: 'invalid' as const };
        if (
          decision.kind === 'email_mismatch' ||
          (options.emailVerified === false && invitation.state.email !== null)
        ) {
          return { kind: 'email_mismatch' as const };
        }
        // Organization lock (held) first, then the address lock; see lockAddressAndCheckTaken.
        if (await lockAddressAndCheckTaken(tx, values.email)) {
          return { kind: 'email_taken' as const };
        }
        const [user] = await tx.insert(users).values(values).returning();
        await tx.insert(organizationMembers).values({
          organizationId,
          userId: user.id,
          role: decision.role,
          aiAllowed: false,
        });
        if (!(await this.consumeInvitation(tx, invitation.id, user.id))) {
          throw new InvitationNotPending();
        }
        return {
          kind: 'registered' as const,
          user,
          organizationId,
          role: decision.role,
        };
      });
    } catch (error) {
      if (error instanceof InvitationNotPending) return { kind: 'invalid' };
      // Another sign-up took the address between the check and the insert.
      const violation = postgresErrorOf(error);
      if (violation?.code === '23505' && /email/.test(violation.constraint ?? '')) {
        return { kind: 'email_taken' };
      }
      throw error;
    }
  }

  // ---- end X1d ----

  /**
   * The organization a new page belongs to: its team's, or for a team-less page its creator's.
   * Throws OrganizationRequiredError when neither gives one, so a page never lands in an
   * organization nobody chose.
   */
  private async organizationForNewPage(
    teamId: number | string | null | undefined,
    creatorUserId: number | undefined
  ): Promise<number> {
    if (teamId != null) {
      const organizationId = await this.getTeamOrganizationId(Number(teamId));
      if (organizationId === null) throw new Error('Team not found');
      return organizationId;
    }
    if (creatorUserId) {
      const organizationId = await this.getUserOrganizationId(creatorUserId);
      if (organizationId !== null) return organizationId;
    }
    throw new OrganizationRequiredError();
  }

  /**
   * Get all team IDs that a user belongs to, among the teams of the user's own organization
   * (issue #124 X1): a membership row in another organization's team never counts, so every
   * team-scoped check built on this stays inside the organization. A user in no organization
   * belongs to no team. Team membership is the team_members table and nothing else: a
   * directory (`members`) row names a person and grants no access.
   */
  async getUserTeamIds(userId: number): Promise<number[]> {
    const organizationId = await this.getUserOrganizationId(userId);
    if (organizationId === null) return [];

    const records = await this.db
      .select({ teamId: teamMembers.teamId })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .where(and(eq(teamMembers.userId, userId), eq(teams.organizationId, organizationId)));
    return records.map((r: { teamId: number }) => r.teamId);
  }

  /**
   * Get user's role in a specific team from the team_members table: 'owner' | 'admin' |
   * 'member', or null if not a member. A team outside the user's organization always gives null
   * (issue #124 X1). A directory (`members`) row is not a membership.
   */
  async getUserTeamRole(userId: number, teamId: number): Promise<TeamRole | null> {
    const organizationId = await this.getUserOrganizationId(userId);
    if (organizationId === null || (await this.getTeamOrganizationId(teamId)) !== organizationId) {
      return null;
    }

    const record = await this.db
      .select({ role: teamMembers.role })
      .from(teamMembers)
      .where(and(eq(teamMembers.userId, userId), eq(teamMembers.teamId, teamId)));
    return record.length > 0 ? normalizeTeamRole(record[0].role) : null;
  }

  /**
   * Add a user to a team with a specific role.
   */
  async addTeamMember(
    teamId: number,
    userId: number,
    role: TeamRole = 'member',
    invitedBy?: number
  ): Promise<TeamMember> {
    const result = await this.db
      .insert(teamMembers)
      .values({ teamId, userId, role, invitedBy: invitedBy ?? null })
      .onConflictDoUpdate({
        target: [teamMembers.teamId, teamMembers.userId],
        set: { role },
      })
      .returning();
    return result[0];
  }

  // ---- WP2: team members (team-membership-routes.ts) ----

  /**
   * The role rules for changing a team member's role. Pure: the caller reads the actor, the
   * target and the owner count inside the team lock and passes them in. They mirror
   * decideOrganizationRoleChange: only an owner grants or changes `owner`, an admin cannot change
   * another admin, nobody raises their own role, the last active owner stays. The actor is
   * checked first (a non-member and a plain member get the same answer, so nothing is revealed
   * about a team the caller is not in), then the target.
   */
  static decideTeamRoleChange(input: {
    actor: TeamMemberState | null;
    target: TeamMemberState | null;
    requested: TeamRole;
    /** Active owners of the team, the target included when it is one. */
    activeOwnerCount: number;
  }): TeamDecision {
    const { actor, target, requested } = input;
    if (!actor || !isTeamManager(actor.role)) return TEAM_MANAGER_REQUIRED;
    if (!target) return TEAM_MEMBER_NOT_FOUND;
    if ((target.role === 'owner' || requested === 'owner') && actor.role !== 'owner') {
      return refuseOrganization(403, 'Only a team owner can grant or change the owner role');
    }
    if (target.role === 'admin' && target.userId !== actor.userId && actor.role !== 'owner') {
      return refuseOrganization(403, 'Only a team owner can change an admin');
    }
    if (target.userId === actor.userId && TEAM_ROLE_RANK[requested] > TEAM_ROLE_RANK[target.role]) {
      return refuseOrganization(403, 'You cannot raise your own role');
    }
    if (requested === target.role) return { ok: true, write: false };
    if (target.role === 'owner' && lastActiveOwner(input.activeOwnerCount, target)) {
      return TEAM_LAST_OWNER_DEMOTION;
    }
    return { ok: true, write: true };
  }

  /**
   * The role rules for taking a member out of a team, same contract as decideTeamRoleChange.
   * `leaving` is a member removing their own row (DELETE .../memberships/me): any member may,
   * except the last active owner. Otherwise the actor must be an owner or admin; only an owner
   * removes an owner or another admin.
   */
  static decideTeamMemberRemoval(input: {
    actor: TeamMemberState | null;
    target: TeamMemberState | null;
    leaving: boolean;
    activeOwnerCount: number;
  }): TeamDecision {
    const { actor, target } = input;
    if (input.leaving) {
      if (!actor) return TEAM_MEMBER_NOT_FOUND;
      if (actor.role === 'owner' && lastActiveOwner(input.activeOwnerCount, actor)) {
        return TEAM_LAST_OWNER_REMOVAL;
      }
      return { ok: true, write: true };
    }
    if (!actor || !isTeamManager(actor.role)) return TEAM_MANAGER_REQUIRED;
    if (!target) return TEAM_MEMBER_NOT_FOUND;
    if (target.role === 'owner' && actor.role !== 'owner') {
      return refuseOrganization(403, 'Only an owner can remove another owner');
    }
    if (target.role === 'admin' && target.userId !== actor.userId && actor.role !== 'owner') {
      return refuseOrganization(403, 'Only an owner can remove an admin');
    }
    if (target.role === 'owner' && lastActiveOwner(input.activeOwnerCount, target)) {
      return TEAM_LAST_OWNER_REMOVAL;
    }
    return { ok: true, write: true };
  }

  /**
   * The role rule for admitting an account to a team: the actor must be an active owner or admin
   * of it. Pure, like the decisions above; the caller reads the actor inside the team lock.
   */
  static decideTeamAdmission(input: { actor: TeamMemberState | null }): TeamDecision {
    const { actor } = input;
    if (!actor || !isTeamManager(actor.role)) return TEAM_MANAGER_REQUIRED;
    return { ok: true, write: true };
  }

  /**
   * Runs fn in a transaction after taking pg_advisory_xact_lock(hashtextextended('team-members:' ||
   * teamId, 0)). Every change to team_members that depends on who else is in the team (roles,
   * removal, leaving, admission) goes through this. Same contract as withOrganizationLocks: every
   * read and write the decision depends on goes through the handle fn receives; a wait longer than
   * the lock timeout throws TeamBusyError.
   */
  async withTeamLock<T>(
    teamId: number,
    fn: (tx: OrganizationTx) => Promise<T>,
    options: { lockTimeoutMs?: number } = {}
  ): Promise<T> {
    const timeoutMs = options.lockTimeoutMs ?? TEAM_LOCK_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error('lockTimeoutMs must be a positive integer');
    }
    try {
      return await this.db.transaction(async (tx: OrganizationTx) => {
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${timeoutMs}ms'`));
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${'team-members:' + teamId}, 0))`
        );
        await tx.execute(sql`SET LOCAL lock_timeout = 0`);
        return fn(tx);
      });
    } catch (error) {
      if (postgresErrorOf(error)?.code === '55P03') throw new TeamBusyError();
      throw error;
    }
  }

  /**
   * Takes the team locks of `teamIds` (ascending id order) inside a transaction that is already
   * open, for a caller that holds an organization lock (removeOrganizationMember). The wait is
   * bounded like withTeamLock; a timeout surfaces as the caller's busy error.
   */
  private async lockTeamsInTransaction(tx: OrganizationTx, teamIds: number[]): Promise<void> {
    if (teamIds.length === 0) return;
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${TEAM_LOCK_TIMEOUT_MS}ms'`));
    for (const id of [...new Set(teamIds)].sort((a, b) => a - b)) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${'team-members:' + id}, 0))`
      );
    }
    await tx.execute(sql`SET LOCAL lock_timeout = 0`);
  }

  /**
   * The members of a team read through the lock's handle: only accounts that are also members of
   * the team's organization count, so a row left over from another organization is not a member.
   */
  private async readTeamRoles(
    executor: OrganizationExecutor,
    teamId: number,
    actorUserId: number,
    targetUserId: number
  ): Promise<{
    organizationId: number | null;
    actor: TeamMemberState | null;
    target: TeamMemberState | null;
    activeOwnerCount: number;
  }> {
    const [team] = await executor
      .select({ organizationId: teams.organizationId })
      .from(teams)
      .where(eq(teams.id, teamId))
      .limit(1);
    if (!team) return { organizationId: null, actor: null, target: null, activeOwnerCount: 0 };
    const rows = await executor
      .select({
        userId: teamMembers.userId,
        role: teamMembers.role,
        isActive: users.isActive,
      })
      .from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .innerJoin(
        organizationMembers,
        and(
          eq(organizationMembers.userId, teamMembers.userId),
          eq(organizationMembers.organizationId, team.organizationId)
        )
      )
      .where(eq(teamMembers.teamId, teamId));
    const states: TeamMemberState[] = rows.map((row: any) => ({
      userId: Number(row.userId),
      role: normalizeTeamRole(row.role),
      isActive: row.isActive === true,
    }));
    const find = (id: number) => states.find((state) => state.userId === id) ?? null;
    const actor = find(actorUserId);
    return {
      organizationId: Number(team.organizationId),
      actor: actor && actor.isActive ? actor : null,
      target: find(targetUserId),
      activeOwnerCount: states.filter((state) => state.role === 'owner' && state.isActive).length,
    };
  }

  /**
   * Changes one team member's role inside the team lock. The actor's role, the target's role and
   * the owner count are read after the lock is taken and the answer follows
   * decideTeamRoleChange. `demoted` says the new role is lower than the old one.
   */
  async changeTeamMemberRole(
    teamId: number,
    actorUserId: number,
    targetUserId: number,
    requested: TeamRole
  ): Promise<
    TeamMutationResult<{ teamId: number; userId: number; role: TeamRole; demoted: boolean }>
  > {
    return this.withTeamLock(teamId, async (tx) => {
      const state = await this.readTeamRoles(tx, teamId, actorUserId, targetUserId);
      const decision = DBStorage.decideTeamRoleChange({ ...state, requested });
      if (!decision.ok) return decision;
      const previous = state.target!.role;
      if (decision.write) {
        await tx
          .update(teamMembers)
          .set({ role: requested })
          .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, targetUserId)));
      }
      return {
        ok: true as const,
        value: {
          teamId,
          userId: targetUserId,
          role: requested,
          demoted: decision.write && TEAM_ROLE_RANK[requested] < TEAM_ROLE_RANK[previous],
        },
      };
    });
  }

  /**
   * Takes a member out of the team inside the team lock. `leaving` is the caller removing their
   * own row; the target is then the actor. Decided by decideTeamMemberRemoval.
   */
  async removeTeamMember(
    teamId: number,
    actorUserId: number,
    targetUserId: number,
    options: { leaving?: boolean } = {}
  ): Promise<TeamMutationResult<{ userId: number }>> {
    const leaving = options.leaving === true;
    const subjectUserId = leaving ? actorUserId : targetUserId;
    return this.withTeamLock(teamId, async (tx) => {
      const state = await this.readTeamRoles(tx, teamId, actorUserId, subjectUserId);
      const decision = DBStorage.decideTeamMemberRemoval({ ...state, leaving });
      if (!decision.ok) return decision;
      await tx
        .delete(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, subjectUserId)));
      return { ok: true as const, value: { userId: subjectUserId } };
    });
  }

  /**
   * Admits an existing account of the team's own organization as a plain member, inside the team
   * lock. An unknown account and an account of another organization get the same refusal.
   */
  async admitTeamMember(
    teamId: number,
    actorUserId: number,
    email: string
  ): Promise<
    TeamMutationResult<{
      created: boolean;
      membership: { teamId: number; userId: number; role: TeamRole };
    }>
  > {
    return this.withTeamLock(teamId, async (tx) => {
      const state = await this.readTeamRoles(tx, teamId, actorUserId, actorUserId);
      const decision = DBStorage.decideTeamAdmission({ actor: state.actor });
      if (!decision.ok) return decision;
      if (!email) return refuseOrganization(400, 'Existing user email is required');
      const notFound = refuseOrganization(404, 'Registered user not found');
      const [account] = await tx
        .select({ id: users.id, isActive: users.isActive })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      // A deactivated account is answered like an unknown one.
      if (!account || account.isActive !== true) return notFound;
      // The row is read FOR SHARE and held until this transaction ends: a removal of the account
      // from the organization (removeOrganizationMember deletes this row) waits for the admission
      // and then deletes the new membership with the rest, or has already finished and the row
      // is gone. Lock order: this transaction takes the team lock, then this row lock; a removal
      // takes the organization lock, the target's team locks (ascending), then deletes this row.
      // After this read the admission asks for nothing the removal holds, so they cannot wait on
      // each other in a circle.
      const [membership] = await tx
        .select({ organizationId: organizationMembers.organizationId })
        .from(organizationMembers)
        .where(eq(organizationMembers.userId, account.id))
        .limit(1)
        .for('share');
      if (!membership || Number(membership.organizationId) !== state.organizationId) {
        return notFound;
      }
      const [existing] = await tx
        .select({ teamId: teamMembers.teamId, userId: teamMembers.userId, role: teamMembers.role })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, account.id)))
        .limit(1);
      if (existing) {
        const membership = { ...existing, role: normalizeTeamRole(existing.role) };
        return { ok: true as const, value: { created: false, membership } };
      }
      const [created] = await tx
        .insert(teamMembers)
        .values({ teamId, userId: account.id, role: 'member', invitedBy: actorUserId })
        .returning({
          teamId: teamMembers.teamId,
          userId: teamMembers.userId,
          role: teamMembers.role,
        });
      return {
        ok: true as const,
        value: { created: true, membership: { ...created, role: normalizeTeamRole(created.role) } },
      };
    });
  }

  /**
   * Turns the team's "members can edit team pages" setting on or off, inside the team lock. The
   * actor's role is read after the lock is taken, through the lock's handle: only an active owner
   * or admin of the team (a member of the team's own organization) may, anyone else, a team that
   * does not exist included, gets the same refusal. `changed` says the value differs from the
   * stored one (nothing is written otherwise); `memberIds` are the team's members, whose open
   * realtime sessions must re-check their page access after a change.
   */
  async setTeamMembersCanEdit(
    teamId: number,
    actorUserId: number,
    value: boolean,
    options: { lockTimeoutMs?: number } = {}
  ): Promise<TeamMutationResult<{ team: Team; changed: boolean; memberIds: number[] }>> {
    return this.withTeamLock(
      teamId,
      async (tx) => {
        const state = await this.readTeamRoles(tx, teamId, actorUserId, actorUserId);
        const decision = DBStorage.decideTeamAdmission({ actor: state.actor });
        if (!decision.ok) return decision;
        const [current] = await tx.select().from(teams).where(eq(teams.id, teamId)).limit(1);
        if (!current) return TEAM_MANAGER_REQUIRED;
        const changed = current.membersCanEdit !== value;
        const [team] = changed
          ? await tx
              .update(teams)
              .set({ membersCanEdit: value, updatedAt: new Date() })
              .where(eq(teams.id, teamId))
              .returning()
          : [current];
        const members = await tx
          .select({ userId: teamMembers.userId })
          .from(teamMembers)
          .where(eq(teamMembers.teamId, teamId));
        return {
          ok: true as const,
          value: {
            team,
            changed,
            memberIds: members.map((row: { userId: number }) => Number(row.userId)),
          },
        };
      },
      options
    );
  }

  /**
   * The members of a team, highest role first, then by name. Only accounts that are also members
   * of the team's organization are listed.
   */
  async listTeamMembers(teamId: number): Promise<
    Array<{
      userId: number;
      name: string;
      email: string;
      role: TeamRole;
      isActive: boolean;
      joinedAt: Date;
    }>
  > {
    const rows = await this.db
      .select({
        userId: teamMembers.userId,
        name: users.name,
        email: users.email,
        role: teamMembers.role,
        isActive: users.isActive,
        joinedAt: teamMembers.joinedAt,
      })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .innerJoin(
        organizationMembers,
        and(
          eq(organizationMembers.userId, teamMembers.userId),
          eq(organizationMembers.organizationId, teams.organizationId)
        )
      )
      .where(eq(teamMembers.teamId, teamId));
    return rows
      .map((row: any) => ({
        userId: Number(row.userId),
        name: row.name,
        email: row.email,
        role: normalizeTeamRole(row.role),
        isActive: row.isActive === true,
        joinedAt: row.joinedAt,
      }))
      .sort(
        (
          a: { userId: number; name: string; role: TeamRole },
          b: { userId: number; name: string; role: TeamRole }
        ) =>
          TEAM_ROLE_RANK[b.role] - TEAM_ROLE_RANK[a.role] ||
          a.name.localeCompare(b.name) ||
          a.userId - b.userId
      );
  }

  /**
   * Active members of the team's organization who are not in the team, for the "add member"
   * picker. `query` matches a part of the name or the email (case-insensitive) and must be at
   * least TEAM_CANDIDATE_MIN_QUERY_LENGTH characters once trimmed, else nothing is returned and
   * nothing is read. At most TEAM_CANDIDATE_LIMIT rows, by name; `more` says there were further
   * matches. Name and email only.
   */
  async listTeamMemberCandidates(
    teamId: number,
    query: string
  ): Promise<{ candidates: Array<{ name: string; email: string }>; more: boolean }> {
    const trimmed = query.trim();
    if ([...trimmed].length < TEAM_CANDIDATE_MIN_QUERY_LENGTH) {
      return { candidates: [], more: false };
    }
    const needle = trimmed.replace(/[\\%_]/g, (character) => `\\${character}`);
    const result = await this.db.execute(sql`
      SELECT u.name, u.email
      FROM teams t
      JOIN organization_members om ON om.organization_id = t.organization_id
      JOIN users u ON u.id = om.user_id
      WHERE t.id = ${teamId}
        AND u.is_active = true
        AND NOT EXISTS (
          SELECT 1 FROM team_members tm WHERE tm.team_id = t.id AND tm.user_id = u.id
        )
        AND (u.name ILIKE ${'%' + needle + '%'} OR u.email ILIKE ${'%' + needle + '%'})
      ORDER BY u.name, u.id
      LIMIT ${TEAM_CANDIDATE_LIMIT + 1}
    `);
    const rows = (result.rows as any[]).map((row) => ({
      name: String(row.name),
      email: String(row.email),
    }));
    return {
      candidates: rows.slice(0, TEAM_CANDIDATE_LIMIT),
      more: rows.length > TEAM_CANDIDATE_LIMIT,
    };
  }

  async getMembers(teamId?: number): Promise<Member[]> {
    const query = this.db.select().from(members);
    const conditions = [eq(members.isActive, true)];
    if (teamId) {
      conditions.push(eq(members.teamId, teamId));
    }
    return query.where(and(...conditions));
  }

  async getMember(id: number): Promise<Member | undefined> {
    const result = await this.db.select().from(members).where(eq(members.id, id));
    return result[0];
  }

  async getMemberByEmail(email: string): Promise<Member | undefined> {
    const result = await this.db.select().from(members).where(eq(members.email, email));
    return result[0];
  }

  async createMember(member: InsertMember): Promise<Member> {
    const result = await this.db.insert(members).values(member).returning();
    return result[0];
  }

  async updateMember(id: number, member: UpdateMember): Promise<Member | undefined> {
    const result = await this.db.update(members).set(member).where(eq(members.id, id)).returning();
    return result[0];
  }

  async deleteMember(id: number): Promise<boolean> {
    const result = await this.db.delete(members).where(eq(members.id, id)).returning();
    return result.length > 0;
  }

  async getTeamProgressStats(teamId: string): Promise<any[]> {
    return [];
  }

  async getMemberProgressStats(memberId: number): Promise<any | undefined> {
    return undefined;
  }

  async updateProgressStats(
    teamId: string,
    memberId: number | null,
    type: 'page' | 'comment' | 'task'
  ): Promise<void> {}

  async getDashboardOverview(teamIds: number[]): Promise<any> {
    if (teamIds.length === 0) {
      return {
        totalPages: 0,
        totalComments: 0,
        totalMembers: 0,
        totalTasks: 0,
        activeTeams: 0,
        recentActivity: [],
        teamStats: [],
      };
    }

    const teamIdStrings = teamIds.map(String);
    const [pageCountResult, commentCountResult, memberCountResult, taskCountResult, teamRecords] =
      await Promise.all([
        this.db
          .select({ count: sql`count(*)` })
          .from(wikiPages)
          .where(inArray(wikiPages.teamId, teamIds)),
        this.db
          .select({ count: sql`count(*)` })
          .from(comments)
          .innerJoin(wikiPages, eq(comments.pageId, wikiPages.id))
          .where(inArray(wikiPages.teamId, teamIds)),
        this.db
          .select({ count: sql`count(*)` })
          .from(members)
          .where(inArray(members.teamId, teamIds)),
        this.db
          .select({ count: sql`count(*)` })
          .from(tasks)
          .where(inArray(tasks.teamId, teamIdStrings)),
        this.db
          .select({ id: teams.id, name: teams.name, displayName: teams.displayName })
          .from(teams)
          .where(inArray(teams.id, teamIds)),
      ]);

    const teamStats = await Promise.all(
      teamRecords.map(async (team: { id: number; name: string; displayName: string }) => {
        const [pagesResult, commentsResult, tasksResult] = await Promise.all([
          this.db
            .select({ count: sql`count(*)` })
            .from(wikiPages)
            .where(and(eq(wikiPages.teamId, team.id), isNull(wikiPages.deletedAt))),
          this.db
            .select({ count: sql`count(*)` })
            .from(comments)
            .innerJoin(wikiPages, eq(comments.pageId, wikiPages.id))
            .where(and(eq(wikiPages.teamId, team.id), isNull(wikiPages.deletedAt))),
          this.db
            .select({ count: sql`count(*)` })
            .from(tasks)
            .where(eq(tasks.teamId, String(team.id))),
        ]);
        return {
          teamId: team.id,
          name: team.displayName || team.name,
          pages: Number(pagesResult[0].count),
          comments: Number(commentsResult[0].count),
          tasks: Number(tasksResult[0].count),
        };
      })
    );

    return {
      totalPages: Number(pageCountResult[0].count),
      totalComments: Number(commentCountResult[0].count),
      totalMembers: Number(memberCountResult[0].count),
      totalTasks: Number(taskCountResult[0].count),
      activeTeams: teamRecords.length,
      recentActivity: [],
      teamStats,
    };
  }

  async getTasks(teamId?: string, status?: string): Promise<Task[]> {
    const conditions = [];
    if (teamId) conditions.push(eq(tasks.teamId, teamId));
    if (status) conditions.push(eq(tasks.status, status));
    const query = this.db.select().from(tasks);
    if (conditions.length > 0) {
      query.where(and(...conditions));
    }
    return query.orderBy(desc(tasks.createdAt));
  }

  async getTask(id: number): Promise<Task | undefined> {
    const result = await this.db.select().from(tasks).where(eq(tasks.id, id));
    return result[0];
  }

  async createTask(task: InsertTask): Promise<Task> {
    const result = await this.db.insert(tasks).values(task).returning();
    return result[0];
  }

  async updateTask(id: number, task: UpdateTask): Promise<Task | undefined> {
    const result = await this.db.update(tasks).set(task).where(eq(tasks.id, id)).returning();
    return result[0];
  }

  async deleteTask(id: number): Promise<boolean> {
    const result = await this.db.delete(tasks).where(eq(tasks.id, id)).returning();
    return result.length > 0;
  }

  async updateTaskProgress(id: number, progress: number): Promise<Task | undefined> {
    const result = await this.db
      .update(tasks)
      .set({ progress, updatedAt: new Date() })
      .where(eq(tasks.id, id))
      .returning();
    return result[0];
  }

  // Notifications are addressed to accounts (users.id) and belong to the organization they were
  // created in (WP0a). Every method below filters on both the account and the organization, so a
  // row of another organization is never listed, counted, opened, changed or deleted, and there is
  // no unfiltered path.

  async getNotifications(userId: number, organizationId: number): Promise<Notification[]> {
    return this.db
      .select()
      .from(notifications)
      .where(this.notificationScope(userId, organizationId))
      .orderBy(desc(notifications.createdAt), desc(notifications.id));
  }

  /** The notification when it is addressed to the account in this organization, else undefined. */
  async getNotificationForUser(
    id: number,
    userId: number,
    organizationId: number
  ): Promise<Notification | undefined> {
    const result = await this.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.id, id), this.notificationScope(userId, organizationId)));
    return result[0];
  }

  async createNotification(notification: InsertNotification): Promise<Notification> {
    const result = await this.db.insert(notifications).values(notification).returning();
    return result[0];
  }

  async updateNotification(
    id: number,
    changes: UpdateNotification,
    userId: number,
    organizationId: number
  ): Promise<Notification | undefined> {
    const result = await this.db
      .update(notifications)
      .set(changes)
      .where(and(eq(notifications.id, id), this.notificationScope(userId, organizationId)))
      .returning();
    return result[0];
  }

  async deleteNotification(id: number, userId: number, organizationId: number): Promise<boolean> {
    const result = await this.db
      .delete(notifications)
      .where(and(eq(notifications.id, id), this.notificationScope(userId, organizationId)))
      .returning();
    return result.length > 0;
  }

  async markNotificationAsRead(
    id: number,
    userId: number,
    organizationId: number
  ): Promise<Notification | undefined> {
    const result = await this.db
      .update(notifications)
      .set({ isRead: true })
      .where(and(eq(notifications.id, id), this.notificationScope(userId, organizationId)))
      .returning();
    return result[0];
  }

  async markAllNotificationsAsRead(userId: number, organizationId: number): Promise<void> {
    await this.db
      .update(notifications)
      .set({ isRead: true })
      .where(this.notificationScope(userId, organizationId));
  }

  async getUnreadNotificationCount(userId: number, organizationId: number): Promise<number> {
    const result = await this.db
      .select({ count: sql`count(*)` })
      .from(notifications)
      .where(and(this.notificationScope(userId, organizationId), eq(notifications.isRead, false)));
    return Number(result[0].count);
  }

  /** The rows of one account in one organization: the only filter the methods above use. */
  private notificationScope(userId: number, organizationId: number) {
    return and(
      eq(notifications.recipientUserId, userId),
      eq(notifications.organizationId, organizationId)
    );
  }

  /**
   * The organization a notification for this account would belong to: the organization of an
   * active account, else null (unknown, deactivated, or without an organization).
   */
  async getNotificationRecipientOrganizationId(userId: number): Promise<number | null> {
    const [row] = await this.db
      .select({ organizationId: organizationMembers.organizationId })
      .from(users)
      .innerJoin(organizationMembers, eq(organizationMembers.userId, users.id))
      .where(and(eq(users.id, userId), eq(users.isActive, true)))
      .limit(1);
    return row ? Number(row.organizationId) : null;
  }

  async getTemplateCategories(): Promise<TemplateCategory[]> {
    return this.db.select().from(templateCategories).orderBy(asc(templateCategories.order));
  }

  async getTemplateCategory(id: number): Promise<TemplateCategory | undefined> {
    const result = await this.db
      .select()
      .from(templateCategories)
      .where(eq(templateCategories.id, id));
    return result[0];
  }

  async createTemplateCategory(category: InsertTemplateCategory): Promise<TemplateCategory> {
    const result = await this.db.insert(templateCategories).values(category).returning();
    return result[0];
  }

  async updateTemplateCategory(
    id: number,
    category: UpdateTemplateCategory
  ): Promise<TemplateCategory | undefined> {
    const result = await this.db
      .update(templateCategories)
      .set(category)
      .where(eq(templateCategories.id, id))
      .returning();
    return result[0];
  }

  async deleteTemplateCategory(id: number): Promise<boolean> {
    const result = await this.db
      .delete(templateCategories)
      .where(eq(templateCategories.id, id))
      .returning();
    return result.length > 0;
  }

  // Templates belong to an organization (issue #124 X1b): every read and write below is bound
  // to the caller's organization in its WHERE clause, so a template of another organization is
  // indistinguishable from an unknown id.

  async getTemplates(organizationId: number, categoryId?: number): Promise<Template[]> {
    const conditions = [eq(templates.organizationId, organizationId)];
    if (categoryId) {
      conditions.push(eq(templates.categoryId, categoryId));
    }
    return this.db
      .select()
      .from(templates)
      .where(and(...conditions))
      .orderBy(desc(templates.usageCount));
  }

  async getTemplate(id: number, organizationId: number): Promise<Template | undefined> {
    const result = await this.db
      .select()
      .from(templates)
      .where(and(eq(templates.id, id), eq(templates.organizationId, organizationId)));
    return result[0];
  }

  async createTemplate(template: InsertTemplate, organizationId: number): Promise<Template> {
    const result = await this.db
      .insert(templates)
      .values({ ...template, organizationId })
      .returning();
    return result[0];
  }

  async updateTemplate(
    id: number,
    template: UpdateTemplate,
    organizationId: number
  ): Promise<Template | undefined> {
    // A template never changes organization, whatever the caller passes.
    const { organizationId: _ignored, ...changes } = template as UpdateTemplate & {
      organizationId?: number;
    };
    const result = await this.db
      .update(templates)
      .set(changes)
      .where(and(eq(templates.id, id), eq(templates.organizationId, organizationId)))
      .returning();
    return result[0];
  }

  async deleteTemplate(id: number, organizationId: number): Promise<boolean> {
    const result = await this.db
      .delete(templates)
      .where(and(eq(templates.id, id), eq(templates.organizationId, organizationId)))
      .returning();
    return result.length > 0;
  }

  async incrementTemplateUsage(id: number, organizationId: number): Promise<boolean> {
    const result = await this.db
      .update(templates)
      .set({ usageCount: sql`${templates.usageCount} + 1` })
      .where(and(eq(templates.id, id), eq(templates.organizationId, organizationId)))
      .returning();
    return result.length > 0;
  }

  // ==================== Saved Views ====================

  async getSavedViews(params: {
    teamId?: number;
    createdBy?: number;
    entityType?: string;
    isPublic?: boolean;
  }): Promise<SavedView[]> {
    const conditions = [];

    if (params.teamId) {
      conditions.push(eq(savedViews.teamId, params.teamId));
    }
    if (params.createdBy) {
      conditions.push(eq(savedViews.createdBy, params.createdBy));
    }
    if (params.entityType) {
      conditions.push(eq(savedViews.entityType, params.entityType));
    }
    if (params.isPublic !== undefined) {
      conditions.push(eq(savedViews.isPublic, params.isPublic));
    }

    const query = this.db.select().from(savedViews).orderBy(desc(savedViews.updatedAt));

    if (conditions.length > 0) {
      query.where(and(...conditions));
    }

    return await query;
  }

  async getSavedView(id: number): Promise<SavedView | undefined> {
    const result = await this.db.select().from(savedViews).where(eq(savedViews.id, id));
    return result[0];
  }

  async createSavedView(view: InsertSavedView): Promise<SavedView> {
    const result = await this.db.insert(savedViews).values(view).returning();
    return result[0];
  }

  async updateSavedView(id: number, view: UpdateSavedView): Promise<SavedView | undefined> {
    const result = await this.db
      .update(savedViews)
      .set({ ...view, updatedAt: sql`NOW()` })
      .where(eq(savedViews.id, id))
      .returning();
    return result[0];
  }

  async deleteSavedView(id: number): Promise<boolean> {
    const result = await this.db.delete(savedViews).where(eq(savedViews.id, id)).returning();
    return result.length > 0;
  }

  async setDefaultView(id: number, teamId: number, entityType: string): Promise<void> {
    // Unset any existing default for this team and entity type
    await this.db
      .update(savedViews)
      .set({ isDefault: false })
      .where(and(eq(savedViews.teamId, teamId), eq(savedViews.entityType, entityType)));

    // Set this view as default
    await this.db.update(savedViews).set({ isDefault: true }).where(eq(savedViews.id, id));
  }

  // ==================== Workflow Methods ====================

  async getWorkflows(teamId?: number): Promise<Workflow[]> {
    if (teamId) {
      return await this.db
        .select()
        .from(workflows)
        .where(eq(workflows.teamId, teamId))
        .orderBy(desc(workflows.createdAt));
    }
    return await this.db.select().from(workflows).orderBy(desc(workflows.createdAt));
  }

  async getWorkflow(id: number): Promise<Workflow | undefined> {
    const result = await this.db.select().from(workflows).where(eq(workflows.id, id));
    return result[0];
  }

  async getActiveWorkflowsByTrigger(
    triggerType: TriggerType,
    teamId?: number | string | null
  ): Promise<Workflow[]> {
    // Workflows belong to a team (#124 X1b): an event with no valid team has none to fire, and
    // there is never an unfiltered query.
    const team = typeof teamId === 'string' && /^\d+$/.test(teamId) ? Number(teamId) : teamId;
    if (typeof team !== 'number' || !Number.isSafeInteger(team) || team <= 0) return [];

    const allWorkflows = await this.db
      .select()
      .from(workflows)
      .where(and(eq(workflows.isActive, true), eq(workflows.teamId, team)));

    // Filter by trigger type (since JSONB query is complex, filter in memory)
    return allWorkflows.filter((w: Workflow) => {
      const trigger = w.trigger as any;
      return trigger?.type === triggerType;
    });
  }

  async createWorkflow(workflow: InsertWorkflow): Promise<Workflow> {
    const result = await this.db.insert(workflows).values(workflow).returning();
    return result[0];
  }

  async updateWorkflow(id: number, workflow: UpdateWorkflow): Promise<Workflow | undefined> {
    const result = await this.db
      .update(workflows)
      .set({ ...workflow, updatedAt: sql`NOW()` })
      .where(eq(workflows.id, id))
      .returning();
    return result[0];
  }

  async deleteWorkflow(id: number): Promise<boolean> {
    const result = await this.db.delete(workflows).where(eq(workflows.id, id)).returning();
    return result.length > 0;
  }

  async toggleWorkflow(id: number, isActive: boolean): Promise<Workflow | undefined> {
    const result = await this.db
      .update(workflows)
      .set({ isActive, updatedAt: sql`NOW()` })
      .where(eq(workflows.id, id))
      .returning();
    return result[0];
  }

  // Workflow Runs
  async createWorkflowRun(run: {
    workflowId: number;
    status: string;
    triggerData: any;
  }): Promise<number> {
    const result = await this.db.insert(workflowRuns).values(run).returning();
    return result[0].id;
  }

  async getWorkflowRun(id: number): Promise<WorkflowRun> {
    const result = await this.db.select().from(workflowRuns).where(eq(workflowRuns.id, id));
    return result[0];
  }

  async updateWorkflowRun(
    id: number,
    update: {
      status?: string;
      results?: any;
      error?: string;
      completedAt?: Date;
    }
  ): Promise<WorkflowRun | undefined> {
    const result = await this.db
      .update(workflowRuns)
      .set(update)
      .where(eq(workflowRuns.id, id))
      .returning();
    return result[0];
  }

  async getWorkflowRuns(workflowId: number, limit = 50): Promise<WorkflowRun[]> {
    return await this.db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.workflowId, workflowId))
      .orderBy(desc(workflowRuns.startedAt))
      .limit(limit);
  }

  // ==================== Page Permissions ====================

  /**
   * Check if a user has the required permission level for a page
   * Permission hierarchy: owner > editor > commenter > viewer
   */
  async checkPagePermission(
    userId: number | undefined,
    pageId: number,
    requiredPermission: PermissionLevel
  ): Promise<boolean> {
    // Define permission hierarchy
    const permissionLevels: Record<PermissionLevel, number> = {
      viewer: 1,
      commenter: 2,
      editor: 3,
      owner: 4,
    };

    const requiredLevel = permissionLevels[requiredPermission];

    // Get the page to check author (implicit owner)
    const page = await this.db.select().from(wikiPages).where(eq(wikiPages.id, pageId));

    // Get all permissions for this page
    const permissions = await this.db
      .select()
      .from(pagePermissions)
      .where(eq(pagePermissions.pageId, pageId));

    // An unknown page has nothing to protect: the route answers 404 for it.
    if (page.length === 0) {
      return true;
    }
    const pageTeamId = page[0].teamId ? Number(page[0].teamId) : null;

    // Check public permissions first: a page shared publicly reads for anyone. A public grant
    // carries viewer or commenter at most: a stored editor or owner is honoured as viewer (the
    // same rule as `readableBy` and `getReadableOrganizationMembers`: the strongest honoured level
    // over all public rows, see strongestPublicLevel).
    const publicLevel = strongestPublicLevel(
      permissions.filter((p: PagePermission) => p.entityType === 'public')
    );
    if (publicLevel !== null && permissionLevels[publicLevel] >= requiredLevel) {
      return true;
    }

    // If no user ID, only public access is allowed
    if (!userId) {
      return false;
    }

    // Everything else needs a member of the page's organization (issue #124 X1): no grant,
    // authorship or team membership reaches across organizations.
    const userOrganizationId = await this.getUserOrganizationId(userId);
    if (userOrganizationId === null || userOrganizationId !== Number(page[0].organizationId)) {
      return false;
    }

    // Pages without a teamId and without explicit permissions are legacy open pages, open to the
    // signed-in members of their organization. Team pages without explicit permissions follow
    // the team rules below, like any team page.
    if (permissions.length === 0 && pageTeamId === null) {
      return true;
    }

    const userTeamIds = await this.getUserTeamIds(userId);
    const isPageTeamMember = pageTeamId !== null && userTeamIds.includes(pageTeamId);

    // Current members of the page's team can read it
    if (isPageTeamMember && requiredLevel <= permissionLevels.viewer) {
      return true;
    }

    // and, while the team's "members can edit team pages" setting is on, comment and edit. The
    // setting gives editor at most: owner rights (permissions, delete, moving the page to
    // another team) come from a grant or from the team's owner and admin roles only.
    if (
      isPageTeamMember &&
      requiredLevel <= permissionLevels.editor &&
      (await this.teamMembersCanEdit(pageTeamId!))
    ) {
      return true;
    }

    // Current team owners and admins manage every page of their team, so a page never ends up
    // unmanageable when its own owner leaves the team
    if (isPageTeamMember && (await this.isTeamManager(userId, pageTeamId!))) {
      return true;
    }

    // On a team page, authorship and user-specific permissions only count while the user is a
    // member of that team, so removing a member revokes them without deleting any rows
    if (pageTeamId === null || isPageTeamMember) {
      // A page with no recorded creator (older pages) is owned by the account whose email is its
      // author text. On a page with a recorded creator the author text decides nothing: access
      // comes from grants and team roles only.
      if (page.length > 0 && page[0].createdByUserId == null) {
        const user = await this.db.select().from(users).where(eq(users.id, userId));
        if (user.length > 0 && page[0].author === user[0].email) {
          return true;
        }
      }

      // Check user-specific permissions
      const userPermission = permissions.find(
        (p: PagePermission) => p.entityType === 'user' && p.entityId === userId
      );
      if (
        userPermission &&
        permissionLevels[userPermission.permission as PermissionLevel] >= requiredLevel
      ) {
        return true;
      }
    }

    // Check team permissions (if user belongs to a team)
    if (userTeamIds.length > 0) {
      const teamPermission = permissions.find(
        (p: PagePermission) =>
          p.entityType === 'team' && p.entityId !== null && userTeamIds.includes(p.entityId)
      );
      if (
        teamPermission &&
        permissionLevels[teamPermission.permission as PermissionLevel] >= requiredLevel
      ) {
        return true;
      }
    }

    return false;
  }

  /**
   * Whether the user may edit the page: `checkPagePermission(…, 'editor')`, named so that the
   * realtime `/yjs` channel uses the rule the REST write routes apply. Only `/yjs` calls this.
   * `GET /api/pages/:id/access` and the REST write middleware call `checkPagePermission`
   * directly, so they give the same answer by construction. `userId` is undefined for a
   * signed-out caller, who edits nothing.
   */
  async canEditPage(userId: number | undefined, pageId: number): Promise<boolean> {
    return this.checkPagePermission(userId, pageId, 'editor');
  }

  /**
   * Whether a grant on the page may name this grantee (issue #124 X1): a user or team of the
   * page's own organization; a user must be active, and on a team page a member of that team. Public grants name nobody; other entity types are left to the
   * permission's own validation.
   */
  async isGranteeInPageOrganization(
    pageId: number,
    entityType: unknown,
    entityId: unknown
  ): Promise<boolean> {
    if (entityType !== 'user' && entityType !== 'team') return true;
    const [page] = await this.db
      .select({ organizationId: wikiPages.organizationId, teamId: wikiPages.teamId })
      .from(wikiPages)
      .where(eq(wikiPages.id, pageId));
    const id = Number(entityId);
    if (!page || !Number.isInteger(id) || id <= 0) return false;
    if (entityType === 'user') {
      // A deactivated account is not granted anything, and on a team page only a member of the
      // team holds what a user grant gives
      const [account] = await this.db
        .select({ isActive: users.isActive })
        .from(users)
        .where(eq(users.id, id));
      if (account?.isActive !== true) return false;
      if (page.teamId) {
        const [membership] = await this.db
          .select({ id: teamMembers.id })
          .from(teamMembers)
          .where(and(eq(teamMembers.teamId, Number(page.teamId)), eq(teamMembers.userId, id)));
        if (!membership) return false;
      }
    }
    const granteeOrganizationId =
      entityType === 'user'
        ? await this.getUserOrganizationId(id)
        : await this.getTeamOrganizationId(id);
    return granteeOrganizationId !== null && granteeOrganizationId === Number(page.organizationId);
  }

  /**
   * Get all permissions for a page
   */
  async getPagePermissions(pageId: number): Promise<PagePermission[]> {
    return await this.db.select().from(pagePermissions).where(eq(pagePermissions.pageId, pageId));
  }

  /**
   * The caller's own level on a page: the highest of owner, editor, commenter and viewer that
   * `checkPagePermission` grants, or null for no read access and for an unknown page. Public
   * grants count at the level they are honoured as.
   */
  async getPageLevel(userId: number | undefined, pageId: number): Promise<PermissionLevel | null> {
    const [page] = await this.db
      .select({ id: wikiPages.id })
      .from(wikiPages)
      .where(eq(wikiPages.id, pageId));
    if (!page) return null;
    if (!(await this.checkPagePermission(userId, pageId, 'viewer'))) return null;
    for (const level of ['owner', 'editor', 'commenter'] as const) {
      if (await this.checkPagePermission(userId, pageId, level)) return level;
    }
    return 'viewer';
  }

  /**
   * Who has access to a page, by name, for the sharing dialog. Only people and teams of the
   * page's own organization are named; a grant to an account or team of another organization is
   * left out. `forManager` (the caller holds owner) adds the row ids, the entity ids and emails
   * the dialog needs to change or remove a grant, and lists grants to accounts that are no longer
   * active members (unnamed, so they can be removed). Other callers get names, levels and
   * `isYou`, never an id or an email. A public grant reads at the level it is honoured as.
   * Reads only, on the pool; null for an unknown or deleted page.
   */
  async getPageSharing(
    pageId: number,
    callerId: number,
    forManager: boolean
  ): Promise<PageSharingView | null> {
    const [page] = await this.db
      .select({
        organizationId: wikiPages.organizationId,
        teamId: wikiPages.teamId,
      })
      .from(wikiPages)
      .where(and(eq(wikiPages.id, pageId), isNull(wikiPages.deletedAt)));
    if (!page) return null;
    const organizationId = Number(page.organizationId);

    const grants: PagePermission[] = await this.db
      .select()
      .from(pagePermissions)
      .where(eq(pagePermissions.pageId, pageId))
      .orderBy(asc(pagePermissions.id));

    const userIds = grants
      .filter((grant) => grant.entityType === 'user' && grant.entityId !== null)
      .map((grant) => Number(grant.entityId));
    const teamIds = [
      ...grants
        .filter((grant) => grant.entityType === 'team' && grant.entityId !== null)
        .map((grant) => Number(grant.entityId)),
      ...(page.teamId ? [Number(page.teamId)] : []),
    ];

    const people = new Map<
      number,
      { name: string; email: string; isActive: boolean; organizationId: number | null }
    >();
    if (userIds.length > 0) {
      const rows = await this.db
        .select({
          id: users.id,
          name: users.name,
          email: users.email,
          isActive: users.isActive,
          organizationId: organizationMembers.organizationId,
        })
        .from(users)
        .leftJoin(organizationMembers, eq(organizationMembers.userId, users.id))
        .where(inArray(users.id, [...new Set(userIds)]));
      for (const row of rows) {
        people.set(Number(row.id), {
          name: String(row.name),
          email: String(row.email),
          isActive: row.isActive === true,
          organizationId: row.organizationId === null ? null : Number(row.organizationId),
        });
      }
    }
    const teamNames = new Map<number, { name: string; organizationId: number }>();
    if (teamIds.length > 0) {
      const rows = await this.db
        .select({ id: teams.id, name: teams.displayName, organizationId: teams.organizationId })
        .from(teams)
        .where(inArray(teams.id, [...new Set(teamIds)]));
      for (const row of rows) {
        teamNames.set(Number(row.id), {
          name: String(row.name),
          organizationId: Number(row.organizationId),
        });
      }
    }

    // On a team page a person who is not in the team holds nothing from a user grant
    const inPageTeam = new Set<number>();
    if (page.teamId && userIds.length > 0) {
      const rows = await this.db
        .select({ userId: teamMembers.userId })
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.teamId, Number(page.teamId)),
            inArray(teamMembers.userId, [...new Set(userIds)])
          )
        );
      for (const row of rows) inPageTeam.add(Number(row.userId));
    }

    const entries: PageSharingView['entries'] = [];
    for (const grant of grants) {
      if (grant.entityType !== 'user' && grant.entityType !== 'team') continue;
      if (!isPermissionLevel(grant.permission) || grant.entityId === null) continue;
      const entityId = Number(grant.entityId);
      if (grant.entityType === 'user') {
        const person = people.get(entityId);
        // Another organization's account is not named here: nothing it holds reaches this page
        if (person && person.organizationId !== null && person.organizationId !== organizationId) {
          continue;
        }
        if (person && person.organizationId === organizationId && person.isActive) {
          // On a team page a person outside the team holds nothing from a user grant: owners see
          // the grant marked, other readers are not shown it
          if (page.teamId && !inPageTeam.has(entityId) && !forManager) continue;
          entries.push({
            entityType: 'user',
            name: person.name,
            permission: grant.permission,
            isYou: entityId === callerId,
            ...(forManager && { grantId: grant.id, entityId, email: person.email }),
            ...(forManager && page.teamId && !inPageTeam.has(entityId) && { noEffect: true }),
          });
        } else if (forManager) {
          entries.push({
            entityType: 'user',
            name: null,
            permission: grant.permission,
            isYou: false,
            former: true,
            grantId: grant.id,
          });
        }
      } else {
        const team = teamNames.get(entityId);
        if (team && team.organizationId !== organizationId) continue;
        if (team) {
          entries.push({
            entityType: 'team',
            name: team.name,
            permission: grant.permission,
            isYou: false,
            ...(forManager && { grantId: grant.id, entityId }),
          });
        } else if (forManager) {
          entries.push({
            entityType: 'team',
            name: null,
            permission: grant.permission,
            isYou: false,
            former: true,
            grantId: grant.id,
          });
        }
      }
    }
    const rank: Record<string, number> = { owner: 4, editor: 3, commenter: 2, viewer: 1 };
    entries.sort(
      (a, b) =>
        rank[b.permission] - rank[a.permission] ||
        (a.entityType === b.entityType ? 0 : a.entityType === 'user' ? -1 : 1) ||
        String(a.name ?? '').localeCompare(String(b.name ?? ''))
    );

    let baseline: PageSharingView['baseline'];
    if (page.teamId) {
      baseline = {
        kind: 'team',
        name: teamNames.get(Number(page.teamId))?.name ?? '',
        // What a plain member of the team holds without a grant: the team's own setting
        level: (await this.teamMembersCanEdit(Number(page.teamId))) ? 'editor' : 'viewer',
      };
    } else if (grants.length === 0) {
      baseline = { kind: 'organization', level: 'viewer' };
    } else {
      baseline = { kind: 'restricted' };
    }

    // The public rows decide together, as in checkPagePermission
    const publicRows = grants.filter((grant) => grant.entityType === 'public');
    const publicLevel = strongestPublicLevel(publicRows);
    const rawRank: Record<string, number> = { owner: 4, editor: 3, commenter: 2, viewer: 1 };
    const strongestStored = publicRows
      .map((row) => row.permission)
      .sort((a, b) => (rawRank[b] ?? 0) - (rawRank[a] ?? 0))[0];
    const publicAccess: PageSharingView['publicAccess'] =
      publicRows.length > 0 && publicLevel
        ? {
            level: publicLevel,
            ...(forManager && {
              grantId: publicRows[0].id,
              ...(strongestStored !== publicLevel && { storedLevel: strongestStored }),
            }),
          }
        : null;

    return { baseline, publicAccess, entries };
  }

  /**
   * The sharing dialog's search: active members and teams of the page's organization whose name
   * (or, for people, email) contains the search, at least SHARE_CANDIDATE_MIN_QUERY_LENGTH
   * characters, SHARE_CANDIDATE_LIMIT of each at most, and whether there were more. Never the
   * caller, and nothing at all when the caller does not belong to the page's organization.
   * Reads only.
   */
  async listPageShareCandidates(
    pageId: number,
    callerId: number,
    query: string
  ): Promise<{
    people: Array<{ userId: number; name: string; email: string }>;
    teams: Array<{ teamId: number; name: string }>;
    morePeople: boolean;
    moreTeams: boolean;
  }> {
    const empty = { people: [], teams: [], morePeople: false, moreTeams: false };
    const trimmed = query.trim();
    if ([...trimmed].length < SHARE_CANDIDATE_MIN_QUERY_LENGTH) return empty;
    const [page] = await this.db
      .select({ organizationId: wikiPages.organizationId, teamId: wikiPages.teamId })
      .from(wikiPages)
      .where(and(eq(wikiPages.id, pageId), isNull(wikiPages.deletedAt)));
    if (!page) return empty;
    const organizationId = Number(page.organizationId);
    if ((await this.getUserOrganizationId(callerId)) !== organizationId) return empty;

    const needle = `%${trimmed.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
    // On a team page only people who are in the team hold what a grant gives
    const teamOnly = page.teamId
      ? sql`AND EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = ${Number(page.teamId)} AND tm.user_id = u.id)`
      : sql``;
    const peopleResult = await this.db.execute(sql`
      SELECT u.id, u.name, u.email
      FROM organization_members om
      JOIN organizations o ON o.id = om.organization_id
      JOIN users u ON u.id = om.user_id
      WHERE om.organization_id = ${organizationId}
        ${teamOnly}
        AND o.is_active = true
        AND u.is_active = true
        AND u.id <> ${callerId}
        AND (u.name ILIKE ${needle} OR u.email ILIKE ${needle})
      ORDER BY u.name, u.id
      LIMIT ${SHARE_CANDIDATE_LIMIT + 1}
    `);
    const teamResult = await this.db.execute(sql`
      SELECT t.id, t.display_name
      FROM teams t
      WHERE t.organization_id = ${organizationId}
        AND t.is_active = true
        AND (t.display_name ILIKE ${needle} OR t.name ILIKE ${needle})
      ORDER BY t.display_name, t.id
      LIMIT ${SHARE_CANDIDATE_LIMIT + 1}
    `);
    const peopleRows = peopleResult.rows as any[];
    const teamRows = teamResult.rows as any[];
    return {
      people: peopleRows.slice(0, SHARE_CANDIDATE_LIMIT).map((row) => ({
        userId: Number(row.id),
        name: String(row.name),
        email: String(row.email),
      })),
      teams: teamRows.slice(0, SHARE_CANDIDATE_LIMIT).map((row) => ({
        teamId: Number(row.id),
        name: String(row.display_name),
      })),
      morePeople: peopleRows.length > SHARE_CANDIDATE_LIMIT,
      moreTeams: teamRows.length > SHARE_CANDIDATE_LIMIT,
    };
  }

  /**
   * Sets the public access of a page to one row that names nobody at `level`, replacing every
   * public row of the page, under a per-page lock; null removes them all. Other grants are untouched.
   * Returns the row, or undefined when public access was removed.
   */
  async setPagePublicAccess(
    pageId: number,
    level: 'viewer' | 'commenter' | null,
    grantedBy?: number
  ): Promise<PagePermission | undefined> {
    // Concurrent changes to one page's public access run one after the other (a per-page lock
    // held until commit), so the page always ends with exactly one public row, or none, and the
    // last change wins. Everything inside uses the transaction's own connection.
    return this.db.transaction(async (tx: any) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${'page-public-access:' + pageId}, 0))`
      );
      const result = await tx.execute(sql`
        WITH removed AS (
          DELETE FROM page_permissions WHERE page_id = ${pageId} AND entity_type = 'public'
        )
        INSERT INTO page_permissions (page_id, entity_type, entity_id, permission, granted_by)
        SELECT ${pageId}, 'public', NULL, ${level}::text, ${grantedBy ?? null}::integer
        WHERE ${level}::text IS NOT NULL
        RETURNING id, page_id AS "pageId", entity_type AS "entityType", entity_id AS "entityId",
                  permission, granted_by AS "grantedBy", created_at AS "createdAt",
                  updated_at AS "updatedAt"
      `);
      return (result.rows as PagePermission[])[0];
    });
  }

  /**
   * Whether the team's "members can edit team pages" setting is on. An unknown team is off. Read
   * on the pool; callers that already hold a transaction must not call it.
   */
  private async teamMembersCanEdit(teamId: number): Promise<boolean> {
    const [team] = await this.db
      .select({ membersCanEdit: teams.membersCanEdit })
      .from(teams)
      .where(eq(teams.id, teamId))
      .limit(1);
    return team?.membersCanEdit === true;
  }

  /** Whether the user is a current owner or admin of the team (see checkPagePermission). */
  private async isTeamManager(userId: number, teamId: number): Promise<boolean> {
    const role = await this.getUserTeamRole(userId, teamId);
    return role === 'owner' || role === 'admin';
  }

  /**
   * Get a user's permission level for a page (returns highest level).
   * Like checkPagePermission, a user's own permissions on a team page lapse while they are not
   * a member of that team, and current team owners and admins hold owner on their team's pages.
   */
  async getUserPagePermission(userId: number, pageId: number): Promise<PermissionLevel | null> {
    const [page] = await this.db
      .select({ teamId: wikiPages.teamId, organizationId: wikiPages.organizationId })
      .from(wikiPages)
      .where(eq(wikiPages.id, pageId));
    // No permission reaches across organizations (issue #124 X1)
    if (page && Number(page.organizationId) !== (await this.getUserOrganizationId(userId))) {
      return null;
    }
    const userTeamIds = await this.getUserTeamIds(userId);
    // What the team's "members can edit team pages" setting gives a current member (editor), on
    // top of whatever the member's grants give: the stronger of the two is returned
    let fromTeamSetting: PermissionLevel | null = null;
    if (page?.teamId) {
      const teamId = Number(page.teamId);
      if (!userTeamIds.includes(teamId)) return null;
      if (await this.isTeamManager(userId, teamId)) return 'owner';
      if (await this.teamMembersCanEdit(teamId)) fromTeamSetting = 'editor';
    }

    // The user's own grants, plus grants to a team they currently belong to, as in
    // checkPagePermission (a team daily note's members edit through its team grant, #111).
    const grantees = [
      and(eq(pagePermissions.entityType, 'user'), eq(pagePermissions.entityId, userId)),
    ];
    if (userTeamIds.length > 0) {
      grantees.push(
        and(eq(pagePermissions.entityType, 'team'), inArray(pagePermissions.entityId, userTeamIds))
      );
    }
    const permissions = await this.db
      .select()
      .from(pagePermissions)
      .where(and(eq(pagePermissions.pageId, pageId), or(...grantees)));

    if (permissions.length === 0) {
      return fromTeamSetting;
    }

    // Return highest permission level
    const permissionLevels: Record<PermissionLevel, number> = {
      viewer: 1,
      commenter: 2,
      editor: 3,
      owner: 4,
    };

    const highest = permissions.reduce(
      (max: PermissionLevel, p: PagePermission) => {
        const level = permissionLevels[p.permission as PermissionLevel];
        const maxLevel = permissionLevels[max as PermissionLevel];
        return level > maxLevel ? (p.permission as PermissionLevel) : max;
      },
      fromTeamSetting ?? ('viewer' as PermissionLevel)
    );

    return highest;
  }

  /**
   * Add a permission for a page
   */
  async addPagePermission(permission: InsertPagePermission): Promise<PagePermission> {
    // Check if permission already exists
    const existing = await this.db
      .select()
      .from(pagePermissions)
      .where(
        and(
          eq(pagePermissions.pageId, permission.pageId),
          eq(pagePermissions.entityType, permission.entityType),
          permission.entityId
            ? eq(pagePermissions.entityId, permission.entityId)
            : sql`entity_id IS NULL`
        )
      );

    // Update if exists, insert if new
    if (existing.length > 0) {
      const result = await this.db
        .update(pagePermissions)
        .set({
          permission: permission.permission,
          updatedAt: new Date(),
        })
        .where(eq(pagePermissions.id, existing[0].id))
        .returning();
      return result[0];
    }

    const result = await this.db.insert(pagePermissions).values(permission).returning();
    return result[0];
  }

  /**
   * Remove a permission from a page. A permission that belongs to another page is left alone.
   */
  async removePagePermission(pageId: number, permissionId: number): Promise<boolean> {
    const result = await this.db
      .delete(pagePermissions)
      .where(and(eq(pagePermissions.id, permissionId), eq(pagePermissions.pageId, pageId)))
      .returning();
    return result.length > 0;
  }

  /**
   * Set page owner (creates owner permission if doesn't exist)
   */
  async setPageOwner(pageId: number, userId: number, grantedBy?: number): Promise<PagePermission> {
    return await this.addPagePermission({
      pageId,
      entityType: 'user',
      entityId: userId,
      permission: 'owner',
      grantedBy,
    });
  }

  // ==================== Public Links ====================

  /**
   * Create a public link for a page
   */
  async createPublicLink(link: InsertPublicLink): Promise<PublicLink> {
    const result = await this.db.insert(publicLinks).values(link).returning();
    return result[0];
  }

  /**
   * Get public link by token
   */
  async getPublicLink(token: string): Promise<PublicLink | undefined> {
    const result = await this.db.select().from(publicLinks).where(eq(publicLinks.token, token));
    return result[0];
  }

  /**
   * Get all public links for a page
   */
  async getPagePublicLinks(pageId: number): Promise<PublicLink[]> {
    return await this.db.select().from(publicLinks).where(eq(publicLinks.pageId, pageId));
  }

  /**
   * Delete a public link
   */
  async deletePublicLink(linkId: number): Promise<boolean> {
    const result = await this.db.delete(publicLinks).where(eq(publicLinks.id, linkId)).returning();
    return result.length > 0;
  }

  /** Deletes the link with this token when it belongs to this page; false when none did. */
  async deletePublicLinkForPage(pageId: number, token: string): Promise<boolean> {
    const result = await this.db
      .delete(publicLinks)
      .where(and(eq(publicLinks.token, token), eq(publicLinks.pageId, pageId)))
      .returning();
    return result.length > 0;
  }

  /**
   * Delete public link by token
   */
  async deletePublicLinkByToken(token: string): Promise<boolean> {
    const result = await this.db
      .delete(publicLinks)
      .where(eq(publicLinks.token, token))
      .returning();
    return result.length > 0;
  }

  /**
   * Verify public link (check expiration and update access stats)
   */
  async verifyPublicLink(
    token: string,
    password?: string
  ): Promise<{
    valid: boolean;
    link?: PublicLink;
    error?: string;
    /** No link has this token (never made, or revoked): answered as not found, not as refused. */
    notFound?: boolean;
    /** The link exists but its expiry has passed. */
    expired?: boolean;
  }> {
    const link = await this.getPublicLink(token);

    if (!link) {
      return { valid: false, error: 'Link not found', notFound: true };
    }

    // Check expiration
    if (link.expiresAt && new Date(link.expiresAt) < new Date()) {
      return { valid: false, error: 'Link expired', expired: true };
    }

    // Check password if required
    if (link.password) {
      if (!password) {
        return { valid: false, error: 'Password required' };
      }
      const match = await bcrypt.compare(password, link.password);
      if (!match) {
        return { valid: false, error: 'Invalid password' };
      }
    }

    // Update access stats
    await this.db
      .update(publicLinks)
      .set({
        lastAccessedAt: new Date(),
        accessCount: sql`${publicLinks.accessCount} + 1`,
      })
      .where(eq(publicLinks.id, link.id));

    return { valid: true, link };
  }

  /**
   * Generate a cryptographically secure random token for public links
   */
  generatePublicLinkToken(): string {
    return crypto.randomBytes(24).toString('base64url');
  }

  // ==================== Database Schema Operations ====================
  // Inline databases (#113 §4). These methods do not authorize: every /api/database route
  // resolves the owning page (schema → page_id) and checks the caller's permission on it first.

  async createDatabaseSchema(
    pageId: number,
    schema: { name: string; description?: string | null; fields: DatabaseField[] }
  ): Promise<DatabaseSchema> {
    const [newSchema] = await this.db
      .insert(databaseSchemas)
      .values({
        pageId,
        name: schema.name,
        description: schema.description ?? null,
        fields: schema.fields,
      })
      .returning();
    return newSchema;
  }

  async getDatabaseSchema(schemaId: number): Promise<DatabaseSchema | undefined> {
    const [schema] = await this.db
      .select()
      .from(databaseSchemas)
      .where(eq(databaseSchemas.id, schemaId));
    return schema;
  }

  async updateDatabaseSchema(
    schemaId: number,
    updates: { name?: string; description?: string | null }
  ): Promise<DatabaseSchema | undefined> {
    const [updated] = await this.db
      .update(databaseSchemas)
      .set({
        ...updates,
        updatedAt: new Date(),
      })
      .where(eq(databaseSchemas.id, schemaId))
      .returning();
    return updated;
  }

  /**
   * Changes a schema's properties with the schema row locked, so concurrent property edits apply
   * one after the other instead of overwriting each other. `plan` sees the locked schema and
   * returns the new property list (see shared/inline-database.ts). Values of deleted properties
   * are removed from every row in the same transaction; a type change that is not lossless is
   * refused (409) while any row has a value for the property.
   */
  async mutateDatabaseFields(
    schemaId: number,
    plan: (schema: DatabaseSchema) => FieldPlan
  ): Promise<
    { ok: true; schema: DatabaseSchema } | { ok: false; status: 400 | 404 | 409; message: string }
  > {
    return this.db.transaction(async (tx: any) => {
      const [schema] = await tx
        .select()
        .from(databaseSchemas)
        .where(eq(databaseSchemas.id, schemaId))
        .for('update');
      if (!schema) return { ok: false, status: 404, message: 'Database not found' };
      const outcome = plan(schema);
      if (!outcome.ok) return outcome;
      for (const fieldId of outcome.requireEmptyFieldIds) {
        const [inUse] = await tx
          .select({ id: databaseRows.id })
          .from(databaseRows)
          .where(and(eq(databaseRows.schemaId, schemaId), sql`${databaseRows.data} ? ${fieldId}`))
          .limit(1);
        if (inUse) {
          return {
            ok: false,
            status: 409,
            message: 'The property has values, so its type cannot change to this type',
          };
        }
      }
      for (const fieldId of outcome.removedFieldIds) {
        await tx
          .update(databaseRows)
          .set({ data: sql`${databaseRows.data} - ${fieldId}::text` })
          .where(and(eq(databaseRows.schemaId, schemaId), sql`${databaseRows.data} ? ${fieldId}`));
      }
      const [updated] = await tx
        .update(databaseSchemas)
        .set({ fields: outcome.fields, updatedAt: new Date() })
        .where(eq(databaseSchemas.id, schemaId))
        .returning();
      return { ok: true, schema: updated };
    });
  }

  async deleteDatabaseSchema(schemaId: number) {
    await this.db.delete(databaseSchemas).where(eq(databaseSchemas.id, schemaId));
  }

  // ==================== Database Row Operations ====================

  /**
   * A new row at the end of its database, or null when the database already has `maxRows`
   * rows. Creation is serialized per database (schema row lock) so the limit and the order hold,
   * and `data` is checked against the locked properties (DatabasePropertiesChanged if a property
   * changed since the caller validated it).
   */
  async createDatabaseRow(
    schemaId: number,
    userId: number | null,
    data: DatabaseRowData,
    maxRows: number
  ): Promise<DatabaseRow | null> {
    return this.db.transaction(async (tx: any) => {
      const [schema] = await tx
        .select({ fields: databaseSchemas.fields })
        .from(databaseSchemas)
        .where(eq(databaseSchemas.id, schemaId))
        .for('update');
      if (schema && !fitsDatabaseFields(schema.fields, data)) throw new DatabasePropertiesChanged();
      const [stats] = await tx
        .select({
          count: sql<number>`count(*)::int`,
          maxOrder: sql<number | null>`max(${databaseRows.orderIndex})`,
        })
        .from(databaseRows)
        .where(eq(databaseRows.schemaId, schemaId));
      if (Number(stats?.count ?? 0) >= maxRows) return null;
      const [newRow] = await tx
        .insert(databaseRows)
        .values({
          schemaId,
          createdBy: userId,
          data,
          orderIndex: stats?.maxOrder == null ? 0 : Number(stats.maxOrder) + 1,
        })
        .returning();
      return newRow;
    });
  }

  async getDatabaseRow(rowId: number): Promise<DatabaseRow | undefined> {
    const [row] = await this.db.select().from(databaseRows).where(eq(databaseRows.id, rowId));
    return row;
  }

  /** A database's rows in their stored order. */
  async getDatabaseRows(schemaId: number): Promise<DatabaseRow[]> {
    return await this.db
      .select()
      .from(databaseRows)
      .where(eq(databaseRows.schemaId, schemaId))
      .orderBy(asc(databaseRows.orderIndex), asc(databaseRows.id));
  }

  /**
   * Changes a row's cells and/or its place. `values` merges into the stored data (`null` clears
   * a cell), so editors changing different cells of one row never undo each other. `place` moves
   * the row right before or after another row of the same database and renumbers the database's
   * order 0..n-1 in one statement, with the schema row locked. Cell changes hold the schema row
   * with a share lock and are checked against its properties, so a concurrent property change or
   * deletion comes first or after, never between (DatabasePropertiesChanged if they no longer
   * fit).
   */
  async updateDatabaseRow(
    rowId: number,
    changes: {
      values?: Record<string, DatabaseCellValue | null>;
      place?: { beforeRowId: number } | { afterRowId: number };
    }
  ): Promise<{ ok: true; row: DatabaseRow } | { ok: false; status: 400 | 404; message: string }> {
    return this.db.transaction(async (tx: any) => {
      const [existing] = await tx.select().from(databaseRows).where(eq(databaseRows.id, rowId));
      if (!existing) return { ok: false, status: 404, message: 'Database not found' };
      const schemaId = existing.schemaId;
      // Schema before rows, like every other database write, so locks are taken in one order.
      const [schema] = await tx
        .select({ fields: databaseSchemas.fields })
        .from(databaseSchemas)
        .where(eq(databaseSchemas.id, schemaId))
        .for(changes.place ? 'update' : 'share');
      const values = changes.values ?? {};
      if (Object.keys(values).length > 0 && !fitsDatabaseFields(schema?.fields, values)) {
        throw new DatabasePropertiesChanged();
      }

      if (changes.place) {
        const ordered: Array<{ id: number }> = await tx
          .select({ id: databaseRows.id })
          .from(databaseRows)
          .where(eq(databaseRows.schemaId, schemaId))
          .orderBy(asc(databaseRows.orderIndex), asc(databaseRows.id));
        const before = 'beforeRowId' in changes.place;
        const anchorId =
          'beforeRowId' in changes.place ? changes.place.beforeRowId : changes.place.afterRowId;
        const ids = ordered.map((row) => row.id).filter((id) => id !== rowId);
        const at = ids.indexOf(anchorId);
        if (at === -1) {
          return { ok: false, status: 400, message: 'The anchor row is not in this database' };
        }
        ids.splice(before ? at : at + 1, 0, rowId);
        await tx.execute(sql`
          UPDATE database_rows AS r
          SET order_index = (v.ord - 1)::int
          FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) WITH ORDINALITY AS v(id, ord)
          WHERE r.id = v.id::int AND r.schema_id = ${schemaId} AND r.order_index <> (v.ord - 1)
        `);
      }

      const set: Record<string, unknown> = { updatedAt: new Date() };
      const entries = Object.entries(changes.values ?? {});
      if (entries.length > 0) {
        const present = presentValues(changes.values ?? {});
        const cleared = entries.filter(([, value]) => value === null).map(([key]) => key);
        set.data = sql`(${databaseRows.data} || ${JSON.stringify(present)}::jsonb) - ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(cleared)}::jsonb))`;
      }
      const [row] = await tx
        .update(databaseRows)
        .set(set)
        .where(eq(databaseRows.id, rowId))
        .returning();
      return { ok: true, row };
    });
  }

  async deleteDatabaseRow(rowId: number) {
    await this.db.delete(databaseRows).where(eq(databaseRows.id, rowId));
  }

  // ==================== Database Relations Operations ====================

  /**
   * Links a row to another row, or returns null when the source row already has `maxPerRow`
   * relations. Links from one row are serialized by a transaction-scoped advisory lock on it, so
   * concurrent links keep the cap. Not a row lock: the insert's foreign key checks take key-share
   * locks on both rows and schemas, and a FOR UPDATE here deadlocked with a reverse link (B → A
   * while A → B) or with a row move or property change in the source database.
   */
  async addRelation(
    fromSchemaId: number,
    fromRowId: number,
    propertyName: string,
    toSchemaId: number,
    toRowId: number,
    maxPerRow: number = DATABASE_LIMITS.relationsPerRow
  ): Promise<DatabaseRelation | null> {
    return this.db.transaction(async (tx: any) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`database-relations:${fromRowId}`}, 0))`
      );
      const [stats] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(databaseRelations)
        .where(eq(databaseRelations.fromRowId, fromRowId));
      if (Number(stats?.count ?? 0) >= maxPerRow) return null;
      const [relation] = await tx
        .insert(databaseRelations)
        .values({
          fromSchemaId,
          fromRowId,
          propertyName,
          toSchemaId,
          toRowId,
        })
        .returning();
      return relation;
    });
  }

  /**
   * A row's relations with the database each target row really belongs to (`targetSchemaId`,
   * read from the row). The stored `to_schema_id` is not trusted for access decisions: relations
   * written before #113 could pair any schema id with any row.
   */
  async getRelationsWithTargets(
    rowId: number,
    propertyName?: string
  ): Promise<Array<DatabaseRelation & { targetSchemaId: number }>> {
    const conditions = [eq(databaseRelations.fromRowId, rowId)];
    if (propertyName) {
      conditions.push(eq(databaseRelations.propertyName, propertyName));
    }
    const rows: Array<{ relation: DatabaseRelation; targetSchemaId: number }> = await this.db
      .select({ relation: databaseRelations, targetSchemaId: databaseRows.schemaId })
      .from(databaseRelations)
      .innerJoin(databaseRows, eq(databaseRows.id, databaseRelations.toRowId))
      .where(and(...conditions))
      .orderBy(asc(databaseRelations.id));
    return rows.map(({ relation, targetSchemaId }) => ({ ...relation, targetSchemaId }));
  }

  async getRelations(rowId: number, propertyName?: string): Promise<DatabaseRelation[]> {
    const conditions = [eq(databaseRelations.fromRowId, rowId)];
    if (propertyName) {
      conditions.push(eq(databaseRelations.propertyName, propertyName));
    }

    return await this.db
      .select()
      .from(databaseRelations)
      .where(and(...conditions))
      .orderBy(asc(databaseRelations.id));
  }

  async getDatabaseRelation(relationId: number): Promise<DatabaseRelation | undefined> {
    const [relation] = await this.db
      .select()
      .from(databaseRelations)
      .where(eq(databaseRelations.id, relationId));
    return relation;
  }

  async deleteRelation(relationId: number) {
    await this.db.delete(databaseRelations).where(eq(databaseRelations.id, relationId));
  }

  /**
   * Calculate rollup value based on relations. `targetSchemaIds` limits the rollup to related
   * rows that really belong to those databases (the ones the caller may read): the row's own
   * schema decides, never the relation's stored `to_schema_id`.
   */
  async calculateRollup(
    rowId: number,
    fieldName: string,
    config: {
      relationField: string;
      targetField: string;
      aggregation: 'count' | 'sum' | 'avg' | 'min' | 'max' | 'unique';
    },
    targetSchemaIds?: number[]
  ) {
    // Related rows through a subquery (each row once), so no list of ids is sent as parameters.
    const relatedIds = this.db
      .select({ id: databaseRelations.toRowId })
      .from(databaseRelations)
      .where(
        and(
          eq(databaseRelations.fromRowId, rowId),
          eq(databaseRelations.propertyName, config.relationField)
        )
      );
    const conditions = [inArray(databaseRows.id, relatedIds)];
    if (targetSchemaIds) conditions.push(inArray(databaseRows.schemaId, targetSchemaIds));

    // Only the target property is read (`->` takes the row's own key, never an inherited one
    // such as `constructor`), not every related row's whole data.
    const relatedValues: Array<{ value: unknown }> =
      targetSchemaIds?.length === 0
        ? []
        : await this.db
            .select({ value: sql<unknown>`${databaseRows.data} -> ${config.targetField}` })
            .from(databaseRows)
            .where(and(...conditions));

    const values = relatedValues
      .map((row) => row.value)
      .filter((v) => v !== null && v !== undefined);
    if (values.length === 0) {
      return config.aggregation === 'count' ? 0 : null;
    }
    // Numeric aggregations use the finite numbers only. Min and max loop instead of spreading:
    // spreading a large list into Math.min/Math.max overflows the call stack.
    const numbers = values.map(Number).filter((value) => Number.isFinite(value));
    const sum = numbers.reduce((total, value) => total + value, 0);

    switch (config.aggregation) {
      case 'count':
        return values.length;
      case 'sum':
        return sum;
      case 'avg':
        return numbers.length > 0 ? sum / numbers.length : null;
      case 'min':
        return numbers.length > 0
          ? numbers.reduce((least, value) => (value < least ? value : least))
          : null;
      case 'max':
        return numbers.length > 0
          ? numbers.reduce((most, value) => (value > most ? value : most))
          : null;
      case 'unique':
        return new Set(values.map((value) => JSON.stringify(value))).size;
      default:
        return null;
    }
  }

  // ==================== Synced Block Operations ====================
  // A synced block belongs to the page in `page_id` and is deleted with it. These methods do not
  // check access: the routes check the owning page (server/routes/synced-blocks.ts).

  /**
   * Create the synced block `originalBlockId` on `pageId`. Ids are unique across the instance:
   * an id already in use returns undefined and writes nothing.
   */
  async createSyncedBlock(
    pageId: number,
    originalBlockId: string,
    content: unknown[]
  ): Promise<SyncedBlock | undefined> {
    const [created] = await this.db
      .insert(syncedBlocks)
      .values({ pageId, originalBlockId, content })
      .onConflictDoNothing({ target: syncedBlocks.originalBlockId })
      .returning();
    return created;
  }

  async getSyncedBlock(originalBlockId: string): Promise<SyncedBlock | undefined> {
    const [block] = await this.db
      .select()
      .from(syncedBlocks)
      .where(eq(syncedBlocks.originalBlockId, originalBlockId));
    return block;
  }

  /** Replace a synced block's content; undefined when the block no longer exists. */
  async updateSyncedBlockContent(
    originalBlockId: string,
    content: unknown[]
  ): Promise<SyncedBlock | undefined> {
    const [updated] = await this.db
      .update(syncedBlocks)
      .set({ content, updatedAt: new Date() })
      .where(eq(syncedBlocks.originalBlockId, originalBlockId))
      .returning();
    return updated;
  }

  /** Delete a synced block (its references go with it); false when it no longer exists. */
  async deleteSyncedBlock(originalBlockId: string): Promise<boolean> {
    const deleted = await this.db
      .delete(syncedBlocks)
      .where(eq(syncedBlocks.originalBlockId, originalBlockId))
      .returning({ id: syncedBlocks.id });
    return deleted.length > 0;
  }

  /**
   * Add synced block reference
   */
  async addSyncedBlockReference(syncedBlockId: number, pageId: number, blockId: string) {
    const [reference] = await this.db
      .insert(syncedBlockReferences)
      .values({
        syncedBlockId,
        pageId,
        blockId,
      })
      .returning();
    return reference;
  }

  async getSyncedBlockReferences(syncedBlockId: number) {
    return await this.db.query.syncedBlockReferences.findMany({
      where: eq(syncedBlockReferences.syncedBlockId, syncedBlockId),
    });
  }

  async deleteSyncedBlockReference(referenceId: number) {
    await this.db.delete(syncedBlockReferences).where(eq(syncedBlockReferences.id, referenceId));
  }

  /**
   * The synced block picker: blocks whose owning page is live and listable by `viewer` (the rule
   * of the page lists, `listableBy`), most recently updated first, at most `limit`.
   * `referenceCount` only counts references on live pages the viewer may list, so it says
   * nothing about other pages.
   */
  async getReadableSyncedBlocks(
    viewer: PageViewer,
    limit = SYNCED_BLOCK_LIST_LIMIT
  ): Promise<Array<SyncedBlock & { referenceCount: number }>> {
    const blocks: SyncedBlock[] = await this.db
      .select({
        id: syncedBlocks.id,
        originalBlockId: syncedBlocks.originalBlockId,
        pageId: syncedBlocks.pageId,
        content: syncedBlocks.content,
        createdAt: syncedBlocks.createdAt,
        updatedAt: syncedBlocks.updatedAt,
      })
      .from(syncedBlocks)
      .innerJoin(wikiPages, eq(syncedBlocks.pageId, wikiPages.id))
      .where(and(isNull(wikiPages.deletedAt), this.listableBy(viewer)))
      .orderBy(desc(syncedBlocks.updatedAt), desc(syncedBlocks.id))
      .limit(limit);
    if (blocks.length === 0) return [];

    const counts: Array<{ syncedBlockId: number; count: number }> = await this.db
      .select({
        syncedBlockId: syncedBlockReferences.syncedBlockId,
        count: sql<number>`count(*)::int`,
      })
      .from(syncedBlockReferences)
      .innerJoin(wikiPages, eq(syncedBlockReferences.pageId, wikiPages.id))
      .where(
        and(
          inArray(
            syncedBlockReferences.syncedBlockId,
            blocks.map((block) => block.id)
          ),
          isNull(wikiPages.deletedAt),
          this.listableBy(viewer)
        )
      )
      .groupBy(syncedBlockReferences.syncedBlockId);
    const countOf = new Map(counts.map((row) => [row.syncedBlockId, Number(row.count)]));
    return blocks.map((block) => ({ ...block, referenceCount: countOf.get(block.id) ?? 0 }));
  }

  // ==================== Daily notes (#111) ====================

  /**
   * Find or create the daily note stored under `note.slug` (see shared/daily-notes.ts). A
   * transaction-scoped advisory lock on the slug serializes concurrent opens, so two tabs
   * opening the same note at once still get one page.
   *
   * A page found under the slug only counts as this scope's note when it belongs to the same
   * team (team scope), or is team-less and owned by the user through the self-granted owner
   * grant this method creates (personal scope). Anything else, such as a page another user
   * created with that slug through the general API, is reported as `conflict` and never
   * returned. A matching note in the trash is reported as `trashed`, not replaced.
   *
   * A new note gets the creator's owner grant like any created page; a team note also grants
   * the team editor access, so every current member can write in the team's shared note.
   */
  async findOrCreateDailyNote(note: {
    slug: string;
    title: string;
    folder: string;
    tags: string[];
    teamId: number | null;
    userId: number;
  }): Promise<
    | { status: 'found'; page: WikiPage }
    | { status: 'created'; page: WikiPage }
    | { status: 'trashed' }
    | { status: 'conflict' }
  > {
    await this.assertPageCreatorActive({ userId: note.userId });
    const organizationId = await this.organizationForNewPage(note.teamId, note.userId);
    try {
      return await this.db.transaction(async (tx: any) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${note.slug}, 0))`);

        const [existing] = await tx.select().from(wikiPages).where(eq(wikiPages.slug, note.slug));
        if (existing) {
          let isScopeNote = false;
          if (note.teamId !== null) {
            isScopeNote = existing.teamId === note.teamId;
          } else if (existing.teamId === null) {
            const selfGrant = await tx
              .select({ id: pagePermissions.id })
              .from(pagePermissions)
              .where(
                and(
                  eq(pagePermissions.pageId, existing.id),
                  eq(pagePermissions.entityType, 'user'),
                  eq(pagePermissions.entityId, note.userId),
                  eq(pagePermissions.permission, 'owner'),
                  eq(pagePermissions.grantedBy, note.userId)
                )
              );
            isScopeNote = selfGrant.length > 0;
          }
          if (!isScopeNote) return { status: 'conflict' as const };
          if (existing.deletedAt) return { status: 'trashed' as const };
          return { status: 'found' as const, page: existing as WikiPage };
        }

        // A new note records the account that opened it, as any created page does (WP0b).
        const recorded = await this.recordedPageCreator(tx, { userId: note.userId });
        const [page] = await tx
          .insert(wikiPages)
          .values({
            title: note.title,
            slug: note.slug,
            content: '',
            // One empty paragraph, so the note opens with the caret in its body.
            blocks: [
              {
                id: `block_${note.slug}`,
                type: 'paragraph',
                content: '',
                properties: {},
                order: 0,
                children: [],
              },
            ],
            folder: note.folder,
            tags: note.tags,
            teamId: note.teamId,
            organizationId,
            ...recorded,
          })
          .returning();
        const grants: InsertPagePermission[] = [
          {
            pageId: page.id,
            entityType: 'user',
            entityId: note.userId,
            permission: 'owner',
            grantedBy: note.userId,
          },
        ];
        if (note.teamId !== null) {
          grants.push({
            pageId: page.id,
            entityType: 'team',
            entityId: note.teamId,
            permission: 'editor',
            grantedBy: note.userId,
          });
        }
        await tx.insert(pagePermissions).values(grants);
        return { status: 'created' as const, page: page as WikiPage };
      });
    } catch (error) {
      // A page created through the general API took the slug between the lookup and the insert.
      if (isSlugUniqueViolation(error)) return { status: 'conflict' };
      throw error;
    }
  }

  // ---- Markdown vault export and import (#113 P2-D2); route rules in server/routes/vault.ts ----

  /**
   * Every live page of one workspace scope the viewer can read, with the fields the vault export
   * writes (the tree fields as stored; `buildPageTree` applies the viewer's view of them).
   */
  async getVaultExportPages(viewer: PageViewer, teamId: number | null): Promise<VaultExportRow[]> {
    return this.db
      .select({
        id: wikiPages.id,
        title: wikiPages.title,
        slug: wikiPages.slug,
        icon: wikiPages.icon,
        parentId: wikiPages.parentId,
        position: wikiPages.position,
        folder: wikiPages.folder,
        teamId: wikiPages.teamId,
        createdAt: wikiPages.createdAt,
        updatedAt: wikiPages.updatedAt,
        content: wikiPages.content,
        tags: wikiPages.tags,
        // The export writes the page cover (issue #134) from here.
        metadata: wikiPages.metadata,
      })
      .from(wikiPages)
      .where(this.readablePagesInScope(viewer, teamId));
  }

  /**
   * Ids and titles of every live page of one scope the viewer can read, most recently updated
   * first: the existing pages a vault import may link to.
   */
  async getReadablePageTitlesInScope(
    viewer: PageViewer,
    teamId: number | null
  ): Promise<Array<{ id: number; title: string }>> {
    return this.db
      .select({ id: wikiPages.id, title: wikiPages.title })
      .from(wikiPages)
      .where(this.readablePagesInScope(viewer, teamId))
      .orderBy(desc(wikiPages.updatedAt), desc(wikiPages.id));
  }

  /** `count` new page ids from the page id sequence (an import links pages before they exist). */
  async reservePageIds(count: number): Promise<number[]> {
    if (count <= 0) return [];
    const result = await this.db.execute(
      sql`SELECT nextval(pg_get_serial_sequence('wiki_pages', 'id'))::int AS id FROM generate_series(1, ${count})`
    );
    return result.rows.map((row: { id: number }) => Number(row.id));
  }

  /**
   * Create the pages of a vault import in one transaction: either every page, its creator owner
   * grant and its link index rows are stored, or nothing is. Pages are inserted in the given
   * order (parents first) with ids from `reservePageIds`; a taken slug gets the next candidate,
   * as in `createWikiPage`. Link targets that do not exist are skipped, as in `replacePageLinks`.
   * Authorization is the caller's job.
   */
  async insertImportedPages(input: {
    teamId: number | null;
    userId: number;
    folder: string;
    pages: Array<{
      id: number;
      title: string;
      slug: string;
      content: string;
      tags: string[];
      icon: string | null;
      /** A validated cover (issue #134), stored as the page's only metadata key. */
      cover: PageCover | null;
      parentId: number | null;
      linkTargets: number[];
    }>;
  }): Promise<Array<{ id: number; slug: string }>> {
    if (input.pages.length === 0) return [];
    await this.assertPageCreatorActive({ userId: input.userId });
    const organizationId = await this.organizationForNewPage(input.teamId, input.userId);
    return this.db.transaction(async (tx: any) => {
      const recorded = await this.recordedPageCreator(tx, { userId: input.userId });
      const created: Array<{ id: number; slug: string }> = [];
      for (const page of input.pages) {
        let row: { id: number; slug: string } | undefined;
        const firstAttempt = isReservedDailyNoteSlug(page.slug) ? 1 : 0;
        for (let attempt = firstAttempt; !row && attempt < MAX_SLUG_INSERT_ATTEMPTS; attempt += 1) {
          [row] = await tx
            .insert(wikiPages)
            .values({
              id: page.id,
              title: page.title,
              slug: buildUniqueSlugCandidate(page.slug, attempt),
              content: page.content,
              blocks: [],
              folder: input.folder,
              tags: page.tags,
              teamId: input.teamId,
              organizationId,
              ...recorded,
              parentId: page.parentId,
              icon: page.icon,
              metadata: page.cover ? { cover: page.cover } : {},
              isPublished: true,
            })
            .onConflictDoNothing({ target: wikiPages.slug })
            .returning({ id: wikiPages.id, slug: wikiPages.slug });
        }
        if (!row) throw new Error('Failed to allocate a unique page slug');
        created.push(row);
      }

      await tx.insert(pagePermissions).values(
        input.pages.map((page) => ({
          pageId: page.id,
          entityType: 'user',
          entityId: input.userId,
          permission: 'owner',
          grantedBy: input.userId,
        }))
      );

      const links = input.pages.flatMap((page) =>
        Array.from(new Set(page.linkTargets))
          .filter((target) => Number.isInteger(target) && target > 0 && target !== page.id)
          .slice(0, MAX_INDEXED_LINKS)
          .map((target) => sql`(${page.id}::int, ${target}::int)`)
      );
      for (let i = 0; i < links.length; i += 1000) {
        await tx.execute(sql`
          INSERT INTO page_links (source_page_id, target_page_id)
          SELECT link.source, link.target
          FROM (VALUES ${sql.join(links.slice(i, i + 1000), sql`, `)}) AS link(source, target)
          WHERE EXISTS (SELECT 1 FROM wiki_pages WHERE wiki_pages.id = link.target)
          ON CONFLICT DO NOTHING`);
      }
      return created;
    });
  }

  // ==================== Audit Trail (issue #124 X2) ====================

  /** Append one security audit event. Applications only append; never update or delete rows here. */
  async createAuditEvent(input: {
    organizationId: number;
    actorUserId: number | null;
    actorEmail: string | null;
    eventType: AuditEventType;
    targetType: AuditTargetType;
    targetId: string | null;
    ipAddress: string | null;
    userAgent: string | null;
    metadata: Record<string, unknown>;
  }): Promise<AuditEvent> {
    const [row] = await this.db
      .insert(auditEvents)
      .values({
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        actorEmail: input.actorEmail,
        eventType: input.eventType,
        targetType: input.targetType,
        targetId: input.targetId,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
        metadata: input.metadata,
      })
      .returning();
    return row;
  }

  /**
   * List audit events strictly scoped to one organization, newest first (by id DESC).
   * Always filters by `organization_id = organizationId` so no cross-organization leak is possible.
   */
  async listAuditEvents(
    organizationId: number,
    filter: {
      eventType?: AuditEventType;
      targetType?: AuditTargetType;
      actorUserId?: number;
      from?: Date;
      to?: Date;
      q?: string;
      beforeId?: number;
      limit?: number;
    } = {}
  ): Promise<AuditEvent[]> {
    const conditions: SQL[] = [eq(auditEvents.organizationId, organizationId)];
    if (filter.eventType) conditions.push(eq(auditEvents.eventType, filter.eventType));
    if (filter.targetType) conditions.push(eq(auditEvents.targetType, filter.targetType));
    if (filter.actorUserId !== undefined) {
      conditions.push(eq(auditEvents.actorUserId, filter.actorUserId));
    }
    if (filter.from) conditions.push(gte(auditEvents.createdAt, filter.from));
    if (filter.to) conditions.push(lte(auditEvents.createdAt, filter.to));
    if (filter.beforeId !== undefined) conditions.push(lt(auditEvents.id, filter.beforeId));
    if (filter.q) {
      const escaped = filter.q.replace(/[%_\\]/g, (ch) => `\\${ch}`);
      const pattern = `%${escaped}%`;
      const qCond = or(
        ilike(auditEvents.eventType, pattern),
        ilike(auditEvents.actorEmail, pattern),
        ilike(auditEvents.targetId, pattern),
        ilike(auditEvents.targetType, pattern)
      );
      if (qCond) conditions.push(qCond);
    }

    const limit = Math.min(Math.max(1, filter.limit ?? 50), 5000);
    return this.db
      .select()
      .from(auditEvents)
      .where(and(...conditions))
      .orderBy(desc(auditEvents.id))
      .limit(limit);
  }

  /**
   * Delete expired audit events according to each organization's configured `audit_retention_days`.
   * Returns the total number of deleted rows.
   */
  async purgeExpiredAuditEvents(now: Date = new Date()): Promise<number> {
    const result = await this.db.execute(sql`
      DELETE FROM audit_events AS ae
      USING organizations AS o
      WHERE ae.organization_id = o.id
        AND ae.created_at < (${now.toISOString()}::timestamptz - make_interval(days => o.audit_retention_days))
      RETURNING ae.id
    `);
    return result.rows.length;
  }

  // ==================== OIDC SSO & Verified Domains (issue #124 X3) ====================

  async getOrganizationOidcConfig(organizationId: number): Promise<OrganizationOidcConfig | null> {
    const [row] = await this.db
      .select()
      .from(organizationOidcConfigs)
      .where(eq(organizationOidcConfigs.organizationId, organizationId))
      .limit(1);
    return row ?? null;
  }

  async listOrganizationDomains(organizationId: number): Promise<OrganizationDomain[]> {
    return this.db
      .select()
      .from(organizationDomains)
      .where(eq(organizationDomains.organizationId, organizationId))
      .orderBy(desc(organizationDomains.createdAt), desc(organizationDomains.id));
  }

  async addOrganizationDomain(
    organizationId: number,
    actorUserId: number,
    domain: string,
    verificationToken: string
  ): Promise<OrganizationMutationResult<OrganizationDomain>> {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const membership = await this.getOrganizationMembership(actorUserId, tx);
      if (!membership || membership.organizationId !== organizationId) return ORG_NO_ORGANIZATION;
      if (!isOrganizationManager(membership.role)) return ORG_MANAGER_REQUIRED;

      try {
        const [created] = await tx
          .insert(organizationDomains)
          .values({
            organizationId,
            domain,
            verificationToken,
            createdByUserId: actorUserId,
          })
          .returning();
        return { ok: true as const, value: created };
      } catch (error) {
        if (postgresErrorOf(error)?.code === '23505') {
          return {
            ok: false as const,
            status: 409,
            body: { code: 'domain_taken', message: 'This domain is already registered' },
          };
        }
        throw error;
      }
    });
  }

  async getOrganizationDomain(
    organizationId: number,
    domainId: number
  ): Promise<OrganizationDomain | null> {
    const [row] = await this.db
      .select()
      .from(organizationDomains)
      .where(
        and(
          eq(organizationDomains.id, domainId),
          eq(organizationDomains.organizationId, organizationId)
        )
      )
      .limit(1);
    return row ?? null;
  }

  async markOrganizationDomainVerified(
    organizationId: number,
    actorUserId: number,
    domainId: number
  ): Promise<OrganizationMutationResult<OrganizationDomain>> {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const membership = await this.getOrganizationMembership(actorUserId, tx);
      if (!membership || membership.organizationId !== organizationId) return ORG_NO_ORGANIZATION;
      if (!isOrganizationManager(membership.role)) return ORG_MANAGER_REQUIRED;

      const [updated] = await tx
        .update(organizationDomains)
        .set({ verifiedAt: new Date() })
        .where(
          and(
            eq(organizationDomains.id, domainId),
            eq(organizationDomains.organizationId, organizationId)
          )
        )
        .returning();
      if (!updated) {
        return { ok: false as const, status: 404, body: { message: 'Domain not found' } };
      }
      return { ok: true as const, value: updated };
    });
  }

  async deleteOrganizationDomain(
    organizationId: number,
    actorUserId: number,
    domainId: number
  ): Promise<OrganizationMutationResult<{ id: number; domain: string }>> {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const membership = await this.getOrganizationMembership(actorUserId, tx);
      if (!membership || membership.organizationId !== organizationId) return ORG_NO_ORGANIZATION;
      if (!isOrganizationManager(membership.role)) return ORG_MANAGER_REQUIRED;

      const [existing] = await tx
        .select()
        .from(organizationDomains)
        .where(
          and(
            eq(organizationDomains.id, domainId),
            eq(organizationDomains.organizationId, organizationId)
          )
        )
        .limit(1);
      if (!existing) {
        return { ok: false as const, status: 404, body: { message: 'Domain not found' } };
      }

      if (existing.verifiedAt !== null) {
        const [oidc] = await tx
          .select()
          .from(organizationOidcConfigs)
          .where(eq(organizationOidcConfigs.organizationId, organizationId))
          .limit(1);
        if (oidc?.enabled && oidc.ssoRequired) {
          const verified = await tx
            .select({ id: organizationDomains.id })
            .from(organizationDomains)
            .where(
              and(
                eq(organizationDomains.organizationId, organizationId),
                isNotNull(organizationDomains.verifiedAt)
              )
            );
          if (verified.length <= 1) {
            return {
              ok: false as const,
              status: 409,
              body: {
                code: 'last_verified_domain_sso_required',
                message: 'Disable SSO required before removing the last verified domain',
              },
            };
          }
        }
      }

      await tx
        .delete(organizationDomains)
        .where(
          and(
            eq(organizationDomains.id, domainId),
            eq(organizationDomains.organizationId, organizationId)
          )
        );
      return { ok: true as const, value: { id: existing.id, domain: existing.domain } };
    });
  }

  async upsertOrganizationOidcConfig(
    organizationId: number,
    actorUserId: number,
    input: {
      enabled: boolean;
      ssoRequired: boolean;
      jitProvisioning: boolean;
      issuerUrl: string;
      clientId: string;
      clientSecretEncrypted?: string;
      scopes: string;
    }
  ): Promise<OrganizationMutationResult<OrganizationOidcConfig>> {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const membership = await this.getOrganizationMembership(actorUserId, tx);
      if (!membership || membership.organizationId !== organizationId) return ORG_NO_ORGANIZATION;
      if (!isOrganizationManager(membership.role)) return ORG_MANAGER_REQUIRED;

      if (input.ssoRequired && !input.enabled) {
        return {
          ok: false as const,
          status: 400,
          body: {
            code: 'sso_must_be_enabled',
            message: 'OIDC SSO must be enabled before requiring SSO',
          },
        };
      }

      if (input.ssoRequired) {
        const verified = await tx
          .select({ id: organizationDomains.id })
          .from(organizationDomains)
          .where(
            and(
              eq(organizationDomains.organizationId, organizationId),
              isNotNull(organizationDomains.verifiedAt)
            )
          )
          .limit(1);
        if (verified.length === 0) {
          return {
            ok: false as const,
            status: 400,
            body: {
              code: 'verified_domain_required',
              message: 'Verify at least one organization domain before requiring SSO',
            },
          };
        }
      }

      const [existing] = await tx
        .select()
        .from(organizationOidcConfigs)
        .where(eq(organizationOidcConfigs.organizationId, organizationId))
        .limit(1);

      const secret = input.clientSecretEncrypted ?? existing?.clientSecretEncrypted;
      if (!secret) {
        return {
          ok: false as const,
          status: 400,
          body: { message: 'Client secret is required when configuring OIDC SSO' },
        };
      }

      const now = new Date();
      if (existing) {
        const [updated] = await tx
          .update(organizationOidcConfigs)
          .set({
            enabled: input.enabled,
            ssoRequired: input.ssoRequired,
            jitProvisioning: input.jitProvisioning,
            issuerUrl: input.issuerUrl,
            clientId: input.clientId,
            clientSecretEncrypted: secret,
            scopes: input.scopes,
            updatedAt: now,
          })
          .where(eq(organizationOidcConfigs.organizationId, organizationId))
          .returning();
        return { ok: true as const, value: updated };
      }

      const [created] = await tx
        .insert(organizationOidcConfigs)
        .values({
          organizationId,
          enabled: input.enabled,
          ssoRequired: input.ssoRequired,
          jitProvisioning: input.jitProvisioning,
          issuerUrl: input.issuerUrl,
          clientId: input.clientId,
          clientSecretEncrypted: secret,
          scopes: input.scopes,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return { ok: true as const, value: created };
    });
  }

  async deleteOrganizationOidcConfig(
    organizationId: number,
    actorUserId: number
  ): Promise<OrganizationMutationResult<{ deleted: boolean }>> {
    return this.withOrganizationLocks([organizationId], async (tx) => {
      const membership = await this.getOrganizationMembership(actorUserId, tx);
      if (!membership || membership.organizationId !== organizationId) return ORG_NO_ORGANIZATION;
      if (!isOrganizationManager(membership.role)) return ORG_MANAGER_REQUIRED;

      const deleted = await tx
        .delete(organizationOidcConfigs)
        .where(eq(organizationOidcConfigs.organizationId, organizationId))
        .returning({ id: organizationOidcConfigs.id });
      return { ok: true as const, value: { deleted: deleted.length > 0 } };
    });
  }

  async discoverOrganizationSsoByDomain(domain: string): Promise<{
    organizationId: number;
    organizationSlug: string;
    organizationName: string;
    ssoRequired: boolean;
  } | null> {
    const rows = await this.db
      .select({
        organizationId: organizations.id,
        organizationSlug: organizations.slug,
        organizationName: organizations.name,
        ssoRequired: organizationOidcConfigs.ssoRequired,
      })
      .from(organizationDomains)
      .innerJoin(organizations, eq(organizations.id, organizationDomains.organizationId))
      .innerJoin(
        organizationOidcConfigs,
        eq(organizationOidcConfigs.organizationId, organizations.id)
      )
      .where(
        and(
          eq(organizationDomains.domain, domain),
          isNotNull(organizationDomains.verifiedAt),
          eq(organizations.isActive, true),
          eq(organizationOidcConfigs.enabled, true)
        )
      )
      .limit(1);
    return rows[0] ?? null;
  }

  async getOrganizationOidcBySlug(slug: string): Promise<{
    organization: Organization;
    config: OrganizationOidcConfig;
    verifiedDomains: string[];
  } | null> {
    const [org] = await this.db
      .select()
      .from(organizations)
      .where(and(eq(organizations.slug, slug), eq(organizations.isActive, true)))
      .limit(1);
    if (!org) return null;

    const [cfg] = await this.db
      .select()
      .from(organizationOidcConfigs)
      .where(
        and(
          eq(organizationOidcConfigs.organizationId, org.id),
          eq(organizationOidcConfigs.enabled, true)
        )
      )
      .limit(1);
    if (!cfg) return null;

    const domainRows = await this.db
      .select({ domain: organizationDomains.domain })
      .from(organizationDomains)
      .where(
        and(
          eq(organizationDomains.organizationId, org.id),
          isNotNull(organizationDomains.verifiedAt)
        )
      );

    return {
      organization: org,
      config: cfg,
      verifiedDomains: domainRows.map((r: { domain: string }) => r.domain),
    };
  }

  /**
   * Returns SSO-required enforcement policy for a user if their active organization requires SSO
   * and has an enabled OIDC provider plus at least one verified domain.
   */
  async getPasswordLoginSsoPolicyForUser(userId: number): Promise<{
    ssoRequired: true;
    organizationId: number;
    organizationSlug: string;
  } | null> {
    const rows = await this.db
      .select({
        organizationId: organizations.id,
        organizationSlug: organizations.slug,
      })
      .from(organizationMembers)
      .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
      .innerJoin(
        organizationOidcConfigs,
        eq(organizationOidcConfigs.organizationId, organizations.id)
      )
      .where(
        and(
          eq(organizationMembers.userId, userId),
          eq(organizations.isActive, true),
          eq(organizationOidcConfigs.enabled, true),
          eq(organizationOidcConfigs.ssoRequired, true)
        )
      )
      .limit(1);
    const match = rows[0];
    if (!match) return null;

    const verified = await this.db
      .select({ id: organizationDomains.id })
      .from(organizationDomains)
      .where(
        and(
          eq(organizationDomains.organizationId, match.organizationId),
          isNotNull(organizationDomains.verifiedAt)
        )
      )
      .limit(1);
    if (verified.length === 0) return null;

    return {
      ssoRequired: true,
      organizationId: match.organizationId,
      organizationSlug: match.organizationSlug,
    };
  }

  /**
   * Resolve an existing organization member or JIT-provision a new member on OIDC callback.
   * Enforces organization isolation and active-account status under the organization lock.
   */
  async resolveOrProvisionOidcUser(input: {
    organizationId: number;
    jitProvisioning: boolean;
    sub: string;
    email: string;
    name: string;
  }): Promise<
    | {
        kind: 'authenticated';
        user: { id: number; name: string; email: string; passwordChangedAt: Date | null };
        provisioned: boolean;
      }
    | { kind: 'account_inactive' }
    | { kind: 'other_organization' }
    | { kind: 'jit_disabled' }
  > {
    return this.withOrganizationLocks([input.organizationId], async (tx) => {
      const normalizedEmail = input.email.trim().toLowerCase();
      const existingUsers = await tx
        .select()
        .from(users)
        .where(sql`lower(${users.email}) = ${normalizedEmail}`)
        .limit(1);

      const existingUser = existingUsers[0];
      if (existingUser) {
        if (!existingUser.isActive) return { kind: 'account_inactive' as const };
        const membership = await this.getOrganizationMembership(existingUser.id, tx);
        if (membership) {
          if (membership.organizationId !== input.organizationId) {
            return { kind: 'other_organization' as const };
          }
          return {
            kind: 'authenticated' as const,
            user: {
              id: existingUser.id,
              name: existingUser.name,
              email: existingUser.email,
              passwordChangedAt: existingUser.passwordChangedAt ?? null,
            },
            provisioned: false,
          };
        }
        if (!input.jitProvisioning) return { kind: 'jit_disabled' as const };
        await tx.insert(organizationMembers).values({
          organizationId: input.organizationId,
          userId: existingUser.id,
          role: 'member',
          aiAllowed: false,
        });
        return {
          kind: 'authenticated' as const,
          user: {
            id: existingUser.id,
            name: existingUser.name,
            email: existingUser.email,
            passwordChangedAt: existingUser.passwordChangedAt ?? null,
          },
          provisioned: true,
        };
      }

      if (!input.jitProvisioning) return { kind: 'jit_disabled' as const };

      const [createdUser] = await tx
        .insert(users)
        .values({
          name: input.name,
          email: normalizedEmail,
          hashedPassword: null,
          provider: 'oidc',
          providerId: input.sub,
          isActive: true,
        })
        .returning();

      await tx.insert(organizationMembers).values({
        organizationId: input.organizationId,
        userId: createdUser.id,
        role: 'member',
        aiAllowed: false,
      });

      return {
        kind: 'authenticated' as const,
        user: {
          id: createdUser.id,
          name: createdUser.name,
          email: createdUser.email,
          passwordChangedAt: createdUser.passwordChangedAt ?? null,
        },
        provisioned: true,
      };
    });
  }
}

// Export singleton instance with DI support for testing
let storageInstance: DBStorage | null = null;

/**
 * Set the storage instance (for dependency injection / testing).
 * Pass `null` to reset back to lazy real-DB initialization.
 */
export function setStorage(instance: DBStorage | null): void {
  storageInstance = instance;
}

export function getStorage(): DBStorage {
  if (!storageInstance) {
    storageInstance = new DBStorage();
  }
  return storageInstance;
}

/** Storage accessor exported for convenience. Tests should mock this module. */
export const storage = undefined as unknown as DBStorage;
