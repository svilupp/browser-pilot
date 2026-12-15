import { CapabilityError } from '../core/ports.ts';
import { ActionabilityError, type HitElement, POINTER_RECEIVER_RELATION } from './actionability.ts';

export interface PointerPoint {
  x: number;
  y: number;
}

interface Viewport {
  pageX: number;
  pageY: number;
  clientWidth: number;
  clientHeight: number;
}

type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

/** Chromium clears the pressed mouse and capture state on a buttonless move. */
export function cancelPointerPress(send: Send): Promise<unknown> {
  // Keep the move outside the viewport. A mouseReleased event can still click
  // the captured element, even offscreen or with clickCount set to zero.
  return send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: -1,
    y: -1,
    button: 'none',
    buttons: 0,
    modifiers: 0,
  });
}

export async function getPointerViewport(send: Send): Promise<Viewport> {
  const { cssLayoutViewport: viewport, cssVisualViewport: visual } = (await send(
    'Page.getLayoutMetrics'
  )) as {
    cssLayoutViewport?: Viewport;
    cssVisualViewport?: { offsetX: number; offsetY: number; scale: number };
  };
  if (
    !viewport ||
    !Number.isInteger(viewport.pageX) ||
    !Number.isInteger(viewport.pageY) ||
    !(viewport.clientWidth > 0 && viewport.clientHeight > 0) ||
    visual?.scale !== 1 ||
    visual.offsetX !== 0 ||
    visual.offsetY !== 0
  ) {
    throw new CapabilityError(
      'pointer_receiver',
      'Pointer receiver requires an unzoomed CSS viewport'
    );
  }
  return viewport;
}

function coveringElement(node: { localName: string; attributes?: string[] }): HitElement {
  const hit: HitElement = { tag: node.localName || 'unknown' };
  for (let i = 0; i < (node.attributes?.length ?? 0); i += 2) {
    const key = node.attributes?.[i];
    if (key === 'id') hit.id = node.attributes?.[i + 1];
    if (key === 'class') hit.className = node.attributes?.[i + 1];
  }
  return hit;
}

interface PointerTarget {
  objectId: string;
  backendNodeId: number;
  controlObjectId?: string | null;
  contextId?: number;
  frameId?: string;
}

/** Retained browser-side probe for one native press and release. */
export interface PointerCaptureCheck {
  objectId?: string;
}

export async function disposePointerCapture(
  send: Send,
  capture: PointerCaptureCheck
): Promise<void> {
  const { objectId } = capture;
  if (!objectId) return;
  await send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: 'function() { this.dispose(); }',
  }).catch(() => {});
  await send('Runtime.releaseObject', { objectId }).catch(() => {});
}

const ARM_CAPTURE = `function(control, verifyLabel) {
  ${POINTER_RECEIVER_RELATION}
  const target = this;
  const doc = target.ownerDocument;
  if (doc.visibilityState !== 'visible' && doc.visibilityState !== 'hidden') return null;
  const view = doc.defaultView;
  const observer = new AbortController();
  let pointerId;
  let pressReceiver;
  function onDown(event) {
    if (!event.isTrusted || event.pointerType !== 'mouse' || !event.isPrimary || event.button !== 0) return;
    observer.abort();
    const receiver = event.composedPath()[0];
    if (!bpReceivesPointer(target, receiver, control, verifyLabel)) return;
    // Hold a pending capture on the proven receiver. If an application overrides
    // it, hasPointerCapture exposes the change even for an inaccessible node.
    receiver.setPointerCapture(event.pointerId);
    if (!receiver.hasPointerCapture(event.pointerId)) return;
    pointerId = event.pointerId;
    pressReceiver = receiver;
  }
  view.addEventListener('pointerdown', onDown, {
    capture: true,
    signal: AbortSignal.any([observer.signal, AbortSignal.timeout(2000)])
  });
  return {
    verify(receiver) {
      if (pointerId === undefined) return false;
      if (pressReceiver.hasPointerCapture(pointerId)) {
        if (!bpReceivesPointer(target, pressReceiver, control, verifyLabel)) return false;
        // The temporary capture has not been processed by another input event.
        // Clear it so a normal release retains its native DOM hit behavior.
        pressReceiver.releasePointerCapture(pointerId);
        return true;
      }
      // A transfer is safe only if it names a receiver we have already proved.
      return target.hasPointerCapture(pointerId) ||
        receiver.hasPointerCapture(pointerId) || !!control?.hasPointerCapture(pointerId);
    },
    dispose() {
      observer.abort();
      if (pressReceiver?.hasPointerCapture(pointerId)) pressReceiver.releasePointerCapture(pointerId);
    }
  };
}`;

