// Unit tests for the pure parts of the plat Edge Functions: the push-dispatch
// orchestration, error mapping and FCM/APNs adapters, and the auth-email hook logic.
// Node loads the .ts files directly (type stripping). No network: every fetch here is
// a recording fake. Owner: plat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHash, createHmac, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { registerHooks } from 'node:module';
import * as lib from '../functions/push-dispatch/lib.ts';
import { makeFcmSender, fcmOutcome } from '../functions/push-dispatch/fcm.ts';
import { makeApnsSender, apnsOutcome } from '../functions/push-dispatch/apns.ts';
import { verifyWebhook, mailsFor, undeliverable } from '../functions/auth-email/hook.ts';
import { proposal } from '../../tools/templates/auth-code206.mjs';

const delivery = (over = {}) => ({
  user_id: 'u1',
  device: { id: 'd1', kind: 'webpush', endpoint: 'https://fcm.googleapis.com/fcm/send/x', p256dh: 'p', auth: 'a' },
  title: 'Alice in #general', body: 'hi', url: '/o/1/c/2/m/3', tag: 'c:2', org_id: 'o1', org_short_name: 'JCF',
  preview: 'full', urgency: 'normal', ...over,
});

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const r = handler(url, init, calls.length) ?? {};
    return new Response(r.body ?? '', { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  fn.calls = calls;
  return fn;
}

function jwtParts(jwt) {
  const [h, c, s] = jwt.split('.');
  return { header: JSON.parse(Buffer.from(h, 'base64url')), claims: JSON.parse(Buffer.from(c, 'base64url')),
           signed: Buffer.from(`${h}.${c}`), sig: Buffer.from(s, 'base64url') };
}

test('safeEqual, pickKey, topicFor', async () => {
  assert.equal(await lib.safeEqual('s3cret-value', 's3cret-value'), true);
  assert.equal(await lib.safeEqual('s3cret-value', 's3cret-valuf'), false);
  assert.equal(await lib.safeEqual('short', 'a much longer value'), false);
  assert.equal(await lib.safeEqual('', 'x'), false);
  assert.equal(lib.pickKey('{"default":"sb_secret_abc"}', 'sb_secret_'), 'sb_secret_abc');
  assert.equal(lib.pickKey('["eyJ.legacy", "sb_secret_x"]', 'sb_secret_'), 'sb_secret_x');
  assert.equal(lib.pickKey('eyJ.a, sb_publishable_p', 'sb_publishable_'), 'sb_publishable_p');
  assert.equal(lib.pickKey('', 'sb_secret_'), '');
  assert.equal(lib.pickKey('{"default":"eyJ.only"}', 'sb_secret_'), '');
  assert.equal(lib.clip('bad\u0000byte\r\n  and\ttabs'), 'bad byte and tabs', 'jsonb cannot store a NUL byte');
  assert.equal(lib.clip('x'.repeat(500)).length, 300);
  const t = lib.topicFor('c:6f1c0c7e-1d4b-4a7a-9d2e-3a1f0b9c8d7e');
  assert.match(t, /^[A-Za-z0-9_-]{32}$/, 'web push Topic: at most 32 URL-safe base64 characters');
  assert.equal(t, lib.topicFor('c:6f1c0c7e-1d4b-4a7a-9d2e-3a1f0b9c8d7e'));
  assert.notEqual(t, lib.topicFor('t:6f1c0c7e-1d4b-4a7a-9d2e-3a1f0b9c8d7e'));
});

test('vapidProblem: only a matching P-256 pair passes (legacy fault 4)', () => {
  const a = createECDH('prime256v1');
  a.generateKeys();
  const b = createECDH('prime256v1');
  b.generateKeys();
  const pub = a.getPublicKey('base64url');
  const priv = a.getPrivateKey('base64url');
  assert.equal(lib.vapidProblem(pub, priv), null);
  assert.equal(lib.vapidProblem(`${pub}=`, priv), null, 'padding is tolerated');
  assert.match(lib.vapidProblem(b.getPublicKey('base64url'), priv), /not the public half/);
  assert.match(lib.vapidProblem('', priv), /not set/);
  assert.match(lib.vapidProblem(pub, 'garbage!'), /not a P-256 private key|not the public half/);
});

test('withTimeout and runPool: deadlines and a hard concurrency cap', async () => {
  assert.equal(await lib.withTimeout(Promise.resolve(7), 50, 'late'), 7);
  await assert.rejects(lib.withTimeout(new Promise(() => {}), 20, 'late'), /late/);
  let inFlight = 0;
  let peak = 0;
  const out = await lib.runPool(Array.from({ length: 50 }, (_, i) => i), 20, async (i) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2 + (i % 5)));
    inFlight -= 1;
    return i * 2;
  });
  assert.equal(peak, 20);
  assert.deepEqual(out, Array.from({ length: 50 }, (_, i) => i * 2), 'results keep the input order');
  assert.deepEqual(await lib.runPool([], 20, async () => 1), []);
});

