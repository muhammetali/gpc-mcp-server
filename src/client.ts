import { getAccessToken } from './auth.js';
import { DEFAULT_TIMEOUT_MS, UPLOAD_TIMEOUT_MS, API_BASE_URL, UPLOAD_BASE_URL, MAX_PAGES } from './constants.js';

export interface GPCError {
  code: number;
  message: string;
  status: string;
  details?: any[];
}

export class GPCClientError extends Error {
  constructor(
    public status: number,
    public error: GPCError,
  ) {
    super(`Google Play API Error (${status}): [${error.status}] ${error.message}`);
    this.name = 'GPCClientError';
  }
}

function createAbortSignal(timeoutMs: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

async function handleResponse<T>(response: Response): Promise<T> {
  if (response.status === 204) {
    return {} as T;
  }

  const body = await response.text();

  if (!response.ok) {
    let error: GPCError;
    try {
      const parsed = JSON.parse(body);
      error = parsed.error || {
        code: response.status,
        message: body.slice(0, 500),
        status: 'UNKNOWN',
      };
    } catch {
      error = {
        code: response.status,
        message: body.slice(0, 500),
        status: 'UNKNOWN',
      };
    }

    // Rate limit handling
    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after');
      throw new GPCClientError(429, {
        code: 429,
        message: `Too many requests. Retry after ${retryAfter || '30'} seconds.`,
        status: 'RATE_LIMITED',
      });
    }

    // Quota exceeded
    if (response.status === 403) {
      throw new GPCClientError(403, {
        code: 403,
        message: error.message || 'Access denied. Check service account permissions in Google Play Console.',
        status: error.status || 'FORBIDDEN',
      });
    }

    throw new GPCClientError(response.status, error);
  }

  if (!body) return {} as T;

  try {
    return JSON.parse(body) as T;
  } catch {
    return body as unknown as T;
  }
}

const RATE_LIMIT_RETRY_DELAY_MS = 2_000;

async function fetchWithRetry(
  url: string,
  options: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const abort1 = createAbortSignal(timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: abort1.signal });
    abort1.clear();

    // Retry once on 429 (rate limit)
    if (response.status === 429) {
      await new Promise(resolve => setTimeout(resolve, RATE_LIMIT_RETRY_DELAY_MS));
      const abort2 = createAbortSignal(timeoutMs);
      try {
        const retryResponse = await fetch(url, { ...options, signal: abort2.signal });
        abort2.clear();
        return retryResponse;
      } catch (e) {
        abort2.clear();
        throw e;
      }
    }

    return response;
  } catch (e) {
    abort1.clear();
    throw e;
  }
}

async function authHeaders(contentType = 'application/json'): Promise<Record<string, string>> {
  const token = await getAccessToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': contentType,
  };
}

export function getPackageName(): string {
  const pkg = process.env.GOOGLE_PLAY_PACKAGE_NAME;
  if (!pkg) {
    throw new Error('Missing GOOGLE_PLAY_PACKAGE_NAME in environment. Set it in .env');
  }
  return pkg;
}

export async function gpcGet<T = any>(
  path: string,
  params?: Record<string, string>,
  baseUrl: string = API_BASE_URL,
): Promise<T> {
  const url = new URL(`${baseUrl}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
  }
  const response = await fetchWithRetry(url.toString(), {
    headers: await authHeaders(),
  }, DEFAULT_TIMEOUT_MS);
  return handleResponse<T>(response);
}

export async function gpcPost<T = any>(
  path: string,
  body?: any,
  params?: Record<string, string>,
): Promise<T> {
  const url = new URL(`${API_BASE_URL}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
  }
  const response = await fetchWithRetry(url.toString(), {
    method: 'POST',
    headers: await authHeaders(),
    body: body ? JSON.stringify(body) : undefined,
  }, DEFAULT_TIMEOUT_MS);
  return handleResponse<T>(response);
}

export async function gpcPut<T = any>(path: string, body: any): Promise<T> {
  const response = await fetchWithRetry(`${API_BASE_URL}${path}`, {
    method: 'PUT',
    headers: await authHeaders(),
    body: JSON.stringify(body),
  }, DEFAULT_TIMEOUT_MS);
  return handleResponse<T>(response);
}

export async function gpcPatch<T = any>(
  path: string,
  body: any,
  params?: Record<string, string>,
): Promise<T> {
  const url = new URL(`${API_BASE_URL}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
  }
  const response = await fetchWithRetry(url.toString(), {
    method: 'PATCH',
    headers: await authHeaders(),
    body: JSON.stringify(body),
  }, DEFAULT_TIMEOUT_MS);
  return handleResponse<T>(response);
}

export async function gpcDelete(path: string, params?: Record<string, string>): Promise<void> {
  const url = new URL(`${API_BASE_URL}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
  }
  const response = await fetchWithRetry(url.toString(), {
    method: 'DELETE',
    headers: await authHeaders(),
  }, DEFAULT_TIMEOUT_MS);
  await handleResponse<void>(response);
}

// Centralized edit lifecycle — single source of truth
export async function createEdit(): Promise<string> {
  const pkg = getPackageName();
  const result = await gpcPost<{ id: string }>(`/applications/${pkg}/edits`);
  return result.id;
}

/**
 * Commits an edit to Google Play.
 *
 * Google Play's Publishing API now requires `changesNotSentForReview=true`
 * on every `:commit` call unless the edit includes track changes that are
 * guaranteed to be review-safe. Without it the API returns
 *   400 INVALID_ARGUMENT "Changes cannot be sent for review automatically."
 * That's the policy Google added in late 2024 — all edits have to be
 * reviewed explicitly by a human via the Play Console UI before rollout.
 *
 * We default to `changesNotSentForReview=true` so every tool that commits
 * an edit works out-of-the-box; callers that need the older auto-submit
 * behaviour (if Google ever allows it again on a subset of edits) can
 * opt out with `{ changesNotSentForReview: false }`.
 *
 * See: https://developers.google.com/android-publisher/api-ref/rest/v3/edits/commit
 */
export async function commitEdit(
  editId: string,
  options: { changesNotSentForReview?: boolean } = {},
): Promise<void> {
  const pkg = getPackageName();
  const { changesNotSentForReview = true } = options;
  try {
    await gpcPost(
      `/applications/${pkg}/edits/${editId}:commit`,
      undefined,
      changesNotSentForReview
        ? { changesNotSentForReview: 'true' }
        : undefined,
    );
  } catch (e) {
    // Google rejects changesNotSentForReview on an app's first-ever
    // production submission (no prior reviewed release to stage changes
    // against) with this exact 400. Retry once without the param — for
    // a first submission all changes are sent for review automatically
    // anyway, so dropping the flag is the correct behaviour here, not a
    // workaround.
    if (
      changesNotSentForReview &&
      e instanceof GPCClientError &&
      e.status === 400 &&
      e.error.message?.includes('changesNotSentForReview must not be set')
    ) {
      await gpcPost(`/applications/${pkg}/edits/${editId}:commit`, undefined, undefined);
      return;
    }
    throw e;
  }
}

// Escape pipe characters for markdown table cells
export function escapeMarkdown(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

// Upload binary data (images) - longer timeout
export async function gpcUpload<T = any>(path: string, data: Uint8Array, mimeType: string): Promise<T> {
  const token = await getAccessToken();
  const response = await fetchWithRetry(`${UPLOAD_BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': mimeType,
    },
    body: data as any,
  }, UPLOAD_TIMEOUT_MS);
  return handleResponse<T>(response);
}
