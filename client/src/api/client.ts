export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(`Request failed with status ${status}`);
  }
}

/** Fetch JSON from the API; throws ApiError on non-2xx responses. */
export async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { signal, headers: { Accept: 'application/json' } });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body);
  return body as T;
}

export interface Health {
  status: 'ok' | 'degraded';
  db: 'up' | 'down';
}

export const getHealth = (signal?: AbortSignal) => apiGet<Health>('/api/health', signal);
