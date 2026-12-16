# Releases

## SES fallback for `auth-email`

Use a private env file outside the checkout containing `SES_AWS_ACCESS_KEY_ID` and `SES_AWS_SECRET_ACCESS_KEY`. Include `SES_AUTH_CONFIGURATION_SET` when using an SES configuration set. The credentials need `ses:SendEmail` permission for `no-reply@auth.jarurat.care` in `ap-south-1`.

Run from the repository root in PowerShell.

```powershell
$sesAuthEnv = Read-Host 'Absolute path to the private SES secrets env file'
npx supabase secrets set --project-ref nxljuctnauhgzekvmftp --env-file $sesAuthEnv --yes
if ($LASTEXITCODE -ne 0) { throw 'Setting auth-email SES secrets failed.' }
npx supabase functions deploy auth-email --project-ref nxljuctnauhgzekvmftp --no-verify-jwt --yes
```

The deployment flag matches `tools/deploy-fn.mjs` and the hook's Standard Webhooks signature verification. The Mailer renders the existing `dek-otp` template, and SES renders the checked-in copy of its content. If production overrides `MAIL_TEMPLATE` or edits `dek-otp`, verify the two renders match before releasing.

The hook delivers signed email-change codes. App sign-in codes use `auth-code`.
