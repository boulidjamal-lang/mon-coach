/* Tests des Edge Functions Supabase du Pro (supabase/functions), exécutées
   sous Node avec des doubles de Supabase, Stripe et Gemini : on vérifie la
   logique (essais gratuits, Pro, remboursement, signature Stripe, états
   d'abonnement, membres fondateurs) sans rien déployer.
   Lancer : node --test --experimental-strip-types --import ./tests/fonctions/chargeur.mjs tests/fonctions.test.js */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

// Une base Supabase en mémoire : tables et fonctions SQL utilisées par les fonctions.
function fausseBase() {
  const tables = { abonnements: [], usages_ia: [], withings_jetons: [], admins: [], analyses_ia: [] };
  const comptes = { 'jeton-libre': 'u-libre', 'jeton-pro': 'u-pro', 'jeton-fondateur': 'u-fondateur', 'jeton-admin': 'u-admin' };
  const client = {
    tables,
    auth: { getUser: async jeton => ({ data: { user: comptes[jeton] ? { id: comptes[jeton] } : null } }) },
    from(nom) {
      const filtres = [];
      const lignes = () => tables[nom].filter(l => filtres.every(([c, v]) => l[c] === v));
      const absente = () => ({ data: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${nom}' in the schema cache` } });
      const requete = {
        select() { return requete; },
        eq(c, v) { filtres.push([c, v]); return requete; },
        limit() { return requete; },
        // « await requete » : toutes les lignes qui passent les filtres.
        then(ok, ko) { return Promise.resolve(tables[nom] ? { data: lignes().map(l => ({ ...l })), error: null } : absente()).then(ok, ko); },
        insert: async ligne => {
          if (!tables[nom]) return absente();
          if (tables[nom].some(l => l.id === ligne.id)) return { error: { code: '23505', message: 'duplicate key value' } };
          tables[nom].push(JSON.parse(JSON.stringify(ligne)));
          return { error: null };
        },
        // Une table supprimée de « tables » répond comme une table absente du serveur.
        maybeSingle: async () => (tables[nom] ? { data: lignes()[0] || null, error: null }
          : { data: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${nom}' in the schema cache` } }),
        upsert: async ligne => {
          const i = tables[nom].findIndex(l => l.utilisateur === ligne.utilisateur);
          if (i >= 0) tables[nom][i] = { ...tables[nom][i], ...ligne }; else tables[nom].push({ ...ligne });
          return { error: null };
        },
        delete() {
          return { eq: async (c, v) => { for (let i = tables[nom].length - 1; i >= 0; i--) if (tables[nom][i][c] === v) tables[nom].splice(i, 1); return { error: null }; } };
        },
        update(valeurs) {
          return { eq: async (c, v) => { tables[nom].filter(l => l[c] === v).forEach(l => Object.assign(l, valeurs)); return { error: null }; } };
        }
      };
      return requete;
    },
    async rpc(nom, a) {
      const mois = new Date().toISOString().slice(0, 7) + '-01';
      let u = tables.usages_ia.find(l => l.utilisateur === a.p_utilisateur && l.mois === mois);
      if (nom === 'compter_usage_ia') {
        if (!u) { u = { utilisateur: a.p_utilisateur, mois, nombre: 0 }; tables.usages_ia.push(u); }
        if (u.nombre >= a.p_limite) return { data: null, error: null };
        u.nombre += 1;
        return { data: u.nombre, error: null };
      }
      if (nom === 'rendre_usage_ia') { if (u) u.nombre = Math.max(0, u.nombre - 1); return { data: null, error: null }; }
      // Le bail d'une analyse suivie : prise seulement si elle attend et que personne ne la tient.
      if (nom === 'prendre_analyse_ia') {
        const l = (tables.analyses_ia || []).find(x => x.id === a.p_id);
        if (!l || l.etat !== 'attente' || (l.prise_le && Date.now() - new Date(l.prise_le).getTime() < a.p_bail_s * 1000)) return { data: [], error: null };
        l.prise_le = new Date().toISOString(); l.passes = (l.passes || 0) + 1;
        return { data: [{ ...l }], error: null };
      }
      throw new Error('rpc inconnue ' + nom);
    }
  };
  return client;
}

async function chargerFonction(nom, env, base, stripe) {
  let gestionnaire = null;
  globalThis.Deno = { env: { get: k => env[k] }, serve: h => { gestionnaire = h; } };
  // Un client ouvert avec la session d'un compte (clé publique + son jeton) :
  // est_admin() y répond pour ce compte-là (base.estAdmin : ses jetons).
  globalThis.__doubles = { createClient: (url, cle, options) => {
    const session = options && options.global && options.global.headers && options.global.headers.Authorization;
    if (!session) return base;
    const jeton = session.replace(/^Bearer\s+/i, '');
    return Object.assign(Object.create(base), { rpc: async nom => (nom === 'est_admin'
      ? { data: (base.estAdmin || []).includes(jeton), error: null } : { data: null, error: { message: 'rpc inconnue ' + nom } }) });
  }, Stripe: stripe };
  const url = pathToFileURL(path.join(__dirname, '..', 'supabase', 'functions', nom, 'index.ts')).href + '?' + Math.random();
  await import(url);
  return gestionnaire;
}

const envIA = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service', GEMINI_API_KEY: 'cle-secrete' };
const appelIA = (h, jeton, methode = 'POST', corps = { parts: [{ text: 'Bonjour' }], modele: 'gemini-3.5-flash' }) =>
  h(new Request('https://x.supabase.co/functions/v1/ia', { method: methode, headers: { Authorization: 'Bearer ' + jeton }, body: methode === 'POST' ? JSON.stringify(corps) : undefined }))
    .then(async r => ({ status: r.status, corps: await r.json() }));

test('fonction « ia » : 3 essais par mois sans Pro, puis Pro requis ; la clé Gemini ne quitte pas le serveur', async () => {
  const base = fausseBase();
  const appels = [];
  globalThis.fetch = async (url, o) => { appels.push({ url, cle: o.headers['x-goog-api-key'] }); return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), { status: 200 }); };
  const h = await chargerFonction('ia', envIA, base);
  assert.deepEqual((await appelIA(h, 'jeton-libre', 'GET')).corps, { pret: true, pro: false, restant: 3, suivi: true });
  const reponses = [];
  for (let i = 0; i < 4; i++) reponses.push(await appelIA(h, 'jeton-libre'));
  assert.deepEqual(reponses.map(r => [r.status, r.corps.restant]), [[200, 2], [200, 1], [200, 0], [402, 0]]);
  assert.equal(reponses[3].corps.code, 'pro_requis');
  assert.equal(appels.length, 3, 'le 4e essai ne part pas chez Gemini');
  assert.match(appels[0].url, /models\/gemini-3\.5-flash:generateContent$/);
  assert.equal(appels[0].cle, 'cle-secrete');
  // Sans connexion : refusé.
  assert.equal((await appelIA(h, 'jeton-inconnu')).status, 401);
});

test('fonction « ia » : Pro sans limite pratique ; un échec de Gemini rend l\'essai ; abonnement expiré = plus Pro', async () => {
  const base = fausseBase();
  const fin = new Date(Date.now() + 86400e3).toISOString();
  base.tables.abonnements.push({ utilisateur: 'u-pro', formule: 'an', statut: 'actif', fin });
  base.tables.abonnements.push({ utilisateur: 'u-libre', formule: 'mois', statut: 'actif', fin: new Date(Date.now() - 1000).toISOString() });
  let reponseGemini = 200;
  globalThis.fetch = async () => new Response(JSON.stringify(reponseGemini === 200 ? { candidates: [] } : { error: { message: 'surchargé' } }), { status: reponseGemini });
  const h = await chargerFonction('ia', envIA, base);
  for (let i = 0; i < 5; i++) assert.equal((await appelIA(h, 'jeton-pro')).status, 200);
  assert.deepEqual((await appelIA(h, 'jeton-pro', 'GET')).corps, { pret: true, pro: true, restant: null, suivi: true });
  // L'abonnement de « u-libre » est fini : 3 essais comme tout le monde, et un échec ne compte pas.
  reponseGemini = 503;
  const echec = await appelIA(h, 'jeton-libre');
  assert.deepEqual([echec.status, echec.corps.restant], [503, 3]);
  reponseGemini = 200;
  assert.equal((await appelIA(h, 'jeton-libre')).corps.restant, 2);
  // Gemini injoignable (panne réseau, délai dépassé) : réponse 504 propre, et l'essai est rendu lui aussi.
  const fetchNormal = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  const muet = await appelIA(h, 'jeton-libre');
  assert.deepEqual([muet.status, muet.corps.restant, /n'a pas répondu à temps/.test(muet.corps.erreur)], [504, 2, true]);
  globalThis.fetch = fetchNormal;
  assert.equal((await appelIA(h, 'jeton-libre')).corps.restant, 1, "l'essai n'a pas été consommé par la panne");
  // Modèle inconnu : celui de l'appli. Demande vide : refusée.
  assert.equal((await appelIA(h, 'jeton-pro', 'POST', { parts: [] })).status, 400);
});

test('fonction « ia » : chaque réponse demandée compte pour un essai ; plusieurs réponses seulement pour la photo ; consigne de rôle imposée par tâche ; tâche inconnue refusée', async () => {
  const base = fausseBase();
  base.tables.abonnements.push({ utilisateur: 'u-pro', formule: 'an', statut: 'actif', fin: new Date(Date.now() + 864e5).toISOString() });
  const corps = [];
  globalThis.fetch = async (url, o) => { corps.push(JSON.parse(o.body)); return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'a' }] } }, { content: { parts: [{ text: 'b' }] } }] }), { status: 200 }); };
  const h = await chargerFonction('ia', envIA, base);
  const usage = u => { const l = base.tables.usages_ia.find(x => x.utilisateur === u); return l ? l.nombre : 0; };
  // Pro : 3 réponses pour une photo = 3 essais ; une autre tâche n'en a qu'une, même si elle en demande 9.
  let r = await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: 'photo' }], modele: 'gemini-3.5-flash', tache: 'photo', candidats: 3 });
  assert.deepEqual([r.status, r.corps.candidates.length, usage('u-pro')], [200, 2, 3]);
  r = await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: 'journée' }], tache: 'journee', candidats: 9 });
  assert.deepEqual([r.status, usage('u-pro')], [200, 4]);
  assert.deepEqual(corps.map(c => c.generationConfig || null), [{ candidateCount: 3 }, null]);
  assert.match(corps[0].systemInstruction.parts[0].text, /reconnaître les aliments/);
  assert.match(corps[1].systemInstruction.parts[0].text, /analyser la journée/);
  // Sans tâche (ancienne appli) : la consigne générale ; tâche inconnue : refusée, rien de compté.
  r = await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: 'texte' }] });
  assert.equal(r.status, 200);
  assert.match(corps[2].systemInstruction.parts[0].text, /Hors sujet/);
  r = await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: 'texte' }], tache: 'chatbot' });
  assert.deepEqual([r.status, r.corps.erreur, usage('u-pro')], [400, 'Tâche inconnue.', 5]);
  // Contenus : une image acceptée, deux refusées, autre chose refusé.
  const img = { inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } };
  assert.equal((await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: 'photo' }, img], tache: 'photo' })).status, 200);
  assert.equal((await appelIA(h, 'jeton-pro', 'POST', { parts: [img, img], tache: 'photo' })).corps.erreur, 'Une seule photo par demande.');
  assert.equal((await appelIA(h, 'jeton-pro', 'POST', { parts: [{ fileData: { fileUri: 'x' } }], tache: 'photo' })).status, 400);
  // Compte gratuit : 3 réponses épuisent les 3 essais ; la demande suivante est refusée sans rien compter.
  r = await appelIA(h, 'jeton-libre', 'POST', { parts: [{ text: 'photo' }], tache: 'photo', candidats: 3 });
  assert.deepEqual([r.status, r.corps.restant, usage('u-libre')], [200, 0, 3]);
  r = await appelIA(h, 'jeton-libre', 'POST', { parts: [{ text: 'photo' }], tache: 'photo' });
  assert.deepEqual([r.status, r.corps.code, usage('u-libre')], [402, 'pro_requis', 3]);
});

