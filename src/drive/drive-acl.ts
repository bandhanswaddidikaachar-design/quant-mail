/**
 * Drive ACLs (ported from quant-drive acl.mjs): role hierarchy viewer < editor < owner.
 *
 * The file row's owner_id is always the owner. Other users get access only through a grant in
 * drive_acl. Grants are user principals with role viewer or editor and an optional expiry. Group and
 * org principals and folder inheritance are not ported yet: quant-mail's request context carries
 * only the owner id, and Drive has no folder rows yet.
 */
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type DriveRole = 'viewer' | 'editor' | 'owner';
export type DriveGrantRole = Exclude<DriveRole, 'owner'>;
export type DriveAction = 'read' | 'write' | 'restore' | 'acl_manage' | 'share_manage' | 'delete';

export const DRIVE_ROLE_RANK: Readonly<Record<DriveRole, number>> = Object.freeze({ viewer: 1, editor: 2, owner: 3 });

const ACTION_MIN_ROLE: Readonly<Record<DriveAction, DriveRole>> = Object.freeze({
  read: 'viewer',
  write: 'editor',
  restore: 'editor',
  acl_manage: 'owner',
  share_manage: 'owner',
  delete: 'owner',
});

export function isGrantableRole(value: unknown): value is DriveGrantRole {
  return value === 'viewer' || value === 'editor';
}

export function canRolePerform(role: DriveRole | null, action: DriveAction): boolean {
  if (!role) return false;
  return DRIVE_ROLE_RANK[role] >= DRIVE_ROLE_RANK[ACTION_MIN_ROLE[action]];
}

export const DRIVE_ACL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS drive_acl (
    id TEXT PRIMARY KEY,
    file_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    principal_type TEXT NOT NULL CHECK (principal_type IN ('user')),
    principal_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
    granted_by TEXT NOT NULL,
    expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (file_id, principal_type, principal_id)
  );
  CREATE INDEX IF NOT EXISTS idx_drive_acl_principal ON drive_acl (principal_type, principal_id);
`;

export interface DriveAclGrant {
  id: string;
  fileId: string;
  ownerId: string;
  principalType: 'user';
  principalId: string;
  role: DriveGrantRole;
  grantedBy: string;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface AclRow {
  id: string;
  file_id: string;
  owner_id: string;
  principal_type: string;
  principal_id: string;
  role: string;
  granted_by: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

function toGrant(row: AclRow): DriveAclGrant {
  return {
    id: row.id,
    fileId: row.file_id,
    ownerId: row.owner_id,
    principalType: 'user',
    principalId: row.principal_id,
    role: row.role === 'editor' ? 'editor' : 'viewer',
    grantedBy: row.granted_by,
    expiresAt: row.expires_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class DriveAclStore {
  constructor(private readonly db: DatabaseSync) {}

  /** Best unexpired granted role for a user on one file, or null. Never returns 'owner'. */
  roleFor(fileId: string, userId: string, nowIso: string): DriveGrantRole | null {
    const row = this.db
      .prepare(
        `SELECT role FROM drive_acl
         WHERE file_id = ? AND principal_type = 'user' AND principal_id = ? AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(fileId, userId, nowIso) as { role: string } | undefined;
    if (!row) return null;
    return row.role === 'editor' ? 'editor' : 'viewer';
  }

  list(fileId: string): DriveAclGrant[] {
    const rows = this.db.prepare('SELECT * FROM drive_acl WHERE file_id = ? ORDER BY created_at ASC, id ASC').all(fileId) as unknown as AclRow[];
    return rows.map(toGrant);
  }

  /** Inserts or replaces the grant for (file, user). */
  grant(input: { fileId: string; ownerId: string; principalId: string; role: DriveGrantRole; grantedBy: string; expiresAt: string | null; nowIso: string }): DriveAclGrant {
    this.db
      .prepare(
        `INSERT INTO drive_acl (id, file_id, owner_id, principal_type, principal_id, role, granted_by, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?, ?)
         ON CONFLICT (file_id, principal_type, principal_id)
         DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
      )
      .run(
        `acl_${randomBytes(12).toString('hex')}`,
        input.fileId,
        input.ownerId,
        input.principalId,
        input.role,
        input.grantedBy,
        input.expiresAt,
        input.nowIso,
        input.nowIso,
      );
    const row = this.db
      .prepare("SELECT * FROM drive_acl WHERE file_id = ? AND principal_type = 'user' AND principal_id = ?")
      .get(input.fileId, input.principalId) as unknown as AclRow;
    return toGrant(row);
  }

  revoke(fileId: string, principalId: string): boolean {
    const res = this.db.prepare("DELETE FROM drive_acl WHERE file_id = ? AND principal_type = 'user' AND principal_id = ?").run(fileId, principalId);
    return Number(res.changes) > 0;
  }

  deleteForFile(fileId: string): void {
    this.db.prepare('DELETE FROM drive_acl WHERE file_id = ?').run(fileId);
  }
}
