-- Roll over the existing hour of issuance without restarting any rate limit.
set local lock_timeout = '2s';
select pg_advisory_xact_lock(7314010);

alter table dek.auth_codes add column issuance_id uuid unique;
alter table dek.auth_codes add column fallback_claimed boolean not null default false;

-- One slot per permitted request in a rolling hour. A busy slot is skipped, so
-- unrelated addresses never wait on a shared project or invite-total counter.
create table dek.auth_code_hour_slots (
  scope text not null check (scope in ('invite_total', 'project')),
  slot int not null,
  available_at timestamptz not null default '-infinity',
  primary key (scope, slot)
);
alter table dek.auth_code_hour_slots enable row level security;

insert into dek.auth_code_hour_slots (scope, slot, available_at)
select limits.scope, slots.slot, coalesce(history.available_at, '-infinity'::timestamptz)
from (values ('project', 300), ('invite_total', 30)) as limits(scope, capacity)
cross join lateral generate_series(1, limits.capacity) as slots(slot)
left join lateral (
  select row_number() over (order by c.created_at desc, c.id desc) as slot,
         c.created_at + interval '1 hour' as available_at
  from dek.auth_codes c
  where c.created_at > now() - interval '1 hour'
    and (limits.scope = 'project' or c.invite_id is not null)
) history on history.slot = slots.slot;

create or replace function api.svc_auth_code_issue(p_email text, p_code_hash text, p_request_hash text,
                                                   p_invite_code text default null, p_ip text default null)
returns jsonb language plpgsql security definer set search_path = ''
set lock_timeout = '110ms' set statement_timeout = '850ms' as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_ip text := nullif(left(p_ip, 64), '');
  v_decoy boolean;
  v_invite uuid;
  v_now timestamptz;
  v_last timestamptz;
  v_first timestamptz;
  v_count int;
  v_invite_slot int;
  v_project_slot int;
  v_issuance uuid;
begin
  if not dek.auth_email_ok(v_email) then
    return jsonb_build_object('ok', false, 'reason', 'invalid_email');
  end if;
  if coalesce(p_code_hash, '') !~ '^[0-9a-f]{64}$' or coalesce(p_request_hash, '') !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('ok', false, 'reason', 'invalid_request');
  end if;

  -- Address, IP, individual invite, shared invite slots, project slots. Address
  -- and verification share a lock so the daily wrong-attempt quota stays atomic.
  perform pg_advisory_xact_lock(hashtextextended('auth-code:email:' || v_email, 0));
  v_now := clock_timestamp();
  select max(c.created_at), min(c.created_at), count(*) into v_last, v_first, v_count
    from dek.auth_codes c where c.email = v_email and c.created_at > v_now - interval '1 hour';
  if v_last > v_now - interval '60 seconds' then
    return jsonb_build_object('ok', false, 'reason', 'too_soon',
      'retry_after', ceil(extract(epoch from (v_last + interval '60 seconds' - v_now)))::int);
  end if;
  if v_count >= 5 then
    return jsonb_build_object('ok', false, 'reason', 'too_many',
      'retry_after', ceil(extract(epoch from (v_first + interval '1 hour' - v_now)))::int);
  end if;

  v_decoy := not exists (select 1 from auth.users u where lower(u.email) = v_email and u.deleted_at is null
                         and (u.banned_until is null or u.banned_until < v_now));
  if v_decoy and p_invite_code is not null then
    select i.id into v_invite from dek.invites i
     where i.code_sha256 = sha256(convert_to(p_invite_code, 'UTF8'))
       and dek.org_invite_problem(i) is null
       and (i.email is null or lower(i.email) = v_email);
    v_decoy := v_invite is null;
  end if;

  if v_ip is not null then
    perform pg_advisory_xact_lock(hashtextextended('auth-code:ip:' || v_ip, 0));
    v_now := clock_timestamp();
    select min(c.created_at), count(*) into v_first, v_count
      from dek.auth_codes c where c.ip = v_ip and c.created_at > v_now - interval '1 hour';
    if v_count >= 20 then
      return jsonb_build_object('ok', false, 'reason', 'too_many',
        'retry_after', ceil(extract(epoch from (v_first + interval '1 hour' - v_now)))::int);
    end if;
  end if;

  if v_invite is not null then
    perform pg_advisory_xact_lock(hashtextextended('auth-code:invite:' || v_invite::text, 0));
    v_now := clock_timestamp();
    if (select count(*) from dek.auth_codes c
        where c.invite_id = v_invite and c.created_at > v_now - interval '1 hour') >= 10 then
      return jsonb_build_object('ok', false, 'reason', 'busy');
    end if;
    select s.slot into v_invite_slot from dek.auth_code_hour_slots s
      where s.scope = 'invite_total' and s.available_at <= v_now
      order by s.slot limit 1 for update skip locked;
    if not found then
      return jsonb_build_object('ok', false, 'reason', 'busy');
    end if;
  end if;

  select s.slot into v_project_slot from dek.auth_code_hour_slots s
    where s.scope = 'project' and s.available_at <= v_now
    order by s.slot limit 1 for update skip locked;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;

  update dek.auth_code_hour_slots s set available_at = v_now + interval '1 hour'
    where (s.scope = 'project' and s.slot = v_project_slot)
       or (s.scope = 'invite_total' and s.slot = v_invite_slot);
  if not v_decoy then
    v_issuance := gen_random_uuid();
  end if;
  insert into dek.auth_codes (email, code_hash, request_hash, ip, invite_id, decoy, created_at, expires_at, consumed_at, issuance_id)
  values (v_email, p_code_hash, p_request_hash, v_ip, v_invite, v_decoy, v_now,
          v_now + interval '10 minutes', case when v_decoy then v_now end, v_issuance);
  return jsonb_build_object('ok', true, 'mail', not v_decoy, 'issuance_id', v_issuance);
