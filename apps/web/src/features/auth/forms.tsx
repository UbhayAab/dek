// The sign-in flow pieces, shared by the sign-in screen and the invite landing.
// Real <form>s with autocomplete attributes so password managers work; every
// primary action shows loading, validation and failure; nothing says "done" before
// the server confirmed.
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { humanError } from '../../api/errors';
import { actions } from '../../store';
import { CODE_LENGTH, CodeError, isMailProblem } from '../../sync/auth';
import { Banner, Button, TextField } from '../../ui/kit';
import { GoogleSignIn } from './GoogleSignIn';

const RESEND_SECONDS = 60;
const REQUEST_ACCEPTED = 'If this email has access, your code will arrive shortly. Check your inbox and spam folder.';
const STILL_WAITING = 'Still waiting? Check your email address or use another sign-in method. If your organisation recently added you, ask your administrator to check your sign-in access.';

function useCountdown(initialSeconds: number) {
  const [until, setUntil] = useState(() => Date.now() + initialSeconds * 1000);
  const [now, setNow] = useState(Date.now);
  const remaining = Math.max(0, Math.ceil((until - now) / 1000));
  const running = remaining > 0;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [running]);
  const start = (seconds: number) => {
    const now = Date.now();
    setNow(now);
    setUntil(now + Math.max(0, seconds) * 1000);
  };
  return { remaining, start, active: () => until > Date.now() };
}

export type CodePurpose = 'signin' | 'reset';

type Step =
  | { name: 'password' }
  | { name: 'code-request'; purpose: CodePurpose }
  | { name: 'code-verify'; purpose: CodePurpose; email: string };

export interface SignInFlowProps {
  heading?: string;
  lead?: string;
  onSignedIn?: () => void;
  // The invite being accepted: lets a person without an account get a code.
  inviteCode?: string;
}

// Password first (it always works); email codes as the second way in, and the
// route to "forgot password".
export function SignInFlow({ heading = 'Sign in to Dek', lead, onSignedIn, inviteCode }: SignInFlowProps) {
  const [step, setStep] = useState<Step>({ name: 'password' });
  const [email, setEmail] = useState('');

  if (step.name === 'password') {
    return (
      <>
      <GoogleSignIn />
      <div className="dk-auth__or" aria-hidden="true">or</div>
      <PasswordForm
        heading={heading}
        lead={lead}
        email={email}
        onEmail={setEmail}
        onSignedIn={onSignedIn}
        onCode={() => setStep({ name: 'code-request', purpose: 'signin' })}
        onForgot={() => setStep({ name: 'code-request', purpose: 'reset' })}
      />
      </>
    );
  }
  if (step.name === 'code-request') {
    return (
      <CodeRequestForm
        purpose={step.purpose}
        email={email}
        inviteCode={inviteCode}
        onEmail={setEmail}
        onSent={(e) => setStep({ name: 'code-verify', purpose: step.purpose, email: e })}
        onBack={() => setStep({ name: 'password' })}
      />
    );
  }
  return (
    <CodeVerifyForm
      purpose={step.purpose}
      email={step.email}
      inviteCode={inviteCode}
      onVerified={onSignedIn}
      onChangeEmail={() => setStep({ name: 'code-request', purpose: step.purpose })}
      onUsePassword={() => setStep({ name: 'password' })}
    />
  );
}

// ---------------------------------------------------------------- password

interface PasswordFormProps {
  heading: string;
  lead?: string;
  email: string;
  onEmail: (v: string) => void;
  onSignedIn?: () => void;
  onCode: () => void;
  onForgot: () => void;
}

function PasswordForm({ heading, lead, email, onEmail, onSignedIn, onCode, onForgot }: PasswordFormProps) {
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ email?: string; password?: string }>({});
  const passwordId = useId();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next: { email?: string; password?: string } = {};
    if (!email.trim()) next.email = 'Enter your email address.';
    if (!password) next.password = 'Enter your password.';
    setFieldError(next);
    if (next.email || next.password) return;
    setBusy(true);
    setError(null);
    try {
      await actions.signInWithPassword(email, password);
      onSignedIn?.();
    } catch (err) {
      setError(humanError(err));
      setBusy(false);
    }
  };

  // Enter in the email field moves to the password field (LESSONS "Auth").
  const onEmailKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing && !password) {
      e.preventDefault();
      document.getElementById(passwordId)?.focus();
    }
  };

  return (
    <form className="dk-auth__form" onSubmit={submit} noValidate aria-describedby={error ? 'dk-auth-err' : undefined}>
      <h1 className="dk-auth__title">{heading}</h1>
      {lead ? <p className="dk-auth__lead">{lead}</p> : null}
      <TextField
        label="Email"
        type="email"
        name="email"
        autoComplete="username"
        inputMode="email"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={email}
        onChange={(e) => onEmail(e.target.value)}
        onKeyDown={onEmailKey}
        error={fieldError.email ?? null}
        disabled={busy}
      />
      <TextField
        id={passwordId}
        label="Password"
        type={show ? 'text' : 'password'}
        name="password"
        autoComplete="current-password"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={fieldError.password ?? null}
        disabled={busy}
      />
      <label className="dk-auth__check">
        <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
        Show password
      </label>
      {error ? <div id="dk-auth-err"><Banner tone="danger">{error}</Banner></div> : null}
      <Button type="submit" variant="primary" size="lg" block loading={busy}>Sign in</Button>
      <button type="button" className="dk-auth__link" onClick={onForgot} disabled={busy}>Forgot password?</button>
      <div className="dk-auth__or" aria-hidden="true">or</div>
      <Button variant="secondary" size="lg" block onClick={onCode} disabled={busy}>Email me a sign-in code</Button>
    </form>
  );
}

