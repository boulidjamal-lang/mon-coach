/* Faux serveur Supabase au niveau HTTP (connexion, tables, fonctions SQL, fonctions Edge, stockage), branché sur
   les routes de Playwright : la page y parle avec la VRAIE bibliothèque supabase-js et son propre fetch
   (fetchSupabase), comme en production. Sert aux parcours de bout en bout de tests/pile.test.js.
   - comptes : ajouterCompte(email, motDePasse, { meta, confirme }) ;
   - tables : table('journees') rend les lignes (filtres eq/gt/in…, upsert sur conflit) ;
   - rpc[nom] et fonctions[nom] : réponses des fonctions SQL et Edge ;
   - etat : panne (réseau coupé), lenteurMs, confirmationEmail, limiteEmail. */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS',
  'access-control-expose-headers': 'content-range, x-total-count',
};
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');

function creerFauxSupabase() {
  const comptes = new Map();          // email -> { id, email, password, user_metadata, confirme }
  const jetons = new Map();           // access_token -> id
  const rafraichis = new Map();       // refresh_token -> id
  const tables = new Map();           // table -> lignes
  const journal = [];                 // toutes les demandes
  const rpc = {};                     // nom -> (args, uid) => valeur | { __erreur: {...}, __statut }
  const fonctions = {};               // nom -> (corps, uid, methode) => valeur | { __statut, __corps }
  const etat = { panne: false, lenteurMs: 0, lenteurPour: null, erreur500: null, confirmationEmail: false, n: 0 };
  const cles = { journees: 'utilisateur,jour', profil: 'utilisateur', pseudos: 'utilisateur' };

  const table = n => { if (!tables.has(n)) tables.set(n, []); return tables.get(n); };
  const utilisateur = c => ({ id: c.id, aud: 'authenticated', role: 'authenticated', email: c.email, email_confirmed_at: c.confirme ? '2026-01-01T00:00:00Z' : null,
    app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: c.user_metadata || {}, identities: [{ id: c.id, user_id: c.id, provider: 'email', identity_data: { email: c.email } }],
    created_at: '2026-01-01T00:00:00Z', updated_at: new Date().toISOString() });
  function session(c, duree = 3600) {
    const exp = Math.floor(Date.now() / 1000) + duree;
    const access = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ sub: c.id, role: 'authenticated', aud: 'authenticated', email: c.email, exp, n: ++etat.n }) + '.signature';
    const refresh = 'r' + (++etat.n) + '-' + c.id;
    jetons.set(access, c.id); rafraichis.set(refresh, c.id);
    return { access_token: access, token_type: 'bearer', expires_in: duree, expires_at: exp, refresh_token: refresh, user: utilisateur(c) };
  }
  const parId = id => [...comptes.values()].find(c => c.id === id);
  function ajouterCompte(email, password, o = {}) {
    const c = { id: o.id || 'u-' + (comptes.size + 1) + '-0000-4000-8000-000000000000', email, password, user_metadata: o.meta || {}, confirme: o.confirme !== false };
    comptes.set(email.toLowerCase(), c); return c;
  }

  const valeurDe = (l, col) => {
    const m = /^(\w+)->>(\w+)$/.exec(col);
    return m ? (l[m[1]] || {})[m[2]] : l[col];
  };
  function filtrer(lignes, params) {
    for (const [col, v] of params) {
      if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(col)) continue;
      // or=(maj.gt.123,jour.in.(a,b)) : une ligne passe si l'un des termes est vrai.
      if (col === 'or') {
        const termes = v.replace(/^\(|\)$/g, '').split(/,(?![^(]*\))/).map(t => /^([\w>-]+)\.([a-z]+)\.(.*)$/s.exec(t)).filter(Boolean);
        lignes = lignes.filter(l => termes.some(([, c, op, brut]) => filtrer([l], [[c, op + '.' + brut]]).length));
        continue;
      }
      const m = /^(not\.)?(eq|neq|gt|gte|lt|lte|is|in|ilike|like)\.(.*)$/s.exec(v);
      if (!m) continue;
      const [, non, op, brut] = m;
      const test = l => {
        const x = valeurDe(l, col);
        if (op === 'eq') return String(x) === brut;
        if (op === 'neq') return String(x) !== brut;
        if (op === 'gt') return Number(x) > Number(brut) || (isNaN(Number(brut)) && String(x) > brut);
        if (op === 'gte') return Number(x) >= Number(brut) || (isNaN(Number(brut)) && String(x) >= brut);
        if (op === 'lt') return Number(x) < Number(brut) || (isNaN(Number(brut)) && String(x) < brut);
        if (op === 'lte') return Number(x) <= Number(brut) || (isNaN(Number(brut)) && String(x) <= brut);
        if (op === 'is') return brut === 'null' ? x == null : String(x) === brut;
        if (op === 'in') return brut.replace(/^\(|\)$/g, '').split(',').map(s => s.replace(/^"|"$/g, '')).includes(String(x));
        if (op === 'ilike' || op === 'like') return new RegExp('^' + brut.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/%/g, '.*') + '$', op === 'ilike' ? 'i' : '').test(String(x == null ? '' : x));
        return true;
      };
      lignes = lignes.filter(l => non ? !test(l) : test(l));
    }
    return lignes;
  }

  function json(statut, corps, entetes) {
    return { status: statut, headers: Object.assign({ 'content-type': 'application/json' }, CORS, entetes || {}), body: corps === undefined ? '' : JSON.stringify(corps) };
  }

  async function repondre(req) {
    const url = new URL(req.url());
    const methode = req.method();
    if (methode === 'OPTIONS') return { status: 204, headers: CORS, body: '' };
    const entetes = req.headers();
    const jeton = (entetes.authorization || '').replace(/^Bearer /, '');
    const uid = jetons.get(jeton) || null;
    let corps = null;
    try { corps = req.postDataJSON(); } catch (e) { corps = req.postData(); }
    const chemin = url.pathname;
    journal.push({ t: Date.now(), methode, chemin, q: url.search, uid, corps });
    if (etat.erreur500 && etat.erreur500.test(chemin)) return json(500, { message: 'Internal Server Error', code: '500' });

    // ----- Authentification -----
    if (chemin === '/auth/v1/token') {
      const type = url.searchParams.get('grant_type');
      if (type === 'password') {
        const c = comptes.get(String((corps || {}).email || '').toLowerCase());
        if (!c || c.password !== corps.password) return json(400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
        if (!c.confirme) return json(400, { code: 400, error_code: 'email_not_confirmed', msg: 'Email not confirmed' });
        return json(200, session(c));
      }
      if (type === 'refresh_token') {
        const id = rafraichis.get((corps || {}).refresh_token);
        if (!id) return json(400, { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token: Refresh Token Not Found' });
        return json(200, session(parId(id)));
      }
    }
    if (chemin === '/auth/v1/signup') {
      const email = String((corps || {}).email || '');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(400, { code: 400, error_code: 'validation_failed', msg: 'Unable to validate email address: invalid format' });
      if (String(corps.password || '').length < 6) return json(422, { code: 422, error_code: 'weak_password', msg: 'Password should be at least 6 characters.' });
      if (comptes.has(email.toLowerCase())) {
        // Confirmation par email exigée : le serveur ne dit pas que l'adresse existe (utilisateur sans identité). Sinon, il le dit.
        if (!etat.confirmationEmail) return json(422, { code: 422, error_code: 'user_already_exists', msg: 'User already registered' });
        const u = utilisateur(comptes.get(email.toLowerCase())); u.identities = []; return json(200, u);
      }
      const c = ajouterCompte(email, corps.password, { meta: corps.data || {}, confirme: !etat.confirmationEmail });
      return json(200, etat.confirmationEmail ? utilisateur(c) : session(c));
    }
    if (chemin === '/auth/v1/logout') { jetons.delete(jeton); return { status: 204, headers: CORS, body: '' }; }
    if (chemin === '/auth/v1/recover') {
      if (etat.limiteEmail) return json(429, { code: 429, error_code: 'over_email_send_rate_limit', msg: 'For security purposes, you can only request this after 43 seconds.' });
      etat.recuperations = (etat.recuperations || []).concat([(corps || {}).email]);
      return json(200, {});
    }
    if (chemin === '/auth/v1/user') {
      if (!uid) return json(401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' });
      const c = parId(uid);
      if (methode === 'PUT') {
        if (corps && corps.data) c.user_metadata = Object.assign({}, c.user_metadata, corps.data);
        if (corps && corps.password) {
          if (corps.password === c.password) return json(422, { code: 422, error_code: 'same_password', msg: 'New password should be different from the old password.' });
          c.password = corps.password;
        }
      }
      return json(200, utilisateur(c));
    }

    // ----- Fonctions SQL -----
    let m = /^\/rest\/v1\/rpc\/(\w+)$/.exec(chemin);
    if (m) {
      const f = rpc[m[1]];
      if (!f) return json(404, { code: 'PGRST202', details: null, hint: null, message: 'Could not find the function public.' + m[1] + ' in the schema cache' });
      const v = await f(corps || {}, uid);
      if (v && v.__erreur) return json(v.__statut || 400, v.__erreur);
      return json(200, v === undefined ? null : v);
    }

    // ----- Tables -----
    m = /^\/rest\/v1\/(\w+)$/.exec(chemin);
    if (m) {
      const nom = m[1], t = table(nom);
      const params = [...url.searchParams.entries()];
      const prefer = entetes.prefer || '';
      if (methode === 'GET' || methode === 'HEAD') {
        let lignes = filtrer(t, params);
        const ordre = url.searchParams.get('order');
        if (ordre) { const [col, sens] = ordre.split(',')[0].split('.'); lignes = lignes.slice().sort((a, b) => (valeurDe(a, col) > valeurDe(b, col) ? 1 : valeurDe(a, col) < valeurDe(b, col) ? -1 : 0) * (sens === 'desc' ? -1 : 1)); }
        const total = lignes.length;
        const debut = Number(url.searchParams.get('offset')) || 0;
        const limite = url.searchParams.get('limit');
        const plage = /^(\d+)-(\d+)$/.exec(entetes.range || '');
        if (plage) lignes = lignes.slice(Number(plage[1]), Number(plage[2]) + 1);
        else if (limite != null || debut) lignes = lignes.slice(debut, limite != null ? debut + Number(limite) : undefined);
        const cr = { 'content-range': (lignes.length ? '0-' + (lignes.length - 1) : '*') + '/' + total };
        if (methode === 'HEAD') return { status: 200, headers: Object.assign({}, CORS, cr), body: '' };
        if (/vnd\.pgrst\.object/.test(entetes.accept || '')) {
          if (lignes.length !== 1) return json(406, { code: 'PGRST116', details: 'The result contains ' + lignes.length + ' rows', hint: null, message: 'JSON object requested, multiple (or no) rows returned' });
          return json(200, lignes[0], cr);
        }
        return json(200, lignes, cr);
      }
      if (methode === 'POST') {
        const lignes = Array.isArray(corps) ? corps : [corps];
        const conflit = (url.searchParams.get('on_conflict') || cles[nom] || 'id').split(',');
        const fusion = /resolution=merge-duplicates/.test(prefer);
        const sorties = [];
        for (const l of lignes) {
          const i = t.findIndex(x => conflit.every(c => String(x[c]) === String(l[c])));
          if (i >= 0) {
            if (!fusion) return json(409, { code: '23505', details: null, hint: null, message: 'duplicate key value violates unique constraint "' + nom + '_pkey"' });
            t[i] = Object.assign({}, t[i], JSON.parse(JSON.stringify(l)));
            sorties.push(t[i]);
          } else { const n = JSON.parse(JSON.stringify(l)); t.push(n); sorties.push(n); }
        }
        return /return=representation/.test(prefer) ? json(201, sorties) : { status: 201, headers: CORS, body: '' };
      }
      if (methode === 'PATCH') {
        const cibles = filtrer(t, params);
        cibles.forEach(l => Object.assign(l, JSON.parse(JSON.stringify(corps || {}))));
        return /return=representation/.test(prefer) ? json(200, cibles) : { status: 204, headers: CORS, body: '' };
      }
      if (methode === 'DELETE') {
        const cibles = new Set(filtrer(t, params));
        tables.set(nom, t.filter(l => !cibles.has(l)));
        return /return=representation/.test(prefer) ? json(200, [...cibles]) : { status: 204, headers: CORS, body: '' };
      }
    }

    // ----- Fonctions Edge -----
    m = /^\/functions\/v1\/([\w-]+)$/.exec(chemin);
    if (m) {
      const f = fonctions[m[1]];
      if (!f) return json(404, { code: 'NOT_FOUND', message: 'Requested function was not found' });
      const v = await f(corps, uid, methode);
      if (v && v.__statut) return json(v.__statut, v.__corps);
      return json(200, v === undefined ? {} : v);
    }

    // ----- Stockage -----
    if (/^\/storage\/v1\/object\/list\//.test(chemin)) return json(200, []);
    if (/^\/storage\/v1\//.test(chemin)) return json(200, {});

    return json(404, { message: 'route inconnue du faux serveur : ' + methode + ' ' + chemin });
  }

  /* À brancher sur ctx.route : panne (coupure), lenteur, puis réponse. */
  async function route(r) {
    const req = r.request();
    if (etat.panne) { journal.push({ t: Date.now(), methode: req.method(), chemin: new URL(req.url()).pathname, panne: true }); return r.abort('internetdisconnected'); }
    const chemin = new URL(req.url()).pathname;
    if (etat.lenteurMs && (!etat.lenteurPour || etat.lenteurPour.test(chemin))) await new Promise(ok => setTimeout(ok, etat.lenteurMs));
    let rep;
    try { rep = await repondre(req); } catch (e) { rep = json(500, { message: 'faux serveur : ' + e.message }); }
    try { await r.fulfill(rep); } catch (e) { /* page fermée entre-temps */ }
  }

  return { comptes, tables, table, journal, rpc, fonctions, etat, ajouterCompte, route, cles, session };
}

/* Réponses par défaut d'un serveur où tout le SQL du dépôt est installé : rien à signaler, listes vides. */
function reponsesParDefaut(srv) {
  const vide = () => [];
  Object.assign(srv.rpc, {
    mon_statut_compte: () => 'actif', est_admin: () => false, noter_appareil: () => null, noter_erreur: () => null,
    gymbro_mes_liens: vide, gymbro_direct: vide, gymbro_fil: vide, gymbro_profils: vide, gymbro_saisons: vide, gymbro_respects_recus: vide,
    mes_defis: vide, chercher_aliments: vide, pseudo_disponible: () => true, gymbro_seances: vide,
    direct_publier: () => null, direct_terminer: () => null,
  });
  srv.fonctions.ia = (corps, uid, methode) => methode === 'GET' ? { pret: true, restant: 3, pro: false } : { texte: '{}' };
  srv.fonctions.withings = () => ({ connecte: false });
  return srv;
}

module.exports = { creerFauxSupabase, reponsesParDefaut };
