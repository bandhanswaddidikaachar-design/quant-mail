'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Globe,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  addDomain,
  createApiKey,
  getOwnerId,
  listApiKeys,
  listDomains,
  request,
  revokeApiKey,
  verifyDomain,
  type AddDomainResult,
  type ApiKeyRecord,
  type ApiKeyScope,
  type CreateApiKeyResult,
  type DomainDnsReadinessReport,
  type DomainRecord,
  type DomainStatus,
} from '@/lib/api';
import { errorMessage } from '@/lib/api-settings';

interface ActiveDomain {
  id: string;
  name: string;
  status: DomainStatus;
  records: DomainRecord['records'];
  dkimSelector?: string;
  verificationReport?: DomainDnsReadinessReport;
  updatedAt?: string;
}

interface DomainDetail extends DomainRecord {
  verificationReport?: DomainDnsReadinessReport;
}

interface DnsRecordRow {
  key: string;
  label: string;
  type: 'MX' | 'TXT';
  name: string;
  value: string;
  priority?: number;
  note: string;
}

type WizardStep = 1 | 2 | 3;

const SCOPES: Array<{ value: ApiKeyScope; label: string }> = [
  { value: 'full_access', label: 'Full access (send and manage)' },
  { value: 'sending_access', label: 'Sending only' },
  { value: 'sandbox', label: 'Sandbox test key' },
];

function domainValidationError(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (!value) return 'Enter your domain, for example company.in';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /[/:\\?#@\s]/.test(value)) {
    return 'Enter only the domain name, without https://, a port or a path.';
  }
  const candidate = value.replace(/\.$/, '');
  if (candidate.length > 253) return 'That domain name is too long.';
  const labels = candidate.split('.');
  if (labels.length < 2) return 'Include an ending such as .in or .com, for example company.in.';
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      return 'Use letters, digits and hyphens only, for example company.in.';
    }
  }
  const tld = labels[labels.length - 1] ?? '';
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) {
    return 'The ending after the last dot must be a valid TLD such as .in or .com.';
  }
  return null;
}

function fromDomainRecord(record: DomainRecord): ActiveDomain {
  return {
    id: record.domainId,
    name: record.domain,
    status: record.status,
    records: record.records,
    dkimSelector: record.dkimSelector,
    verificationReport: (record as DomainDetail).verificationReport,
    updatedAt: record.updatedAt,
  };
}

function fromCreatedDomain(created: AddDomainResult): ActiveDomain {
  const dkimName = created.records.dkim?.name ?? '';
  const selector = dkimName.endsWith('._domainkey.' + created.name)
    ? dkimName.slice(0, -('._domainkey.' + created.name).length)
    : undefined;
  return {
    id: created.id,
    name: created.name,
    status: created.status,
    records: created.records,
    dkimSelector: selector,
    updatedAt: created.createdAt,
  };
}

function statusLabel(status: DomainStatus): string {
  if (status === 'verified') return 'Verified';
  if (status === 'partial') return 'Partially verified';
  if (status === 'failed') return 'Not verified';
  return 'Pending DNS';
}

async function writeClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (typeof document !== 'undefined') {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(area);
    if (copied) return;
  }
  throw new Error('Clipboard access is not available in this browser.');
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function permissionLabel(record: ApiKeyRecord): string {
  if (record.isTest) return 'Test key';
  if (record.permission === 'full_access') return 'Full access';
  return record.permission === 'sending_access' ? 'Sending only' : 'Read and draft';
}