test('fonction « ia » : un échec de Gemini rend les essais et ne renvoie jamais son message brut ; le refus de plusieurs réponses reste reconnaissable', async () => {
  const base = fausseBase();
  base.tables.abonnements.push({ utilisateur: 'u-pro', formule: 'an', statut: 'actif', fin: new Date(Date.now() + 864e5).toISOString() });
  let reponse = { status: 400, corps: { error: { message: 'candidateCount must be 1 for this model', details: 'secret interne' } } };
  globalThis.fetch = async () => new Response(JSON.stringify(reponse.corps), { status: reponse.status });
  const h = await chargerFonction('ia', envIA, base);
  let r = await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: 'photo' }], tache: 'photo', candidats: 3 });
  assert.deepEqual([r.status, r.corps.erreur, JSON.stringify(r.corps).includes('secret interne')], [400, 'Plusieurs candidats refusés par le modèle.', false]);
  assert.equal(base.tables.usages_ia.find(x => x.utilisateur === 'u-pro').nombre, 0, 'les 3 essais sont rendus');
  reponse = { status: 503, corps: { error: { message: 'overloaded, internal trace 0xdead' } } };
  r = await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: 'x' }], tache: 'journee' });
  assert.deepEqual([r.status, /0xdead/.test(JSON.stringify(r.corps))], [503, false]);
});

