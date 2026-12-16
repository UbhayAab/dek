// Run only against a fresh disposable PostgreSQL database on loopback.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';

const target = new URL(process.env.DEK_AUTH_TEST_DATABASE_URL ?? 'postgres://127.0.0.1:1/dek_auth_rehearsal');
assert.equal(target.hostname, '127.0.0.1');
assert.equal(target.pathname, '/dek_auth_rehearsal');
assert.equal(target.search, '');
const pool = new pg.Pool({ connectionString: target.href, max: 50, statement_timeout: 1500, connectionTimeoutMillis: 2000 });
const sql = (file) => readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
const hex = (s) => createHash('sha256').update(s).digest('hex');
const email = (i) => `member${i}@codes.fixture`;
const code = hex('fixture-code');
let sequence = 0;
const one = (db, q, args) => db.query(q, args).then(({ rows }) => rows[0].r);
const issue = (db, address, ip = null, invite = null, request = hex(String(++sequence))) =>
  one(db, 'select api.svc_auth_code_issue($1, $2, $3, $4, $5) as r', [address, code, request, invite, ip]);
const verify = (db, address, request, hash = code) =>
  one(db, 'select api.svc_auth_code_verify($1, $2, $3) as r', [address, hash, request]);
const fixture = (q, args) => pool.query(q, args);

before(async () => {
  await fixture(`
    create schema auth;
    create schema api;
    create schema dek;
    create table auth.users (email text, banned_until timestamptz, deleted_at timestamptz);
    create index on auth.users (lower(email));
    create table dek.invites (id uuid default gen_random_uuid(), code_sha256 bytea unique, email text, expires_at timestamptz);
    create function dek.org_invite_problem(i dek.invites) returns text language sql as
    $$ select case when i.expires_at <= now() then 'expired' end $$;
  `);
  await fixture(sql('0902_auth_codes.sql').split('create or replace function dek.auth_email_ok')[0]);
  const baseline = sql('0910_auth_code_hardening.sql');
  await fixture(baseline.slice(baseline.indexOf('alter table dek.auth_codes'), baseline.indexOf('-- uploads ---')));
  await fixture(`
    insert into dek.auth_codes (email, code_hash, request_hash, expires_at)
    select 'old' || n || '@codes.fixture', repeat('a', 64),
           case when n = 299 then repeat('b', 64) end, now() + interval '10 minutes'
    from generate_series(1, 299) n;
  `);
  await fixture(sql('0932_auth_code_concurrency.sql'));
});
after(() => pool.end());

test('migration preserves the active rolling project quota', async () => {
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => issue(pool, email(i))));
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.filter(r => r.reason === 'busy').length, 9);
  const oldRequest = await verify(pool, 'old299@codes.fixture', 'b'.repeat(64), 'a'.repeat(64));
  assert.deepEqual([oldRequest.ok, oldRequest.issuance_id], [true, null]);
});

async function reset() {
  await fixture("truncate dek.auth_codes, auth.users, dek.invites");
  await fixture("update dek.auth_code_hour_slots set available_at = '-infinity'");
}

test('50 independent addresses complete while another issuance transaction is still open', async () => {
  await reset();
  const clients = await Promise.all(Array.from({ length: 49 }, () => pool.connect()));
  const holder = await pool.connect();
  try {
    await holder.query('begin');
    assert.equal((await issue(holder, email(0), '192.0.2.1')).ok, true);
    const durations = await Promise.all(clients.map(async (client, i) => {
      const started = performance.now();
      assert.equal((await issue(client, email(i + 1), `198.51.100.${i + 1}`)).ok, true);
      return performance.now() - started;
    }));
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.ceil(durations.length * 0.95) - 1];
    console.log(`independent issuance p95 including local round trip: ${p95.toFixed(1)} ms`);
    assert.ok(p95 < 250);
  } finally {
    await holder.query('rollback');
    holder.release();
    for (const client of clients) client.release();
  }
});

test('50 simultaneous attempts on one address issue once and keep the cooldown', async () => {
  await reset();
  const results = await Promise.all(Array.from({ length: 50 }, () => issue(pool, email(0))));
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.ok(results.filter(r => !r.ok).every(r => r.reason === 'too_soon' || r.reason === 'busy'));
  assert.ok((await issue(pool, email(0))).retry_after > 0);
});

test('shared office IP admits twenty users per rolling hour without affecting another IP', async () => {
  await reset();
  const ip = '192.0.2.30';
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => issue(pool, email(i), ip)));
  assert.equal(results.filter(r => r.ok).length, 20);
  const limited = await issue(pool, email(20), ip);
  assert.deepEqual([limited.reason, limited.retry_after > 0], ['too_many', true]);
  assert.equal((await issue(pool, email(20), '192.0.2.31')).ok, true);
});

test('decoys, genuine accounts, invite limits, wrong codes and replay', async () => {
  await reset();
  await fixture("insert into auth.users (email) values ($1)", [email(0)]);
  await fixture(`insert into dek.invites (code_sha256, expires_at)
                 values (sha256(convert_to('expired', 'UTF8')), now() - interval '1s')`);
  const expired = hex('expired');
  assert.equal((await issue(pool, email(1), null, 'expired', expired)).mail, false);
  assert.equal((await verify(pool, email(1), expired)).reason, 'expired');

  for (let j = 0; j < 4; j += 1) {
    const invite = `invite-${j}`;
    await fixture("insert into dek.invites (code_sha256, expires_at) values (sha256(convert_to($1, 'UTF8')), now() + interval '1h')", [invite]);
    for (let i = 0; i < 10; i += 1) {
      const result = await issue(pool, email(50 + 10 * j + i), null, invite);
      assert.equal(result.mail, j < 3 ? true : undefined);
      if (j === 3) assert.equal(result.reason, 'busy');
    }
    assert.equal((await issue(pool, email(30 + j), null, invite)).reason, 'busy');
  }

  const genuine = hex('genuine');
  const first = await issue(pool, email(0), null, null, genuine);
  assert.ok(first.mail && first.issuance_id);
  const claim = () => one(pool, 'select api.svc_auth_code_claim_fallback($1) as r', [first.issuance_id]);
  assert.deepEqual((await Promise.all([claim(), claim()])).sort(), [false, true]);
  for (let i = 2; i >= 0; i -= 1) {
    const wrong = await verify(pool, email(0), genuine, hex('wrong'));
    assert.deepEqual([wrong.reason, wrong.attempts_left], ['wrong_code', i]);
  }
  assert.equal((await verify(pool, email(0), genuine)).reason, 'too_many_attempts');
  await fixture("update dek.auth_codes set created_at = created_at - interval '2m' where email = $1", [email(0)]);
  const replacement = hex('replacement');
  const next = await issue(pool, email(0), null, null, replacement);
  assert.notEqual(first.issuance_id, next.issuance_id);
  assert.equal((await verify(pool, email(0), replacement)).ok, true);
  assert.equal((await verify(pool, email(0), replacement)).reason, 'expired');
});

test('congested same-address transaction returns busy promptly', async () => {
  await reset();
  const holder = await pool.connect();
  try {
    await holder.query('begin');
    assert.equal((await issue(holder, email(0))).ok, true);
    const started = performance.now();
    assert.equal((await issue(pool, email(0))).reason, 'busy');
    assert.ok(performance.now() - started < 350);
  } finally {
    await holder.query('rollback');
    holder.release();
  }
});
