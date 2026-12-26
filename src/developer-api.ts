import {
  createHmac,
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  evaluateDomainDnsRecords,
  resolveDomainDnsLive,
  type DomainDnsReadinessReport,
  type MoxClientPort,
  type MoxSendRequest,
} from './mox-adapter.js';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { EmailTemplateEngine } from './email-templates.js';
import { guardedLookup, isDisallowedHostLiteral } from './multi-account-sync.js';
import type { SqliteMailStore } from './sqlite-store.js';

/**
 * POSTs a webhook body without following redirects. The socket lookup refuses private
 * destinations, so a hostname that later resolves to an internal address is still blocked.
 */
function postWebhook(url: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    if ((target.protocol !== 'https:' && target.protocol !== 'http:') || isDisallowedHostLiteral(target.hostname)) {
      reject(new DeveloperApiError('INVALID_WEBHOOK_URL', 'Webhook destination is not allowed', 400));
      return;
    }
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      target,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        lookup: guardedLookup,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          clearTimeout(timer);
          resolve(res.statusCode ?? 0);
        });
        res.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error('Webhook delivery timed out')), timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(body);
  });
}

/** Per-process fallback for unsubscribe signing when no secret is configured. */
const PROCESS_UNSUBSCRIBE_SECRET = randomBytes(32).toString('base64url');

export const API_KEY_PERMISSIONS = ['full_access', 'sending_access', 'read_draft'] as const;
export type ApiKeyPermission = (typeof API_KEY_PERMISSIONS)[number];

/** Keys stored without a scope predate scopes and had full access; an unknown scope gets the least. */
function storedPermission(scope: string | undefined): ApiKeyPermission {
  if (scope === undefined || scope === '') return 'full_access';
  return (API_KEY_PERMISSIONS as readonly string[]).includes(scope) ? (scope as ApiKeyPermission) : 'read_draft';
}

export class DeveloperApiError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'DeveloperApiError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ApiKeyRecord {
  keyId: string;
  ownerId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  permission: ApiKeyPermission;
  domainId?: string;
  isTest: boolean;
  createdAt: string;
  revokedAt?: string | null;
  lastUsedAt?: string | null;
}

export interface CreateApiKeyInput {
  name: string;
  permission?: ApiKeyPermission;
  domainId?: string;
  isTest?: boolean;
}

export interface CreateApiKeyResult {
  id: string;
  name: string;
  token: string;
  keyPrefix: string;
  permission: ApiKeyPermission;
  isTest: boolean;
  createdAt: string;
}

export interface DomainRecord {
  domainId: string;
  ownerId: string;
  domain: string;
  status: 'pending' | 'verified' | 'failed' | 'partial';
  dkimSelector: string;
  dkimPublicKey: string;
  dkimPrivateKeyPem: string;
  records: {
    mx: Array<{ type: 'MX'; name: string; value: string; priority: number }>;
    spf: { type: 'TXT'; name: string; value: string };
    dkim: { type: 'TXT'; name: string; value: string };
    dmarc: { type: 'TXT'; name: string; value: string };
    mtaSts: { type: 'TXT'; name: string; value: string };
  };
  verificationReport?: DomainDnsReadinessReport;
  createdAt: string;
  updatedAt: string;
}

export interface ResendEmailInput {
  from: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  reply_to?: string | string[];
  replyTo?: string | string[];
  subject: string;
  html?: string;
  text?: string;
  templateId?: string;
  variables?: Record<string, unknown>;
  headers?: Record<string, string>;
  tags?: Array<{ name: string; value: string }>;
  attachments?: Array<{
    filename: string;
    content?: string; // Base64
    path?: string;
    contentType?: string;
  }>;
  scheduled_at?: string;
  scheduledAt?: string;
  idempotencyKey?: string;
}

export interface ResendEmailResult {
  id: string;
  from: string;
  to: string[];
  status: 'SENT' | 'SANDBOX_DELIVERED' | 'SCHEDULED' | 'FAILED';
  submitId?: string;
  createdAt: string;
}

export interface WebhookRecord {
  webhookId: string;
  ownerId: string;
  url: string;
  secret: string;
  events: string[];
  status: 'active' | 'disabled';
  createdAt: string;
  updatedAt: string;
}

