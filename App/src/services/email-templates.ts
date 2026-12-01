/**
 * Email templates for stock alerts and reports
 */

export interface StockItem {
  materialId: string;
  materialName: string;
  sku: string;
  quantity: number;
  minimumQuantity: number;
  unitOfMeasure: string;
  isAlert: boolean;
}

export function generateStockEmailHTML(
  allItems: StockItem[],
  alertItems: StockItem[]
): string {
  const alertRows = alertItems
    .map(
      (item) => `
    <tr style="border-bottom: 1px solid #e5e7eb;">
      <td style="padding: 12px; text-align: left; font-size: 14px; color: #1f2937;">${item.sku}</td>
      <td style="padding: 12px; text-align: left; font-size: 14px; color: #1f2937;">${item.materialName}</td>
      <td style="padding: 12px; text-align: center; font-size: 14px; color: #dc2626; font-weight: 600;">${item.quantity.toFixed(2)}</td>
      <td style="padding: 12px; text-align: center; font-size: 14px; color: #6b7280;">${item.minimumQuantity.toFixed(2)}</td>
      <td style="padding: 12px; text-align: center; font-size: 14px; color: #dc2626;">−${(item.minimumQuantity - item.quantity).toFixed(2)}</td>
      <td style="padding: 12px; text-align: center; font-size: 14px; color: #1f2937;">${item.unitOfMeasure}</td>
    </tr>
  `
    )
    .join("");

  const stockTableRows = allItems
    .map(
      (item) => `
    <tr style="border-bottom: 1px solid #f3f4f6; ${item.isAlert ? 'background-color: #fef2f2;' : ''}">
      <td style="padding: 10px 12px; text-align: left; font-size: 13px; color: #1f2937;">${item.sku}</td>
      <td style="padding: 10px 12px; text-align: left; font-size: 13px; color: #1f2937;">${item.materialName}</td>
      <td style="padding: 10px 12px; text-align: center; font-size: 13px; ${item.isAlert ? 'color: #dc2626; font-weight: 600;' : 'color: #059669;'}">${item.quantity.toFixed(2)}</td>
      <td style="padding: 10px 12px; text-align: center; font-size: 13px; color: #6b7280;">${item.minimumQuantity.toFixed(2)}</td>
      <td style="padding: 10px 12px; text-align: center; font-size: 13px; color: #6b7280;">${item.unitOfMeasure}</td>
      <td style="padding: 10px 12px; text-align: center;">
        <span style="display: inline-block; padding: 4px 8px; border-radius: 4px; font-size: 11px; font-weight: 600; ${item.isAlert ? 'background-color: #fee2e2; color: #dc2626;' : 'background-color: #d1fae5; color: #059669;'}">
          ${item.isAlert ? 'ALERT' : 'OK'}
        </span>
      </td>
    </tr>
  `
    )
    .join("");

  const timestamp = new Date().toLocaleString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  });

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1f2937; line-height: 1.6; }
    .container { max-width: 1000px; margin: 0 auto; padding: 20px; }
    .header { margin-bottom: 30px; border-bottom: 2px solid #ea4335; padding-bottom: 20px; }
    .header h1 { margin: 0; color: #1f2937; font-size: 28px; }
    .header p { margin: 8px 0 0 0; color: #6b7280; font-size: 14px; }
    .section { margin-bottom: 30px; }
    .section-title { font-size: 16px; font-weight: 700; color: #1f2937; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 1px solid #e5e7eb; }
    .alert-box { background-color: #fef2f2; border-left: 4px solid #dc2626; padding: 16px; border-radius: 4px; margin-bottom: 20px; }
    .alert-box h3 { margin: 0 0 8px 0; color: #dc2626; font-size: 14px; font-weight: 700; }
    .alert-box p { margin: 0; color: #7f1d1d; font-size: 13px; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; }
    th { background-color: #f9fafb; padding: 12px; text-align: left; font-size: 13px; font-weight: 700; color: #374151; border-bottom: 2px solid #e5e7eb; }
    .footer { margin-top: 30px; padding-top: 20px; border-top: 1px solid #e5e7eb; text-align: center; color: #6b7280; font-size: 12px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>📦 Daily Stock Level Report</h1>
      <p>Generated: ${timestamp} UTC</p>
    </div>

    ${
      alertItems.length > 0
        ? `
    <div class="alert-box">
      <h3>⚠️ ${alertItems.length} Material(s) Below Minimum Threshold</h3>
      <p>Immediate restocking action required for the items listed below.</p>
    </div>

    <div class="section">
      <div class="section-title">Restocking Priority Alert</div>
      <table>
        <thead>
          <tr style="background-color: #f9fafb;">
            <th>SKU</th>
            <th>Material Name</th>
            <th style="text-align: center;">Current Stock</th>
            <th style="text-align: center;">Minimum</th>
            <th style="text-align: center;">Shortage</th>
            <th style="text-align: center;">Unit</th>
          </tr>
        </thead>
        <tbody>
          ${alertRows}
        </tbody>
      </table>
    </div>
    `
        : `
    <div style="background-color: #f0fdf4; border-left: 4px solid #16a34a; padding: 16px; border-radius: 4px; margin-bottom: 20px;">
      <h3 style="margin: 0 0 8px 0; color: #16a34a; font-size: 14px; font-weight: 700;">✓ All Materials at Safe Levels</h3>
      <p style="margin: 0; color: #166534; font-size: 13px;">No items are below minimum threshold.</p>
    </div>
    `
    }

    <div class="section">
      <div class="section-title">Complete Inventory Status</div>
      <table>
        <thead>
          <tr>
            <th>SKU</th>
            <th>Material Name</th>
            <th style="text-align: center;">Current Stock</th>
            <th style="text-align: center;">Minimum</th>
            <th style="text-align: center;">Unit</th>
            <th style="text-align: center;">Status</th>
          </tr>
        </thead>
        <tbody>
          ${stockTableRows}
        </tbody>
      </table>
      <p style="margin-top: 12px; color: #6b7280; font-size: 13px;">Total Materials: <strong>${allItems.length}</strong> | Alerts: <strong style="color: #dc2626;">${alertItems.length}</strong> | Normal: <strong style="color: #059669;">${allItems.length - alertItems.length}</strong></p>
    </div>

    <div class="footer">
      <p>This is an automated report from KIB FOODS GROUP ERP System. Please do not reply to this email.</p>
      <p style="margin-top: 8px;">For questions, contact your inventory management team.</p>
    </div>
  </div>
</body>
</html>
  `.trim();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const KIB_COMPANY_NAME = "KIB FOODS GROUP";
const KIB_ADDRESS = "Ado, Karu, Nasarawa State";
const KIB_LOGO_URL = "https://pub-a82508b806e14654981fff0241a4bd9d.r2.dev/KIB.png";
const KIB_RED = "#EA4335";
const KIB_SUPPORT_EMAIL = process.env.COMPANY_EMAIL || "procurement@kibgroup.com";

/**
 * Shared KIB email shell: logo header, 600px card, transactional footer with
 * the company address. Both the welcome and the OTP emails render inside it.
 */
function renderKibEmailLayout(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f4f5f7;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;width:100%;background-color:#ffffff;border-radius:8px;padding:40px 44px;box-sizing:border-box;">
          <tr>
            <td style="padding-bottom:28px;">
              <a href="${KIB_LOGO_URL}" style="text-decoration:none;">
                <img src="${KIB_LOGO_URL}" alt="${KIB_COMPANY_NAME}" height="42" style="display:block;height:42px;width:auto;border:0;outline:none;" />
              </a>
            </td>
          </tr>

          ${bodyHtml}

          <tr>
            <td style="border-top:1px solid #f3f4f6;padding-top:28px;padding-bottom:20px;font-size:13px;line-height:20px;color:#4b5563;">
              You have received this email from <span style="color:${KIB_RED};font-weight:600;">${KIB_COMPANY_NAME}</span> as part of your account activity. If you did not expect this email, you can safely ignore it or contact us at
              <a href="mailto:${KIB_SUPPORT_EMAIL}" style="color:${KIB_RED};text-decoration:none;">${KIB_SUPPORT_EMAIL}</a>.
            </td>
          </tr>
          <tr>
            <td style="font-size:13px;line-height:20px;color:#4b5563;padding-bottom:8px;">
              &copy; ${new Date().getFullYear()} ${KIB_COMPANY_NAME}, ${KIB_ADDRESS}
            </td>
          </tr>
          <tr>
            <td style="padding-top:18px;">
              <img src="${KIB_LOGO_URL}" alt="${KIB_COMPANY_NAME}" height="28" style="display:block;height:28px;width:auto;border:0;outline:none;" />
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();
}

/** Branded 6-digit password-reset code email. */
export function generatePasswordResetEmailHTML(
  fullName: string,
  otp: string,
  expiresMinutes: number
): string {
  const name = escapeHtml(fullName?.trim() || "there");

  const body = `
    <tr>
      <td style="font-size:16px;line-height:24px;color:#1f2937;padding-bottom:20px;">Hi ${name},</td>
    </tr>
    <tr>
      <td style="font-size:16px;line-height:24px;color:#1f2937;padding-bottom:24px;">
        This is your one-time password reset code.
      </td>
    </tr>
    <tr>
      <td style="padding-bottom:28px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#fef2f2;border-radius:8px;">
          <tr>
            <td align="center" style="padding:32px 16px;font-size:32px;font-weight:700;letter-spacing:12px;color:${KIB_RED};font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;">
              ${otp}
            </td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="font-size:15px;line-height:24px;color:#1f2937;padding-bottom:16px;">
        This code is only active for the next <strong>${expiresMinutes} minutes</strong>. Once the code expires you will have to request a new one.
      </td>
    </tr>
    <tr>
      <td style="font-size:13px;line-height:20px;color:#4b5563;padding-bottom:8px;">
        Enter this code in the KIB ERP app along with your new password. If you did not request a password reset, you can safely ignore this email — your password will not change.
      </td>
    </tr>
  `;

  return renderKibEmailLayout("Your KIB verification code", body);
}

/** Branded welcome email sent when an admin provisions an account. */
export function generateWelcomeEmailHTML(params: {
  fullName: string;
  email: string;
  roleLabel: string;
  tempPassword: string;
  loginUrl?: string;
}): string {
  const name = escapeHtml(params.fullName?.trim() || "there");
  const email = escapeHtml(params.email);
  const tempPassword = escapeHtml(params.tempPassword);
  const loginUrl = params.loginUrl?.trim();

  const ctaRows = loginUrl
    ? `<tr>
        <td style="padding-bottom:28px;">
          <a href="${escapeHtml(loginUrl)}" style="display:inline-block;background-color:${KIB_RED};color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;padding:14px 26px;border-radius:6px;">Log in to your account</a>
        </td>
      </tr>
      <tr>
        <td style="font-size:14px;line-height:22px;color:#1f2937;padding-bottom:36px;word-break:break-all;">
          <strong>Or copy and paste the following URL into your browser:</strong><br />
          <a href="${escapeHtml(loginUrl)}" style="color:${KIB_RED};text-decoration:none;">${escapeHtml(loginUrl)}</a>
        </td>
      </tr>`
    : `<tr>
        <td style="font-size:14px;line-height:22px;color:#4b5563;padding-bottom:36px;">
          Sign in through your organisation&apos;s KIB ERP portal using the email address above.
        </td>
      </tr>`;

  const body = `
    <tr>
      <td style="font-size:28px;font-weight:700;line-height:36px;letter-spacing:-0.5px;color:#111827;padding-bottom:20px;">
        Welcome to ${KIB_COMPANY_NAME}
      </td>
    </tr>
    <tr>
      <td style="font-size:16px;line-height:24px;color:#1f2937;padding-bottom:16px;">Hi ${name},</td>
    </tr>
    <tr>
      <td style="font-size:16px;line-height:25px;color:#1f2937;padding-bottom:24px;">
        Your ${KIB_COMPANY_NAME} account has been created. Use the temporary password below along with your email address (<strong>${email}</strong>) to sign in for the first time.
      </td>
    </tr>
    <tr>
      <td style="padding-bottom:24px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f4f5f6;border-radius:8px;">
          <tr>
            <td align="center" style="padding:24px 16px;">
              <div style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:1px;color:#6b7280;padding-bottom:8px;">Temporary Password</div>
              <div style="font-size:24px;font-weight:700;letter-spacing:2px;color:#111827;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;">${tempPassword}</div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="font-size:15px;line-height:24px;color:#1f2937;padding-bottom:24px;">
        For security, change this temporary password right after signing in from <strong>Account settings</strong>. You can also set your own now using <strong>“Forgot your password?”</strong> on the sign-in screen — we&apos;ll email you a 6-digit code valid for 30 minutes.
      </td>
    </tr>
    ${ctaRows}
  `;

  return renderKibEmailLayout(`Welcome to ${KIB_COMPANY_NAME}`, body);
}
