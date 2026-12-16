// Dek sign-in codes (migrations 0902, 0903, 0910 have the reasoning and the brakes).
//
//   POST { action: 'send', email, invite_code? }      -> 200 { ok: true, request } | 4xx { error, message }
//   POST { action: 'verify', email, code, request }   -> 200 { session, new_user } | 4xx { error, message }
//
// Anonymous by design (verify_jwt false): this is how people sign in.
// - Codes are 8 digits from crypto.getRandomValues; only HMAC-SHA256(pepper, email:code)
//   is stored. 3 tries per code, 5 codes an hour, 30 wrong tries a day per address.
// - send returns a request token; verify needs it, so nobody but the requester can try
//   (or burn) that code. Only its SHA-256 is stored.
// - An address with no account and no usable invite gets the same 200 and a token, after
//   a similar delay, but no mail and no code: Dek does not reveal who has an account.
// - A verified code becomes a session through admin.generateLink (magiclink: no email is
//   sent) and verifyOtp on a client made for this request only. The shared admin client
//   must never hold a user session: supabase-js would then send that user's token on
//   every later admin call (2026-10-04 review).
import { createClient } from 'npm:@supabase/supabase-js@2.117.2';
import { deliverCode, withinBudget } from './delivery.ts';
import { record } from './telemetry.ts';
import { withAuthEvents, type AuthEvents } from '../_shared/auth-monitor.ts';

function pickKey(raw: string | undefined, prefix: string): string {
  if (!raw) return '';
  let values: unknown[];
  try {
    const parsed = JSON.parse(raw);
    values = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? Object.values(parsed) : [parsed];
  } catch {
    values = raw.split(',');
  }
  return values.map((v) => String(v).trim()).find((v) => v.startsWith(prefix)) ?? '';
}

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SECRET_KEY = pickKey(Deno.env.get('SUPABASE_SECRET_KEYS'), 'sb_secret_');
const PEPPER = Deno.env.get('DEK_INTERNAL_SECRET') ?? '';
const MAIL_URL = (Deno.env.get('MAIL_URL') ?? 'https://mailer.jarurat.care').replace(/\/+$/, '');
const MAIL_API_KEY = Deno.env.get('MAIL_API_KEY') ?? '';
const MAIL_TEMPLATE = Deno.env.get('MAIL_TEMPLATE') ?? 'dek-otp';
// Additive owner-protected template. The signed email-change hook and all
// existing Dek callers keep their current template and merge fields.
const ARC_MAIL_TEMPLATE = 'dek-otp-shared206';
const CODE_DIGITS = 8;
const REQUEST_MS = 4500;
const DATABASE_MS = 900;
const RESPONSE_MARGIN_MS = 550;
const SES = {
  accessKeyId: Deno.env.get('SES_AWS_ACCESS_KEY_ID') ?? '',
  secretAccessKey: Deno.env.get('SES_AWS_SECRET_ACCESS_KEY') ?? '',
  configurationSet: Deno.env.get('SES_AUTH_CONFIGURATION_SET')?.trim(),
};

// This selects fixed email presentation, never account or code authority.
// Missing hints keep existing Dek/native clients compatible. Origin headers
// are not authentication: non-browser callers can copy them without gaining
// any permission or changing the request-bound verification path below.
function codeApp(req: Request, app: unknown): 'Arc' | 'Dek' | null {
  if (app === undefined || app === 'dek') return 'Dek';
  if (app !== 'arc') return null;
  const origin = req.headers.get('Origin') ?? '';
  return origin === 'https://arc.jarurat.care'
    || /^https:\/\/(?:[a-z0-9-]+\.)?arc-55i\.pages\.dev$/.test(origin) ? 'Arc' : null;
}

const NO_SESSION = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
// rpc and admin.* only; never verifyOtp, signIn* or setSession on this client
const admin = createClient(SUPABASE_URL, SECRET_KEY, { auth: NO_SESSION, db: { schema: 'api' } });

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-dek-build, x-supabase-api-version',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

const MESSAGES: Record<string, [number, string]> = {
  invalid_email: [400, 'Enter a valid email address.'],
  invalid_request: [400, 'That request was not valid.'],
  too_soon: [429, 'Wait a minute before asking for another code.'],
  too_many: [429, 'Too many codes were requested. Try again in an hour, or sign in with your password.'],
  busy: [503, 'Sign-in codes are busy right now. Try again in a few minutes, or sign in with your password.'],
  expired: [400, 'This code has expired. Request a new one.'],
  too_many_attempts: [429, 'Too many wrong tries. Ask for a new code later, or sign in with your password.'],
  wrong_code: [400, 'That code is not right. Check your latest sign-in email.'],
  mail_failed: [502, "We couldn't send your code right now. Try again in a minute, or use another sign-in method."],
  not_configured: [503, 'Email codes are not set up yet. Sign in with your password.'],
};

