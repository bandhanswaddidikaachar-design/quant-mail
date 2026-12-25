/**
 * People engine: owner-scoped saved contacts, photos and categories on node:sqlite,
 * plus vCard 3.0 export/import. Route layer lives in people-routes.ts.
 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { configureSqliteConnection } from './sqlite-pragmas.js';
import { RouteError, badRequest, conflict, notFound } from './route-context.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const EMAIL_TYPES = ['work', 'home', 'other'] as const;
export const PHONE_TYPES = ['mobile', 'work', 'home', 'other'] as const;
export const ADDRESS_TYPES = ['work', 'home', 'other'] as const;
export const CONTACT_SORTS = ['first', 'last', 'company'] as const;
export const CATEGORY_COLORS = ['blue', 'green', 'orange', 'red', 'purple', 'teal', 'pink', 'yellow', 'gray'] as const;
export const PHOTO_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const MAX_PHOTO_BYTES = 512 * 1024;

export type EmailType = (typeof EMAIL_TYPES)[number];
export type PhoneType = (typeof PHONE_TYPES)[number];
export type AddressType = (typeof ADDRESS_TYPES)[number];
export type ContactSort = (typeof CONTACT_SORTS)[number];
export type PhotoMime = (typeof PHOTO_MIME_TYPES)[number];

export interface ContactEmail {
  type: EmailType;
  address: string;
}

export interface ContactPhone {
  type: PhoneType;
  number: string;
}

export interface ContactAddress {
  type: AddressType;
  street?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
}

export interface Contact {
  id: string;
  ownerId: string;
  displayName: string;
  givenName?: string;
  surname?: string;
  nickname?: string;
  company?: string;
  jobTitle?: string;
  department?: string;
  emails: ContactEmail[];
  phones: ContactPhone[];
  addresses: ContactAddress[];
  birthday?: string;
  website?: string;
  notes?: string;
  categories: string[];
  favorite: boolean;
  hasPhoto: boolean;
  initials: string;
  createdAt: string;
  updatedAt: string;
}

export interface ContactCategory {
  name: string;
  color: string;
  count: number;
}

export interface ListContactsOptions {
  q?: string;
  favorite?: boolean;
  category?: string;
  sort?: ContactSort;
  limit?: number;
  cursor?: string;
}

export interface ListContactsResult {
  contacts: Contact[];
  nextCursor?: string;
  total: number;
}

export interface ContactPhoto {
  mime: PhotoMime;
  data: Buffer;
}

export interface PeopleStoreOptions {
  dbPath?: string;
  now?: () => Date;
}

export interface ImportResult {
  imported: number;
  skipped: number;
}

// ---------------------------------------------------------------------------
// Limits and validation
// ---------------------------------------------------------------------------

const MAX_CONTACTS_PER_OWNER = 10_000;
const MAX_IMPORT_CARDS = 5_000;
const MAX_EMAILS = 20;
const MAX_PHONES = 20;
const MAX_ADDRESSES = 10;
const MAX_CONTACT_CATEGORIES = 20;
const MAX_CATEGORIES_PER_OWNER = 100;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const NOTE_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const EMAIL_RE = /^[^\s@<>()[\],;:"\\]{1,64}@[^\s@<>()[\],;:"\\]+\.[^\s@<>()[\],;:"\\]+$/;
const PHONE_RE = /^[+(\d][\d\s().\-#*xX,;]{0,39}$/;
const BIRTHDAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

type Raw = Record<string, unknown>;

function isPlainObject(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isValidEmail(address: string): boolean {
  return address.length <= 254 && EMAIL_RE.test(address);
}

function isValidDate(value: string): boolean {
  const m = BIRTHDAY_RE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Reads an optional string field. undefined = absent, null = cleared (null or blank). */