// ---------------------------------------------------------------- code request

interface CodeRequestFormProps {
  purpose: CodePurpose;
  email: string;
  inviteCode?: string;
  onEmail: (v: string) => void;
  onSent: (email: string) => void;
  onBack: () => void;
}

function CodeRequestForm({ purpose, email, inviteCode, onEmail, onSent, onBack }: CodeRequestFormProps) {
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [mailDown, setMailDown] = useState(false);
  const retry = useCountdown(0);
  const [limitedEmail, setLimitedEmail] = useState('');
  const limited = email.trim().toLowerCase() === limitedEmail;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting.current || (limited && retry.active())) return;
    if (!email.trim()) {
      setError('Enter your email address.');
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    setMailDown(false);
    try {
      await actions.sendEmailCode(email, { purpose, inviteCode: inviteCode ?? null });
      onSent(email.trim());
    } catch (err) {
      if (err instanceof CodeError && err.status === 429) {
        setLimitedEmail(email.trim().toLowerCase());
        retry.start(err.retryAfter ?? RESEND_SECONDS);
      } else {
        setError(humanError(err));
        setMailDown(isMailProblem(err));
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <form className="dk-auth__form" onSubmit={submit} noValidate>
      <h1 className="dk-auth__title">{purpose === 'reset' ? 'Reset your password' : 'Sign in with a code'}</h1>
      <p className="dk-auth__lead">
        {purpose === 'reset'
          ? `We will email you a ${CODE_LENGTH}-digit code. After you enter it you can choose a new password.`
          : inviteCode
            ? `We will email you a ${CODE_LENGTH}-digit code. New to Dek? This also creates your account.`
            : `We will email a ${CODE_LENGTH}-digit sign-in code to your Dek address.`}
      </p>
      <TextField
        label="Email"
        type="email"
        name="email"
        autoComplete="username"
        inputMode="email"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={email}
        onChange={(e) => onEmail(e.target.value)}
        disabled={busy}
      />
      {error ? (
        <Banner tone={mailDown ? 'warning' : 'danger'} action={mailDown ? <Button size="sm" variant="ghost" onClick={onBack}>Use password</Button> : undefined}>
          {error}
        </Banner>
      ) : null}
      {limited && retry.remaining > 0 ? (
        <Banner tone="warning">You can request another code in {retry.remaining} seconds.</Banner>
      ) : null}
      <Button type="submit" variant="primary" size="lg" block loading={busy} disabled={limited && retry.remaining > 0}>Send code</Button>
      <button type="button" className="dk-auth__link" onClick={onBack} disabled={busy}>Back to password sign-in</button>
    </form>
  );
}

// ---------------------------------------------------------------- code verify

interface CodeVerifyFormProps {
  purpose: CodePurpose;
  email: string;
  inviteCode?: string;
  onVerified?: () => void;
  onChangeEmail: () => void;
  onUsePassword: () => void;
}

function CodeVerifyForm({ purpose, email, inviteCode, onVerified, onChangeEmail, onUsePassword }: CodeVerifyFormProps) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<'verify' | 'resend' | null>(null);
  const submitting = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const resendDelay = useCountdown(RESEND_SECONDS);
  const waiting = useCountdown(30);
  const tried = useRef<string | null>(null);
  const codeId = useId();

  useEffect(() => {
    document.getElementById(codeId)?.focus();
  }, [codeId]);

  const verify = useCallback(async (value: string) => {
    if (submitting.current || value.length !== CODE_LENGTH || tried.current === value) return;
    submitting.current = true;
    tried.current = value;
    setBusy('verify');
    setError(null);
    try {
      await actions.verifyEmailCode(email, value);
      onVerified?.();
    } catch (err) {
      // Only a wrong code is final for this value: after a network blip, a server error
      // or a rate limit the same code must be submittable again.
      if (!(err instanceof CodeError && err.reason === 'wrong_code')) tried.current = null;
      const tries = err instanceof CodeError && err.reason === 'wrong_code' ? err.attemptsLeft : null;
      setError(tries !== null && tries >= 0
        ? `${humanError(err)} ${tries === 0 ? 'That was the last try: ask for a new code.' : `${tries} ${tries === 1 ? 'try' : 'tries'} left.`}`
        : humanError(err));
    } finally {
      submitting.current = false;
      setBusy(null);
    }
  }, [email, onVerified]);

  const resend = async () => {
    if (resendDelay.active() || submitting.current) return;
    submitting.current = true;
    setBusy('resend');
    setError(null);
    try {
      await actions.sendEmailCode(email, { purpose, inviteCode: inviteCode ?? null });
      resendDelay.start(RESEND_SECONDS);
      waiting.start(30);
      tried.current = null;
      setCode('');
    } catch (err) {
      if (err instanceof CodeError && err.status === 429) resendDelay.start(err.retryAfter ?? RESEND_SECONDS);
      else setError(humanError(err));
    } finally {
      submitting.current = false;
      setBusy(null);
    }
  };

  return (
    <form className="dk-auth__form" onSubmit={(e) => { e.preventDefault(); void verify(code); }} noValidate>
      <h1 className="dk-auth__title">Check your email</h1>
      <p className="dk-auth__lead">{REQUEST_ACCEPTED}</p>
      <TextField
        id={codeId}
        label={`${CODE_LENGTH}-digit code`}
        name="code"
        className="dk-auth__code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        maxLength={CODE_LENGTH}
        value={code}
        disabled={busy !== null}
        onChange={(e) => {
          const v = e.target.value.replace(/\D/g, '').slice(0, CODE_LENGTH);
          setCode(v);
          if (v.length === CODE_LENGTH) void verify(v);   // auto-verify on the last digit
        }}
      />
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {waiting.remaining === 0 ? <p className="dk-auth__lead" role="status">{STILL_WAITING}</p> : null}
      <Button type="submit" variant="primary" size="lg" block loading={busy === 'verify'} disabled={busy !== null || code.length !== CODE_LENGTH}>
        {purpose === 'reset' ? 'Verify and choose a password' : 'Verify and sign in'}
      </Button>
      <div className="dk-auth__row">
        <button type="button" className="dk-auth__link" onClick={() => void resend()} disabled={resendDelay.remaining > 0 || busy !== null} aria-live="polite">
          {busy === 'resend' ? 'Sending code' : resendDelay.remaining > 0 ? `Resend code in ${resendDelay.remaining} s` : 'Resend code'}
        </button>
        <button type="button" className="dk-auth__link" onClick={onChangeEmail} disabled={busy !== null}>Use a different email</button>
      </div>
      <button type="button" className="dk-auth__link" onClick={onUsePassword} disabled={busy !== null}>Sign in with a password instead</button>
    </form>
  );
}

