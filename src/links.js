// Links de sites que o web_fetch não consegue ler (exigem login ou
// JavaScript) são trocados por espelhos que entregam o conteúdo direto, antes
// de o texto ir para o modelo. O link original fica entre parênteses para a
// resposta poder citá-lo. Os espelhos são serviços de terceiros: se um parar,
// basta trocar ou remover a regra aqui.

const TAIL = String.raw`[^\s<>()\[\]"']*`; // resto da URL (query, fragmento)

const RULES = [
  // Twitter/X: API JSON do FxTwitter (texto, autor, data, mídia, tweet citado).
  {
    pattern: new RegExp(String.raw`https?://(?:www\.|mobile\.)?(?:twitter|x)\.com/(?:i/web|([A-Za-z0-9_]{1,15}))/status(?:es)?/(\d+)${TAIL}`, 'gi'),
    rewrite: (_url, user, id) => `https://api.fxtwitter.com/${user ?? 'i'}/status/${id}`,
  },
  // Instagram: posts, reels e IGTV pelo kkinstagram (sem login).
  {
    pattern: new RegExp(String.raw`https?://(?:www\.)?instagram\.com/((?:[A-Za-z0-9_.]+/)?(?:p|reels?|tv)/[A-Za-z0-9_-]+)/?${TAIL}`, 'gi'),
    rewrite: (_url, path) => `https://kkinstagram.com/${path}/`,
  },
  // TikTok: tnktok (mesmo caminho, inclusive links curtos vm./vt.).
  {
    pattern: new RegExp(String.raw`https?://((?:www\.|vm\.|vt\.|m\.)?)tiktok\.com(/[^\s<>()\[\]"'?#]*)${TAIL}`, 'gi'),
    rewrite: (_url, sub, path) => `https://${sub === 'www.' || sub === 'm.' ? '' : sub}tnktok.com${path}`,
  },
  // Reddit: rxddit (posts e comentários sem a parede de login).
  {
    pattern: new RegExp(String.raw`https?://(?:www\.|old\.|new\.)?reddit\.com(/r/[^\s<>()\[\]"'?#]+)${TAIL}`, 'gi'),
    rewrite: (_url, path) => `https://rxddit.com${path}`,
  },
  // Bluesky: fxbsky.
  {
    pattern: new RegExp(String.raw`https?://bsky\.app(/profile/[^\s<>()\[\]"'?#]+/post/[A-Za-z0-9]+)${TAIL}`, 'gi'),
    rewrite: (_url, path) => `https://fxbsky.app${path}`,
  },
];

// Troca cada link conhecido por "<espelho> (link original: <url>)".
export function rewriteLinks(text) {
  if (!text) return text;
  return RULES.reduce((result, { pattern, rewrite }) => result.replace(pattern, (url, ...groups) => {
    const mirror = rewrite(url, ...groups.slice(0, -2));
    return `${mirror} (link original: ${url})`;
  }), text);
}