test('deliverAll: adapter per device kind, payload, TTL, urgency, topic; failures become results', async () => {
  const seen = [];
  const ok = (name) => async (d, payload, opt) => { seen.push({ name, d, payload, opt }); return { status: 'sent', http_status: 201 }; };
  const senders = { webpush: ok('webpush'), fcm: ok('fcm'), apns: ok('apns') };
  const items = [
    delivery(),
    delivery({ user_id: 'u2', device: { id: 'd2', kind: 'fcm', endpoint: 'tok' }, urgency: 'high' }),
    delivery({ user_id: 'u3', device: { id: 'd3', kind: 'apns', endpoint: 'ab'.repeat(32) } }),
  ];
  const res = await lib.deliverAll(items, senders, { kind: 'message', intentId: 42, concurrency: 20, timeoutMs: 1000,
                                                     deadline: Date.now() + 10_000, now: () => 1_700_000_000_000 });
  assert.deepEqual(res.map((r) => [r.device_id, r.status, r.http_status]), [['d1', 'sent', 201], ['d2', 'sent', 201], ['d3', 'sent', 201]]);
  assert.deepEqual(seen.map((s) => s.name), ['webpush', 'fcm', 'apns']);
  assert.deepEqual(seen[0].payload, { title: 'Alice in #general', body: 'hi', url: '/o/1/c/2/m/3', tag: 'c:2', org_id: 'o1',
                                      org: 'JCF', kind: 'message', intent_id: 42, ts: 1_700_000_000_000 });
  assert.deepEqual(seen[0].opt, { ttl: 3600, urgency: 'normal', topic: lib.topicFor('c:2') });
  assert.equal(seen[1].opt.urgency, 'high');
  const call = await lib.deliverAll([delivery({ tag: 'call:9', urgency: 'high' })], senders,
    { kind: 'call', intentId: 1, concurrency: 1, timeoutMs: 1000, deadline: Date.now() + 1000 });
  assert.equal(call[0].status, 'sent');
  assert.equal(seen.at(-1).opt.ttl, 45, 'a call push lives 45 s');

  let touched = false;
  const failing = {
    webpush: async () => { throw new Error('socket hang up'); },
    fcm: () => new Promise(() => {}),
    apns: async () => { touched = true; return { status: 'sent' }; },
  };
  const bad = await lib.deliverAll([delivery(), delivery({ device: { id: 'd2', kind: 'fcm', endpoint: 't' } }),
    delivery({ device: { id: 'd4', kind: 'carrier-pigeon', endpoint: 'x' } })], failing,
    { kind: 'message', intentId: 1, concurrency: 5, timeoutMs: 30, deadline: Date.now() + 1000 });
  assert.deepEqual(bad.map((r) => [r.status, r.http_status]), [['failed', null], ['failed', null], ['not_configured', null]]);
  assert.match(bad[0].reason, /socket hang up/);
  assert.match(bad[1].reason, /^timeout/);
  const late = await lib.deliverAll([delivery({ device: { id: 'd5', kind: 'apns', endpoint: 'x' } })], failing,
    { kind: 'message', intentId: 1, concurrency: 5, timeoutMs: 30, deadline: Date.now() - 1 });
  assert.deepEqual([late[0].status, late[0].reason, touched], ['failed', 'deadline: not attempted', false],
    'past the budget nothing is attempted, and the retry picks it up');
  assert.deepEqual(lib.tally([...res, ...bad]), { sent: 3, failed: 2, expired: 0, not_configured: 1 });
});

test('webpushOutcome: dead subscriptions are expired, everything else is a failure with its status', () => {
  const o = (statusCode, body, message) => lib.webpushOutcome(Object.assign(new Error(message ?? 'Received unexpected response code'),
    statusCode === undefined ? {} : { statusCode, body }));
  assert.deepEqual([o(410, '').status, o(410, '').http_status], ['expired', 410]);
  assert.equal(o(404, 'not found').status, 'expired');
  assert.equal(o(400, '{"reason":"VapidPkHashMismatch"}').status, 'expired');
  assert.equal(o(403, 'the VAPID credentials in the authorization header do not correspond to the credentials used to create the subscriptions.').status, 'expired');
  assert.deepEqual([o(500, 'oops').status, o(500, 'oops').http_status], ['failed', 500]);
  assert.deepEqual([o(429, 'slow down').status, o(429, '').http_status], ['failed', 429]);
  assert.deepEqual([o(403, 'invalid JWT').status], ['failed'], 'a 403 for any other reason is ours to fix, not the device');
  assert.deepEqual([o(undefined, '', 'getaddrinfo ENOTFOUND').status, o(undefined, '', 'x').http_status], ['failed', null]);
  assert.equal(o(undefined, '', 'The subscription p256dh value should be 65 bytes long.').status, 'expired');
});

test('FCM adapter: not configured until a service account exists', async () => {
  const send = makeFcmSender(undefined);
  assert.deepEqual(await send(delivery(), {}, {}), { status: 'not_configured', reason: 'FCM is not configured (FCM_SERVICE_ACCOUNT_JSON)', http_status: null });
  assert.equal((await makeFcmSender('{"not":"a service account"}')(delivery(), {}, {})).status, 'not_configured');
});

