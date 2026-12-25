/**
 * Inbox rules: owner-scoped rules store (node:sqlite), matcher, action engine and
 * REST routes under /v1/mail/rules.
 *
 * Rules run in `order` on newly ingested inbound mail (applyToIngest) and on demand
 * (POST /v1/mail/rules/:id/run). Actions go through the public SmartInboxEngine API.
 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { configureSqliteConnection } from './sqlite-pragmas.js';
import { RouteError, badRequest, decodeSegment, notFound, type DomainRoutes, type RouteContext } from './route-context.js';
import { isValidEmail } from './people-engine.js';
import {
  MAIL_FOLDERS,
  SmartInboxError,
  type IngestObserverEvent,
  type MailAttachmentInput,
  type MailFolder,
  type MailImportance,
  type MailThreadSummary,
  type SendMailInput,
  type SmartInboxEngine,
  type StoredMailMessage,
} from './smart-inbox.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const RULE_MOVE_FOLDERS = ['INBOX', 'ARCHIVE', 'SPAM', 'TRASH'] as const;
export type RuleMoveFolder = (typeof RULE_MOVE_FOLDERS)[number];
const IMPORTANCE_VALUES: readonly MailImportance[] = ['low', 'normal', 'high'];

export const MAX_RULES_PER_OWNER = 100;
export const MAX_FORWARD_RECIPIENTS = 10;
const MAX_NAME_LENGTH = 100;
const MAX_PATTERNS_PER_FIELD = 50;
const MAX_PATTERN_LENGTH = 200;
const MAX_LABEL_IDS = 50;
const MAX_BODY_BYTES = 64 * 1024;

export interface RuleConditions {
  from?: string[];
  to?: string[];
  subjectContains?: string[];
  bodyContains?: string[];
  hasAttachments?: boolean;
  importance?: MailImportance;
  sentOnlyToMe?: boolean;
}

export interface RuleActions {
  moveToFolder?: RuleMoveFolder;
  labelIds?: string[];
  markRead?: boolean;
  flag?: boolean;
  pin?: boolean;
  importance?: MailImportance;
  forwardTo?: string[];
}

export interface MailRule {
  id: string;
  name: string;
  enabled: boolean;
  conditions: RuleConditions;
  exceptions: RuleConditions;
  actions: RuleActions;
  stopProcessing: boolean;
  order: number;
  createdAt: string;
  updatedAt: string;
}

/** Outbound forward; the caller fills accountId/from (e.g. resolveOutboundIdentity) and sends. */
export type RuleForwardInput = Omit<SendMailInput, 'accountId' | 'from'> & {
  extraHeaders: Record<string, string>;
};
export type RuleForwarder = (input: RuleForwardInput) => void | Promise<unknown>;

export interface MailRulesRoutesOptions {
  /** SQLite file path or ':memory:'. */
  dbPath: string;
  inbox: SmartInboxEngine;
  /** Sends a rule forward. Without it, forwardTo actions are skipped. */
  forward?: RuleForwarder;
  /** The owner's own addresses (sentOnlyToMe, skipping own mail, never forwarding to self). */
  selfAddresses?: (ownerId: string) => string[];
  /**
   * Maps a label id to its display name (UserDataStore Label). When provided, unknown
   * labelIds are rejected with INVALID_RULE; without it the id is used as the label name.
   */
  resolveLabelName?: (ownerId: string, labelId: string) => string | undefined;
  /** Loads persisted threads into the inbox before a manual run. */
  ensureOwnerLoaded?: (ownerId: string) => void;
  now?: () => Date;
}

export interface RunRuleResult {
  matched: number;
}

