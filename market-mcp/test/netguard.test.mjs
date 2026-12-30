import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { isPublicAddress, checkUrl, guardedLookup } from '../src/netguard.mjs';
import { quote, buy } from '../src/x402.mjs';

test('non-public addresses are rejected', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', '2001:db8::1'])
    assert.equal(isPublicAddress(a), false, a);
  for (const a of ['1.1.1.1', '8.8.8.8', '104.21.0.1', '2606:4700::1111', '::ffff:8.8.8.8'])
    assert.equal(isPublicAddress(a), true, a);
});

test('checkUrl refuses bad schemes, credentials and literal private hosts', () => {
  for (const u of ['http://example.com/', 'file:///etc/passwd', 'ftp://example.com/', 'https://u:p@example.com/',
    'https://127.0.0.1/', 'https://[::1]/', 'https://169.254.169.254/latest/meta-data/', 'https://localhost/',
    'https://foo.localhost/', 'https://[::ffff:127.0.0.1]/', 'https://2130706433/', 'https://0x7f.1/'])
    assert.throws(() => checkUrl(u), /Refused/, u);
  assert.doesNotThrow(() => checkUrl('https://producer.dfmi.app/market-report'));
});

test('DFMI_ALLOWED_HOSTS restricts hosts', () => {
  process.env.DFMI_ALLOWED_HOSTS = '.dfmi.app,example.org';
  try {
    assert.doesNotThrow(() => checkUrl('https://producer.dfmi.app/x'));
    assert.doesNotThrow(() => checkUrl('https://example.org/x'));
    assert.throws(() => checkUrl('https://evil.example.com/x'), /DFMI_ALLOWED_HOSTS/);
    assert.throws(() => checkUrl('https://dfmi.app.evil.com/x'), /DFMI_ALLOWED_HOSTS/);
  } finally { delete process.env.DFMI_ALLOWED_HOSTS; }
});

test('guarded DNS lookup refuses names that resolve to loopback', async () => {
  const err = await new Promise(r => guardedLookup('localhost', {}, e => r(e)));
  assert.match(err?.message ?? '', /non-public/);
});

test('quote and buy never reach a loopback server (the PoC case)', async () => {
  let hits = 0;
  const srv = createServer((q, s) => { hits++; s.end('INTERNAL_FIXTURE_KEY=secret'); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    for (const u of [`http://127.0.0.1:${port}/private`, `https://127.0.0.1:${port}/private`, `https://localhost:${port}/private`])
      await assert.rejects(quote(u), /Refused/, u);
    await assert.rejects(buy(`https://localhost:${port}/private`, {}), /Refused/);
    assert.equal(hits, 0);
  } finally { srv.close(); }
});

test('redirects are not followed', async () => {
  process.env.DFMI_ALLOW_PRIVATE_NETWORK = '1';
  let target = 0;
  const srv = createServer((q, s) => {
    if (q.url === '/r') { s.writeHead(302, { location: '/secret' }); return s.end(); }
    target++; s.end('secret');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const q = await quote(`http://127.0.0.1:${srv.address().port}/r`);
    assert.equal(q.status, 302);
    assert.equal(target, 0);
  } finally { srv.close(); delete process.env.DFMI_ALLOW_PRIVATE_NETWORK; }
});
