/** Disposable server. Observe committed requests independently of browser receipts. */
export function reliabilityFixtures(pages = new Map<string, string>()) {
  const posts = new Map<string, number>();
  const orders = new Map<string, string>();
  const response = {
    delay: 450,
    status: 200,
    reject: false,
    loseReply: false,
    /** Replaces the delay: the reply waits until the test settles this promise. */
    hold: undefined as Promise<void> | undefined,
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const order = /^\/orders\/(\d+)\/save$/.exec(pathname)?.[1];
      if (
        (order || pathname === '/save' || pathname.startsWith('/save/')) &&
        request.method === 'POST'
      ) {
        const key = order ?? (search || `?${pathname.slice('/save/'.length)}`);
        posts.set(key, (posts.get(key) ?? 0) + 1);
        const { delay, status, reject, loseReply, hold } = response;
        await (hold ?? Bun.sleep(delay));
        const code = key.includes('reject') ? 503 : status;
        const ok = code === 200 && !reject;
        if (order) orders.set(order, ok ? 'Saved' : 'Rejected');
        if (loseReply) {
          // Deliver headers but truncate the body after commit. Closing a
          // reused socket before headers can make Chrome resend the POST itself.
          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode('{"ok":'));
              await Bun.sleep(40);
              controller.error(new Error('Fixture lost reply after commit'));
            },
          });
          return new Response(body, {
            status: code,
            headers: {
              'Content-Type': 'application/json',
              Connection: 'close',
            },
          });
        }
        return Response.json({ ok }, { status: code });
      }
      if (pathname === '/report')
        return new Response(csv, {
          headers: {
            'Content-Type': 'text/csv',
            'Content-Disposition': 'attachment; filename="report.csv"',
          },
        });
      const body =
        pathname === '/orders'
          ? ['17', '42']
              .map(
                (id) => `
        <div id="order-${id}" data-order-id="${id}">
          <button class="save" onclick="log.push('${id}');fetch('/orders/${id}/save',{method:'POST'})
            .then(r=>r.json()).then(r=>this.nextElementSibling.textContent=r.ok?'Saved':'Rejected')
            .catch(()=>{})">Save</button>
          <span class="state status">${orders.get(id) ?? 'Idle'}</span>
        </div>`
              )
              .join('')
          : pages.get(pathname);
      if (!body) return new Response('Missing fixture', { status: 404 });
      return new Response(
        `<!doctype html><meta charset="utf-8"><body><script>window.log=[];window.sent=[];{const send=fetch;window.fetch=(...a)=>{const r=send(...a);sent.push(r);return r}}</script>${body}`,
        { headers: { 'Content-Type': 'text/html' } }
      );
    },
  });
  return { server, base: server.url.origin, posts, orders, response };
}

export const csv = 'order,total\n100,20\n';
