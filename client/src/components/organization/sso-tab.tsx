import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Globe, KeyRound, ShieldCheck, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/hooks/use-toast';
import { organizationRequest } from './api';
import { organizationErrorText } from './messages';

interface OidcConfigView {
  enabled: boolean;
  ssoRequired: boolean;
  jitProvisioning: boolean;
  issuerUrl: string;
  clientId: string;
  hasClientSecret: boolean;
  scopes: string;
  updatedAt: string;
}

interface OrganizationDomainView {
  id: number;
  domain: string;
  txtRecord: string;
  verified: boolean;
  verifiedAt: string | null;
  createdAt: string;
}

interface SsoResponse {
  config: OidcConfigView | null;
  domains: OrganizationDomainView[];
}

export function SsoTab({ userId }: { userId: number }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const [domainInput, setDomainInput] = useState('');
  const [issuerUrl, setIssuerUrl] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [scopes, setScopes] = useState('openid email profile');
  const [enabled, setEnabled] = useState(false);
  const [jitProvisioning, setJitProvisioning] = useState(true);
  const [ssoRequired, setSsoRequired] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [domainError, setDomainError] = useState<string | null>(null);

  const { data, isLoading, isError, error } = useQuery<SsoResponse>({
    queryKey: ['/api/organization/sso', userId],
    queryFn: () => organizationRequest<SsoResponse>('/api/organization/sso'),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  useEffect(() => {
    if (!data?.config) return;
    setIssuerUrl(data.config.issuerUrl);
    setClientId(data.config.clientId);
    setScopes(data.config.scopes);
    setEnabled(data.config.enabled);
    setJitProvisioning(data.config.jitProvisioning);
    setSsoRequired(data.config.ssoRequired);
  }, [data?.config]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['/api/organization/sso', userId] });

  const saveOidc = useMutation({
    mutationFn: () =>
      organizationRequest<{ config: OidcConfigView }>('/api/organization/sso', {
        method: 'PUT',
        body: {
          enabled,
          ssoRequired,
          jitProvisioning,
          issuerUrl: issuerUrl.trim(),
          clientId: clientId.trim(),
          ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
          scopes: scopes.trim() || 'openid email profile',
        },
      }),
    onSuccess: () => {
      setClientSecret('');
      setFormError(null);
      void refresh();
      toast({ title: 'OIDC SSO 설정을 저장했습니다' });
    },
    onError: (err) => setFormError(organizationErrorText(err)),
  });

  const addDomain = useMutation({
    mutationFn: (domain: string) =>
      organizationRequest<OrganizationDomainView>('/api/organization/domains', {
        method: 'POST',
        body: { domain },
      }),
    onSuccess: (created) => {
      setDomainInput('');
      setDomainError(null);
      void refresh();
      toast({ title: '도메인을 추가했습니다', description: created.domain });
    },
    onError: (err) => setDomainError(organizationErrorText(err)),
  });

  const verifyDomain = useMutation({
    mutationFn: (id: number) =>
      organizationRequest<OrganizationDomainView>(`/api/organization/domains/${id}/verify`, {
        method: 'POST',
      }),
    onSuccess: (verified) => {
      setDomainError(null);
      void refresh();
      toast({ title: '도메인 인증이 완료되었습니다', description: verified.domain });
    },
    onError: (err) => setDomainError(organizationErrorText(err)),
  });

  const removeDomain = useMutation({
    mutationFn: (id: number) =>
      organizationRequest(`/api/organization/domains/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setDomainError(null);
      void refresh();
      toast({ title: '도메인을 삭제했습니다' });
    },
    onError: (err) => setDomainError(organizationErrorText(err)),
  });

  if (isLoading) {
    return (
      <p className="text-sm text-foreground-secondary" data-testid="sso-loading">
        SSO 설정을 불러오는 중…
      </p>
    );
  }
  if (isError) {
    return (
      <p className="text-sm text-destructive" role="alert" data-testid="sso-error">
        {organizationErrorText(error)}
      </p>
    );
  }

  const domains = data?.domains ?? [];
  const hasVerifiedDomain = domains.some((d) => d.verified);

  return (
    <div className="max-w-2xl space-y-8" data-testid="organization-sso-tab">
      <section className="space-y-4">
        <div className="flex items-center gap-2">
          <Globe className="h-5 w-5 text-highlight" />
          <h2 className="text-lg font-semibold text-foreground">인증된 이메일 도메인</h2>
        </div>
        <p className="text-sm text-foreground-secondary">
          도메인을 추가한 뒤 DNS TXT 레코드를 등록하고 인증 버튼을 누르면 해당 도메인 이메일로 OIDC
          로그인 라우팅과 SSO 강제가 활성화됩니다.
        </p>

        <form
          className="flex flex-col gap-2 sm:flex-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!domainInput.trim()) return;
            addDomain.mutate(domainInput.trim());
          }}
        >
          <Input
            value={domainInput}
            placeholder="example.com"
            onChange={(e) => setDomainInput(e.target.value)}
            data-testid="sso-domain-input"
          />
          <Button type="submit" disabled={addDomain.isPending} data-testid="sso-domain-add">
            도메인 추가
          </Button>
        </form>

        {domainError ? (
          <p className="text-sm text-destructive" role="alert" data-testid="sso-domain-error">
            {domainError}
          </p>
        ) : null}

        {domains.length === 0 ? (
          <p className="text-sm text-foreground-secondary" data-testid="sso-domains-empty">
            등록된 도메인이 없습니다.
          </p>
        ) : (
          <div className="divide-y divide-border rounded-md border border-border">
            {domains.map((d) => (
              <div key={d.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-sm font-medium">{d.domain}</span>
                    {d.verified ? (
                      <Badge variant="default" className="gap-1">
                        <CheckCircle2 className="h-3 w-3" />
                        인증됨
                      </Badge>
                    ) : (
                      <Badge variant="outline">인증 대기</Badge>
                    )}
                  </div>
                  {!d.verified ? (
                    <p className="font-mono text-xs text-foreground-secondary">
                      TXT 레코드: {d.txtRecord}
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  {!d.verified ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={verifyDomain.isPending}
                      onClick={() => verifyDomain.mutate(d.id)}
                      data-testid={`sso-domain-verify-${d.id}`}
                    >
                      DNS 인증
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={removeDomain.isPending}
                    onClick={() => removeDomain.mutate(d.id)}
                    aria-label={`${d.domain} 삭제`}
                    data-testid={`sso-domain-delete-${d.id}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-4">
        <div className="flex items-center gap-2">
          <KeyRound className="h-5 w-5 text-highlight" />
          <h2 className="text-lg font-semibold text-foreground">OIDC 제공자 설정</h2>
        </div>

        <form
          className="space-y-4 rounded-md border border-border p-4"
          onSubmit={(e) => {
            e.preventDefault();
            saveOidc.mutate();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="oidc-issuer">Issuer URL (HTTPS)</Label>
            <Input
              id="oidc-issuer"
              value={issuerUrl}
              placeholder="https://accounts.google.com"
              onChange={(e) => setIssuerUrl(e.target.value)}
              required
              data-testid="sso-issuer-input"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="oidc-client-id">Client ID</Label>
            <Input
              id="oidc-client-id"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              required
              data-testid="sso-client-id-input"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="oidc-client-secret">
              Client Secret{' '}
              {data?.config?.hasClientSecret ? '(저장됨 — 변경할 때만 입력)' : '(필수)'}
            </Label>
            <Input
              id="oidc-client-secret"
              type="password"
              value={clientSecret}
              placeholder={data?.config?.hasClientSecret ? '••••••••••••' : ''}
              onChange={(e) => setClientSecret(e.target.value)}
              required={!data?.config?.hasClientSecret}
              data-testid="sso-client-secret-input"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="oidc-scopes">Scopes</Label>
            <Input
              id="oidc-scopes"
              value={scopes}
              onChange={(e) => setScopes(e.target.value)}
              data-testid="sso-scopes-input"
            />
          </div>

          <div className="space-y-3 pt-2">
            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="oidc-enabled">OIDC SSO 활성화</Label>
                <p className="text-xs text-foreground-secondary">
                  인증된 도메인 사용자가 OIDC로 로그인할 수 있게 합니다.
                </p>
              </div>
              <Switch
                id="oidc-enabled"
                checked={enabled}
                onCheckedChange={setEnabled}
                data-testid="sso-enabled-switch"
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="oidc-jit">JIT 자동 계정 생성</Label>
                <p className="text-xs text-foreground-secondary">
                  인증된 도메인의 첫 OIDC 로그인 시 자동으로 조직 구성원 계정을 생성합니다.
                </p>
              </div>
              <Switch
                id="oidc-jit"
                checked={jitProvisioning}
                onCheckedChange={setJitProvisioning}
                data-testid="sso-jit-switch"
              />
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <Label htmlFor="oidc-required" className="flex items-center gap-1.5">
                  <ShieldCheck className="h-4 w-4 text-highlight" />
                  SSO 로그인 강제 (비밀번호 로그인 차단)
                </Label>
                <p className="text-xs text-foreground-secondary">
                  활성화하려면 OIDC SSO가 켜져 있고 인증된 도메인이 1개 이상 필요합니다.
                </p>
              </div>
              <Switch
                id="oidc-required"
                checked={ssoRequired}
                disabled={!enabled || !hasVerifiedDomain}
                onCheckedChange={setSsoRequired}
                data-testid="sso-required-switch"
              />
            </div>
          </div>

          {formError ? (
            <p className="text-sm text-destructive" role="alert" data-testid="sso-form-error">
              {formError}
            </p>
          ) : null}

          <Button type="submit" disabled={saveOidc.isPending} data-testid="sso-save">
            {saveOidc.isPending ? '저장 중…' : 'OIDC 설정 저장'}
          </Button>
        </form>
      </section>
    </div>
  );
}
