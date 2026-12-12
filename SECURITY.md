# Security policy

If you find a security problem in FarmShare, please **do not open a public issue**.
Use GitHub's *Security → Report a vulnerability* (private advisory) on this repository, or email the maintainer.
We aim to reply within 72 hours.

Never commit secrets (`.env`, keystores, API keys). The repository `.gitignore` blocks the common ones; if a secret is ever committed, rotate it immediately - deleting the file is not enough.
