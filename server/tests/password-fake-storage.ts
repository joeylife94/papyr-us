/**
 * One account in memory behind the storage methods and queries that sessions and passwords use.
 * The SQL, the locks and single use are proven on real Postgres by
 * tests/integration-layer4/password-reset.test.ts.
 */
import { vi } from 'vitest';
import bcrypt from 'bcryptjs';
import { buildMockStorage } from './test-storage-helper';

export const PASSWORD = 'Old-password1!';
export const NEW_PASSWORD = 'New-password2!';

/** A time after `previous`, as the storage gives every password change. */
export const laterThan = (previous: Date | null) =>
  new Date(Math.max(Date.now(), (previous?.getTime() ?? 0) + 1));

export type FakeAccount = {
  id: number;
  name: string;
  email: string;
  hashedPassword: string | null;
  isActive: boolean;
  passwordChangedAt: Date | null;
};

export async function fakeAccountStorage(actualStorageModule: unknown, seed: Partial<FakeAccount>) {
  const account: FakeAccount = {
    id: 7,
    name: 'Reader',
    email: 'reader@example.com',
    hashedPassword: await bcrypt.hash(PASSWORD, 4),
    isActive: true,
    passwordChangedAt: null,
    ...seed,
  };
  const links = new Map<string, { expiresAt: number; used: boolean }>();
  const storage: any = buildMockStorage(actualStorageModule);
  const write = (hashedPassword: string) => {
    account.hashedPassword = hashedPassword;
    account.passwordChangedAt = laterThan(account.passwordChangedAt);
    links.forEach((link) => (link.used = true));
    return account.passwordChangedAt;
  };

  const matches = (id: number) => (id === account.id ? { ...account } : undefined);
  storage.getUserAccount = vi.fn(async (id: number) => matches(id));
  storage.findAccountForPasswordReset = vi.fn(async (email: string) =>
    email.toLowerCase() === account.email
      ? {
          id: account.id,
          email: account.email,
          isActive: account.isActive,
          hasPassword: account.hashedPassword !== null,
        }
      : undefined
  );
  storage.issuePasswordResetToken = vi.fn(async (_id: number, hash: string, lifetime: number) => {
    links.set(hash, { expiresAt: Date.now() + lifetime, used: false });
    return true;
  });
  storage.resetPasswordWithToken = vi.fn(async (hash: string, hashedPassword: string) => {
    const link = links.get(hash);
    if (!link || link.used || link.expiresAt <= Date.now() || !account.isActive) return null;
    write(hashedPassword);
    return account.id;
  });
  storage.changePassword = vi.fn(async (_id: number, checked: string, hashedPassword: string) => {
    if (checked !== account.hashedPassword) return null;
    return write(hashedPassword);
  });
  storage.getUnreadNotificationCount = vi.fn(async () => 0);
  storage.getUserOrganizationId = vi.fn(async () => 1);
  storage.getNotificationRecipientOrganizationId = vi.fn(async () => 1);

  // Sign-in, refresh, /me and the password form read the account with queries of their own
  storage.db = {
    select: () => ({ from: () => ({ where: async () => [{ ...account }] }) }),
    update: () => ({
      set: (values: Partial<FakeAccount>) => ({
        where: async () => {
          Object.assign(account, values);
        },
      }),
    }),
  };
  return { storage, account, links };
}
