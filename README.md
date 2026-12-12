<div align="center">

<img src="public/pwa-192.png" width="96" alt="FarmShare logo" />

# FarmShare

**Rent farm equipment from farmers near you - or earn from the machinery you own.**

[![Download for Android](https://img.shields.io/badge/Download-Android%20APK-15803d?style=for-the-badge&logo=android&logoColor=white)](https://github.com/yd499398-dot/Farmshare/raw/main/public/FarmShare.apk)
[![CI](https://img.shields.io/github/actions/workflow/status/yd499398-dot/Farmshare/ci.yml?style=for-the-badge&label=checks)](https://github.com/yd499398-dot/Farmshare/actions)


### 📲 [**Download the Android app (FarmShare.apk)**](https://github.com/yd499398-dot/Farmshare/raw/main/public/FarmShare.apk)

Tap the link on your phone → open the downloaded file → **Install**.
*(Android may ask you to allow "Install unknown apps" for your browser - that is normal for apps installed outside the Play Store.)*

</div>

## Get the app

| Where | How |
|---|---|
| **Android (APK)** | [**Download FarmShare.apk**](https://github.com/yd499398-dot/Farmshare/raw/main/public/FarmShare.apk) -> open it on your phone -> *Install* (allow "install unknown apps" for your browser/Files app if asked). |
| **Windows / Mac / Linux** | Open the website in Chrome or Edge -> click the **Install** icon in the address bar. It opens in its own window like a normal app. |
| **iPhone / iPad** | Open the website in Safari -> **Share** -> **Add to Home Screen**. |

Verify your download (SHA-256): `975329ebc3f3ab2bd350beb413a97a7233a2eaadd83d2f07195c4919add444e0` - the same file is also served by the website at `/FarmShare.apk`.

## What's inside

Vite + React website/PWA (Vercel) · Express API (Render) · MongoDB Atlas · email codes via Brevo · Google sign-in via Firebase · Android app (APK) included in `public/FarmShare.apk`.

## Run locally
1. `cp .env.example .env` and fill in `MONGODB_URI`, `JWT_SECRET` (32+ chars), `BREVO_API_KEY`, `EMAIL_FROM`.
2. `npm install`
3. `npm run dev` (API on :10000) and in another terminal `VITE_API_URL=http://localhost:10000 npx vite`
4. Checks: `npm run typecheck`, `npm run lint`, `npm run build:client`, `npm run build:server`

## Deploy
- **API on Render:** `render.yaml` is included. Set `MONGODB_URI`, `CORS_ORIGINS` (your exact website URL), `BREVO_API_KEY`, `EMAIL_FROM`, `ADMIN_EMAILS`. `JWT_SECRET` is generated for you.
- **Website on Vercel:** set `VITE_API_URL` to the Render URL. `vercel.json` adds the security headers. If your API uses a custom domain, add it to `connect-src` in `vercel.json`.

## Security design
- No secrets in code; the API refuses to start without a strong `JWT_SECRET`.
- Email codes are hashed, expire in 10 min, allow 5 attempts and produce a **single-use proof token** that registration and password reset require.
- Google sign-in: the server verifies the Firebase ID token (signature, audience, issuer, verified email).
- Every write is checked against the signed-in user; prices/dates are computed and validated on the server.
- Rate limits (global, login, code-sending, code-checking, writes), 15-minute account lockout, tokens revoked on password change/reset.
- CORS allow-list, no cookies (no CSRF), 20 KB body limit, `$`-operator payloads rejected, no PII in logs.
- Owner phone/address are shown only to signed-in users; email addresses are never exposed.
- Android app: backups disabled, HTTPS only. Dependabot keeps dependencies current; see [SECURITY.md](SECURITY.md).

## Your checklist (cannot be done in code)
1. **Rotate** every secret that was ever committed or shared: MongoDB password, Brevo key, Gmail app password, JWT secret. Check history with `git log -p -S"mongodb+srv"` or run `gitleaks`.
2. MongoDB Atlas: least-privilege DB user, backups on.
3. Google Cloud -> Credentials: restrict the Firebase web API key to your domains; Firebase -> Authentication -> Authorized domains: only your domains.
4. 2-factor authentication on GitHub, Render, Vercel, Atlas, Google and Brevo.