export interface MailRulesRoutes extends DomainRoutes {
  /** Ingest observer hook: applies enabled rules in order to one inbound message. Never throws. */
  applyToIngest(event: IngestObserverEvent): void;
  /** Applies one rule (enabled or not) to the owner's threads in `folder` (default INBOX). Forwards are not sent. */
  runRule(ownerId: string, ruleId: string, folder?: MailFolder): RunRuleResult;
  listRules(ownerId: string): MailRule[];
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const invalidRule = (message: string): RouteError => badRequest(message, 'INVALID_RULE');

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const COND_STRING_KEYS = ['from', 'to', 'subjectContains', 'bodyContains'] as const;
const COND_KEYS = new Set<string>([...COND_STRING_KEYS, 'hasAttachments', 'importance', 'sentOnlyToMe']);
const ACTION_KEYS = new Set<string>(['moveToFolder', 'labelIds', 'markRead', 'flag', 'pin', 'importance', 'forwardTo']);
const RULE_INPUT_KEYS = new Set<string>(['name', 'enabled', 'conditions', 'exceptions', 'actions', 'stopProcessing']);

function parseStringList(value: unknown, field: string, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) throw invalidRule(`${field} must be an array of strings`);
  if (value.length > maxItems) throw invalidRule(`${field} may contain at most ${maxItems} entries`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') throw invalidRule(`${field} must be an array of strings`);
    const trimmed = item.trim();
    if (!trimmed) throw invalidRule(`${field} entries must not be blank`);
    if (trimmed.length > maxLength) throw invalidRule(`${field} entries must be at most ${maxLength} characters`);
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function parseOptionalBool(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw invalidRule(`${field} must be a boolean`);
  return value;
}

function parseImportance(value: unknown, field: string): MailImportance | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && (IMPORTANCE_VALUES as readonly string[]).includes(value)) return value as MailImportance;
  throw invalidRule(`${field} must be one of: ${IMPORTANCE_VALUES.join(', ')}`);
}

export function parseRuleConditions(value: unknown, field: string): RuleConditions {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw invalidRule(`${field} must be an object`);
  for (const key of Object.keys(value)) {
    if (!COND_KEYS.has(key)) throw invalidRule(`${field}.${key} is not a supported condition`);
  }
  const out: RuleConditions = {};
  for (const key of COND_STRING_KEYS) {
    if (value[key] === undefined || value[key] === null) continue;
    const list = parseStringList(value[key], `${field}.${key}`, MAX_PATTERNS_PER_FIELD, MAX_PATTERN_LENGTH);
    if (list.length > 0) out[key] = list;
  }
  const hasAttachments = parseOptionalBool(value['hasAttachments'], `${field}.hasAttachments`);
  if (hasAttachments !== undefined) out.hasAttachments = hasAttachments;
  const importance = parseImportance(value['importance'], `${field}.importance`);
  if (importance !== undefined) out.importance = importance;
  const sentOnlyToMe = parseOptionalBool(value['sentOnlyToMe'], `${field}.sentOnlyToMe`);
  if (sentOnlyToMe !== undefined) out.sentOnlyToMe = sentOnlyToMe;
  return out;
}

export function parseRuleActions(value: unknown, labelExists?: (labelId: string) => boolean): RuleActions {
  if (!isPlainObject(value)) throw invalidRule('actions must be an object with at least one action');
  for (const key of Object.keys(value)) {
    if (!ACTION_KEYS.has(key)) throw invalidRule(`actions.${key} is not a supported action`);
  }
  const out: RuleActions = {};
  const move = value['moveToFolder'];
  if (move !== undefined && move !== null) {
    if (typeof move !== 'string' || !(RULE_MOVE_FOLDERS as readonly string[]).includes(move)) {
      throw invalidRule(`actions.moveToFolder must be one of: ${RULE_MOVE_FOLDERS.join(', ')}`);
    }
    out.moveToFolder = move as RuleMoveFolder;
  }
  if (value['labelIds'] !== undefined && value['labelIds'] !== null) {
    const ids = parseStringList(value['labelIds'], 'actions.labelIds', MAX_LABEL_IDS, 128);
    if (labelExists) {
      const unknown = ids.find((id) => !labelExists(id));
      if (unknown !== undefined) throw invalidRule(`actions.labelIds contains an unknown label '${unknown}'`);
    }
    if (ids.length > 0) out.labelIds = ids;
  }
  for (const key of ['markRead', 'flag', 'pin'] as const) {
    const b = parseOptionalBool(value[key], `actions.${key}`);
    if (b !== undefined) out[key] = b;
  }
  const importance = parseImportance(value['importance'], 'actions.importance');
  if (importance !== undefined) out.importance = importance;
  if (value['forwardTo'] !== undefined && value['forwardTo'] !== null) {
    const list = parseStringList(value['forwardTo'], 'actions.forwardTo', MAX_FORWARD_RECIPIENTS, 254).map((a) => a.toLowerCase());
    const bad = list.find((a) => !isValidEmail(a));
    if (bad !== undefined) throw invalidRule(`actions.forwardTo contains an invalid address '${bad}'`);
    if (list.length > 0) out.forwardTo = list;
  }
  if (Object.keys(out).length === 0) throw invalidRule('actions must contain at least one action');
  return out;
}

