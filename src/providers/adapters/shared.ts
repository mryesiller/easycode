import {
  AdapterContext,
  ProviderError,
  classifyHttpStatus,
  toProviderError,
} from "../types";

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function getFetch(ctx: AdapterContext): typeof fetch {
  return ctx.fetch ?? fetch;
}

export function authHeaders(
  ctx: AdapterContext,
  build: (apiKey: string) => Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(ctx.config.headers ?? {}) };
  if (ctx.apiKey) Object.assign(headers, build(ctx.apiKey));
  return headers;
}

export interface HttpRequestOptions {
  url: string;
  method?: "GET" | "POST";
  headers: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  providerId: string;
  fetchImpl: typeof fetch;
}

export async function httpRaw(opts: HttpRequestOptions): Promise<Response> {
  let res: Response;
  try {
    res = await opts.fetchImpl(opts.url, {
      method: opts.method ?? "GET",
      headers: opts.headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal,
    });
  } catch (err) {
    throw toProviderError(err, opts.providerId);
  }
  if (!res.ok) {
    const snippet = await res.text().catch(() => "");
    const classified = classifyHttpStatus(res.status);
    throw new ProviderError({
      message: `HTTP ${res.status}${snippet ? `: ${snippet.slice(0, 300)}` : ""}`,
      providerId: opts.providerId,
      kind: classified.kind,
      retryable: classified.retryable,
      status: res.status,
    });
  }
  return res;
}

export async function httpJson(opts: HttpRequestOptions): Promise<unknown> {
  const res = await httpRaw(opts);
  try {
    return (await res.json()) as unknown;
  } catch (err) {
    throw new ProviderError({
      message: "Invalid JSON in provider response",
      providerId: opts.providerId,
      kind: "bad-request",
      retryable: false,
      cause: err,
    });
  }
}

export function asObject(value: unknown, providerId: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProviderError({
      message: "Unexpected response shape from provider",
      providerId,
      kind: "bad-request",
      retryable: false,
    });
  }
  return value as Record<string, unknown>;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

export function parseJsonArguments(args: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(args);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return {};
}