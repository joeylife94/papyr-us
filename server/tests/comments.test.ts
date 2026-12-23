import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import cookieParser from 'cookie-parser';
import { registerRoutes } from '../routes';

const TEST_SECRET = 'comment-test-secret';

vi.mock('../config', () => ({
  config: {
    jwtSecret: 'comment-test-secret',
    adminEmails: ['admin@test.com'],
    enforceAuthForWrites: true,
    rateLimitEnabled: false,
    rateLimitWindowMs: 60_000,
    rateLimitMax: 1000,
    adminIpWhitelist: [],
    port: 5001,
    host: '0.0.0.0',
    isProduction: false,
    isReplit: false,
  },
}));

// Mock the storage module without instantiating DBStorage (which requires DATABASE_URL)
vi.mock('../storage', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  const { mockStorageModuleFrom } = await import('./test-storage-helper');
  return mockStorageModuleFrom(actual);
});

import { storage } from '../storage.js';

// Helper to create a signed JWT for test requests
function signToken(payload: { id: number; email: string; role: string }) {
  return jwt.sign(payload, TEST_SECRET, { expiresIn: '1h' });
}

function authCookie(token: string) {
  return [`accessToken=${token}`];
}

const ownerUser = { id: 42, email: 'owner@test.com', role: 'user' };
const otherUser = { id: 99, email: 'other@test.com', role: 'user' };
const adminUser = { id: 1, email: 'admin@test.com', role: 'admin' };

let app: Express;
let server: http.Server;

beforeAll(async () => {
  app = express();
  app.use(express.json());
  app.use(cookieParser());
  ({ httpServer: server } = await registerRoutes(app, storage));
});

