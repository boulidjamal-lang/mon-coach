/* Askēsis hors ligne (service worker).
   - La page (index.html) : réseau d'abord, pour toujours avoir la dernière
     version ; la copie en cache sert sans connexion, et aussi quand le
     réseau traîne plus de 3 s (salle de sport, métro) : la version du
     réseau, si elle finit par arriver, sera là à la prochaine ouverture.
   - Nos fichiers à empreinte (assets/styles.css?v=…, données, recettes) :
     l'adresse change avec le contenu, la copie gardée de cette adresse est
     donc toujours la bonne ; une adresse nouvelle va au réseau, puis les
     anciennes copies du même fichier sont jetées. (Sans empreinte, la page
     d'une nouvelle version tournait une fois avec l'ancienne feuille de style.)
   - Nos autres fichiers (assets/, vidéos) : la copie en cache tout de suite,
     mise à jour en arrière-plan (le réseau d'abord quand l'appli se met à jour).
   - Bibliothèques et polices des CDN (versions figées) : cache d'abord.
   - Tout le reste (Supabase, OpenFoodFacts, IA…) passe sans être gardé. */
// v2 : les copies « opaques » des bibliothèques gardées avant le contrôle
// d'intégrité (9 nov. 2026) sont jetées ; Safari les refusait, et le scanner
// ne se chargeait plus (« Scanner indisponible »).
const CACHE = 'anqaa-v2';
const ATTENTE_RESEAU_MS = 3000;
const BASE = new URL('./', self.location).href;
const A_PRECHARGER = [BASE, BASE + 'index.html'];
// Les fichiers de la page (assets/styles.css, assets/donnees.js, assets/recettes.js) sont préchargés à l'adresse
// que la page leur donne, empreinte comprise : on la lit dans index.html.
const MOTIF_FICHIERS = /assets\/[\w.-]+\.(?:css|js)\?v=[0-9a-f]+/g;
const CDN = /(^|\.)(cdn\.jsdelivr\.net|unpkg\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)$/;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE)
    .then(c => Promise.all(A_PRECHARGER.map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {})))
      .then(() => c.match(BASE + 'index.html'))
      .then(page => page ? page.text() : '')
      .then(html => Promise.all([...new Set(html.match(MOTIF_FICHIERS) || [])].map(u => c.add(new Request(BASE + u, { cache: 'reload' })).catch(() => {})))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(cles => Promise.all(cles.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Une réponse partielle (vidéo lue par morceaux) ou en erreur ne se garde pas.
function gardable(req, res) {
  return res && (res.status === 200 || res.type === 'opaque') && !req.headers.has('range');
}

async function reseauDabord(e) {
  const req = e.request;
  const cache = await caches.open(CACHE);
  const reseau = fetch(req).then(res => { if (gardable(req, res)) return cache.put(req, res.clone()).then(() => res); return res; });
  // Le service worker reste en vie jusqu'à la fin du téléchargement, même
  // quand la copie en cache a déjà été servie.
  e.waitUntil(reseau.catch(() => {}));
  const copie = () => cache.match(req, { ignoreSearch: true }).then(c => c || cache.match(BASE + 'index.html'));
  let delai;
  const lent = new Promise(ok => { delai = setTimeout(() => ok('lent'), ATTENTE_RESEAU_MS); });
  try {
    const premier = await Promise.race([reseau, lent]);
    if (premier !== 'lent') { clearTimeout(delai); return premier; }
    const c = await copie();
    return c || await reseau;
  } catch (err) {
    clearTimeout(delai);
    return (await copie()) || Response.error();
  }
}

/* Fichier à empreinte : la copie de cette adresse exacte, sinon le réseau ; les copies des autres versions du même
   fichier sont alors jetées. Sans réseau, une ancienne version vaut mieux que rien. */
async function fichierAEmpreinte(req) {
  const cache = await caches.open(CACHE);
  if (req.cache !== 'reload') { const exact = await cache.match(req); if (exact) return exact; }
  try {
    const res = await fetch(req);
    if (gardable(req, res)) {
      await cache.put(req, res.clone());
      const chemin = new URL(req.url).pathname;
      const cles = await cache.keys();
      await Promise.all(cles.filter(k => k.url !== req.url && new URL(k.url).pathname === chemin).map(k => cache.delete(k)));
    }
    return res;
  } catch (err) {
    return (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true })) || Response.error();
  }
}

async function cacheEtMiseAJour(req) {
  const cache = await caches.open(CACHE);
  const enCache = await cache.match(req);
  const frais = fetch(req).then(res => { if (gardable(req, res)) cache.put(req, res.clone()); return res; }).catch(() => null);
  // Mise à jour demandée par l'appli (bandeau « Nouvelle version ») : le réseau d'abord.
  if (req.cache === 'reload') { const r = await frais; return (r && r.ok ? r : enCache) || r || Response.error(); }
  return enCache || (await frais) || Response.error();
}

/* Une bibliothèque chargée avec son empreinte (crossorigin) ne peut pas être
   servie par une copie opaque : le navigateur la refuse. On ne garde donc
   que des réponses lisibles, et une copie opaque est redemandée. */
async function cacheDabord(req) {
  const cache = await caches.open(CACHE);
  const enCache = await cache.match(req);
  if (enCache && enCache.type !== 'opaque') return enCache;
  const res = await fetch(req);
  if (res && res.ok && res.type !== 'opaque' && !req.headers.has('range')) cache.put(req, res.clone());
  return res;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    if (req.mode === 'navigate' || url.pathname.endsWith('.html') || url.href === BASE) e.respondWith(reseauDabord(e));
    else if (/^\?v=[0-9a-f]+$/.test(url.search) && !req.headers.has('range')) e.respondWith(fichierAEmpreinte(req));
    else if (!req.headers.has('range')) e.respondWith(cacheEtMiseAJour(req));
    return;
  }
  if (CDN.test(url.hostname)) e.respondWith(cacheDabord(req));
});
