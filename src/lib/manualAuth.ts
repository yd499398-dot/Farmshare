import { apiFetch } from './api';

export interface ManualUserProfile {
  uid: string;
  displayName: string;
  email: string;
  phone?: string;
  address?: string;
  photoURL?: string;
  role?: 'customer' | 'owner' | 'admin';
  createdAt: string;
}

const SESSION_KEY = 'farmshare_authenticated_user';
const TOKEN_KEY = 'farmshare_access_token';

const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/;

/** Accounts are email based (the verification code is e-mailed). */
export function normalizeIdentifier(input: string): { normalizedEmail: string; displayNameSuggestion: string } {
  const raw = (input || '').trim().toLowerCase();
  if (!EMAIL_RE.test(raw) || raw.length > 254) throw new Error('Please enter a valid email address.');
  return { normalizedEmail: raw, displayNameSuggestion: raw.split('@')[0] };
}

export interface PasswordValidationResult {
  isValid: boolean; hasUpper: boolean; hasLower: boolean; hasNumber: boolean; hasSpecial: boolean; hasMinLength: boolean; score: number; errors: string[];
}

export function validateStrongPassword(password: string): PasswordValidationResult {
  const pwd = password || '';
  const hasUpper = /[A-Z]/.test(pwd), hasLower = /[a-z]/.test(pwd), hasNumber = /[0-9]/.test(pwd), hasSpecial = /[^A-Za-z0-9]/.test(pwd), hasMinLength = pwd.length >= 8;
  const errors: string[] = [];
  if (!hasUpper) errors.push('At least one uppercase letter (A-Z)');
  if (!hasLower) errors.push('At least one lowercase letter (a-z)');
  if (!hasNumber) errors.push('At least one number (0-9)');
  if (!hasSpecial) errors.push('At least one special character (!@#$%^&*...)');
  if (!hasMinLength) errors.push('At least 8 characters');
  return { isValid: errors.length === 0, hasUpper, hasLower, hasNumber, hasSpecial, hasMinLength, score: [hasUpper, hasLower, hasNumber, hasSpecial, hasMinLength].filter(Boolean).length, errors };
}

// ---- Session storage -------------------------------------------------------
// The profile is only a UI cache. The server re-checks the signed token on every request.
export function getSavedSession(): ManualUserProfile | null {
  try {
    if (!localStorage.getItem(TOKEN_KEY)) return null; // a profile without a token is not a session
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
export function saveSession(user: ManualUserProfile, token?: string): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(user));
    if (token) localStorage.setItem(TOKEN_KEY, token);
  } catch { /* storage unavailable (private mode) */ }
}
export function clearSession(): void {
  try { localStorage.removeItem(SESSION_KEY); localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

// ---- API -------------------------------------------------------------------
export async function checkUserExists(email: string): Promise<boolean> {
  const { normalizedEmail } = normalizeIdentifier(email);
  const data = await apiFetch<{ exists: boolean }>(`/api/auth/check-user?email=${encodeURIComponent(normalizedEmail)}`);
  return !!data.exists;
}

export async function requestVerificationCode(email: string, name?: string, purpose: 'signup' | 'reset' = 'signup') {
  const { normalizedEmail } = normalizeIdentifier(email);
  return apiFetch<{ success: boolean; message: string }>('/api/auth/send-verification-code', {
    method: 'POST', body: JSON.stringify({ email: normalizedEmail, name, purpose })
  });
}

/** Returns a single-use proof token when the code is correct, otherwise null. */
export async function verifyCode(email: string, enteredCode: string, purpose: 'signup' | 'reset'): Promise<string | null> {
  const { normalizedEmail } = normalizeIdentifier(email);
  const data = await apiFetch<{ verified: boolean; verificationToken?: string }>('/api/auth/verify-code', {
    method: 'POST', body: JSON.stringify({ email: normalizedEmail, code: enteredCode, purpose })
  });
  return data.verified && data.verificationToken ? data.verificationToken : null;
}

export async function registerManualUser(name: string, email: string, password: string, verificationToken: string): Promise<ManualUserProfile> {
  const validation = validateStrongPassword(password);
  if (!validation.isValid) throw new Error(`Password does not meet required criteria: ${validation.errors.join(', ')}`);
  const { normalizedEmail, displayNameSuggestion } = normalizeIdentifier(email);
  const data = await apiFetch<{ user: ManualUserProfile; token: string }>('/api/auth/register', {
    method: 'POST', body: JSON.stringify({ name: name.trim() || displayNameSuggestion, email: normalizedEmail, password, verificationToken })
  });
  saveSession(data.user, data.token);
  return data.user;
}

export async function loginManualUser(email: string, password: string): Promise<ManualUserProfile> {
  const { normalizedEmail } = normalizeIdentifier(email);
  const data = await apiFetch<{ user: ManualUserProfile; token: string }>('/api/auth/login', {
    method: 'POST', body: JSON.stringify({ email: normalizedEmail, password })
  });
  saveSession(data.user, data.token);
  return data.user;
}

export async function resetPasswordManualUser(email: string, newPassword: string, verificationToken: string): Promise<ManualUserProfile> {
  const validation = validateStrongPassword(newPassword);
  if (!validation.isValid) throw new Error(`Password does not meet required criteria: ${validation.errors.join(', ')}`);
  const { normalizedEmail } = normalizeIdentifier(email);
  const data = await apiFetch<{ user: ManualUserProfile; token: string }>('/api/auth/reset-password', {
    method: 'POST', body: JSON.stringify({ email: normalizedEmail, newPassword, verificationToken })
  });
  saveSession(data.user, data.token);
  return data.user;
}

export async function updateManualUserProfile(_uid: string, updates: { displayName: string; phone?: string; address?: string }): Promise<ManualUserProfile> {
  const data = await apiFetch<{ user: ManualUserProfile }>('/api/auth/profile', { method: 'PATCH', body: JSON.stringify(updates) });
  saveSession(data.user);
  return data.user;
}

export async function updateUserPassword(currentPassword: string, newPassword: string): Promise<void> {
  const validation = validateStrongPassword(newPassword);
  if (!validation.isValid) throw new Error(`Password does not meet required criteria: ${validation.errors.join(', ')}`);
  const data = await apiFetch<{ success: boolean; token: string }>('/api/auth/password', {
    method: 'PATCH', body: JSON.stringify({ currentPassword, newPassword })
  });
  // The server revokes every older token on a password change and hands back a fresh one.
  const user = getSavedSession();
  if (user && data.token) saveSession(user, data.token);
}

export function clearAllWebsiteDataAndLogins(): void {
  try {
    Object.keys(localStorage).filter(k => k.startsWith('farmshare_') || k.startsWith('firebase:')).forEach(k => localStorage.removeItem(k));
  } catch { /* ignore */ }
}

/** Exchanges a Firebase (Google) ID token for a FarmShare session. The server verifies the token. */
export async function loginWithGoogleIdToken(idToken: string): Promise<ManualUserProfile> {
  const data = await apiFetch<{ user: ManualUserProfile; token: string }>('/api/auth/google', {
    method: 'POST', body: JSON.stringify({ idToken })
  });
  saveSession(data.user, data.token);
  return data.user;
}
