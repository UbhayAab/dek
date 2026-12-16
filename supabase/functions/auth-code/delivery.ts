import { sendSes, type SesConfig } from '../_shared/ses.ts';
import { mailerTransition, receiptId, type AuthEvents } from '../_shared/auth-monitor.ts';

const PRIMARY_MS = 1400;
const RECOVERY_MS = 1500;
const LOOKUP_MS = 250;
const CONTENT_LOST = 'The message carried a secret held only in memory, and this process no longer has it.';

export async function withinBudget<T>(
  deadline: number, limit: number, work: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const ms = Math.floor(Math.min(limit, deadline - performance.now()));
  if (ms <= 0) return undefined;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        resolve(undefined);
        controller.abort();
      }, ms);
    });
    return await Promise.race([work(controller.signal), timeout]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

type DeliveryConfig = { url: string; apiKey: string; ses: SesConfig };
type Issuance = { issuance: string; template: string; email: string; code: string; app: 'Arc' | 'Dek' };
type Receipt = {
  state: 'accepted' | 'pending' | 'failed' | 'suppressed';
  path: 'mailer' | 'ses';
  jobId?: number;
  messageId?: string;
  reason?: 'unknown' | 'rejected' | 'pre_acceptance' | 'policy' | 'provider';
};
type Evidence = Receipt | { state: 'unrecorded' };
type WireReply = Record<string, unknown>;

async function json(response: Response): Promise<WireReply> {
  try {
    const body: unknown = await response.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body as WireReply : {};
  } catch {
    return {};
  }
}

async function mailerEvidence(
  response: Response, lookup: boolean, observe: (kind: 'queued' | 'accepted' | 'queue-ended') => void,
): Promise<Evidence> {
  const body = await json(response);
  const { jobId, messageId, kind } = mailerTransition(body, response.ok, lookup);
  const base = { path: 'mailer' as const, jobId };
  if (lookup && response.status === 404 && body.status === 'unknown') return { state: 'unrecorded' };
  if (body.state === 'SUPPRESSED' || ['suppressed', 'bounced', 'complained'].includes(String(body.status))) {
    return { ...base, state: 'suppressed' };
  }
  if (kind) observe(kind);
  if (kind === 'accepted') return { ...base, state: 'accepted', messageId };
  if (kind === 'queued') return { ...base, state: 'pending' };
  // Mailer creates the job after checking suppression. This terminal state retains
  // the key and zero attempts prove it never reached SES. Other failures can hide
  // an accepted send or describe a policy decision.
  if (lookup && response.ok && body.status === 'failed' && body.state === 'FAILED'
      && jobId && body.attempts === 0 && body.message_id === null && body.error === CONTENT_LOST) {
    return { ...base, state: 'failed', reason: 'pre_acceptance' };
  }
  if (!lookup && (body.status === 'blocked' || response.status === 429)) {
    return { ...base, state: 'failed', reason: 'policy' };
  }
  if ((lookup && response.ok && body.status === 'failed')
      || (!lookup && response.status >= 400 && response.status < 500)) {
    return { ...base, state: 'failed', reason: 'rejected' };
  }
  return { ...base, state: 'pending', reason: 'unknown' };
}

export async function deliverCode(
  config: DeliveryConfig, issue: Issuance, deadline: number,
  claimFallback: (signal: AbortSignal) => Promise<boolean>, events?: AuthEvents,
): Promise<Receipt> {
  const base = `${config.url}/api/v1/transactional`;
  const headers = { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' };
  const fields = { CODE: issue.code, EMAIL: issue.email, FROM_NAME: issue.app };
  const body = JSON.stringify({
    template: issue.template,
    to: issue.email,
    data: issue.app === 'Arc' ? { ...fields, APP_NAME: 'Arc', APP_INITIAL: 'A' } : fields,
    idempotencyKey: issue.issuance,
    sourceRecord: issue.issuance,
  });
  const pending: Receipt = { state: 'pending', path: 'mailer', reason: 'unknown' };
  const evidence = (response: Response, lookup: boolean, signal: AbortSignal) => mailerEvidence(response, lookup, kind => {
    if (!signal.aborted) events?.emit(kind, issue.issuance);
  });
  const post = (signal: AbortSignal) => fetch(`${base}/send`, { method: 'POST', headers, body, signal, redirect: 'error' })
    .then(response => evidence(response, false, signal));
  const lookup = (signal: AbortSignal) => fetch(
    `${base}/status?idempotencyKey=${encodeURIComponent(issue.issuance)}`, { headers, signal, redirect: 'error' },
  ).then(response => evidence(response, true, signal));
  const first = await withinBudget(deadline, PRIMARY_MS, post);
  let result: Receipt = first && first.state !== 'unrecorded' ? first : pending;
  if (result.reason === 'policy' || (result.state !== 'pending' && !(result.state === 'failed' && result.jobId))) {
    return result;
  }

  const recoverBy = Math.min(deadline, performance.now() + RECOVERY_MS);
  const status = await withinBudget(recoverBy, LOOKUP_MS, lookup);
  if (status?.state === 'unrecorded' && result.state === 'pending' && !result.jobId) {
    // A missing status row is only a snapshot. Reuse the Mailer key so a late
    // commit from the first POST and the retry still share one Mailer job.
    const retry = await withinBudget(recoverBy, 650, post);
    if (retry && retry.state !== 'unrecorded') result = retry;
    if (result.state === 'pending' || (result.state === 'failed' && result.jobId && result.reason !== 'policy')) {
      const checked = await withinBudget(recoverBy, LOOKUP_MS, lookup);
      if (checked && checked.state !== 'unrecorded' && checked.reason !== 'unknown') result = checked;
    }
  } else if (status && status.state !== 'unrecorded' && status.reason !== 'unknown') {
    result = status;
  }

  if (result.reason !== 'pre_acceptance' || !config.ses.accessKeyId || !config.ses.secretAccessKey
      || !config.ses.configurationSet) return result;
  if (!await withinBudget(recoverBy, 200, claimFallback)) return result;
  const direct = await withinBudget(recoverBy, RECOVERY_MS, async signal => {
    const response = await sendSes(config.ses, fields, signal, issue.app);
    const body = await json(response);
    const messageId = receiptId(body.MessageId);
    if (response.ok && messageId) return { state: 'accepted', path: 'ses', messageId, jobId: result.jobId } as const;
    if (response.ok || response.status >= 500) return { state: 'pending', path: 'ses', reason: 'unknown', jobId: result.jobId } as const;
    return { state: 'failed', path: 'ses', reason: 'provider', jobId: result.jobId } as const;
  });
  return direct ?? { state: 'pending', path: 'ses', reason: 'unknown', jobId: result.jobId };
}
