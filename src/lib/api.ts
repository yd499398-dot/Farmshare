import { CapacitorHttp } from '@capacitor/core';
import { isNativeApp } from './native';

const API_BASE_URL = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');

export function getApiUrl(path: string): string {
  return `${API_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`;
}

/** Fired when the server rejects our token (expired, revoked after a password change, ...). */
export const SESSION_EXPIRED_EVENT = 'farmshare:session-expired';

function parseNativeBody(body: BodyInit | null | undefined): unknown {
  if (typeof body !== 'string') return body;
  try { return JSON.parse(body); } catch { return body; }
}

export async function apiFetch<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  let token: string | null = null;
  try { token = localStorage.getItem('farmshare_access_token'); } catch { /* storage unavailable */ }
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const url = getApiUrl(path);

  if (isNativeApp()) {
    const headerRecord: Record<string, string> = {};
    headers.forEach((value, key) => { headerRecord[key] = value; });

    let nativeRes;
    try {
      nativeRes = await CapacitorHttp.request({
        url,
        method: (options.method || 'GET').toUpperCase(),
        headers: headerRecord,
        data: options.body ? parseNativeBody(options.body) : undefined,
        connectTimeout: 25000,
        readTimeout: 25000
      });
    } catch {
      throw new Error('Could not reach the server. Please check your connection and try again.');
    }

    let data: any = nativeRes.data ?? null;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { /* plain text response */ }
    }

    if (nativeRes.status < 200 || nativeRes.status >= 300) {
      if (nativeRes.status === 401 && token) window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
      throw new Error(data?.error || data?.message || `Request failed (${nativeRes.status})`);
    }
    return data as T;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  let response: Response;
  try {
    response = await fetch(url, { ...options, headers, signal: controller.signal });
  } catch {
    throw new Error('Could not reach the server. Please check your connection and try again.');
  } finally {
    clearTimeout(timer);
  }

  let data: any = null;
  try { data = await response.json(); } catch { /* empty response */ }

  if (!response.ok) {
    if (response.status === 401 && token) window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    throw new Error(data?.error || data?.message || `Request failed (${response.status})`);
  }
  return data as T;
}
