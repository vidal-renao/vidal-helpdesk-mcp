import type { PostgrestError } from "@supabase/supabase-js";

import { getHelpdeskSchema } from "./supabase.js";

export type AuditRunStatus = "pending" | "sent" | "failed";

export type ReportingPeriod = {
  start: Date;
  end: Date;
};

export type ClaimAuditRunInput = {
  organizationId: string;
  reportType: string;
  period: ReportingPeriod;
  recipient: string;
};

export type ClaimAuditRunResult =
  | { claimed: true; id: string }
  | { claimed: false; reason: "already_sent" | "in_progress" | "claim_failed" };

const STALE_PENDING_MS = 10 * 60_000;

function auditRunsTable() {
  return getHelpdeskSchema().from("audit_runs");
}

/**
 * Returns the UTC calendar-day window containing `now`. This is the reporting
 * period boundary used as part of the idempotency key — every audit run
 * captured within the same UTC day for the same org/type/recipient collapses
 * to a single row via the `audit_runs_period_idempotency_key` unique constraint.
 */
export function getUtcDayPeriod(now: Date = new Date()): ReportingPeriod {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return { start, end };
}

/**
 * Atomically claims the right to send a report for this
 * (organization, report_type, reporting_period_start, recipient) slot.
 *
 * Two paths can win a claim:
 *  1. Nobody has a row for this slot yet — the INSERT itself wins.
 *  2. A previous attempt for this slot failed (or is stuck `pending` past
 *     STALE_PENDING_MS, e.g. a crashed invocation) — a conditional UPDATE
 *     re-claims it. The UPDATE's WHERE clause is the atomicity boundary:
 *     under concurrent callers, only one UPDATE statement can match the row
 *     before another caller's status check invalidates its own attempt.
 *
 * A row already `sent`, or `pending` and not yet stale, is never reclaimed —
 * that's the duplicate-suppression behavior this whole mechanism exists for.
 */
export async function claimAuditRunSlot(input: ClaimAuditRunInput): Promise<ClaimAuditRunResult> {
  const periodStartIso = input.period.start.toISOString();
  const periodEndIso = input.period.end.toISOString();

  const { data: inserted, error: insertError } = await auditRunsTable()
    .insert({
      organization_id: input.organizationId,
      report_type: input.reportType,
      reporting_period_start: periodStartIso,
      reporting_period_end: periodEndIso,
      recipient: input.recipient,
      status: "pending",
      fingerprint: "",
      overall_severity: "pending",
      findings_count: 0,
      payload: {},
    })
    .select("id")
    .maybeSingle();

  if (!insertError && inserted) {
    return { claimed: true, id: inserted.id as string };
  }

  // insertError with code 23505 = unique_violation on the idempotency key; anything else is a real failure.
  if (insertError && insertError.code !== "23505") {
    return { claimed: false, reason: "claim_failed" };
  }

  const { data: existing, error: fetchError } = await auditRunsTable()
    .select("id, status, updated_at")
    .eq("organization_id", input.organizationId)
    .eq("report_type", input.reportType)
    .eq("reporting_period_start", periodStartIso)
    .eq("recipient", input.recipient)
    .maybeSingle();

  if (fetchError || !existing) {
    return { claimed: false, reason: "claim_failed" };
  }

  if (existing.status === "sent") {
    return { claimed: false, reason: "already_sent" };
  }

  const isStalePending =
    existing.status === "pending" &&
    Date.now() - new Date(existing.updated_at as string).getTime() > STALE_PENDING_MS;

  if (existing.status !== "failed" && !isStalePending) {
    return { claimed: false, reason: "in_progress" };
  }

  const { data: reclaimed, error: reclaimError } = await auditRunsTable()
    .update({ status: "pending", updated_at: new Date().toISOString(), error: null })
    .eq("id", existing.id as string)
    .eq("status", existing.status as string)
    .select("id")
    .maybeSingle();

  if (reclaimError || !reclaimed) {
    return { claimed: false, reason: "in_progress" };
  }

  return { claimed: true, id: reclaimed.id as string };
}

export async function markAuditRunSent(
  id: string,
  fields: { fingerprint: string; overallSeverity: string; findingsCount: number; payload: Record<string, unknown>; providerMessageId: string | null }
) {
  return auditRunsTable()
    .update({
      status: "sent",
      fingerprint: fields.fingerprint,
      overall_severity: fields.overallSeverity,
      findings_count: fields.findingsCount,
      payload: fields.payload,
      provider_message_id: fields.providerMessageId,
      error: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", id);
}

export async function markAuditRunFailed(id: string, error: string) {
  return auditRunsTable()
    .update({ status: "failed", error, updated_at: new Date().toISOString() })
    .eq("id", id);
}

export function formatSupabaseError(error: PostgrestError | null | undefined) {
  if (!error) return null;
  return {
    message: error.message,
    code: error.code ?? null,
    details: error.details ?? null,
    hint: error.hint ?? null,
    schema: "helpdesk",
  };
}

export function buildAuditFingerprint(parts: Array<string | number | boolean | null | undefined>) {
  return parts
    .map((part) => (part == null ? "null" : String(part).trim()))
    .join("|");
}