test('FCM adapter: RS256 bearer grant cached, HTTP v1 message, error mapping', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const sa = JSON.stringify({ project_id: 'dek-test', client_email: 'push@dek-test.iam.gserviceaccount.com', private_key: privateKey });
  let mode = 'ok';
  const fetchFn = fakeFetch((url) => {
    if (url === 'https://oauth2.googleapis.com/token') return { body: JSON.stringify({ access_token: 'ya29.token', expires_in: 3600 }) };
    if (mode === 'gone') return { status: 404, body: JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }) };
    if (mode === 'busy') return { status: 503, body: JSON.stringify({ error: { status: 'UNAVAILABLE' } }) };
    if (mode === 'auth') return { status: 401, body: '{}' };
    return { body: JSON.stringify({ name: 'projects/dek-test/messages/1' }) };
  });
  const send = makeFcmSender(sa, fetchFn, () => 1_700_000_000_000);
  const d = delivery({ device: { id: 'f1', kind: 'fcm', endpoint: 'fcm-token-1' }, urgency: 'high' });
  const payload = lib.buildPayload(d, 'message', 7, 1);
  assert.deepEqual(await send(d, payload, { ttl: 3600, urgency: 'high', topic: 't' }), { status: 'sent', reason: null, http_status: 200 });
  await send(d, payload, { ttl: 3600, urgency: 'normal', topic: 't' });
  const tokenCalls = fetchFn.calls.filter((c) => c.url.includes('oauth2'));
  assert.equal(tokenCalls.length, 1, 'one token exchange for many sends');
  const assertion = new URLSearchParams(tokenCalls[0].init.body).get('assertion');
  const j = jwtParts(assertion);
  assert.deepEqual(j.header, { alg: 'RS256', typ: 'JWT' });
  assert.equal(j.claims.iss, 'push@dek-test.iam.gserviceaccount.com');
  assert.equal(j.claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
  assert.equal(j.claims.exp - j.claims.iat, 3600);
  assert.ok(verify('sha256', j.signed, publicKey, j.sig), 'the grant is signed by the service account key');
  const sendCall = fetchFn.calls.find((c) => c.url.includes('messages:send'));
  assert.equal(sendCall.url, 'https://fcm.googleapis.com/v1/projects/dek-test/messages:send');
  assert.equal(sendCall.init.headers.Authorization, 'Bearer ya29.token');
  const msg = JSON.parse(sendCall.init.body).message;
  assert.equal(msg.token, 'fcm-token-1');
  assert.deepEqual(msg.notification, { title: 'Alice in #general', body: 'hi' });
  assert.equal(msg.data.intent_id, '7', 'FCM data values are strings');
  assert.deepEqual(msg.android, { priority: 'HIGH', ttl: '3600s', notification: { tag: 'c:2', channel_id: 'messages' } });
  mode = 'gone';
  assert.deepEqual((await send(d, payload, { ttl: 3600, urgency: 'high' })).status, 'expired');
  mode = 'busy';
  assert.deepEqual([(await send(d, payload, { ttl: 3600 })).status, (await send(d, payload, { ttl: 3600 })).http_status], ['failed', 503]);
  mode = 'auth';
  await send(d, payload, { ttl: 3600 });
  mode = 'ok';
  await send(d, payload, { ttl: 3600 });
  assert.equal(fetchFn.calls.filter((c) => c.url.includes('oauth2')).length, 2, 'a 401 throws the cached token away');
  // A wrong Firebase project answers like this for every token: fail, never revoke.
  assert.equal(fcmOutcome(400, '{"error":{"message":"The registration token is not a valid FCM registration token"}}').status, 'failed');
  assert.equal(fcmOutcome(403, '{"error":{"details":[{"errorCode":"SENDER_ID_MISMATCH"}]}}').status, 'failed');
  assert.equal(fcmOutcome(404, '{"error":{"status":"NOT_FOUND","message":"Requested entity was not found."}}').status, 'failed');
  assert.equal(fcmOutcome(404, '{"error":{"details":[{"errorCode":"UNREGISTERED"}]}}').status, 'expired');
  assert.equal(fcmOutcome(429, '{"error":{"details":[{"errorCode":"QUOTA_EXCEEDED"}]}}').status, 'failed');
  const broken = makeFcmSender(sa, fakeFetch(() => ({ status: 400, body: '{"error":"invalid_grant"}' })));
  const r = await broken(d, payload, { ttl: 3600 });
  assert.deepEqual([r.status, r.http_status], ['failed', null]);
  assert.match(r.reason, /token exchange failed: HTTP 400/);
});

