import type {
  ApiErrorBody,
  ConflictView,
  Page,
  RecordFields,
  RecordView,
  UploadAccepted,
  UploadDetail,
} from './types';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: ApiErrorBody | null,
  ) {
    super(body?.message ?? `Request failed with status ${status}`);
  }
}

/**
 * Identifies this tab to the server and to other tabs ("edited by tab-3f9a").
 * A fresh id per page load, deliberately not stored: browsers copy
 * sessionStorage when a tab is duplicated, which would give two demo tabs
 * the same id. It's a label, not authentication.
 */
export const CLIENT_ID = `tab-${Math.random().toString(36).slice(2, 6)}`;

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(path, {
    method,
    signal,
    headers: {
      Accept: 'application/json',
      'X-Client-Id': CLIENT_ID,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, json);
  return json as T;
}

export interface Health {
  status: 'ok' | 'degraded';
  db: 'up' | 'down';
}

export const api = {
  health: (signal?: AbortSignal) => request<Health>('GET', '/api/health', undefined, signal),

  records: (params: { page: number; pageSize: number; q: string }, signal?: AbortSignal) => {
    const qs = new URLSearchParams({
      page: String(params.page),
      pageSize: String(params.pageSize),
      ...(params.q ? { q: params.q } : {}),
    });
    return request<Page<RecordView>>('GET', `/api/records?${qs}`, undefined, signal);
  },

  editRecord: (id: number, fields: RecordFields, version: number) =>
    request<{ result: 'saved' | 'unchanged'; record: RecordView }>('PATCH', `/api/records/${id}`, {
      ...fields,
      version,
    }),

  conflicts: (params: { page: number; pageSize: number }, signal?: AbortSignal) =>
    request<Page<ConflictView>>(
      'GET',
      `/api/conflicts?page=${params.page}&pageSize=${params.pageSize}`,
      undefined,
      signal,
    ),

  resolve: (id: number, choice: 'current' | 'incoming', expectedVersion: number) =>
    request<{ result: 'resolved' | 'superseded'; conflict: ConflictView }>(
      'POST',
      `/api/conflicts/${id}/resolve`,
      { choice, expectedVersion },
    ),

  resolveAll: (uploadId: string, choice: 'current' | 'incoming') =>
    request<{ resolved: number; superseded: number; stale: number; alreadyResolved: number }>(
      'POST',
      `/api/uploads/${uploadId}/resolve-all`,
      { choice },
    ),

  upload: (id: string, signal?: AbortSignal) =>
    request<UploadDetail>('GET', `/api/uploads/${id}`, undefined, signal),

  errorsCsvUrl: (id: string) => `/api/uploads/${id}/errors.csv`,
};

/**
 * Uploads a CSV with transfer progress. fetch() can't report upload
 * progress, so this uses XMLHttpRequest.
 */
export function uploadCsv(
  file: File,
  onProgress: (fraction: number) => void,
): Promise<UploadAccepted> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/uploads');
    xhr.setRequestHeader('X-Client-Id', CLIENT_ID);
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status === 202) resolve(xhr.response as UploadAccepted);
      else reject(new ApiError(xhr.status, xhr.response as ApiErrorBody | null));
    };
    xhr.onerror = () => reject(new ApiError(0, { error: 'network', message: 'Network error' }));
    const form = new FormData();
    form.append('file', file);
    xhr.send(form);
  });
}
