export type CodeFields = { CODE: string; EMAIL: string; FROM_NAME: string };

// The original dek-otp template, pinned by the preimages in tools/templates/auth-code206.json.
// The Mailer API renders its copy from these same three fields.
const SUBJECT = 'Your Dek sign-in code: {{CODE}}';
const HTML = `<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e3e6ea;">

  <!-- Header: Dek mark + name -->
  <div style="background:#0f1115;padding:22px 28px;display:flex;align-items:center;gap:12px;">
    <div style="width:38px;height:38px;border-radius:10px;background:#406fe0;color:#ffffff;font-size:20px;font-weight:700;display:flex;align-items:center;justify-content:center;">D</div>
    <span style="color:#ffffff;font-size:19px;font-weight:700;letter-spacing:.02em;">Dek</span>
  </div>

  <!-- Body -->
  <div style="padding:32px 28px 8px;">
    <h1 style="margin:0 0 10px;font-size:21px;color:#1c1e22;">Your sign-in code</h1>
    <p style="margin:0 0 22px;font-size:15px;line-height:1.55;color:#4a5058;">
      Use this code to finish signing in to Dek. It expires in
      <b style="color:#1c1e22;">10 minutes</b>.</p>

    <!-- The code -->
    <div style="background:#f4f6fa;border:1px solid #dfe4ea;border-radius:12px;padding:18px 0;text-align:center;margin:0 0 18px;">
      <span style="font-size:34px;letter-spacing:12px;font-weight:700;color:#1c1e22;font-variant-numeric:tabular-nums;">{{CODE}}</span>
    </div>

    <p style="margin:0 0 6px;font-size:13px;color:#7a828c;">
      This code was requested for <b style="color:#4a5058;">{{EMAIL}}</b>.
      If that was not you, ignore this email - nothing changes.</p>
    <p style="margin:0 0 24px;font-size:13px;color:#7a828c;">
      Never share this code. The Dek team will never ask for it.</p>
  </div>

  <!-- Footer -->
  <div style="padding:18px 28px 26px;border-top:1px solid #eef0f3;margin-top:14px;">
    <p style="margin:0;font-size:12px;color:#9aa2ab;line-height:1.5;">
      Sent by {{FROM_NAME}} because someone asked to sign in to Dek with this
      email. Delivered via your organisation's own mail system.</p>
  </div>
</div>`.replaceAll('\n', '\r\n');

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function renderCode(fields: CodeFields, app: 'Arc' | 'Dek' = 'Dek'): { subject: string; html: string; text: string } {
  const subject = SUBJECT.replace('Dek', app).replace('{{CODE}}', fields.CODE);
  const template = app === 'Arc' ? HTML.replaceAll('Dek', 'Arc').replace('>D</div>', '>A</div>') : HTML;
  const html = template.replace(/\{\{(CODE|EMAIL|FROM_NAME)\}\}/g,
    (_, field: keyof CodeFields) => escapeHtml(fields[field]));
  // Match Mailer's EmailTextRenderer for the plain text alternative.
  const text = html.replace(/<(script|style)[^>]*>.*?<\/\1>/gis, ' ')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replaceAll('&nbsp;', ' ').replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"')
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return { subject, html, text };
}