exception when lock_not_available then
  return jsonb_build_object('ok', false, 'reason', 'busy');
end $$;

create or replace function api.svc_auth_code_claim_fallback(p_issuance uuid)
returns boolean language plpgsql security definer set search_path = ''
set lock_timeout = '110ms' set statement_timeout = '180ms' as $$
begin
  update dek.auth_codes c set fallback_claimed = true
   where c.issuance_id = p_issuance and not c.decoy and not c.fallback_claimed
     and c.consumed_at is null and c.expires_at > clock_timestamp();
  return found;
end $$;
revoke all on function api.svc_auth_code_claim_fallback(uuid) from public, anon, authenticated;
grant execute on function api.svc_auth_code_claim_fallback(uuid) to service_role;

create or replace function api.svc_auth_code_verify(p_email text, p_code_hash text, p_request_hash text)
returns jsonb language plpgsql security definer set search_path = ''
set lock_timeout = '110ms' set statement_timeout = '850ms' as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_now timestamptz;
  v_fails int;
  c dek.auth_codes;
begin
  if coalesce(p_request_hash, '') !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('ok', false, 'reason', 'expired');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('auth-code:email:' || v_email, 0));
  v_now := clock_timestamp();
  select * into c from dek.auth_codes x
   where x.email = v_email and x.request_hash = p_request_hash
     and x.created_at > v_now - interval '1 hour'
   for update;
  if not found or c.decoy or c.consumed_at is not null or c.expires_at < v_now then
    return jsonb_build_object('ok', false, 'reason', 'expired');
  end if;
  select coalesce(sum(x.attempts), 0) into v_fails
    from dek.auth_codes x where x.email = v_email and x.created_at > v_now - interval '24 hours';
  if c.attempts >= 3 or v_fails >= 30 then
    return jsonb_build_object('ok', false, 'reason', 'too_many_attempts');
  end if;
  if c.code_hash <> coalesce(p_code_hash, '') then
    update dek.auth_codes set attempts = attempts + 1 where id = c.id;
    return jsonb_build_object('ok', false, 'reason', 'wrong_code', 'attempts_left', 2 - c.attempts);
  end if;
  update dek.auth_codes set consumed_at = v_now where id = c.id;
  return jsonb_build_object('ok', true, 'issuance_id', c.issuance_id,
    'existing', exists (select 1 from auth.users u where lower(u.email) = v_email and u.deleted_at is null));
exception when lock_not_available then
  return jsonb_build_object('ok', false, 'reason', 'busy');
end $$;
