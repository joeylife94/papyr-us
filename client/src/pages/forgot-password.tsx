import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/** Asks for a password reset mail. What it says after sending is the same for every address. */
export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [state, setState] = useState<'form' | 'sending' | 'sent'>('form');
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setState('sending');
    try {
      const response = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email }),
      });
      if (response.ok) {
        setState('sent');
        return;
      }
      setError(
        response.status === 429
          ? '요청이 너무 많습니다. 잠시 후 다시 시도하세요.'
          : '요청을 보내지 못했습니다. 다시 시도하세요.'
      );
    } catch {
      setError('요청을 보내지 못했습니다. 연결을 확인하고 다시 시도하세요.');
    }
    setState('form');
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-md space-y-6 rounded-lg bg-card p-6 text-card-foreground shadow-md sm:p-8">
        <h1 className="text-center text-2xl font-bold">비밀번호 재설정</h1>

        {/* Always present, so that screen readers announce the text when it appears */}
        <p
          role="status"
          className={state === 'sent' ? 'text-sm' : 'sr-only'}
          data-testid="forgot-password-sent"
        >
          {state === 'sent' &&
            '이 주소의 계정이 있으면 다음에 할 일을 알려 주는 메일을 보냅니다. 메일이 오지 않으면 이 서버의 운영자에게 문의하세요.'}
        </p>

        {state !== 'sent' && (
          <form onSubmit={handleSubmit} className="space-y-4">
            <p className="text-sm text-muted-foreground">
              계정의 이메일 주소를 입력하면 재설정 링크를 메일로 보냅니다. 메일이 오지 않으면 이
              서버의 운영자에게 문의하세요.
            </p>
            <div>
              <Label htmlFor="forgot-email">이메일</Label>
              <Input
                id="forgot-email"
                type="email"
                autoComplete="email"
                autoFocus
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                maxLength={255}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? 'forgot-error' : undefined}
                className="bg-input"
              />
            </div>
            {error && (
              <p id="forgot-error" role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <Button type="submit" className="w-full" disabled={state === 'sending'}>
              재설정 메일 받기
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
