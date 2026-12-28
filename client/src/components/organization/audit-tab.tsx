import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, RefreshCw } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { organizationRequest } from './api';
import { organizationErrorText } from './messages';

interface AuditEventItem {
  id: number;
  organizationId: number;
  actorUserId: number | null;
  actorEmail: string | null;
  eventType: string;
  targetType: string;
  targetId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

interface AuditListResponse {
  events: AuditEventItem[];
  nextCursor: number | null;
  retentionDays: number;
}

const EVENT_TYPE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: '전체 이벤트' },
  { value: 'auth.login.succeeded', label: '로그인 성공' },
  { value: 'auth.login.failed', label: '로그인 실패' },
  { value: 'auth.register', label: '회원가입' },
  { value: 'auth.logout', label: '로그아웃' },
  { value: 'auth.password.changed', label: '비밀번호 변경' },
  { value: 'auth.password.reset', label: '비밀번호 재설정' },
  { value: 'organization.settings.updated', label: '조직 설정 변경' },
  { value: 'organization.member.role_changed', label: '조직 역할 변경' },
  { value: 'organization.member.ai_access_changed', label: '구성원 AI 권한 변경' },
  { value: 'organization.member.removed', label: '구성원 제거' },
  { value: 'organization.invitation.created', label: '초대 생성' },
  { value: 'organization.invitation.revoked', label: '초대 취소' },
  { value: 'organization.invitation.accepted', label: '초대 수락' },
  { value: 'team.member.added', label: '팀 구성원 추가' },
  { value: 'team.member.role_changed', label: '팀 역할 변경' },
  { value: 'team.member.removed', label: '팀 구성원 제거' },
  { value: 'page.permission.granted', label: '페이지 권한 부여' },
  { value: 'page.permission.revoked', label: '페이지 권한 회수' },
  { value: 'page.public_link.created', label: '공개 링크 생성' },
  { value: 'page.public_link.revoked', label: '공개 링크 삭제' },
  { value: 'page.created', label: '페이지 생성' },
  { value: 'page.updated', label: '페이지 수정' },
  { value: 'page.deleted', label: '페이지 삭제' },
  { value: 'page.restored', label: '페이지 복원' },
  { value: 'page.moved', label: '페이지 이동' },
];

