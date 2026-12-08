/* Parcours de bout en bout, pile complète. L'appli démarre pour de vrai (écran de démarrage, fenêtre de connexion :
   rien n'est contourné), avec la VRAIE bibliothèque de connexion (supabase-js, celle du paquet installé : même
   version et même hachage que la page) et son propre fetch, face à un faux serveur HTTP (tests/faux-supabase.js).
   Les autres tests remplacent le client par un faux : ils ne voient ni ce que la bibliothèque fait d'un jeton
   expiré, ni l'ordre réel des réponses à la connexion, ni ce qui reste d'un compte à l'autre.
   Lancer : npm test (ou node --test --test-concurrency=1 tests/pile.test.js). */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { lancerNavigateur, RACINE } = require('./outils');
const { creerFauxSupabase, reponsesParDefaut } = require('./faux-supabase');

const HTML = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
const HOTE_SUPABASE = new URL(HTML.match(/const SUPA_URL_DEFAUT = '([^']+)'/)[1]).host;
const HOTE_APPLI = 'appli.test';
const CHART_JS = path.join(RACINE, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js');
const SUPABASE_JS = path.join(RACINE, 'node_modules', '@supabase', 'supabase-js', 'dist', 'umd', 'supabase.js');
const ACCORD = { consentement: { conditions: 1, sante: true, le: '2026-01-01T00:00:00.000Z' } };

let navigateur;
before(async () => { navigateur = await lancerNavigateur(); });
after(async () => { if (navigateur) await navigateur.close(); });

/* Une appli ouverte comme par quelqu'un : { page, ctx, srv, erreurs }. Le serveur se prépare avant (comptes,
   lignes) par options.preparer(srv). */
async function ouvrir(options = {}) {
  const srv = reponsesParDefaut(creerFauxSupabase());
  const off = { produits: {}, demandes: [], muet: false };
  if (options.preparer) options.preparer(srv, off);
  const ctx = await navigateur.newContext({ viewport: { width: 393, height: 852 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  await ctx.route(/^https?:/, r => {
    const url = new URL(r.request().url());
    if (url.host === HOTE_APPLI) {
      const f = path.join(RACINE, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
      if (f.startsWith(RACINE + path.sep) && fs.existsSync(f)) return r.fulfill({ path: f });
      return r.fulfill({ status: 404, body: '' });
    }
    if (/\/npm\/chart\.js@/.test(url.href)) return r.fulfill({ path: CHART_JS, contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' } });
    if (/\/npm\/@supabase\/supabase-js@/.test(url.href)) return r.fulfill({ path: SUPABASE_JS, contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' } });
    if (url.host === HOTE_SUPABASE) return srv.route(r);
    // OpenFoodFacts : off.produits[code] (fiche), off.muet (aucune réponse), sinon « produit inconnu ».
    if (url.host === 'world.openfoodfacts.org') {
      const code = (url.pathname.match(/product\/(\d+)\.json/) || [])[1];
      off.demandes.push(code);
      if (off.muet) return;   // la demande reste en suspens, comme sur un réseau qui ne répond pas
      const fiche = off.produits[code];
      return r.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(fiche ? { status: 1, product: fiche } : { status: 0 }) });
    }
    return r.abort();
  });
  await ctx.addInitScript(() => { try { if (!localStorage.getItem('installPopupVu')) localStorage.setItem('installPopupVu', String(Date.now())); } catch (e) {} });
  const page = await ctx.newPage();
  const erreurs = [];
  page.on('pageerror', e => erreurs.push(e.message));
  await charger(page, options.adresse);
  return { page, ctx, srv, off, erreurs };
}
async function charger(page, suite) {
  await page.goto('about:blank');
  await page.goto(`https://${HOTE_APPLI}/index.html${suite || ''}`, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof allerA === 'function' && typeof Chart !== 'undefined' && typeof ecranDemarrageAffiche === 'function' && !ecranDemarrageAffiche(), null, { timeout: 15000 });
}
async function avecPile(options, corps) {
  const a = await ouvrir(options);
  try {
    await corps(a);
    assert.deepEqual(a.erreurs, [], 'erreurs JavaScript dans la page');
  } finally { await a.ctx.close(); }
}
const etat = page => page.evaluate(() => ({
  couches: [...document.querySelectorAll('.modal.show, .feuille.show')].map(c => c.id),
  session: sessionUtilisateur ? sessionUtilisateur.email : null,
  note: document.getElementById('note-compte').textContent,
  sync: document.getElementById('puce-sync').getAttribute('data-etat'),
  ecran: ecranActif
}));
async function connecter(page, email, mdp) {
  await page.fill('#compte-email-input', email);
  await page.fill('#compte-mdp-input', mdp);
  await page.click('#compte-bouton');
}
const connectee = (page, email) => page.waitForFunction(e => sessionUtilisateur && sessionUtilisateur.email === e && !document.getElementById('compte-modal').classList.contains('show'), email, { timeout: 10000 });
const synchroFinie = page => page.waitForFunction(() => !syncEnCours && document.getElementById('puce-sync').getAttribute('data-etat') === 'ok', null, { timeout: 15000 });
const noter = (page, repas, nom) => page.evaluate(([repas, nom]) => {
  activeMealId = repas;
  document.getElementById('man-name').value = nom; document.getElementById('man-grams').value = '100'; document.getElementById('man-kcal100').value = '100';
  document.getElementById('man-p100').value = '1'; document.getElementById('man-c100').value = '1'; document.getElementById('man-f100').value = '1';
  validerAjoutManuel();
}, [repas, nom]);
const repasLocaux = (page, repas) => page.evaluate(r => ((appData[todayStr()] || { meals: {} }).meals[r] || []).map(x => x.name), repas);
const repasServeur = (srv, id, jour, repas) => { const l = srv.table('journees').find(x => x.utilisateur === id && x.jour === jour); return l ? ((l.donnees.meals || {})[repas] || []).map(x => x.name) : null; };
/* Attend qu'une condition côté serveur devienne vraie (les envois suivent les gestes avec un léger retard). */
async function jusqua(condition, message, delaiMs = 12000) {
  const fin = Date.now() + delaiMs;
  for (;;) {
    let v = null;
    try { v = condition(); } catch (e) {}
    if (v) return v;
    if (Date.now() > fin) assert.fail(message);
    await new Promise(ok => setTimeout(ok, 150));
  }
}
/* Un compte déjà installé : profil rempli (questionnaire passé) et nom d'utilisateur. */
function compteInstalle(srv, email, mdp, pseudo) {
  const c = srv.ajouterCompte(email, mdp, { meta: ACCORD });
  srv.table('profil').push({ utilisateur: c.id, maj: 10, donnees: { height: 166, age: 31, gender: 'f', weight: 61, onboarding: '2026-01-01T00:00:00.000Z', interets: ['nutrition', 'muscu', 'cardio'], maj: 10 } });
  srv.table('pseudos').push({ utilisateur: c.id, pseudo, partage_seances: true });
  return c;
}

test('la bibliothèque de connexion des tests est celle de la page : même version, même hachage', () => {
  const crypto = require('crypto');
  const balise = HTML.match(/<script[^>]*src="https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js@([\d.]+)[^"]*"[^>]*integrity="([^"]+)"/);
  assert.ok(balise, 'balise de la bibliothèque trouvée dans la page');
  const version = JSON.parse(fs.readFileSync(path.join(RACINE, 'node_modules', '@supabase', 'supabase-js', 'package.json'), 'utf8')).version;
  assert.equal(balise[1], version, 'la page et les tests utilisent la même version de supabase-js');
  assert.equal(balise[2], 'sha384-' + crypto.createHash('sha384').update(fs.readFileSync(SUPABASE_JS)).digest('base64'), 'le hachage de la page est celui du paquet installé');
});

test("premier lancement d'un compte tout neuf : mauvais mot de passe dit simplement, puis une seule fenêtre à la fois — le questionnaire de départ, « Par où commencer ? », et seulement ensuite le nom d'utilisateur ; tout arrive au serveur", () => avecPile({
  preparer: srv => { srv.ajouterCompte('lea@exemple.fr', 'secret123', { meta: ACCORD }); }
}, async ({ page, srv }) => {
  // Au lancement : la fenêtre de connexion, page verrouillée.
  let e = await etat(page);
  assert.deepEqual(e.couches, ['compte-modal']);
  assert.equal(await page.evaluate(() => document.body.classList.contains('couche-ouverte')), true);
  await page.click('#compte-bouton');
  assert.equal((await etat(page)).note, 'Renseigne ton adresse email et ton mot de passe.');
  await connecter(page, 'lea@exemple.fr', 'mauvais');
  await page.waitForFunction(() => /incorrect/.test(document.getElementById('note-compte').textContent));
  assert.equal((await etat(page)).note, 'Email ou mot de passe incorrect.');
  // Bon mot de passe, validé par la touche Entrée.
  await page.fill('#compte-mdp-input', 'secret123');
  await page.press('#compte-mdp-input', 'Enter');
  await connectee(page, 'lea@exemple.fr');
  // Le questionnaire s'ouvre seul ; le nom d'utilisateur attend (il s'affichait d'abord, puis était recouvert).
  await page.waitForSelector('#modal-bienvenue.show');
  const couchesVues = new Set();
  const releve = async () => { const c = (await etat(page)).couches; if (c.length) couchesVues.add(c.join('+')); };
  await releve();
  await page.click('#onb-genre .onb-option[data-valeur="f"]');
  await page.fill('#onb-age', '31'); await page.fill('#onb-taille', '166'); await page.fill('#onb-poids', '61.5');
  await page.click('#modal-bienvenue .onb-etape[data-etape="1"] .btn-primary');
  await page.click('#onb-activite .onb-option[data-valeur="6000"]');
  await page.click('#modal-bienvenue .onb-etape[data-etape="2"] .btn-primary');
  await page.click('#onb-objectif .onb-option[data-valeur="seche"]');
  await page.click('#modal-bienvenue .onb-etape[data-etape="3"] .btn-primary');
  await releve();
  await page.click('#modal-bienvenue .onb-etape:not(.hidden) .btn-primary');
  await page.waitForSelector('#modal-interets.show');
  await releve();
  await page.click('#modal-interets .btn-primary');
  // Rien d'ouvert : le nom d'utilisateur est demandé, seul.
  await page.waitForSelector('#pseudo-modal.show', { timeout: 20000 });
  await releve();
  await page.fill('#pseudo-input', 'ab');
  await page.press('#pseudo-input', 'Enter');
  await page.waitForFunction(() => /3 à 20 caractères/.test(document.getElementById('pseudo-note').textContent));
  await page.fill('#pseudo-input', 'lea.fit');
  await page.press('#pseudo-input', 'Enter');
  await page.waitForFunction(() => !document.getElementById('pseudo-modal').classList.contains('show'));
  assert.deepEqual([...couchesVues].sort(), ['modal-bienvenue', 'modal-interets', 'pseudo-modal'], 'jamais deux fenêtres à la fois');
  assert.deepEqual(srv.table('pseudos').map(l => l.pseudo), ['lea.fit']);
  // Un aliment : il part au serveur avec le profil du questionnaire.
  await noter(page, 'lunch', 'Riz du midi');
  const jour = await page.evaluate(() => todayStr());
  const id = srv.comptes.get('lea@exemple.fr').id;
  await page.waitForFunction(() => !Object.keys(joursModifies()).length, null, { timeout: 10000 });
  assert.deepEqual(repasServeur(srv, id, jour, 'lunch'), ['Riz du midi']);
  const profil = await jusqua(() => { const d = srv.table('profil').find(l => l.utilisateur === id).donnees; return d.onboarding ? d : null; }, 'le questionnaire est enregistré sur le compte');
  assert.deepEqual([profil.gender, profil.age, profil.height], ['f', 31, 166]);
}));

test("deux personnes sur le même appareil : déconnectée par le vrai bouton, la première ne laisse rien à la seconde (repas, recettes, badges mémorisés, écran) ; revenue, elle retrouve tout", () => avecPile({
  preparer: srv => { compteInstalle(srv, 'lea@exemple.fr', 'secret123', 'lea.fit'); compteInstalle(srv, 'tom@exemple.fr', 'secret456', 'tom.fit'); }
}, async ({ page, srv }) => {
  const jour = await page.evaluate(() => todayStr());
  const lea = srv.comptes.get('lea@exemple.fr').id, tom = srv.comptes.get('tom@exemple.fr').id;
  srv.table('recettes_perso').push({ utilisateur: lea, id: 'r1', maj: 1, donnees: { id: 'r1', nom: 'Recette de Léa', portions: 1, ingredients: [] } });
  await connecter(page, 'lea@exemple.fr', 'secret123');
  await connectee(page, 'lea@exemple.fr');
  await synchroFinie(page);
  assert.deepEqual((await etat(page)).couches, [], 'compte déjà installé : aucune fenêtre ne s\'impose');
  await noter(page, 'lunch', 'Repas de Léa');
  await page.waitForFunction(() => !Object.keys(joursModifies()).length, null, { timeout: 10000 });
  await page.waitForFunction(() => recettesPerso.length === 1);
  // Ce que l'appareil retient d'elle.
  await page.evaluate(() => { localStorage.setItem('anqaa_trophees', JSON.stringify({ niveau: 9, badges: ['equipe'], niveaux: {}, saison: 's', palier: 2 })); localStorage.setItem('askesis_defis_gagnes', JSON.stringify([{ fin: '2026-01-01', exercice: 'squat' }])); });
  // Profil › Réglages › Gérer › Se déconnecter.
  await page.evaluate(() => { allerA('reglages'); ouvrirModal('reglages-modal', true); });
  await page.click('#reglages-modal [onclick*="compte-modal"]');
  await page.click('#compte-modal button[onclick="deconnexionCompte()"]');
  await page.waitForFunction(() => !sessionUtilisateur);
  let e = await etat(page);
  assert.deepEqual(e.couches, ['compte-modal'], 'seule la fenêtre de connexion reste');
  assert.equal(e.ecran, 'repas', "retour à l'accueil");
  // Tom se connecte.
  await connecter(page, 'tom@exemple.fr', 'secret456');
  await connectee(page, 'tom@exemple.fr');
  await synchroFinie(page);
  const vuParTom = await page.evaluate(() => ({ repas: ((appData[todayStr()] || { meals: {} }).meals.lunch || []).length, recettes: recettesPerso.map(r => r.nom), pseudo: monPseudo && monPseudo.pseudo,
    trophees: localStorage.getItem('anqaa_trophees'), defis: localStorage.getItem('askesis_defis_gagnes') }));
  assert.deepEqual(vuParTom, { repas: 0, recettes: [], pseudo: 'tom.fit', trophees: null, defis: null });
  assert.deepEqual(repasServeur(srv, lea, jour, 'lunch'), ['Repas de Léa'], 'le serveur garde le repas de Léa');
  assert.ok(!(repasServeur(srv, tom, jour, 'lunch') || []).length, 'rien de Léa n\'est parti chez Tom');
  await page.evaluate(() => deconnexionCompte());
  await page.waitForFunction(() => !sessionUtilisateur);
  // Léa revient.
  await connecter(page, 'lea@exemple.fr', 'secret123');
  await connectee(page, 'lea@exemple.fr');
  await synchroFinie(page);
  assert.deepEqual(await repasLocaux(page, 'lunch'), ['Repas de Léa']);
  await page.waitForFunction(() => recettesPerso.length === 1);
  assert.equal(await page.evaluate(() => monPseudo && monPseudo.pseudo), 'lea.fit');
}));

test("rouverte plus d'une heure après, sans réseau : la personne connectée reste chez elle (pas de fenêtre de connexion), ses données sont là, elle note un aliment ; au retour du réseau, la session est confirmée et tout part", () => avecPile({
  preparer: srv => { compteInstalle(srv, 'lea@exemple.fr', 'secret123', 'lea.fit'); }
}, async ({ page, srv }) => {
  const jour = await page.evaluate(() => todayStr());
  const lea = srv.comptes.get('lea@exemple.fr').id;
  await connecter(page, 'lea@exemple.fr', 'secret123');
  await connectee(page, 'lea@exemple.fr');
  await synchroFinie(page);
  await noter(page, 'lunch', 'Repas du midi');
  await page.waitForFunction(() => !Object.keys(joursModifies()).length, null, { timeout: 10000 });
  await synchroFinie(page);
  // Plus de réseau, puis le jeton d'accès expire (dans cet ordre : réseau présent, la bibliothèque le renouvellerait
  // aussitôt qu'elle relit la session).
  srv.etat.panne = true;
  await page.evaluate(() => { const k = Object.keys(localStorage).find(x => /^sb-.*-auth-token$/.test(x)); const s = JSON.parse(localStorage.getItem(k)); s.expires_at = Math.floor(Date.now() / 1000) - 60; localStorage.setItem(k, JSON.stringify(s)); });
  await page.goto('about:blank');   // l'ancienne page n'envoie plus rien
  srv.journal.length = 0;
  await charger(page);
  await page.waitForTimeout(1500);
  let e = await etat(page);
  assert.deepEqual({ couches: e.couches, session: e.session, sync: e.sync }, { couches: [], session: 'lea@exemple.fr', sync: 'hors-ligne' });
  assert.deepEqual(await repasLocaux(page, 'lunch'), ['Repas du midi']);
  assert.deepEqual([...new Set(srv.journal.map(j => j.chemin))], ['/auth/v1/token'], 'seule la connexion est redemandée : aucune demande de données sans identité');
  await noter(page, 'dinner', 'Noté sans réseau');
  await page.waitForTimeout(3200);
  assert.equal((await etat(page)).sync, 'hors-ligne');
  assert.ok(srv.journal.every(j => j.chemin === '/auth/v1/token'), 'toujours aucune demande de données');
  // Le réseau revient.
  srv.etat.panne = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => !sessionAConfirmer && !syncEnCours && !Object.keys(joursModifies()).length, null, { timeout: 20000 });
  await synchroFinie(page);
  assert.deepEqual(repasServeur(srv, lea, jour, 'dinner'), ['Noté sans réseau']);
  assert.deepEqual(repasServeur(srv, lea, jour, 'lunch'), ['Repas du midi']);
  assert.equal(await page.evaluate(() => monPseudo && monPseudo.pseudo), 'lea.fit', 'les chargements du compte sont partis à la confirmation');
}));

test("accès retiré par le serveur (jeton refusé) : la fenêtre de connexion revient, rien n'est effacé ; reconnectée, la personne retrouve tout et ce qui n'était pas parti est envoyé", () => avecPile({
  preparer: srv => { compteInstalle(srv, 'lea@exemple.fr', 'secret123', 'lea.fit'); }
}, async ({ page, srv }) => {
  const jour = await page.evaluate(() => todayStr());
  const lea = srv.comptes.get('lea@exemple.fr').id;
  await connecter(page, 'lea@exemple.fr', 'secret123');
  await connectee(page, 'lea@exemple.fr');
  await synchroFinie(page);
  srv.etat.panne = true;
  await noter(page, 'dinner', 'Pas encore envoyé');
  await page.evaluate(() => { const k = Object.keys(localStorage).find(x => /^sb-.*-auth-token$/.test(x)); const s = JSON.parse(localStorage.getItem(k)); s.expires_at = Math.floor(Date.now() / 1000) - 60; s.refresh_token = 'refuse'; localStorage.setItem(k, JSON.stringify(s)); });
  srv.etat.panne = false;
  await charger(page);
  await page.waitForFunction(() => !sessionUtilisateur && document.getElementById('compte-modal').classList.contains('show'), null, { timeout: 10000 });
  assert.deepEqual(await repasLocaux(page, 'dinner'), ['Pas encore envoyé'], "rien n'est effacé de l'appareil");
  await connecter(page, 'lea@exemple.fr', 'secret123');
  await connectee(page, 'lea@exemple.fr');
  await page.waitForFunction(() => !syncEnCours && !Object.keys(joursModifies()).length, null, { timeout: 15000 });
  assert.deepEqual(repasServeur(srv, lea, jour, 'dinner'), ['Pas encore envoyé']);
}));

test("« Se déconnecter » sans réseau : la perte de ce qui n'est pas parti est annoncée ; « Annuler » garde le compte et les données, qui partent au retour du réseau", () => avecPile({
  preparer: srv => { compteInstalle(srv, 'lea@exemple.fr', 'secret123', 'lea.fit'); }
}, async ({ page, srv }) => {
  const jour = await page.evaluate(() => todayStr());
  const lea = srv.comptes.get('lea@exemple.fr').id;
  await connecter(page, 'lea@exemple.fr', 'secret123');
  await connectee(page, 'lea@exemple.fr');
  await synchroFinie(page);
  srv.etat.panne = true;
  await noter(page, 'lunch', 'Noté sans réseau');
  await page.evaluate(() => { allerA('reglages'); ouvrirModal('reglages-modal', true); });
  await page.click('#reglages-modal [onclick*="compte-modal"]');
  await page.click('#compte-modal button[onclick="deconnexionCompte()"]');
  await page.waitForSelector('#modal-dialogue.show', { timeout: 30000 });
  assert.match(await page.textContent('#dialogue-texte'), /n'a pas pu être envoyé et sera perdu si tu te déconnectes maintenant/);
  await page.click('#dialogue-non');
  await page.waitForFunction(() => !document.getElementById('modal-dialogue').classList.contains('show'));
  assert.equal((await etat(page)).session, 'lea@exemple.fr');
  assert.deepEqual(await repasLocaux(page, 'lunch'), ['Noté sans réseau']);
  srv.etat.panne = false;
  await page.evaluate(() => synchroniser('manuel'));
  await page.waitForFunction(() => !syncEnCours && !Object.keys(joursModifies()).length, null, { timeout: 15000 });
  assert.deepEqual(repasServeur(srv, lea, jour, 'lunch'), ['Noté sans réseau']);
}));

test("création de compte et mot de passe : chaque réponse du serveur est dite en français avec quoi faire — adresse à confirmer (la fenêtre repasse en « Se connecter »), connexion avant confirmation, adresse déjà prise, demandes trop rapprochées, réseau coupé, lien périmé, lien de nouveau mot de passe", () => avecPile({
  preparer: srv => { srv.etat.confirmationEmail = true; compteInstalle(srv, 'deja@exemple.fr', 'secret123', 'deja.fit'); }
}, async ({ page, srv }) => {
  const note = () => page.textContent('#note-compte');
  const noteDevient = motif => page.waitForFunction(m => new RegExp(m).test(document.getElementById('note-compte').textContent), motif, { timeout: 8000 });
  // Créer un compte.
  await page.click('#compte-liens-connexion .lien:last-child');
  await page.fill('#compte-email-input', 'nouvelle@exemple.fr'); await page.fill('#compte-mdp-input', 'secret123'); await page.fill('#compte-pseudo-input', 'nouvelle.fit');
  await page.check('#compte-accord-conditions'); await page.check('#compte-accord-sante');
  await page.click('#compte-bouton');
  await noteDevient('^Compte créé');
  assert.equal(await note(), 'Compte créé : ouvre le lien reçu par email pour confirmer ton adresse, puis reviens ici toucher « Se connecter ».');
  assert.equal(await page.textContent('#compte-bouton'), 'Se connecter');
  assert.deepEqual([await page.inputValue('#compte-email-input'), await page.inputValue('#compte-mdp-input')], ['nouvelle@exemple.fr', 'secret123'], 'adresse et mot de passe gardés');
  // Elle touche « Se connecter » sans avoir confirmé.
  await page.click('#compte-bouton');
  await noteDevient('pas encore confirmée');
  assert.equal(await note(), "Ton adresse n'est pas encore confirmée : ouvre le lien reçu par email (regarde aussi dans les indésirables), puis reviens te connecter.");
  // Adresse confirmée : connexion, et le nom choisi à la création est enregistré tout seul.
  srv.comptes.get('nouvelle@exemple.fr').confirme = true;
  await page.click('#compte-bouton');
  await connectee(page, 'nouvelle@exemple.fr');
  await page.waitForFunction(() => monPseudo && monPseudo.pseudo === 'nouvelle.fit', null, { timeout: 8000 });
  await page.waitForSelector('#modal-bienvenue.show');
  await page.evaluate(() => { bilanForce = false; return deconnexionCompte(); });
  await page.waitForFunction(() => !sessionUtilisateur);
  // Adresse déjà prise.
  await page.click('#compte-liens-connexion .lien:last-child');
  await page.fill('#compte-email-input', 'deja@exemple.fr'); await page.fill('#compte-mdp-input', 'autre123'); await page.fill('#compte-pseudo-input', 'autre.nom');
  await page.check('#compte-accord-conditions'); await page.check('#compte-accord-sante');
  await page.click('#compte-bouton');
  await noteDevient('existe déjà');
  assert.equal(await page.textContent('#compte-bouton'), 'Se connecter');
  // Mot de passe oublié, puis redemandé trop vite.
  await page.fill('#compte-email-input', 'deja@exemple.fr');
  await page.click('#compte-liens-connexion .lien:first-child');
  await page.waitForSelector('#modal-creer-compte.show');
  await page.click('#modal-creer-compte .btn-primary');
  await noteDevient('^Email envoyé');
  srv.etat.limiteEmail = true;
  await page.click('#compte-liens-connexion .lien:first-child');
  await page.waitForSelector('#modal-creer-compte.show');
  await page.click('#modal-creer-compte .btn-primary');
  await noteDevient('patiente');
  assert.equal(await note(), 'Trop de demandes à la suite : patiente 43 secondes, puis réessaie.');
  srv.etat.limiteEmail = false;
  // Réseau coupé.
  srv.etat.panne = true;
  await page.fill('#compte-mdp-input', 'secret123');
  await page.click('#compte-bouton');
  await noteDevient('^Connexion impossible');
  assert.equal(await note(), 'Connexion impossible : pas de réponse du serveur (réseau lent ou coupé). Réessaie dans un instant.');
  srv.etat.panne = false;
  // Lien périmé : l'erreur que le serveur met dans l'adresse est dite, puis retirée.
  await charger(page, '#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired');
  await noteDevient("n'est plus valable");
  assert.equal(await page.evaluate(() => location.hash + location.search), '');
  // Lien de nouveau mot de passe : la fenêtre s'ouvre ; le même mot de passe est refusé clairement, un nouveau passe.
  const s = srv.session(srv.comptes.get('deja@exemple.fr'));
  await charger(page, `#access_token=${s.access_token}&expires_in=3600&expires_at=${s.expires_at}&refresh_token=${s.refresh_token}&token_type=bearer&type=recovery`);
  await page.waitForSelector('#modal-nouveau-mdp.show', { timeout: 10000 });
  await page.fill('#nouveau-mdp-input', 'secret123');
  await page.click('#modal-nouveau-mdp .btn-primary');
  await page.waitForFunction(() => /déjà le tien/.test(document.getElementById('note-nouveau-mdp').textContent), null, { timeout: 8000 });
  await page.fill('#nouveau-mdp-input', 'nouveau456');
  await page.click('#modal-nouveau-mdp .btn-primary');
  await page.waitForSelector('#modal-dialogue.show');
  assert.match(await page.textContent('#dialogue-texte'), /^Mot de passe mis à jour/);
  assert.equal(srv.comptes.get('deja@exemple.fr').password, 'nouveau456');
}));

test("code-barres de bout en bout : tapé dans la recherche, le produit d'OpenFoodFacts s'affiche (la fenêtre dit qu'elle cherche), la quantité réglée s'ajoute au repas et part au serveur ; produit inconnu : saisie à la main proposée ; réseau muet : dit au bout du délai, sans parler de produit « introuvable »", () => avecPile({
  preparer: (srv, off) => {
    compteInstalle(srv, 'lea@exemple.fr', 'secret123', 'lea.fit');
    off.produits['3017620422003'] = { product_name: 'Pâte à tartiner', brands: 'Marque', nutriments: { 'energy-kcal_100g': 539, proteins_100g: 6.3, carbohydrates_100g: 57.5, fat_100g: 30.9 } };
  }
}, async ({ page, srv, off }) => {
  const jour = await page.evaluate(() => todayStr());
  const lea = srv.comptes.get('lea@exemple.fr').id;
  await connecter(page, 'lea@exemple.fr', 'secret123');
  await connectee(page, 'lea@exemple.fr');
  await synchroFinie(page);
  // Feuille d'ajout du déjeuner, code tapé dans la recherche.
  await page.evaluate(() => { allerA('repas'); ouvrirFeuilleRepas('lunch'); });
  await page.fill('#ajout-q', '3017620422003');
  await page.waitForSelector('#barcode-modal.show');
  await page.waitForSelector('#barcode-result:not(.hidden)', { timeout: 10000 });
  assert.equal(await page.inputValue('#barcode-name'), 'Pâte à tartiner — Marque');
  assert.equal(await page.textContent('#barcode-source'), 'Trouvé dans : OpenFoodFacts');
  assert.equal(await page.textContent('#barcode-etat'), '');
  await page.fill('#barcode-grams', '30');
  await page.click('#barcode-result .btn-primary');
  await page.waitForFunction(() => ((appData[todayStr()] || { meals: {} }).meals.lunch || []).length === 1);
  const item = await page.evaluate(() => { const a = appData[todayStr()].meals.lunch[0]; return [a.name, a.grams, Math.round(a.kcal)]; });
  assert.deepEqual(item, ['Pâte à tartiner', 30, 162]);
  await page.waitForFunction(() => !Object.keys(joursModifies()).length, null, { timeout: 10000 });
  assert.deepEqual(repasServeur(srv, lea, jour, 'lunch'), ['Pâte à tartiner']);
  // Produit inconnu : la saisie à la main est proposée, code gardé.
  await page.evaluate(() => { document.querySelectorAll('.modal.show, .feuille.show').forEach(m => m.classList.remove('show')); majCoucheOuverte(); ouvrirFeuilleRepas('lunch'); });
  await page.fill('#ajout-q', '3270190207924');
  await page.waitForSelector('#modal-dialogue.show', { timeout: 10000 });
  assert.match(await page.textContent('#dialogue-texte'), /^Produit introuvable/);
  await page.click('#dialogue-non');
  // Réseau muet : la fenêtre dit qu'elle cherche, puis le dit au bout du délai.
  off.muet = true;
  await page.evaluate(() => { document.querySelectorAll('.modal.show, .feuille.show').forEach(m => m.classList.remove('show')); majCoucheOuverte(); ouvrirFeuilleRepas('lunch'); });
  await page.fill('#ajout-q', '5449000000996');
  await page.waitForSelector('#barcode-modal.show');
  await page.waitForFunction(() => document.getElementById('barcode-etat').textContent === 'Recherche du produit…');
  await page.waitForSelector('#modal-dialogue.show', { timeout: 15000 });
  assert.match(await page.textContent('#dialogue-texte'), /^Pas de réseau : ce produit n'a pas pu être cherché/);
  assert.equal(await page.textContent('#barcode-etat'), '');
}));

test("IA de bout en bout (par le serveur) : l'accord est demandé une fois, la description devient des aliments, ajoutés au repas et envoyés ; essais épuisés : dit et arrêté ; surcharge, délai dépassé, réseau coupé : l'analyse se relance toute seule jusqu'à réussir, et s'arrête au bouton", () => avecPile({
  preparer: srv => { compteInstalle(srv, 'lea@exemple.fr', 'secret123', 'lea.fit'); }
}, async ({ page, srv }) => {
  const jour = await page.evaluate(() => todayStr());
  const lea = srv.comptes.get('lea@exemple.fr').id;
  const reponse = { type: 'aliment', nom: '', aliments: [
    { name: 'Œufs au plat', mesure: { grams: 110 }, marge: 0, kcal100: 196, p100: 13, c100: 1, f100: 15 },
    { name: 'Tartine beurrée', mesure: { grams: 45 }, marge: 0, kcal100: 330, p100: 7, c100: 45, f100: 13 }] };
  const bonne = () => ({ candidates: [1, 2, 3].map(() => ({ content: { parts: [{ text: JSON.stringify(reponse) }] } })), restant: 2, pro: false });
  let suite = [], demandes = 0;
  srv.fonctions.ia = (corps, uid, methode) => {
    if (methode === 'GET') return { pret: true, restant: 3, pro: false };   // serveur sans analyse suivie : les relances se font dans l'appli
    demandes++;
    if (!uid) return { __statut: 401, __corps: { erreur: 'non connecté' } };
    return suite.length ? suite.shift() : bonne();
  };
  await connecter(page, 'lea@exemple.fr', 'secret123');
  await connectee(page, 'lea@exemple.fr');
  await synchroFinie(page);
  await page.waitForFunction(() => iaServeur && iaServeur.pret, null, { timeout: 8000 });
  await page.evaluate(() => { IA_DELAIS_RELANCE_MS = [1200, 1200]; });
  const analyser = async texte => {
    await page.evaluate(() => { document.querySelectorAll('.modal.show, .feuille.show').forEach(m => m.classList.remove('show')); majCoucheOuverte(); allerA('repas'); return ouvrirPhoto('lunch'); });
    await page.waitForSelector('#ai-modal.show');
    await page.fill('#ai-description', texte);
    await page.click('#ai-modal .ia-envoyer');
  };
  // Première analyse : l'accord, puis les aliments.
  await analyser('2 œufs au plat et une tartine beurrée');
  await page.waitForSelector('#modal-dialogue.show');
  assert.match(await page.textContent('#dialogue-texte'), /Askēsis envoie à Gemini/);
  await page.click('#dialogue-oui');
  await page.waitForSelector('#ai-results-container:not(.hidden)', { timeout: 20000 });
  await page.waitForFunction(() => !document.getElementById('ai-results-btn').disabled && document.querySelectorAll('#detected-ingredients-list > *').length >= 2, null, { timeout: 20000 });
  await page.click('#ai-results-btn');
  await page.waitForFunction(() => ((appData[todayStr()] || { meals: {} }).meals.lunch || []).length === 2, null, { timeout: 10000 });
  assert.deepEqual((await repasLocaux(page, 'lunch')).sort(), ['Tartine beurrée', 'Œufs au plat']);
  await page.waitForFunction(() => !Object.keys(joursModifies()).length, null, { timeout: 10000 });
  assert.deepEqual((repasServeur(srv, lea, jour, 'lunch') || []).sort(), ['Tartine beurrée', 'Œufs au plat']);
  await jusqua(() => srv.table('profil').find(l => l.utilisateur === lea).donnees.accordIA, "l'accord est gardé sur le compte");
  // Essais du mois épuisés : dit clairement, sans relance.
  suite = [{ __statut: 402, __corps: { erreur: 'Essais IA du mois utilisés.', code: 'essais', restant: 0 }, }];
  demandes = 0;
  await analyser('une pomme');
  await page.waitForSelector('#error-display:not(.hidden)', { timeout: 20000 });
  assert.match(await page.textContent('#error-display'), /essais IA du mois sont utilisés|Essais IA du mois utilisés/);
  await page.waitForTimeout(1600);
  assert.equal(demandes, 1, 'un refus net ne se relance pas');
  // Quota à la minute, puis délai dépassé : l'analyse se relance toute seule et finit par réussir.
  suite = [{ __statut: 429, __corps: { erreur: 'quota' } }, { __statut: 504, __corps: { erreur: "L'IA n'a pas répondu à temps." } }];
  demandes = 0;
  await analyser('2 œufs au plat et une tartine beurrée');
  await page.waitForSelector('#ia-relance:not(.hidden)', { timeout: 10000 });
  assert.match(await page.textContent('#ia-etat-texte'), /nouvel essai dans \d+ s/);
  assert.equal(await page.textContent('#ia-relance-note'), "L'analyse se relance toute seule.");
  assert.equal(await page.isVisible('#ia-arreter'), true);
  await page.waitForSelector('#ai-results-container .ia-pied:not(.hidden)', { timeout: 20000 });
  assert.equal(demandes, 3, 'deux relances, puis la réponse');
  assert.equal(await page.isVisible('#ia-relance'), false);
  assert.equal(await page.isVisible('#error-display'), false);
  // Réseau coupé : relancée aussi ; « Arrêter » rend la main tout de suite.
  srv.etat.panne = true;
  await analyser('une pomme');
  await page.waitForSelector('#ia-relance:not(.hidden)', { timeout: 10000 });
  assert.match(await page.textContent('#ia-etat-texte'), /^Pas de réseau · nouvel essai dans \d+ s/);
  await page.click('#ia-arreter');
  await page.waitForSelector('#error-display:not(.hidden)', { timeout: 5000 });
  assert.equal(await page.textContent('#error-display'), 'Analyse arrêtée.');
  assert.equal(await page.isVisible('#ai-modal .ia-envoyer'), true, 'la saisie est de retour');
  srv.etat.panne = false;
  assert.equal((await repasLocaux(page, 'lunch')).length, 2, "rien n'est ajouté tant que la personne ne valide pas");
}));

test("IA suivie par le serveur : la demande est déposée, le serveur relance ; la fenêtre le dit et propose de quitter l'appli ; fenêtre refermée (ou appli rouverte plus tard), le résultat est annoncé et s'ouvre au bon repas ; « Arrêter » annule au serveur", () => avecPile({
  preparer: srv => { compteInstalle(srv, 'lea@exemple.fr', 'secret123', 'lea.fit'); }
}, async ({ page, srv }) => {
  const lea = srv.comptes.get('lea@exemple.fr').id;
  const reponse = { type: 'aliment', nom: '', aliments: [{ name: 'Poulet rôti', mesure: { grams: 150 }, marge: 0, kcal100: 190, p100: 27, c100: 0, f100: 9 }] };
  const bonne = () => ({ candidates: [1, 2, 3].map(() => ({ content: { parts: [{ text: JSON.stringify(reponse) }] } })) });
  const recues = [];
  // Le serveur sait suivre une analyse : il garde la demande et répond « en attente » (l'IA est surchargée).
  srv.fonctions.ia = (corps, uid, methode) => {
    if (methode === 'GET') return { pret: true, restant: 3, pro: false, suivi: true };
    recues.push(corps);
    if (corps.annuler) { const l = srv.table('analyses_ia').find(x => x.id === corps.annuler); if (l) l.etat = 'annulee'; return { suivi: corps.annuler, etat: 'annulee', restant: 3, pro: false }; }
    if (corps.continuer) { const l = srv.table('analyses_ia').find(x => x.id === corps.continuer); if (l) { l.prise_le = new Date().toISOString(); l.maj_le = l.prise_le; } return { __statut: 202, __corps: { suivi: corps.continuer, etat: 'attente' } }; }
    const maintenant = new Date().toISOString();
    srv.table('analyses_ia').push({ id: corps.suivi, utilisateur: uid, etat: 'attente', demande: {}, resultat: null, erreur: null, essais: 1, prise_le: maintenant, cree_le: maintenant, maj_le: maintenant });
    return { __statut: 202, __corps: { suivi: corps.suivi, etat: 'attente', essais: 1, restant: 2, pro: false } };
  };
  const ligne = () => srv.table('analyses_ia')[srv.table('analyses_ia').length - 1];
  await connecter(page, 'lea@exemple.fr', 'secret123');
  await connectee(page, 'lea@exemple.fr');
  await synchroFinie(page);
  await page.waitForFunction(() => iaServeur && iaServeur.suivi, null, { timeout: 8000 });
  await page.evaluate(() => { userProfile.accordIA = new Date().toISOString(); IA_SUIVI_SONDAGE_MS = 400; });
  const analyser = async (repas, texte) => {
    await page.evaluate(r => { document.querySelectorAll('.modal.show, .feuille.show').forEach(m => m.classList.remove('show')); majCoucheOuverte(); allerA('repas'); return ouvrirPhoto(r); }, repas);
    await page.waitForSelector('#ai-modal.show');
    await page.fill('#ai-description', texte);
    await page.click('#ai-modal .ia-envoyer');
  };
  // 1) Déposée : la fenêtre dit que le serveur réessaie, et qu'on peut quitter l'appli.
  await analyser('dinner', 'poulet rôti');
  await page.waitForSelector('#ia-relance:not(.hidden)', { timeout: 10000 });
  assert.match(await page.textContent('#ia-etat-texte'), /le serveur réessaie \(essai 2\)/);
  assert.equal(await page.textContent('#ia-relance-note'), "Tu peux quitter l'appli : l'analyse continue, le résultat t'attendra ici.");
  assert.match(recues[0].suivi, /^[0-9a-f-]{36}$/);
  assert.equal(await page.evaluate(() => lireSuiviIA().repas), 'dinner');
  // Le serveur finit par avoir la réponse : la fenêtre l'affiche d'elle-même.
  Object.assign(ligne(), { etat: 'prete', resultat: bonne() });
  await page.waitForSelector('#ai-results-container .ia-pied:not(.hidden)', { timeout: 10000 });
  assert.equal(await page.evaluate(() => detectedBufferGemini.map(a => a.name).join()), 'Poulet rôti');
  assert.equal(await page.evaluate(() => lireSuiviIA()), null, 'résultat reçu : plus rien à retrouver');
  // 2) Fenêtre refermée pendant l'attente : le résultat est annoncé, et s'ouvre au bon repas.
  await analyser('dinner', 'poulet rôti');
  await page.waitForSelector('#ia-relance:not(.hidden)', { timeout: 10000 });
  await page.click('#ai-modal .close-modal');
  await page.waitForTimeout(900);
  Object.assign(ligne(), { etat: 'prete', resultat: bonne() });
  await page.waitForSelector('#toast-ia.visible', { timeout: 15000 });
  assert.match(await page.textContent('#toast-ia span'), /^Ton analyse de repas est prête/);
  await page.evaluate(() => { activeMealId = 'breakfast'; });
  await page.click('#toast-ia button:not(.toast-fermer)');
  await page.waitForSelector('#ai-results-container .ia-pied:not(.hidden)', { timeout: 10000 });
  await page.click('#ai-results-btn');
  await page.waitForFunction(() => ((appData[todayStr()] || { meals: {} }).meals.dinner || []).length === 1, null, { timeout: 10000 });
  assert.deepEqual(await repasLocaux(page, 'dinner'), ['Poulet rôti'], 'ajouté au repas de la demande (dîner), pas à celui du moment');
  // 3) Appli quittée puis rouverte : l'analyse gardée est retrouvée et annoncée.
  await analyser('snack', 'poulet rôti');
  await page.waitForSelector('#ia-relance:not(.hidden)', { timeout: 10000 });
  const gardee = await page.evaluate(() => lireSuiviIA().id);
  await charger(page);
  Object.assign(srv.table('analyses_ia').find(l => l.id === gardee), { etat: 'prete', resultat: bonne() });
  await page.waitForSelector('#toast-ia.visible', { timeout: 20000 });
  await page.click('#toast-ia button:not(.toast-fermer)');
  await page.waitForSelector('#ai-results-container .ia-pied:not(.hidden)', { timeout: 10000 });
  assert.equal(await page.evaluate(() => activeMealId), 'snack');
  // 4) « Arrêter » pendant l'attente : annulée au serveur, la saisie revient.
  await page.evaluate(() => { IA_SUIVI_SONDAGE_MS = 400; });
  recues.length = 0;
  await analyser('lunch', 'poulet rôti');
  await page.waitForSelector('#ia-relance:not(.hidden)', { timeout: 10000 });
  await page.click('#ia-arreter');
  await page.waitForSelector('#error-display:not(.hidden)', { timeout: 5000 });
  assert.equal(await page.textContent('#error-display'), 'Analyse arrêtée.');
  await jusqua(() => recues.some(c => c.annuler), "l'arrêt est demandé au serveur");
  assert.equal(await page.evaluate(() => lireSuiviIA()), null);
}));

test("séance de musculation de bout en bout, par les vrais boutons : séance vide, exercice choisi dans la liste, séries validées (la suivante reprend la charge), appli rechargée en plein repos (la séance ET le minuteur de repos reviennent), fin, bilan, historique, tout au serveur", () => avecPile({
  preparer: srv => { compteInstalle(srv, 'lea@exemple.fr', 'secret123', 'lea.fit'); }
}, async ({ page, srv }) => {
  const lea = srv.comptes.get('lea@exemple.fr').id;
  await connecter(page, 'lea@exemple.fr', 'secret123');
  await connectee(page, 'lea@exemple.fr');
  await synchroFinie(page);
  await page.click('#onglet-seance');
  await page.click('#ecran-seance .sdj');   // la carte « C'est parti » : séance vide
  await page.waitForFunction(() => !!musculationSessionActive);
  await page.click('button:has-text("Ajouter un exercice"):visible >> nth=0');
  await page.waitForSelector('#picker-exercices-modal.show');
  await page.fill('#picker-recherche', 'squat avec barre');
  await page.click('#picker-exercices-modal [onclick^="choisirExercicePicker"] >> nth=0');
  await page.waitForFunction(() => musculationSessionActive.exercices.length === 1 && !document.getElementById('picker-exercices-modal').classList.contains('show'));
  // Série 1 : 60 kg × 10.
  await page.fill('#ecran-seance input[aria-label="Charge, série 1"]', '60');
  await page.fill('#ecran-seance input[aria-label="Répétitions, série 1"]', '10');
  await page.click('#ecran-seance .pave-valider');
  await page.waitForSelector('#ecran-seance .repos-barre');
  // La série 2 reprend la charge et les répétitions : validée telle quelle.
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#ecran-seance .pave-val')].filter(i => i.getClientRects().length).map(i => i.value)), ['60', '10']);
  await page.locator('#ecran-seance .pave-valider').scrollIntoViewIfNeeded();
  await page.click('#ecran-seance .pave-valider');
  await page.waitForFunction(() => musculationSessionActive.exercices[0].series.filter(s => s.fait).length === 2);
  // Appli rechargée en plein repos.
  await page.waitForTimeout(1200);
  await charger(page);
  await page.waitForFunction(() => !!musculationSessionActive && ecranActif === 'seance');
  const apres = await page.evaluate(() => ({ series: musculationSessionActive.exercices[0].series.map(s => [s.poids, s.reps, s.fait]), repos: Object.keys(reposActifs),
    affiche: [...document.querySelectorAll('#ecran-seance .repos-barre')].filter(e => e.getClientRects().length).map(e => e.textContent.replace(/\s+/g, ' ').trim()) }));
  assert.deepEqual(apres.series, [[60, 10, true], [60, 10, true], [null, null, false]]);
  assert.deepEqual(apres.repos, ['0_1'], 'le repos en cours est revenu');
  assert.equal(apres.affiche.length, 1);
  assert.match(apres.affiche[0], /Repos 1:2\d/, 'le décompte a continué pendant le rechargement : ' + apres.affiche[0]);
  // Série 3, puis fin.
  await page.locator('#ecran-seance .pave-valider').scrollIntoViewIfNeeded();
  await page.click('#ecran-seance .pave-valider');
  await page.click('button:has-text("Terminer la séance"):visible');
  await page.waitForSelector('#bilan-seance-modal.show');
  const bilan = (await page.textContent('#bilan-seance-modal')).replace(/\s+/g, ' ');
  assert.match(bilan, /Séance terminée/);
  assert.match(bilan, /1\s?800\s?kg soulevés/);
  assert.match(bilan, /3\s?séries/);
  const local = await page.evaluate(() => ({ session: !!musculationSessionActive, historique: musculationHistorique.map(h => [h.exercices.length, h.exercices[0].series.filter(s => s.fait).length]),
    jour: (appData[todayStr()].workouts || []).map(w => [w.type, w.seriesFaites, w.source]), repos: localStorage.getItem('elite_musculation_repos_v1') }));
  assert.deepEqual(local, { session: false, historique: [[1, 3]], jour: [['musculation', 3, 'seance']], repos: null });
  await jusqua(() => srv.table('seances_musculation').some(l => l.utilisateur === lea), 'la séance arrive au serveur');
  assert.deepEqual(srv.table('seances_musculation').filter(l => l.utilisateur === lea).map(l => l.donnees.exercices[0].series.filter(s => s.fait).length), [3]);
  await page.waitForFunction(() => !syncEnCours && !Object.keys(joursModifies()).length, null, { timeout: 12000 });
  const jour = await page.evaluate(() => todayStr());
  assert.deepEqual(srv.table('journees').find(l => l.utilisateur === lea && l.jour === jour).donnees.workouts.map(w => [w.type, w.seriesFaites]), [['musculation', 3]]);
}));

test("deux appareils du même compte : ce qui est noté sur le téléphone arrive sur la tablette dès qu'elle revient au premier plan, sans rien écraser de ce qu'elle a noté de son côté", async () => {
  const tel = await ouvrir({ preparer: srv => { compteInstalle(srv, 'lea@exemple.fr', 'secret123', 'lea.fit'); } });
  // La tablette : un autre navigateur (son propre stockage), branché sur le même serveur.
  const ctx2 = await navigateur.newContext({ viewport: { width: 393, height: 852 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  try {
    await ctx2.route(/^https?:/, r => {
      const url = new URL(r.request().url());
      if (url.host === HOTE_APPLI) { const f = path.join(RACINE, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)); return f.startsWith(RACINE + path.sep) && fs.existsSync(f) ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' }); }
      if (/\/npm\/chart\.js@/.test(url.href)) return r.fulfill({ path: CHART_JS, contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' } });
      if (/\/npm\/@supabase\/supabase-js@/.test(url.href)) return r.fulfill({ path: SUPABASE_JS, contentType: 'application/javascript', headers: { 'access-control-allow-origin': '*' } });
      if (url.host === HOTE_SUPABASE) return tel.srv.route(r);
      return r.abort();
    });
    await ctx2.addInitScript(() => { try { if (!localStorage.getItem('installPopupVu')) localStorage.setItem('installPopupVu', String(Date.now())); } catch (e) {} });
    const tab = await ctx2.newPage();
    const erreursTab = [];
    tab.on('pageerror', e => erreursTab.push(e.message));
    await charger(tab);
    for (const p of [tel.page, tab]) { await connecter(p, 'lea@exemple.fr', 'secret123'); await connectee(p, 'lea@exemple.fr'); await synchroFinie(p); }
    // Le téléphone note le déjeuner, la tablette le dîner (chacun de son côté).
    await noter(tel.page, 'lunch', 'Déjeuner noté sur le téléphone');
    await tel.page.waitForFunction(() => !syncEnCours && !Object.keys(joursModifies()).length, null, { timeout: 12000 });
    await noter(tab, 'dinner', 'Dîner noté sur la tablette');
    await tab.waitForFunction(() => !syncEnCours && !Object.keys(joursModifies()).length, null, { timeout: 12000 });
    assert.deepEqual(await repasLocaux(tab, 'lunch'), ['Déjeuner noté sur le téléphone'], 'la tablette a reçu le déjeuner en envoyant le dîner');
    // Le téléphone revient au premier plan : il reçoit le dîner.
    await tel.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await tel.page.waitForFunction(() => ((appData[todayStr()] || { meals: {} }).meals.dinner || []).length === 1, null, { timeout: 12000 });
    assert.deepEqual(await repasLocaux(tel.page, 'dinner'), ['Dîner noté sur la tablette']);
    assert.deepEqual(await repasLocaux(tel.page, 'lunch'), ['Déjeuner noté sur le téléphone']);
    assert.deepEqual(tel.erreurs.concat(erreursTab), []);
  } finally { await ctx2.close(); await tel.ctx.close(); }
});
