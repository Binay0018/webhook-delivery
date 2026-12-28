export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; message: string };

interface ErrorPayload {
  error?: {
    code?: string;
    message?: string;
  };
}

/**
 * Small fetch wrapper for dashboard client components. Keeps UI error strings
 * consistent with the API's `{ error: { code, message } }` shape.
 */
export async function requestJson<T>(
  url: string,
  init: RequestInit = {},
): Promise<ApiResult<T>> {
  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });

    const payload = (await response.json().catch(() => null)) as
      | (T & ErrorPayload)
      | ErrorPayload
      | null;

    if (!response.ok) {
      const message =
        (payload as ErrorPayload | null)?.error?.message ??
        `Request failed with status ${response.status}.`;
      return { ok: false, status: response.status, message };
    }

    return { ok: true, data: payload as T };
  } catch {
    return {
      ok: false,
      status: 0,
      message: "Network error. Check your connection and try again.",
    };
  }
}