/** Verify the receiver from the top-level renderer, including any intervening frame owners. */
export async function verifyPointerReceiver(
  send: Send,
  point: PointerPoint,
  target: PointerTarget,
  capture?: PointerCaptureCheck
): Promise<void> {
  const captureId = capture?.objectId;
  const association = [
    target.controlObjectId ? { objectId: target.controlObjectId } : { value: null },
    { value: target.controlObjectId !== undefined },
  ];
  const arming = capture && !captureId;
  const { result: visibility, exceptionDetails } = (await send('Runtime.callFunctionOn', {
    objectId: target.objectId,
    functionDeclaration: arming
      ? ARM_CAPTURE
      : 'function() { return this.ownerDocument.visibilityState; }',
    ...(arming ? { arguments: association } : {}),
    returnByValue: !arming,
  })) as { result?: { value?: string; objectId?: string }; exceptionDetails?: unknown };
  if (exceptionDetails)
    throw new CapabilityError('pointer_receiver', 'Could not inspect the pointer receiver');
  if (capture && arming) {
    if (!visibility?.objectId)
      throw new CapabilityError('pointer_receiver', 'Could not arm pointer capture verification');
    capture.objectId = visibility.objectId;
  } else if (visibility?.value !== 'visible' && visibility?.value !== 'hidden') {
    throw new CapabilityError('pointer_receiver', 'Cannot establish document visibility');
  }
  const viewport = await getPointerViewport(send);
  if (
    point.x < 0 ||
    point.y < 0 ||
    point.x >= viewport.clientWidth ||
    point.y >= viewport.clientHeight
  )
    throw new ActionabilityError('Pointer point is outside the visible viewport', 'hitTarget');

  let hit: { backendNodeId?: number; frameId?: string };
  try {
    // Chrome takes document CSS coordinates here, while Input takes viewport CSS coordinates.
    hit = (await send('DOM.getNodeForLocation', {
      x: point.x + viewport.pageX,
      y: point.y + viewport.pageY,
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: false,
    })) as typeof hit;
  } catch (error) {
    if (error instanceof Error && /no node found at given location/i.test(error.message))
      throw new ActionabilityError('No pointer receiver at the intended point', 'hitTarget');
    throw error;
  }
  if (!hit.backendNodeId || !hit.frameId)
    throw new CapabilityError('pointer_receiver', 'Chrome returned no pointer receiver identity');

  if (!target.frameId || hit.frameId === target.frameId) {
    const exact =
      hit.backendNodeId === target.backendNodeId && target.controlObjectId === undefined;
    if (exact && !captureId) return;
    let actual: string | undefined;
    try {
      if (exact) {
        actual = target.objectId;
      } else {
        const { object } = (await send('DOM.resolveNode', {
          backendNodeId: hit.backendNodeId,
          ...(target.contextId === undefined ? {} : { executionContextId: target.contextId }),
        })) as { object?: { objectId?: string } };
        actual = object?.objectId;
      }
      if (actual) {
        const { result } = (await send('Runtime.callFunctionOn', {
          objectId: target.objectId,
          functionDeclaration: `function(receiver, control, verifyLabel, capture) {
            ${POINTER_RECEIVER_RELATION}
            if (!bpReceivesPointer(this, receiver, control, verifyLabel)) return false;
            return capture && !capture.verify(receiver) ? 'capture' : true;
          }`,
          arguments: [
            { objectId: actual },
            ...association,
            captureId ? { objectId: captureId } : { value: null },
          ],
          returnByValue: true,
        })) as { result?: { value?: boolean | string } };
        if (result?.value === true) return;
        if (result?.value === 'capture') {
          throw new ActionabilityError(
            'Pointer capture escaped the intended receiver',
            'hitTarget'
          );
        }
      }
    } catch (error) {
      // An ancestor frame can supply the hit in a different JavaScript world.
      if (
        !(
          error instanceof Error &&
          /same javascript world|different document|another document/i.test(error.message)
        )
      )
        throw error;
    } finally {
      if (actual && actual !== target.objectId && actual !== target.controlObjectId)
        await send('Runtime.releaseObject', { objectId: actual }).catch(() => {});
    }
  }

  const { node } = (await send('DOM.describeNode', { backendNodeId: hit.backendNodeId })) as {
    node?: { localName: string; attributes?: string[] };
  };
  const covering = node && coveringElement(node);
  const name = covering ? ` <${covering.tag}>${covering.id ? `#${covering.id}` : ''}` : '';
  throw new ActionabilityError(
    `Intended pointer receiver is blocked by${name || ' another element'}`,
    'hitTarget',
    covering
  );
}
