// auth-email: the Supabase Auth Send Email Hook. Email change codes go through the
// JCF Mailer transactional API, with direct SES as a fallback for transient failures.
//
// Auth signs each call (Standard Webhooks, secret SEND_EMAIL_HOOK_SECRET =
// 'v1,whsec_...'); anything unsigned, stale or forged gets 401 and no mail. Deployed
// with verify_jwt false: the signature is the boundary.
//
// Safety for the shared SES account: addresses that cannot receive mail (.invalid,
// .test, example.com, ...) are refused before the mailer, and a signed request with
// header x-dek-dry-run: 1 returns what would be sent without sending (tests).
import { domainOf, mailsFor, undeliverable, verifyWebhook, type HookPayload, type Mail, type Verdict } from './hook.ts';
import { sendSes, sha256 } from '../_shared/ses.ts';
import { mailerTransition, withAuthEvents, type AuthEvents } from '../_shared/auth-monitor.ts';

const SECRETS = (Deno.env.get('SEND_EMAIL_HOOK_SECRET') ?? '').split('|').map((s) => s.trim()).filter(Boolean);
const MAIL_URL = (Deno.env.get('MAIL_URL') || 'https://mailer.jarurat.care').replace(/\/+$/, '');
const MAIL_API_KEY = Deno.env.get('MAIL_API_KEY') ?? '';
const MAIL_TEMPLATE = Deno.env.get('MAIL_TEMPLATE') || 'dek-otp';
const SES = {
  accessKeyId: Deno.env.get('SES_AWS_ACCESS_KEY_ID') ?? '',
  secretAccessKey: Deno.env.get('SES_AWS_SECRET_ACCESS_KEY') ?? '',
  configurationSet: Deno.env.get('SES_AUTH_CONFIGURATION_SET')?.trim(),
};
const SES_CONFIGURED = Boolean(SES.accessKeyId && SES.secretAccessKey);
const ALLOWED_ACTIONS = new Set(['email_change', 'email_change_new', 'email_change_current']);
const FROM_NAME = 'Dek';
const MAILER_TIMEOUT_MS = 2500;
const HOOK_BUDGET_MS = 4400;   // Auth gives a hook about 5 s

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// An answer Auth passes on to the app as { code, msg }. Auth only reads the body of a
// 2xx reply: a 400 from a hook becomes its own generic 500 "Invalid payload sent to
// hook" (observed), and a 429/503 makes it retry, which could mail a code twice.
function refuse(httpCode: number, message: string): Response {
  return reply(200, { error: { http_code: httpCode, message } });
}