test('fonction « ia » : le programme sur mesure passe avec toute la bibliothèque d\'exercices, même sans tâche (app iPhone du build 33) ; les autres tâches restent bornées ; sans tâche, la photo garde ses 3 réponses', async () => {
  const base = fausseBase();
  base.tables.abonnements.push({ utilisateur: 'u-pro', formule: 'an', statut: 'actif', fin: new Date(Date.now() + 864e5).toISOString() });
  const corps = [];
  globalThis.fetch = async (url, o) => { corps.push(JSON.parse(o.body)); return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'a' }] } }] }), { status: 200 }); };
  const h = await chargerFonction('ia', envIA, base);
  // 823 exercices « identifiant|nom|groupe|matériel » : environ 67 000 caractères, plus la consigne.
  const programme = 'x'.repeat(70_000);
  assert.equal((await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: programme }], tache: 'programme' })).status, 200);
  assert.equal((await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: programme }] })).status, 200);
  let r = await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: programme }], tache: 'journee' });
  assert.deepEqual([r.status, r.corps.erreur], [400, 'Demande trop longue.']);
  r = await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: 'y'.repeat(150_001) }], tache: 'programme' });
  assert.deepEqual([r.status, r.corps.erreur], [400, 'Demande trop longue.']);
  // Sans tâche, l\'ancienne appli demande 3 réponses pour une photo : elle les obtient.
  r = await appelIA(h, 'jeton-pro', 'POST', { parts: [{ text: 'photo' }], candidats: 3 });
  assert.equal(r.status, 200);
  assert.deepEqual(corps.at(-1).generationConfig, { candidateCount: 3 });
  assert.equal(corps.length, 3);
});

test('fonction « ia » : sans clé Gemini sur le serveur, rien n\'est compté', async () => {
  const base = fausseBase();
  const h = await chargerFonction('ia', { ...envIA, GEMINI_API_KEY: '' }, base);
  assert.equal((await appelIA(h, 'jeton-libre', 'GET')).corps.pret, false);
  assert.equal((await appelIA(h, 'jeton-libre')).status, 503);
  assert.equal(base.tables.usages_ia.length, 0);
});

/* --- Analyse suivie : le serveur relance l'IA lui-même ------------------------------------------------------ */
const ID1 = '11111111-1111-4111-8111-111111111111', ID2 = '22222222-2222-4222-8222-222222222222';
const envSuivi = { ...envIA, IA_SUIVI_DELAIS_MS: '15,15', IA_SUIVI_BUDGET_MS: '4000' };
const photo = (suivi, plus = {}) => ({ parts: [{ text: 'mon repas' }], modele: 'gemini-3.5-flash', tache: 'photo', candidats: 3, suivi, ...plus });
// Attend la fin des relances de fond (elles peuvent en lancer d'autres).
async function finDuFond() {
  for (let k = 0; k < 50; k++) {
    const enCours = globalThis.__suiviIA || [];
    globalThis.__suiviIA = [];
    if (!enCours.length) return;
    await Promise.all(enCours);
  }
}
const bonne = { candidates: [{ content: { parts: [{ text: '{"aliments":[]}' }] } }] };
const usageDe = (base, u) => { const l = base.tables.usages_ia.find(x => x.utilisateur === u); return l ? l.nombre : 0; };

test("analyse suivie : l'IA répond du premier coup — le résultat revient tout de suite ET reste gardé (l'appli partie en arrière-plan le retrouve) ; la demande (la photo) est vidée", async () => {
  const base = fausseBase();
  globalThis.__suiviIA = [];
  globalThis.fetch = async () => new Response(JSON.stringify(bonne), { status: 200 });
  const h = await chargerFonction('ia', envSuivi, base);
  assert.equal((await appelIA(h, 'jeton-libre', 'GET')).corps.suivi, true, 'le serveur annonce qu\'il sait suivre une analyse');
  const r = await appelIA(h, 'jeton-libre', 'POST', photo(ID1));
  assert.deepEqual([r.status, r.corps.suivi, r.corps.candidates.length, r.corps.restant], [200, ID1, 1, 0]);
  const ligne = base.tables.analyses_ia[0];
  assert.deepEqual([ligne.etat, ligne.utilisateur, JSON.stringify(ligne.demande), ligne.resultat.candidates.length, ligne.prise_le], ['prete', 'u-libre', '{}', 1, null]);
  // L'appli qui n'a pas reçu la réponse la redemande : le résultat gardé, sans rien recompter.
  const encore = await appelIA(h, 'jeton-libre', 'POST', { continuer: ID1 });
  assert.deepEqual([encore.status, encore.corps.candidates.length, usageDe(base, 'u-libre')], [200, 1, 3]);
  // La même demande renvoyée telle quelle : pareil.
  const renvoi = await appelIA(h, 'jeton-libre', 'POST', photo(ID1));
  assert.deepEqual([renvoi.status, usageDe(base, 'u-libre'), base.tables.analyses_ia.length], [200, 3, 1]);
  // Identifiant mal formé : refusé, rien de compté en plus.
  assert.equal((await appelIA(h, 'jeton-pro', 'POST', photo('pas-un-identifiant'))).status, 400);
  assert.equal(usageDe(base, 'u-pro'), 0);
});