test('APNs adapter: ES256 provider token, headers, sandbox host, error mapping', async () => {
  assert.equal((await makeApnsSender({})(delivery(), {}, {})).status, 'not_configured');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  let reply = { status: 200, body: '' };
  const fetchFn = fakeFetch(() => reply);
  const cfg = { keyId: 'KEY123', teamId: 'TEAM45', privateKey, topic: 'care.jarurat.dek' };
  const send = makeApnsSender(cfg, fetchFn, () => 1_700_000_000_000);
  const token = 'ab'.repeat(32);
  const d = delivery({ device: { id: 'a1', kind: 'apns', endpoint: token }, urgency: 'high', tag: 'call:9' });
  const payload = lib.buildPayload(d, 'call', 3, 1);
  assert.deepEqual(await send(d, payload, { ttl: 45, urgency: 'high' }), { status: 'sent', reason: null, http_status: 200 });
  const c = fetchFn.calls[0];
  assert.equal(c.url, `https://api.push.apple.com/3/device/${token}`);
  assert.equal(c.init.headers['apns-topic'], 'care.jarurat.dek');
  assert.equal(c.init.headers['apns-push-type'], 'alert');
  assert.equal(c.init.headers['apns-priority'], '10');
  assert.equal(c.init.headers['apns-collapse-id'], 'call:9');
  assert.equal(c.init.headers['apns-expiration'], String(1_700_000_000 + 45));
  const body = JSON.parse(c.init.body);
  assert.deepEqual(body.aps.alert, { title: 'Alice in #general', body: 'hi' });
  assert.equal(body.url, '/o/1/c/2/m/3');
  const j = jwtParts(c.init.headers.authorization.replace(/^bearer /, ''));
  assert.deepEqual(j.header, { alg: 'ES256', kid: 'KEY123' });
  assert.deepEqual(j.claims, { iss: 'TEAM45', iat: 1_700_000_000 });
  assert.ok(verify('sha256', j.signed, { key: publicKey, dsaEncoding: 'ieee-p1363' }, j.sig), 'ES256 over the p8 key');
  await send(d, payload, { ttl: 45, urgency: 'normal' });
  assert.equal(fetchFn.calls[1].init.headers.authorization, c.init.headers.authorization, 'the provider token is reused');
  assert.equal(fetchFn.calls[1].init.headers['apns-priority'], '5');
  reply = { status: 410, body: '{"reason":"Unregistered"}' };
  assert.deepEqual(await send(d, payload, { ttl: 45 }), { status: 'expired', reason: 'Unregistered', http_status: 410 });
  reply = { status: 400, body: '{"reason":"BadDeviceToken"}' };
  assert.equal((await send(d, payload, { ttl: 45 })).status, 'failed', 'also what a wrong APNS_ENV says for every token');
  assert.equal(apnsOutcome(400, '{"reason":"DeviceTokenNotForTopic"}').status, 'failed', 'a wrong APNS_TOPIC');
  reply = { status: 403, body: '{"reason":"ExpiredProviderToken"}' };
  assert.deepEqual([(await send(d, payload, { ttl: 45 })).status], ['failed'], 'our token, not the device');
  assert.equal(apnsOutcome(429, '{"reason":"TooManyRequests"}').status, 'failed');
  assert.equal(apnsOutcome(503, '').status, 'failed');
  const sandbox = fakeFetch(() => ({ status: 200 }));
  await makeApnsSender({ ...cfg, sandbox: true }, sandbox)(d, payload, { ttl: 45 });
  assert.match(sandbox.calls[0].url, /^https:\/\/api\.sandbox\.push\.apple\.com\/3\/device\//);
});

const secret = `v1,whsec_${randomBytes(32).toString('base64')}`;
function sign(body, { id = 'msg_1', ts = Math.floor(Date.now() / 1000), key = secret } = {}) {
  const raw = Buffer.from(key.replace(/^v1,whsec_/, ''), 'base64');
  const sig = createHmac('sha256', raw).update(`${id}.${ts}.${body}`).digest('base64');
  return { id, timestamp: String(ts), signature: `v1,${sig}` };
}

test('auth-email: Standard Webhooks signature, stale and forged requests', async () => {
  const body = JSON.stringify({ user: { email: 'a@jarurat.care' }, email_data: { token: '123456', email_action_type: 'magiclink' } });
  assert.equal(await verifyWebhook(secret, sign(body), body), 'ok');
  const two = sign(body);
  assert.equal(await verifyWebhook(secret, { ...two, signature: `v1,AAAA ${two.signature}` }, body), 'ok', 'several signatures');
  assert.equal(await verifyWebhook(secret, sign(body), body.replace('123456', '654321')), 'bad', 'tampered body');
  const other = `v1,whsec_${randomBytes(32).toString('base64')}`;
  assert.equal(await verifyWebhook(secret, sign(body, { key: other }), body), 'bad', 'signed with another secret');
  assert.equal(await verifyWebhook(secret, sign(body, { ts: Math.floor(Date.now() / 1000) - 3600 }), body), 'stale');
  assert.equal(await verifyWebhook(secret, { id: null, timestamp: null, signature: null }, body), 'missing');
  assert.equal(await verifyWebhook(secret, { ...sign(body), signature: 'v2,whatever' }, body), 'bad');
});

test('auth-email: every action with a code becomes one code mail; email change mails both addresses', () => {
  const p = (action, data = {}, user = { email: 'priya@jarurat.care' }) =>
    mailsFor({ user, email_data: { email_action_type: action, token: '123456', token_hash: 'h', ...data } });
  for (const action of ['signup', 'magiclink', 'recovery', 'invite', 'email', 'reauthentication']) {
    assert.deepEqual(p(action), [{ to: 'priya@jarurat.care', code: '123456', action }], action);
  }
  assert.deepEqual(p('email_change', { token_new: '654321' }, { email: 'old@jarurat.care', new_email: 'new@jarurat.care' }), [
    { to: 'old@jarurat.care', code: '123456', action: 'email_change' },
    { to: 'new@jarurat.care', code: '654321', action: 'email_change' },
  ], 'secure email change: token to the current address, token_new to the new one');
  assert.deepEqual(p('email_change', { token: '', token_new: '654321' }, { email: 'old@jarurat.care', new_email: 'new@jarurat.care' }),
    [{ to: 'new@jarurat.care', code: '654321', action: 'email_change' }], 'single confirmation: only the new address');
  assert.deepEqual(p('password_changed_notification'), [], 'no code, no mail');
  assert.deepEqual(p('magiclink', { token: '' }), []);
  assert.deepEqual(p('magiclink', { token: '12ab56' }), [], 'only digits are codes');
  assert.deepEqual(p('magiclink', {}, {}), [], 'no address');
});

test('auth-email: addresses that can never receive mail are refused before the mailer', () => {
  for (const a of ['t@dek-test.invalid', 'x@foo.test', 'y@example.com', 'z@mail.example.org', 'w@localhost', 'v@intranet',
    'nobody', '@jarurat.care', 'u@host.local']) {
    assert.equal(undeliverable(a), true, a);
  }
  for (const a of ['priya@gmail.com', 'ops@jarurat.care', 'a.b+c@sub.domain.co.in', 'me@examples.com']) {
    assert.equal(undeliverable(a), false, a);
  }
});

const authMailerUrl = 'https://mailer.fixture.invalid/api/v1/transactional/send';
const authSesUrl = 'https://email.ap-south-1.amazonaws.com/v2/email/outbound-emails';
const authEmail = 'otp+fixture@jarurat.care';
const authCode = '01234567';
const issuance = '874cf0c4-dfd8-4349-9eac-639e0415a373';
const monitorOrigin = 'https://monitor.fixture.invalid';
const monitorUrl = `${monitorOrigin}/auth-event`;
const monitorSecrets = { OPS_AUTH_MONITOR_URL: monitorOrigin, OPS_AUTH_EVENT_TOKEN: 'monitor-fixture' };
const retainedContentLost = {
  status: 'failed', state: 'FAILED', jobId: 17, attempts: 0, message_id: null,
  error: 'The message carried a secret held only in memory, and this process no longer has it.',
};

async function codeDelivery(t, responses, { app = 'Arc', fallback = true } = {}) {
  const { deliverCode } = await import('../functions/auth-code/delivery.ts');
  const calls = [];
  const results = responses.slice();
  let claims = 0;
  const config = {
    url: new URL(authMailerUrl).origin, apiKey: 'fixture',
    ses: { accessKeyId: 'access-fixture', secretAccessKey: 'secret-fixture', configurationSet: 'otp-fixture' },
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options });
    const next = results.shift();
    assert(next, `Unexpected request to ${url}`);
    return next(url, options);
  });
  const promise = deliverCode(config, {
    issuance, template: app === 'Arc' ? 'dek-otp-shared206' : 'dek-otp',
    email: authEmail, code: authCode, app,
  }, performance.now() + 4000, async () => { claims += 1; return fallback; });
  return { result: await promise, calls, claims };
}

const mailer = (body, status = 200) => () => Response.json(body, { status });
const sent = mailer({ status: 'sent', messageId: 'primary-receipt', jobId: 17 });
const notRecorded = mailer({ status: 'unknown' }, 404);
const lost = () => { throw new TypeError('transport fixture'); };

