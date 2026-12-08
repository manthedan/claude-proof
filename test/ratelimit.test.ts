import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter, clientIp } from '../server/lib/ratelimit.ts';

test('sliding window: allows `limit` requests, then refuses until the oldest ages out', () => {
  let t = 1_000_000;
  const rl = createRateLimiter({ limit: 3, windowMs: 1000, now: () => t });
  assert.equal(rl.check('a').ok, true);   // t0
  t += 100;
  assert.equal(rl.check('a').ok, true);   // t0 + 100
  t += 100;
  const third = rl.check('a');            // t0 + 200
  assert.deepEqual([third.ok, third.remaining], [true, 0]);
  const refused = rl.check('a');
  assert.equal(refused.ok, false);
  assert.equal(refused.retryAfterMs, 800, 'until the first hit leaves the window');
  t += 799;
  assert.equal(rl.check('a').ok, false, 'still inside the window by 1 ms');
  t += 1;
  assert.equal(rl.check('a').ok, true, 'the first hit has slid out');
  assert.equal(rl.check('a').ok, false, 'only one slot was freed, and refused requests never consumed one');
  t += 100;
  assert.equal(rl.check('a').ok, true, 'the second hit has slid out');
});

test('it is a sliding window, not a fixed one', () => {
  let t = 0;
  const rl = createRateLimiter({ limit: 2, windowMs: 1000, now: () => t });
  t = 900; rl.check('k');
  t = 950; rl.check('k');
  t = 1050; // a fixed window would have reset at t = 1000
  assert.equal(rl.check('k').ok, false);
  t = 1901;
  assert.equal(rl.check('k').ok, true);
});

test('keys are independent and memory stays bounded', () => {
  let t = 0;
  const rl = createRateLimiter({ limit: 1, windowMs: 1000, now: () => t, maxKeys: 50 });
  assert.equal(rl.check('a').ok, true);
  assert.equal(rl.check('b').ok, true);
  assert.equal(rl.check('a').ok, false);
  for (let i = 0; i < 500; i++) {
    t += 1;
    rl.check(`ip-${i}`);
    assert.ok(rl.size() <= 50, `size ${rl.size()} exceeded maxKeys 50`);
  }
  t += 5000;
  rl.check('fresh');
  rl.check('another');
  assert.ok(rl.size() <= 50);
});

test('clientIp prefers x-vercel-forwarded-for / x-real-ip on Vercel and ignores spoofing from the left', () => {
  const saved = { TRUST_PROXY: process.env.TRUST_PROXY, TRUST_PROXY_HOPS: process.env.TRUST_PROXY_HOPS, VERCEL: process.env.VERCEL };
  delete process.env.TRUST_PROXY; delete process.env.TRUST_PROXY_HOPS; delete process.env.VERCEL;
  try {
    process.env.VERCEL = '1';
    assert.equal(clientIp({
      headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2', 'x-real-ip': '3.3.3.3', 'x-vercel-forwarded-for': '4.4.4.4' },
      socket: { remoteAddress: '127.0.0.1' },
    }), '4.4.4.4');
    assert.equal(clientIp({
      headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2', 'x-real-ip': '3.3.3.3' },
      socket: { remoteAddress: '127.0.0.1' },
    }), '3.3.3.3');
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('clientIp ignores forwarding headers unless a proxy is trusted', () => {
  const req = { headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } };
  const saved = { TRUST_PROXY: process.env.TRUST_PROXY, TRUST_PROXY_HOPS: process.env.TRUST_PROXY_HOPS, VERCEL: process.env.VERCEL };
  delete process.env.TRUST_PROXY; delete process.env.TRUST_PROXY_HOPS; delete process.env.VERCEL;
  try {
    assert.equal(clientIp(req), '127.0.0.1');
    process.env.TRUST_PROXY = '1';
    assert.equal(clientIp(req), '10.0.0.1', 'parses from the right with default 1 trusted hop');
    process.env.TRUST_PROXY_HOPS = '2';
    assert.equal(clientIp(req), '203.0.113.9', 'respects TRUST_PROXY_HOPS from the right');
    assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '::1' } }), '::1');
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('active quotas survive table saturation and expired keys are reclaimed', () => {
  let clock = 0;
  const limiter = createRateLimiter({ maxKeys: 1, limit: 1, windowMs: 10, now: () => clock });
  assert.ok(limiter.check('active').ok);
  assert.equal(limiter.check('new').ok, false);
  assert.equal(limiter.check('active').ok, false);
  clock = 10;
  assert.ok(limiter.check('new').ok);
});

test('IPv6 quotas group a /64 and retain individual mapped and native IPv4 addresses', () => {
  const limiter = createRateLimiter({ limit: 1 });
  assert.ok(limiter.check('2001:0db8:0:1::1').ok);
  assert.equal(limiter.check('2001:db8:0:1:ffff:ffff:ffff:ffff').ok, false);
  assert.ok(limiter.check('2001:db8:0:2::1').ok);
  for (const ip of ['192.0.2.1', '192.0.2.2', '::ffff:192.0.2.1', '::ffff:192.0.2.2']) assert.ok(limiter.check(ip).ok);
  assert.equal(limiter.check('::ffff:c000:201').ok, false);
});