test("analyse suivie : IA surchargée — l'appli reçoit « en attente », le serveur relance seul jusqu'à réussir, les essais ne sont comptés qu'une fois ; un refus net arrête tout et rend les essais", async () => {
  const base = fausseBase();
  globalThis.__suiviIA = [];
  let appels = 0, reponses = [503, 0, 429, 200];
  globalThis.fetch = async () => {
    const statut = reponses[Math.min(appels++, reponses.length - 1)];
    if (statut === 0) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(statut === 200 ? bonne : { error: { message: 'trace interne 0xdead' } }), { status: statut });
  };
  const h = await chargerFonction('ia', envSuivi, base);
  let r = await appelIA(h, 'jeton-libre', 'POST', photo(ID1));
  assert.deepEqual([r.status, r.corps.etat, r.corps.suivi, r.corps.restant], [202, 'attente', ID1, 0]);
  await finDuFond();
  let ligne = base.tables.analyses_ia.find(l => l.id === ID1);
  assert.deepEqual([ligne.etat, ligne.essais, appels, usageDe(base, 'u-libre')], ['prete', 4, 4, 3], 'surcharge, panne, quota à la minute : relancés jusqu\'à la réponse');
  assert.equal(JSON.stringify(ligne).includes('0xdead'), false, 'le message brut de Google ne sort jamais');
  // L'appli revient : elle relit le résultat.
  r = await appelIA(h, 'jeton-libre', 'POST', { continuer: ID1 });
  assert.deepEqual([r.status, r.corps.candidates.length], [200, 1]);
  // Un autre compte ne peut ni la lire ni la relancer.
  assert.equal((await appelIA(h, 'jeton-pro', 'POST', { continuer: ID1 })).status, 404);
  // Refus net de l'IA après une surcharge : échec dit, essais rendus.
  base.tables.abonnements.push({ utilisateur: 'u-pro', formule: 'an', statut: 'actif', fin: new Date(Date.now() + 864e5).toISOString() });
  appels = 0; reponses = [503, 400];
  r = await appelIA(h, 'jeton-pro', 'POST', photo(ID2, { candidats: 1 }));
  assert.equal(r.status, 202);
  await finDuFond();
  ligne = base.tables.analyses_ia.find(l => l.id === ID2);
  assert.deepEqual([ligne.etat, ligne.erreur, usageDe(base, 'u-pro')], ['echec', "L'IA n'a pas pu répondre.", 0]);
  r = await appelIA(h, 'jeton-pro', 'POST', { continuer: ID2 });
  assert.deepEqual([r.status, r.corps.etat, r.corps.erreur], [502, 'echec', "L'IA n'a pas pu répondre."]);
});

test("analyse suivie : un passage qui arrive au bout de son temps passe le relais au suivant (les relances continuent appli fermée) ; l'appli peut l'arrêter (essais rendus) ; trop vieille, elle est abandonnée", async () => {
  const base = fausseBase();
  globalThis.__suiviIA = [];
  let gemini = 0, relais = 0, h = null, reussirA = 7;
  globalThis.fetch = async (url, o) => {
    // La fonction se rappelle elle-même, avec la clé du serveur.
    if (String(url).startsWith(envIA.SUPABASE_URL + '/functions/v1/ia')) {
      relais++;
      assert.equal(o.headers.Authorization, 'Bearer ' + envIA.SUPABASE_SERVICE_ROLE_KEY);
      return h(new Request(String(url), { method: 'POST', headers: o.headers, body: o.body }));
    }
    gemini++;
    return new Response(JSON.stringify(gemini >= reussirA ? bonne : {}), { status: gemini >= reussirA ? 200 : 503 });
  };
  // Un budget de 300 ms et 120 ms entre deux essais : chaque passage ne fait que quelques essais.
  h = await chargerFonction('ia', { ...envIA, IA_SUIVI_DELAIS_MS: '120', IA_SUIVI_BUDGET_MS: '300' }, base);
  let r = await appelIA(h, 'jeton-libre', 'POST', photo(ID1, { candidats: 1 }));
  assert.equal(r.status, 202);
  await finDuFond();
  let ligne = base.tables.analyses_ia.find(l => l.id === ID1);
  assert.equal(ligne.etat, 'prete');
  assert.ok(relais >= 1 && ligne.passes >= 2, `le relais est passé (${relais} relais, ${ligne.passes} passages)`);
  assert.equal(usageDe(base, 'u-libre'), 1, 'un seul essai compté malgré les passages');
  // Un inconnu ne peut pas se faire passer pour le relais.
  assert.equal((await appelIA(h, 'jeton-inconnu', 'POST', { continuer: ID1, interne: true })).status, 401);
  // Arrêtée par l'appli pendant l'attente : essais rendus, plus de relance.
  gemini = 0; reussirA = 1e9;
  h = await chargerFonction('ia', { ...envIA, IA_SUIVI_DELAIS_MS: '60', IA_SUIVI_BUDGET_MS: '100000' }, base);
  r = await appelIA(h, 'jeton-libre', 'POST', photo(ID2, { candidats: 2 }));
  assert.deepEqual([r.status, usageDe(base, 'u-libre')], [202, 3]);
  r = await appelIA(h, 'jeton-libre', 'POST', { annuler: ID2 });
  assert.deepEqual([r.status, r.corps.etat, r.corps.restant], [200, 'annulee', 2]);
  await finDuFond();
  ligne = base.tables.analyses_ia.find(l => l.id === ID2);
  assert.deepEqual([ligne.etat, usageDe(base, 'u-libre')], ['annulee', 1]);
  const apresArret = gemini;
  await new Promise(ok => setTimeout(ok, 200));
  assert.equal(gemini, apresArret, "plus aucun essai après l'arrêt");
  // Trop vieille (20 minutes sans réponse) : abandonnée au passage suivant, essais rendus.
  const ID3 = '33333333-3333-4333-8333-333333333333';
  base.tables.analyses_ia.push({ id: ID3, utilisateur: 'u-libre', etat: 'attente', demande: { parts: [{ text: 'x' }], modele: 'gemini-3.5-flash', candidats: 1, tache: 'photo' }, comptes: 1, essais: 9, passes: 3, prise_le: null, cree_le: new Date(Date.now() - 21 * 60000).toISOString() });
  base.tables.usages_ia.find(x => x.utilisateur === 'u-libre').nombre = 2;
  r = await appelIA(h, 'jeton-libre', 'POST', { continuer: ID3 });
  await finDuFond();
  ligne = base.tables.analyses_ia.find(l => l.id === ID3);
  assert.deepEqual([ligne.etat, /malgré plusieurs essais/.test(ligne.erreur), usageDe(base, 'u-libre')], ['echec', true, 1]);
});

test("analyse suivie : sans la table (SQL pas à jour), le serveur l'annonce et répond comme avant", async () => {
  const base = fausseBase();
  delete base.tables.analyses_ia;
  globalThis.__suiviIA = [];
  let statut = 200;
  globalThis.fetch = async () => new Response(JSON.stringify(statut === 200 ? bonne : {}), { status: statut });
  const h = await chargerFonction('ia', envSuivi, base);
  assert.equal((await appelIA(h, 'jeton-libre', 'GET')).corps.suivi, false);
  let r = await appelIA(h, 'jeton-libre', 'POST', photo(ID1, { candidats: 1 }));
  assert.deepEqual([r.status, r.corps.suivi, r.corps.candidates.length, r.corps.restant], [200, undefined, 1, 2]);
  statut = 503;
  r = await appelIA(h, 'jeton-libre', 'POST', photo(ID2, { candidats: 1 }));
  assert.deepEqual([r.status, r.corps.restant], [503, 2], 'échec comme avant : essai rendu');
});