async function attempt(
  timeoutMs: number, request: (signal: AbortSignal) => Promise<Response>,
  observe?: (response: Response, controller: AbortController) => void,
): Promise<number> {
  if (timeoutMs <= 0) return 0;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<number>((resolve) => {
    timer = setTimeout(() => {
      resolve(0);
      controller.abort();
    }, timeoutMs);
  });
  try {
    const response = request(controller.signal).then((res) => {
      if (observe && !controller.signal.aborted) observe(res, controller);
      else void res.body?.cancel().catch(() => {});
      return res.status;
    });
    return await Promise.race([response, timeout]);
  } catch {
    return 0;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function accepted(status: number): boolean {
  return status >= 200 && status < 300;
}

function observeMailer(events: AuthEvents, id: string, response: Response, controller: AbortController) {
  const at = Date.now();
  events.observe(async signal => {
    const abortRead = () => controller.abort();
    signal.addEventListener('abort', abortRead, { once: true });
    try {
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) return;
      const { kind } = mailerTransition(body as Record<string, unknown>, response.ok, false);
      if (kind) return { kind, id, at };
    } finally {
      signal.removeEventListener('abort', abortRead);
    }
  });
}

async function send(m: Mail, deadline: number, events?: AuthEvents): Promise<boolean> {
  const start = Date.now();
  const data = { CODE: m.code, EMAIL: m.to, FROM_NAME };
  let path = 'mailer';
  let status = 0;
  if (MAIL_API_KEY) {
    const issuance = events ? crypto.randomUUID() : undefined;
    status = await attempt(Math.min(MAILER_TIMEOUT_MS, deadline - Date.now()), (signal) =>
      fetch(`${MAIL_URL}/api/v1/transactional/send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${MAIL_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ template: MAIL_TEMPLATE, to: m.to, data, sourceRecord: issuance }),
        signal,
      }), events && issuance ? (response, controller) => observeMailer(events, issuance, response, controller) : undefined);
  }
  if (SES_CONFIGURED && (status === 0 || status === 429 || (status >= 500 && status < 600))) {
    path = 'ses';
    status = await attempt(deadline - Date.now(), (signal) => sendSes(SES, data, signal));
  }
  const ok = accepted(status);
  const ms = Date.now() - start;
  const emailHash = await sha256(m.to.toLowerCase());
  console.log(JSON.stringify({ path: ok ? path : 'failed', ms, status, email_hash: emailHash }));
  return ok;
}

async function verified(req: Request, raw: string): Promise<Verdict> {
  const headers = {
    id: req.headers.get('webhook-id'),
    timestamp: req.headers.get('webhook-timestamp'),
    signature: req.headers.get('webhook-signature'),
  };
  let verdict: Verdict = 'missing';
  for (const secret of SECRETS) {
    verdict = await verifyWebhook(secret, headers, raw);
    if (verdict === 'ok') break;
  }
  return verdict;
}

Deno.serve(withAuthEvents(Deno.env.get('OPS_AUTH_MONITOR_URL'), Deno.env.get('OPS_AUTH_EVENT_TOKEN'), async (req, events) => {
  const deadline = Date.now() + HOOK_BUDGET_MS;
  if (req.method !== 'POST') return reply(405, { error: { http_code: 405, message: 'POST only.' } });
  if (!SECRETS.length) return refuse(500, 'The sign-in email hook is not configured.');
  const raw = await req.text();
  const verdict = await verified(req, raw);
  // A real 401 here: only Auth can sign, and nothing unsigned deserves an answer body.
  if (verdict !== 'ok') return reply(401, { error: { http_code: 401, message: `Webhook signature ${verdict}.` } });

  let payload: HookPayload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return refuse(400, 'The hook payload is not JSON.');
  }
  const action = String(payload?.email_data?.email_action_type ?? 'unknown');
  // Sign-in codes come from the auth-code function (0910: 8 digits, request tokens, brakes).
  // Supabase Auth's own code path (/otp, /recover, magic links) is not used by any Dek
  // client, and anyone could trigger it to mail a guessable code: only an email change,
  // which needs a signed-in person, is still delivered here.
  if (!ALLOWED_ACTIONS.has(action)) {
    console.log(JSON.stringify({ action, mailed: 0, note: 'action not used by Dek: refused' }));
    return refuse(400, 'Use the Dek app to get a sign-in code.');
  }
  const mails = mailsFor(payload);
  if (req.headers.get('x-dek-dry-run') === '1') {
    return reply(200, { dry_run: true, action, template: MAIL_TEMPLATE, mailer: MAIL_URL, configured: Boolean(MAIL_API_KEY),
      mails: mails.map((m) => ({ to: m.to, code_digits: m.code.length, undeliverable: undeliverable(m.to) })) });
  }
  if (!mails.length) {
    console.log(JSON.stringify({ action, mailed: 0, note: 'nothing to mail for this action' }));
    return reply(200, {});
  }
  if (mails.some((m) => undeliverable(m.to))) {
    console.log(JSON.stringify({ action, mailed: 0, refused: mails.map((m) => domainOf(m.to)) }));
    return refuse(400, 'That email address cannot receive mail.');
  }
  // Secure email change can have two independent recipients under one hook deadline.
  const results = await Promise.all(mails.map((m) => send(m, deadline, events)));
  if (!MAIL_API_KEY && !SES_CONFIGURED) {
    return refuse(503, 'Sign-in codes cannot be emailed right now. Use your password, or try again later.');
  }
  if (results.some((ok) => !ok)) {
    return refuse(503, 'The sign-in code could not be emailed. Try again in a minute.');
  }
  return reply(200, {});
}));