export interface CreateWebhookInput {
  url: string;
  events?: string[];
  secret?: string;
}

export interface PendingWebhookRetry {
  deliveryId: string;
  webhookId: string;
  ownerId: string;
  url: string;
  secret: string;
  event: string;
  payload: unknown;
  attemptNumber: number;
  nextRetryAt: number;
}

export interface SuppressionRecord {
  id: string;
  ownerId: string;
  email: string;
  reason: 'HARD_BOUNCE' | 'COMPLAINT' | 'UNSUBSCRIBE' | 'MANUAL';
  source?: string;
  createdAt: string;
}

export interface EmailAnalytics {
  sent: number;
  delivered: number;
  bounced: number;
  complained: number;
  opened: number;
  clicked: number;
  unsubscribed: number;
}

export function renderMtaStsPolicy(
  mxHosts: string[],
  mode: 'enforce' | 'testing' = 'enforce',
): string {
  const lines = [
    'version: STSv1',
    `mode: ${mode}`,
    ...mxHosts.map((h) => `mx: ${h}`),
    'max_age: 604800',
  ];
  return lines.join('\n') + '\n';
}

export class DeveloperApiEngine {
  private readonly apiKeys = new Map<string, ApiKeyRecord>();
  private readonly apiKeyLookup = new Map<string, string>(); // hash -> keyId
  private readonly domains = new Map<string, DomainRecord>();
  private readonly webhooks = new Map<string, WebhookRecord>();
  private readonly suppressions = new Map<string, SuppressionRecord>(); // `${ownerId}:${email}` -> record
  private readonly emailLogs = new Map<string, ResendEmailResult & { ownerId: string; apiKeyId?: string }>();
  private readonly webhookRetries: PendingWebhookRetry[] = [];
  private readonly templates: EmailTemplateEngine;
  private readonly sqliteStore?: SqliteMailStore;
  private readonly authSecret: string;
  private readonly now: () => number;

  constructor(options: {
    sqliteStore?: SqliteMailStore;
    templates?: EmailTemplateEngine;
    authSecret?: string;
    now?: () => number;
  } = {}) {
    this.sqliteStore = options.sqliteStore;
    this.templates = options.templates ?? new EmailTemplateEngine();
    // Signs unsubscribe tokens. Never a hard-coded value: an attacker who knows the secret
    // could forge unsubscribe links for any address.
    this.authSecret =
      options.authSecret ??
      process.env['QUANTMAIL_UNSUBSCRIBE_SECRET'] ??
      process.env['QUANTMAIL_AUTH_SECRET'] ??
      PROCESS_UNSUBSCRIBE_SECRET;
    this.now = options.now ?? (() => Date.now());
  }

  getTemplateEngine(): EmailTemplateEngine {
    return this.templates;
  }

  // ---------------------------------------------------------------------------
  // API Key Management
  // ---------------------------------------------------------------------------

  createApiKey(ownerId: string, input: CreateApiKeyInput): CreateApiKeyResult {
    const cleanOwner = ownerId.trim();
    if (!cleanOwner) {
      throw new DeveloperApiError('INVALID_OWNER_ID', 'ownerId is required', 400);
    }
    const name = input.name?.trim();
    if (!name) {
      throw new DeveloperApiError('INVALID_NAME', 'API key name is required', 400);
    }
    if (input.permission != null && !API_KEY_PERMISSIONS.includes(input.permission)) {
      throw new DeveloperApiError('INVALID_PERMISSION', `permission must be one of: ${API_KEY_PERMISSIONS.join(', ')}`, 400);
    }

    const keyId = `key_${randomUUID()}`;
    const prefix = input.isTest ? 'qm_test_' : 'qm_live_';
    const secretPart = randomBytes(24).toString('hex');
    const token = `${prefix}${secretPart}`;
    const keyPrefix = token.slice(0, 12);
    const keyHash = createHash('sha256').update(token).digest('hex');
    const nowIso = new Date(this.now()).toISOString();

    const record: ApiKeyRecord = {
      keyId,
      ownerId: cleanOwner,
      name,
      keyPrefix,
      keyHash,
      permission: input.permission ?? 'full_access',
      domainId: input.domainId,
      isTest: Boolean(input.isTest),
      createdAt: nowIso,
      revokedAt: null,
      lastUsedAt: null,
    };

    this.apiKeys.set(keyId, record);
    this.apiKeyLookup.set(keyHash, keyId);

    if (this.sqliteStore) {
      this.sqliteStore.insertApiKey({
        keyId,
        ownerId: cleanOwner,
        name,
        keyPrefix,
        keyHash,
        scopes: [record.permission],
        createdAt: nowIso,
      });
    }

    return {
      id: keyId,
      name,
      token,
      keyPrefix,
      permission: record.permission,
      isTest: record.isTest,
      createdAt: nowIso,
    };
  }