// Un double de Stripe : signature « bonne » acceptée, abonnements gardés en mémoire.
function fauxStripe(abonnements) {
  class Stripe {
    constructor() {
      this.webhooks = { constructEventAsync: async (corps, signature) => { if (signature !== 'bonne') throw new Error('mauvaise signature'); return JSON.parse(corps); } };
      this.subscriptions = { retrieve: async id => abonnements[id] };
    }
    static createFetchHttpClient() { return {}; }
    static createSubtleCryptoProvider() { return {}; }
  }
  return Stripe;
}
const envStripe = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service', STRIPE_SECRET_KEY: 'sk', STRIPE_WEBHOOK_SECRET: 'whsec' };
const evenement = (h, type, objet, signature = 'bonne') => h(new Request('https://x.supabase.co/functions/v1/stripe-webhook', {
  method: 'POST', headers: { 'Stripe-Signature': signature }, body: JSON.stringify({ type, data: { object: objet } })
})).then(r => r.status);

test('webhook Stripe : essai, paiement, résiliation, fin ; signature vérifiée ; un fondateur le reste', async () => {
  const base = fausseBase();
  base.tables.abonnements.push({ utilisateur: 'u-fondateur', formule: 'fondateur', statut: 'actif', fin: null });
  const dans14j = Math.floor(Date.now() / 1000) + 14 * 86400;
  const abonnements = {
    sub_1: { id: 'sub_1', status: 'trialing', cancel_at_period_end: false, customer: 'cus_1', trial_end: dans14j,
      items: { data: [{ price: { recurring: { interval: 'year' } }, current_period_end: dans14j }] } },
    sub_2: { id: 'sub_2', status: 'active', cancel_at_period_end: false, customer: 'cus_2', current_period_end: dans14j,
      items: { data: [{ price: { recurring: { interval: 'month' } } }] } }
  };
  const h = await chargerFonction('stripe-webhook', envStripe, base, fauxStripe(abonnements));
  const ligne = u => base.tables.abonnements.find(l => l.utilisateur === u);

  assert.equal(await evenement(h, 'checkout.session.completed', { mode: 'subscription', client_reference_id: 'u-libre', subscription: 'sub_1' }, 'fausse'), 400);
  assert.equal(ligne('u-libre'), undefined);

  assert.equal(await evenement(h, 'checkout.session.completed', { mode: 'subscription', client_reference_id: 'u-libre', subscription: 'sub_1' }), 200);
  assert.deepEqual([ligne('u-libre').formule, ligne('u-libre').statut, ligne('u-libre').client_stripe, ligne('u-libre').fin], ['an', 'essai', 'cus_1', new Date(dans14j * 1000).toISOString()]);

  // Fin de l'essai : payé ; puis résilié (Pro jusqu'à la fin de la période) ; puis terminé.
  await evenement(h, 'customer.subscription.updated', { ...abonnements.sub_1, status: 'active' });
  assert.equal(ligne('u-libre').statut, 'actif');
  await evenement(h, 'customer.subscription.updated', { ...abonnements.sub_1, status: 'active', cancel_at_period_end: true });
  assert.equal(ligne('u-libre').statut, 'annule');
  await evenement(h, 'customer.subscription.updated', { ...abonnements.sub_1, status: 'past_due' });
  assert.equal(ligne('u-libre').statut, 'impaye');
  await evenement(h, 'customer.subscription.deleted', { ...abonnements.sub_1, status: 'canceled' });
  assert.equal(ligne('u-libre').statut, 'expire');

  // Abonnement pas encore relié à un compte : ignoré.
  assert.equal(await evenement(h, 'customer.subscription.updated', { ...abonnements.sub_2 }), 200);
  assert.equal(base.tables.abonnements.length, 2);

  // Un fondateur qui paie quand même : toujours fondateur, sans fin.
  await evenement(h, 'checkout.session.completed', { mode: 'subscription', client_reference_id: 'u-fondateur', subscription: 'sub_2' });
  assert.deepEqual([ligne('u-fondateur').formule, ligne('u-fondateur').statut, ligne('u-fondateur').fin, ligne('u-fondateur').client_stripe], ['fondateur', 'actif', null, 'cus_2']);
});

// Apple : une vraie clé ES256 de test et une fausse App Store Server API
// (production, puis bac à sable), qui renvoie des JWS lisibles.
const { generateKeyPairSync, verify: verifierSignature } = require('crypto');
function cleAppleTest() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { pem: privateKey.export({ type: 'pkcs8', format: 'pem' }), publicKey };
}
const jws = contenu => ['e30', Buffer.from(JSON.stringify(contenu)).toString('base64url'), 'signature'].join('.');
function fausseApiApple(abonnements, journal) {
  return async (url, o) => {
    journal.push({ url: String(url), auth: o && o.headers && o.headers.Authorization });
    const m = String(url).match(/^https:\/\/api\.storekit(-sandbox)?\.itunes\.apple\.com\/inApps\/v1\/subscriptions\/(\d+)$/);
    const a = m && abonnements[m[2]];
    if (!a || a.env !== (m[1] ? 'Sandbox' : 'Production')) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({ bundleId: a.bundleId || 'com.jambou.askesis', data: [{ lastTransactions: [{
      status: a.status, signedTransactionInfo: jws(a.transaction), signedRenewalInfo: jws(a.renouvellement || { autoRenewStatus: 1 }) }] }] }), { status: 200 });
  };
}
const envApple = cle => ({ SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service', APPLE_IAP_KEY_ID: 'KEY123',
  APPLE_IAP_ISSUER_ID: 'issuer-1', APPLE_IAP_PRIVATE_KEY: cle.pem, APPLE_BUNDLE_ID: 'com.jambou.askesis' });
const achatApple = (h, jeton, corps) => h(new Request('https://x.supabase.co/functions/v1/achats-apple', {
  method: 'POST', headers: jeton ? { Authorization: 'Bearer ' + jeton } : {}, body: JSON.stringify(corps)
})).then(async r => ({ status: r.status, corps: await r.json() }));