// ---------------------------------------------------------------- set password

export function SetPasswordForm({ mode, email }: { mode: 'password' | 'reset'; email: string | null }) {
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (password.trim().length < 8) {
      setError('Use at least 8 characters.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await actions.setPassword(password);
    } catch (err) {
      setError(humanError(err));
      setBusy(false);
    }
  };

  return (
    <form className="dk-auth__form" onSubmit={submit} noValidate>
      <h1 className="dk-auth__title">{mode === 'reset' ? 'Choose a new password' : 'Set a password'}</h1>
      <p className="dk-auth__lead">
        {mode === 'reset'
          ? 'You are signed in. Choose the password you will use next time.'
          : 'You are signed in. A password lets you sign in next time without waiting for an email.'}
      </p>
      {/* Password managers file the new password against this username. */}
      <TextField label="Email" type="email" name="username" autoComplete="username" value={email ?? ''} readOnly className="dk-auth__readonly" />
      <TextField
        label="New password"
        type={show ? 'text' : 'password'}
        name="new-password"
        autoComplete="new-password"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        minLength={8}
        hint="At least 8 characters."
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        disabled={busy}
      />
      <label className="dk-auth__check">
        <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
        Show password
      </label>
      {error ? <Banner tone="danger">{error}</Banner> : null}
      <Button type="submit" variant="primary" size="lg" block loading={busy}>Save password</Button>
      <Button variant="ghost" block onClick={() => actions.skipSetup()} disabled={busy}>
        {mode === 'reset' ? 'Not now' : 'Skip for now'}
      </Button>
    </form>
  );
}
