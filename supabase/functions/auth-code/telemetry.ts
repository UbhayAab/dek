type State = 'issued' | 'decoy' | 'accepted' | 'pending' | 'suppressed' | 'failed' | 'verified' | 'refused';

export function record(stage: 'issue' | 'delivery' | 'verify', state: State, started: number, details: {
  issuance?: string;
  path?: 'mailer' | 'ses';
  jobId?: number;
  messageId?: string;
  reason?: string;
  dbMs?: number;
} = {}): void {
  console.log(JSON.stringify({
    event: 'auth_code', stage, state, ms: Math.round(performance.now() - started),
    issuance: details.issuance, path: details.path, job_id: details.jobId,
    message_id: details.messageId, reason: details.reason, db_ms: details.dbMs,
  }));
}
