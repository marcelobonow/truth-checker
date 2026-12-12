import test from 'node:test';
import assert from 'node:assert/strict';
import { rewriteLinks } from '../src/links.js';

test('rewriteLinks: Twitter e X viram a API do FxTwitter, com o link original', () => {
  assert.equal(
    rewriteLinks('olha https://x.com/fulano/status/123456789?s=20 aqui'),
    'olha https://api.fxtwitter.com/fulano/status/123456789 (link original: https://x.com/fulano/status/123456789?s=20) aqui',
  );
  assert.equal(
    rewriteLinks('https://mobile.twitter.com/i/web/status/42'),
    'https://api.fxtwitter.com/i/status/42 (link original: https://mobile.twitter.com/i/web/status/42)',
  );
  assert.equal(rewriteLinks('<https://twitter.com/a_b/status/7>'), '<https://api.fxtwitter.com/a_b/status/7 (link original: https://twitter.com/a_b/status/7)>');
});

test('rewriteLinks: Instagram vira kkinstagram, sem parâmetros de rastreio', () => {
  assert.equal(
    rewriteLinks('https://www.instagram.com/reel/AbC_d-1/?igsh=xyz'),
    'https://kkinstagram.com/reel/AbC_d-1/ (link original: https://www.instagram.com/reel/AbC_d-1/?igsh=xyz)',
  );
  assert.equal(
    rewriteLinks('https://instagram.com/p/XYZ'),
    'https://kkinstagram.com/p/XYZ/ (link original: https://instagram.com/p/XYZ)',
  );
});

test('rewriteLinks: TikTok, Reddit e Bluesky', () => {
  assert.equal(
    rewriteLinks('https://www.tiktok.com/@user/video/123?lang=pt'),
    'https://tnktok.com/@user/video/123 (link original: https://www.tiktok.com/@user/video/123?lang=pt)',
  );
  assert.equal(rewriteLinks('https://vm.tiktok.com/ZMabc/'), 'https://vm.tnktok.com/ZMabc/ (link original: https://vm.tiktok.com/ZMabc/)');
  assert.equal(
    rewriteLinks('https://www.reddit.com/r/brasil/comments/abc/titulo/'),
    'https://rxddit.com/r/brasil/comments/abc/titulo/ (link original: https://www.reddit.com/r/brasil/comments/abc/titulo/)',
  );
  assert.equal(
    rewriteLinks('https://bsky.app/profile/a.bsky.social/post/3kxyz'),
    'https://fxbsky.app/profile/a.bsky.social/post/3kxyz (link original: https://bsky.app/profile/a.bsky.social/post/3kxyz)',
  );
});

test('rewriteLinks: mantém links desconhecidos, perfis e texto vazio', () => {
  assert.equal(rewriteLinks('https://example.com/x https://x.com/fulano'), 'https://example.com/x https://x.com/fulano');
  assert.equal(rewriteLinks(''), '');
  assert.equal(rewriteLinks(undefined), undefined);
});
