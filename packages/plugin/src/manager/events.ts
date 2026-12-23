export interface CursorEvent<T> {
  type: 'event';
  cursor: number;
  value: T;
}

export interface CursorGap {
  type: 'gap';
  afterCursor: number;
  watermark: number;
}

export type EventDelivery<T> = CursorEvent<T> | CursorGap;

export interface EventHubOptions {
  capacity?: number;
  subscriberCapacity?: number;
}

export interface EventSubscription<T> extends AsyncIterableIterator<EventDelivery<T>> {
  return(): Promise<IteratorResult<EventDelivery<T>>>;
}

interface Subscriber<T> {
  afterCursor: number;
  capacity: number;
  queue: EventDelivery<T>[];
  pending?: (result: IteratorResult<EventDelivery<T>>) => void;
  closed: boolean;
}

/** Bounded fan-out hub. Publication is synchronous and never awaits subscribers. */
export class EventHub<T> {
  readonly #capacity: number;
  readonly #subscriberCapacity: number;
  readonly #events: CursorEvent<T>[] = [];
  readonly #subscribers = new Set<Subscriber<T>>();
  #cursor = 0;

  constructor(options: EventHubOptions = {}) {
    this.#capacity = positiveInteger(options.capacity ?? 256, 'capacity');
    this.#subscriberCapacity = positiveInteger(options.subscriberCapacity ?? 32, 'subscriberCapacity');
  }

  get watermark(): number {
    return this.#cursor;
  }

  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  publish(value: T): CursorEvent<T> {
    const event: CursorEvent<T> = { type: 'event', cursor: ++this.#cursor, value };
    this.#events.push(event);
    if (this.#events.length > this.#capacity) this.#events.splice(0, this.#events.length - this.#capacity);
    for (const subscriber of this.#subscribers) this.#enqueue(subscriber, event);
    return event;
  }

  subscribe(options: { afterCursor?: number; capacity?: number } = {}): EventSubscription<T> {
    const afterCursor = nonNegativeInteger(options.afterCursor ?? this.#cursor, 'afterCursor');
    const subscriber: Subscriber<T> = {
      afterCursor,
      capacity: positiveInteger(options.capacity ?? this.#subscriberCapacity, 'subscriber capacity'),
      queue: [],
      closed: false,
    };
    const oldest = this.#events[0]?.cursor ?? this.#cursor + 1;
    const replay = this.#events.filter((event) => event.cursor > afterCursor);
    if (afterCursor > this.#cursor || afterCursor < oldest - 1 || replay.length > subscriber.capacity) {
      subscriber.queue.push({ type: 'gap', afterCursor, watermark: this.#cursor });
    } else subscriber.queue.push(...replay);
    this.#subscribers.add(subscriber);
    const iterator: EventSubscription<T> = {
      next: () => this.#next(subscriber),
      return: async () => {
        this.#close(subscriber);
        return { done: true, value: undefined };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    return iterator;
  }

  #enqueue(subscriber: Subscriber<T>, event: CursorEvent<T>): void {
    if (subscriber.closed) return;
    if (subscriber.pending) {
      const resolve = subscriber.pending;
      subscriber.pending = undefined;
      subscriber.afterCursor = event.cursor;
      resolve({ done: false, value: event });
      return;
    }
    if (subscriber.queue.length >= subscriber.capacity) {
      subscriber.queue = [{ type: 'gap', afterCursor: subscriber.afterCursor, watermark: event.cursor }];
      return;
    }
    if (subscriber.queue[0]?.type === 'gap')
      subscriber.queue[0] = { type: 'gap', afterCursor: subscriber.afterCursor, watermark: event.cursor };
    else subscriber.queue.push(event);
  }

  #next(subscriber: Subscriber<T>): Promise<IteratorResult<EventDelivery<T>>> {
    if (subscriber.closed) return Promise.resolve({ done: true, value: undefined });
    if (subscriber.pending) return Promise.reject(new Error('Concurrent subscription.next() is not supported'));
    const value = subscriber.queue.shift();
    if (value) {
      subscriber.afterCursor = value.type === 'event' ? value.cursor : value.watermark;
      return Promise.resolve({ done: false, value });
    }
    return new Promise((resolve) => {
      subscriber.pending = resolve;
    });
  }

  #close(subscriber: Subscriber<T>): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    this.#subscribers.delete(subscriber);
    subscriber.queue = [];
    subscriber.pending?.({ done: true, value: undefined });
    subscriber.pending = undefined;
  }
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
  return value;
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`);
  return value;
}