export default function CustomDomainWizard() {
  const [step, setStep] = useState<WizardStep>(1);
  const [domains, setDomains] = useState<DomainRecord[]>([]);
  const [domainsLoading, setDomainsLoading] = useState(true);
  const [domainsError, setDomainsError] = useState<string | null>(null);
  const [domainInput, setDomainInput] = useState('');
  const [domainInputError, setDomainInputError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [active, setActive] = useState<ActiveDomain | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verifyMessage, setVerifyMessage] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const [keys, setKeys] = useState<ApiKeyRecord[]>([]);
  const [keysLoading, setKeysLoading] = useState(true);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [keyName, setKeyName] = useState('');
  const [keyScope, setKeyScope] = useState<ApiKeyScope>('full_access');
  const [keyFormError, setKeyFormError] = useState<string | null>(null);
  const [creatingKey, setCreatingKey] = useState(false);
  const [createdKey, setCreatedKey] = useState<CreateApiKeyResult | null>(null);
  const [keyActionError, setKeyActionError] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const loadDomains = useCallback(async () => {
    setDomainsLoading(true);
    setDomainsError(null);
    try {
      const list = await listDomains();
      setDomains(list);
    } catch (err) {
      setDomainsError(errorMessage(err, 'Could not load your custom domains.'));
    } finally {
      setDomainsLoading(false);
    }
  }, []);

  const loadKeys = useCallback(async () => {
    setKeysLoading(true);
    setKeysError(null);
    try {
      const list = await listApiKeys();
      setKeys(list);
    } catch (err) {
      setKeysError(errorMessage(err, 'Could not load app passwords and API keys.'));
    } finally {
      setKeysLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDomains();
    void loadKeys();
  }, [loadDomains, loadKeys]);

  const copyValue = useCallback(async (key: string, value: string) => {
    setCopyError(null);
    try {
      await writeClipboard(value);
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 1800);
    } catch (err) {
      setCopiedKey(null);
      setCopyError(err instanceof Error ? err.message : 'Could not copy to the clipboard.');
    }
  }, []);

  const handleDomainSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creating) return;
    const problem = domainValidationError(domainInput);
    if (problem) {
      setDomainInputError(problem);
      return;
    }
    const normalized = domainInput.trim().toLowerCase().replace(/\.$/, '');
    setCreating(true);
    setDomainInputError(null);
    setVerifyError(null);
    setVerifyMessage(null);
    try {
      let existing = domains.find((entry) => entry.domain.toLowerCase() === normalized) ?? null;
      if (!existing) {
        try {
          const latest = await listDomains();
          setDomains(latest);
          existing = latest.find((entry) => entry.domain.toLowerCase() === normalized) ?? null;
        } catch {
          existing = null;
        }
      }
      if (existing) {
        setActive(fromDomainRecord(existing));
      } else {
        const created = await addDomain(normalized);
        setActive(fromCreatedDomain(created));
        try {
          const latest = await listDomains();
          setDomains(latest);
        } catch {
          setDomains((current) => current);
        }
      }
      setStep(2);
    } catch (err) {
      setDomainInputError(errorMessage(err, 'Could not add that domain.'));
    } finally {
      setCreating(false);
    }
  };

  const handleVerify = async () => {
    if (!active || verifying) return;
    setVerifying(true);
    setVerifyError(null);
    setVerifyMessage(null);
    try {
      const verified = await verifyDomain(active.id);
      let next: ActiveDomain = {
        ...active,
        status: verified.status ?? active.status,
        records: verified.records ?? active.records,
      };
      try {
        const owner = getOwnerId();
        const detailPath =
          '/v1/domains/' +
          encodeURIComponent(active.id) +
          (owner ? '?ownerId=' + encodeURIComponent(owner) : '');
        const detail = await request<DomainDetail>(detailPath);
        if (detail && typeof detail === 'object' && 'domainId' in detail) {
          next = {
            ...next,
            name: detail.domain || next.name,
            status: detail.status || next.status,
            records: detail.records || next.records,
            dkimSelector: detail.dkimSelector || next.dkimSelector,
            verificationReport: detail.verificationReport,
            updatedAt: detail.updatedAt || next.updatedAt,
          };
        }
      } catch {
        // The verify response is authoritative for status; detail adds the score report.
      }
      setActive(next);
      setStep(3);
      if (next.status === 'verified') {
        setVerifyMessage('DNS verified. QuantMail can now send as @' + next.name + '.');
      } else if (next.status === 'partial') {
        setVerifyMessage('Some DNS records are not live yet. Publish the missing records and verify again.');
      } else if (next.status === 'failed') {
        setVerifyMessage('Matching DNS records were not found yet. Publish the records above and verify again.');
      } else {
        setVerifyMessage('DNS is still pending. Changes can take time to propagate; verify again shortly.');
      }
      try {
        setDomains(await listDomains());
      } catch {
        // Keep the current list; verification already succeeded.
      }
    } catch (err) {
      setVerifyError(errorMessage(err, 'Could not verify DNS records.'));
    } finally {
      setVerifying(false);
    }
  };

  const selectExistingDomain = (record: DomainRecord) => {
    setActive(fromDomainRecord(record));
    setDomainInput(record.domain);
    setDomainInputError(null);
    setVerifyError(null);
    setVerifyMessage(null);
    setStep(record.status === 'verified' ? 3 : 2);
  };

  const recordRows = useMemo<DnsRecordRow[]>(() => {
    if (!active) return [];
    const rows: DnsRecordRow[] = [];
    active.records.mx.forEach((entry, index) => {
      rows.push({
        key: `mx-${index}`,
        label: 'MX',
        type: 'MX',
        name: entry.name,
        value: entry.value,
        priority: entry.priority,
        note: 'Routes mail for the domain to QuantMail.',
      });
    });
    rows.push({
      key: 'spf',
      label: 'SPF',
      type: 'TXT',
      name: active.records.spf.name,
      value: active.records.spf.value,
      note: 'Authorises QuantMail to send mail for the domain.',
    });
    rows.push({
      key: 'dkim',
      label: 'DKIM',
      type: 'TXT',
      name: active.records.dkim.name,
      value: active.records.dkim.value,
      note: 'Public signing key for outbound message authentication.',
    });
    rows.push({
      key: 'dmarc',
      label: 'DMARC',
      type: 'TXT',
      name: active.records.dmarc.name,
      value: active.records.dmarc.value,
      note: 'Tells receivers where to report failed authentication.',
    });
    return rows;
  }, [active]);

  const handleCreateKey = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creatingKey) return;
    const name = keyName.trim();
    if (!name) {
      setKeyFormError('Give this app password a name so you can recognise it later.');
      return;
    }
    if (name.length > 60) {
      setKeyFormError('Keep the name to 60 characters or fewer.');
      return;
    }
    setCreatingKey(true);
    setKeyFormError(null);
    setKeyActionError(null);
    try {
      const created = await createApiKey({ name, scope: keyScope });
      setCreatedKey(created);
      setKeyName('');
      try {
        setKeys(await listApiKeys());
      } catch {
        // The token is already created; the list refreshes on next load.
      }
    } catch (err) {
      setCreatedKey(null);
      setKeyFormError(errorMessage(err, 'Could not create the app password.'));
    } finally {
      setCreatingKey(false);
    }
  };

  const handleRevokeKey = async (key: ApiKeyRecord) => {
    if (revokingId) return;
    if (confirmRevokeId !== key.keyId) {
      setConfirmRevokeId(key.keyId);
      return;
    }
    setRevokingId(key.keyId);
    setKeyActionError(null);
    try {
      await revokeApiKey(key.keyId);
      setConfirmRevokeId(null);
      if (createdKey?.id === key.keyId) setCreatedKey(null);
      try {
        setKeys(await listApiKeys());
      } catch {
        setKeys((current) =>
          current.map((entry) =>
            entry.keyId === key.keyId ? { ...entry, revokedAt: new Date().toISOString() } : entry,
          ),
        );
      }
    } catch (err) {
      setKeyActionError(errorMessage(err, 'Could not revoke that app password.'));
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div className="cdw">
      <style>{`
        .cdw { display: flex; flex-direction: column; gap: 18px; color: var(--text); }
        .cdw-head { display: flex; align-items: flex-start; gap: 12px; }
        .cdw-head-icon { flex: none; display: grid; place-items: center; width: 36px; height: 36px; border-radius: 10px; border: 1px solid var(--border-soft); background: var(--card); color: var(--brand); }
        .cdw-head h3 { margin: 0; font-size: 16px; font-weight: 600; }
        .cdw-head p { margin: 4px 0 0; font-size: 12.5px; line-height: 1.5; color: var(--muted); }
        .cdw-steps { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .cdw-step { display: inline-flex; align-items: center; gap: 7px; padding: 5px 10px; border: 1px solid var(--border-soft); border-radius: 999px; background: transparent; color: var(--muted); font: inherit; font-size: 12px; cursor: pointer; transition: border-color 120ms ease, background 120ms ease, color 120ms ease, transform 140ms cubic-bezier(.2, .8, .2, 1); }
        .cdw-step:active:not(:disabled) { transform: scale(0.96); }
        .cdw-step span { display: grid; place-items: center; width: 18px; height: 18px; border-radius: 50%; background: var(--card-raised); color: var(--muted); font-size: 10.5px; font-weight: 700; }
        .cdw-step.is-active { border-color: var(--accent-line); background: var(--accent-soft); color: var(--text); }
        .cdw-step.is-active span { background: var(--brand); color: var(--brand-text); }
        .cdw-step.is-done span { background: var(--ok-soft); color: var(--ok); }
        .cdw-step:disabled { opacity: 0.55; cursor: default; }
        .cdw-step:focus-visible, .cdw-card button:focus-visible, .cdw-form button:focus-visible, .cdw-form input:focus-visible, .cdw-form select:focus-visible { outline: 2px solid var(--brand); outline-offset: 1px; }
        .cdw-card { display: flex; flex-direction: column; gap: 14px; padding: 16px; border: 1px solid var(--border-soft); border-radius: 12px; background: color-mix(in srgb, var(--card) 92%, transparent); -webkit-backdrop-filter: blur(10px) saturate(135%); backdrop-filter: blur(10px) saturate(135%); }
        .cdw-card h4 { margin: 0; font-size: 14px; font-weight: 600; }
        .cdw-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
        .cdw-muted { margin: 0; font-size: 12.5px; line-height: 1.5; color: var(--muted); }
        .cdw-form { display: flex; flex-direction: column; gap: 10px; }
        .cdw-label { display: flex; flex-direction: column; gap: 6px; font-size: 12px; font-weight: 500; color: var(--muted); }
        .cdw-input, .cdw-select { width: 100%; height: 38px; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--radius-sm, 8px); background: var(--obsidian, var(--card)); color: var(--text); font: inherit; font-size: 13px; }
        .cdw-input:focus, .cdw-select:focus { outline: none; border-color: var(--brand); box-shadow: 0 0 0 3px var(--brand-soft); }
        .cdw-input[aria-invalid='true'] { border-color: var(--danger); }
        .cdw-inline { display: flex; align-items: flex-end; gap: 8px; flex-wrap: wrap; }
        .cdw-inline > .cdw-input { flex: 1 1 220px; min-width: 0; }
        .cdw-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .cdw-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 36px; padding: 0 12px; border: 1px solid var(--border); border-radius: var(--radius-sm, 8px); background: var(--card); color: var(--text); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap; transition: background 120ms ease, border-color 120ms ease, transform 140ms cubic-bezier(.2, .8, .2, 1); }
        .cdw-btn:active:not(:disabled) { transform: scale(0.96); }
        .cdw-btn:hover:not(:disabled) { background: var(--card-hover); }
        .cdw-btn:disabled { opacity: 0.55; cursor: default; }
        .cdw-btn.primary { border-color: var(--brand); background: var(--brand); color: var(--brand-text); }
        .cdw-btn.primary:hover:not(:disabled) { background: var(--brand-hover); }
        .cdw-btn.danger { color: var(--danger); }
        .cdw-btn.danger.solid { border-color: var(--danger); background: var(--danger); color: var(--brand-text); }
        .cdw-btn.sm { min-height: 30px; padding: 0 9px; font-size: 12px; }
        .cdw-key-submit { align-self: flex-end; min-height: 38px; }
        .cdw-btn svg { width: 14px; height: 14px; flex: none; }
        .cdw-error { display: flex; align-items: flex-start; gap: 7px; margin: 0; padding: 8px 10px; border-radius: 8px; background: var(--danger-soft); color: var(--danger); font-size: 12.5px; line-height: 1.45; }
        .cdw-error svg { width: 15px; height: 15px; flex: none; margin-top: 1px; }
        .cdw-banner { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border-radius: 10px; font-size: 12.5px; line-height: 1.45; }
        .cdw-banner svg { width: 16px; height: 16px; flex: none; margin-top: 1px; }
        .cdw-banner.ok { background: var(--ok-soft); color: var(--ok); }
        .cdw-banner.warn { background: var(--warn-soft); color: var(--warn); }
        .cdw-banner.bad { background: var(--danger-soft); color: var(--danger); }
        .cdw-banner.info { background: var(--brand-soft); color: var(--text); }
        .cdw-domain-list { display: flex; flex-wrap: wrap; gap: 8px; }
        .cdw-domain-chip { display: inline-flex; align-items: center; gap: 8px; min-height: 34px; padding: 0 10px; border: 1px solid var(--border); border-radius: 999px; background: transparent; color: var(--text); font: inherit; font-size: 12.5px; cursor: pointer; transition: background 120ms ease, transform 140ms cubic-bezier(.2, .8, .2, 1); }
        .cdw-domain-chip:active:not(:disabled) { transform: scale(0.96); }
        .cdw-domain-chip:hover { background: var(--card-hover); }
        .cdw-pill { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
        .cdw-pill.verified { background: var(--ok-soft); color: var(--ok); }
        .cdw-pill.pending { background: var(--warn-soft); color: var(--warn); }
        .cdw-pill.partial { background: var(--warn-soft); color: var(--warn); }
        .cdw-pill.failed { background: var(--danger-soft); color: var(--danger); }
        .cdw-records { display: flex; flex-direction: column; gap: 10px; }
        .cdw-record { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px solid var(--border-soft); border-radius: 10px; background: var(--obsidian, var(--card)); min-width: 0; }
        .cdw-record-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .cdw-record-head strong { font-size: 12.5px; }
        .cdw-record-type { padding: 1px 7px; border-radius: 5px; background: var(--card-raised); color: var(--muted); font-family: var(--font-mono, monospace); font-size: 10.5px; font-weight: 600; }
        .cdw-record-head .cdw-copy { margin-left: auto; }
        .cdw-record-grid { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 6px 10px; font-size: 12px; align-items: start; }
        .cdw-record-grid dt { margin: 0; color: var(--dim); font-weight: 600; }
        .cdw-record-grid dd { margin: 0; min-width: 0; font-family: var(--font-mono, monospace); font-size: 11.5px; line-height: 1.5; color: var(--text); overflow-wrap: anywhere; }
        .cdw-record-note { margin: 0; font-size: 11.5px; color: var(--muted); }
        .cdw-copy { display: inline-flex; align-items: center; gap: 4px; min-height: 28px; padding: 0 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--card); color: var(--muted); font: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; transition: background 120ms ease, color 120ms ease, border-color 120ms ease, transform 140ms cubic-bezier(.2, .8, .2, 1); }
        .cdw-copy:active:not(:disabled) { transform: scale(0.96); }
        .cdw-copy:hover { background: var(--card-hover); color: var(--text); }
        .cdw-copy.copied { border-color: var(--ok); color: var(--ok); }
        .cdw-copy svg { width: 12px; height: 12px; }
        .cdw-check-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
        .cdw-check { display: flex; flex-direction: column; gap: 3px; padding: 9px 10px; border: 1px solid var(--border-soft); border-radius: 8px; background: var(--obsidian, var(--card)); font-size: 12px; }
        .cdw-check span:first-child { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; font-size: 10.5px; color: var(--muted); }
        .cdw-check small { color: var(--muted); font-size: 11.5px; line-height: 1.4; }
        .cdw-check.pass span:first-child b { color: var(--ok); }
        .cdw-check.warn span:first-child b { color: var(--warn); }
        .cdw-check.fail span:first-child b { color: var(--danger); }
        .cdw-key-box { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 12px; border: 1px solid var(--accent-line); border-radius: 10px; background: var(--accent-soft); }
        .cdw-key-box code { flex: 1 1 220px; min-width: 0; font-family: var(--font-mono, monospace); font-size: 12px; overflow-wrap: anywhere; color: var(--text); }
        .cdw-key-list { display: flex; flex-direction: column; gap: 8px; }
        .cdw-key-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 12px; border: 1px solid var(--border-soft); border-radius: 10px; background: var(--obsidian, var(--card)); }
        .cdw-key-meta { flex: 1 1 180px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
        .cdw-key-meta strong { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .cdw-key-meta small { font-size: 11.5px; color: var(--muted); overflow-wrap: anywhere; }
        .cdw-key-row.revoked { opacity: 0.65; }
        .cdw-loading { display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--muted); }
        .cdw-spin { animation: cdw-spin 0.9s linear infinite; }
        .cdw-empty { margin: 0; padding: 12px; border: 1px dashed var(--border); border-radius: 10px; font-size: 12.5px; color: var(--muted); text-align: center; }
        @keyframes cdw-spin { to { transform: rotate(360deg); } }
        @media (prefers-reduced-motion: reduce) {
          .cdw-spin { animation: none; }
          .cdw-btn, .cdw-step, .cdw-domain-chip, .cdw-copy { transition: none; transform: none !important; }
        }
        @media (max-width: 560px) {
          .cdw-card { padding: 12px; }
          .cdw-record-grid { grid-template-columns: 1fr; gap: 2px; }
          .cdw-record-grid dt { margin-top: 4px; }
          .cdw-step, .cdw-domain-chip { min-height: 44px; padding: 0 12px; }
          .cdw-btn, .cdw-btn.sm { min-height: 44px !important; padding: 0 12px; }
          .cdw-key-submit { min-height: 44px; }
          .cdw-input, .cdw-select { height: 44px; font-size: 16px; }
          .cdw-copy { min-height: 44px; padding: 0 12px; }
        }
      `}</style>

      <div className="cdw-head">
        <span className="cdw-head-icon" aria-hidden>
          <Globe size={18} />
        </span>
        <div>
          <h3>Custom Domain</h3>
          <p>
            Bring your own domain to QuantMail: add the DNS records, verify them, then create app passwords for
            third-party mail clients and integrations.
          </p>
        </div>
      </div>

      <div className="cdw-steps" role="group" aria-label="Custom domain setup steps">
        <button
          type="button"
          className={'cdw-step' + (step === 1 ? ' is-active' : '') + (active ? ' is-done' : '')}
          aria-current={step === 1 ? 'step' : undefined}
          onClick={() => setStep(1)}
        >
          <span aria-hidden>{active ? <Check size={11} /> : '1'}</span>
          Add domain
        </button>
        <button
          type="button"
          className={'cdw-step' + (step === 2 ? ' is-active' : '') + (active && active.status !== 'pending' ? ' is-done' : '')}
          aria-current={step === 2 ? 'step' : undefined}
          disabled={!active}
          onClick={() => setStep(2)}
        >
          <span aria-hidden>2</span>
          DNS records
        </button>
        <button
          type="button"
          className={'cdw-step' + (step === 3 ? ' is-active' : '') + (active?.status === 'verified' ? ' is-done' : '')}
          aria-current={step === 3 ? 'step' : undefined}
          disabled={!active}
          onClick={() => setStep(3)}
        >
          <span aria-hidden>3</span>
          Verify
        </button>
      </div>

      {step === 1 ? (
        <section className="cdw-card" aria-labelledby="cdw-step1-title">
          <div className="cdw-card-head">
            <h4 id="cdw-step1-title">Step 1 · Enter your domain</h4>
            {domainsLoading ? (
              <span className="cdw-loading" role="status">
                <Loader2 size={14} className="cdw-spin" aria-hidden />
                Loading domains
              </span>
            ) : null}
          </div>
          <p className="cdw-muted">
            Use a domain you control, such as company.in. QuantMail creates DKIM keys and DNS records for it.
          </p>
          {domainsError ? (
            <div className="cdw-error" role="alert">
              <AlertCircle aria-hidden />
              <span>{domainsError}</span>
              <button type="button" className="cdw-btn sm" onClick={() => void loadDomains()}>
                <RefreshCw aria-hidden />
                Retry
              </button>
            </div>
          ) : null}
          <form className="cdw-form" onSubmit={handleDomainSubmit} noValidate>
            <label className="cdw-label" htmlFor="cdw-domain-input">
              Custom domain
              <span className="cdw-inline">
                <input
                  id="cdw-domain-input"
                  className="cdw-input"
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="company.in"
                  value={domainInput}
                  aria-invalid={Boolean(domainInputError)}
                  aria-describedby={domainInputError ? 'cdw-domain-error' : undefined}
                  onChange={(event) => {
                    setDomainInput(event.target.value);
                    if (domainInputError) setDomainInputError(null);
                  }}
                />
                <button type="submit" className="cdw-btn primary" disabled={creating}>
                  {creating ? <Loader2 className="cdw-spin" aria-hidden /> : <Plus aria-hidden />}
                  {creating ? 'Adding…' : 'Add domain'}
                </button>
              </span>
            </label>
            {domainInputError ? (
              <p className="cdw-error" id="cdw-domain-error" role="alert">
                <AlertCircle aria-hidden />
                <span>{domainInputError}</span>
              </p>
            ) : null}
          </form>
          {domains.length > 0 ? (
            <div className="cdw-form">
              <span className="cdw-muted">Or continue with an existing domain:</span>
              <div className="cdw-domain-list">
                {domains.map((entry) => (
                  <button
                    key={entry.domainId}
                    type="button"
                    className="cdw-domain-chip"
                    onClick={() => selectExistingDomain(entry)}
                  >
                    <span>{entry.domain}</span>
                    <span className={'cdw-pill ' + entry.status}>{statusLabel(entry.status)}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {step === 2 && active ? (
        <section className="cdw-card" aria-labelledby="cdw-step2-title">
          <div className="cdw-card-head">
            <h4 id="cdw-step2-title">Step 2 · Publish DNS records for {active.name}</h4>
            <span className={'cdw-pill ' + active.status}>{statusLabel(active.status)}</span>
          </div>
          <p className="cdw-muted">
            Add these records at your DNS provider. Copy each value exactly, then run Verify DNS.
          </p>
          {copyError ? (
            <p className="cdw-error" role="alert">
              <AlertCircle aria-hidden />
              <span>{copyError}</span>
            </p>
          ) : null}
          <div className="cdw-records">
            {recordRows.map((row) => (
              <article key={row.key} className="cdw-record">
                <div className="cdw-record-head">
                  <strong>{row.label}</strong>
                  <span className="cdw-record-type">{row.type}</span>
                  {typeof row.priority === 'number' ? (
                    <span className="cdw-record-type">priority {row.priority}</span>
                  ) : null}
                  <button
                    type="button"
                    className={'cdw-copy' + (copiedKey === row.key ? ' copied' : '')}
                    aria-label={'Copy ' + row.label + ' value for ' + row.name}
                    onClick={() => void copyValue(row.key, row.value)}
                  >
                    {copiedKey === row.key ? <Check aria-hidden /> : <Copy aria-hidden />}
                    {copiedKey === row.key ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <dl className="cdw-record-grid">
                  <dt>Host</dt>
                  <dd>{row.name}</dd>
                  <dt>Value</dt>
                  <dd>{row.value}</dd>
                </dl>
                <p className="cdw-record-note">{row.note}</p>
              </article>
            ))}
          </div>
          <div className="cdw-actions">
            <button type="button" className="cdw-btn primary" onClick={() => void handleVerify()} disabled={verifying}>
              {verifying ? <Loader2 className="cdw-spin" aria-hidden /> : <ShieldCheck aria-hidden />}
              {verifying ? 'Checking DNS…' : 'Verify DNS'}
            </button>
            {verifyError ? (
              <p className="cdw-error" role="alert">
                <AlertCircle aria-hidden />
                <span>{verifyError}</span>
              </p>
            ) : null}
          </div>
        </section>
      ) : null}

      {step === 3 && active ? (
        <section className="cdw-card" aria-labelledby="cdw-step3-title">
          <div className="cdw-card-head">
            <h4 id="cdw-step3-title">Step 3 · Verification status for {active.name}</h4>
            <span className={'cdw-pill ' + active.status}>{statusLabel(active.status)}</span>
          </div>
          {verifyMessage ? (
            <div
              className={
                'cdw-banner ' +
                (active.status === 'verified' ? 'ok' : active.status === 'failed' ? 'bad' : 'warn')
              }
              role="status"
              aria-live="polite"
            >
              {active.status === 'verified' ? <ShieldCheck aria-hidden /> : <AlertCircle aria-hidden />}
              <span>{verifyMessage}</span>
            </div>
          ) : null}
          {verifyError ? (
            <p className="cdw-error" role="alert">
              <AlertCircle aria-hidden />
              <span>{verifyError}</span>
            </p>
          ) : null}
          {active.verificationReport ? (
            <>
              <div className="cdw-banner info">
                <ShieldCheck aria-hidden />
                <span>
                  DNS score {active.verificationReport.score}/100 · grade {active.verificationReport.grade} ·{' '}
                  {active.verificationReport.ready ? 'ready to send' : 'not ready yet'}
                </span>
              </div>
              <div className="cdw-check-grid">
                {(['mx', 'spf', 'dkim', 'dmarc'] as const).map((name) => {
                  const check = active.verificationReport?.checks[name];
                  if (!check) return null;
                  return (
                    <div key={name} className={'cdw-check ' + check.status}>
                      <span>
                        {name.toUpperCase()}
                        <b>{check.status}</b>
                      </span>
                      <small>{check.summary}</small>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <p className="cdw-muted">
              The server did not return a detailed DNS score for this check. Status reflects the latest verification.
            </p>
          )}
          <div className="cdw-actions">
            <button type="button" className="cdw-btn primary" onClick={() => void handleVerify()} disabled={verifying}>
              {verifying ? <Loader2 className="cdw-spin" aria-hidden /> : <RefreshCw aria-hidden />}
              {verifying ? 'Checking DNS…' : 'Verify again'}
            </button>
            <button type="button" className="cdw-btn" onClick={() => setStep(2)}>
              View DNS records
            </button>
          </div>
        </section>
      ) : null}

      <section className="cdw-card" aria-labelledby="cdw-app-passwords-title">
        <div className="cdw-card-head">
          <h4 id="cdw-app-passwords-title">
            <KeyRound size={14} aria-hidden style={{ verticalAlign: '-2px', marginRight: 6 }} />
            App Passwords
          </h4>
          <span className="cdw-muted">Third-party IMAP / SMTP clients and integrations</span>
        </div>
        <p className="cdw-muted">
          Create a dedicated app password for third-party mail clients (Apple Mail, Thunderbird, IMAP/SMTP) or
          automations. For your security, the full password is shown once right after creation.
        </p>
        {keyActionError ? (
          <p className="cdw-error" role="alert">
            <AlertCircle aria-hidden />
            <span>{keyActionError}</span>
          </p>
        ) : null}
        <form className="cdw-form" onSubmit={handleCreateKey} noValidate>
          <div className="cdw-inline">
            <label className="cdw-label" htmlFor="cdw-key-name" style={{ flex: '1 1 200px', minWidth: 0 }}>
              App password name
              <input
                id="cdw-key-name"
                className="cdw-input"
                type="text"
                value={keyName}
                maxLength={60}
                placeholder="e.g. Thunderbird on laptop"
                aria-invalid={Boolean(keyFormError)}
                aria-describedby={keyFormError ? 'cdw-key-error' : undefined}
                onChange={(event) => {
                  setKeyName(event.target.value);
                  if (keyFormError) setKeyFormError(null);
                }}
              />
            </label>
            <label className="cdw-label" htmlFor="cdw-key-scope" style={{ flex: '0 1 210px', minWidth: 0 }}>
              Access
              <select
                id="cdw-key-scope"
                className="cdw-select"
                value={keyScope}
                onChange={(event) => setKeyScope(event.target.value as ApiKeyScope)}
              >
                {SCOPES.map((scope) => (
                  <option key={scope.value} value={scope.value}>
                    {scope.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              className="cdw-btn primary cdw-key-submit"
              disabled={creatingKey}
            >
              {creatingKey ? <Loader2 className="cdw-spin" aria-hidden /> : <Plus aria-hidden />}
              {creatingKey ? 'Creating…' : 'Create app password'}
            </button>
          </div>
          {keyFormError ? (
            <p className="cdw-error" id="cdw-key-error" role="alert">
              <AlertCircle aria-hidden />
              <span>{keyFormError}</span>
            </p>
          ) : null}
        </form>
        {createdKey ? (
          <div className="cdw-key-box" role="status" aria-live="polite">
            <div style={{ flex: '1 1 220px', minWidth: 0 }}>
              <strong style={{ display: 'block', fontSize: 12.5, marginBottom: 4 }}>
                {createdKey.name} created — copy it now, it will not be shown again
              </strong>
              <code>{createdKey.token}</code>
            </div>
            <button
              type="button"
              className={'cdw-copy' + (copiedKey === 'new-key' ? ' copied' : '')}
              aria-label="Copy new app password"
              onClick={() => void copyValue('new-key', createdKey.token)}
            >
              {copiedKey === 'new-key' ? <Check aria-hidden /> : <Copy aria-hidden />}
              {copiedKey === 'new-key' ? 'Copied' : 'Copy key'}
            </button>
          </div>
        ) : null}
        <div className="cdw-card-head">
          <h4>Your app passwords</h4>
          <button type="button" className="cdw-btn sm" onClick={() => void loadKeys()} disabled={keysLoading}>
            <RefreshCw aria-hidden />
            Refresh
          </button>
        </div>
        {keysError ? (
          <div className="cdw-error" role="alert">
            <AlertCircle aria-hidden />
            <span>{keysError}</span>
            <button type="button" className="cdw-btn sm" onClick={() => void loadKeys()}>
              Retry
            </button>
          </div>
        ) : keysLoading && keys.length === 0 ? (
          <span className="cdw-loading" role="status">
            <Loader2 size={14} className="cdw-spin" aria-hidden />
            Loading app passwords
          </span>
        ) : keys.length === 0 ? (
          <p className="cdw-empty">No app passwords or API keys yet. Create one above.</p>
        ) : (
          <div className="cdw-key-list">
            {keys.map((key) => {
              const revoked = Boolean(key.revokedAt);
              const confirming = confirmRevokeId === key.keyId;
              return (
                <div key={key.keyId} className={'cdw-key-row' + (revoked ? ' revoked' : '')}>
                  <div className="cdw-key-meta">
                    <strong>{key.name}</strong>
                    <small>
                      {key.keyPrefix}… · {permissionLabel(key)} · created {formatDate(key.createdAt)}
                      {key.lastUsedAt ? ' · last used ' + formatDate(key.lastUsedAt) : ''}
                      {revoked ? ' · revoked' : ''}
                    </small>
                  </div>
                  {revoked ? (
                    <span className="cdw-pill failed">Revoked</span>
                  ) : (
                    <button
                      type="button"
                      className={'cdw-btn sm' + (confirming ? ' danger solid' : ' danger')}
                      aria-label={confirming ? 'Confirm revoke ' + key.name : 'Revoke ' + key.name}
                      disabled={revokingId === key.keyId}
                      onClick={() => void handleRevokeKey(key)}
                      onBlur={() => {
                        if (confirmRevokeId === key.keyId) setConfirmRevokeId(null);
                      }}
                    >
                      {revokingId === key.keyId ? (
                        <Loader2 className="cdw-spin" aria-hidden />
                      ) : (
                        <Trash2 aria-hidden />
                      )}
                      {revokingId === key.keyId ? 'Revoking…' : confirming ? 'Confirm revoke' : 'Revoke'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
