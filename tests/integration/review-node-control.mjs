import assert from 'node:assert/strict';
import { createNodeTransportFactory } from '../../src/adapters/node/transport.ts';
import { connect } from '../../src/index.ts';
import { checkFillDeadline } from '../utils/review-deadline.ts';

const browser = await connect({
  provider: 'generic',
  wsUrl: process.argv[2],
  transportFactory: await createNodeTransportFactory(),
});
let p;
try {
  p = await browser.newPage();
  await p.goto(process.argv[3]);
  const s = await p.snapshot();
  const ref = s.interactiveElements.find((e) => e.role === 'textbox').ref;
  await p.evaluate('history.pushState({},"","?spa=1");true');
  await assert.rejects(p.fill(`ref:${ref}`, 'wrong stale', { timeout: 500 }));
  assert.equal(await p.evaluate('document.querySelector("#value").value'), 'leaf original');
  await checkFillDeadline(p);
  console.log('NODE CONTROL PASS stale-ref and slow-action deadline');
} finally {
  try {
    if (p) {
      await p.close();
      await browser.cdpClient.send('Target.closeTarget', { targetId: p.targetId }, null);
      const deadline = Date.now() + 5000;
      let exists = true;
      while (exists && Date.now() < deadline) {
        exists = (await browser.listTargets()).some((t) => t.targetId === p.targetId);
        if (exists) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(exists, false, 'Owned target must disappear after close');
    }
  } finally {
    await browser.close();
  }
}