let codeFixtureId = 0;

async function codeHandler(t, { env = {}, issue, responses = [], monitor, waitUntil = true } = {}) {
  const calls = [];
  const background = [];
  const settings = {
    SUPABASE_URL: 'https://auth.fixture.invalid', SUPABASE_SECRET_KEYS: 'sb_secret_fixture',
    DEK_INTERNAL_SECRET: 'hmac-fixture', MAIL_URL: new URL(authMailerUrl).origin, MAIL_API_KEY: 'mailer-fixture',
    ...monitorSecrets, ...env,
  };
  let handler;
  const globals = {
    Deno: { env: { get: key => settings[key] }, serve: fn => { handler = fn; } },
    EdgeRuntime: waitUntil ? { waitUntil: promise => background.push(promise) } : undefined,
    authCodeFixtureClient: { rpc: (name, args) => ({ abortSignal: signal => {
      assert.equal(name, 'svc_auth_code_issue');
      return issue ? issue(signal, args) : Promise.resolve({ data: { ok: true, mail: true, issuance_id: issuance } });
    } }) },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  t.mock.method(console, 'log', () => {});
  const mail = responses.slice();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const call = { url, ...options };
    calls.push(call);
    if (url === monitorUrl) return monitor ? monitor(call) : new Response(null, { status: 204 });
    const next = mail.shift();
    assert(next, `Unexpected request to ${url}`);
    return next(url, options);
  });
  const loader = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'npm:@supabase/supabase-js@2.117.2') {
      return { url: 'data:text/javascript,export const createClient = () => globalThis.authCodeFixtureClient', shortCircuit: true };
    }
    return next(specifier, context);
  } });
  try {
    await import(`../functions/auth-code/index.ts?monitor=${++codeFixtureId}`);
  } finally {
    loader.deregister();
  }
  const request = () => handler(new Request('https://auth.fixture.invalid', {
    method: 'POST', body: JSON.stringify({ action: 'send', email: authEmail }),
  }));
  return { calls, background, request };
}

