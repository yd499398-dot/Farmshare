# FarmShare

Farmer-to-farmer equipment rental marketplace: Vite + React (Vercel) · Express API (Render) · MongoDB Atlas · email codes via Brevo · Google sign-in via Firebase.

## Run locally
1. `cp .env.example .env` and fill in `MONGODB_URI`, `JWT_SECRET` (32+ chars), `BREVO_API_KEY`, `EMAIL_FROM`.
2. `npm install`
3. `npm run dev` (API on :10000) and, in another terminal, `VITE_API_URL=http://localhost:10000 npx vite`.
4. `npm run typecheck` / `npm run build:client` / `npm run build:server`

## Deploy
- **Render (API):** `render.yaml` is included. Set `MONGODB_URI`, `CORS_ORIGINS` (your exact Vercel URL), `BREVO_API_KEY`, `EMAIL_FROM`, `ADMIN_EMAILS`. `JWT_SECRET` is auto-generated.
- **Vercel (site):** set `VITE_API_URL` to the Render URL. `vercel.json` adds the security headers (CSP, HSTS, anti-clickjacking). If you use a custom API domain, add it to `connect-src` in `vercel.json`.

## Security design
- No secrets in code; the API refuses to start without a strong `JWT_SECRET`.
- Email codes are hashed, expire in 10 min, allow 5 attempts, and produce a **single-use proof token** that registration and password reset require.
- Google sign-in: the server verifies the Firebase ID token (signature, audience, issuer, verified email).
- Every write is checked against the signed-in user (ownership) with strict field whitelists; prices/dates are computed and validated on the server.
- Rate limits (global, login, code-sending, code-checking, writes), 15-minute account lockout, tokens revoked on password change/reset.
- CORS allow-list, no cookies (no CSRF), 20 KB body limit, `$`-operator payloads rejected, no PII in logs.
- Owner phone/address are shown only to signed-in users; e-mail addresses are never exposed.

## Checklist for you (cannot be done in code)
1. **Rotate** every secret that was ever committed or shared: MongoDB user password, Brevo key, Gmail app password, JWT secret. Check git history (`git log -p -S"mongodb+srv"`, or run `gitleaks`).
2. MongoDB Atlas: least-privilege DB user, enable backups, restrict Network Access if your plan allows.
3. Google Cloud Console → Credentials: restrict the Firebase web API key to your site's domains; Firebase → Authentication → Authorized domains: list only your domains.
4. Turn on 2FA for GitHub, Render, Vercel, Atlas, Google and Brevo accounts.
5. Run `npm audit --omit=dev` regularly and keep dependencies updated.
