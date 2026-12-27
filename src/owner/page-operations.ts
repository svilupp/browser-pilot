import type { WaitForReadyOptions } from '../browser/types.ts';
import type { CDPClient } from '../cdp/client.ts';

const OPERATIONS = new Set([
  'click',
  'dblclick',
  'fill',
  'type',
  'select',
  'check',
  'uncheck',
  'press',
  'hover',
  'focus',
  'scroll',
  'drag',
  'upload',
  'submit',
  'goto',
  'reload',
  'goBack',
  'goForward',
  'evaluate',
  'emit',
  'batch',
  'setCookie',
  'setExtraHTTPHeaders',
  'setGeolocation',
  'setPermissions',
  'callTool',
]);

const OBSERVING_WAITS = new Map([
  ['waitFor', 1],
  ['waitForNavigation', 0],
  ['waitForNetworkIdle', 0],
  ['waitForReady', 0],
]);

function hasReadinessPredicate(options: WaitForReadyOptions | undefined): boolean {
  return (
    options?.predicate !== undefined ||
    [...(options?.any ?? []), ...(options?.all ?? [])].some(
      (condition) => typeof condition === 'object' && condition.predicate !== undefined
    )
  );
}

async function withObservationSignal(
  signal: AbortSignal | undefined,
  observationSignal: AbortSignal,
  wait: (signal: AbortSignal) => unknown
): Promise<unknown> {
  // One signal may end both the borrow and the wait. Keep the caller's reason.
  if (signal?.aborted) return wait(signal);
  if (!signal || observationSignal.aborted) return wait(observationSignal);

  const combined = new AbortController();
  const endObservation = () => combined.abort((signal.aborted ? signal : observationSignal).reason);
  const cancelWait = () => combined.abort(signal.reason);
  observationSignal.addEventListener('abort', endObservation, { once: true });
  signal.addEventListener('abort', cancelWait, { once: true });
  try {
    return await wait(combined.signal);
  } finally {
    observationSignal.removeEventListener('abort', endObservation);
    signal.removeEventListener('abort', cancelWait);
  }
}

function uncertainReceipt(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const state = (value as { dispatchState?: string }).dispatchState;
  return state === 'unknown' || state === 'uncertain';
}

export type RunOwnerOperation = <T>(operation: () => Promise<T>) => Promise<T>;

/** Keep a logical operation admitted across its multiple CDP sends and waits. */
export function withOwnerOperations<T extends object>(
  page: T,
  cdp: CDPClient,
  run: RunOwnerOperation = (operation) => operation(),
  observationSignal?: AbortSignal
): T {
  return new Proxy(page, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      if (
        typeof key !== 'string' ||
        (!OPERATIONS.has(key) && value.constructor.name !== 'AsyncFunction')
      )
        return value.bind(target);
      return (...args: unknown[]) =>
        run(async () => {
          const optionIndex = OBSERVING_WAITS.get(key);
          if (observationSignal && optionIndex !== undefined) {
            const options = args[optionIndex] as WaitForReadyOptions | undefined;
            if (key !== 'waitForReady' || !hasReadinessPredicate(options)) {
              // Confirm the lease first: these waits treat failed reads as an unmet condition.
              const { operationId } = await cdp.send<{ operationId: string }>(
                'daemon.beginOperation',
                undefined,
                null
              );
              await cdp.send('daemon.endOperation', { operationId, uncertain: false }, null);
              // Standalone waits stop locally. The daemon still drains each admitted CDP read.
              // Calls within an action use the original Page and keep the action's fence.
              return withObservationSignal(options?.signal, observationSignal, (signal) => {
                args[optionIndex] = { ...options, signal };
                return Reflect.apply(value, target, args);
              });
            }
          }
          const readReceipt: unknown = Reflect.get(target, 'getLastActionReceipt');
          const previous: unknown =
            typeof readReceipt === 'function' ? Reflect.apply(readReceipt, target, []) : undefined;
          const { operationId } = await cdp.send<{ operationId: string }>(
            'daemon.beginOperation',
            undefined,
            null
          );
          let uncertain = false;
          try {
            const result: unknown = await Reflect.apply(value, target, args);
            // Batch receipts belong to the library; arbitrary evaluate results are page data.
            if (key === 'batch' && result && typeof result === 'object') {
              const steps: unknown = (result as { steps?: unknown }).steps;
              if (Array.isArray(steps))
                uncertain = steps.some(
                  (step: unknown) =>
                    uncertainReceipt(step) ||
                    uncertainReceipt((step as { receipt?: unknown } | null)?.receipt)
                );
            }
            if (key === 'emitMessage' && result && typeof result === 'object')
              uncertain ||= (result as { reason?: string }).reason === 'dispatched-unconfirmed';
            return result;
          } catch (error) {
            const state = (error as { dispatchState?: string }).dispatchState;
            uncertain = state === 'unknown' || state === 'uncertain';
            throw error;
          } finally {
            if (typeof readReceipt === 'function') {
              const receipt: unknown = Reflect.apply(readReceipt, target, []);
              if (receipt !== previous && receipt && typeof receipt === 'object') {
                uncertain ||= uncertainReceipt(receipt);
              }
            }
            await cdp.send('daemon.endOperation', { operationId, uncertain }, null);
          }
        });
    },
  });
}
