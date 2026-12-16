import type { ActionReceipt, DispatchState } from './types.ts';

export interface ActionObserver {
  capture(): Promise<void>;
  arm(): void;
}

export const actionObservers = new WeakMap<object, ActionObserver>();

export interface ActionReceiptCapture {
  receipt?: ActionReceipt;
}

// Both package formats use this key on the action's own options.
const actionReceiptKey = Symbol.for('browser-pilot.actionReceiptCapture');

export function setActionReceiptCapture(options: object, capture: ActionReceiptCapture): void {
  // Subclasses can forward options with spread or Object.assign.
  Object.defineProperty(options, actionReceiptKey, { value: capture, enumerable: true });
}

export function getActionReceiptCapture(options: object): ActionReceiptCapture | undefined {
  return Object.getOwnPropertyDescriptor(options, actionReceiptKey)?.value as
    | ActionReceiptCapture
    | undefined;
}

const dispatchOrder = { not_dispatched: 0, dispatched: 1, uncertain: 2 };

export function mergeActionReceipts(
  previous: ActionReceipt | undefined,
  receipt: ActionReceipt
): ActionReceipt {
  if (!previous) return receipt;
  const dispatchState =
    dispatchOrder[previous.dispatchState] > dispatchOrder[receipt.dispatchState]
      ? previous.dispatchState
      : receipt.dispatchState;
  return {
    dispatchState,
    retrySafe: previous.retrySafe && receipt.retrySafe,
    inputEventsSent: [...previous.inputEventsSent, ...receipt.inputEventsSent],
    ...(previous.navigationObserved || receipt.navigationObserved
      ? { navigationObserved: true }
      : {}),
  };
}

/**
 * Tracks the side-effect boundary for one logical browser action.
 *
 * DOM resolution, scrolling, actionability checks, and coordinate calculation
 * happen before an effectful input event is accepted. Once an effectful event
 * is accepted (or its acknowledgement is uncertain), the action is no longer
 * safe to redispatch.
 */
export class ActionDispatch {
  private dispatchState: DispatchState = 'not_dispatched';
  private retrySafe = true;
  private inputEventsSent: string[] = [];
  private navigationObserved = false;
  private baselineReady = false;

  constructor(private readonly observer?: ActionObserver) {}

  get state(): DispatchState {
    return this.dispatchState;
  }

  get canRetryAction(): boolean {
    return this.dispatchState === 'not_dispatched' && this.retrySafe;
  }

  get hasSentInput(): boolean {
    return this.inputEventsSent.length > 0;
  }

  get hasPotentiallyDispatched(): boolean {
    return this.dispatchState !== 'not_dispatched';
  }

  /** Capture after settling the target, before its final receiver/identity check. */
  async captureBeforeInput(): Promise<void> {
    if (!this.observer || this.hasPotentiallyDispatched) return;
    await this.observer.capture();
    this.baselineReady = true;
  }

  /**
   * Send one CDP input operation and record whether it crossed the effectful
   * boundary. If CDP reports an error, the operation may still have reached
   * Chrome, so effectful operations become uncertain rather than retryable.
   */
  async send<T>(
    operation: () => Promise<T>,
    eventName: string,
    options: { effectful?: boolean } = {}
  ): Promise<T> {
    const effectful = options.effectful !== false;
    if (effectful && !this.hasPotentiallyDispatched && this.observer) {
      if (!this.baselineReady) await this.captureBeforeInput();
      this.baselineReady = false;
      this.observer.arm();
    }
    try {
      const result = await operation();
      this.record(eventName, effectful, false);
      return result;
    } catch (error) {
      if (
        effectful &&
        !(
          error instanceof Error &&
          'dispatchState' in error &&
          error.dispatchState === 'not_dispatched'
        )
      ) {
        this.record(eventName, true, true);
      }
      throw error;
    }
  }

  preventRetry(): void {
    this.retrySafe = false;
  }

  observeNavigation(): void {
    this.navigationObserved = true;
  }

  toReceipt(): ActionReceipt {
    return {
      dispatchState: this.dispatchState,
      retrySafe: this.retrySafe,
      inputEventsSent: [...this.inputEventsSent],
      ...(this.navigationObserved ? { navigationObserved: true } : {}),
    };
  }

  private record(eventName: string, effectful: boolean, uncertain: boolean): void {
    this.inputEventsSent.push(eventName);
    if (!effectful) return;

    this.retrySafe = false;
    this.dispatchState = uncertain ? 'uncertain' : 'dispatched';
  }
}