function optString(raw: Raw, key: string, max: number, multiline = false): string | null | undefined {
  if (!(key in raw) || raw[key] === undefined) return undefined;
  const v = raw[key];
  if (v === null) return null;
  if (typeof v !== 'string') throw badRequest(`${key} must be a string`);
  const t = v.trim();
  if (t.length === 0) return null;
  if (t.length > max) throw badRequest(`${key} must be at most ${max} characters`);
  if ((multiline ? NOTE_CONTROL_CHARS : CONTROL_CHARS).test(t)) throw badRequest(`${key} contains invalid characters`);
  return t;
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[], fallback: T, label: string): T {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw badRequest(`${label} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function parseEmails(value: unknown): ContactEmail[] {
  if (!Array.isArray(value)) throw badRequest('emails must be an array');
  if (value.length > MAX_EMAILS) throw badRequest(`emails may contain at most ${MAX_EMAILS} entries`);
  const seen = new Set<string>();
  const out: ContactEmail[] = [];
  for (const item of value) {
    const entry: Raw = typeof item === 'string' ? { address: item } : isPlainObject(item) ? item : {};
    const address = typeof entry.address === 'string' ? entry.address.trim().toLowerCase() : '';
    if (!isValidEmail(address)) throw badRequest('emails contains an invalid email address');
    const type = enumValue(entry.type, EMAIL_TYPES, 'other', 'email type');
    if (seen.has(address)) continue;
    seen.add(address);
    out.push({ type, address });
  }
  return out;
}

function parsePhones(value: unknown): ContactPhone[] {
  if (!Array.isArray(value)) throw badRequest('phones must be an array');
  if (value.length > MAX_PHONES) throw badRequest(`phones may contain at most ${MAX_PHONES} entries`);
  const out: ContactPhone[] = [];
  for (const item of value) {
    const entry: Raw = typeof item === 'string' ? { number: item } : isPlainObject(item) ? item : {};
    const number = typeof entry.number === 'string' ? entry.number.trim() : '';
    if (!PHONE_RE.test(number) || !/\d/.test(number)) throw badRequest('phones contains an invalid phone number');
    out.push({ type: enumValue(entry.type, PHONE_TYPES, 'other', 'phone type'), number });
  }
  return out;
}

function parseAddresses(value: unknown): ContactAddress[] {
  if (!Array.isArray(value)) throw badRequest('addresses must be an array');
  if (value.length > MAX_ADDRESSES) throw badRequest(`addresses may contain at most ${MAX_ADDRESSES} entries`);
  const out: ContactAddress[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) throw badRequest('addresses must contain objects');
    const addr: ContactAddress = { type: enumValue(item.type, ADDRESS_TYPES, 'other', 'address type') };
    for (const key of ['street', 'city', 'region', 'postalCode', 'country'] as const) {
      const v = optString(item, key, key === 'street' ? 300 : 100, key === 'street');
      if (v) addr[key] = v;
    }
    if (Object.keys(addr).length === 1) continue; // type only: nothing to store
    out.push(addr);
  }
  return out;
}

function parseCategoryNames(value: unknown, label = 'categories'): string[] {
  if (!Array.isArray(value)) throw badRequest(`${label} must be an array`);
  if (value.length > MAX_CONTACT_CATEGORIES) throw badRequest(`${label} may contain at most ${MAX_CONTACT_CATEGORIES} entries`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const name = parseCategoryName(item);
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

function parseCategoryName(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('category name must be a string');
  const name = value.trim();
  if (name.length === 0 || name.length > 50) throw badRequest('category name must be 1-50 characters');
  if (CONTROL_CHARS.test(name)) throw badRequest('category name contains invalid characters');
  return name;
}

// ---------------------------------------------------------------------------
// Field model
// ---------------------------------------------------------------------------

const OPTIONAL_TEXT_FIELDS = [
  ['givenName', 100],
  ['surname', 100],
  ['nickname', 100],
  ['company', 200],
  ['jobTitle', 200],
  ['department', 200],
  ['website', 500],
  ['notes', 10_000],
] as const;

type OptionalTextKey = (typeof OPTIONAL_TEXT_FIELDS)[number][0];

interface ContactFields {
  displayName: string;
  givenName: string | null;
  surname: string | null;
  nickname: string | null;
  company: string | null;
  jobTitle: string | null;
  department: string | null;
  website: string | null;
  notes: string | null;
  birthday: string | null;
  emails: ContactEmail[];
  phones: ContactPhone[];
  addresses: ContactAddress[];
  categories: string[];
  favorite: boolean;
}

interface ParsedFields {
  displayName?: string | null;
  text: Partial<Record<OptionalTextKey, string | null>>;
  birthday?: string | null;
  emails?: ContactEmail[];
  phones?: ContactPhone[];
  addresses?: ContactAddress[];
  categories?: string[];
  favorite?: boolean;
}

function parseFields(raw: Raw): ParsedFields {
  const out: ParsedFields = { text: {} };
  const displayName = optString(raw, 'displayName', 200);
  if (displayName !== undefined) out.displayName = displayName;
  for (const [key, max] of OPTIONAL_TEXT_FIELDS) {
    const v = optString(raw, key, max, key === 'notes');
    if (v !== undefined) out.text[key] = v;
  }
  const website = out.text.website;
  if (website && !/^https?:\/\/[^\s]+$/i.test(website)) throw badRequest('website must be an http(s) URL');
  const birthday = optString(raw, 'birthday', 10);
  if (birthday !== undefined) {
    if (birthday !== null && !isValidDate(birthday)) throw badRequest('birthday must be a valid YYYY-MM-DD date');
    out.birthday = birthday;
  }
  if (raw.emails !== undefined) out.emails = parseEmails(raw.emails);
  if (raw.phones !== undefined) out.phones = parsePhones(raw.phones);
  if (raw.addresses !== undefined) out.addresses = parseAddresses(raw.addresses);
  if (raw.categories !== undefined) out.categories = parseCategoryNames(raw.categories);
  if (raw.favorite !== undefined) {
    if (typeof raw.favorite !== 'boolean') throw badRequest('favorite must be a boolean');
    out.favorite = raw.favorite;
  }
  return out;
}

function emptyFields(): ContactFields {
  return {
    displayName: '',
    givenName: null,
    surname: null,
    nickname: null,
    company: null,
    jobTitle: null,
    department: null,
    website: null,
    notes: null,
    birthday: null,
    emails: [],
    phones: [],
    addresses: [],
    categories: [],
    favorite: false,
  };
}

function deriveDisplayName(f: ContactFields): string {
  const name = [f.givenName, f.surname].filter(Boolean).join(' ').trim();
  if (name) return name;
  if (f.emails[0]) return f.emails[0].address;
  if (f.phones[0]) return f.phones[0].number;
  return '';
}

/** Applies parsed input onto base. When `reDerive` is set a missing displayName is recomputed. */
function applyFields(base: ContactFields, parsed: ParsedFields, reDerive: boolean): ContactFields {
  const next: ContactFields = { ...base };
  for (const [key] of OPTIONAL_TEXT_FIELDS) {
    const v = parsed.text[key];
    if (v !== undefined) next[key] = v;
  }
  if (parsed.birthday !== undefined) next.birthday = parsed.birthday;
  if (parsed.emails) next.emails = parsed.emails;
  if (parsed.phones) next.phones = parsed.phones;
  if (parsed.addresses) next.addresses = parsed.addresses;
  if (parsed.categories) next.categories = parsed.categories;
  if (parsed.favorite !== undefined) next.favorite = parsed.favorite;
  if (parsed.displayName) {
    next.displayName = parsed.displayName;
  } else if (parsed.displayName === null || reDerive) {
    next.displayName = deriveDisplayName(next);
  }
  if (!next.displayName) next.displayName = deriveDisplayName(next);
  if (!next.displayName) throw badRequest('At least one of name, email or phone is required');
  return next;
}

export function computeInitials(c: { displayName: string; givenName?: string | null; surname?: string | null }): string {
  const first = (s: string): string => {
    const m = /[\p{L}\p{N}]/u.exec(s);
    return m ? m[0].toUpperCase() : '';
  };
  if (c.givenName && c.surname) return first(c.givenName) + first(c.surname);
  const name = c.displayName.includes('@') ? (c.displayName.split('@')[0] ?? '') : c.displayName;
  const words = name.split(/[\s._-]+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  if (words.length === 0) return '?';
  if (words.length === 1 || c.displayName.includes('@')) return first(words[0] ?? '') || '?';
  return (first(words[0] ?? '') + first(words[words.length - 1] ?? '')) || '?';
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pe_contacts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  given_name TEXT,
  surname TEXT,
  nickname TEXT,
  company TEXT,
  job_title TEXT,
  department TEXT,
  emails_json TEXT NOT NULL DEFAULT '[]',
  phones_json TEXT NOT NULL DEFAULT '[]',
  addresses_json TEXT NOT NULL DEFAULT '[]',
  birthday TEXT,
  website TEXT,
  notes TEXT,
  categories_json TEXT NOT NULL DEFAULT '[]',
  favorite INTEGER NOT NULL DEFAULT 0,
  has_photo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pe_contacts_owner ON pe_contacts (owner_id);
CREATE TABLE IF NOT EXISTS pe_photos (
  contact_id TEXT PRIMARY KEY REFERENCES pe_contacts (id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pe_categories (
  owner_id TEXT NOT NULL,
  name_key TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, name_key)
);
`;

function parseJsonArray<T>(text: unknown): T[] {
  if (typeof text !== 'string') return [];
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

const textOrNull = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

function rowToFields(row: Row): ContactFields {
  return {
    displayName: String(row.display_name ?? ''),
    givenName: textOrNull(row.given_name),
    surname: textOrNull(row.surname),
    nickname: textOrNull(row.nickname),
    company: textOrNull(row.company),
    jobTitle: textOrNull(row.job_title),
    department: textOrNull(row.department),
    website: textOrNull(row.website),
    notes: textOrNull(row.notes),
    birthday: textOrNull(row.birthday),
    emails: parseJsonArray<ContactEmail>(row.emails_json),
    phones: parseJsonArray<ContactPhone>(row.phones_json),
    addresses: parseJsonArray<ContactAddress>(row.addresses_json),
    categories: parseJsonArray<string>(row.categories_json),
    favorite: Number(row.favorite) === 1,
  };
}

function rowToContact(row: Row): Contact {
  const f = rowToFields(row);
  const contact: Contact = {
    id: String(row.id),
    ownerId: String(row.owner_id),
    displayName: f.displayName,
    emails: f.emails,
    phones: f.phones,
    addresses: f.addresses,
    categories: f.categories,
    favorite: f.favorite,
    hasPhoto: Number(row.has_photo) === 1,
    initials: computeInitials(f),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
  if (f.givenName) contact.givenName = f.givenName;
  if (f.surname) contact.surname = f.surname;
  if (f.nickname) contact.nickname = f.nickname;
  if (f.company) contact.company = f.company;
  if (f.jobTitle) contact.jobTitle = f.jobTitle;
  if (f.department) contact.department = f.department;
  if (f.birthday) contact.birthday = f.birthday;
  if (f.website) contact.website = f.website;
  if (f.notes) contact.notes = f.notes;
  return contact;
}

const digitsOf = (s: string): string => s.replace(/\D/g, '');

function searchHaystack(c: Contact): string {
  const parts: string[] = [c.displayName, c.givenName ?? '', c.surname ?? '', c.nickname ?? '', c.company ?? ''];
  for (const e of c.emails) parts.push(e.address);
  for (const p of c.phones) parts.push(p.number, digitsOf(p.number));
  return parts.join('\n').toLowerCase();
}

function matchesQuery(c: Contact, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const hay = searchHaystack(c);
  return tokens.every((t) => hay.includes(t));
}

function tokenize(q: string | undefined): string[] {
  return (q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
}

function sortKey(c: Contact, sort: ContactSort): string {
  const words = c.displayName.trim().split(/\s+/);
  switch (sort) {
    case 'first':
      return (c.givenName ?? words[0] ?? '').toLowerCase();
    case 'last':
      return (c.surname ?? (words.length > 1 ? (words[words.length - 1] ?? '') : (words[0] ?? ''))).toLowerCase();
    case 'company':
      return (c.company ?? '').toLowerCase();
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): number {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (isPlainObject(v) && typeof v.o === 'number' && Number.isInteger(v.o) && v.o >= 0) return v.o;
  } catch {
    // fall through
  }
  throw badRequest('cursor is invalid', 'INVALID_CURSOR');
}

// ---------------------------------------------------------------------------
// Photo helpers
// ---------------------------------------------------------------------------

function hasMagic(mime: PhotoMime, b: Buffer): boolean {
  switch (mime) {
    case 'image/png':
      return b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
    case 'image/jpeg':
      return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case 'image/webp':
      return b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
  }
}

export function parsePhotoDataUrl(dataUrl: unknown): ContactPhoto {
  if (typeof dataUrl !== 'string') throw badRequest('dataUrl must be a string');
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!m) throw badRequest('dataUrl must be a base64 data URL of type image/png, image/jpeg or image/webp');
  const mime = m[1] as PhotoMime;
  const b64 = (m[2] ?? '').replace(/\s+/g, '');
  if (Math.floor((b64.length * 3) / 4) > MAX_PHOTO_BYTES + 3) {
    throw photoTooLarge();
  }
  const data = Buffer.from(b64, 'base64');
  if (data.length === 0) throw badRequest('photo is empty');
  if (data.length > MAX_PHOTO_BYTES) throw photoTooLarge();
  if (!hasMagic(mime, data)) throw badRequest(`photo content does not match ${mime}`);
  return { mime, data };
}

function photoTooLarge(): RouteError {
  return new RouteError('PHOTO_TOO_LARGE', 413, `Photo must be at most ${MAX_PHOTO_BYTES / 1024} KiB`);
}

// ---------------------------------------------------------------------------
// vCard 3.0
// ---------------------------------------------------------------------------

const vEsc = (s: string): string =>
  s.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');

function vUnesc(s: string): string {
  return s.replace(/\\([nN,;\\])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

/** Splits on an unescaped delimiter, leaving escapes intact. */
function splitUnescaped(s: string, delim: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] ?? '';
    if (ch === '\\' && i + 1 < s.length) {
      cur += ch + (s[i + 1] ?? '');
      i++;
    } else if (ch === delim) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export function foldVcardLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const parts: string[] = [];
  let cur = '';
  let bytes = 0;
  let limit = 75;
  for (const ch of line) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > limit) {
      parts.push(cur);
      cur = '';
      bytes = 0;
      limit = 74;
    }
    cur += ch;
    bytes += b;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}

function vcardRev(iso: string): string {
  return iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

export function contactToVcard(c: Contact): string {
  const lines: string[] = ['BEGIN:VCARD', 'VERSION:3.0', 'PRODID:-//QuantMail//People//EN', `UID:${c.id}`];
  lines.push(`FN:${vEsc(c.displayName)}`);
  lines.push(`N:${vEsc(c.surname ?? '')};${vEsc(c.givenName ?? '')};;;`);
  if (c.nickname) lines.push(`NICKNAME:${vEsc(c.nickname)}`);
  if (c.company || c.department) lines.push(`ORG:${vEsc(c.company ?? '')};${vEsc(c.department ?? '')}`);
  if (c.jobTitle) lines.push(`TITLE:${vEsc(c.jobTitle)}`);
  for (const e of c.emails) {
    const t = e.type === 'work' ? ',WORK' : e.type === 'home' ? ',HOME' : '';
    lines.push(`EMAIL;TYPE=INTERNET${t}:${vEsc(e.address)}`);
  }
  for (const p of c.phones) {
    const t = p.type === 'mobile' ? 'CELL' : p.type === 'work' ? 'WORK' : p.type === 'home' ? 'HOME' : 'VOICE';
    lines.push(`TEL;TYPE=${t}:${vEsc(p.number)}`);
  }
  for (const a of c.addresses) {
    const t = a.type.toUpperCase();
    lines.push(
      `ADR;TYPE=${t}:;;${vEsc(a.street ?? '')};${vEsc(a.city ?? '')};${vEsc(a.region ?? '')};${vEsc(a.postalCode ?? '')};${vEsc(a.country ?? '')}`,
    );
  }
  if (c.birthday) lines.push(`BDAY:${c.birthday}`);
  if (c.website) lines.push(`URL:${c.website}`);
  if (c.notes) lines.push(`NOTE:${vEsc(c.notes)}`);
  if (c.categories.length > 0) lines.push(`CATEGORIES:${c.categories.map(vEsc).join(',')}`);
  if (c.favorite) lines.push('X-QUANTMAIL-FAVORITE:TRUE');
  lines.push(`REV:${vcardRev(c.updatedAt)}`, 'END:VCARD');
  return lines.map(foldVcardLine).join('\r\n') + '\r\n';
}

interface VLine {
  name: string;
  params: Record<string, string[]>;
  value: string;
}

function parseVLine(line: string): VLine | null {
  let inQuote = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ':' && !inQuote) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const pieces: string[] = [];
  let cur = '';
  inQuote = false;
  for (const ch of head) {
    if (ch === '"') {
      inQuote = !inQuote;
      cur += ch;
    } else if (ch === ';' && !inQuote) {
      pieces.push(cur);
      cur = '';
    } else cur += ch;
  }
  pieces.push(cur);
  const rawName = (pieces[0] ?? '').trim();
  const name = rawName.replace(/^[A-Za-z0-9-]+\./, '').toUpperCase();
  if (!name) return null;
  const params: Record<string, string[]> = {};
  for (const p of pieces.slice(1)) {
    const eq = p.indexOf('=');
    const key = (eq === -1 ? 'TYPE' : p.slice(0, eq)).trim().toUpperCase();
    const val = eq === -1 ? p : p.slice(eq + 1);
    const list = (params[key] ??= []);
    for (const v of val.split(',')) list.push(v.replace(/^"|"$/g, '').trim().toUpperCase());
  }
  return { name, params, value };
}

/** Splits vCard text into cards of parsed content lines (handles folding and CRLF/LF). */
export function parseVcardText(text: string): VLine[][] {
  const unfolded = text.replace(/\r\n|\r/g, '\n').replace(/\n[ \t]/g, '');
  const cards: VLine[][] = [];
  let current: VLine[] | null = null;
  for (const raw of unfolded.split('\n')) {
    const line = raw.trim() === '' ? '' : raw;
    if (!line) continue;
    const upper = line.trim().toUpperCase();
    if (upper === 'BEGIN:VCARD') {
      current = [];
    } else if (upper === 'END:VCARD') {
      if (current) cards.push(current);
      current = null;
    } else if (current) {
      const parsed = parseVLine(line);
      if (parsed) current.push(parsed);
    }
  }
  return cards;
}

const clip = (s: string, max: number): string => s.trim().slice(0, max);

/** Builds lenient create-input from a parsed card; invalid sub-values are dropped, not fatal. */
function vcardToInput(lines: VLine[]): Raw {
  const input: Raw = {};
  const emails: Raw[] = [];
  const phones: Raw[] = [];
  const addresses: Raw[] = [];
  const categories: string[] = [];
  const typeOf = (l: VLine): string[] => l.params.TYPE ?? [];
  const set = (key: string, value: string, max: number): void => {
    const v = clip(value, max).replace(key === 'notes' ? NOTE_CONTROL_CHARS : CONTROL_CHARS, ' ');
    if (v) input[key] = v;
  };
  for (const l of lines) {
    switch (l.name) {
      case 'FN':
        set('displayName', vUnesc(l.value), 200);
        break;
      case 'N': {
        const c = splitUnescaped(l.value, ';').map(vUnesc);
        set('surname', c[0] ?? '', 100);
        set('givenName', c[1] ?? '', 100);
        break;
      }
      case 'NICKNAME':
        set('nickname', vUnesc(splitUnescaped(l.value, ',')[0] ?? ''), 100);
        break;
      case 'ORG': {
        const c = splitUnescaped(l.value, ';').map(vUnesc);
        set('company', c[0] ?? '', 200);
        set('department', c[1] ?? '', 200);
        break;
      }
      case 'TITLE':
        set('jobTitle', vUnesc(l.value), 200);
        break;
      case 'EMAIL': {
        const address = vUnesc(l.value).trim().replace(/^mailto:/i, '').toLowerCase();
        if (!isValidEmail(address)) break;
        const t = typeOf(l);
        emails.push({ type: t.includes('WORK') ? 'work' : t.includes('HOME') ? 'home' : 'other', address });
        break;
      }
      case 'TEL': {
        const number = vUnesc(l.value).trim().replace(/^tel:/i, '');
        if (!PHONE_RE.test(number) || !/\d/.test(number)) break;
        const t = typeOf(l);
        const type = t.includes('CELL') || t.includes('MOBILE') ? 'mobile' : t.includes('WORK') ? 'work' : t.includes('HOME') ? 'home' : 'other';
        phones.push({ type, number });
        break;
      }
      case 'ADR': {
        const c = splitUnescaped(l.value, ';').map(vUnesc);
        const t = typeOf(l);
        const a: Raw = { type: t.includes('WORK') ? 'work' : t.includes('HOME') ? 'home' : 'other' };
        const fields: Array<[string, string | undefined, number]> = [
          ['street', c[2], 300],
          ['city', c[3], 100],
          ['region', c[4], 100],
          ['postalCode', c[5], 100],
          ['country', c[6], 100],
        ];
        for (const [k, v, max] of fields) {
          const s = clip(v ?? '', max).replace(k === 'street' ? NOTE_CONTROL_CHARS : CONTROL_CHARS, ' ');
          if (s) a[k] = s;
        }
        if (Object.keys(a).length > 1) addresses.push(a);
        break;
      }
      case 'BDAY': {
        const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(l.value.trim());
        if (m) {
          const d = `${m[1]}-${m[2]}-${m[3]}`;
          if (isValidDate(d)) input.birthday = d;
        }
        break;
      }
      case 'URL': {
        const u = l.value.trim();
        if (/^https?:\/\/\S+$/i.test(u) && u.length <= 500) input.website = u;
        break;
      }
      case 'NOTE':
        set('notes', vUnesc(l.value), 10_000);
        break;
      case 'CATEGORIES':
        for (const c of splitUnescaped(l.value, ',')) {
          const name = clip(vUnesc(c), 50).replace(CONTROL_CHARS, ' ');
          if (name) categories.push(name);
        }
        break;
      case 'X-QUANTMAIL-FAVORITE':
        input.favorite = l.value.trim().toUpperCase() === 'TRUE';
        break;
      default:
        break;
    }
  }
  input.emails = emails.slice(0, MAX_EMAILS);
  input.phones = phones.slice(0, MAX_PHONES);
  input.addresses = addresses.slice(0, MAX_ADDRESSES);
  input.categories = categories.slice(0, MAX_CONTACT_CATEGORIES);
  return input;
}

// ---------------------------------------------------------------------------
// vCard 4.0 (RFC 6350) — additive read/write alongside vCard 3.0
// ---------------------------------------------------------------------------

export type VcardVersion = '3.0' | '4.0';

export interface ParsedVcardContact {
  /** Card UID (with leading `urn:uuid:` stripped when present). */
  uid?: string;
  /** Declared vCard version (defaults to '3.0' when absent or unrecognized). */
  version: VcardVersion;
  /** Create/update input fields compatible with PeopleStore.create / PeopleStore.update. */
  fields: Record<string, unknown>;
  /** Optional inline PHOTO converted to a data URL (if supported image mime). */
  photoDataUrl?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEL_URI_SAFE_RE = /^[+\d][\d().-]*$/;
const PHOTO_MIME_BY_TYPE: Record<string, PhotoMime> = {
  PNG: 'image/png',
  'IMAGE/PNG': 'image/png',
  JPEG: 'image/jpeg',
  JPG: 'image/jpeg',
  'IMAGE/JPEG': 'image/jpeg',
  WEBP: 'image/webp',
  'IMAGE/WEBP': 'image/webp',
};

/** Serializes one contact as an RFC 6350 vCard 4.0 document (CRLF, 75-octet folded). */
export function contactToVcard4(c: Contact, uidOverride?: string): string {
  const rawUid = (uidOverride ?? c.id).replace(CONTROL_CHARS, '').trim() || c.id;
  const uidValue = rawUid.toLowerCase().startsWith('urn:uuid:')
    ? rawUid
    : UUID_RE.test(rawUid)
      ? `urn:uuid:${rawUid}`
      : rawUid;
  const lines: string[] = [
    'BEGIN:VCARD',
    'VERSION:4.0',
    'PRODID:-//QuantMail//People//EN',
    'KIND:individual',
    `UID:${uidValue}`,
    `FN:${vEsc(c.displayName)}`,
    `N:${vEsc(c.surname ?? '')};${vEsc(c.givenName ?? '')};;;`,
  ];
  if (c.nickname) lines.push(`NICKNAME:${vEsc(c.nickname)}`);
  if (c.company || c.department) lines.push(`ORG:${vEsc(c.company ?? '')};${vEsc(c.department ?? '')}`);
  if (c.jobTitle) lines.push(`TITLE:${vEsc(c.jobTitle)}`);
  for (const e of c.emails) {
    const t = e.type === 'work' ? ';TYPE=work' : e.type === 'home' ? ';TYPE=home' : '';
    lines.push(`EMAIL${t}:${vEsc(e.address)}`);
  }
  for (const p of c.phones) {
    const t = p.type === 'mobile' ? 'cell' : p.type === 'work' ? 'work,voice' : p.type === 'home' ? 'home,voice' : 'voice';
    if (TEL_URI_SAFE_RE.test(p.number)) {
      lines.push(`TEL;VALUE=uri;TYPE="${t}":tel:${p.number}`);
    } else {
      lines.push(`TEL;TYPE="${t}":${vEsc(p.number)}`);
    }
  }
  for (const a of c.addresses) {
    const t = a.type === 'work' ? 'work' : a.type === 'home' ? 'home' : 'other';
    lines.push(
      `ADR;TYPE=${t}:;;${vEsc(a.street ?? '')};${vEsc(a.city ?? '')};${vEsc(a.region ?? '')};${vEsc(a.postalCode ?? '')};${vEsc(a.country ?? '')}`,
    );
  }
  if (c.birthday) lines.push(`BDAY:${c.birthday.replace(/-/g, '')}`);
  if (c.website) lines.push(`URL:${c.website}`);
  if (c.notes) lines.push(`NOTE:${vEsc(c.notes)}`);
  if (c.categories.length > 0) lines.push(`CATEGORIES:${c.categories.map(vEsc).join(',')}`);
  if (c.favorite) lines.push('X-QUANTMAIL-FAVORITE:TRUE');
  lines.push(`REV:${vcardRev(c.updatedAt)}`, 'END:VCARD');
  return lines.map(foldVcardLine).join('\r\n') + '\r\n';
}

/** Serializes a contact as either vCard 3.0 or vCard 4.0. */
export function contactToVcardVersion(c: Contact, version: VcardVersion, uidOverride?: string): string {
  if (version === '4.0') return contactToVcard4(c, uidOverride);
  if (!uidOverride || uidOverride === c.id) return contactToVcard(c);
  const cleanUid = uidOverride.replace(CONTROL_CHARS, '').trim();
  if (!cleanUid) return contactToVcard(c);
  return contactToVcard({ ...c, id: cleanUid });
}

function extractPhotoDataUrl(l: VLine): string | undefined {
  const val = l.value.trim();
  if (/^data:image\/(png|jpeg|webp);base64,/i.test(val)) return val;
  const media = (l.params.MEDIATYPE ?? [])[0] ?? '';
  const type = (l.params.TYPE ?? []).find((t) => PHOTO_MIME_BY_TYPE[t] !== undefined) ?? '';
  const mime = PHOTO_MIME_BY_TYPE[media] ?? PHOTO_MIME_BY_TYPE[type];
  const encoding = (l.params.ENCODING ?? [])[0] ?? '';
  if (mime && (encoding === 'B' || encoding === 'BASE64' || !val.includes(':'))) {
    const clean = val.replace(/\s+/g, '');
    if (clean.length > 0) return `data:${mime};base64,${clean}`;
  }
  return undefined;
}

/**
 * Parses vCard 4.0 (and 3.0) text into structured contacts suitable for CardDAV PUT/import.
 * Preserves UID and inline PHOTO metadata in addition to PeopleStore fields.
 */
export function parseVcard4(vcf: string): ParsedVcardContact[] {
  const cards = parseVcardText(vcf);
  const out: ParsedVcardContact[] = [];
  for (const lines of cards) {
    let version: VcardVersion = '3.0';
    let uid: string | undefined;
    let photoDataUrl: string | undefined;
    for (const l of lines) {
      if (l.name === 'VERSION') {
        const v = l.value.trim();
        if (v.startsWith('4.')) version = '4.0';
      } else if (l.name === 'UID') {
        const raw = vUnesc(l.value).replace(CONTROL_CHARS, '').trim();
        if (raw) uid = raw.replace(/^urn:uuid:/i, '');
      } else if (l.name === 'PHOTO' && !photoDataUrl) {
        photoDataUrl = extractPhotoDataUrl(l);
      }
    }
    const fields = vcardToInput(lines);
    const parsed: ParsedVcardContact = { version, fields };
    if (uid) parsed.uid = uid;
    if (photoDataUrl) parsed.photoDataUrl = photoDataUrl;
    out.push(parsed);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

function requireOwner(ownerId: string): void {
  if (typeof ownerId !== 'string' || ownerId.length === 0) throw badRequest('ownerId is required');
}

export class PeopleStore {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;

  constructor(options: PeopleStoreOptions = {}) {
    this.db = new DatabaseSync(options.dbPath ?? ':memory:');
    this.clock = options.now ?? (() => new Date());
    this.db.exec('PRAGMA foreign_keys = ON;');
    configureSqliteConnection(this.db, options.dbPath);
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  private nowIso(): string {
    return this.clock().toISOString();
  }

  // ---- Contacts ------------------------------------------------------------

  private allContacts(ownerId: string): Contact[] {
    const rows = this.db.prepare('SELECT * FROM pe_contacts WHERE owner_id = ?').all(ownerId) as Row[];
    return rows.map(rowToContact);
  }

  private getRow(ownerId: string, id: string): Row {
    requireOwner(ownerId);
    const row = this.db.prepare('SELECT * FROM pe_contacts WHERE id = ? AND owner_id = ?').get(id, ownerId) as Row | undefined;
    if (!row) throw notFound('Contact not found', 'CONTACT_NOT_FOUND');
    return row;
  }

  list(ownerId: string, opts: ListContactsOptions = {}): ListContactsResult {
    requireOwner(ownerId);
    const sort = opts.sort ?? 'first';
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(opts.limit ?? DEFAULT_LIMIT)));
    const offset = opts.cursor ? decodeCursor(opts.cursor) : 0;
    const tokens = tokenize(opts.q);
    const category = opts.category?.trim().toLowerCase();

    let items = this.allContacts(ownerId).filter((c) => {
      if (opts.favorite !== undefined && c.favorite !== opts.favorite) return false;
      if (category && !c.categories.some((n) => n.toLowerCase() === category)) return false;
      return matchesQuery(c, tokens);
    });

    items = items
      .map((c) => ({ c, key: sortKey(c, sort), name: c.displayName.toLowerCase() }))
      .sort((a, b) => {
        // Empty keys (e.g. no company) sort last.
        if (!a.key !== !b.key) return a.key ? -1 : 1;
        return a.key.localeCompare(b.key) || a.name.localeCompare(b.name) || a.c.id.localeCompare(b.c.id);
      })
      .map((x) => x.c);

    const total = items.length;
    const page = items.slice(offset, offset + limit);
    const result: ListContactsResult = { contacts: page, total };
    if (offset + limit < total) result.nextCursor = encodeCursor(offset + limit);
    return result;
  }

  get(ownerId: string, id: string): Contact {
    return rowToContact(this.getRow(ownerId, id));
  }

  create(ownerId: string, raw: unknown): Contact {
    requireOwner(ownerId);
    if (!isPlainObject(raw)) throw badRequest('Request body must be an object');
    const fields = applyFields(emptyFields(), parseFields(raw), true);
    return this.insert(ownerId, fields);
  }

  private insert(ownerId: string, f: ContactFields): Contact {
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM pe_contacts WHERE owner_id = ?').get(ownerId) as Row | undefined;
    if (Number(count?.n ?? 0) >= MAX_CONTACTS_PER_OWNER) {
      throw conflict(`Contact limit of ${MAX_CONTACTS_PER_OWNER} reached`, 'CONTACT_LIMIT');
    }
    const id = randomUUID();
    const now = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO pe_contacts (id, owner_id, display_name, given_name, surname, nickname, company, job_title, department,
           emails_json, phones_json, addresses_json, birthday, website, notes, categories_json, favorite, has_photo,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        ownerId,
        f.displayName,
        f.givenName,
        f.surname,
        f.nickname,
        f.company,
        f.jobTitle,
        f.department,
        JSON.stringify(f.emails),
        JSON.stringify(f.phones),
        JSON.stringify(f.addresses),
        f.birthday,
        f.website,
        f.notes,
        JSON.stringify(f.categories),
        f.favorite ? 1 : 0,
        now,
        now,
      );
    return this.get(ownerId, id);
  }

  update(ownerId: string, id: string, raw: unknown): Contact {
    if (!isPlainObject(raw)) throw badRequest('Request body must be an object');
    const row = this.getRow(ownerId, id);
    const base = rowToFields(row);
    const parsed = parseFields(raw);
    // Keep an auto-derived display name in sync when the fields it derives from change.
    const wasDerived = base.displayName === deriveDisplayName(base);
    const touchesName =
      parsed.text.givenName !== undefined || parsed.text.surname !== undefined || parsed.emails !== undefined || parsed.phones !== undefined;
    const next = applyFields(base, parsed, wasDerived && touchesName && parsed.displayName === undefined);
    this.db
      .prepare(
        `UPDATE pe_contacts SET display_name = ?, given_name = ?, surname = ?, nickname = ?, company = ?, job_title = ?,
           department = ?, emails_json = ?, phones_json = ?, addresses_json = ?, birthday = ?, website = ?, notes = ?,
           categories_json = ?, favorite = ?, updated_at = ?
         WHERE id = ? AND owner_id = ?`,
      )
      .run(
        next.displayName,
        next.givenName,
        next.surname,
        next.nickname,
        next.company,
        next.jobTitle,
        next.department,
        JSON.stringify(next.emails),
        JSON.stringify(next.phones),
        JSON.stringify(next.addresses),
        next.birthday,
        next.website,
        next.notes,
        JSON.stringify(next.categories),
        next.favorite ? 1 : 0,
        this.nowIso(),
        id,
        ownerId,
      );
    return this.get(ownerId, id);
  }

  delete(ownerId: string, id: string): void {
    this.getRow(ownerId, id);
    this.db.prepare('DELETE FROM pe_photos WHERE contact_id = ? AND owner_id = ?').run(id, ownerId);
    this.db.prepare('DELETE FROM pe_contacts WHERE id = ? AND owner_id = ?').run(id, ownerId);
  }

  // ---- Photos --------------------------------------------------------------

  setPhoto(ownerId: string, id: string, dataUrl: unknown): Contact {
    this.getRow(ownerId, id);
    const photo = parsePhotoDataUrl(dataUrl);
    const now = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO pe_photos (contact_id, owner_id, mime, data, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (contact_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(id, ownerId, photo.mime, photo.data, now);
    this.db.prepare('UPDATE pe_contacts SET has_photo = 1, updated_at = ? WHERE id = ? AND owner_id = ?').run(now, id, ownerId);
    return this.get(ownerId, id);
  }

  getPhoto(ownerId: string, id: string): ContactPhoto {
    this.getRow(ownerId, id);
    const row = this.db.prepare('SELECT mime, data FROM pe_photos WHERE contact_id = ? AND owner_id = ?').get(id, ownerId) as Row | undefined;
    if (!row) throw notFound('Contact has no photo', 'PHOTO_NOT_FOUND');
    return { mime: String(row.mime) as PhotoMime, data: Buffer.from(row.data as Uint8Array) };
  }

  deletePhoto(ownerId: string, id: string): void {
    this.getRow(ownerId, id);
    this.db.prepare('DELETE FROM pe_photos WHERE contact_id = ? AND owner_id = ?').run(id, ownerId);
    this.db.prepare('UPDATE pe_contacts SET has_photo = 0, updated_at = ? WHERE id = ? AND owner_id = ?').run(this.nowIso(), id, ownerId);
  }

  // ---- Categories ----------------------------------------------------------

  listCategories(ownerId: string): ContactCategory[] {
    requireOwner(ownerId);
    const defined = this.db.prepare('SELECT name, name_key, color FROM pe_categories WHERE owner_id = ?').all(ownerId) as Row[];
    const map = new Map<string, ContactCategory>();
    for (const r of defined) map.set(String(r.name_key), { name: String(r.name), color: String(r.color), count: 0 });
    for (const c of this.allContacts(ownerId)) {
      for (const name of c.categories) {
        const key = name.toLowerCase();
        const entry = map.get(key) ?? { name, color: 'gray', count: 0 };
        entry.count++;
        map.set(key, entry);
      }
    }
    return [...map.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  createCategory(ownerId: string, raw: unknown): ContactCategory {
    requireOwner(ownerId);
    if (!isPlainObject(raw)) throw badRequest('Request body must be an object');
    const name = parseCategoryName(raw.name);
    const color = raw.color === undefined ? 'gray' : raw.color;
    if (typeof color !== 'string' || !((CATEGORY_COLORS as readonly string[]).includes(color) || HEX_COLOR_RE.test(color))) {
      throw badRequest(`color must be one of: ${CATEGORY_COLORS.join(', ')} or a #rrggbb hex value`);
    }
    const key = name.toLowerCase();
    const exists = this.db.prepare('SELECT 1 AS x FROM pe_categories WHERE owner_id = ? AND name_key = ?').get(ownerId, key);
    if (exists) throw conflict('Category already exists', 'CATEGORY_EXISTS');
    const n = this.db.prepare('SELECT COUNT(*) AS n FROM pe_categories WHERE owner_id = ?').get(ownerId) as Row | undefined;
    if (Number(n?.n ?? 0) >= MAX_CATEGORIES_PER_OWNER) throw conflict(`Category limit of ${MAX_CATEGORIES_PER_OWNER} reached`, 'CATEGORY_LIMIT');
    this.db
      .prepare('INSERT INTO pe_categories (owner_id, name_key, name, color, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(ownerId, key, name, color, this.nowIso());
    const found = this.listCategories(ownerId).find((c) => c.name.toLowerCase() === key);
    return found ?? { name, color, count: 0 };
  }

  deleteCategory(ownerId: string, name: string): void {
    requireOwner(ownerId);
    const key = name.trim().toLowerCase();
    const res = this.db.prepare('DELETE FROM pe_categories WHERE owner_id = ? AND name_key = ?').run(ownerId, key);
    let touched = 0;
    const now = this.nowIso();
    for (const c of this.allContacts(ownerId)) {
      if (!c.categories.some((n) => n.toLowerCase() === key)) continue;
      const rest = c.categories.filter((n) => n.toLowerCase() !== key);
      this.db
        .prepare('UPDATE pe_contacts SET categories_json = ?, updated_at = ? WHERE id = ? AND owner_id = ?')
        .run(JSON.stringify(rest), now, c.id, ownerId);
      touched++;
    }
    if (Number(res.changes) === 0 && touched === 0) throw notFound('Category not found', 'CATEGORY_NOT_FOUND');
  }

  // ---- Lookups for autocomplete / suggestions -------------------------------

  /** One entry per saved email address of contacts matching q. */
  searchSaved(ownerId: string, q: string | undefined, limit: number): Array<{ name: string; email: string }> {
    requireOwner(ownerId);
    const tokens = tokenize(q);
    const max = Math.max(0, Math.floor(limit));
    if (max === 0) return [];
    const contacts = this.allContacts(ownerId)
      .filter((c) => c.emails.length > 0)
      .sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.displayName.toLowerCase().localeCompare(b.displayName.toLowerCase()));
    const out: Array<{ name: string; email: string }> = [];
    const seen = new Set<string>();
    for (const c of contacts) {
      const nameHay = [c.displayName, c.givenName, c.surname, c.nickname, c.company].filter(Boolean).join('\n').toLowerCase();
      const nameMatch = tokens.every((t) => nameHay.includes(t));
      for (const e of c.emails) {
        const emailMatch = tokens.every((t) => nameHay.includes(t) || e.address.includes(t));
        if (!nameMatch && !emailMatch) continue;
        if (seen.has(e.address)) continue;
        seen.add(e.address);
        out.push({ name: c.displayName, email: e.address });
        if (out.length >= max) return out;
      }
    }
    return out;
  }

  savedEmails(ownerId: string): Set<string> {
    requireOwner(ownerId);
    const set = new Set<string>();
    for (const c of this.allContacts(ownerId)) for (const e of c.emails) set.add(e.address.toLowerCase());
    return set;
  }

  // ---- vCard ---------------------------------------------------------------

  exportVcf(ownerId: string): string {
    requireOwner(ownerId);
    const contacts = this.allContacts(ownerId).sort((a, b) => a.displayName.toLowerCase().localeCompare(b.displayName.toLowerCase()));
    return contacts.map(contactToVcard).join('');
  }

  importVcf(ownerId: string, vcf: string): ImportResult {
    requireOwner(ownerId);
    const cards = parseVcardText(vcf);
    if (cards.length > MAX_IMPORT_CARDS) throw badRequest(`A single import may contain at most ${MAX_IMPORT_CARDS} contacts`, 'TOO_MANY_CONTACTS');
    const existing = this.allContacts(ownerId);
    const emailSet = new Set<string>();
    const noEmailKeys = new Set<string>();
    const noEmailKey = (name: string, phones: string[]): string => `${name.toLowerCase()}|${[...phones].sort().join(',')}`;
    for (const c of existing) {
      for (const e of c.emails) emailSet.add(e.address);
      if (c.emails.length === 0) noEmailKeys.add(noEmailKey(c.displayName, c.phones.map((p) => digitsOf(p.number))));
    }
    let imported = 0;
    let skipped = 0;
    for (const card of cards) {
      try {
        const input = vcardToInput(card);
        const fields = applyFields(emptyFields(), parseFields(input), true);
        const addresses = fields.emails.map((e) => e.address);
        const key = noEmailKey(fields.displayName, fields.phones.map((p) => digitsOf(p.number)));
        const duplicate = addresses.length > 0 ? addresses.some((a) => emailSet.has(a)) : noEmailKeys.has(key);
        if (duplicate) {
          skipped++;
          continue;
        }
        this.insert(ownerId, fields);
        for (const a of addresses) emailSet.add(a);
        if (addresses.length === 0) noEmailKeys.add(key);
        imported++;
      } catch {
        skipped++;
      }
    }
    return { imported, skipped };
  }
}
