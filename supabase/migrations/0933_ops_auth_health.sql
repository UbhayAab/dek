begin;

-- Arc + Dek project only. The scheduled job is inert until the named Vault secrets exist.
create extension if not exists pg_cron;
create extension if not exists pg_net;

create schema if not exists ops_auth;
revoke all on schema ops_auth from public, anon, authenticated, service_role;

create function ops_auth.snapshot(critical_jobs text[])
returns jsonb
language sql stable
set search_path = ''
as $$
  select jsonb_build_object(
    'at', floor(extract(epoch from statement_timestamp()) * 1000)::bigint,
    'startupTimeouts', (
      select count(*)
      from cron.job_run_details r
      join cron.job j on j.jobid = r.jobid
      where j.jobname = any(critical_jobs)
        and r.end_time > statement_timestamp() - interval '15 minutes'
        and r.status = 'failed'
        and r.return_message ~* '(startup.*(timeout|timed out)|(timeout|timed out).*startup)'
    ),
    'missingAccounts', (
      select count(*)
      from arc.person p
      where p.status = 'active'
        and p.dashboard_removed_at is null
        and dek.auth_email_ok(p.email)
        and exists (
          select 1 from arc.directory_request214 receipt
          where receipt.org_id = p.org_id and receipt.person_id = p.id
            and receipt.result @> '{"account_provisioned":false,"directory_visible_at_commit":true}'
        )
        and exists (
          select 1 from arc.membership m
          join arc.role r on r.org_id = m.org_id and r.id = m.role_id
          where m.org_id = p.org_id and m.person_id = p.id and m.status = 'active'
            and r.archived_at is null
            and m.starts_on <= arc.org_today(p.org_id)
            and (m.ends_on is null or m.ends_on >= arc.org_today(p.org_id))
        )
        and not exists (
          select 1 from auth.users u where u.id = p.user_id and lower(u.email) = p.email
            and u.deleted_at is null
            and (u.email_confirmed_at is not null or u.banned_until > statement_timestamp())
        )
    )
  );
$$;

create function ops_auth.publish_snapshot() returns void
language plpgsql
set search_path = ''
as $$
declare
  monitor_origin text;
  snapshot_token text;
  critical_jobs text[];
begin
  select decrypted_secret into monitor_origin from vault.decrypted_secrets where name = 'ops_auth_monitor_origin';
  select decrypted_secret into snapshot_token from vault.decrypted_secrets where name = 'ops_auth_snapshot_token';
  select regexp_split_to_array(decrypted_secret, '\s*,\s*') into critical_jobs
    from vault.decrypted_secrets where name = 'ops_auth_critical_cron_jobs';
  if monitor_origin is null or snapshot_token is null or critical_jobs is null then return; end if;
  if monitor_origin !~ '^https://[a-zA-Z0-9.-]+$' or snapshot_token = ''
    or exists (select 1 from unnest(critical_jobs) as names(name) where name = '')
    or exists (
      select 1 from unnest(critical_jobs) as names(name)
      where not exists (select 1 from cron.job where jobname = names.name and active)
    ) then
    raise exception 'Invalid cloud login monitor configuration';
  end if;

  perform net.http_post(
    url := monitor_origin || '/snapshot',
    body := ops_auth.snapshot(critical_jobs),
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || snapshot_token),
    timeout_milliseconds := 5000
  );
end;
$$;

revoke all on function ops_auth.snapshot(text[]), ops_auth.publish_snapshot()
  from public, anon, authenticated, service_role;

select cron.schedule('ops-auth-health', '* * * * *',
  'set statement_timeout = ''5s''; select ops_auth.publish_snapshot()');

commit;
