import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { Resend } from "resend";
import { prisma } from "../lib/db.js";
import { generatePasswordResetEmailHTML } from "./email-templates.js";
import { logActivity } from "./userActivityLogger.js";

/** How long an emailed code stays valid. */
const OTP_TTL_MS = 30 * 60 * 1000; // 30 minutes
const OTP_MAX_ATTEMPTS = 5;
/** Prevent hammering a mailbox; silently ignored (no account enumeration). */
const RESEND_COOLDOWN_MS = 30 * 1000;

export class PasswordResetError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "PasswordResetError";
    this.status = status;
  }
}

function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

function hashingSecret(): string {
  return (
    process.env.PASSWORD_RESET_SECRET ||
    process.env.SUPABASE_JWT_SECRET ||
    "kib-erp-password-reset"
  );
}

function hashOtp(email: string, otp: string): string {
  return createHmac("sha256", hashingSecret()).update(`${email}:${otp}`).digest("hex");
}

function generateOtp(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

/**
 * Generate a 6-digit code and email it via Resend.
 *
 * Unknown / inactive accounts are a no-op on purpose: the route always answers
 * with the same generic message so the endpoint cannot be used to enumerate
 * registered emails.
 */
export async function sendPasswordResetOtp(rawEmail: string): Promise<void> {
  const email = normalizeEmail(rawEmail);
  if (!email) return;

  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, email: true, fullName: true, isActive: true },
  });
  if (!user || !user.isActive) return;

  // Cooldown: ignore rapid repeats but keep the response generic.
  const recent = await prisma.passwordResetOtp.findFirst({
    where: { email, consumedAt: null, createdAt: { gt: new Date(Date.now() - RESEND_COOLDOWN_MS) } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (recent) return;

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new PasswordResetError("Email service is not configured on this server", 503);
  }

  const otp = generateOtp();
  const expiresAt = new Date(Date.now() + OTP_TTL_MS);

  // A fresh request supersedes any earlier unused code.
  await prisma.passwordResetOtp.deleteMany({ where: { email, consumedAt: null } });
  await prisma.passwordResetOtp.create({
    data: { email, otpHash: hashOtp(email, otp), expiresAt },
  });

  const resend = new Resend(apiKey);
  const { error } = await resend.emails.send({
    from: process.env.RESEND_FROM_EMAIL || "noreply@kibgroup.com",
    to: user.email,
    subject: "Your KIB FOODS GROUP verification code",
    html: generatePasswordResetEmailHTML(user.fullName, otp, Math.round(OTP_TTL_MS / 60_000)),
  });
  if (error) {
    console.error("Password reset email failed:", error);
    throw new PasswordResetError("Could not send the reset code. Please try again shortly.", 502);
  }
}

/**
 * Verify a code and set the new password in Supabase Auth.
 * The code is consumed on success.
 */
export async function resetPasswordWithOtp(
  rawEmail: string,
  rawOtp: string,
  newPassword: string
): Promise<void> {
  const email = normalizeEmail(rawEmail);
  const otp = String(rawOtp ?? "").trim();

  if (!/^\d{6}$/.test(otp)) {
    throw new PasswordResetError("Enter the 6-digit code from your email");
  }
  if (typeof newPassword !== "string" || newPassword.length < 8) {
    throw new PasswordResetError("New password must be at least 8 characters");
  }
  if (newPassword.length > 72) {
    throw new PasswordResetError("New password is too long (max 72 characters)");
  }

  const record = await prisma.passwordResetOtp.findFirst({
    where: { email, consumedAt: null },
    orderBy: { createdAt: "desc" },
  });
  if (!record) {
    throw new PasswordResetError("That code is invalid or has expired");
  }
  if (record.expiresAt.getTime() < Date.now()) {
    throw new PasswordResetError("That code has expired. Request a new one.");
  }
  if (record.attempts >= OTP_MAX_ATTEMPTS) {
    throw new PasswordResetError("Too many attempts. Request a new code.", 429);
  }
  if (!timingSafeEqualHex(hashOtp(email, otp), record.otpHash)) {
    await prisma.passwordResetOtp.update({
      where: { id: record.id },
      data: { attempts: { increment: 1 } },
    });
    throw new PasswordResetError("That code is invalid or has expired");
  }

  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, isActive: true },
  });
  if (!user || !user.isActive) {
    throw new PasswordResetError("That code is invalid or has expired");
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new PasswordResetError("Password reset is not configured on this server", 503);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { error } = await admin.auth.admin.updateUserById(user.id, { password: newPassword });
  if (error) {
    throw new PasswordResetError(error.message || "Could not update the password");
  }

  await prisma.passwordResetOtp.update({
    where: { id: record.id },
    data: { consumedAt: new Date() },
  });

  await logActivity({
    userId: user.id,
    activityType: "UPDATE",
    module: "admin",
    description: "Reset their password via emailed code",
    entityType: "User",
    entityId: user.id,
  });
}
