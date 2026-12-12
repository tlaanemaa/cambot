import type {
  CameraControl,
  QualityPreset,
  SnapshotRecord,
  SystemStatusPayload,
} from '@cambot/shared';

export interface AuthStatusResponse {
  authRequired: boolean;
  authenticated: boolean;
}

interface LoginResponse {
  ok: boolean;
  authRequired: boolean;
  authenticated: boolean;
}

export class CambotApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'CambotApiError';
    this.status = status;
  }
}

async function parseErrorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown; detail?: unknown };
    if (typeof body?.error === 'string' && body.error.trim().length > 0) {
      return body.error;
    }
    if (typeof body?.detail === 'string' && body.detail.trim().length > 0) {
      return body.detail;
    }
  } catch {
    // Non-JSON error response; fall back to HTTP status text.
  }
  return res.statusText
    ? `Request failed (${res.status} ${res.statusText})`
    : `Request failed (HTTP ${res.status})`;
}

async function requestJson<T>(
  path: string,
  options: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown } = {},
): Promise<T> {
  const init: RequestInit = {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
  };

  if (options.body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(options.body);
  }

  const res = await fetch(path, init);
  if (!res.ok) {
    throw new CambotApiError(res.status, await parseErrorMessage(res));
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

export const cambotApi = {
  getAuthStatus(): Promise<AuthStatusResponse> {
    return requestJson<AuthStatusResponse>('/api/auth/status');
  },

  async loginPin(pin: string): Promise<boolean> {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });

    if (res.status === 401) {
      return false;
    }

    if (!res.ok) {
      throw new CambotApiError(res.status, await parseErrorMessage(res));
    }

    const data = (await res.json()) as LoginResponse;
    return Boolean(data.authenticated ?? data.ok);
  },

  setCameraOff(off: boolean): Promise<SystemStatusPayload> {
    return requestJson<SystemStatusPayload>('/api/camera/off', {
      method: 'POST',
      body: { off },
    });
  },

  setPreset(preset: QualityPreset): Promise<SystemStatusPayload> {
    return requestJson<SystemStatusPayload>('/api/camera/preset', {
      method: 'POST',
      body: { preset },
    });
  },

  async setControl(id: string, value: number): Promise<CameraControl[]> {
    const data = await requestJson<{ controls: CameraControl[] }>(
      '/api/camera/controls',
      {
        method: 'POST',
        body: { id, value },
      },
    );
    return data.controls;
  },

  async resetControls(): Promise<CameraControl[]> {
    const data = await requestJson<{ controls: CameraControl[] }>(
      '/api/camera/controls/reset',
      { method: 'POST' },
    );
    return data.controls;
  },

  resetCamera(): Promise<SystemStatusPayload> {
    return requestJson<SystemStatusPayload>('/api/camera/reset', {
      method: 'POST',
    });
  },

  captureSnapshot(): Promise<SnapshotRecord> {
    return requestJson<SnapshotRecord>('/api/snapshots', { method: 'POST' });
  },

  deleteSnapshot(id: string): Promise<void> {
    return requestJson<void>(`/api/snapshots/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  snapshotUrl(id: string): string {
    return `/api/snapshots/${encodeURIComponent(id)}`;
  },

  snapshotDownloadUrl(id: string): string {
    return `/api/snapshots/${encodeURIComponent(id)}/download`;
  },
};