function fail(reason: string, extra: Record<string, unknown> = {}): Response {
  const [status, message] = Object.hasOwn(MESSAGES, reason) ? MESSAGES[reason] : [400, 'Something went wrong. Try again.'];
  return reply(status, { error: reason, message, ...extra });
}

const hex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');

async function hmac(email: string, code: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(PEPPER), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${email}:${code}`)));
}

async function sha256(s: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}

// Uniform 8-digit code (rejection sampling, no modulo bias).
function newCode(): string {
  const space = 10 ** CODE_DIGITS;
  const limit = Math.floor(0xffffffff / space) * space;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return String(buf[0] % space).padStart(CODE_DIGITS, '0');
  }
}

function token(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6 = /^[0-9a-f:]{2,39}$/i;
const validIp = (s: string | null | undefined) => {
  const v = (s ?? '').trim();
  return v && (IPV4.test(v) || (v.includes(':') && IPV6.test(v))) ? v : null;
};

// The address the edge saw. cf-connecting-ip is set by Cloudflare itself; in
// x-forwarded-for each proxy appends, so the leftmost entry is whatever the client sent.
function clientIp(req: Request): string | null {
  const cf = validIp(req.headers.get('cf-connecting-ip'));
  if (cf) return cf;
  const chain = (req.headers.get('x-forwarded-for') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  return validIp(chain[chain.length - 1]);
}

function issuanceId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
    ? value : undefined;
}

const databaseBusy = (error: { code?: string } | null | undefined) =>
  !error || error.code === '55P03' || error.code === '57014';

async function send(
  email: string, inviteCode: string | null, ip: string | null, app: 'Arc' | 'Dek', started: number, deadline: number,
  events?: AuthEvents,
): Promise<Response> {
  if (!MAIL_API_KEY || !PEPPER || !SECRET_KEY) return fail('not_configured');
  const code = newCode();
  const request = token();
  const hashes = await withinBudget(Math.min(deadline, started + 150), 150, () =>
    Promise.all([hmac(email, code), sha256(request)]));
  if (!hashes) return fail('busy');

  const dbStarted = performance.now();
  let issueSignal: AbortSignal | undefined;
  const issued = await withinBudget(deadline, DATABASE_MS, async signal => {
    issueSignal = signal;
    return await admin.rpc('svc_auth_code_issue', {
      p_email: email, p_code_hash: hashes[0], p_request_hash: hashes[1], p_invite_code: inviteCode, p_ip: ip,
    }).abortSignal(signal);
  });
  if (!issued || issued.error) {
    if (issueSignal?.aborted || (issued?.error?.code === '57014' && /statement timeout/i.test(issued.error.message))) {
      events?.emit('code-issue-timeout', crypto.randomUUID());
    }
    record('issue', 'failed', dbStarted, { reason: databaseBusy(issued?.error) ? 'busy' : 'server' });
    return databaseBusy(issued?.error) ? fail('busy') : reply(500, { error: 'server', message: 'Could not start sign-in. Try again.' });
  }
  const { data } = issued;
  if (!data?.ok) {
    const reason = data?.reason ?? 'invalid_request';
    record('issue', 'refused', dbStarted, { reason: Object.hasOwn(MESSAGES, reason) ? reason : 'invalid_request' });
    return fail(reason, data?.retry_after ? { retry_after: data.retry_after } : {});
  }
  const issuance = issuanceId(data.issuance_id);
  if (data.mail && !issuance) {
    record('issue', 'failed', dbStarted, { reason: 'missing_issuance' });
    return fail('not_configured');
  }
  record('issue', data.mail ? 'issued' : 'decoy', dbStarted, { issuance });
  const replyAt = started + 500 + Math.random() * 350;
  if (issuance && data.mail) {
    events?.emit('eligible-issued', issuance);
    const mailStarted = performance.now();
    const outcome = await deliverCode({ url: MAIL_URL, apiKey: MAIL_API_KEY, ses: SES }, {
      issuance, email, code, app, template: app === 'Arc' ? ARC_MAIL_TEMPLATE : MAIL_TEMPLATE,
    }, deadline - RESPONSE_MARGIN_MS, async signal => {
      const claim = await admin.rpc('svc_auth_code_claim_fallback', { p_issuance: issuance }).abortSignal(signal);
      return !claim.error && claim.data === true;
    }, events);
    if (outcome.path === 'ses' && outcome.state === 'accepted') events?.emit('accepted', issuance);
    record('delivery', outcome.state, mailStarted, { issuance, ...outcome });
    // Recipient outcomes and uncertain acceptance use the same public answer as
    // a decoy. An accepted message can still arrive after an ambiguous response.
    if (outcome.state === 'failed' && !outcome.jobId) {
      return fail('mail_failed');
    }
  }
  const delay = Math.min(replyAt, deadline) - performance.now();
  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  return reply(200, { ok: true, request });
}

async function verify(email: string, code: string, request: string, deadline: number): Promise<Response> {
  if (!PEPPER || !SECRET_KEY) return fail('not_configured');
  if (!new RegExp(`^[0-9]{${CODE_DIGITS}}$`).test(code)) return fail('wrong_code');
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(request)) return fail('expired');
  const hashes = await withinBudget(deadline, 150, () => Promise.all([hmac(email, code), sha256(request)]));
  if (!hashes) return fail('busy');
  const [codeHash, requestHash] = hashes;
  const dbStarted = performance.now();
  const checked = await withinBudget(deadline, DATABASE_MS, async signal => await admin.rpc('svc_auth_code_verify', {
    p_email: email, p_code_hash: codeHash, p_request_hash: requestHash,
  }).abortSignal(signal));
  const dbMs = Math.round(performance.now() - dbStarted);
  if (!checked || checked.error) {
    record('verify', 'failed', dbStarted, { reason: databaseBusy(checked?.error) ? 'busy' : 'server' });
    return databaseBusy(checked?.error) ? fail('busy')
      : reply(500, { error: 'server', message: 'Could not check the code. Try again.' });
  }
  const { data } = checked;
  if (!data?.ok) {
    const reason = data?.reason ?? 'wrong_code';
    record('verify', 'refused', dbStarted, { reason: Object.hasOwn(MESSAGES, reason) ? reason : 'wrong_code' });
    return fail(reason, data?.attempts_left !== undefined ? { attempts_left: data.attempts_left } : {});
  }
  const issuance = issuanceId(data.issuance_id);

  // From here the code is consumed: on any failure put it back, so the person can retry it.
  // Public sign-up is off: an invited newcomer's account is made here (a code was only
  // issued to them because they held a valid invite). Neither call sends any email.
  const session = await withinBudget(deadline - RESPONSE_MARGIN_MS, REQUEST_MS, async signal => {
    // This client and its user session belong to this one request.
    const once = createClient(SUPABASE_URL, SECRET_KEY, {
      auth: NO_SESSION, global: { fetch: (input, init) => fetch(input, { ...init, signal }) },
    });
    if (!data.existing) {
      const { error } = await once.auth.admin.createUser({ email, email_confirm: true });
      if (error && !/already|registered|exists/i.test(error.message)) return null;
    }
    signal.throwIfAborted();
    const { data: link, error: linkErr } = await once.auth.admin.generateLink({ type: 'magiclink', email });
    const hashed = link?.properties?.hashed_token;
    if (linkErr || !hashed) return null;
    signal.throwIfAborted();
    const { data: verified, error: otpErr } = await once.auth.verifyOtp({ type: 'magiclink', token_hash: hashed });
    return !otpErr && verified?.session ? { session: verified.session, isNew: !link.user?.last_sign_in_at } : null;
  });
  if (!session) {
    await withinBudget(deadline, RESPONSE_MARGIN_MS, async signal => await admin.rpc('svc_auth_code_release', {
      p_email: email, p_request_hash: requestHash,
    }).abortSignal(signal));
    record('verify', 'failed', dbStarted, { issuance, dbMs, reason: 'session' });
    return reply(500, { error: 'server', message: 'Could not finish signing in. Try again.' });
  }
  const s = session.session;
  record('verify', 'verified', dbStarted, { issuance, dbMs });
  return reply(200, {
    session: { access_token: s.access_token, refresh_token: s.refresh_token, expires_in: s.expires_in, expires_at: s.expires_at, token_type: s.token_type },
    new_user: session.isNew,
  });
}

Deno.serve(withAuthEvents(Deno.env.get('OPS_AUTH_MONITOR_URL'), Deno.env.get('OPS_AUTH_EVENT_TOKEN'), async (req, events) => {
  const started = performance.now();
  const deadline = started + REQUEST_MS;
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return reply(405, { error: 'method', message: 'POST only.' });
  const body = await withinBudget(deadline, 150, () => req.json()) as {
    action?: string; email?: string; code?: string; invite_code?: string; request?: string; app?: unknown;
  } | null | undefined;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('invalid_request');
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (body.action === 'send') {
    const app = codeApp(req, body.app);
    if (!app) return fail('invalid_request');
    // new codes are 22 base62 characters; migrated legacy links carry 24 base64url or 32 hex
    const invite = typeof body.invite_code === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.invite_code) ? body.invite_code : null;
    return send(email, invite, clientIp(req), app, started, deadline, events);
  }
  if (body.action === 'verify') {
    const code = typeof body.code === 'string' || typeof body.code === 'number' ? String(body.code).replace(/[^0-9]/g, '') : '';
    return verify(email, code, typeof body.request === 'string' ? body.request : '', deadline);
  }
  return reply(400, { error: 'invalid_request', message: 'Unknown action.' });
}));
