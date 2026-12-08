<div align="center">

<img src="public/pwa-192.png" width="96" alt="FarmShare logo" />

# FarmShare

**Rent farm equipment from farmers near you - or earn from the machinery you own.**

[![Download for Android](https://img.shields.io/badge/Download-Android%20APK-15803d?style=for-the-badge&logo=android&logoColor=white)](https://github.com/YOUR_GITHUB_USERNAME/farmshare/releases/latest/download/FarmShare.apk)
[![Latest release](https://img.shields.io/github/v/release/YOUR_GITHUB_USERNAME/farmshare?style=for-the-badge&color=166534)](https://github.com/YOUR_GITHUB_USERNAME/farmshare/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/YOUR_GITHUB_USERNAME/farmshare/ci.yml?style=for-the-badge&label=checks)](https://github.com/YOUR_GITHUB_USERNAME/farmshare/actions)

</div>

## Get the app

| Where | How |
|---|---|
| **Android (APK)** | [**Download FarmShare.apk**](https://github.com/YOUR_GITHUB_USERNAME/farmshare/releases/latest/download/FarmShare.apk) -> open it on your phone -> *Install* (allow "install unknown apps" for your browser/Files app if asked). |
| **Windows / Mac / Linux** | Open the website in Chrome or Edge -> click the **Install** icon in the address bar. It opens in its own window like a normal app. |
| **iPhone / iPad** | Open the website in Safari -> **Share** -> **Add to Home Screen**. |
| **All releases** | [github.com/YOUR_GITHUB_USERNAME/farmshare/releases](https://github.com/YOUR_GITHUB_USERNAME/farmshare/releases) |

Every APK has a checksum in `SHA256SUMS.txt` on the release page so you can verify your download.

## What's inside

Vite + React website/PWA (Vercel) · Express API (Render) · MongoDB Atlas · email codes via Brevo · Google sign-in via Firebase · Android app via Capacitor.

## Run locally
1. `cp .env.example .env` and fill in `MONGODB_URI`, `JWT_SECRET` (32+ chars), `BREVO_API_KEY`, `EMAIL_FROM`.
2. `npm install`
3. `npm run dev` (API on :10000) and in another terminal `VITE_API_URL=http://localhost:10000 npx vite`
4. Checks: `npm run typecheck`, `npm run lint`, `npm run build:client`, `npm run build:server`

## Deploy
- **API on Render:** `render.yaml` is included. Set `MONGODB_URI`, `CORS_ORIGINS` (your exact website URL), `BREVO_API_KEY`, `EMAIL_FROM`, `ADMIN_EMAILS`. `JWT_SECRET` is generated for you.
- **Website on Vercel:** set `VITE_API_URL` to the Render URL. `vercel.json` adds the security headers. If your API uses a custom domain, add it to `connect-src` in `vercel.json`.

## Publishing the Android app (GitHub Releases)
The workflow `.github/workflows/release.yml` builds the APK and attaches it to a release whenever you push a version tag.

1. In the repo: **Settings -> Secrets and variables -> Actions -> Variables -> New repository variable**: `VITE_API_URL` = your Render API URL.
2. Release: `git tag v1.0.1 && git push origin v1.0.1`  (or run `bash scripts/publish.sh` the first time).
3. After ~5-8 minutes the APK is at `https://github.com/YOUR_GITHUB_USERNAME/farmshare/releases/latest/download/FarmShare.apk` - the link in this README never changes.

**Release signing (recommended once, so phones can update over older installs):**
```bash
keytool -genkeypair -v -keystore farmshare.jks -alias farmshare -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 farmshare.jks > keystore.b64        # macOS: base64 -i farmshare.jks -o keystore.b64
```
Add these repository **secrets**: `ANDROID_KEYSTORE_BASE64` (contents of keystore.b64), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`farmshare`), `ANDROID_KEY_PASSWORD`. Keep `farmshare.jks` somewhere safe and **never commit it** - losing it means users must uninstall before updating. Without these secrets the workflow still builds an installable (debug-signed) APK.

Open the Android project locally: `npm run cap:sync && npm run android:open` (needs Android Studio).

Notes for the Android app: Google sign-in is hidden there (it needs a browser pop-up) - email sign-in is used; PDF receipts open the phone's share sheet so you can save them to Files or send them on WhatsApp.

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
