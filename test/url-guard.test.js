import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertPublicUrl, safeFetch } from '../src/url-guard.js';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const privateLookup = async () => [{ address: '10.0.0.5', family: 4 }];

test('assertPublicUrl: aceita host público', async () => {
  const url = await assertPublicUrl('https://example.com/a.png', publicLookup);
  assert.equal(url.hostname, 'example.com');
});

test('assertPublicUrl: recusa loopback, privado, link-local e localhost', async () => {
  await assert.rejects(assertPublicUrl('http://127.0.0.1/x', publicLookup));
  await assert.rejects(assertPublicUrl('http://10.1.2.3/x', publicLookup));
  await assert.rejects(assertPublicUrl('http://192.168.1.1/x', publicLookup));
  await assert.rejects(assertPublicUrl('http://172.16.0.1/x', publicLookup));
  await assert.rejects(assertPublicUrl('http://169.254.169.254/latest/meta-data', publicLookup));
  await assert.rejects(assertPublicUrl('http://[::1]/x', publicLookup));
  await assert.rejects(assertPublicUrl('http://localhost/x', publicLookup));
  await assert.rejects(assertPublicUrl('https://example.com/', privateLookup));
});

test('assertPublicUrl: recusa protocolo errado e credenciais na URL', async () => {
  await assert.rejects(assertPublicUrl('file:///etc/passwd', publicLookup));
  await assert.rejects(assertPublicUrl('ftp://example.com/x', publicLookup));
  await assert.rejects(assertPublicUrl('https://user:pass@example.com/x', publicLookup));
});

test('safeFetch: redirect para host privado é recusado', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('example.com')) {
      return { status: 302, headers: new Headers({ location: 'http://127.0.0.1/secret' }) };
    }
    throw new Error('não deveria buscar o destino privado');
  };
  await assert.rejects(safeFetch('https://example.com/redir', { fetchImpl, lookup: publicLookup }), /não público|host/);
});

test('safeFetch: segue redirect público', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (new URL(String(url)).hostname === 'example.com') {
      return { status: 302, headers: new Headers({ location: 'https://cdn.example.com/final.png' }) };
    }
    return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }) };
  };
  const res = await safeFetch('https://example.com/redir', { fetchImpl, lookup: publicLookup });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 2);
});
