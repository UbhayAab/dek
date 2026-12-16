declare const EdgeRuntime: { waitUntil(work: Promise<unknown>): void } | undefined;

type EventKind = 'eligible-issued' | 'queued' | 'accepted' | 'queue-ended' | 'code-issue-timeout';
type AuthEvent = { kind: EventKind; id: string; at: number };
type ReadEvent = (signal: AbortSignal) => AuthEvent | undefined | Promise<AuthEvent | undefined>;
export type AuthEvents = {
  emit(kind: EventKind, id: string): void;
  observe(read: ReadEvent): void;
};

const MONITOR_MS = 1500;

async function postEvent(endpoint: string, token: string, read: ReadEvent): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      resolve();
      controller.abort();
    }, MONITOR_MS);
  });
  const send = async () => {
    const event = await read(signal);
    if (!event) return;
    const { kind, id, at } = event;
    const body = JSON.stringify({ kind, id, at });
    for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
      try {
        const response = await fetch(endpoint, {
          method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body, signal, redirect: 'error',
        });
        void response.body?.cancel().catch(() => {});
        if (response.status !== 429 && response.status < 500) return;
      } catch {
        // A transient failure can retry once inside the same deadline.
      }
    }
  };
  try {
    await Promise.race([send(), timeout]);
  } catch {
    // Receipt parsing and reporting are best effort.
  } finally {
    clearTimeout(timer);
  }
}

export function withAuthEvents(
  origin: string | undefined, token: string | undefined,
  handler: (req: Request, events?: AuthEvents) => Promise<Response>,
): (req: Request) => Promise<Response> {
  if (!origin || !token) return handler;
  let endpoint: string;
  try {
    const url = new URL('/auth-event', origin);
    if (url.protocol !== 'https:' || url.username || url.password) return handler;
    endpoint = url.href;
  } catch {
    return handler;
  }

  return req => {
    const pending: ReadEvent[] = [];
    const seen = new Set<string>();
    return handler(req, {
      emit(kind, id) {
        const key = `${kind}:${id}`;
        if (seen.has(key)) return;
        seen.add(key);
        const event = { kind, id, at: Date.now() };
        pending.push(() => event);
      },
      observe(read) { pending.push(read); },
    }).finally(() => {
      if (!pending.length) return;
      const work = new Promise<void>(resolve => setTimeout(resolve, 0))
        .then(() => Promise.all(pending.map(read => postEvent(endpoint, token, read))));
      try {
        if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(work);
      } catch {
        // The deferred work can still run when the runtime cannot retain it.
      }
    });
  };
}

export const receiptId = (value: unknown) =>
  typeof value === 'string' && /^[A-Za-z0-9._+=:@/-]{1,256}$/.test(value) ? value : undefined;

export function mailerTransition(body: Record<string, unknown>, ok: boolean, lookup: boolean) {
  const jobId = typeof body.jobId === 'number' && Number.isSafeInteger(body.jobId) && body.jobId > 0
    ? body.jobId : undefined;
  const receipt = lookup ? body.message_id : body.messageId;
  const messageId = receiptId(receipt);
  let kind: 'queued' | 'accepted' | 'queue-ended' | undefined;
  if (body.state !== 'SUPPRESSED') {
    if (ok && body.status === 'sent' && messageId) kind = 'accepted';
    if (ok && jobId && ['queued', 'in_progress'].includes(String(body.status))) kind = 'queued';
    if (jobId && body.status === 'failed' && body.state === 'FAILED' && receipt === null && (ok || !lookup)) {
      kind = 'queue-ended';
    }
  }
  return { jobId, messageId, kind };
}