function monitorEvents(calls, started) {
  return calls.filter(call => call.url === monitorUrl).map(call => {
    assert.equal(call.method, 'POST');
    assert.equal(new Headers(call.headers).get('authorization'), 'Bearer monitor-fixture');
    assert.equal(new Headers(call.headers).get('content-type'), 'application/json');
    const event = JSON.parse(call.body);
    assert.deepEqual(Object.keys(event).sort(), ['at', 'id', 'kind']);
    assert.match(event.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    assert(Number.isSafeInteger(event.at) && event.at >= started && event.at <= Date.now());
    return event;
  });
}

test('auth monitor: login emits each observed transition once with the issuance UUID', async t => {
  const queued = mailer({ status: 'queued', jobId: 17 }, 202);
  for (const [reconcile, expected] of [
    [mailer({ status: 'sent', jobId: 17, message_id: 'receipt-fixture' }), ['eligible-issued', 'queued', 'accepted']],
    [mailer(retainedContentLost), ['eligible-issued', 'queued', 'queue-ended']],
    [mailer({ status: 'in_progress', jobId: 17 }), ['eligible-issued', 'queued']],
    [lost, ['eligible-issued', 'queued']],
  ]) {
    await t.test(expected.join(', '), async sub => {
      const started = Date.now();
      const login = await codeHandler(sub, { responses: [queued, reconcile] });
      assert.equal((await login.request()).status, 200);
      await Promise.all(login.background);
      const events = monitorEvents(login.calls, started);
      assert.deepEqual(events.map(event => event.kind), expected);
      assert(events.every(event => event.id === issuance));
      assert.equal(JSON.parse(login.calls.find(call => call.url === authMailerUrl).body).sourceRecord, issuance);
    });
  }
});

test('auth monitor: only confirmed issue timeouts emit, with a distinct random request UUID', async t => {
  const cases = [
    [() => new Promise(() => {}), 503, true],
    [async () => ({ error: { code: '57014', message: 'canceling statement due to statement timeout' } }), 503, true],
    [async () => ({ error: { code: '57014', message: 'canceling statement due to user request' } }), 503, false],
    [async () => ({ data: { ok: false, reason: 'busy' } }), 503, false],
    [async () => ({ data: { ok: true, mail: false } }), 200, false],
    [async () => { throw new Error('transport fixture'); }, 503, false],
  ];
  const timeoutIds = new Set();
  for (const [issue, status, emits] of cases) {
    await t.test(`${status}, timeout event: ${emits}`, async sub => {
      const started = Date.now();
      const login = await codeHandler(sub, { issue });
      assert.equal((await login.request()).status, status);
      await Promise.all(login.background);
      const events = monitorEvents(login.calls, started);
      assert.deepEqual(events.map(event => event.kind), emits ? ['code-issue-timeout'] : []);
      if (emits) timeoutIds.add(events[0].id);
    });
  }
  assert.equal(timeoutIds.size, 2);
});

test('auth monitor: either missing secret disables sends', async t => {
  for (const secret of Object.keys(monitorSecrets)) {
    await t.test(secret, async sub => {
      const login = await codeHandler(sub, { env: { [secret]: undefined }, responses: [sent] });
      assert.equal((await login.request()).status, 200);
      assert.deepEqual(login.background, []);
      assert.deepEqual(login.calls.map(call => call.url), [authMailerUrl]);
    });
  }
});

test('auth monitor: a 10 second fetch adds no login wait and is cut off at 1.5 seconds', async t => {
  const elapsed = async handler => {
    const start = performance.now();
    assert.equal((await handler.request()).status, 200);
    return performance.now() - start;
  };
  t.mock.method(Math, 'random', () => 0);
  let baseline;
  await t.test('disabled', async sub => {
    const login = await codeHandler(sub, { env: { OPS_AUTH_EVENT_TOKEN: undefined }, responses: [sent] });
    baseline = await elapsed(login);
  });
  await t.test('hanging monitor', async sub => {
    const entered = Promise.withResolvers();
    const login = await codeHandler(sub, { responses: [sent], monitor: call => {
      entered.resolve(call.signal);
      return new Promise(resolve => setTimeout(resolve, 10_000).unref());
    } });
    const started = performance.now();
    const responseMs = await elapsed(login);
    sub.diagnostic(`Login response: ${Math.round(baseline)} ms disabled, ${Math.round(responseMs)} ms with hanging monitor`);
    assert(responseMs - baseline < 200, `baseline: ${baseline} ms, enabled: ${responseMs} ms`);
    assert.equal(login.calls.filter(call => call.url === monitorUrl).length, 0);
    assert.equal(login.background.length, 1);
    const signal = await entered.promise;
    assert.equal(signal.aborted, false);
    await Promise.all(login.background);
    assert.equal(signal.aborted, true);
    assert(performance.now() - started < 3000);
  });
});

test('auth monitor: without waitUntil the deferred retry preserves the original event', { timeout: 4000 }, async t => {
  const retried = Promise.withResolvers();
  const attempts = [];
  const login = await codeHandler(t, { responses: [sent], waitUntil: false, monitor: call => {
    if (JSON.parse(call.body).kind !== 'accepted') return new Response(null, { status: 204 });
    attempts.push(call.body);
    if (attempts.length === 1) return new Response(null, { status: 503 });
    retried.resolve();
    return new Response(null, { status: 204 });
  } });
  assert.equal((await login.request()).status, 200);
  assert.equal(login.calls.filter(call => call.url === monitorUrl).length, 0);
  await retried.promise;
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
});

test('auth-code: Mailer acceptance carries issuance and fixed brand; queued and replay reconcile', async t => {
  await t.test('sent', async sub => {
    const { result, calls } = await codeDelivery(sub, [sent]);
    assert.equal(result.state, 'accepted');
    assert.equal(result.messageId, 'primary-receipt');
    const body = JSON.parse(calls[0].body);
    assert.equal(body.idempotencyKey, issuance);
    assert.equal(body.sourceRecord, issuance);
    assert.equal(body.data.APP_NAME, 'Arc');
  });
  for (const [status, http] of [['queued', 202], ['in_progress', 200]]) {
    await t.test(status, async sub => {
      const { result, calls } = await codeDelivery(sub, [
        mailer({ status, jobId: 17, replay: status === 'in_progress' }, http),
        mailer({ status: 'in_progress', state: 'SENDING', jobId: 17 }),
      ]);
      assert.equal(result.state, 'pending');
      assert.equal(result.jobId, 17);
      assert.equal(calls.length, 2);
      assert.equal(new URL(calls[1].url).searchParams.get('idempotencyKey'), issuance);
    });
  }
});

test('auth-code: timeout before or after acceptance never creates two Mailer deliveries', async t => {
  for (const acceptedBeforeTimeout of [false, true]) {
    await t.test(String(acceptedBeforeTimeout), async sub => {
      let deliveries = 0;
      const { result, calls, claims } = await codeDelivery(sub, [
        () => {
          if (acceptedBeforeTimeout) deliveries += 1;
          return lost();
        },
        acceptedBeforeTimeout ? mailer({ status: 'sent', message_id: 'primary-receipt', jobId: 17 }) : notRecorded,
        ...(acceptedBeforeTimeout ? [] : [() => { deliveries += 1; return sent(); }]),
      ]);
      assert.equal(result.state, 'accepted');
      assert.equal(deliveries, 1);
      assert.equal(claims, 0);
      for (const { body } of calls.filter(call => call.method === 'POST')) {
        assert.equal(JSON.parse(body).idempotencyKey, issuance);
      }
    });
  }
});

test('auth-code: rejection, policy and suppression never fall back; ambiguity stays pending', async t => {
  const cases = [
    [[mailer({ status: 'failed', error: 'Unknown template' }, 400)], 'failed'],
    [[mailer({ status: 'blocked', code: 'rate_limit' }, 503)], 'failed'],
    [[mailer({ status: 'blocked', code: 'rate_limit', jobId: 17 }, 503), mailer(retainedContentLost)], 'failed'],
    [[mailer({ status: 'failed', state: 'SUPPRESSED', jobId: 17 }, 400)], 'suppressed'],
    [[() => new Response('broken JSON'), lost], 'pending'],
    [[lost, notRecorded, lost, notRecorded], 'pending'],
    [[mailer({ status: 'sent' }), lost], 'pending'],
    [[mailer({ status: 'failed', state: 'FAILED', jobId: 17 }, 400), mailer({ ...retainedContentLost, attempts: 1 })], 'failed'],
  ];
  for (const [responses, state] of cases) {
    await t.test(state, async sub => {
      const result = await codeDelivery(sub, responses);
      assert.equal(result.result.state, state);
      assert.equal(result.claims, 0);
      assert.equal(result.calls.some(call => call.url === authSesUrl), false);
    });
  }
});

test('auth-code: only a terminal infrastructure failure before any provider attempt can claim SES', async t => {
  for (const [app, fallback, providerStatus, expected] of [
    ['Arc', true, 200, 'accepted'], ['Dek', true, 200, 'accepted'],
    ['Arc', false, 200, 'failed'], ['Dek', true, 400, 'failed'],
    ['Dek', true, 503, 'pending'],
  ]) {
    await t.test(`${app} ${fallback} ${providerStatus}`, async sub => {
      const { result, calls, claims } = await codeDelivery(sub, [
        mailer({ status: 'queued', jobId: 17 }, 202), mailer(retainedContentLost),
        mailer({ MessageId: 'ses-receipt' }, providerStatus),
      ], { app, fallback });
      assert.equal(result.state, expected);
      assert.equal(claims, 1);
      const ses = calls.filter(call => call.url === authSesUrl);
      assert.equal(ses.length, Number(fallback));
      if (fallback) {
        const payload = JSON.parse(ses[0].body);
        assert.equal(payload.Content.Simple.Subject.Data, `Your ${app} sign-in code: ${authCode}`);
        assert.match(payload.Content.Simple.Body.Html.Data, new RegExp(`signing in to ${app}`));
        assert.equal(payload.ConfigurationSetName, 'otp-fixture');
        assert.match(ses[0].headers.Authorization, /^AWS4-HMAC-SHA256 /);
      }
    });
  }
});

test('auth-code: absolute deadline also bounds a fetch that ignores abort', async () => {
  const { withinBudget } = await import('../functions/auth-code/delivery.ts');
  let signal;
  const started = performance.now();
  const result = await withinBudget(started + 20, 5000, s => {
    signal = s;
    return new Promise(() => {});
  });
  assert.equal(result, undefined);
  assert.equal(signal.aborted, true);
  assert.ok(performance.now() - started < 250);
});

const sha256 = value => createHash('sha256').update(value).digest('hex');
let authFixtureId = 0;

async function authHook(t, { mailer = () => Response.json({ status: 'sent' }),
                             ses = () => Response.json({ MessageId: 'fixture' }), env = {} } = {}) {
  let handler;
  const calls = [];
  const background = [];
  const logs = [];
  const enteredMailer = Promise.withResolvers();
  const enteredSes = Promise.withResolvers();
  const settings = {
    SEND_EMAIL_HOOK_SECRET: secret,
    MAIL_URL: new URL(authMailerUrl).origin,
    MAIL_API_KEY: 'mailer-fixture',
    SES_AWS_ACCESS_KEY_ID: 'access-fixture',
    SES_AWS_SECRET_ACCESS_KEY: 'secret-fixture',
    SES_AUTH_CONFIGURATION_SET: 'otp-fixture',
    ...env,
  };
  const deno = Object.getOwnPropertyDescriptor(globalThis, 'Deno');
  Object.defineProperty(globalThis, 'Deno', { configurable: true, value: {
    env: { get: name => settings[name] }, serve: fn => { handler = fn; },
  } });
  t.after(() => {
    if (deno) Object.defineProperty(globalThis, 'Deno', deno);
    else delete globalThis.Deno;
  });
  const edge = Object.getOwnPropertyDescriptor(globalThis, 'EdgeRuntime');
  Object.defineProperty(globalThis, 'EdgeRuntime', { configurable: true, value: {
    waitUntil: promise => background.push(promise),
  } });
  t.after(() => {
    if (edge) Object.defineProperty(globalThis, 'EdgeRuntime', edge);
    else delete globalThis.EdgeRuntime;
  });
  t.mock.method(console, 'log', line => logs.push(JSON.parse(line)));
  t.mock.method(console, 'error', line => logs.push(JSON.parse(line)));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const call = { url, ...options, started: Date.now() };
    calls.push(call);
    if (url === monitorUrl) return new Response(null, { status: 204 });
    if (url === authMailerUrl) {
      enteredMailer.resolve(call);
      return mailer(call);
    }
    assert.equal(url, authSesUrl);
    enteredSes.resolve(call);
    return ses(call);
  });
  await import(`../functions/auth-email/index.ts?fixture=${++authFixtureId}`);

  async function request({ action = 'email_change', email = authEmail, valid = true, two = false } = {}) {
    const body = JSON.stringify({ user: { email, new_email: 'new@jarurat.care' }, email_data: {
      email_action_type: action, token: authCode, token_new: two ? '76543210' : undefined,
    } });
    const headers = sign(body);
    return handler(new Request('https://hook.fixture.invalid', { method: 'POST', body, headers: {
      'webhook-id': headers.id, 'webhook-timestamp': headers.timestamp,
      'webhook-signature': valid ? headers.signature : 'v1,invalid',
    } }));
  }
  return { calls, logs, request, background, enteredMailer: enteredMailer.promise, enteredSes: enteredSes.promise };
}