function buildQueryParams(filters: {
  eventType: string;
  q: string;
  from: string;
  to: string;
  beforeId?: number | null;
  format?: 'json' | 'csv';
}): string {
  const params = new URLSearchParams();
  if (filters.format) params.set('format', filters.format);
  if (filters.eventType) params.set('eventType', filters.eventType);
  if (filters.q.trim()) params.set('q', filters.q.trim());
  if (filters.from) params.set('from', `${filters.from}T00:00:00.000Z`);
  if (filters.to) params.set('to', `${filters.to}T23:59:59.999Z`);
  if (filters.beforeId) params.set('beforeId', String(filters.beforeId));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export function AuditTab({ userId }: { userId: number }) {
  const [eventType, setEventType] = useState('');
  const [q, setQ] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [beforeId, setBeforeId] = useState<number | null>(null);

  const queryString = buildQueryParams({ eventType, q, from, to, beforeId });

  const { data, isLoading, isError, error, refetch } = useQuery<AuditListResponse>({
    queryKey: ['/api/organization/audit-events', userId, queryString],
    queryFn: () => organizationRequest<AuditListResponse>(`/api/organization/audit-events${queryString}`),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  const exportUrl = (format: 'json' | 'csv') =>
    `/api/organization/audit-events/export${buildQueryParams({ eventType, q, from, to, format })}`;

  const resetPaging = () => setBeforeId(null);

  return (
    <div className="space-y-4" data-testid="organization-audit-tab">
      <div className="flex flex-wrap items-end gap-3 rounded-md border border-border p-4">
        <div className="space-y-1">
          <Label htmlFor="audit-event-type">이벤트 유형</Label>
          <select
            id="audit-event-type"
            className="flex h-9 rounded-md border border-input bg-background px-3 py-1 text-sm"
            value={eventType}
            onChange={(e) => {
              setEventType(e.target.value);
              resetPaging();
            }}
            data-testid="audit-filter-event-type"
          >
            {EVENT_TYPE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <Label htmlFor="audit-search">검색 (이메일·대상 ID)</Label>
          <Input
            id="audit-search"
            value={q}
            placeholder="user@example.com"
            onChange={(e) => {
              setQ(e.target.value);
              resetPaging();
            }}
            className="w-52"
            data-testid="audit-filter-search"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="audit-from">시작일</Label>
          <Input
            id="audit-from"
            type="date"
            value={from}
            onChange={(e) => {
              setFrom(e.target.value);
              resetPaging();
            }}
            data-testid="audit-filter-from"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="audit-to">종료일</Label>
          <Input
            id="audit-to"
            type="date"
            value={to}
            onChange={(e) => {
              setTo(e.target.value);
              resetPaging();
            }}
            data-testid="audit-filter-to"
          />
        </div>

        <div className="ml-auto flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void refetch()}
            data-testid="audit-refresh"
          >
            <RefreshCw className="mr-1.5 h-4 w-4" />
            새로고침
          </Button>
          <Button type="button" variant="outline" size="sm" asChild data-testid="audit-export-csv">
            <a href={exportUrl('csv')} download="audit-events.csv">
              <Download className="mr-1.5 h-4 w-4" />
              CSV
            </a>
          </Button>
          <Button type="button" variant="outline" size="sm" asChild data-testid="audit-export-json">
            <a href={exportUrl('json')} download="audit-events.json">
              <Download className="mr-1.5 h-4 w-4" />
              JSON
            </a>
          </Button>
        </div>
      </div>

      {data ? (
        <p className="text-xs text-foreground-secondary" data-testid="audit-retention-summary">
          현재 감사 로그 보관 기간: {data.retentionDays}일 (설정 탭에서 변경 가능)
        </p>
      ) : null}

      {isLoading ? (
        <p className="text-sm text-foreground-secondary" data-testid="audit-loading">
          감사 로그를 불러오는 중…
        </p>
      ) : isError ? (
        <p className="text-sm text-destructive" role="alert" data-testid="audit-error">
          {organizationErrorText(error)}
        </p>
      ) : !data || data.events.length === 0 ? (
        <p className="text-sm text-foreground-secondary" data-testid="audit-empty">
          조건에 맞는 감사 이벤트가 없습니다.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full text-left text-sm" data-testid="audit-events-table">
            <thead className="border-b border-border bg-muted/40 text-xs text-foreground-secondary">
              <tr>
                <th className="px-3 py-2">시각</th>
                <th className="px-3 py-2">이벤트</th>
                <th className="px-3 py-2">행위자</th>
                <th className="px-3 py-2">대상</th>
                <th className="px-3 py-2">IP</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {data.events.map((event) => (
                <tr key={event.id}>
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-foreground-secondary">
                    {new Date(event.createdAt).toLocaleString()}
                  </td>
                  <td className="px-3 py-2">
                    <Badge variant="outline" className="font-mono text-xs">
                      {event.eventType}
                    </Badge>
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {event.actorEmail ?? (event.actorUserId ? `#${event.actorUserId}` : '시스템')}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">
                    {event.targetType}
                    {event.targetId ? `:${event.targetId}` : ''}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs text-foreground-secondary">
                    {event.ipAddress ?? '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data && (beforeId !== null || data.nextCursor !== null) ? (
        <div className="flex items-center justify-between pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={beforeId === null}
            onClick={() => setBeforeId(null)}
            data-testid="audit-first-page"
          >
            최신으로
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={data.nextCursor === null}
            onClick={() => setBeforeId(data.nextCursor)}
            data-testid="audit-next-page"
          >
            이전 기록 더 보기
          </Button>
        </div>
      ) : null}
    </div>
  );
}
