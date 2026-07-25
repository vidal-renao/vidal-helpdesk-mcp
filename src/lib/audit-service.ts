import { Resend } from "resend";

import { buildAuditFingerprint, claimAuditRunSlot, getUtcDayPeriod, markAuditRunFailed, markAuditRunSent } from "./audit-runs.js";
import { auditTemplate } from "./audit-template.js";
import { getRuntimeEnv } from "./env.js";
import { logError, logInfo } from "./logger.js";
import { buildSlaAuditReport, type SlaAuditReport } from "./sla-audit.js";

const REPORT_TYPE = "sla_daily_audit";

type AuditServiceOptions = {
  requestId: string;
};

export type AuditCronPayload = {
  success: true;
  generatedAt: string;
  organizationId: string;
  organizationName: string | null;
  recipient: string;
  stats: {
    compliance: number;
    totalTickets: number;
    companyCount: number;
    vipRiskCount: number;
  };
  auditRun: {
    id: string | null;
    claimed: boolean;
    skippedReason: string | null;
  };
  html: string | null;
  emailSent: boolean;
  emailSkippedReason: string | null;
  emailError: string | null;
  emailErrorDetail: unknown;
  emailData: unknown;
};

export class AuditService {
  static async run({ requestId }: AuditServiceOptions): Promise<AuditCronPayload> {
    const startedAt = Date.now();
    const env = getRuntimeEnv({ requireAuditRuntime: true });
    const organizationId = env.MCP_ORGANIZATION_ID;

    if (!organizationId) {
      throw new Error("MCP_ORGANIZATION_ID is not configured");
    }

    const recipient = (env.AUDIT_RECIPIENT_EMAIL || "htcpacoxo31@gmail.com").trim().toLowerCase();

    logInfo({
      requestId,
      organizationId,
      workflow: "audit-cron",
      httpStatus: null,
      supabaseErrorCode: null,
      resendErrorCode: null,
      message: "Audit cron started",
    });

    if (!env.AUDIT_EMAIL_ENABLED) {
      logInfo({
        requestId,
        organizationId,
        workflow: "audit-cron",
        httpStatus: 200,
        supabaseErrorCode: null,
        resendErrorCode: null,
        message: "Audit cron skipped: email delivery disabled",
      });

      return emptyPayload(organizationId, recipient, "disabled");
    }

    const period = getUtcDayPeriod();
    const claim = await claimAuditRunSlot({ organizationId, reportType: REPORT_TYPE, period, recipient });

    if (!claim.claimed) {
      logInfo({
        requestId,
        organizationId,
        workflow: "audit-cron",
        httpStatus: 200,
        supabaseErrorCode: null,
        resendErrorCode: null,
        message: `Audit cron skipped: ${claim.reason}`,
      });

      return emptyPayload(organizationId, recipient, claim.reason);
    }

    try {
      const report = await buildSlaAuditReport(organizationId, new Date(), period);
      const html = auditTemplate(report);
      const subject = `VIDAL Daily SLA Report: ${report.compliance_percentage}% compliance - ${new Date().toLocaleDateString("en-CH")}`;
      const from = env.RESEND_FROM_EMAIL?.trim() || "onboarding@resend.dev";

      const email = await this.deliverAuditEmail({
        requestId,
        organizationId,
        apiKey: env.RESEND_API_KEY,
        from,
        to: recipient,
        subject,
        html,
      });

      const overallSeverity = report.vip_risk_count > 0 ? "critical" : report.compliance_percentage < 100 ? "warning" : "info";
      const findingsCount = report.active_ticket_count - report.tickets.filter((t) => t.sla_status === "compliant").length;
      const fingerprint = buildAuditFingerprint([
        organizationId,
        report.compliance_percentage,
        report.active_ticket_count,
        report.vip_risk_count,
        overallSeverity,
      ]);

      if (email.sent) {
        const providerMessageId = extractMessageId(email.data);
        await markAuditRunSent(claim.id, {
          fingerprint,
          overallSeverity,
          findingsCount,
          payload: report as unknown as Record<string, unknown>,
          providerMessageId,
        });
      } else {
        await markAuditRunFailed(claim.id, email.error ?? "email not sent");
      }

      logInfo({
        requestId,
        organizationId,
        workflow: "audit-cron",
        httpStatus: 200,
        supabaseErrorCode: null,
        resendErrorCode: null,
        message: "Audit cron completed",
        durationMs: Date.now() - startedAt,
        emailSent: email.sent,
      });

      return {
        success: true,
        generatedAt: report.generated_at,
        organizationId,
        organizationName: report.organization_name,
        recipient,
        stats: {
          compliance: report.compliance_percentage,
          totalTickets: report.active_ticket_count,
          companyCount: report.company_count,
          vipRiskCount: report.vip_risk_count,
        },
        auditRun: { id: claim.id, claimed: true, skippedReason: null },
        html,
        emailSent: email.sent,
        emailSkippedReason: email.sent ? null : "send_failed",
        emailError: email.error,
        emailErrorDetail: email.errorDetail,
        emailData: email.data,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown audit error";
      await markAuditRunFailed(claim.id, message).catch(() => undefined);
      logError({
        requestId,
        organizationId,
        workflow: "audit-cron",
        httpStatus: 500,
        supabaseErrorCode: null,
        resendErrorCode: null,
        message,
      });
      throw error;
    }
  }

  private static async deliverAuditEmail(input: {
    requestId: string;
    organizationId: string;
    apiKey: string | undefined;
    from: string;
    to: string;
    subject: string;
    html: string;
  }) {
    try {
      if (!input.apiKey) {
        throw new Error("RESEND_API_KEY is not configured");
      }

      const resend = new Resend(input.apiKey);
      const { data, error } = await resend.emails.send({
        from: input.from,
        to: input.to,
        subject: input.subject,
        html: input.html,
      });

      if (error) {
        const code = getResendErrorCode(error);
        logError({
          requestId: input.requestId,
          organizationId: input.organizationId,
          workflow: "audit-cron",
          httpStatus: null,
          supabaseErrorCode: null,
          resendErrorCode: code,
          message: `Resend audit email failed: ${error.message}`,
        });
        return { sent: false, error: error.message, errorDetail: error, data };
      }

      return { sent: true, error: null, errorDetail: null, data };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown email error";
      logError({
        requestId: input.requestId,
        organizationId: input.organizationId,
        workflow: "audit-cron",
        httpStatus: null,
        supabaseErrorCode: null,
        resendErrorCode: getResendErrorCode(error),
        message: `Resend audit email failed: ${message}`,
      });
      return { sent: false, error: message, errorDetail: error, data: null };
    }
  }
}

function emptyPayload(organizationId: string, recipient: string, skippedReason: string): AuditCronPayload {
  return {
    success: true,
    generatedAt: new Date().toISOString(),
    organizationId,
    organizationName: null,
    recipient,
    stats: { compliance: 0, totalTickets: 0, companyCount: 0, vipRiskCount: 0 },
    auditRun: { id: null, claimed: false, skippedReason },
    html: null,
    emailSent: false,
    emailSkippedReason: skippedReason,
    emailError: null,
    emailErrorDetail: null,
    emailData: null,
  };
}

function extractMessageId(data: unknown): string | null {
  if (typeof data === "object" && data !== null && "id" in data && typeof data.id === "string") {
    return data.id;
  }
  return null;
}

function getResendErrorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "name" in error && typeof error.name === "string") {
    return error.name;
  }

  return null;
}

export type { SlaAuditReport };