test('auth monitor: signed email-change Mailer jobs emit correlated queue and acceptance events', async t => {
  for (const [reply, expected] of [
    [mailer({ status: 'queued', jobId: 17 }, 202), 'queued'],
    [sent, 'accepted'],
  ]) {
    await t.test(expected, async sub => {
      const started = Date.now();
      const hook = await authHook(sub, { mailer: reply, env: monitorSecrets });
      assert.deepEqual(await (await hook.request()).json(), {});
      await Promise.all(hook.background);
      const events = monitorEvents(hook.calls, started);
      assert.deepEqual(events.map(event => event.kind), [expected]);
      assert.equal(events[0].id, JSON.parse(hook.calls[0].body).sourceRecord);
    });
  }
});

test('auth-email: Mailer success keeps the protected template contract and skips SES', async t => {
  const hook = await authHook(t);
  assert.deepEqual(await (await hook.request()).json(), {});
  assert.deepEqual(hook.calls.map(call => call.url), [authMailerUrl]);
  assert.deepEqual(JSON.parse(hook.calls[0].body), {
    template: 'dek-otp', to: authEmail, data: { CODE: authCode, EMAIL: authEmail, FROM_NAME: 'Dek' },
  });
  assert.equal(hook.logs.length, 1);
  assert.deepEqual(hook.logs[0], { path: 'mailer', status: 200, ms: hook.logs[0].ms, email_hash: sha256(authEmail) });
  assert(hook.logs[0].ms >= 0);
});

test('auth-email: Mailer timeout aborts at 2500 ms and SES delivers the same code', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const hook = await authHook(t, { mailer: () => new Promise(() => {}) });
  const response = hook.request();
  const primary = await hook.enteredMailer;
  t.mock.timers.tick(2499);
  assert.equal(primary.signal.aborted, false);
  t.mock.timers.tick(1);
  const fallback = await hook.enteredSes;
  assert.equal(primary.signal.aborted, true);
  assert.equal(fallback.started - primary.started, 2500);
  assert.deepEqual(await (await response).json(), {});
  assert.deepEqual(hook.logs, [{ path: 'ses', status: 200, ms: 2500, email_hash: sha256(authEmail) }]);
});

