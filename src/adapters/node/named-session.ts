import type { Browser } from '../../browser/browser.ts';
import type { Page } from '../../browser/page.ts';
import { attachSession, resolveSession } from '../../cli/attach.ts';
import type { OwnerGrant } from '../../owner/lease-controller.ts';
import { now } from '../../runtime/clock.ts';
import { createBorrowLifetime } from './borrow-lifetime.ts';

export interface NamedSessionOptions {
  session: string;
  targetPolicy: 'selected' | 'exact';
  targetId?: string;
  recovery?: 'never';
  signal?: AbortSignal;
  deadline?: number;
  /** Time to drain and release after abort or deadline expiry. Defaults to 1000 ms. */
  cleanupGraceMs?: number;
}
export interface NamedSessionHandback {
  confirmed: true;
  ownerEpoch: string;
  targetId: string;
  refsInvalidated: true;
  pendingActions: 'drained';
  bindingRevision: number;
  observationEpoch: string;
}
export interface NamedSessionBorrow {
  protocolVersion: 1;
  ownerEpoch: string;
  fencingToken: string;
  exclusive: true;
  capabilities: { ownerProtocolVersion: 2; rawCompatibility: true; nativeAtomic: false };
  browser: Browser;
  page: Page;
  handback(options: { targetId: string }): Promise<NamedSessionHandback>;
  detach(): Promise<void>;
}

/** Borrow only a live daemon-owned named session. Never reconnect or create a page. */
export async function borrowNamedSession(
  options: NamedSessionOptions
): Promise<NamedSessionBorrow> {
  const lifetime = createBorrowLifetime(options);
  try {
    const saved = await resolveSession(options.session);
    if (!saved.daemon) throw new Error('Named borrowing requires an existing daemon owner');
    const targetId = options.targetPolicy === 'exact' ? options.targetId : saved.targetId;
    if (!targetId) throw new Error('Named borrowing requires an exact existing page identity');
    let grant: OwnerGrant | undefined;
    const attached = await attachSession(
      // Require the existing daemon even when the saved record predates transport declarations.
      {
        ...saved,
        transport: {
          mode: 'daemon',
          ...(saved.transport?.mode === 'daemon' ? { daemonId: saved.transport.daemonId } : {}),
        },
      },
      {
        policy: 'observe',
        targetId,
        persistBinding: false,
        borrow: {
          signal: lifetime.acquisitionSignal,
          observationSignal: lifetime.observationSignal,
          run: lifetime.run,
          onGrant(client, acquired) {
            grant = acquired;
            lifetime.acquired(client);
          },
        },
      },
      false
    );
    lifetime.initialized(async () => {
      attached.page.dispose();
      await attached.browser.disconnect();
    });
    if (!attached.viaDaemon || !grant) throw new Error('Named borrowing requires a daemon owner');
    if (options.signal?.aborted || (options.deadline !== undefined && options.deadline <= now()))
      throw new Error('Named session borrowing cancelled after acquisition');
    return {
      protocolVersion: 1,
      ownerEpoch: grant.ownerEpoch,
      fencingToken: grant.grantId,
      exclusive: true,
      capabilities: { ownerProtocolVersion: 2, rawCompatibility: true, nativeAtomic: false },
      browser: attached.browser,
      page: attached.page,
      handback: lifetime.handback,
      detach: lifetime.detach,
    };
  } catch (error) {
    lifetime.initialized();
    await lifetime.detach().catch(() => {});
    throw error;
  }
}