test('achats Apple : achat vérifié chez Apple et relié au compte ; jeton ES256 valide ; transaction d\'un autre compte refusée', async () => {
  const base = fausseBase();
  const cle = cleAppleTest(), journal = [];
  const dans1an = Date.now() + 365 * 86400e3;
  globalThis.fetch = fausseApiApple({
    1000: { env: 'Production', status: 1, transaction: { transactionId: '1000', originalTransactionId: '900', productId: 'askesis.pro.an', expiresDate: dans1an, appAccountToken: 'U-LIBRE' } },
    2000: { env: 'Sandbox', status: 1, transaction: { transactionId: '2000', originalTransactionId: '1900', productId: 'askesis.pro.mois', expiresDate: dans1an, appAccountToken: 'u-pro', offerType: 1, offerDiscountType: 'FREE_TRIAL' } }
  }, journal);
  const h = await chargerFonction('achats-apple', envApple(cle), base);
  const r = await achatApple(h, 'jeton-libre', { transactionId: '1000' });
  assert.deepEqual([r.status, r.corps.pro, r.corps.statut], [200, true, 'actif']);
  const ligne = base.tables.abonnements.find(l => l.utilisateur === 'u-libre');
  assert.deepEqual([ligne.formule, ligne.source, ligne.transaction_apple], ['an', 'apple', '900']);
  // Le jeton envoyé à Apple : un JWT ES256 que la clé publique vérifie.
  const [e, c, s] = journal[0].auth.replace('Bearer ', '').split('.');
  assert.deepEqual(JSON.parse(Buffer.from(e, 'base64url')), { alg: 'ES256', kid: 'KEY123', typ: 'JWT' });
  const charge = JSON.parse(Buffer.from(c, 'base64url'));
  assert.deepEqual([charge.iss, charge.aud, charge.bid], ['issuer-1', 'appstoreconnect-v1', 'com.jambou.askesis']);
  assert.ok(charge.exp - charge.iat <= 3600);
  assert.ok(verifierSignature('sha256', Buffer.from(e + '.' + c), { key: cle.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
  // Bac à sable (TestFlight) après un 404 en production ; essai gratuit.
  const r2 = await achatApple(h, 'jeton-pro', { transactionId: '2000' });
  assert.deepEqual([r2.status, r2.corps.statut], [200, 'essai']);
  assert.ok(journal.some(j => /storekit-sandbox/.test(j.url)));
  // La transaction de quelqu'un d'autre : refusée, rien d'écrit.
  const avant = JSON.stringify(base.tables.abonnements);
  assert.equal((await achatApple(h, 'jeton-pro', { transactionId: '1000' })).status, 403);
  assert.equal(JSON.stringify(base.tables.abonnements), avant);
  // Sans connexion, transaction farfelue, transaction inconnue chez Apple.
  assert.equal((await achatApple(h, null, { transactionId: '1000' })).status, 401);
  assert.equal((await achatApple(h, 'jeton-libre', { transactionId: 'abc' })).status, 400);
  assert.equal((await achatApple(h, 'jeton-libre', { transactionId: '555' })).status, 404);
});

test('achats Apple : notifications d\'Apple (résiliation, expiration) ; un fondateur le reste ; serveur non configuré', async () => {
  const base = fausseBase();
  const cle = cleAppleTest(), journal = [];
  base.tables.abonnements.push({ utilisateur: 'u-fondateur', formule: 'fondateur', statut: 'actif', fin: null });
  const abonnements = { 1000: { env: 'Production', status: 1, renouvellement: { autoRenewStatus: 0 },
    transaction: { transactionId: '1000', originalTransactionId: '900', productId: 'askesis.pro.mois', expiresDate: Date.now() + 20 * 86400e3, appAccountToken: 'u-libre' } } };
  globalThis.fetch = fausseApiApple(abonnements, journal);
  const h = await chargerFonction('achats-apple', envApple(cle), base);
  const notifier = id => h(new Request('https://x.supabase.co/functions/v1/achats-apple', { method: 'POST',
    body: JSON.stringify({ signedPayload: jws({ notificationType: 'DID_CHANGE_RENEWAL_STATUS', data: { signedTransactionInfo: jws({ transactionId: id }) } }) }) })).then(r => r.status);
  const statut = u => base.tables.abonnements.find(l => l.utilisateur === u).statut;
  assert.equal(await notifier('1000'), 200);
  assert.equal(statut('u-libre'), 'annule'); // renouvellement coupé : Pro jusqu'à la fin de la période
  abonnements[1000].status = 2;
  assert.equal(await notifier('1000'), 200);
  assert.equal(statut('u-libre'), 'expire');
  // Un fondateur qui s'abonne quand même via Apple reste fondateur.
  abonnements[3000] = { env: 'Production', status: 1, transaction: { transactionId: '3000', originalTransactionId: '2900', productId: 'askesis.pro.an', expiresDate: Date.now() + 86400e3, appAccountToken: 'u-fondateur' } };
  assert.equal((await achatApple(h, 'jeton-fondateur', { transactionId: '3000' })).status, 200);
  const f = base.tables.abonnements.find(l => l.utilisateur === 'u-fondateur');
  assert.deepEqual([f.formule, f.transaction_apple], ['fondateur', '2900']);
  // Clé Apple pas encore posée sur le serveur : 503, Apple n'est pas appelé.
  const h2 = await chargerFonction('achats-apple', { ...envApple(cle), APPLE_IAP_PRIVATE_KEY: '' }, base);
  const n = journal.length;
  assert.equal((await achatApple(h2, 'jeton-libre', { transactionId: '1000' })).status, 503);
  assert.equal(journal.length, n);
});

/* ---- Balance Withings : la fonction « withings » garde secret et jetons côté serveur (SEC-03, SEC-08) ---- */
const envWithings = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service', WITHINGS_CLIENT_SECRET: 'secret-withings' };
const appelWithings = async (h, jeton, corps, methode = 'POST', origine) => {
  const entetes = { Authorization: 'Bearer ' + jeton };
  if (origine) entetes.Origin = origine;
  const r = await h(new Request('https://x.supabase.co/functions/v1/withings', { method: methode, headers: entetes, body: methode === 'POST' ? JSON.stringify(corps) : undefined }));
  return { status: r.status, corps: await r.json(), entetes: Object.fromEntries(r.headers) };
};

test('fonction « withings » : session exigée, origines de l\'appli seulement, balance réservée à Pro, actions bornées', async () => {
  const base = fausseBase();
  globalThis.fetch = async () => { throw new Error('Withings ne doit pas être appelé'); };
  const h = await chargerFonction('withings', envWithings, base);
  // Sans session : 401. GET : 405. Site tiers : 403, même avec une session valable.
  assert.equal((await appelWithings(h, 'jeton-inconnu', { action: 'etat' })).status, 401);
  assert.equal((await appelWithings(h, 'jeton-pro', { action: 'etat' }, 'GET')).status, 405);
  assert.equal((await appelWithings(h, 'jeton-pro', { action: 'etat' }, 'POST', 'https://pirate.example')).status, 403);
  // Origine de l'appli : renvoyée telle quelle (CORS) ; sans origine (serveur à serveur) : la première.
  const ok = await appelWithings(h, 'jeton-pro', { action: 'etat' }, 'POST', 'capacitor://localhost');
  assert.deepEqual([ok.status, ok.corps, ok.entetes['access-control-allow-origin'], ok.entetes['vary']], [200, { connecte: false, autorise: false }, 'capacitor://localhost', 'Origin']);
  assert.equal((await appelWithings(h, 'jeton-pro', { action: 'etat' })).entetes['access-control-allow-origin'], 'https://boulidjamal-lang.github.io');
  const pre = await h(new Request('https://x.supabase.co/functions/v1/withings', { method: 'OPTIONS', headers: { Origin: 'https://boulidjamal-lang.github.io' } }));
  assert.deepEqual([pre.status, pre.headers.get('access-control-allow-origin')], [200, 'https://boulidjamal-lang.github.io']);
  // Sans Pro : relier, importer ou lire sont refusés (402) ; l'état et la déconnexion restent libres.
  for (const action of ['connecter', 'mesures', 'importer']) {
    const r = await appelWithings(h, 'jeton-libre', { action, code: 'abc' });
    assert.deepEqual([r.status, r.corps.code], [402, 'pro_requis'], action);
  }
  assert.deepEqual((await appelWithings(h, 'jeton-libre', { action: 'deconnecter' })).corps, { connecte: false });
  // Action inconnue, code manquant, demande illisible : 400 ; demande trop lourde : 413.
  base.tables.abonnements.push({ utilisateur: 'u-pro', formule: 'an', statut: 'actif', fin: null });
  assert.equal((await appelWithings(h, 'jeton-pro', { action: 'danser' })).status, 400);
  assert.equal((await appelWithings(h, 'jeton-pro', { action: 'connecter' })).status, 400);
  assert.equal((await h(new Request('https://x.supabase.co/functions/v1/withings', { method: 'POST', headers: { Authorization: 'Bearer jeton-pro' }, body: '{oups' }))).status, 400);
  assert.equal((await appelWithings(h, 'jeton-pro', { action: 'importer', access_token: 'a'.repeat(20000), refresh_token: 'b', expire_le: 1 })).status, 413);
  // Sans secret côté serveur : 503, et Withings n'est jamais appelé.
  const sans = await chargerFonction('withings', { ...envWithings, WITHINGS_CLIENT_SECRET: undefined }, base);
  assert.equal((await appelWithings(sans, 'jeton-pro', { action: 'connecter', code: 'c' })).status, 503);
});

test("fonction « withings » : l'administrateur y a accès sans abonnement (est_admin lu avec sa session, sinon la table admins) ; sans table « abonnements », la balance est ouverte à tous, comme l'appli", async () => {
  globalThis.fetch = async () => { throw new Error('Withings ne doit pas être appelé'); };
  const lire = async (h, jeton) => {
    const etat = await appelWithings(h, jeton, { action: 'etat' });
    // Sans balance reliée, « mesures » s'arrête avant Withings : 409 si l'accès est ouvert, 402 sinon.
    const mesures = await appelWithings(h, jeton, { action: 'mesures' });
    return [etat.corps.autorise, mesures.status, mesures.corps.code || null];
  };
  // est_admin() répond pour la session du compte : l'administrateur passe, un compte gratuit non.
  const base = fausseBase();
  base.estAdmin = ['jeton-admin'];
  const h = await chargerFonction('withings', { ...envWithings, SUPABASE_ANON_KEY: 'publique' }, base);
  assert.deepEqual(await lire(h, 'jeton-admin'), [true, 409, null]);
  assert.deepEqual(await lire(h, 'jeton-libre'), [false, 402, 'pro_requis']);
  // Sans clé publique : la table admins décide.
  const base2 = fausseBase();
  base2.tables.admins.push({ utilisateur: 'u-admin' });
  const h2 = await chargerFonction('withings', envWithings, base2);
  assert.deepEqual(await lire(h2, 'jeton-admin'), [true, 409, null]);
  assert.deepEqual(await lire(h2, 'jeton-libre'), [false, 402, 'pro_requis']);
  // Un abonnement Pro valable ouvre l'accès, un abonnement terminé non.
  base2.tables.abonnements.push({ utilisateur: 'u-libre', formule: 'mois', statut: 'actif', fin: new Date(Date.now() - 864e5).toISOString() });
  assert.deepEqual(await lire(h2, 'jeton-libre'), [false, 402, 'pro_requis']);
  base2.tables.abonnements[0].fin = new Date(Date.now() + 864e5).toISOString();
  assert.deepEqual(await lire(h2, 'jeton-libre'), [true, 409, null]);
  // Le SQL Pro pas encore exécuté (table absente) : rien n'est réservé.
  const base3 = fausseBase();
  delete base3.tables.abonnements;
  const h3 = await chargerFonction('withings', envWithings, base3);
  assert.deepEqual(await lire(h3, 'jeton-libre'), [true, 409, null]);
});

test('fonction « withings » : avec « depuis », toutes les pesées depuis cette date (un an au plus), page après page ; sans, les 10 dernières', async () => {
  const base = fausseBase();
  base.tables.abonnements.push({ utilisateur: 'u-pro', formule: 'an', statut: 'actif', fin: new Date(Date.now() + 864e5).toISOString() });
  base.tables.withings_jetons.push({ utilisateur: 'u-pro', access_token: 'acces', refresh_token: 'refresh', expire_le: new Date(Date.now() + 36e5).toISOString(), userid: '42' });
  const urls = [];
  const groupe = k => ({ date: 1700000000 + k * 86400, measures: [{ type: 1, value: 80000 + k, unit: -3 }] });
  globalThis.fetch = async url => {
    urls.push(String(url));
    const p = new URL(String(url)).searchParams;
    if (!p.get('startdate')) return new Response(JSON.stringify({ status: 0, body: { measuregrps: Array.from({ length: 12 }, (_, k) => groupe(k)) } }));
    return new Response(JSON.stringify(p.get('offset')
      ? { status: 0, body: { measuregrps: [groupe(20), groupe(21)], more: 0 } }
      : { status: 0, body: { measuregrps: Array.from({ length: 11 }, (_, k) => groupe(k)), more: 1, offset: 11 } }));
  };
  const h = await chargerFonction('withings', envWithings, base);
  // Sans « depuis » : l'appel d'avant, inchangé, et les 10 dernières.
  let r = await appelWithings(h, 'jeton-pro', { action: 'mesures' });
  assert.equal(r.corps.body.measuregrps.length, 10);
  assert.match(urls[0], /\?action=getmeas&meastypes=1%2C6%2C76%2C88%2C77&category=1$/);
  // Avec : la date de départ, la page suivante, tout, du plus récent au plus ancien.
  const depuis = Math.floor(Date.now() / 1000) - 90 * 86400;
  r = await appelWithings(h, 'jeton-pro', { action: 'mesures', depuis });
  assert.equal(r.status, 200);
  assert.equal(new URL(urls[1]).searchParams.get('startdate'), String(depuis));
  assert.equal(new URL(urls[2]).searchParams.get('offset'), '11');
  assert.deepEqual(r.corps.body.measuregrps.map(g => (g.date - 1700000000) / 86400), [21, 20, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  // Plus d'un an en arrière : ramené à un an.
  await appelWithings(h, 'jeton-pro', { action: 'mesures', depuis: 1 });
  const an = Number(new URL(urls[3]).searchParams.get('startdate'));
  assert.ok(Math.abs(an - (Date.now() / 1000 - 366 * 86400)) < 60, String(an));
});

test('fonction « withings » : le code OAuth est échangé avec l\'URL de retour du serveur, les jetons restent sur le serveur, les pesées sont lues et le jeton rafraîchi sans que l\'appli en voie un', async () => {
  const base = fausseBase();
  base.tables.abonnements.push({ utilisateur: 'u-pro', formule: 'an', statut: 'actif', fin: new Date(Date.now() + 864e5).toISOString() });
  const appels = [];
  let refusRefresh = false;
  globalThis.fetch = async (url, o) => {
    appels.push({ url: String(url), corps: o && o.body ? Object.fromEntries(new URLSearchParams(o.body)) : null, auth: o && o.headers ? o.headers.Authorization : undefined });
    if (/v2\/oauth2/.test(String(url))) {
      const p = Object.fromEntries(new URLSearchParams(o.body));
      if (p.grant_type === 'refresh_token' && refusRefresh) return new Response(JSON.stringify({ status: 401, error: 'invalid refresh' }));
      return new Response(JSON.stringify({ status: 0, body: { access_token: 'acces-' + p.grant_type, refresh_token: 'refresh-' + p.grant_type, expires_in: 10800, userid: 42 } }));
    }
    return new Response(JSON.stringify({ status: 0, body: { measuregrps: [
      { date: 1700000000, measures: [{ type: 1, value: 80500, unit: -3 }] },
      { date: 1700086400, measures: [{ type: 1, value: 80100, unit: -3 }, { type: 6, value: 181, unit: -1 }] }] } }));
  };
  const h = await chargerFonction('withings', envWithings, base);
  const jetons = base.tables.withings_jetons;
  // Relier : le code part avec le secret et l'URL de retour du serveur (pas celle de la demande) ; la réponse ne contient aucun jeton.
  let r = await appelWithings(h, 'jeton-pro', { action: 'connecter', code: 'code-123', redirect_uri: 'https://pirate.example/' });
  assert.deepEqual([r.status, r.corps], [200, { connecte: true }]);
  assert.deepEqual(appels[0].corps, { action: 'requesttoken', client_id: '3341d599f2c93e3b754d28ae6fbd69af0e259f1127d2c12c738991dccb012924', client_secret: 'secret-withings',
    grant_type: 'authorization_code', code: 'code-123', redirect_uri: 'https://boulidjamal-lang.github.io/mon-coach/' });
  assert.deepEqual([jetons.length, jetons[0].utilisateur, jetons[0].access_token, jetons[0].refresh_token, jetons[0].userid], [1, 'u-pro', 'acces-authorization_code', 'refresh-authorization_code', '42']);
  assert.ok(new Date(jetons[0].expire_le).getTime() > Date.now() + 10_000_000, 'expiration gardée en date');
  assert.deepEqual((await appelWithings(h, 'jeton-pro', { action: 'etat' })).corps, { connecte: true, autorise: true });
  // Pesées : le jeton valable sert tel quel ; la plus récente d'abord ; le format Withings est conservé.
  r = await appelWithings(h, 'jeton-pro', { action: 'mesures' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.corps.body.measuregrps.map(g => g.date), [1700086400, 1700000000]);
  assert.match(appels[1].url, /wbsapi\.withings\.net\/measure\?action=getmeas&meastypes=1%2C6%2C76%2C88%2C77&category=1$/);
  assert.equal(appels[1].auth, 'Bearer acces-authorization_code');
  assert.ok(!JSON.stringify(r.corps).includes('acces-'), 'aucun jeton ne sort');
  // Jeton expiré : rafraîchi d'abord, gardé, puis les pesées.
  jetons[0].expire_le = new Date(Date.now() - 1000).toISOString();
  r = await appelWithings(h, 'jeton-pro', { action: 'mesures' });
  assert.equal(r.status, 200);
  assert.deepEqual([appels[2].corps.grant_type, appels[2].corps.refresh_token, appels[3].auth], ['refresh_token', 'refresh-authorization_code', 'Bearer acces-refresh_token']);
  assert.equal(jetons[0].access_token, 'acces-refresh_token');
  // Rafraîchissement refusé (longue inactivité) : la connexion est oubliée et l'appli le sait.
  jetons[0].expire_le = new Date(Date.now() - 1000).toISOString();
  refusRefresh = true;
  r = await appelWithings(h, 'jeton-pro', { action: 'mesures' });
  assert.deepEqual([r.status, r.corps.connecte, jetons.length], [409, false, 0]);
  // Importer le jeton d'une ancienne version : gardé une fois ; un second import ne remplace pas ; un jeton illisible est refusé.
  r = await appelWithings(h, 'jeton-pro', { action: 'importer', access_token: 'ancien', refresh_token: 'ancien-r', expire_le: Date.now() + 60000, userid: 7 });
  assert.deepEqual([r.status, r.corps, jetons[0].access_token, jetons[0].userid], [200, { connecte: true }, 'ancien', '7']);
  await appelWithings(h, 'jeton-pro', { action: 'importer', access_token: 'autre', refresh_token: 'autre-r', expire_le: Date.now() + 60000 });
  assert.equal(jetons[0].access_token, 'ancien');
  assert.equal((await appelWithings(h, 'jeton-pro', { action: 'importer', access_token: 'x' })).status, 400);
  // Déconnecter : plus rien, et les pesées le disent.
  assert.deepEqual((await appelWithings(h, 'jeton-pro', { action: 'deconnecter' })).corps, { connecte: false });
  assert.deepEqual([jetons.length, (await appelWithings(h, 'jeton-pro', { action: 'mesures' })).status], [0, 409]);
  // Withings refuse le code : rien n'est gardé, l'appli reçoit un message, pas la réponse brute.
  globalThis.fetch = async () => new Response(JSON.stringify({ status: 503, error: 'Invalid Params: secret interne' }));
  r = await appelWithings(h, 'jeton-pro', { action: 'connecter', code: 'mauvais' });
  assert.deepEqual([r.status, jetons.length, /secret interne/.test(JSON.stringify(r.corps))], [502, 0, false]);
});
