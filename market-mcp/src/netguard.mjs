/**
 * netguard.mjs — outbound-request guard for the URLs a model passes to dfmi_quote / dfmi_buy (CWE-918).
 *
 * Default policy:
 *   - https only, no credentials in the URL;
 *   - the host must resolve ONLY to public unicast addresses (no loopback, private, link-local,
 *     CGNAT, multicast, reserved, documentation or IPv4-mapped/NAT64 forms of those);
 *   - the check runs inside the connection's DNS lookup, so the address that is checked is the one
 *     that is connected to (no DNS-rebinding window);
 *   - redirects are never followed.
 * Optional:
 *   - DFMI_ALLOWED_HOSTS="a.example,b.example" → only these hosts (exact match, or a subdomain of an entry
 *     written as ".example.com");
 *   - DFMI_ALLOW_PRIVATE_NETWORK=1 → turn the address checks off and allow http (local development only).
 */
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';

// Two lists: Node's BlockList matches IPv4 lookups against IPv4-mapped IPv6 rules, so mixing them would block everything.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked4.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  ['::', 128], ['::1', 128], ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked6.addSubnet(a, p, 'ipv6');

/** The IPv4 address embedded in an IPv4-mapped / -compatible / NAT64 IPv6 address, if any. */
function embeddedV4(addr) {
  const m = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (m) return m[1];
  const h = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(addr);
  if (h) { const a = parseInt(h[1], 16), b = parseInt(h[2], 16); return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`; }
  return null;
}

export function isPublicAddress(addr) {
  const fam = isIP(addr);
  if (fam === 4) return !blocked4.check(addr, 'ipv4');
  if (fam === 6) {
    const v4 = embeddedV4(addr);
    if (v4) return !blocked4.check(v4, 'ipv4');
    return !blocked6.check(addr, 'ipv6');
  }
  return false;
}

const privateAllowed = () => process.env.DFMI_ALLOW_PRIVATE_NETWORK === '1';

function hostAllowed(host) {
  const list = (process.env.DFMI_ALLOWED_HOSTS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length) return true;
  return list.some(e => e.startsWith('.') ? host.endsWith(e) : host === e);
}

/** Validate a model-supplied URL before any connection is made. Throws with a plain reason. */
export function checkUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('Refused: not a valid URL.'); }
  const priv = privateAllowed();
  if (u.protocol !== 'https:' && !(priv && u.protocol === 'http:')) throw new Error(`Refused: only https URLs are allowed (got ${u.protocol}).`);
  if (u.username || u.password) throw new Error('Refused: URLs with embedded credentials are not allowed.');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!hostAllowed(host)) throw new Error(`Refused: host ${host} is not in DFMI_ALLOWED_HOSTS.`);
  if (!priv) {
    if (host === 'localhost' || host.endsWith('.localhost')) throw new Error('Refused: local addresses are not allowed.');
    if (isIP(host) && !isPublicAddress(host)) throw new Error(`Refused: ${host} is not a public address.`);
  }
  return u;
}

/** DNS lookup that fails unless every resolved address is public; the connection uses the checked address. */
export function guardedLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  dnsLookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const bad = addrs.find(a => !isPublicAddress(a.address));
    if (bad) return cb(Object.assign(new Error(`Refused: ${hostname} resolves to non-public address ${bad.address}.`), { code: 'EDFMIBLOCKED' }));
    if (options.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}

let agent;
const dispatcher = () => (agent ??= new Agent({ connect: { lookup: guardedLookup } }));

/** fetch() for model-supplied URLs: URL check + guarded DNS + no redirects. */
export async function guardedFetch(url, init = {}) {
  checkUrl(url);
  const opts = { ...init, redirect: 'manual' };
  if (!privateAllowed()) opts.dispatcher = dispatcher();
  try {
    return await undiciFetch(url, opts);
  } catch (e) {
    const c = e?.cause;
    if (c?.code === 'EDFMIBLOCKED') throw new Error(c.message);
    throw e;
  }
}
