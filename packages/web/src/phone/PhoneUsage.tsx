import { useState } from 'react';
import { AGENT_KINDS, agentLabel, type AgentKind } from '@agentpwa/shared';
import type { UsageInfo } from '@agentpwa/hub/api';
import { UsageBar, usageColor, usageSuffix } from '../components/common.tsx';
import { AgentIcon } from '../components/Icons.tsx';
import { autoScrollbar } from '../lib/autoScrollbar.ts';
import { resetLabel } from '../lib/format.ts';
import { t } from '../lib/lang.ts';
import { usageSnapshot } from '../lib/overview.ts';
import { useStore } from '../lib/store.ts';
import { PhoneSheet } from './PhoneSheet.tsx';

type Reading = ReturnType<typeof usageSnapshot>;

function percentText(row: Reading) {
  return row.percent === undefined ? '—' : Math.round(row.percent) + '%';
}

// 同じ期間に複数の枠がある場合は通常枠を優先し、個別の枠も詳細にはすべて残す。
function summary(rows: Reading[], agent: AgentKind): Reading[] {
  return ['/5h', '/w'].flatMap(period => {
    const matches = rows.filter(row => usageSuffix(row) === period);
    const normal = matches.find(row => /^(5時間|セッション枠|週間|week)/i.test(row.label)
      || row.label.toLowerCase().startsWith(agentLabel(agent).toLowerCase() + ' '));
    return matches.length ? [normal ?? matches[0]] : [];
  });
}

function UsageDetails({ agent, usage, now, close }: {
  agent: AgentKind; usage: UsageInfo[]; now: number; close: () => void;
}) {
  const name = agentLabel(agent);
  return (
    <PhoneSheet label={name + t(' の利用枠', ' limits')} icon={<AgentIcon agent={agent} size={18} />} close={close}>
      <div className="dialog-body phone-usage-details" {...autoScrollbar}>
        <p className="muted">{t(name + ' を使う全プロジェクトで共通です。', 'Shared across all projects using ' + name + '.')}</p>
        {usage.map(raw => {
          const row = usageSnapshot(raw, now);
          const reset = resetLabel(row.resetsAt, now);
          const left = row.percent === undefined ? '—' : Math.max(0, 100 - Math.round(row.percent)) + '%';
          return (
            <section key={row.label}>
              <div>
                <strong>{row.label}</strong>
                <span>{t('使用率 ', 'Used ')}{percentText(row)}</span>
                <b>{t('残り ', 'Left ')}{left}</b>
              </div>
              <UsageBar usage={row} />
              <div className="muted">
                <span>{row.expired ? t('更新待ち', 'Awaiting update') : reset?.full}</span>
                {row.receivedAt && <span>{t('受信 ', 'Received ')}{new Date(row.receivedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
              </div>
            </section>
          );
        })}
      </div>
    </PhoneSheet>
  );
}

export function PhoneUsage({ agent, now }: { agent?: AgentKind; now: number }) {
  const usage = useStore(s => s.usage);
  const [open, setOpen] = useState<AgentKind | null>(null);
  const agents = (agent ? [agent] : AGENT_KINDS).filter(a => usage[a]?.length);
  if (!agents.length) return null;
  return (
    <>
      <div className={agent ? 'phone-usage' : 'phone-usage all-agents'}>
        {agents.map(a => {
          const rows = summary(usage[a].map(u => usageSnapshot(u, now)), a);
          const label = rows.map(u => u.label + ' ' + (u.expired ? t('更新待ち', 'Awaiting update') : percentText(u))).join(', ');
          return (
            <button type="button" key={a} aria-haspopup="dialog" aria-expanded={open === a}
              aria-label={agentLabel(a) + t(' 使用率 ', ' usage ') + label} onClick={() => setOpen(a)}>
              {!agent && <AgentIcon agent={a} size={14} />}
              {!rows.length && '…'}
              {rows.map(row => (
                <span className="phone-meter" key={row.label}>
                  <small>{usageSuffix(row) === '/5h' ? '5h' : t('週', '1w')}</small>
                  <b>{percentText(row)}</b>
                  <span className="usage-bar">
                    {row.percent !== undefined && <span style={{ width: Math.min(100, row.percent) + '%', background: usageColor(row.percent) }} />}
                  </span>
                </span>
              ))}
            </button>
          );
        })}
      </div>
      {open && <UsageDetails agent={open} usage={usage[open] ?? []} now={now} close={() => setOpen(null)} />}
    </>
  );
}