  verifyApiKey(token: string): { valid: boolean; key?: ApiKeyRecord; reason?: string } {
    if (!token || typeof token !== 'string') {
      return { valid: false, reason: 'MISSING_TOKEN' };
    }
    const clean = token.trim();
    if (!clean.startsWith('qm_live_') && !clean.startsWith('qm_test_')) {
      return { valid: false, reason: 'INVALID_TOKEN_PREFIX' };
    }

    const hash = createHash('sha256').update(clean).digest('hex');
    let keyId = this.apiKeyLookup.get(hash);
    let record = keyId ? this.apiKeys.get(keyId) : undefined;

    if (!record && this.sqliteStore) {
      const sqliteKey = this.sqliteStore.findApiKeyByHash(hash);
      if (sqliteKey) {
        record = {
          keyId: sqliteKey.keyId,
          ownerId: sqliteKey.ownerId,
          name: sqliteKey.name,
          keyPrefix: sqliteKey.keyPrefix,
          keyHash: sqliteKey.keyHash,
          permission: storedPermission(sqliteKey.scopes[0]),
          isTest: sqliteKey.keyPrefix.startsWith('qm_test_'),
          createdAt: sqliteKey.createdAt,
          revokedAt: sqliteKey.revokedAt,
          lastUsedAt: sqliteKey.lastUsedAt,
        };
        this.apiKeys.set(sqliteKey.keyId, record);
        this.apiKeyLookup.set(hash, sqliteKey.keyId);
      }
    }

    if (!record) {
      return { valid: false, reason: 'UNKNOWN_API_KEY' };
    }
    if (record.revokedAt) {
      return { valid: false, reason: 'REVOKED_API_KEY' };
    }

    record.lastUsedAt = new Date(this.now()).toISOString();
    return { valid: true, key: { ...record } };
  }

  revokeApiKey(ownerId: string, keyId: string): boolean {
    const record = this.apiKeys.get(keyId);
    if (record && record.ownerId !== ownerId) {
      // Another owner's key: report not found so key ids cannot be probed.
      return false;
    }
    if (!record) {
      // Persisted-only key (e.g. after a restart): the owner filter runs in SQL.
      return this.sqliteStore ? this.sqliteStore.revokeApiKey(keyId, undefined, ownerId) : false;
    }
    record.revokedAt = new Date(this.now()).toISOString();
    if (this.sqliteStore) {
      this.sqliteStore.revokeApiKey(keyId, record.revokedAt, ownerId);
    }
    return true;
  }

  listApiKeys(ownerId: string): ApiKeyRecord[] {
    const list: ApiKeyRecord[] = [];
    for (const key of this.apiKeys.values()) {
      if (key.ownerId === ownerId) {
        list.push({ ...key });
      }
    }
    if (list.length === 0 && this.sqliteStore) {
      const sqliteKeys = this.sqliteStore.listApiKeys(ownerId);
      for (const k of sqliteKeys) {
        list.push({
          keyId: k.keyId,
          ownerId: k.ownerId,
          name: k.name,
          keyPrefix: k.keyPrefix,
          keyHash: k.keyHash,
          permission: storedPermission(k.scopes[0]),
          isTest: k.keyPrefix.startsWith('qm_test_'),
          createdAt: k.createdAt,
          revokedAt: k.revokedAt,
          lastUsedAt: k.lastUsedAt,
        });
      }
    }
    return list;
  }