beforeEach(() => {
  vi.clearAllMocks();
  // Platform admins are checked against the account, not the token's role claim (issue #124 X0)
  (storage.getUserAccount as vi.Mock).mockImplementation(async (id: number) => {
    const user = [ownerUser, otherUser, adminUser].find((candidate) => candidate.id === id);
    return user && { id: user.id, email: user.email, isActive: true };
  });
  // Allow all permission checks by default
  (storage.checkPagePermission as vi.Mock).mockResolvedValue(true);
  // Default: getComment returns a comment owned by ownerUser
  (storage.getComment as vi.Mock).mockResolvedValue({
    id: 101,
    content: 'This is a test comment.',
    author: 'owner@test.com',
    authorUserId: ownerUser.id,
    pageId: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  // getWikiPage used by workflow triggers in create
  (storage.getWikiPage as vi.Mock).mockResolvedValue({ id: 1, title: 'Test page', teamId: null });
});

afterAll((done) => {
  server.close(done);
});

describe('Comments Management API', () => {
  const pageId = 1;
  const mockComment = {
    id: 101,
    content: 'This is a test comment.',
    author: 'owner@test.com',
    authorUserId: ownerUser.id,
    pageId: pageId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  describe('POST /api/pages/:pageId/comments', () => {
    it('TC-CMT-001: should add a comment when authenticated', async () => {
      const token = signToken(ownerUser);
      (storage.createComment as vi.Mock).mockResolvedValue({
        id: 102,
        content: 'A new comment',
        author: 'owner@test.com',
        authorUserId: ownerUser.id,
        pageId,
      });

      const response = await request(app)
        .post(`/api/pages/${pageId}/comments`)
        .set('Cookie', authCookie(token))
        .send({ content: 'A new comment' });

      expect(response.status).toBe(201);
      expect(response.body).toHaveProperty('id', 102);
      // The server derives author and authorUserId from the JWT — client cannot override
      expect(storage.createComment).toHaveBeenCalledWith(
        expect.objectContaining({
          content: 'A new comment',
          author: ownerUser.email,
          authorUserId: ownerUser.id,
          pageId,
        })
      );
    });

    it('TC-CMT-001b: should reject anonymous comment creation', async () => {
      const response = await request(app)
        .post(`/api/pages/${pageId}/comments`)
        .send({ content: 'Anon comment' });

      expect(response.status).toBe(401);
    });

    it('TC-CMT-001c: server ignores client-supplied author/authorUserId', async () => {
      const token = signToken(ownerUser);
      (storage.createComment as vi.Mock).mockResolvedValue({
        id: 103,
        content: 'hello',
        author: 'owner@test.com',
        authorUserId: ownerUser.id,
        pageId,
      });

      await request(app)
        .post(`/api/pages/${pageId}/comments`)
        .set('Cookie', authCookie(token))
        .send({ content: 'hello', author: 'hacker', authorUserId: 999 });

      // The stored author should be from the JWT, not the body
      expect(storage.createComment).toHaveBeenCalledWith(
        expect.objectContaining({
          author: ownerUser.email,
          authorUserId: ownerUser.id,
        })
      );
    });
  });

  describe('GET /api/pages/:pageId/comments', () => {
    it('TC-CMT-002: should retrieve all comments for a specific page', async () => {
      const comments = [mockComment, { ...mockComment, id: 102 }];
      (storage.getCommentsByPageId as vi.Mock).mockResolvedValue(comments);

      const response = await request(app).get(`/api/pages/${pageId}/comments`);

      expect(response.status).toBe(200);
      // Existing comments read as page-level and open (WP15 adds these fields to every comment).
      expect(response.body).toEqual(
        comments.map((comment) => ({
          ...comment,
          blockId: null,
          blockExcerpt: null,
          resolvedAt: null,
          resolvedBy: null,
          blockExists: false,
        }))
      );
      expect(storage.getCommentsByPageId).toHaveBeenCalledWith(pageId);
    });
  });

  describe('PUT /api/comments/:id', () => {
    it('TC-CMT-003: owner can update their own comment', async () => {
      const token = signToken(ownerUser);
      const updateData = { content: 'Updated comment content.' };
      const updatedComment = { ...mockComment, ...updateData };
      (storage.updateComment as vi.Mock).mockResolvedValue(updatedComment);

      const response = await request(app)
        .put(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token))
        .send(updateData);

      expect(response.status).toBe(200);
      expect(response.body).toEqual(updatedComment);
      expect(storage.updateComment).toHaveBeenCalledWith(mockComment.id, {
        content: updateData.content,
      });
    });

    it("TC-CMT-003b: non-owner non-admin cannot update another user's comment", async () => {
      const token = signToken(otherUser);

      const response = await request(app)
        .put(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token))
        .send({ content: 'Hijack!' });

      expect(response.status).toBe(403);
    });

    it('TC-CMT-003c: a platform admin who is not the author cannot edit the comment (D6)', async () => {
      const token = signToken(adminUser);
      (storage.checkPagePermission as vi.Mock).mockResolvedValue(true);

      const response = await request(app)
        .put(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token))
        .send({ content: 'Admin edit.' });

      expect(response.status).toBe(403);
      expect(storage.updateComment).not.toHaveBeenCalled();
    });

    it('TC-CMT-003f: an author who can no longer read the page gets 404, as for an unknown comment', async () => {
      const token = signToken(ownerUser);
      (storage.checkPagePermission as vi.Mock).mockResolvedValue(false);

      const response = await request(app)
        .put(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token))
        .send({ content: 'Still mine?' });

      expect(storage.checkPagePermission).toHaveBeenCalledWith(
        ownerUser.id,
        mockComment.pageId,
        'viewer'
      );
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ message: 'Comment not found' });
      expect(storage.updateComment).not.toHaveBeenCalled();
    });

    it('TC-CMT-003c2: a token claiming the admin role is not enough to edit', async () => {
      // otherUser's email is not in ADMIN_EMAILS, whatever the token says.
      const token = signToken({ ...otherUser, role: 'admin' });

      const response = await request(app)
        .put(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token))
        .send({ content: 'Hijack!' });

      expect(response.status).toBe(403);
      expect(storage.updateComment).not.toHaveBeenCalled();
    });

    it('TC-CMT-003d: cannot update without authentication', async () => {
      const response = await request(app)
        .put(`/api/comments/${mockComment.id}`)
        .send({ content: 'No auth' });

      expect(response.status).toBe(401);
    });

    it('TC-CMT-003e: identity fields in update body are stripped', async () => {
      const token = signToken(ownerUser);
      (storage.updateComment as vi.Mock).mockResolvedValue({ ...mockComment, content: 'ok' });

      await request(app)
        .put(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token))
        .send({ content: 'ok', author: 'evil', authorUserId: 999 });

      // updateCommentSchema strips author/authorUserId
      const calledWith = (storage.updateComment as vi.Mock).mock.calls[0][1];
      expect(calledWith).not.toHaveProperty('author');
      expect(calledWith).not.toHaveProperty('authorUserId');
    });

    it('TC-CMT-003f: an edit changes the text only; the page and the thread of a comment stay', async () => {
      const token = signToken(ownerUser);
      (storage.updateComment as vi.Mock).mockResolvedValue({ ...mockComment, content: 'ok' });

      const response = await request(app)
        .put(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token))
        .send({ content: 'ok', pageId: 999, parentId: 555 });

      expect(response.status).toBe(200);
      expect(storage.updateComment).toHaveBeenCalledWith(mockComment.id, { content: 'ok' });
    });
  });

  describe('comment access follows the caller on the comment page', () => {
    // Levels the caller holds on the comment's page.
    const holds = (...levels: string[]) =>
      (storage.checkPagePermission as vi.Mock).mockImplementation(
        async (_userId: number, _pageId: number, level: string) => levels.includes(level)
      );
    const edit = (user: typeof ownerUser) =>
      request(app)
        .put(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(signToken(user)))
        .send({ content: 'changed' });
    const remove = (user: typeof ownerUser) =>
      request(app)
        .delete(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(signToken(user)));
    const notFound = { message: 'Comment not found' };

    it('an author who can view but not comment gets 404 on PUT and DELETE', async () => {
      holds('viewer');
      const put = await edit(ownerUser);
      const del = await remove(ownerUser);
      expect(put.status).toBe(404);
      expect(put.body).toEqual(notFound);
      expect(del.status).toBe(404);
      expect(del.body).toEqual(notFound);
      expect(storage.updateComment).not.toHaveBeenCalled();
      expect(storage.deleteComment).not.toHaveBeenCalled();
    });

    it('a non-author who cannot view the page gets 404 on PUT and DELETE', async () => {
      holds();
      const put = await edit(otherUser);
      const del = await remove(otherUser);
      expect(put.status).toBe(404);
      expect(put.body).toEqual(notFound);
      expect(del.status).toBe(404);
      expect(del.body).toEqual(notFound);
    });

    it('a non-author who can view the page gets 403 on PUT', async () => {
      holds('viewer', 'commenter');
      expect((await edit(otherUser)).status).toBe(403);
      expect(storage.updateComment).not.toHaveBeenCalled();
    });

    it('a non-author who can view but not edit gets 403 on DELETE', async () => {
      holds('viewer', 'commenter');
      expect((await remove(otherUser)).status).toBe(403);
      expect(storage.deleteComment).not.toHaveBeenCalled();
    });

    it('a page editor who is not the author still deletes', async () => {
      holds('viewer', 'commenter', 'editor');
      (storage.deleteComment as vi.Mock).mockResolvedValue({ success: true });
      expect((await remove(otherUser)).status).toBe(200);
    });

    it('an author who may comment edits and deletes', async () => {
      holds('viewer', 'commenter');
      (storage.updateComment as vi.Mock).mockResolvedValue({ ...mockComment, content: 'changed' });
      (storage.deleteComment as vi.Mock).mockResolvedValue({ success: true });
      expect((await edit(ownerUser)).status).toBe(200);
      expect((await remove(ownerUser)).status).toBe(200);
      expect(storage.checkPagePermission).toHaveBeenCalledWith(
        ownerUser.id,
        mockComment.pageId,
        'commenter'
      );
    });
  });

  describe('DELETE /api/comments/:id', () => {
    it('TC-CMT-004: owner can delete their own comment', async () => {
      const token = signToken(ownerUser);
      (storage.deleteComment as vi.Mock).mockResolvedValue({ success: true });

      const response = await request(app)
        .delete(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token));

      expect(response.status).toBe(200);
      expect(response.body.message).toBe('Comment deleted successfully');
      expect(storage.deleteComment).toHaveBeenCalledWith(mockComment.id);
    });

    it('TC-CMT-004b: a non-author who cannot view the page gets 404 on delete', async () => {
      const token = signToken(otherUser);
      (storage.checkPagePermission as vi.Mock).mockResolvedValue(false);

      const response = await request(app)
        .delete(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token));

      expect(response.status).toBe(404);
    });

    it('TC-CMT-004c: a platform admin who is neither author nor page editor cannot delete (D6)', async () => {
      const token = signToken(adminUser);
      (storage.checkPagePermission as vi.Mock).mockImplementation(
        async (_userId: number, _pageId: number, level: string) => level === 'viewer'
      );

      const response = await request(app)
        .delete(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token));

      expect(response.status).toBe(403);
      expect(storage.deleteComment).not.toHaveBeenCalled();
    });

    it('TC-CMT-004e: an author who can no longer read the page gets 404, as for an unknown comment', async () => {
      const token = signToken(ownerUser);
      (storage.checkPagePermission as vi.Mock).mockResolvedValue(false);

      const response = await request(app)
        .delete(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token));

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ message: 'Comment not found' });
      expect(storage.deleteComment).not.toHaveBeenCalled();
    });

    it('TC-CMT-004f: a page editor who is not the author still deletes', async () => {
      const token = signToken(otherUser);
      (storage.checkPagePermission as vi.Mock).mockResolvedValue(true);
      (storage.deleteComment as vi.Mock).mockResolvedValue({ success: true });

      const response = await request(app)
        .delete(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token));

      expect(response.status).toBe(200);
    });

    it('TC-CMT-004c2: a token claiming the admin role gives no access to the comment', async () => {
      (storage.checkPagePermission as vi.Mock).mockResolvedValue(false);
      const token = signToken({ ...otherUser, role: 'admin' });

      const response = await request(app)
        .delete(`/api/comments/${mockComment.id}`)
        .set('Cookie', authCookie(token));

      expect(response.status).toBe(404);
      expect(storage.deleteComment).not.toHaveBeenCalled();
    });

    it('TC-CMT-004d: cannot delete without authentication', async () => {
      const response = await request(app).delete(`/api/comments/${mockComment.id}`);

      expect(response.status).toBe(401);
    });
  });

  // ==================== P4: Display name normalization (storage-level) ====================
  // These tests exercise the ACTUAL DBStorage.getCommentsByPageId mapper logic by
  // bypassing the module-level mock via vi.importActual and injecting a mock Drizzle db.
  // No mock is used for getCommentsByPageId itself — the real implementation runs.
  describe('DBStorage.getCommentsByPageId — P4: display name normalization', () => {
    const baseRow = {
      id: 101,
      content: 'Test comment',
      author: 'original@test.com',
      authorUserId: ownerUser.id,
      pageId: pageId,
      parentId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    it('TC-CMT-P4-001: dynamically reflects the latest user name after a rename (rename regression)', async () => {
      const { DBStorage } = await vi.importActual<any>('../storage.js');

      // Step 1: Insert a mock user with 'Old Name' and a comment authored by that user.
      const rowsBeforeRename = [{ ...baseRow, _resolvedName: 'Old Name', _resolvedIsActive: true }];

      // Step 2: Simulate updating the user's record in the database to 'New Name'.
      // The JOIN will now resolve the latest name from the users table.
      const rowsAfterRename = [{ ...baseRow, _resolvedName: 'New Name', _resolvedIsActive: true }];

      const mockDb = {
        select: vi.fn().mockReturnThis(),
        from: vi.fn().mockReturnThis(),
        leftJoin: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi
          .fn()
          .mockResolvedValueOnce(rowsBeforeRename) // fetch before rename
          .mockResolvedValueOnce(rowsAfterRename), // fetch after rename
      };
      const instance = Object.create(DBStorage.prototype);
      instance.db = mockDb;

      // Fetch before rename — should reflect 'Old Name'
      const resultBefore = await instance.getCommentsByPageId(pageId);
      expect(resultBefore[0].author).toBe('Old Name');

      // Fetch after rename — JOIN must return the updated name 'New Name'
      const resultAfter = await instance.getCommentsByPageId(pageId);

      expect(resultAfter[0].author).toBe('New Name');
      expect(resultAfter[0].authorUserId).toBe(ownerUser.id);
    });

    it('TC-CMT-P4-002: returns "Unknown User" when the comment author has been deleted', async () => {
      const { DBStorage } = await vi.importActual<any>('../storage.js');
      // Deleted user: ON DELETE SET NULL makes authorUserId null; LEFT JOIN finds no row
      const rows = [
        { ...baseRow, authorUserId: null, _resolvedName: null, _resolvedIsActive: null },
      ];
      const mockDb = {
        select: vi.fn().mockReturnThis(),
        from: vi.fn().mockReturnThis(),
        leftJoin: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockResolvedValue(rows),
      };
      const instance = Object.create(DBStorage.prototype);
      instance.db = mockDb;

      const result = await instance.getCommentsByPageId(pageId);

      expect(result[0].author).toBe('Unknown User');
      expect(result[0].authorUserId).toBeNull();
    });

    it('TC-CMT-P4-003: returns "Unknown User" when the comment author is inactive/withdrawn', async () => {
      const { DBStorage } = await vi.importActual<any>('../storage.js');
      // Inactive user: user row still exists but isActive = false
      const rows = [
        {
          ...baseRow,
          authorUserId: ownerUser.id,
          _resolvedName: 'Withdrawn Person',
          _resolvedIsActive: false,
        },
      ];
      const mockDb = {
        select: vi.fn().mockReturnThis(),
        from: vi.fn().mockReturnThis(),
        leftJoin: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockResolvedValue(rows),
      };
      const instance = Object.create(DBStorage.prototype);
      instance.db = mockDb;

      const result = await instance.getCommentsByPageId(pageId);

      expect(result[0].author).toBe('Unknown User');
      // authorUserId is still present — the user row exists but is deactivated
      expect(result[0].authorUserId).toBe(ownerUser.id);
    });
  });
});