interface RuleFields {
  name: string;
  enabled: boolean;
  conditions: RuleConditions;
  exceptions: RuleConditions;
  actions: RuleActions;
  stopProcessing: boolean;
}

function parseRuleInput(
  body: Record<string, unknown>,
  base: RuleFields | null,
  labelExists?: (labelId: string) => boolean,
): RuleFields {
  for (const key of Object.keys(body)) {
    if (!RULE_INPUT_KEYS.has(key)) throw invalidRule(`${key} is not a writable rule field`);
  }
  let name = base?.name;
  if (body['name'] !== undefined || !base) {
    const raw = body['name'];
    if (typeof raw !== 'string') throw invalidRule('name is required');
    const trimmed = raw.trim();
    if (trimmed.length < 1 || trimmed.length > MAX_NAME_LENGTH) {
      throw invalidRule(`name must be 1 to ${MAX_NAME_LENGTH} characters`);
    }
    name = trimmed;
  }
  const enabled = body['enabled'] === undefined ? (base?.enabled ?? true) : parseOptionalBool(body['enabled'], 'enabled') ?? true;
  const stopProcessing =
    body['stopProcessing'] === undefined
      ? (base?.stopProcessing ?? false)
      : parseOptionalBool(body['stopProcessing'], 'stopProcessing') ?? false;
  const conditions = body['conditions'] === undefined && base ? base.conditions : parseRuleConditions(body['conditions'], 'conditions');
  const exceptions = body['exceptions'] === undefined && base ? base.exceptions : parseRuleConditions(body['exceptions'], 'exceptions');
  const actions = body['actions'] === undefined && base ? base.actions : parseRuleActions(body['actions'], labelExists);
  return { name: name as string, enabled, conditions, exceptions, actions, stopProcessing };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

const lc = (s: string | undefined | null): string => (s ?? '').toLowerCase();

function anyIncludes(haystacks: string[], needles: string[]): boolean {
  const hs = haystacks.map(lc).filter((h) => h.length > 0);
  return needles.some((n) => {
    const needle = n.toLowerCase();
    return hs.some((h) => h.includes(needle));
  });
}

function hasAnyCondition(c: RuleConditions): boolean {
  return Object.keys(c).length > 0;
}

/**
 * True when the message satisfies every condition field (AND); values within one field are OR'd.
 * Empty conditions match every message.
 */
export function matchesConditions(message: StoredMailMessage, cond: RuleConditions, selfAddresses: string[] = []): boolean {
  if (cond.from && !anyIncludes([message.from.address, message.from.name ?? ''], cond.from)) return false;
  if (cond.to) {
    const recipients = [...message.to, ...message.cc].flatMap((a) => [a.address, a.name ?? '']);
    if (!anyIncludes(recipients, cond.to)) return false;
  }
  if (cond.subjectContains && !anyIncludes([message.subject], cond.subjectContains)) return false;
  if (cond.bodyContains && !anyIncludes([message.body, message.htmlBody ?? ''], cond.bodyContains)) return false;
  if (cond.hasAttachments !== undefined && ((message.attachments?.length ?? 0) > 0) !== cond.hasAttachments) return false;
  if (cond.importance !== undefined && (message.importance ?? 'normal') !== cond.importance) return false;
  if (cond.sentOnlyToMe !== undefined && isSentOnlyToMe(message, selfAddresses) !== cond.sentOnlyToMe) return false;
  return true;
}

/** Exactly one To recipient, no Cc, and (when the owner's addresses are known) that recipient is the owner. */
function isSentOnlyToMe(message: StoredMailMessage, selfAddresses: string[]): boolean {
  if (message.to.length !== 1 || message.cc.length > 0) return false;
  if (selfAddresses.length === 0) return true;
  const only = lc(message.to[0]?.address);
  return selfAddresses.some((a) => lc(a) === only);
}

/** Conditions match and the exceptions (when any are set) do not. */
export function ruleMatches(rule: Pick<MailRule, 'conditions' | 'exceptions'>, message: StoredMailMessage, selfAddresses: string[] = []): boolean {
  if (!matchesConditions(message, rule.conditions, selfAddresses)) return false;
  if (hasAnyCondition(rule.exceptions) && matchesConditions(message, rule.exceptions, selfAddresses)) return false;
  return true;
}

/** Mailing-list, bulk or auto-submitted mail, or mail a rule already forwarded: never forward it. */
export function isForwardBlocked(event: Pick<IngestObserverEvent, 'headers'>): boolean {
  const h = event.headers;
  if (h.quantmailForwarded) return true;
  if (h.listId && h.listId.trim()) return true;
  const precedence = lc(h.precedence).trim();
  if (precedence === 'list' || precedence === 'bulk' || precedence === 'junk') return true;
  const auto = lc(h.autoSubmitted).trim();
  if (auto && auto !== 'no') return true;
  return false;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mail_rules (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  conditions TEXT NOT NULL,
  exceptions TEXT NOT NULL,
  actions TEXT NOT NULL,
  stop_processing INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_rules_owner_order ON mail_rules (owner_id, sort_order);
`;

type Row = Record<string, unknown>;

function parseJsonObject<T>(text: unknown): T {
  try {
    const v = JSON.parse(String(text)) as unknown;
    return (isPlainObject(v) ? v : {}) as T;
  } catch {
    return {} as T;
  }
}

function rowToRule(row: Row): MailRule {
  return {
    id: String(row['id']),
    name: String(row['name']),
    enabled: Number(row['enabled']) === 1,
    conditions: parseJsonObject<RuleConditions>(row['conditions']),
    exceptions: parseJsonObject<RuleConditions>(row['exceptions']),
    actions: parseJsonObject<RuleActions>(row['actions']),
    stopProcessing: Number(row['stop_processing']) === 1,
    order: Number(row['sort_order']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

export class MailRulesStore {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;

  constructor(options: { dbPath?: string; now?: () => Date } = {}) {
    const path = options.dbPath ?? ':memory:';
    this.db = new DatabaseSync(path);
    this.clock = options.now ?? (() => new Date());
    this.db.exec('PRAGMA foreign_keys = ON;');
    configureSqliteConnection(this.db, path);
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  list(ownerId: string): MailRule[] {
    const rows = this.db
      .prepare('SELECT * FROM mail_rules WHERE owner_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC')
      .all(ownerId) as Row[];
    return rows.map(rowToRule);
  }

  get(ownerId: string, id: string): MailRule {
    const row = this.db.prepare('SELECT * FROM mail_rules WHERE id = ? AND owner_id = ?').get(id, ownerId) as Row | undefined;
    if (!row) throw notFound('Rule not found', 'RULE_NOT_FOUND');
    return rowToRule(row);
  }

  create(ownerId: string, fields: RuleFields): MailRule {
    const count = Number((this.db.prepare('SELECT COUNT(*) AS n FROM mail_rules WHERE owner_id = ?').get(ownerId) as Row)['n']);
    if (count >= MAX_RULES_PER_OWNER) throw invalidRule(`At most ${MAX_RULES_PER_OWNER} rules are allowed`);
    const maxRow = this.db.prepare('SELECT MAX(sort_order) AS m FROM mail_rules WHERE owner_id = ?').get(ownerId) as Row;
    const order = maxRow['m'] === null || maxRow['m'] === undefined ? 0 : Number(maxRow['m']) + 1;
    const now = this.clock().toISOString();
    const id = `rule_${randomUUID()}`;
    this.db
      .prepare(
        'INSERT INTO mail_rules (id, owner_id, name, enabled, conditions, exceptions, actions, stop_processing, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        ownerId,
        fields.name,
        fields.enabled ? 1 : 0,
        JSON.stringify(fields.conditions),
        JSON.stringify(fields.exceptions),
        JSON.stringify(fields.actions),
        fields.stopProcessing ? 1 : 0,
        order,
        now,
        now,
      );
    return this.get(ownerId, id);
  }

  update(ownerId: string, id: string, fields: RuleFields): MailRule {
    this.get(ownerId, id);
    this.db
      .prepare(
        'UPDATE mail_rules SET name = ?, enabled = ?, conditions = ?, exceptions = ?, actions = ?, stop_processing = ?, updated_at = ? WHERE id = ? AND owner_id = ?',
      )
      .run(
        fields.name,
        fields.enabled ? 1 : 0,
        JSON.stringify(fields.conditions),
        JSON.stringify(fields.exceptions),
        JSON.stringify(fields.actions),
        fields.stopProcessing ? 1 : 0,
        this.clock().toISOString(),
        id,
        ownerId,
      );
    return this.get(ownerId, id);
  }

  delete(ownerId: string, id: string): void {
    const result = this.db.prepare('DELETE FROM mail_rules WHERE id = ? AND owner_id = ?').run(id, ownerId);
    if (Number(result.changes) === 0) throw notFound('Rule not found', 'RULE_NOT_FOUND');
    this.renumber(ownerId, this.list(ownerId).map((r) => r.id));
  }

  /** `ids` must be exactly the owner's rule ids, each once. */
  reorder(ownerId: string, ids: unknown): MailRule[] {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
      throw badRequest('ids must be an array of rule ids', 'INVALID_ORDER');
    }
    const current = new Set(this.list(ownerId).map((r) => r.id));
    const unique = new Set(ids as string[]);
    if (unique.size !== ids.length || ids.length !== current.size || [...unique].some((id) => !current.has(id))) {
      throw badRequest('ids must list every rule exactly once', 'INVALID_ORDER');
    }
    this.renumber(ownerId, ids as string[]);
    return this.list(ownerId);
  }

  private renumber(ownerId: string, ids: string[]): void {
    const stmt = this.db.prepare('UPDATE mail_rules SET sort_order = ? WHERE id = ? AND owner_id = ?');
    this.db.exec('BEGIN');
    try {
      ids.forEach((id, index) => stmt.run(index, id, ownerId));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Engine + routes
// ---------------------------------------------------------------------------

const PREFIX = '/v1/mail/rules';

function methodNotAllowed(allowed: string): RouteError {
  return new RouteError('METHOD_NOT_ALLOWED', 405, `Method not allowed; use ${allowed}`);
}

/**
 * Sender-controlled values (subject, display names, attachment metadata) are copied into
 * forward headers and the quoted header block. Control characters, CR/LF in particular,
 * would let them start a new header line or fake extra quoted headers, so fold them to a space.
 */
export function stripHeaderControls(value: string | undefined | null): string {
  return (value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
}

function formatAddress(a: { name?: string; address: string }): string {
  const name = stripHeaderControls(a.name);
  const address = stripHeaderControls(a.address);
  return name ? `${name} <${address}>` : address;
}

function forwardSubject(subject: string): string {
  const s = stripHeaderControls(subject);
  return /^fwd?:/i.test(s) ? s : `Fwd: ${s}`;
}

function forwardBody(message: StoredMailMessage): string {
  const lines = [
    '---------- Forwarded message ---------',
    `From: ${formatAddress(message.from)}`,
    `Date: ${stripHeaderControls(message.date)}`,
    `Subject: ${stripHeaderControls(message.subject)}`,
    `To: ${message.to.map(formatAddress).join(', ')}`,
  ];
  if (message.cc.length > 0) lines.push(`Cc: ${message.cc.map(formatAddress).join(', ')}`);
  return `${lines.join('\n')}\n\n${message.body}`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createMailRulesRoutes(options: MailRulesRoutesOptions): MailRulesRoutes {
  const store = new MailRulesStore({ dbPath: options.dbPath, ...(options.now ? { now: options.now } : {}) });
  const { inbox } = options;

  const selfOf = (ownerId: string): string[] => {
    try {
      return (options.selfAddresses?.(ownerId) ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean);
    } catch {
      return [];
    }
  };

  const labelExistsFor = (ownerId: string): ((id: string) => boolean) | undefined => {
    const resolve = options.resolveLabelName;
    return resolve ? (id) => resolve(ownerId, id) !== undefined : undefined;
  };

  const labelNames = (ownerId: string, ids: string[]): string[] => {
    const resolve = options.resolveLabelName;
    if (!resolve) return ids;
    return ids.map((id) => resolve(ownerId, id)).filter((n): n is string => typeof n === 'string' && n.trim().length > 0);
  };

  /** Applies the non-forward actions of a rule to one thread. Returns the updated thread. */
  const applyThreadActions = (ownerId: string, threadId: string, actions: RuleActions): void => {
    const patch: { unread?: boolean; flagged?: boolean; pinned?: boolean; folder?: MailFolder; importance?: MailImportance } = {};
    if (actions.moveToFolder) patch.folder = actions.moveToFolder;
    if (actions.markRead !== undefined) patch.unread = !actions.markRead;
    if (actions.flag !== undefined) patch.flagged = actions.flag;
    if (actions.pin !== undefined) patch.pinned = actions.pin;
    if (actions.importance !== undefined) patch.importance = actions.importance;
    if (Object.keys(patch).length > 0) inbox.updateThreadState(ownerId, threadId, patch);
    if (actions.labelIds && actions.labelIds.length > 0) {
      const names = labelNames(ownerId, actions.labelIds);
      if (names.length > 0) inbox.setThreadLabels(ownerId, threadId, { add: names });
    }
  };

  const sendForward = (ownerId: string, message: StoredMailMessage, recipients: string[], self: string[]): void => {
    const forward = options.forward;
    if (!forward) return;
    const sender = lc(message.from.address);
    const to = recipients.filter((r) => !self.includes(r) && r !== sender);
    if (to.length === 0) return;
    const attachments: MailAttachmentInput[] = (message.attachments ?? [])
      .filter((a) => typeof a.contentBase64 === 'string' && a.contentBase64.length > 0)
      .map((a) => ({
        filename: stripHeaderControls(a.filename) || 'attachment',
        contentType: stripHeaderControls(a.contentType) || 'application/octet-stream',
        sizeBytes: a.sizeBytes,
        contentBase64: a.contentBase64 as string,
      }));
    const input: RuleForwardInput = {
      ownerId,
      to,
      subject: forwardSubject(message.subject),
      body: forwardBody(message),
      ...(attachments.length > 0 ? { attachments } : {}),
      extraHeaders: { 'X-QuantMail-Forwarded': '1' },
    };
    try {
      const pending = forward(input);
      if (pending && typeof (pending as Promise<unknown>).catch === 'function') {
        (pending as Promise<unknown>).catch((error: unknown) => {
          console.error(`[quant-mail] rule forward failed: ${describeError(error)}`);
        });
      }
    } catch (error) {
      console.error(`[quant-mail] rule forward failed: ${describeError(error)}`);
    }
  };

  const applyToIngest = (event: IngestObserverEvent): void => {
    try {
      if (event.blockedBySender) return;
      const { message } = event;
      const ownerId = message.ownerId;
      if (!ownerId || message.folder === 'SENT' || message.folder === 'DRAFTS') return;
      const self = selfOf(ownerId);
      if (self.includes(lc(message.from.address))) return;
      const rules = store.list(ownerId).filter((r) => r.enabled);
      if (rules.length === 0) return;
      const forwardBlocked = isForwardBlocked(event);
      for (const rule of rules) {
        if (!ruleMatches(rule, message, self)) continue;
        try {
          applyThreadActions(ownerId, message.threadId, rule.actions);
        } catch (error) {
          console.error(`[quant-mail] rule ${rule.id} failed: ${describeError(error)}`);
        }
        if (rule.actions.forwardTo && !forwardBlocked) sendForward(ownerId, message, rule.actions.forwardTo, self);
        if (rule.stopProcessing) break;
      }
    } catch (error) {
      console.error(`[quant-mail] mail rules failed: ${describeError(error)}`);
    }
  };

  const runRule = (ownerId: string, ruleId: string, folder: MailFolder = 'INBOX'): RunRuleResult => {
    const rule = store.get(ownerId, ruleId);
    options.ensureOwnerLoaded?.(ownerId);
    const self = selfOf(ownerId);
    const threads: MailThreadSummary[] = inbox.listThreads(ownerId, { folder });
    let matched = 0;
    for (const thread of threads) {
      const hit = thread.messages.some((m) => !self.includes(lc(m.from.address)) && ruleMatches(rule, m, self));
      if (!hit) continue;
      matched++;
      try {
        applyThreadActions(ownerId, thread.threadId, rule.actions);
      } catch (error) {
        if (!(error instanceof SmartInboxError)) throw error;
      }
    }
    return { matched };
  };

  const parseFolder = (raw: unknown): MailFolder => {
    if (raw === undefined || raw === null || raw === '') return 'INBOX';
    if (typeof raw !== 'string' || !(MAIL_FOLDERS as readonly string[]).includes(raw)) {
      throw badRequest(`folder must be one of: ${MAIL_FOLDERS.join(', ')}`, 'INVALID_FOLDER');
    }
    return raw as MailFolder;
  };

  return {
    async handle(ctx: RouteContext): Promise<boolean> {
      if (ctx.pathname !== PREFIX && !ctx.pathname.startsWith(`${PREFIX}/`)) return false;
      const { method, ownerId } = ctx;
      const segments = ctx.pathname.slice(PREFIX.length).split('/').filter(Boolean);

      if (segments.length === 0) {
        if (method === 'GET') {
          ctx.sendJson(200, { rules: store.list(ownerId) });
          return true;
        }
        if (method === 'POST') {
          const body = await ctx.readJson(MAX_BODY_BYTES);
          const fields = parseRuleInput(body, null, labelExistsFor(ownerId));
          ctx.sendJson(201, { rule: store.create(ownerId, fields) });
          return true;
        }
        throw methodNotAllowed('GET, POST');
      }

      if (segments.length === 1 && segments[0] === 'order') {
        if (method !== 'PUT') throw methodNotAllowed('PUT');
        const body = await ctx.readJson(MAX_BODY_BYTES);
        ctx.sendJson(200, { rules: store.reorder(ownerId, body['ids']) });
        return true;
      }

      const id = decodeSegment(segments[0]);
      if (segments.length === 1) {
        if (method === 'GET') {
          ctx.sendJson(200, { rule: store.get(ownerId, id) });
          return true;
        }
        if (method === 'PATCH') {
          const existing = store.get(ownerId, id);
          const body = await ctx.readJson(MAX_BODY_BYTES);
          const fields = parseRuleInput(body, existing, labelExistsFor(ownerId));
          ctx.sendJson(200, { rule: store.update(ownerId, id, fields) });
          return true;
        }
        if (method === 'DELETE') {
          store.delete(ownerId, id);
          ctx.sendRaw(204, '', {});
          return true;
        }
        throw methodNotAllowed('GET, PATCH, DELETE');
      }

      if (segments.length === 2 && segments[1] === 'run') {
        if (method !== 'POST') throw methodNotAllowed('POST');
        store.get(ownerId, id);
        const body = await ctx.readJson(MAX_BODY_BYTES);
        ctx.sendJson(200, runRule(ownerId, id, parseFolder(body['folder'])));
        return true;
      }

      throw notFound('Route not found', 'NOT_FOUND');
    },
    applyToIngest,
    runRule,
    listRules: (ownerId: string) => store.list(ownerId),
    close(): void {
      store.close();
    },
  };
}