test('auth-email: Mailer 500 falls back to the SigV4 signed SES v2 request', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-14T12:00:00Z') });
  const hook = await authHook(t, { mailer: () => new Response(null, { status: 500 }) });
  assert.deepEqual(await (await hook.request()).json(), {});
  assert.deepEqual(hook.calls.map(call => call.url), [authMailerUrl, authSesUrl]);
  const call = hook.calls[1];
  const body = JSON.parse(call.body);
  const html = proposal.target.htmlBody.replaceAll('{{APP_NAME}}', 'Dek').replaceAll('{{APP_INITIAL}}', 'D')
    .replaceAll('{{FROM_NAME}}', 'Dek').replaceAll('{{CODE}}', authCode).replaceAll('{{EMAIL}}', authEmail);
  assert.equal(body.FromEmailAddress, 'no-reply@auth.jarurat.care');
  assert.equal(body.ConfigurationSetName, 'otp-fixture');
  assert.deepEqual(body.Destination, { ToAddresses: [authEmail] });
  assert.deepEqual(body.Content.Simple.Subject, { Data: `Your Dek sign-in code: ${authCode}`, Charset: 'UTF-8' });
  assert.deepEqual(body.Content.Simple.Body.Html, { Data: html, Charset: 'UTF-8' });
  assert.equal(body.Content.Simple.Body.Text.Charset, 'UTF-8');
  // This preimage was rendered by the Mailer's EmailTextRenderer.
  assert.equal(sha256(body.Content.Simple.Body.Text.Data), '84a37952e5454315cfaa3b23dff8cf090e874a41718a0faea805a50b3d3c8a46');

  const headers = new Headers(call.headers);
  const auth = headers.get('authorization');
  const scope = '20261214/ap-south-1/ses/aws4_request';
  const signed = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const digest = sha256(call.body);
  assert.equal(headers.get('x-amz-content-sha256'), digest);
  assert.equal(headers.get('x-amz-date'), '20261214T120000Z');
  const canonicalHeaders = `content-type:application/json\nhost:email.ap-south-1.amazonaws.com\nx-amz-content-sha256:${digest}\nx-amz-date:20261214T120000Z\n`;
  const canonical = ['POST', '/v2/email/outbound-emails', '', canonicalHeaders, signed, digest].join('\n');
  const key = ['20261214', 'ap-south-1', 'ses', 'aws4_request'].reduce(
    (previous, part) => createHmac('sha256', previous).update(part).digest(), 'AWS4secret-fixture');
  const signature = createHmac('sha256', key).update(`AWS4-HMAC-SHA256\n20261214T120000Z\n${scope}\n${sha256(canonical)}`).digest('hex');
  assert.equal(auth, `AWS4-HMAC-SHA256 Credential=access-fixture/${scope}, SignedHeaders=${signed}, Signature=${signature}`);
});

test('auth-email: Mailer 429, transport failure and missing Mailer config allow SES', async t => {
  const options = [
    { mailer: () => new Response(null, { status: 429 }) },
    { mailer: () => { throw new Error('connection failed'); } },
    { env: { MAIL_API_KEY: '', SES_AUTH_CONFIGURATION_SET: '' } },
  ];
  for (const [i, option] of options.entries()) {
    await t.test(`fallback case ${i + 1}`, async sub => {
      const hook = await authHook(sub, option);
      assert.deepEqual(await (await hook.request()).json(), {});
      assert.equal(hook.logs[0].path, 'ses');
      assert.equal(hook.calls.at(-1).url, authSesUrl);
      if (i === 2) {
        assert.equal(hook.calls.length, 1);
        assert.equal(Object.hasOwn(JSON.parse(hook.calls[0].body), 'ConfigurationSetName'), false);
      }
    });
  }
});

test('auth-email: both providers failing returns the structured error Auth passes to callers', async t => {
  const hook = await authHook(t, {
    mailer: () => new Response(null, { status: 500 }),
    ses: () => new Response(`${authEmail} ${authCode}`, { status: 503 }),
  });
  const response = await hook.request();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    error: { http_code: 503, message: 'The sign-in code could not be emailed. Try again in a minute.' },
  });
  assert.equal(hook.logs.length, 1);
  assert.deepEqual(hook.logs[0], { path: 'failed', status: 503, ms: hook.logs[0].ms, email_hash: sha256(authEmail) });
});

test('auth-email: secure email changes share one sub-4500 ms budget even if both providers hang', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const bothMailer = Promise.withResolvers();
  const bothSes = Promise.withResolvers();
  const stall = (seen, ready) => call => {
    seen.push(call);
    if (seen.length === 2) ready.resolve();
    return new Promise(() => {});
  };
  const primary = [], fallback = [];
  const hook = await authHook(t, { mailer: stall(primary, bothMailer), ses: stall(fallback, bothSes) });
  const response = hook.request({ two: true });
  await bothMailer.promise;
  t.mock.timers.tick(2500);
  await bothSes.promise;
  t.mock.timers.tick(1899);
  assert(fallback.every(call => !call.signal.aborted));
  t.mock.timers.tick(1);
  assert.equal((await (await response).json()).error.http_code, 503);
  assert(fallback.every(call => call.signal.aborted));
  assert.equal(hook.logs.length, 2);
  assert(hook.logs.every(log => log.path === 'failed' && log.ms === 4400 && log.status === 0));
});

test('auth-email: permanent Mailer rejection, forged signature and hook refusals never try SES', async t => {
  const hook = await authHook(t, { mailer: () => new Response(null, { status: 400 }) });
  assert.equal((await (await hook.request()).json()).error.http_code, 503);
  assert.equal((await hook.request({ valid: false })).status, 401);
  const unsupported = await hook.request({ action: 'magiclink' });
  assert.equal((await unsupported.json()).error.message, 'Use the Dek app to get a sign-in code.');
  const undeliverable = await hook.request({ email: 'fake@example.invalid' });
  assert.equal((await undeliverable.json()).error.message, 'That email address cannot receive mail.');
  assert.deepEqual(hook.calls.map(call => call.url), [authMailerUrl]);
});
