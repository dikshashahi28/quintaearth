// The audit log: one row per identity-check step and per green-wording decision (who, what, result, when).
// Rows are only ever added; /admin/audit shows them. auditRow returns a statement for the caller's db.batch.
import { db, schema } from '../db/client';
import { sql, type SQL } from 'drizzle-orm';

export interface AuditEntry {
  organizationId: string | null;
  subjectType: 'organization' | 'listing' | 'identity_check' | 'profile';
  subjectId: string;
  actorUserId: string | null;
  action: string;
  result: 'pass' | 'fail' | 'info';
  detail?: string | null;
}

/** A guarded row uses the same condition as the change it records, inside the caller's batch. */
export function auditRow(e: Omit<AuditEntry, 'subjectId' | 'detail'> & { subjectId: string | SQL; detail?: string | SQL | null }, when?: SQL) {
  const id = crypto.randomUUID(), detail = e.detail ?? null;
  const insert = db.insert(schema.auditLog);
  return when ? insert.select(sql`SELECT ${id}, ${e.organizationId}, ${e.subjectType}, ${e.subjectId}, ${e.actorUserId},
    ${e.action}, ${e.result}, ${detail}, ${Date.now()} WHERE ${when}`) : insert.values({ id, ...e, detail });
}

export async function audit(e: AuditEntry): Promise<void> {
  await auditRow(e);
}
