import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/hooks/useAuth';
import { toast } from '@/hooks/use-toast';
import { tokenFromHash } from '@/components/organization/invitation-options';
import { passwordProblem } from '@shared/password-policy';

/**
 * The page behind a password reset link. The token is in the URL fragment
 * (`/reset-password#token=...`), which a browser never sends to the server. It is taken out of
 * the address bar at once, kept in this page's memory only, and sent only in a POST body.
 */

const PASSWORD_RULE = '8~128자이며 영문자, 숫자, 특수문자를 하나 이상 넣으세요.';

type Errors = { password?: string; confirmation?: string; form?: string };

export default function ResetPasswordPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const { logout } = useAuth();
  const [token, setToken] = useState<string | null>(() => tokenFromHash(location.hash));
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [sending, setSending] = useState(false);
  const [unusable, setUnusable] = useState(false);

  useEffect(() => {
    if (!location.hash) return;
    const fromHash = tokenFromHash(location.hash);
    if (fromHash) {
      // Another link opened in this tab replaces the one before it
      setToken(fromHash);
      setUnusable(false);
      setErrors({});
    }
    navigate(location.pathname, { replace: true });
  }, [location.hash, location.pathname, navigate]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const found: Errors = {};
    if (passwordProblem(password)) found.password = PASSWORD_RULE;
    if (password !== confirmation) found.confirmation = '두 비밀번호가 같지 않습니다.';
    setErrors(found);
    if (found.password || found.confirmation) {
      document.getElementById(found.password ? 'new-password' : 'confirm-password')?.focus();
      return;
    }
    setSending(true);
    try {
      const response = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ token, password }),
      });
      if (response.ok) {
        // This browser's own session, whoever it belongs to, ends here with what it had loaded
        await logout();
        toast({ title: '비밀번호를 바꿨습니다', description: '새 비밀번호로 로그인하세요.' });
        navigate('/login', { replace: true });
        return;
      }
      const body = await response.json().catch(() => ({}));
      if (body.code === 'reset_link_invalid') setUnusable(true);
      else if (body.code === 'password_policy') setErrors({ password: PASSWORD_RULE });
      else if (response.status === 429) {
        setErrors({ form: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.' });
      } else setErrors({ form: '비밀번호를 바꾸지 못했습니다. 다시 시도하세요.' });
    } catch {
      setErrors({ form: '비밀번호를 바꾸지 못했습니다. 연결을 확인하고 다시 시도하세요.' });
    }
    setSending(false);
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-md space-y-6 rounded-lg bg-card p-6 text-card-foreground shadow-md sm:p-8">
        <h1 className="text-center text-2xl font-bold">새 비밀번호 정하기</h1>

        {!token || unusable ? (
          <div className="space-y-4">
            <p role="alert" className="text-sm text-destructive" data-testid="reset-link-unusable">
              이 재설정 링크는 사용할 수 없습니다. 링크가 올바르지 않거나, 만료되었거나, 이미
              사용되었을 수 있습니다.
            </p>
            <Button className="w-full" asChild>
              <Link to="/forgot-password">새 링크 요청</Link>
            </Button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4" noValidate>
            <div className="space-y-1">
              <Label htmlFor="new-password">새 비밀번호</Label>
              <Input
                id="new-password"
                type="password"
                autoComplete="new-password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-invalid={errors.password ? true : undefined}
                aria-describedby="new-password-rule"
                className="bg-input"
              />
              <p
                id="new-password-rule"
                role={errors.password ? 'alert' : undefined}
                className={`text-sm ${errors.password ? 'text-destructive' : 'text-muted-foreground'}`}
              >
                {PASSWORD_RULE}
              </p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="confirm-password">새 비밀번호 확인</Label>
              <Input
                id="confirm-password"
                type="password"
                autoComplete="new-password"
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
                aria-invalid={errors.confirmation ? true : undefined}
                aria-describedby={errors.confirmation ? 'confirm-password-error' : undefined}
                className="bg-input"
              />
              {errors.confirmation && (
                <p id="confirm-password-error" role="alert" className="text-sm text-destructive">
                  {errors.confirmation}
                </p>
              )}
            </div>
            {errors.form && (
              <p role="alert" className="text-sm text-destructive">
                {errors.form}
              </p>
            )}
            <Button type="submit" className="w-full" disabled={sending}>
              비밀번호 바꾸기
            </Button>
          </form>
        )}

        <p className="text-center text-sm">
          <Link
            to="/login"
            className="inline-flex min-h-6 items-center font-medium text-highlight hover:underline"
          >
            로그인으로 돌아가기
          </Link>
        </p>
      </div>
    </div>
  );
}