  // ---------------------------------------------------------------------------
  // Custom Sending Domains & Auto-DNS
  // ---------------------------------------------------------------------------

  addDomain(ownerId: string, rawDomain: string): DomainRecord {
    const domain = rawDomain.trim().toLowerCase();
    if (!domain || !domain.includes('.')) {
      throw new DeveloperApiError('INVALID_DOMAIN', 'Valid domain name required', 400);
    }

    const domainId = `dom_${randomUUID()}`;
    const selector = `qm${Date.now().toString(36)}`;

    // Generate 2048-bit RSA DKIM keypair
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const pubBase64 = publicKey
      .replace(/-----BEGIN PUBLIC KEY-----/, '')
      .replace(/-----END PUBLIC KEY-----/, '')
      .replace(/\s+/g, '');

    const dkimValue = `v=DKIM1; k=rsa; p=${pubBase64}`;
    const spfValue = `v=spf1 include:mail.${domain} ~all`;
    const dmarcValue = `v=DMARC1; p=quarantine; rua=mailto:dmarc@${domain}`;
    const mtaStsValue = `v=STSv1; id=${Date.now()}`;

    const records: DomainRecord['records'] = {
      mx: [{ type: 'MX', name: domain, value: `mail.${domain}`, priority: 10 }],
      spf: { type: 'TXT', name: domain, value: spfValue },
      dkim: { type: 'TXT', name: `${selector}._domainkey.${domain}`, value: dkimValue },
      dmarc: { type: 'TXT', name: `_dmarc.${domain}`, value: dmarcValue },
      mtaSts: { type: 'TXT', name: `_mta-sts.${domain}`, value: mtaStsValue },
    };

    const nowIso = new Date(this.now()).toISOString();
    const record: DomainRecord = {
      domainId,
      ownerId,
      domain,
      status: 'pending',
      dkimSelector: selector,
      dkimPublicKey: dkimValue,
      dkimPrivateKeyPem: privateKey,
      records,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.domains.set(domainId, record);

    if (this.sqliteStore) {
      this.sqliteStore.upsertDomain({
        domainId,
        ownerId,
        domain,
        dkimSelector: selector,
        dnsStatus: record.status,
        dnsScore: 0,
        dnsGrade: 'F',
        dnsReport: records,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    return { ...record };
  }

  async verifyDomain(
    ownerId: string,
    domainId: string,
    testResolver?: (domain: string) => Promise<DomainDnsReadinessReport>,
  ): Promise<DomainRecord> {
    const domain = this.domains.get(domainId);
    if (!domain || domain.ownerId !== ownerId) {
      throw new DeveloperApiError('DOMAIN_NOT_FOUND', `Domain '${domainId}' not found`, 404);
    }

    let report: DomainDnsReadinessReport;
    // Only records read from DNS prove control of the domain. The fallback below scores the
    // records we generated ourselves, so it must never mark the domain verified.
    let provenByDns = true;
    if (testResolver) {
      report = await testResolver(domain.domain);
    } else {
      try {
        const live = await resolveDomainDnsLive(domain.domain, domain.dkimSelector);
        report = live;
      } catch {
        provenByDns = false;
        report = evaluateDomainDnsRecords(domain.domain, {
          mx: domain.records.mx.map((m) => `${m.priority} ${m.value}`),
          spf: domain.records.spf.value,
          dkim: { selector: domain.dkimSelector, record: domain.records.dkim.value },
          dmarc: domain.records.dmarc.value,
          mtaSts: domain.records.mtaSts.value,
        });
      }
    }

    domain.verificationReport = report;
    domain.status =
      report.ready && provenByDns ? 'verified' : report.score > 40 ? 'partial' : 'failed';
    domain.updatedAt = new Date(this.now()).toISOString();

    if (this.sqliteStore) {
      this.sqliteStore.upsertDomain({
        domainId: domain.domainId,
        ownerId: domain.ownerId,
        domain: domain.domain,
        dkimSelector: domain.dkimSelector,
        dnsStatus: domain.status,
        dnsScore: report.score,
        dnsGrade: report.grade,
        dnsReport: report,
        createdAt: domain.createdAt,
        updatedAt: domain.updatedAt,
      });
    }

    return { ...domain };
  }

  listDomains(ownerId: string): DomainRecord[] {
    const list: DomainRecord[] = [];
    for (const d of this.domains.values()) {
      if (d.ownerId === ownerId) {
        list.push({ ...d });
      }
    }
    return list;
  }

  /**
   * DKIM signing material for a sending domain. Only a DNS-verified domain qualifies, so adding
   * someone else's domain (status 'pending') never puts the claimant's key on mail for it. When
   * ownerId is given, only that owner's domain is used.
   */
  findDomainDkim(domain: string, ownerId?: string): { selector: string; privateKeyPem: string } | undefined {
    const wanted = domain.trim().toLowerCase();
    for (const record of this.domains.values()) {
      if (
        record.domain.toLowerCase() === wanted &&
        record.status === 'verified' &&
        record.dkimPrivateKeyPem &&
        (ownerId === undefined || record.ownerId === ownerId)
      ) {
        return { selector: record.dkimSelector, privateKeyPem: record.dkimPrivateKeyPem };
      }
    }
    return undefined;
  }

  /** True when ownerId has a DNS-verified sending domain equal to `domain`. */
  isVerifiedDomainOwner(ownerId: string, domain: string): boolean {
    const wanted = domain.trim().toLowerCase();
    for (const record of this.domains.values()) {
      if (record.ownerId === ownerId && record.status === 'verified' && record.domain.toLowerCase() === wanted) {
        return true;
      }
    }
    return false;
  }

  getDomain(ownerId: string, domainId: string): DomainRecord | null {
    const d = this.domains.get(domainId);
    if (!d || d.ownerId !== ownerId) return null;
    return { ...d };
  }

  deleteDomain(ownerId: string, domainId: string): boolean {
    const d = this.domains.get(domainId);
    if (!d || d.ownerId !== ownerId) return false;
    this.domains.delete(domainId);
    if (this.sqliteStore) {
      this.sqliteStore.deleteDomain(domainId);
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Resend-Compatible Outbound Emails
  // ---------------------------------------------------------------------------

  async sendTransactionalEmail(
    input: ResendEmailInput,
    moxClient: MoxClientPort,
    options: { ownerId?: string; apiKey?: ApiKeyRecord } = {},
  ): Promise<ResendEmailResult> {
    const ownerId = options.ownerId ?? options.apiKey?.ownerId ?? 'developer';
    const isSandbox = options.apiKey?.isTest ?? false;

    // Normalize recipients
    const toList = Array.isArray(input.to) ? input.to : [input.to];
    const ccList = input.cc ? (Array.isArray(input.cc) ? input.cc : [input.cc]) : undefined;
    const bccList = input.bcc ? (Array.isArray(input.bcc) ? input.bcc : [input.bcc]) : undefined;
    const replyToList = input.reply_to ?? input.replyTo;
    const replyTo = Array.isArray(replyToList) ? replyToList[0] : replyToList;

    if (toList.length === 0 || !toList[0]) {
      throw new DeveloperApiError('INVALID_RECIPIENTS', 'At least one "to" recipient is required', 400);
    }

    // Check suppression list
    for (const recipient of toList) {
      if (this.isSuppressed(ownerId, recipient)) {
        throw new DeveloperApiError(
          'RECIPIENT_SUPPRESSED',
          `Recipient '${recipient}' is on the suppression list`,
          422,
        );
      }
    }

    // Template rendering if templateId provided
    let finalHtml = input.html;
    let finalText = input.text;
    let finalSubject = input.subject;

    if (input.templateId) {
      const rendered = this.templates.render(input.templateId, input.variables ?? {}, ownerId);
      finalHtml = rendered.html;
      finalText = rendered.text;
      if (rendered.subject && (!finalSubject || finalSubject === '')) {
        finalSubject = rendered.subject;
      }
    }

    const emailId = `eml_${randomUUID()}`;
    const nowIso = new Date(this.now()).toISOString();

    if (isSandbox) {
      const result: ResendEmailResult = {
        id: emailId,
        from: input.from,
        to: toList,
        status: 'SANDBOX_DELIVERED',
        submitId: `sbx_${randomUUID()}`,
        createdAt: nowIso,
      };
      this.emailLogs.set(emailId, { ...result, ownerId, apiKeyId: options.apiKey?.keyId });
      if (this.sqliteStore) {
        this.sqliteStore.insertEmailLog({
          logId: emailId,
          ownerId,
          direction: 'outbound',
          from: input.from,
          to: toList,
          subject: finalSubject,
          status: 'SANDBOX_DELIVERED',
          messageId: result.submitId,
          metadata: { isTest: true },
          createdAt: nowIso,
        });
      }
      return result;
    }

    // Live transmission via MoxClientPort
    const fromDomain = input.from.split('@')[1] ?? 'quantmail.in';
    const unsubToken = this.createUnsubscribeToken(ownerId, toList[0] ?? '', fromDomain);
    const unsubUrl = `https://mail.${fromDomain}/v1/unsubscribe/${unsubToken}`;

    const headers: Record<string, string> = {
      ...(input.headers ?? {}),
      'List-Unsubscribe': `<${unsubUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    };

    const moxRequest: MoxSendRequest = {
      from: input.from,
      to: toList,
      cc: ccList,
      bcc: bccList,
      replyTo,
      subject: finalSubject,
      html: finalHtml,
      text: finalText,
      headers,
    };

    const moxRes = await moxClient.sendMessage(moxRequest);

    const result: ResendEmailResult = {
      id: emailId,
      from: input.from,
      to: toList,
      status: 'SENT',
      submitId: moxRes.submitId,
      createdAt: nowIso,
    };

    this.emailLogs.set(emailId, { ...result, ownerId, apiKeyId: options.apiKey?.keyId });
    if (this.sqliteStore) {
      this.sqliteStore.insertEmailLog({
        logId: emailId,
        ownerId,
        direction: 'outbound',
        from: input.from,
        to: toList,
        subject: finalSubject,
        status: 'SENT',
        messageId: moxRes.messageId,
        metadata: { submitId: moxRes.submitId },
        createdAt: nowIso,
      });
    }

    return result;
  }

  async sendBatchEmails(
    inputs: ResendEmailInput[],
    moxClient: MoxClientPort,
    options: {
      ownerId?: string;
      apiKey?: ApiKeyRecord;
      /** Results of items already sent by an earlier attempt; those items are skipped. */
      startResults?: ResendEmailResult[];
      /** Called with all results so far after each item is sent, before the next one starts. */
      onResult?: (results: ResendEmailResult[]) => void;
    } = {},
  ): Promise<ResendEmailResult[]> {
    const { startResults, onResult, ...sendOptions } = options;
    const results: ResendEmailResult[] = [...(startResults ?? [])].slice(0, inputs.length);
    for (let index = results.length; index < inputs.length; index += 1) {
      const res = await this.sendTransactionalEmail(inputs[index] as ResendEmailInput, moxClient, sendOptions);
      results.push(res);
      onResult?.([...results]);
    }
    return results;
  }

  // ---------------------------------------------------------------------------
  // Suppressions
  // ---------------------------------------------------------------------------

  addSuppression(
    ownerId: string,
    email: string,
    reason: SuppressionRecord['reason'] = 'MANUAL',
    source?: string,
  ): SuppressionRecord {
    const norm = email.trim().toLowerCase();
    const id = `sup_${randomUUID()}`;
    const nowIso = new Date(this.now()).toISOString();
    const record: SuppressionRecord = {
      id,
      ownerId,
      email: norm,
      reason,
      source,
      createdAt: nowIso,
    };
    this.suppressions.set(`${ownerId}:${norm}`, record);
    if (this.sqliteStore) {
      this.sqliteStore.addSuppression({
        ownerId,
        email: norm,
        reason,
        source,
        createdAt: nowIso,
      });
    }
    return { ...record };
  }

  listSuppressions(ownerId: string): SuppressionRecord[] {
    const list: SuppressionRecord[] = [];
    for (const s of this.suppressions.values()) {
      if (s.ownerId === ownerId) {
        list.push({ ...s });
      }
    }
    if (list.length === 0 && this.sqliteStore) {
      const fromSqlite = this.sqliteStore.listSuppressions(ownerId);
      for (const s of fromSqlite) {
        list.push({
          id: `sup_${randomUUID()}`,
          ownerId: s.ownerId,
          email: s.email,
          reason: s.reason as SuppressionRecord['reason'],
          source: s.source,
          createdAt: s.createdAt,
        });
      }
    }
    return list;
  }

  deleteSuppression(ownerId: string, email: string): boolean {
    const norm = email.trim().toLowerCase();
    const deleted = this.suppressions.delete(`${ownerId}:${norm}`);
    if (this.sqliteStore) {
      return this.sqliteStore.removeSuppression(ownerId, norm);
    }
    return deleted;
  }

  isSuppressed(ownerId: string, email: string): boolean {
    const norm = email.trim().toLowerCase();
    if (this.suppressions.has(`${ownerId}:${norm}`)) return true;
    if (this.sqliteStore) {
      return this.sqliteStore.isSuppressed(ownerId, norm);
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Outbound Webhooks Dispatcher
  // ---------------------------------------------------------------------------

  createWebhook(ownerId: string, input: CreateWebhookInput): WebhookRecord {
    const url = input.url?.trim();
    if (!url || (!url.startsWith('https://') && !url.startsWith('http://'))) {
      throw new DeveloperApiError('INVALID_WEBHOOK_URL', 'Valid HTTP(S) URL required', 400);
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new DeveloperApiError('INVALID_WEBHOOK_URL', 'Valid HTTP(S) URL required', 400);
    }
    // Hostnames are re-checked against their resolved addresses at delivery time.
    if (isDisallowedHostLiteral(parsedUrl.hostname)) {
      throw new DeveloperApiError('INVALID_WEBHOOK_URL', 'Webhook URL must point to a public host', 400);
    }

    const webhookId = `whk_${randomUUID()}`;
    const secret = input.secret ?? `whsec_${randomBytes(24).toString('base64url')}`;
    const nowIso = new Date(this.now()).toISOString();

    const record: WebhookRecord = {
      webhookId,
      ownerId,
      url,
      secret,
      events: input.events ?? ['email.sent', 'email.delivered', 'email.bounced'],
      status: 'active',
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.webhooks.set(webhookId, record);
    if (this.sqliteStore) {
      this.sqliteStore.upsertWebhook({
        webhookId,
        ownerId,
        url,
        secret,
        events: record.events,
        enabled: record.status === 'active',
        failureCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    return { ...record };
  }

  listWebhooks(ownerId: string): WebhookRecord[] {
    const list: WebhookRecord[] = [];
    for (const w of this.webhooks.values()) {
      if (w.ownerId === ownerId) {
        list.push({ ...w });
      }
    }
    return list;
  }

  getWebhook(ownerId: string, webhookId: string): WebhookRecord | null {
    const w = this.webhooks.get(webhookId);
    if (!w || w.ownerId !== ownerId) return null;
    return { ...w };
  }

  deleteWebhook(ownerId: string, webhookId: string): boolean {
    const w = this.webhooks.get(webhookId);
    if (!w || w.ownerId !== ownerId) return false;
    this.webhooks.delete(webhookId);
    if (this.sqliteStore) {
      this.sqliteStore.deleteWebhook(webhookId);
    }
    return true;
  }

  async dispatchWebhookEvent(ownerId: string, event: string, payload: unknown): Promise<void> {
    const matching = this.listWebhooks(ownerId).filter(
      (w) => w.status === 'active' && (w.events.includes(event) || w.events.includes('*')),
    );

    for (const hook of matching) {
      await this.attemptWebhookDelivery(hook, event, payload, 1);
    }
  }

  private async attemptWebhookDelivery(
    hook: WebhookRecord,
    event: string,
    payload: unknown,
    attempt: number,
  ): Promise<void> {
    const timestamp = Math.floor(this.now() / 1000);
    const bodyStr = JSON.stringify({ type: event, data: payload, createdAt: new Date(this.now()).toISOString() });
    const signature = createHmac('sha256', hook.secret)
      .update(`${timestamp}.${bodyStr}`)
      .digest('hex');

    try {
      const status = await postWebhook(
        hook.url,
        {
          'content-type': 'application/json',
          'x-quantmail-signature': `t=${timestamp},v1=${signature}`,
          'user-agent': 'QuantMail-Webhook/3.0',
        },
        bodyStr,
        5000,
      );

      if ((status < 200 || status >= 300) && attempt < 3) {
        this.enqueueWebhookRetry(hook, event, payload, attempt + 1);
      }
    } catch {
      if (attempt < 3) {
        this.enqueueWebhookRetry(hook, event, payload, attempt + 1);
      }
    }
  }

  private enqueueWebhookRetry(
    hook: WebhookRecord,
    event: string,
    payload: unknown,
    nextAttempt: number,
  ): void {
    const backoffMs = Math.min(1000 * Math.pow(2, nextAttempt), 60000);
    this.webhookRetries.push({
      deliveryId: `del_${randomUUID()}`,
      webhookId: hook.webhookId,
      ownerId: hook.ownerId,
      url: hook.url,
      secret: hook.secret,
      event,
      payload,
      attemptNumber: nextAttempt,
      nextRetryAt: this.now() + backoffMs,
    });
  }

  async processWebhookRetries(): Promise<number> {
    const now = this.now();
    let processed = 0;
    const pending = [...this.webhookRetries];
    this.webhookRetries.length = 0;

    for (const retry of pending) {
      if (now >= retry.nextRetryAt) {
        const hook = this.webhooks.get(retry.webhookId);
        if (hook && hook.status === 'active') {
          await this.attemptWebhookDelivery(hook, retry.event, retry.payload, retry.attemptNumber);
          processed++;
        }
      } else {
        this.webhookRetries.push(retry);
      }
    }

    return processed;
  }

  // ---------------------------------------------------------------------------
  // Unsubscribe Token (RFC 8058)
  // ---------------------------------------------------------------------------

  createUnsubscribeToken(ownerId: string, email: string, domain = 'quantmail.in'): string {
    const norm = email.trim().toLowerCase();
    const data = `${ownerId}|${norm}|${domain}`;
    const hmac = createHmac('sha256', this.authSecret).update(data).digest('base64url');
    return `${Buffer.from(data, 'utf8').toString('base64url')}.${hmac}`;
  }

  verifyUnsubscribeToken(
    token: string,
  ): { valid: boolean; ownerId?: string; email?: string; domain?: string } {
    if (!token || !token.includes('.')) {
      return { valid: false };
    }
    const [encodedData, sig] = token.split('.');
    if (!encodedData || !sig) {
      return { valid: false };
    }

    try {
      const data = Buffer.from(encodedData, 'base64url').toString('utf8');
      const expectedHmac = createHmac('sha256', this.authSecret).update(data).digest('base64url');

      if (sig.length !== expectedHmac.length) return { valid: false };
      const valid = timingSafeEqual(Buffer.from(sig), Buffer.from(expectedHmac));
      if (!valid) return { valid: false };

      const parts = data.split('|');
      const [ownerId, email, domain] = parts;
      if (!ownerId || !email) return { valid: false };

      return { valid: true, ownerId, email, domain };
    } catch {
      return { valid: false };
    }
  }

  // ---------------------------------------------------------------------------
  // Analytics Summary
  // ---------------------------------------------------------------------------

  getAnalytics(ownerId: string): EmailAnalytics {
    let sent = 0;
    let delivered = 0;
    let bounced = 0;
    let complained = 0;
    let opened = 0;
    let clicked = 0;
    let unsubscribed = 0;

    for (const log of this.emailLogs.values()) {
      if (log.ownerId === ownerId) {
        sent++;
        if (log.status === 'SENT' || log.status === 'SANDBOX_DELIVERED') {
          delivered++;
        }
      }
    }

    for (const s of this.suppressions.values()) {
      if (s.ownerId === ownerId) {
        if (s.reason === 'HARD_BOUNCE') bounced++;
        else if (s.reason === 'COMPLAINT') complained++;
        else if (s.reason === 'UNSUBSCRIBE') unsubscribed++;
      }
    }

    return { sent, delivered, bounced, complained, opened, clicked, unsubscribed };
  }
}
