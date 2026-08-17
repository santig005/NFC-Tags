/**
 * Typed wrapper over the HTTP API.
 *
 * `fetch` is injected rather than reached for, and so is the clock. That keeps
 * this testable without a network and makes it work unchanged on Node, in a
 * browser and under React Native, none of which agree about what globals exist.
 */

import type {
  CalendarResponse,
  CreateHabitRequestInput,
  DeviceView,
  EventListResponse,
  ExportResponse,
  HabitListResponse,
  LogEventRequestInput,
  LogEventResponse,
  TagListResponse,
  TagView,
  TodayResponse,
  UpdateHabitRequestInput,
  VoidEventResponse,
  WeeklySummaryResponse,
} from '@nfc-tags/schemas';
import { TransportError } from './outcome.js';

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  status: number;
  ok: boolean;
  text: () => Promise<string>;
}>;

export interface ApiClientOptions {
  baseUrl: string;
  token: string;
  fetch: FetchLike;
  /** Milliseconds before a request is abandoned. Defaults to 10s. */
  timeoutMs?: number;
}

/** A batch entry's result, in the order the entries were sent. */
export interface BatchResult {
  results: LogEventResponse[];
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly doFetch: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: ApiClientOptions) {
    // Trailing slashes are the classic source of `//v1/events`, which some
    // proxies redirect and others reject.
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.doFetch = options.fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  logEvent(event: LogEventRequestInput): Promise<LogEventResponse> {
    return this.request<LogEventResponse>('POST', '/v1/events', event);
  }

  /**
   * Drains a queue in one round trip. Entries are independent server-side: one
   * rejection must not discard the rest of a day's taps.
   */
  logEventBatch(events: LogEventRequestInput[]): Promise<BatchResult> {
    return this.request<BatchResult>('POST', '/v1/events/batch', { events });
  }

  /**
   * A day's entries. What `today()` cannot answer: progress is an aggregate, and
   * an aggregate has no individual tap in it to remove.
   */
  events(query: { date?: string; habit?: string } = {}): Promise<EventListResponse> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) search.set(key, value);
    }
    const suffix = search.size > 0 ? `?${search.toString()}` : '';
    return this.request<EventListResponse>('GET', `/v1/events${suffix}`);
  }

  /**
   * Undoes an entry — an accidental tap, a sticker brushed in a pocket.
   *
   * Keyed on the `client_event_id` this client generated rather than on a
   * server-assigned id, so an entry logged with no connectivity can be undone
   * without first learning what the server called it.
   */
  voidEvent(clientEventId: string): Promise<VoidEventResponse> {
    return this.request<VoidEventResponse>(
      'POST',
      `/v1/events/${encodeURIComponent(clientEventId)}/void`,
      {},
    );
  }

  today(): Promise<TodayResponse> {
    return this.request<TodayResponse>('GET', '/v1/today');
  }

  /**
   * The profile, the habit definitions and the whole event log.
   *
   * Everything else on this client asks the server a question. This asks for the
   * inputs, so the caller can answer its own — which is what lets the engine run
   * on the phone rather than only here.
   */
  exportSnapshot(): Promise<ExportResponse> {
    return this.request<ExportResponse>('GET', '/v1/export');
  }

  summary(week?: string): Promise<WeeklySummaryResponse> {
    return this.request<WeeklySummaryResponse>(
      'GET',
      week ? `/v1/summary?week=${encodeURIComponent(week)}` : '/v1/summary',
    );
  }

  calendar(query: { habit?: string; from?: string; to?: string } = {}): Promise<CalendarResponse> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) search.set(key, value);
    }
    const suffix = search.size > 0 ? `?${search.toString()}` : '';
    return this.request<CalendarResponse>('GET', `/v1/calendar${suffix}`);
  }

  tags(): Promise<TagListResponse> {
    return this.request<TagListResponse>('GET', '/v1/tags');
  }

  /** Mints an opaque id already bound to a habit, ready to write to a sticker. */
  mintTag(body: {
    habit_key: string;
    label?: string;
    value_override?: number;
  }): Promise<{ tag: TagView }> {
    return this.request<{ tag: TagView }>('POST', '/v1/tags', body);
  }

  bindTag(
    tagId: string,
    body: { habit_key: string; label?: string; value_override?: number },
  ): Promise<{ tag: TagView }> {
    return this.request<{ tag: TagView }>(
      'POST',
      `/v1/tags/${encodeURIComponent(tagId)}/bind`,
      body,
    );
  }

  /** Retires a binding. The tag keeps its name on everything already recorded. */
  unbindTag(tagId: string): Promise<{ tag: TagView }> {
    return this.request<{ tag: TagView }>('DELETE', `/v1/tags/${encodeURIComponent(tagId)}/bind`);
  }

  /** Where the OS push token lands, after the app first asks permission. */
  setPushToken(pushToken: string | null): Promise<{ device: DeviceView }> {
    return this.request<{ device: DeviceView }>('PATCH', '/v1/devices/me', {
      push_token: pushToken,
    });
  }

  skipWindow(windowId: string): Promise<unknown> {
    return this.request('POST', `/v1/windows/${encodeURIComponent(windowId)}/skip`, {});
  }

  /**
   * Habit configuration, pushed up.
   *
   * These routes have existed and been tested since before the inversion, and
   * until now nothing could reach them: this client exposed no habit method at
   * all, so "there is no way to edit a habit" was accurate however complete the
   * server was. The replication channel carried only events — the import writes
   * habits and the export returns them, and nothing pushed one *up*.
   *
   * That direction is what these are. A habit created or edited on the phone is
   * the writer speaking, and the server has to be told before any event that
   * refers to it: an event for a habit the server does not know is a 422, which
   * the queue marks `rejected` and never retries. See goals-that-evolve
   * decision 7 for the ordering rule that follows.
   */
  habits(): Promise<HabitListResponse> {
    return this.request<HabitListResponse>('GET', '/v1/habits');
  }

  createHabit(definition: CreateHabitRequestInput): Promise<unknown> {
    return this.request('POST', '/v1/habits', definition);
  }

  updateHabit(key: string, patch: UpdateHabitRequestInput): Promise<unknown> {
    return this.request('PATCH', `/v1/habits/${encodeURIComponent(key)}`, patch);
  }

  /** Archive, never delete: its history is days that happened. */
  archiveHabit(key: string): Promise<unknown> {
    return this.request('DELETE', `/v1/habits/${encodeURIComponent(key)}`);
  }

  restoreHabit(key: string): Promise<unknown> {
    return this.request('POST', `/v1/habits/${encodeURIComponent(key)}/restore`, {});
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.doFetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
    } catch (cause) {
      // A thrown fetch is the network, not the server: no reply arrived, so the
      // request may or may not have been applied. That ambiguity is exactly why
      // every write carries an idempotency key.
      const aborted = cause instanceof Error && cause.name === 'AbortError';
      throw new TransportError(
        aborted ? 'timeout' : 'offline',
        aborted ? `${method} ${path} timed out` : `${method} ${path} could not reach the server`,
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();

    if (!response.ok) {
      throw new TransportError(
        'server',
        `${method} ${path} failed: ${text.slice(0, 200)}`,
        response.status,
      );
    }

    try {
      return JSON.parse(text) as T;
    } catch {
      throw new TransportError(
        'malformed',
        `${method} ${path} returned invalid JSON`,
        response.status,
      );
    }
  }
}
