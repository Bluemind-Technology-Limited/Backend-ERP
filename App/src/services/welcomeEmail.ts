import { Resend } from "resend";
import { generateWelcomeEmailHTML } from "./email-templates.js";

const ROLE_LABELS: Record<string, string> = {
  SUPER_ADMIN: "Super Admin",
  EXECUTIVE_ADMIN: "Executive Admin",
  STORE_OFFICER: "Store Officer",
  PRODUCTION_MANAGER: "Production Manager",
  PRODUCTION_SUPERVISOR: "Production Supervisor",
  GRINDING_SUPERVISOR: "Grinding Supervisor",
  PROCUREMENT_OFFICER: "Procurement Officer",
  QC: "QC",
  HEAD_OF_QC: "Head of QC",
  OPERATOR: "Operator",
  TECHNICIAN: "Technician",
};

export function roleLabel(role: string): string {
  return (
    ROLE_LABELS[role] ??
    role
      .toLowerCase()
      .split("_")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ")
  );
}

export interface WelcomeEmailResult {
  sent: boolean;
  reason?: string;
}

/**
 * Email a newly provisioned user their account details and temporary password.
 * Never throws: provisioning must succeed even if the mail provider is down —
 * the caller still gets the temp password to hand over manually.
 */
export async function sendWelcomeEmail(params: {
  fullName: string;
  email: string;
  role: string;
  tempPassword: string;
}): Promise<WelcomeEmailResult> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn("Welcome email skipped: RESEND_API_KEY is not configured");
    return { sent: false, reason: "not-configured" };
  }

  try {
    const resend = new Resend(apiKey);
    const loginUrl =
      process.env.APP_BASE_URL || process.env.FRONTEND_URL || process.env.VITE_APP_URL || undefined;

    const { error } = await resend.emails.send({
      from: process.env.RESEND_FROM_EMAIL || "noreply@kibgroup.com",
      to: params.email,
      subject: "Welcome to KIB FOODS GROUP — your account details",
      html: generateWelcomeEmailHTML({
        fullName: params.fullName,
        email: params.email,
        roleLabel: roleLabel(params.role),
        tempPassword: params.tempPassword,
        loginUrl,
      }),
    });

    if (error) {
      console.error("Welcome email failed:", error);
      return { sent: false, reason: error.message };
    }
    return { sent: true };
  } catch (error: any) {
    console.error("Welcome email failed:", error);
    return { sent: false, reason: error?.message || "send-failed" };
  }
}
