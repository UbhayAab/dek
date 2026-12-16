import { renderCode, type CodeFields } from './auth-code-template.ts';

export type SesConfig = {
  accessKeyId: string;
  secretAccessKey: string;
  configurationSet?: string;
};

const REGION = 'ap-south-1';
const HOST = `email.${REGION}.amazonaws.com`;
const PATH = '/v2/email/outbound-emails';
const enc = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(value)));
}

async function hmac(key: BufferSource, value: string): Promise<ArrayBuffer> {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', imported, enc.encode(value));
}

export async function sendSes(config: SesConfig, fields: CodeFields, signal: AbortSignal, app: 'Arc' | 'Dek' = 'Dek'): Promise<Response> {
  const message = renderCode(fields, app);
  const content = (Data: string) => ({ Data, Charset: 'UTF-8' });
  const body = JSON.stringify({
    FromEmailAddress: app === 'Arc' ? 'Arc <no-reply@auth.jarurat.care>' : 'no-reply@auth.jarurat.care',
    Destination: { ToAddresses: [fields.EMAIL.toLowerCase()] },
    Content: { Simple: {
      Subject: content(message.subject),
      Body: { Html: content(message.html), Text: content(message.text) },
    } },
    ConfigurationSetName: config.configurationSet || undefined,
  });

  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${REGION}/ses/aws4_request`;
  const payloadHash = await sha256(body);
  const headers = {
    'content-type': 'application/json',
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  // Fetch writes Host from the URL. Include that value in the canonical headers.
  const signed = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const canonicalHeaders = `content-type:application/json\nhost:${HOST}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const canonical = ['POST', PATH, '', canonicalHeaders, signed, payloadHash].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256(canonical)].join('\n');
  const dateKey = await hmac(enc.encode(`AWS4${config.secretAccessKey}`), date);
  const regionKey = await hmac(dateKey, REGION);
  const serviceKey = await hmac(regionKey, 'ses');
  const signingKey = await hmac(serviceKey, 'aws4_request');
  const signature = hex(await hmac(signingKey, stringToSign));

  signal.throwIfAborted();
  return fetch(`https://${HOST}${PATH}`, {
    method: 'POST',
    headers: {
      ...headers,
      Authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
    },
    body,
    redirect: 'error',
    signal,
  });
}
