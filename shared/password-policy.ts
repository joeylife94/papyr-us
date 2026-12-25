/**
 * The password rule of sign-up, password change and password reset, shared with the pages that
 * set a password.
 */
export type PasswordProblem = 'length' | 'classes';

export function passwordProblem(password: unknown): PasswordProblem | null {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return 'length';
  }
  if (
    !/[a-zA-Z]/.test(password) ||
    !/[0-9]/.test(password) ||
    !/[!@#$%^&*(),.?":{}|<>]/.test(password)
  ) {
    return 'classes';
  }
  return null;
}
