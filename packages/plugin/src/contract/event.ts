declare const eventInput: unique symbol;
declare const eventOutput: unique symbol;

export type EventMode = 'signal' | 'first' | 'pipeline';

/** Typed identity; each composer fixes an id's mode on first use. */
export interface EventToken<Input, Output> {
  readonly id: string;
  readonly mode: EventMode;
  readonly [eventInput]?: (input: Input) => Input;
  readonly [eventOutput]?: () => Output;
}

export type EventHandler<Input, Output> = (input: Input, signal: AbortSignal) => Output | Promise<Output>;

export interface EventListenerOptions {
  /** Stable within an event and plugin generation. */
  id: string;
  /** Lower values execute first; ties use plugin id then listener id. */
  priority?: number;
}

export function defineEvent<Input>(definition: { id: string; mode: 'signal' }): EventToken<Input, void>;
export function defineEvent<Input>(definition: { id: string; mode: 'pipeline' }): EventToken<Input, Input>;
export function defineEvent<Input, Output>(definition: {
  id: string;
  mode: 'first';
}): EventToken<Input, Output | undefined>;
export function defineEvent(definition: { id: string; mode: EventMode }): EventToken<unknown, unknown> {
  if (!definition.id.trim() || definition.id !== definition.id.trim())
    throw new Error('Event id must be a non-empty, trimmed string');
  if (!['signal', 'first', 'pipeline'].includes(definition.mode))
    throw new Error(`Invalid event mode: ${definition.mode}`);
  return Object.freeze({ id: definition.id, mode: definition.mode });
}
