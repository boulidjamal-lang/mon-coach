/* Tests de bout en bout d'Askēsis : l'appli réelle (index.html) dans Chromium,
   pilotée comme un utilisateur ou par ses propres fonctions quand l'écran
   n'apporte rien (ex. : choisir un exercice dans la liste). Chaque test part
   d'une appli vierge (stockage local vide) et échoue si la page lève la
   moindre erreur JavaScript.
   Lancer : npm install, puis npm test. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { lancerNavigateur, ouvrirAppli, RACINE } = require('./outils');
const { P, installerFauxSupabase, injectionsTrouvees } = require('./injection');
const { creerServeur, brancherServeur } = require('./serveur');

let navigateur;
before(async () => { navigateur = await lancerNavigateur(); });
after(async () => { if (navigateur) await navigateur.close(); });

/* Faux Supabase de l'Administration : tables et fonctions répondent selon
   window.__rep (« table:nom » ou « rpc:nom », valeur ou fonction de la
   requête) ; chaque appel est noté dans window.__appels. { __404vide: true }
   imite supabase-js face à une table absente comptée en « head » : ni
   erreur, ni compte. */
function installerFauxAdmin(page, fabrique) {
  return page.evaluate(code => {
    window.__appels = [];
    window.__rep = Object.assign({}, (0, eval)('(' + code + ')')());
    const repondre = (cle, q) => {
      const r = window.__rep[cle];
      const v = typeof r === 'function' ? r(q) : r;
      if (v && v.__erreur) return { data: null, error: v.__erreur, count: null };
      if (v && v.__404vide) return { data: null, error: null, count: null, status: 204, statusText: 'No Content' };
      return { data: v === undefined ? (q.un ? null : []) : v, error: null, count: q.compte != null ? q.compte : Array.isArray(v) ? v.length : 0 };
    };
    const requete = table => {
      const q = { table, op: 'select', filtres: [] };
      const b = {
        select: (c, o) => { if (q.op === 'select') q.cols = c; if (o && o.head) q.tete = true; return b; },
        insert: v => { q.op = 'insert'; q.valeur = v; return b; },
        update: v => { q.op = 'update'; q.valeur = v; return b; },
        upsert: v => { q.op = 'upsert'; q.valeur = v; return b; },
        delete: () => { q.op = 'delete'; return b; },
        maybeSingle: () => { q.un = true; return b; }, single: () => { q.un = true; return b; },
        then: (ok, ko) => {
          window.__appels.push(['from', table, q.op, q.filtres, q.valeur === undefined ? null : JSON.parse(JSON.stringify(q.valeur))]);
          const cle = 'table:' + table + (q.op === 'select' ? (q.tete ? ':compte' : '') : ':' + q.op);
          const r = repondre(cle, q);
          if (q.tete && !r.error) { r.count = typeof r.data === 'number' ? r.data : r.count; r.data = null; }
          return Promise.resolve(r).then(ok, ko);
        },
      };
      ['eq', 'neq', 'gte', 'lte', 'gt', 'lt', 'is', 'in', 'or', 'ilike', 'order', 'limit', 'range'].forEach(m => {
        b[m] = (...a) => { if (!['order', 'limit', 'range'].includes(m)) q.filtres.push([m, ...a]); return b; };
      });
      return b;
    };
    supa = {
      from: requete,
      rpc: (nom, args) => { window.__appels.push(['rpc', nom, args === undefined ? null : JSON.parse(JSON.stringify(args))]); return Promise.resolve(repondre('rpc:' + nom, { args })); },
      functions: { invoke: async () => ({ data: { pret: true }, error: null }) },
      storage: { from: () => requete('stockage') },
      auth: { getSession: async () => ({ data: { session: null } }), onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) }
    };
    sessionUtilisateur = { id: 'admin', email: ADMIN_EMAIL };
  }, (fabrique || (() => ({}))).toString());
}

async function avecAppli(options, corps) {
  const appli = await ouvrirAppli(navigateur, options);
  try {
    await corps(appli);
    assert.deepEqual(appli.erreurs, [], 'erreurs JavaScript dans la page');
    const csp = await appli.page.evaluate(() => window.__csp || []).catch(() => []);
    assert.deepEqual(csp, [], 'violations de la politique de sécurité du contenu');
  } finally {
    await appli.ctx.close();
  }
}

test('les versions des bibliothèques sont figées', () => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  // Seuls les scripts venus d'un CDN ont une version à figer (assets/donnees.js est à nous).
  const scripts = [...html.matchAll(/<script[^>]*src="(https?:[^"]+)"/g)].map(m => m[1]);
  for (const src of scripts) assert.match(src, /@\d+\.\d+\.\d+/, `version exacte manquante : ${src}`);
  // Chaque bibliothèque externe porte le hachage de son contenu, calculé sur le fichier du paquet installé.
  const crypto = require('crypto');
  const hache = f => 'sha384-' + crypto.createHash('sha384').update(fs.readFileSync(f)).digest('base64');
  const balises = [...html.matchAll(/<script[^>]*src="(https?:[^"]+)"[^>]*>/g)].map(m => m[0]);
  assert.equal(balises.length, 3);
  for (const b of balises) assert.match(b, /integrity="sha384-[A-Za-z0-9+/=]+" crossorigin="anonymous"/, b);
  const attendu = { 'chart.js': hache(path.join(RACINE, 'node_modules/chart.js/dist/chart.umd.min.js')) };
  const chart = balises.find(b => b.includes('chart.js'));
  assert.ok(chart.includes(attendu['chart.js']), 'le hachage de Chart.js correspond au paquet installé');
  assert.ok(html.includes('<meta http-equiv="Content-Security-Policy"'), 'politique de sécurité du contenu présente');
  const versionChart = JSON.parse(fs.readFileSync(path.join(RACINE, 'node_modules/chart.js/package.json'), 'utf8')).version;
  assert.ok(html.includes(`chart.js@${versionChart}/`), `les tests utilisent Chart.js ${versionChart}, l'appli une autre version`);
});

test('hors ligne : le service worker garde la page, ses données et ses recettes', () => {
  const sw = fs.readFileSync(path.join(RACINE, 'sw.js'), 'utf8');
  // La page est préchargée ; ses fichiers le sont à l'adresse qu'elle leur donne (empreinte comprise), lue dans index.html.
  const liste = sw.match(/const A_PRECHARGER = \[([^\]]*)\]/)[1];
  assert.ok(liste.includes("'index.html'"));
  assert.match(sw, /html\.match\(MOTIF_FICHIERS\)/);
  const motif = new RegExp(sw.match(/const MOTIF_FICHIERS = \/(.*)\/g;/)[1], 'g');
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  const fichiers = [...new Set(html.match(motif) || [])].map(u => u.replace(/\?v=.*/, '')).sort();
  assert.deepEqual(fichiers, ['assets/donnees.js', 'assets/recettes.js', 'assets/styles.css'], 'les trois fichiers de la page sont préchargés');
  assert.match(html, /<script src="assets\/donnees\.js\?v=[0-9a-f]{10}"><\/script>/);
  // Les recettes ne bloquent plus la page : chargées à part, mais toujours préchargées hors ligne.
  assert.ok(!/<script src="assets\/recettes\.js/.test(html), 'plus de balise bloquante pour les recettes');
  assert.match(html, /s\.src = 'assets\/recettes\.js\?v=[0-9a-f]{10}'/, 'chargeur à la demande');
  for (const f of ['assets/styles.css', 'assets/donnees.js', 'assets/recettes.js']) assert.ok(fs.existsSync(path.join(RACINE, f)), f);
});

test("fichiers à empreinte : l'adresse de la feuille de style, des données et des recettes porte l'empreinte de leur contenu (sinon : npm run versions), le service worker sert la copie de cette adresse exacte et jette les anciennes, et la version en ligne se reconnaît aussi à ces adresses", () => avecAppli({}, async ({ page }) => {
  const crypto = require('crypto');
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  for (const f of ['assets/styles.css', 'assets/donnees.js', 'assets/recettes.js']) {
    const attendu = crypto.createHash('sha256').update(fs.readFileSync(path.join(RACINE, f))).digest('hex').slice(0, 10);
    const trouve = [...html.matchAll(new RegExp('["\']' + f.replace(/[.]/g, '\\.') + '(\\?v=[0-9a-f]+)?["\']', 'g'))].map(m => m[1] || '');
    assert.ok(trouve.length >= 1, f + ' référencé dans la page');
    assert.deepEqual([...new Set(trouve)], ['?v=' + attendu], f + " : empreinte à jour (lance « npm run versions » après avoir modifié le fichier)");
  }
  const sw = fs.readFileSync(path.join(RACINE, 'sw.js'), 'utf8');
  assert.match(sw, /async function fichierAEmpreinte\(req\)/);
  assert.match(sw, /e\.respondWith\(fichierAEmpreinte\(req\)\)/);
  // Une version qui ne change que la feuille de style (donc son adresse) est bien vue comme nouvelle.
  const r = await page.evaluate(html => {
    const doc = s => new DOMParser().parseFromString(s, 'text/html');
    const meme = empreinteDocument(doc(html)) === empreinteDocument(document);
    const autreStyle = empreinteDocument(doc(html.replace(/assets\/styles\.css\?v=[0-9a-f]+/, 'assets/styles.css?v=0000000000'))) !== empreinteDocument(doc(html));
    const autresDonnees = empreinteDocument(doc(html.replace(/assets\/donnees\.js\?v=[0-9a-f]+/, 'assets/donnees.js?v=0000000000'))) !== empreinteDocument(doc(html));
    return { meme, autreStyle, autresDonnees };
  }, html);
  assert.deepEqual(r, { meme: true, autreStyle: true, autresDonnees: true });
  // Les recettes chargées à la demande n'y changent rien (leur balise est ajoutée en route).
  const apres = await page.evaluate(async html => { await chargerRecettesAskesis(); return empreinteDocument(document) === empreinteDocument(new DOMParser().parseFromString(html, 'text/html')); }, html);
  assert.equal(apres, true);
}));

test('recettes à la demande (lot 11) : la liste se remplit à leur arrivée et une recette se retrouve par son identifiant', () => avecAppli({ recettes: false }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const res = { avant: recettesAskesis().length };
    await chargerRecettesAskesis();
    const toutes = recettesAskesis();
    res.apres = toutes.length;
    res.trouvee = !!(toutes[0] && trouverRecette(toutes[0].id));
    allerA('repas'); renderApp(); ouvrirFeuilleRepas('lunch'); depuisFeuille('recette');
    await new Promise(ok => setTimeout(ok, 50));
    res.lignes = document.querySelectorAll('#choix-recette-askesis .recette-ligne, #choix-recette-askesis [onclick*="choisirRecette"], #choix-recette-askesis button').length;
    return res;
  });
  assert.ok(r.apres > 400, 'plus de 400 recettes : ' + r.apres);
  assert.equal(r.trouvee, true);
  assert.ok(r.lignes > 0, 'la bibliothèque affiche les recettes');
}));

test("les consignes envoyées à l'IA sont du texte : pas de balisage (une flèche y devenait une icône SVG)", () => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  const consignes = [...html.matchAll(/const prompt = `([\s\S]*?)`;/g)].map(m => m[1]);
  assert.ok(consignes.length >= 4, 'les consignes ne se retrouvent plus : ' + consignes.length);
  consignes.forEach(c => assert.ok(!/<svg|<path|<\/?(div|span|b)\b/.test(c), 'balisage dans une consigne : ' + c.slice(0, 80)));
  // Une journée sans pas notés disait « Pas: undefined » à l'IA.
  assert.ok(!consignes.some(c => /\$\{day\.steps\}/.test(c)), 'les pas de la journée doivent valoir 0 quand ils manquent');
});

test('chaque script de la page se compile', () => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  const blocs = [...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)];
  assert.ok(blocs.length > 0);
  for (const b of blocs) new Function(b[1]);
});

test("l'appli se charge et chaque écran s'ouvre", () => avecAppli({}, async ({ page }) => {
  for (const ecran of ['repas', 'seance', 'stats', 'reglages', 'repas']) {
    await page.evaluate(e => allerA(e), ecran);
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => ecranActif), ecran);
    assert.ok(await page.isVisible('#ecran-' + ecran));
  }
}));

test('ajouter un aliment met à jour le résumé du jour', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    activeMealId = 'lunch';
    document.getElementById('man-name').value = 'Riz test';
    document.getElementById('man-grams').value = '200';
    document.getElementById('man-kcal100').value = '130';
    document.getElementById('man-p100').value = '2.7';
    document.getElementById('man-c100').value = '28';
    document.getElementById('man-f100').value = '0.3';
    validerAjoutManuel();
  });
  const r = await page.evaluate(() => ({ items: getDay(todayStr()).meals.lunch.length, total: document.getElementById('total-kcals').textContent }));
  assert.equal(r.items, 1);
  assert.match(r.total, /260/);
}));

test('les pas se notent depuis Repas du jour et comptent dans la dépense', () => avecAppli({}, async ({ page }) => {
  // Plus de carte des pas dans Activité : la carte « Pas du jour » de Repas du jour suffit
  // (au centre de la roulette, elle ouvre la saisie).
  await page.evaluate(() => allerA('seance'));
  assert.equal(await page.isVisible('#carte-pas-seances'), false);
  await page.evaluate(() => allerA('repas'));
  const avant = await page.evaluate(() => computeTargets(getDay(todayStr()), todayStr()).tdee);
  await page.evaluate(() => centrerCarteRoulette('carte-stats-pas', false));
  await page.click('#carte-stats-pas');
  await page.fill('#saisie-rapide-champ', '8500');
  await page.evaluate(() => validerSaisieRapide());
  const r = await page.evaluate(() => ({ pas: getDay(todayStr()).steps, tdee: computeTargets(getDay(todayStr()), todayStr()).tdee }));
  assert.equal(r.pas, 8500);
  assert.ok(r.tdee > avant, 'les pas en plus doivent augmenter la dépense');
}));

test('une séance de musculation se fait et se termine', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    allerA('seance'); choisirModeSeance('muscu');
    demarrerSeanceLibre();
    ajouterExerciceASession(toutesLesExercices().find(e => e.groupe === 'pectoraux').id);
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    modifierSerieSession(0, 0, 'poids', '60');
    modifierSerieSession(0, 0, 'reps', '10');
    basculerSerieSession(0, 0);
  });
  assert.ok(await page.evaluate(() => musculationSessionActive.exercices[0].series[0].fait));
  await page.evaluate(() => terminerSeance());
  await page.waitForTimeout(300);
  const r = await page.evaluate(() => ({
    enCours: !!musculationSessionActive,
    historique: musculationHistorique.length,
    seanceDuJour: getDay(todayStr()).workouts.filter(w => w.source === 'seance').length
  }));
  assert.deepEqual(r, { enCours: false, historique: 1, seanceDuJour: 1 });
}));

test('musculation : une séance suivie compte toute sa durée, repos compris (3,5 MET), entre 2 et 4 min par série', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const poids = 80, bmr = 1800;
    const k = (min, series) => kcalSeance('musculation', min, poids, series, null, { bmr });
    return {
      parMin: 3.5 * 3.5 * poids / 200 - bmr / 1440,
      normale: k(70, 18), ouverte: k(180, 18), dense: k(20, 18), sansDuree: k(0, 18),
      aLaMain: kcalSeance('musculation', 60, poids, 0, null, { bmr })
    };
  });
  // 18 séries en 70 min : toute la durée, soit 200 à 300 kcal comme les séances mesurées (l'ancien calcul : 88).
  assert.equal(Math.round(r.normale), Math.round(r.parMin * 70));
  assert.ok(r.normale > 200 && r.normale < 300, `séance complète : ${Math.round(r.normale)} kcal`);
  assert.equal(Math.round(r.ouverte), Math.round(r.parMin * 18 * 4), 'restée ouverte : 4 min par série au plus');
  assert.equal(Math.round(r.dense), Math.round(r.parMin * 18 * 2), 'en supersets : 2 min par série au moins');
  assert.equal(Math.round(r.sansDuree), Math.round(r.parMin * 18 * 3), 'sans durée : 3 min par série');
  assert.equal(Math.round(r.aLaMain), Math.round(r.parMin * 60), 'ajoutée à la main : sa durée déclarée, au même MET qu\'une séance suivie');
}));

async function glisser(page, selecteur, dx) {
  // Au milieu de l'écran, comme un utilisateur qui fait défiler : pas sous la barre d'onglets.
  await page.locator(selecteur).first().evaluate(el => el.scrollIntoView({ block: 'center' }));
  const b = await page.locator(selecteur).first().boundingBox();
  const x = b.x + b.width / 2, y = b.y + Math.min(20, b.height / 2);
  await page.mouse.move(x, y); await page.mouse.down();
  for (let k = 1; k <= 10; k++) await page.mouse.move(x + dx * k / 10, y);
  await page.mouse.up();
  await page.waitForTimeout(300);
}

test("éditeur de programme : glisser pour retirer ou remplacer, toucher le nom pour l'historique", () => avecAppli({}, async ({ page, dialogues }) => {
  await page.evaluate(() => {
    allerA('seance'); choisirModeSeance('muscu'); ouvrirCreationProgramme();
    const ids = toutesLesExercices().slice(0, 3).map(e => e.id);
    programmeEnEdition.exercices = ids.slice(0, 2).map(id => ({ exerciceId: id, series: [{ poids: 40, reps: 10 }, { poids: 40, reps: 10 }], tempo: '3010', plage: '8-12' }));
    window.__ids = ids;
    renderProgrammeExercicesEnEdition();
  });
  assert.equal(await page.locator('#programme-exercices-container .btn-delete').count(), 0, 'plus de bouton ✕');
  // Glisser à droite : remplacer
  await glisser(page, '#programme-exercices-container .exo-swipe:nth-child(1) .exo-en-programme-entete', 160);
  await page.waitForSelector('#picker-exercices-modal.show');
  await page.evaluate(() => choisirExercicePicker(window.__ids[2]));
  let r = await page.evaluate(() => programmeEnEdition.exercices.map(e => [e.exerciceId, e.series.length, e.tempo, e.plage]));
  assert.deepEqual(r[0], [await page.evaluate(() => window.__ids[2]), 2, '3010', '8-12']);
  // Glisser à gauche : retirer tout de suite, avec « Annuler » pendant quelques secondes
  await glisser(page, '#programme-exercices-container .exo-swipe:nth-child(2) .exo-en-programme-entete', -160);
  r = await page.evaluate(() => programmeEnEdition.exercices.length);
  assert.equal(r, 1);
  assert.equal(dialogues.length, 0, 'plus de confirmation');
  assert.match(await page.textContent('#toast-annuler'), /retiré/);
  await page.click('#toast-annuler button');
  assert.equal(await page.evaluate(() => programmeEnEdition.exercices.length), 2, 'Annuler le remet');
  await glisser(page, '#programme-exercices-container .exo-swipe:nth-child(2) .exo-en-programme-entete', -160);
  await page.evaluate(() => document.getElementById('toast-annuler').classList.remove('visible'));
  // Toucher le nom : fiche sur le résumé
  await page.click('#programme-exercices-container .exo-en-programme-nom');
  await page.waitForSelector('#fiche-exercice-modal.show');
  assert.equal(await page.evaluate(() => document.querySelector('#fiche-exercice-modal [aria-pressed="true"]')?.textContent.trim()), 'Résumé');
}));

test('éditeur de programme : appui long pour déplacer un exercice', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    allerA('seance'); choisirModeSeance('muscu'); ouvrirCreationProgramme();
    programmeEnEdition.exercices = toutesLesExercices().slice(0, 4).map(e => ({ exerciceId: e.id, series: [{ poids: 40, reps: 10 }] }));
    renderProgrammeExercicesEnEdition();
  });
  const avant = await page.evaluate(() => programmeEnEdition.exercices.map(e => e.exerciceId));
  await page.locator('#programme-exercices-container .exo-en-programme-entete').first().evaluate(el => el.scrollIntoView({ block: 'start' }));
  await page.evaluate(() => window.scrollBy(0, -120));
  const b = await page.locator('#programme-exercices-container .exo-en-programme-entete').first().boundingBox();
  const x = b.x + 60, y = b.y + 15;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.waitForTimeout(600);
  assert.ok(await page.evaluate(() => document.getElementById('programme-exercices-container').classList.contains('reordre')), 'les exercices se replient');
  // Deux cartes repliées plus bas : la hauteur d'une carte repliée, mesurée.
  const pas = await page.evaluate(() => { const z = document.querySelectorAll('#programme-exercices-container .exo-swipe'); return z[1].getBoundingClientRect().top - z[0].getBoundingClientRect().top; });
  for (let k = 1; k <= 10; k++) await page.mouse.move(x, y + k * pas * 0.25);
  await page.mouse.up(); await page.waitForTimeout(300);
  const apres = await page.evaluate(() => programmeEnEdition.exercices.map(e => e.exerciceId));
  assert.deepEqual(apres, [avant[1], avant[2], avant[0], avant[3]]);
  assert.equal(await page.evaluate(() => !!document.querySelector('#fiche-exercice-modal.show')), false, "l'appui long n'ouvre pas la fiche");
  assert.equal(await page.locator('#programme-exercices-container .exo-en-programme-reordre').count(), 0, 'plus de flèches');
}));

test("séries par muscle : une série « Échec » ou « Dégressif » compte toujours ; une série trop légère le dit en séance, et le RIR noté la fait compter", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    const avant = decalerJours(todayStr(), -3);
    musculationHistorique = [{ id: 'h1', date: avant, exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 22, reps: 10, fait: true }] }] }];
    allerA('seance'); choisirModeSeance('muscu');
    musculationSessionActive = { programmeId: null, programmeNom: null, debut: Date.now(), notes: '',
      exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [
        { poids: 22, reps: 10, fait: true },
        { poids: 13, reps: 10, fait: true },
        { poids: 13, reps: 8, fait: true, technique: 'echec' },
        { poids: 13, reps: 10, fait: true, technique: 'degressif' },
        { poids: 13, reps: 10 }] }] };
    sauvegarderSessionActive(); renderSeance(); renderSessionModal();
    const compter = () => ajouterSeriesParGroupe({}, musculationSessionActive.exercices, { historique: musculationHistorique })[exo.groupe];
    const res = { avant: compter(), legeres: [...document.querySelectorAll('#session-exercices-container .serie-legere span')].map(x => x.textContent) };
    document.querySelector('#session-exercices-container .serie-legere button').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.bandeOuverte = !!document.querySelector('#session-exercices-container .rir-bande');
    res.legeresPendantBande = document.querySelectorAll('#session-exercices-container .serie-legere').length;
    [...document.querySelectorAll('#session-exercices-container .rir-choix')].find(b => b.textContent === '2').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.apres = compter();
    res.legeresApres = document.querySelectorAll('#session-exercices-container .serie-legere').length;
    res.unitaires = [
      estSerieDeTravail({ fait: true, poids: 13, reps: 10 }, 29.3),
      estSerieDeTravail({ fait: true, poids: 13, reps: 10, technique: 'echec' }, 29.3),
      estSerieDeTravail({ fait: true, poids: 13, reps: 10, technique: 'degressif' }, 29.3),
      estSerieDeTravail({ fait: true, poids: 13, reps: 10, technique: 'echauffement' }, 29.3),
      estSerieDeTravail({ fait: false, poids: 13, reps: 10, technique: 'echec' }, 29.3)];
    musculationSessionActive = null; musculationHistorique = [];
    return res;
  });
  assert.deepEqual(r.unitaires, [false, true, true, false, false]);
  assert.equal(r.avant, 3, '22 kg, échec et dégressif comptent ; 13 kg sans rien, non');
  assert.deepEqual(r.legeres, ['Trop légère pour compter par muscle.']);
  assert.deepEqual([r.bandeOuverte, r.legeresPendantBande], [true, 0]);
  assert.deepEqual([r.apres, r.legeresApres], [4, 0]);
}));

test('séance en cours : appui long sur un exercice pour le déplacer', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    allerA('seance'); choisirModeSeance('muscu');
    musculationSessionActive = { programmeId: null, programmeNom: null, debut: Date.now(), notes: '',
      exercices: toutesLesExercices().slice(0, 4).map(e => ({ exerciceId: e.id, nom: e.nom, series: [{ poids: 40, reps: 10, fait: true }, { poids: 40, reps: 10 }] })) };
    // Les deux derniers en superset ; un repos en cours sur le premier.
    musculationSessionActive.exercices[2].supersetSuivant = true;
    reposActifs = { '0_0': Date.now() };
    sauvegarderSessionActive(); renderSeance();
  });
  const avant = await page.evaluate(() => musculationSessionActive.exercices.map(e => e.exerciceId));
  const entete = page.locator('#session-exercices-container .session-exo-entete').first();
  await entete.evaluate(el => el.scrollIntoView({ block: 'start' }));
  await page.evaluate(() => window.scrollBy(0, -120));
  const b = await page.locator('#session-exercices-container .session-exo-nom').first().boundingBox();
  const x = b.x + 20, y = b.y + b.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.waitForTimeout(600);
  assert.ok(await page.evaluate(() => document.getElementById('session-exercices-container').classList.contains('reordre')), 'les exercices se replient');
  const pas = await page.evaluate(() => { const z = document.querySelectorAll('#session-exercices-container .exo-swipe'); return z[1].getBoundingClientRect().top - z[0].getBoundingClientRect().top; });
  for (let k = 1; k <= 10; k++) await page.mouse.move(x, y + k * pas * 0.25);
  await page.mouse.up(); await page.waitForTimeout(300);
  const r = await page.evaluate(() => ({
    ordre: musculationSessionActive.exercices.map(e => e.exerciceId),
    supersets: musculationSessionActive.exercices.map(e => !!e.supersetSuivant),
    repos: Object.keys(reposActifs),
    replie: document.getElementById('session-exercices-container').classList.contains('reordre'),
    fiche: !!document.querySelector('#fiche-exercice-modal.show'),
    garde: JSON.parse(localStorage.getItem(MUSCU_SESSION_KEY)).exercices.map(e => e.exerciceId)
  }));
  // Posé au milieu du superset, il le rejoint ; son repos le suit.
  assert.deepEqual(r.ordre, [avant[1], avant[2], avant[0], avant[3]]);
  assert.deepEqual(r.supersets, [false, true, true, false]);
  assert.deepEqual(r.repos, ['2_0']);
  assert.equal(r.replie, false);
  assert.equal(r.fiche, false, "l'appui long n'ouvre pas la fiche");
  assert.deepEqual(r.garde, r.ordre, 'la séance enregistrée suit');
  // Un simple toucher sur le nom ouvre toujours la fiche.
  await page.locator('#session-exercices-container .session-exo-nom').first().click();
  assert.equal(await page.evaluate(() => !!document.querySelector('#fiche-exercice-modal.show')), true);
}));

test('remplacer un exercice propose des exercices similaires', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const squat = toutesLesExercices().find(e => /^squat avec barre$/i.test(e.nom)) || toutesLesExercices().find(e => /squat/i.test(e.nom));
    allerA('seance'); choisirModeSeance('muscu'); demarrerSeanceLibre(); ajouterExerciceASession(squat.id);
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    remplacerExerciceSession(0);
    const titres = [...document.querySelectorAll('#picker-liste-exercices .picker-titre-bloc')].map(x => x.textContent);
    const lignes = [...document.querySelectorAll('#picker-liste-exercices .exo-ligne')].slice(0, 6).map(x => x.querySelector('.exo-ligne-nom').textContent);
    return { squat: squat.nom, titres, lignes };
  });
  assert.deepEqual(r.titres, ['Exercices similaires', 'Toute la bibliothèque']);
  assert.ok(r.lignes.filter(n => /squat/i.test(n)).length >= 4, 'des squats sont proposés pour remplacer un squat : ' + r.lignes.join(', '));
  assert.ok(!r.lignes.includes(r.squat), "l'exercice remplacé n'est pas proposé");
}));

test('un programme se crée puis se supprime sans revenir', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    allerA('seance'); choisirModeSeance('muscu');
    ouvrirCreationProgramme();
    document.getElementById('programme-nom-input').value = 'Push test';
    ouvrirPickerExercices('programme');
    choisirExercicePicker(toutesLesExercices()[0].id);
    document.querySelectorAll('.modal.show, .feuille.show').forEach(m => m.classList.remove('show'));
    validerProgramme();
  });
  const id = await page.evaluate(() => (musculationProgrammes.find(p => p.nom === 'Push test') || {}).id);
  assert.ok(id, 'le programme doit être enregistré');
  assert.match(await page.textContent('#programmes-liste-container'), /Push test/);
  await page.evaluate(id => supprimerProgramme(id), id);
  const r = await page.evaluate(id => ({
    reste: musculationProgrammes.some(p => p.id === id),
    marque: !!(JSON.parse(localStorage.getItem(MUSCU_TOMBES_LS) || '{}').programmes_musculation || {})[id]
  }), id);
  assert.deepEqual(r, { reste: false, marque: true });
}));

test('le cardio : ajouter, modifier, supprimer une séance', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => { allerA('seance'); choisirModeSeance('cardio'); });
  const avant = await page.evaluate(() => computeTargets(getDay(todayStr()), todayStr()).tdee);
  await page.click('.cardio-ajouter');
  // ouvrirModal place le curseur dans le premier champ 60 ms après
  // l'ouverture : on l'attend, sinon la saisie suivante y atterrirait.
  await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'cardio-duree');
  await page.fill('#cardio-duree', '30');
  await page.fill('#cardio-distance', '5');
  assert.match(await page.textContent('#cardio-allure'), /6:00 \/km/);
  await page.click('#modal-cardio .btn-primary');
  let r = await page.evaluate(() => ({ nb: seancesCardio().length, w: seancesCardio()[0].w, tdee: computeTargets(getDay(todayStr()), todayStr()).tdee }));
  assert.equal(r.nb, 1);
  assert.deepEqual([r.w.type, r.w.time, r.w.distance, r.w.intensite], ['course', 30, 5, 2]);
  assert.ok(r.tdee > avant, 'la séance doit augmenter la dépense du jour');
  assert.match(await page.textContent('#seance-cardio .cardio-gros'), /^30/);
  // Modifier : passer en intense (compte double dans la jauge)
  await page.click('#seance-cardio .cardio-seance');
  await page.click('#cardio-intensites button:nth-child(3)');
  await page.click('#modal-cardio .btn-primary');
  assert.match(await page.textContent('#seance-cardio .cardio-gros'), /^60/);
  // Supprimer
  await page.click('#seance-cardio .cardio-seance');
  await page.click('#btn-suppr-cardio');
  r = await page.evaluate(() => seancesCardio().length);
  assert.equal(r, 0);
}));

test("historique d'un programme : toucher un exercice ouvre sa courbe", () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const exo = toutesLesExercices().find(e => e.groupe === 'epaules') || toutesLesExercices()[0];
    for (let k = 0; k < 4; k++) {
      const date = shiftDate(todayStr(), -7 * k);
      musculationHistorique.push({ id: 'h' + k, programmeId: 'p1', programmeNom: 'Épaules', date, debut: Date.now() - 3e6, fin: Date.now(), dureeMin: 50, maj: Date.now(),
        exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 20 + k, reps: 10, fait: true }, { poids: 22 + k, reps: 8, fait: true }] }] });
    }
    sauvegarderHistorique();
    allerA('stats'); choisirOngletStats('muscu'); ouvrirRepliMuscu('seances');
  });
  await page.click('#muscu-stats-programmes [onclick^="voirDetailProgramme"]');
  await page.waitForSelector('#programme-detail-modal.show');
  await page.click('#programme-detail-container .detail-exo-titre');
  await page.waitForSelector('#fiche-exercice-modal.show');
  await page.waitForTimeout(400);
  const r = await page.evaluate(() => ({ visible: !!document.querySelector('#fiche-exercice-modal.show'), courbe: !!document.querySelector('#fiche-resume-courbe canvas, #fiche-resume-courbe svg') }));
  assert.deepEqual(r, { visible: true, courbe: true });
}));

test('la bibliothèque s\'ouvre vite et ne lance que quelques vidéos', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const t0 = performance.now(); ouvrirBibliotheque(); const duree = performance.now() - t0;
    return { duree, lignes: document.querySelectorAll('#picker-liste-exercices .exo-ligne').length, total: toutesLesExercices().length };
  });
  assert.ok(r.total > 200);
  assert.ok(r.lignes <= 60, `rendu progressif attendu, ${r.lignes} lignes d'un coup`);
  assert.ok(r.duree < 200, `ouverture trop lente : ${Math.round(r.duree)} ms`);
  for (let k = 0; k < 15; k++) { await page.evaluate(() => { document.querySelector('#picker-exercices-modal .modal-content').scrollTop += 1200; }); await page.waitForTimeout(50); }
  await page.waitForTimeout(700);
  const apres = await page.evaluate(() => ({ lignes: document.querySelectorAll('#picker-liste-exercices .exo-ligne').length, videos: document.querySelectorAll('#picker-liste-exercices video').length }));
  assert.ok(apres.lignes > r.lignes, 'la suite se charge en défilant');
  assert.ok(apres.videos <= 4, `${apres.videos} vidéos à la fois`);
  // Liste immobile : plus aucune vidéo créée ni retirée (pas de clignotement)
  const remous = await page.evaluate(() => new Promise(ok => {
    let n = 0;
    const obs = new MutationObserver(ms => ms.forEach(m => [...m.addedNodes, ...m.removedNodes].forEach(x => { if (x.tagName === 'VIDEO' || x.tagName === 'IMG') n++; })));
    obs.observe(document.getElementById('picker-liste-exercices'), { childList: true, subtree: true });
    setTimeout(() => { obs.disconnect(); ok(n); }, 2500);
  }));
  assert.equal(remous, 0, `${remous} vignettes remplacées alors que la liste ne bouge pas`);
  // La recherche filtre toujours toute la base
  await page.fill('#picker-recherche', 'développé couché');
  await page.waitForTimeout(300);
  assert.ok(await page.evaluate(() => document.querySelectorAll('#picker-liste-exercices .exo-ligne').length) > 0);
}));

test("un lien SmartWorkout collé comme vidéo n'est plus affiché (site comme app) ; une autre image reste une image", () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; });   // règle hors bêta : sans les vidéos SmartWorkout
  const r = await page.evaluate(() => {
    const IMG_AB_COASTER = 'https://api.smartworkout.app/asset/image/4e939dab-2978-4d2f-82f0-74cafb543e9a';
    const connu = videoExercice({ id: 'x', video: IMG_AB_COASTER });
    const inconnu = videoExercice({ id: 'y', video: 'https://exemple.fr/photo.jpg' });
    const vraieVideo = videoExercice({ id: 'z', video: 'https://exemple.fr/demo.mp4' });
    // Vignette et fiche d'un exercice dont l'image est inconnue : une photo, pas un carré noir
    const vignette = medaillonExercice({ id: 'y', nom: 'Test', groupe: 'abdominaux', materiel: 'poids_corps', video: 'https://exemple.fr/photo.jpg' });
    return { connu, inconnu, vraieVideo, vignetteImg: /^<img/.test(vignette) };
  });
  assert.equal(r.connu, null);
  assert.equal(r.inconnu.video, null);
  assert.equal(r.inconnu.poster, 'https://exemple.fr/photo.jpg');
  assert.equal(r.vraieVideo.video, 'https://exemple.fr/demo.mp4');
  assert.ok(r.vignetteImg, 'une image inconnue s\'affiche comme photo');
}));

test('stats muscu : détail par faisceau et déséquilibres (pecs, épaules, dos)', () => avecAppli({}, async ({ page }) => {
  const lire = () => page.evaluate(() => {
    renderZonesMuscu('muscu-zones-container');
    const res = {};
    document.querySelectorAll('#muscu-zones-container details.faisceaux').forEach(d => {
      res[d.dataset.groupe] = {
        lignes: d.querySelectorAll('.faisceau-ligne').length,
        alertes: [...d.querySelectorAll('.alerte-volume-seance')].map(a => a.textContent.trim())
      };
    });
    return res;
  });
  // Semaine déséquilibrée : développé couché, développé militaire et tractions seulement.
  await page.evaluate(() => {
    allerA('stats'); choisirOngletStats('muscu');
    const id = nom => { const e = toutesLesExercices().find(x => x.nom === nom); if (!e) throw new Error('exercice introuvable : ' + nom); return e.id; };
    const series = n => Array.from({ length: n }, () => ({ poids: 50, reps: 8, fait: true, rir: 1 }));
    window.ajouterSeanceTest = noms => {
      musculationHistorique.unshift({ id: 'test-' + musculationHistorique.length, date: todayStr(), exercices: noms.map(nom => ({ exerciceId: id(nom), series: series(6) })) });
    };
    ajouterSeanceTest(['Développé couché avec barre', 'Développé épaules avec haltères', 'Tractions prise large']);
  });
  let r = await lire();
  assert.deepEqual(Object.keys(r).sort(), ['biceps', 'dos', 'epaules', 'pectoraux', 'triceps']);
  assert.deepEqual([r.pectoraux.lignes, r.epaules.lignes, r.dos.lignes], [3, 3, 2]);
  const toutes = ['pectoraux', 'epaules', 'dos'].flatMap(g => r[g].alertes).join(' | ');
  for (const motif of [/postérieur/, /latéral/, /haut des pectoraux/i, /rowing/i]) assert.match(toutes, motif);
  // La somme des faisceaux retombe sur le total du groupe.
  const ecart = await page.evaluate(() => {
    const f = {};
    const s = seriesSemaine(lundiDeLaSemaine(todayStr()), false, null, f);
    return Object.keys(FAISCEAUX).map(g => Math.abs(FAISCEAUX[g].reduce((t, [c]) => t + (f[c] || 0), 0) - (s[g] || 0)));
  });
  assert.ok(ecart.every(e => e < 1e-9), 'faisceaux ≠ total du groupe : ' + ecart);
  // Compléter : incliné, rowing, oiseau, élévations latérales → plus d'alerte.
  await page.evaluate(() => ajouterSeanceTest(['Développé incliné avec haltères', 'Rowing barre buste penché', 'Oiseau à la poulie', 'Élévation latérale avec haltères']));
  r = await lire();
  assert.deepEqual(['pectoraux', 'epaules', 'dos'].flatMap(g => r[g].alertes), []);
}));

test("rotations de l'épaule : la coiffe des rotateurs travaille (sous-scapulaire en interne, sous-épineux et petit rond en externe) — nommée dans la liste et la fiche", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const ids = ['e1267', 'e1268', 'e1269', 'sw-rotation-externe-en-decubitus-lateral', 'sw-rotation-externe-de-l-x27-epaule-en-position-assise', 'sw-rotation-cubaine-avec-halteres', 'e43'];
    const res = { exos: ids.map(id => { const e = trouverExercice(id); return [e.nom, e.materiel, e.groupe]; }),
      textes: ['e1267', 'e43'].map(id => musclesExerciceTexte(trouverExercice(id))) };
    afficherFicheExerciceBiblio('e1267');
    res.fiche = (document.querySelector('#fiche-exercice-container .fiche-coiffe') || {}).textContent || '';
    fermerModal('fiche-exercice-modal');
    afficherFicheExerciceBiblio('e43');
    res.ficheLaterale = !!document.querySelector('#fiche-exercice-container .fiche-coiffe');
    fermerModal('fiche-exercice-modal');
    return res;
  });
  assert.deepEqual(r.exos, [
    ['Rotation interne à 90° à la poulie', 'poulie', 'epaules'],
    ['Rotation externe à 90° à la poulie', 'poulie', 'epaules'],
    ['Rotation externe à la poulie, coude au corps', 'poulie', 'epaules'],
    ['Rotation externe en décubitus latéral', 'haltere', 'epaules'],
    ["Rotation externe de l'épaule en position assise", 'haltere', 'epaules'],
    ['Rotation cubaine avec haltères', 'haltere', 'epaules'],
    ['Élévation latérale à la poulie', 'poulie', 'epaules']
  ]);
  assert.deepEqual(r.textes, [{ principal: 'Épaules (coiffe des rotateurs)', secondaires: ['Pectoraux', 'Dos'] }, { principal: 'Épaules', secondaires: [] }]);
  assert.equal(r.fiche, 'Coiffe des rotateurs : sous-scapulaire.');
  assert.equal(r.ficheLaterale, false);
}));

test('faisceaux : affichés sur la fiche, réglables dans Administration, données piégées ignorées', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const exo = toutesLesExercices().find(e => e.nom === 'Développé incliné avec haltères');
    const res = {};
    // Fiche : estimation (haut principal, milieu un peu ; antérieur pour les épaules).
    afficherFicheExerciceBiblio(exo.id);
    const lire = () => [...document.querySelectorAll('#fiche-exercice-container .fiche-faisceaux')].map(l => [...l.children].map(x => x.textContent.trim()).join(' '));
    res.ficheEstimee = lire();
    res.noteEstimee = /Estimés/.test(document.querySelector('#fiche-exercice-container .fiche-faisceaux-bloc').textContent);
    fermerModal('fiche-exercice-modal');
    // Administration : toucher « Bas » (non sollicité → principal), « Haut » (principal → un peu).
    editerExerciceAdmin({ ...exo, estBase: true });
    const puce = cle => document.querySelector(`#edit-exo-faisceaux [data-groupe="pectoraux"] [data-faisceau="${cle}"]`);
    res.avant = ['pec_haut', 'pec_milieu', 'pec_bas'].map(c => puce(c).dataset.niveau);
    puce('pec_bas').click(); puce('pec_haut').click();
    res.apres = ['pec_haut', 'pec_milieu', 'pec_bas'].map(c => puce(c).dataset.niveau);
    res.enregistre = faisceauxAEnregistrer(document.getElementById('edit-exo-groupe').value);
    document.querySelector('#edit-exo-faisceaux [data-groupe="pectoraux"] .admin-faisceaux-tete button').click();
    res.retourAuto = faisceauxAEnregistrer('pectoraux');
    fermerModal('modal-edit-exercice-admin');
    // Choix enregistré : il passe avant l'estimation, sur la fiche et dans les stats.
    exo.faisceaux = { pectoraux: { pec_bas: 2, pec_haut: 1 } };
    afficherFicheExerciceBiblio(exo.id);
    res.ficheChoisie = lire();
    res.poids = repartitionFaisceaux(exo, 'pectoraux');
    // Données piégées (exercice partagé par un autre compte) : ignorées.
    res.piege = repartitionFaisceaux({ nom: 'Développé couché', groupe: 'pectoraux', faisceaux: { pectoraux: { '<img src=x onerror=alert(1)>': 2, pec_haut: 7, constructor: 2 } } }, 'pectoraux');
    delete exo.faisceaux;
    return res;
  });
  assert.deepEqual(r.ficheEstimee, ['Pectoraux Haut Milieu', 'Épaules Antérieur', 'Triceps Longue portion Vaste latéral Vaste médial']);
  assert.ok(r.noteEstimee);
  assert.deepEqual(r.avant, ['2', '1', '0']);
  assert.deepEqual(r.apres, ['1', '1', '2']);
  assert.deepEqual(r.enregistre, { pectoraux: { pec_haut: 1, pec_milieu: 1, pec_bas: 2 } });
  assert.equal(r.retourAuto, null);
  assert.deepEqual(r.ficheChoisie, ['Pectoraux Haut Bas', 'Épaules Antérieur', 'Triceps Longue portion Vaste latéral Vaste médial']);
  assert.ok(Math.abs(r.poids.pec_bas - 1 / 1.4) < 1e-9 && Math.abs(r.poids.pec_haut - 0.4 / 1.4) < 1e-9);
  assert.deepEqual(r.piege, { pec_milieu: 0.6, pec_haut: 0.2, pec_bas: 0.2 });
}));

test('faisceaux des jambes : règles, alertes et mannequin (fiche et statistiques)', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const exo = nom => { const e = toutesLesExercices().find(x => x.nom === nom); if (!e) throw new Error('exercice introuvable : ' + nom); return e; };
    const res = {};
    res.legExt = repartitionFaisceaux(exo('Extension des jambes'), 'quadriceps');
    res.squat = niveauxDepuisPoids(repartitionFaisceaux(exo('Squat avec barre'), 'quadriceps'));
    res.mollAssis = repartitionFaisceaux(exo('Élévation des mollets assis'), 'mollets');
    res.abduction = repartitionFaisceaux(exo('Abduction de la hanche à la poulie'), 'fessiers');
    res.curl = repartitionFaisceaux(exo('Curl des ischio-jambiers en position couchée'), 'ischios');
    // Semaine : squats (sans les mollets en secondaire), leg curl et mollets debout seulement.
    const series = n => Array.from({ length: n }, () => ({ poids: 50, reps: 8, fait: true, rir: 1 }));
    musculationHistorique.unshift({ id: 'jambes', date: todayStr(), exercices: ['Squat avec haltères', 'Curl des ischio-jambiers en position couchée', 'Élévation des mollets debout'].map(n => ({ exerciceId: exo(n).id, series: series(6) })) });
    allerA('stats'); choisirOngletStats('muscu');
    renderZonesMuscu('muscu-zones-container');
    res.alertes = {};
    document.querySelectorAll('#muscu-zones-container details.faisceaux').forEach(d => {
      res.alertes[d.dataset.groupe] = [...d.querySelectorAll('.alerte-volume-seance')].map(a => a.textContent.trim());
      if (!d.querySelector('svg.figure-faisceaux')) res.sansFigure = (res.sansFigure || []).concat(d.dataset.groupe);
    });
    // Fiche : le mannequin montre les faisceaux, de face et de dos pour un squat.
    afficherFicheExerciceBiblio(exo('Squat avec barre').id);
    res.figuresFiche = [...document.querySelectorAll('#fiche-exercice-container .fiche-faisceaux-bloc figcaption')].map(f => f.textContent);
    res.colores = document.querySelectorAll('#fiche-exercice-container .fiche-faisceaux-bloc svg path[style*="--fx-fiche"]').length;
    return res;
  });
  assert.equal(r.legExt.quad_droit, 0.5);
  assert.deepEqual(r.squat, { quad_ext: 2, quad_int: 2, quad_droit: 1 });
  assert.ok(r.mollAssis.mol_soleaire > r.mollAssis.mol_gastro);
  assert.ok(r.abduction.fes_moyen > r.abduction.fes_grand);
  assert.ok(r.curl.isch_semi > r.curl.isch_biceps);
  assert.match(r.alertes.quadriceps.join(' '), /leg extension/);
  assert.match(r.alertes.ischios.join(' '), /mouvement de hanche/);
  assert.match(r.alertes.mollets.join(' '), /mollets assis/);
  assert.equal(r.sansFigure, undefined, 'chaque détail par faisceau a son mannequin');
  assert.deepEqual(r.figuresFiche, ['Face', 'Dos']);
  assert.ok(r.colores > 4);
}));

test('faisceaux du biceps et du triceps : règles et alertes', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const exo = nom => { const e = toutesLesExercices().find(x => x.nom === nom); if (!e) throw new Error('exercice introuvable : ' + nom); return e; };
    const principal = (nom, g) => Object.entries(niveauxDepuisPoids(repartitionFaisceaux(exo(nom), g))).filter(([, n]) => n === 2).map(([k]) => k).sort();
    const res = {
      incline: principal('Curl incliné assis pour biceps', 'biceps'),
      pupitre: principal('Curl au pupitre avec barre', 'biceps'),
      marteau: principal('Curl prise marteau', 'biceps'),
      overhead: principal('Extension triceps unilatérale au-dessus de la tête', 'triceps'),
      pushdown: principal('Extension des triceps à la corde', 'triceps'),
      serre: principal('Développé couché prise serrée', 'triceps')
    };
    // Semaine : curls au pupitre et pushdowns seulement.
    const series = n => Array.from({ length: n }, () => ({ poids: 30, reps: 10, fait: true, rir: 1 }));
    musculationHistorique.unshift({ id: 'bras', date: todayStr(), exercices: ['Curl au pupitre avec barre', 'Extension des triceps à la corde'].map(n => ({ exerciceId: exo(n).id, series: series(6) })) });
    allerA('stats'); choisirOngletStats('muscu');
    renderZonesMuscu('muscu-zones-container');
    res.alertes = {};
    document.querySelectorAll('#muscu-zones-container details.faisceaux').forEach(d => { res.alertes[d.dataset.groupe] = [...d.querySelectorAll('.alerte-volume-seance')].map(a => a.textContent.trim()).join(' | '); });
    res.figures = ['biceps', 'triceps'].map(g => document.querySelectorAll(`#muscu-zones-container details.faisceaux[data-groupe="${g}"] svg.figure-faisceaux`).length);
    return res;
  });
  assert.deepEqual(r.incline, ['bic_long']);
  assert.deepEqual(r.pupitre, ['bic_court']);
  assert.deepEqual(r.marteau, ['bic_brachial']);
  assert.deepEqual(r.overhead, ['tri_long']);
  assert.deepEqual(r.pushdown, ['tri_lat']);
  assert.deepEqual(r.serre, ['tri_lat']);
  assert.match(r.alertes.biceps, /curl incliné/);
  assert.match(r.alertes.biceps, /marteau/);
  assert.match(r.alertes.triceps, /au-dessus de la tête/);
  assert.deepEqual(r.figures, [1, 2], 'biceps de face, triceps de face et de dos');
}));

test('en-tête : ma photo et mon nom d\'utilisateur ouvrent le profil, plus de bouton Profil dans le menu', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const lire = () => ({ nom: document.getElementById('moi-entete-nom').textContent, img: !!document.querySelector('#moi-entete-avatar img') });
    const res = {};
    sessionUtilisateur = null; monPseudo = null; monProfil = null; majEnteteMoi();
    res.deconnecte = lire();
    sessionUtilisateur = { id: 'moi', email: 'jamal@x.fr' }; majEnteteMoi();
    res.sansPseudo = lire();
    monPseudo = { pseudo: 'jamal', partage_seances: true }; monProfil = { bio: '', avatar: 'data:image/jpeg;base64,/9j/4AAQ==' }; majEnteteMoi();
    res.complet = lire();
    sessionUtilisateur = null; majEnteteMoi();
    res.apresDeconnexion = lire();
    allerA('repas');
    document.getElementById('moi-entete').click();
    res.ecran = ecranActif;
    res.boutonProfil = !!document.getElementById('nav-reglages');
    res.position = getComputedStyle(document.querySelector('.app-bar')).position;
    // Halo de synchronisation autour de la photo (synchro configurée : puce visible).
    const puce = document.getElementById('puce-sync');
    puce.classList.remove('hidden');
    res.halo = ['ok', 'erreur', 'sync'].map(e => { majEtatSync(e); return document.getElementById('moi-entete').dataset.sync; });
    res.label = document.getElementById('moi-entete').getAttribute('aria-label');
    res.puceVisible = getComputedStyle(puce).display;
    res.compte = document.getElementById('reglages-puce-sync-txt').textContent;
    puce.classList.add('hidden'); majEtatSync('attente');
    res.sansSynchro = document.getElementById('moi-entete').dataset.sync || null;
    // L'en-tête (salutation, photo) n'existe que sur Repas du jour.
    res.enteteSurProfil = getComputedStyle(document.querySelector('.app-bar')).display;
    allerA('repas');
    const barre = document.querySelector('.app-bar-inner').getBoundingClientRect();
    res.aDroite = Math.round(barre.right - document.getElementById('moi-entete').getBoundingClientRect().right) < 4;
    const logo = document.querySelector('.app-bar .logo-anqa').getBoundingClientRect();
    res.logoAGauche = logo.width > 0 && logo.left - barre.left < 4;
    // Le halo (anneau 2 px + lueur ~9 px) doit tenir dans la barre, sans déborder en haut.
    const photo = document.getElementById('moi-entete-avatar').getBoundingClientRect();
    res.margeHaut = Math.round(photo.top - document.querySelector('.app-bar').getBoundingClientRect().top);
    return res;
  });
  assert.deepEqual(r.deconnecte, { nom: 'Se connecter', img: false });
  assert.deepEqual(r.sansPseudo, { nom: 'jamal', img: false });
  assert.deepEqual(r.complet, { nom: 'jamal', img: true });
  assert.equal(r.apresDeconnexion.img, false, 'jamais la photo du compte précédent');
  assert.equal(r.ecran, 'reglages');
  assert.equal(r.boutonProfil, false);
  assert.equal(r.position, 'relative', 'la barre défile avec la page, comme avant');
  assert.deepEqual(r.halo, ['ok', 'erreur', 'sync']);
  assert.equal(r.label, 'Mon profil — synchronisation : Envoi…');
  assert.equal(r.puceVisible, 'none', 'plus de voyant texte dans la barre');
  assert.equal(r.compte, 'Synchronisation : Envoi…');
  assert.equal(r.sansSynchro, null, 'pas de halo sans synchronisation configurée');
  assert.ok(r.aDroite, 'photo et nom calés à droite');
  assert.ok(r.logoAGauche, 'logo Askēsis (colonne) visible à gauche');
  assert.equal(r.enteteSurProfil, 'none');
  assert.ok(r.margeHaut >= 11, 'place pour le halo au-dessus de la photo : ' + r.margeHaut + ' px');
}));

test('les statistiques s\'affichent sur chaque onglet et chaque période', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const t = todayStr();
    for (let k = 0; k < 30; k += 3) {
      const d = getDay(shiftDate(t, -k));
      d.steps = 6000 + k * 100; d.weight = 80 - k * 0.05;
      d.workouts.push({ type: 'course', time: 30, distance: 5 + (k % 2), intensite: 2 });
      saveData(shiftDate(t, -k));
    }
    allerA('stats');
  });
  for (const onglet of ['poids', 'nutrition', 'activite', 'muscu']) {
    for (const periode of await page.evaluate(() => PERIODES_STATS.map(p => p[0]).filter(p => p !== 'perso'))) {
      await page.evaluate(([o, p]) => { choisirOngletStats(o); choisirPeriodeStats(p); }, [onglet, periode]);
    }
  }
  const r = await page.evaluate(() => ({ semaines: !!cardioSemainesChartInstance, allure: !!cardioAllureChartInstance, records: document.querySelectorAll('#cardio-records .cardio-record').length }));
  assert.deepEqual(r, { semaines: true, allure: true, records: 3 });
}));

test('Progrès › Cardio : à vélo, la note parle de « ta courbe de vitesse » (et non « d\'vitesse »)', () => avecAppli({}, async ({ page }) => {
  const notes = await page.evaluate(() => {
    const t = todayStr(), lire = () => document.getElementById('note-cardio-allure').textContent;
    const d = getDay(t);
    d.workouts.push({ type: 'cyclisme', time: 60, distance: 24, intensite: 2 }); saveData(t);
    allerA('stats'); choisirOngletStats('activite'); renderStatsCardio();
    const velo = lire();
    d.workouts[0] = { type: 'course', time: 30, distance: 5, intensite: 2 }; saveData(t);
    cardioAllureType = null; renderStatsCardio();
    return [velo, lire()];
  });
  assert.equal(notes[0], 'Encore 2 sorties avec la distance pour voir ta courbe de vitesse (dernière : 24 km/h).');
  assert.equal(notes[1], "Encore 2 sorties avec la distance pour voir ta courbe d'allure (dernière : 6:00 /km).");
}));

test('Progrès › Cardio : sur « Tout », un historique de plus de deux ans montre les 104 dernières semaines', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const t = todayStr();
    for (const k of [0, 400, 1100]) { const d = getDay(shiftDate(t, -k)); d.workouts.push({ type: 'course', time: 40, distance: 6, intensite: 2 }); saveData(shiftDate(t, -k)); }
    allerA('stats'); choisirOngletStats('activite'); choisirPeriodeStats('tout'); renderStatsCardio();
    const c = cardioSemainesChartInstance, n = c.data.labels.length;
    return { n, derniere: c.data.datasets[1].data[n - 1], total: c.data.datasets[1].data.reduce((a, b) => a + b, 0), note: document.getElementById('note-cardio-semaines').textContent };
  });
  assert.equal(r.n, 104);
  // La semaine en cours est la dernière barre ; la séance d'il y a 400 jours y est aussi, celle d'il y a 3 ans non.
  assert.equal(r.derniere, 40);
  assert.equal(r.total, 80);
  assert.match(r.note, /sur 104\./);
}));

test("barre d'onglets : Repas, Activité, +, Progrès, Profil ; plus de bouton flottant", () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => allerA('repas'));
  let r = await page.evaluate(() => {
    const n = document.getElementById('onglets'), b = n.getBoundingClientRect();
    return { pos: getComputedStyle(n).position, dansEcran: b.top >= 0 && b.bottom <= innerHeight, boutons: n.querySelectorAll('button').length,
      actif: document.querySelector('#onglets .onglet.actif').id, fab: document.getElementById('fab-zone'), ajout: document.getElementById('ajout-rapide') };
  });
  assert.deepEqual(r, { pos: 'fixed', dansEcran: true, boutons: 5, actif: 'onglet-repas', fab: null, ajout: null });
  // Chaque onglet mène à son écran et devient l'onglet actif.
  for (const [id, ecran] of [['onglet-seance', 'seance'], ['onglet-profil', 'reglages'], ['onglet-progres', 'stats'], ['onglet-repas', 'repas']]) {
    await page.click('#' + id);
    r = await page.evaluate(() => [ecranActif, document.querySelector('#onglets .onglet.actif').id]);
    assert.deepEqual(r, [ecran, 'onglet-' + (ecran === 'reglages' ? 'profil' : ecran === 'stats' ? 'progres' : ecran)]);
  }
  // Progrès s'ouvre sur le Résumé ; les cinq onglets restent toujours visibles.
  await page.click('#onglet-progres');
  r = await page.evaluate(() => ({ actif: categorieStatsActive(), onglets: [...document.querySelectorAll('#stats-onglets-nav button')].map(b => b.textContent.trim()),
    titre: document.getElementById('stats-titre').textContent }));
  assert.deepEqual(r, { actif: 'resume', onglets: ['Résumé', 'Corps', 'Repas', 'Cardio', 'Muscu'], titre: 'Progrès' });
  await page.evaluate(() => ouvrirStats('nutrition'));
  assert.equal(await page.evaluate(() => document.getElementById('stats-onglets-nav').offsetHeight > 0), true);
  // « + » : ajouter au repas du moment ; la barre s'efface derrière la feuille.
  await page.evaluate(() => allerA('repas'));
  await page.click('#onglet-plus');
  r = await page.evaluate(() => ({ feuille: document.getElementById('feuille-repas').classList.contains('show'), cache: document.body.classList.contains('couche-ouverte'), titre: document.getElementById('feuille-repas-titre').textContent }));
  assert.equal(r.feuille, true); assert.equal(r.cache, true); assert.equal(r.titre, 'Ajouter');
}));

test('Repas du jour : toucher une macro ouvre sa courbe face à son objectif', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const t = todayStr();
    for (let k = 0; k < 10; k++) { const d = shiftDate(t, -k); getDay(d).meals[MEALS[0]].push({ name: 'Test', kcal: 1800, p: 120 + k, c: 200, f: 60 }); saveData(d); }
    allerA('repas'); renderApp();
  });
  await page.click('#ecran-repas .macro-item:nth-child(1)');
  // La macro ouvre Progrès › Repas sur sa courbe (sélecteur réglé dessus).
  assert.equal(await page.evaluate(() => document.getElementById('bloc-depense').classList.contains('macro-stat--vise')), false);
  assert.equal(await page.evaluate(() => serieNutrition + '|' + document.querySelector('#nutri-series-nav [aria-pressed="true"]').textContent), 'p|Prot.');
  await page.waitForFunction(() => Object.keys(macroChartsInstances).length === 3);
  // Défilement doux jusqu'à la courbe (le bilan du jour est au-dessus).
  await page.waitForFunction(() => { const b = document.getElementById('macro-stat-p').getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight; }, null, { timeout: 3000 });
  await page.waitForFunction(() => document.getElementById('macro-stat-p').classList.contains('macro-stat--vise'), null, { timeout: 2000 });
  const r = await page.evaluate(() => {
    const c = macroChartsInstances.p, b = document.getElementById('macro-stat-p').getBoundingClientRect();
    const cible = computeTargets(getDay(todayStr()), todayStr()).protein;
    return { ecran: ecranActif, titre: document.getElementById('stats-titre').textContent,
      series: c.data.datasets.map(d => d.label), dernier: c.data.datasets[0].data.at(-1), objectif: c.data.datasets[1].data.at(-1) === cible,
      visible: b.top >= 0 && b.bottom <= innerHeight, vise: document.getElementById('macro-stat-p').classList.contains('macro-stat--vise'),
      ancien: !!document.getElementById('macrosChart') };
  });
  assert.deepEqual(r, { ecran: 'stats', titre: 'Progrès', series: ['Protéines (g)', 'Objectif'], dernier: 120, objectif: true, visible: true, vise: true, ancien: false });
  await page.click('#onglet-repas');
  // Le reste du résumé : la dépense du jour et le bilan de la journée,
  // dans une fenêtre sur Repas du jour (plus dans Progrès, qui parle de la période).
  await page.click('#ecran-repas .summary-card .anneaux');
  const dep = await page.evaluate(() => ({ ecran: ecranActif, modale: document.getElementById('depense-modal').classList.contains('show'),
    dansProgres: !!document.querySelector('#ecran-stats #bloc-depense, #ecran-stats #carte-bilan-jour'),
    bilanJour: !!document.querySelector('#depense-modal #carte-bilan-jour'),
    lignes: document.querySelectorAll('#detail-depense > div').length, visible: document.getElementById('bloc-depense').getBoundingClientRect().top < innerHeight }));
  assert.deepEqual(dep, { ecran: 'repas', modale: true, dansProgres: false, bilanJour: true, lignes: 7, visible: true });
  await page.evaluate(() => fermerModal('depense-modal'));
  await page.click('#ecran-repas .macro-item:nth-child(3)');
  await page.waitForTimeout(700);
  assert.ok(await page.evaluate(() => document.getElementById('macro-stat-f').classList.contains('macro-stat--vise')));
  assert.equal(await page.evaluate(() => document.querySelector('#ecran-stats .nutri-serie--active').dataset.serie), 'f');
}));

test("« Déjà mangé » suit le nouveau nom d'un aliment renommé (même code-barres)", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const t = todayStr();
    const jours = [shiftDate(t, -3), shiftDate(t, -2), shiftDate(t, -1)];
    getDay(jours[0]).meals[MEALS[0]].push({ name: "Kok'o handgekookte gepelde eieren", grams: 86, kcal: 114, p: 11, c: 1, f: 8, code: '5413828000650' });
    getDay(jours[1]).meals[MEALS[0]].push({ name: "Kok'o handgekookte gepelde eieren", grams: 86, kcal: 114, p: 11, c: 1, f: 8, code: '5413828000650' });
    getDay(jours[2]).meals[MEALS[0]].push({ name: 'Yaourt nature', grams: 125, kcal: 70, p: 5, c: 6, f: 2 });
    // Même produit noté à la main (sans code-barres) sous l'ancien nom : rattaché au code.
    getDay(jours[2]).meals[MEALS[1]].push({ name: "Kok'o handgekookte gepelde eieren", grams: 50, kcal: 66, p: 6, c: 0, f: 5 });
    // Autre saisie à la main, jamais vue avec un code : reste à part.
    getDay(jours[2]).meals[MEALS[2]].push({ name: "Kok'o oeufs durs", grams: 86, kcal: 114, p: 11, c: 1, f: 8 });
    jours.forEach(saveData); invaliderHistorique();
    // La base renvoie l'aliment perso renommé, avec le même code-barres.
    window.chercherAlimentsSupabase = async () => ({ aliments: [
      { name: "Kok'o - oeufs dur", source: 'perso', code: '5413828000650', nutriments: { 'energy-kcal_100g': 132 } }
    ], probleme: '' });
    await afficherRecherche('kok', false);
    const noms = [...document.querySelectorAll('#off-suggestions-list .off-suggestion')].map(b => b.textContent);
    const deja = chercherDansHistorique('', 10).map(p => [p.name, p.fois]);
    return { noms, deja };
  });
  // Le produit au code-barres : une seule entrée au nouveau nom (3 fois, dont la
  // saisie à la main) ; plus de doublon dans « Mes aliments ».
  assert.equal(r.noms.length, 2, JSON.stringify(r.noms));
  assert.match(r.noms[0], /Kok'o - oeufs dur/);
  assert.match(r.noms[1], /Kok'o oeufs durs/);
  assert.doesNotMatch(r.noms.join(' '), /handgekookte/);
  assert.deepEqual(r.deja[0], ["Kok'o - oeufs dur", 3]);
  // Les repas notés prennent le nouveau nom ; valeurs et poids inchangés.
  const repas = await page.evaluate(() => [-3, -1].map(k => getDay(shiftDate(todayStr(), k))).map((j, i) => (i ? j.meals[MEALS[1]] : j.meals[MEALS[0]])[0]).map(it => [it.name, it.code, it.grams, it.kcal]));
  assert.deepEqual(repas, [["Kok'o - oeufs dur", '5413828000650', 86, 114], ["Kok'o - oeufs dur", '5413828000650', 50, 66]]);
  // × : retire l'entrée de « Déjà mangé », sans toucher aux repas.
  await page.evaluate(() => document.querySelectorAll('#off-suggestions-list .off-retirer')[1].click());
  const restant = await page.evaluate(() => ({ deja: chercherDansHistorique('kok', 10).map(p => p.name), repas: getDay(shiftDate(todayStr(), -1)).meals[MEALS[2]].length, masques: Object.keys(userProfile.dejaMangeMasques) }));
  assert.deepEqual(restant, { deja: ["Kok'o - oeufs dur"], repas: 1, masques: ["kok'o oeufs durs"] });
  // Renommage dans Administration : l'ancien nom disparaît aussi des repas sans code-barres.
  const admin = await page.evaluate(() => { const n = renommerDansHistorique({ ancienNom: "Kok'o oeufs durs", codes: [''], nouveauNom: 'Oeufs durs maison' }); const it = getDay(shiftDate(todayStr(), -1)).meals[MEALS[2]][0]; return [n, it.name, it.grams, it.kcal]; });
  assert.deepEqual(admin, [1, 'Oeufs durs maison', 86, 114]);
  // Retenu d'une ouverture à l'autre (sans réseau) et appliqué tout de suite après un renommage.
  const apres = await page.evaluate(() => { nomsParCode = JSON.parse(localStorage.getItem('anqaa_noms_par_code')); invaliderHistorique(); retenirNomParCode('5413828000650', 'Oeufs durs Kokou'); return chercherDansHistorique('', 10)[0].name; });
  assert.equal(apres, 'Oeufs durs Kokou');
}));

test('cartes de stats : pas, eau et poids sur Repas du jour (pesée au toucher), détails dans Progrès, bandeaux cardio et muscu dans Activité', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const t = todayStr();
    userProfile.mesures = userProfile.mesures || {};
    for (let k = 1; k <= 30; k++) {
      const d = shiftDate(t, -k), jour = getDay(d);
      jour.weight = 80 - k * 0.1;
      jour.meals[MEALS[0]].push({ name: 'Test', kcal: 2000 + k, p: 140, c: 200, f: 60 });
      if (k % 3 === 0) jour.workouts.push({ type: 'course', time: 30, distance: 5, intensite: 2 });
      if (k % 7 === 0) userProfile.mesures[d] = { poids: jour.weight, grassePct: 18 + k / 30, muscleKg: 36, osKg: 3.2, eauPct: 58 };
      saveData(d);
    }
    musculationHistorique.unshift({ id: 'h-test', programmeNom: 'Test', date: t, debut: Date.now(), fin: Date.now(), dureeMin: 50, maj: Date.now(),
      exercices: [{ exerciceId: 'x', nom: 'Développé couché', series: [{ poids: 60, reps: 10, fait: true }, { poids: 60, reps: 9, fait: true }] }] });
    allerA('repas'); renderApp();
  });
  // Plus d'entrée « Statistiques » dans le menu du bouton flottant.
  assert.equal(await page.$('#nav-stats'), null);
  const repas = await page.evaluate(() => [...document.getElementById('cartes-stats-repas').children].map(c => c.id));
  assert.deepEqual(repas, ['carte-stats-pas', 'bloc-eau', 'carte-stats-poids']);
  assert.match(await page.textContent('#carte-stats-poids .carte-stats-valeur'), /79,9\s*kg/);
  // Une même rangée qui défile (icône, valeur, tendance, graphique) ; plus de carte Nutrition ni de bouton dans les coins.
  const rangees = await page.evaluate(() => new Set([...document.getElementById('cartes-stats-repas').children].map(c => c.offsetTop)).size);
  assert.equal(rangees, 1, 'cartes sur la même rangée');
  assert.ok(await page.$('#carte-stats-poids .tuile-graph'));
  assert.equal(await page.$('#cartes-stats-repas .carte-stats-cases'), null);
  assert.equal(await page.$('#carte-stats-nutrition'), null);
  assert.equal(await page.$('#cartes-stats-repas .tuile-plus'), null);

  // Poids : au centre, la carte ouvre la pesée du jour.
  await page.evaluate(() => centrerCarteRoulette('carte-stats-poids', false));
  await page.click('#carte-stats-poids');
  assert.deepEqual(await page.evaluate(() => [document.getElementById('feuille-saisie-rapide').classList.contains('show'), saisieRapide]), [true, 'poids']);
  await page.evaluate(() => fermerFeuilles());

  // Le détail du poids est dans Progrès : 4 petits graphiques de composition, pas de bilan IA.
  await page.evaluate(() => ouvrirStats('poids'));
  // Les graphiques se dessinent 120 ms après l'ouverture (écran visible).
  await page.waitForFunction(() => compoChartsInstances.length > 0);
  let r = await page.evaluate(() => ({
    ecran: ecranActif, onglet: categorieStatsActive(),
    cases: document.querySelectorAll('#compo-grille .compo-case').length,
    vides: document.querySelectorAll('#compo-grille .compo-case--vide').length,
    graphiques: compoChartsInstances.length,
    bilanDansResume: !!document.querySelector('#ecran-stats .stats-tab[data-tab="resume"] .stats-bilan'),
    ongletsVisibles: document.getElementById('stats-onglets-nav').offsetHeight > 0
  }));
  assert.equal(r.ecran, 'stats');
  assert.deepEqual([r.onglet, r.cases, r.vides, r.graphiques, r.bilanDansResume, r.ongletsVisibles], ['poids', 2, 0, 2, true, true]);
  await page.click('#onglet-repas');
  assert.equal(await page.evaluate(() => ecranActif), 'repas');

  // Nutrition : Progrès › Repas (le bilan IA de la période est dans le Résumé).
  await page.evaluate(() => ouvrirStats('nutrition'));
  r = await page.evaluate(() => ({ ecran: ecranActif, onglet: categorieStatsActive(), bilans: document.querySelectorAll('#ecran-stats .stats-bilan').length }));
  assert.deepEqual(r, { ecran: 'stats', onglet: 'nutrition', bilans: 1 });
  await page.evaluate(() => choisirPeriodeStats('perso'));
  await page.click('#onglet-repas');

  // Cardio : plus de carte en doublon, le bandeau de la semaine ouvre Progrès.
  await page.evaluate(() => { allerA('seance'); choisirModeSeance('cardio'); });
  assert.equal(await page.$('#carte-stats-cardio'), null);
  await page.click('#seance-cardio .hx--cardio');
  assert.equal(await page.evaluate(() => ecranActif), 'stats');

  // Muscu : idem, depuis le bandeau « Ta semaine » d'Activité › Musculation.
  await page.click('#onglet-seance');
  await page.evaluate(() => choisirModeSeance('muscu'));
  assert.equal(await page.$('#carte-stats-muscu-carte'), null);
  assert.match(await page.textContent('#vitrine-muscu .hx-unite'), /1 séance/);
  // Le corps, au centre, pivote : on touche la carte à gauche, sur ses textes.
  await page.click('#vitrine-muscu .hx', { position: { x: 40, y: 40 } });
  r = await page.evaluate(() => ({ ecran: ecranActif, onglet: categorieStatsActive(), grille: !!document.getElementById('pg-grille-muscu').offsetHeight }));
  assert.deepEqual(r, { ecran: 'stats', onglet: 'muscu', grille: true });
  // Plus de bouton « Retour » : la barre d'onglets suffit (seule la période est en haut).
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('#ecran-stats .stats-entete button')].some(b => /retour/i.test(b.textContent))), false);
}));

test('après le questionnaire : « Par où commencer ? » puis la carte « Premiers pas »', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    document.getElementById('onb-age').value = 30;
    document.getElementById('onb-taille').value = 180;
    document.getElementById('onb-poids').value = 80;
    Object.assign(onbReponses, { gender: 'm', goal: 'maintien', pasHabituels: 6000 });
    onbTerminer();
  });
  await page.waitForSelector('#modal-interets.show');
  await page.click('#modal-interets .interet[data-interet="nutrition"]');
  await page.click('#modal-interets .interet[data-interet="cardio"]');
  await page.click('#btn-interets-ok');
  // Seule la musculation reste choisie : on démarre sur l'écran Activité.
  assert.deepEqual(await page.evaluate(() => [userProfile.premiersPas.interets, ecranActif, modeSeance]), [['muscu'], 'seance', 'muscu']);
  // Nouveau compte : les astuces démarrent, avec la première de l'écran.
  await page.waitForSelector('#astuce[data-astuce="seance-mode"]', { timeout: 5000 });
  assert.equal(await page.evaluate(() => userProfile.astucesActives), true);
  await page.evaluate(() => allerA('repas'));
  assert.match(await page.textContent('#premiers-pas'), /1\/2/);
  // L'étape se coche toute seule une fois faite
  await page.evaluate(() => { musculationProgrammes.push({ id: 'p1', nom: 'Test', exercices: [] }); renderPremiersPas(); });
  assert.match(await page.textContent('#premiers-pas'), /Bravo/);
  await page.click('.pp-masquer');
  assert.equal(await page.evaluate(() => document.getElementById('premiers-pas').innerHTML), '');
}));

// Lit l'astuce affichée : son identifiant, son texte, et si elle est bien
// posée juste au-dessus de l'élément qu'elle explique (sans le cacher, et
// sans rien entre les deux).
const lireAstuce = page => page.evaluate(() => {
  const d = document.getElementById('astuce');
  if (!d) return null;
  const a = ASTUCES.find(x => x.id === d.dataset.astuce), lieu = document.querySelector(a.avant || a.flottante);
  const r = d.getBoundingClientRect(), l = lieu.getBoundingClientRect();
  let pointe = true;
  if (a.flottante) { const x = r.left + parseFloat(d.style.getPropertyValue('--pointe-x')); pointe = x >= l.left && x <= l.right; }
  return { id: a.id, titre: d.querySelector('b').textContent, rang: d.querySelector('.astuce-pied span').textContent,
    posee: (a.flottante ? d.parentNode === document.body : d.nextElementSibling === lieu) && r.bottom <= l.top + 1 && l.top - r.bottom < 40 && pointe };
});

test("astuces : la première fois sur un écran, une carte juste au-dessus de l'élément ; « Compris » passe à la suivante, la croix les masque", () => avecAppli({}, async ({ page }) => {
  // Compte déjà en place, astuces jamais activées : rien ne s'affiche.
  await page.evaluate(() => allerA('repas'));
  assert.equal(await lireAstuce(page), null);
  await page.evaluate(() => { userProfile.astucesVues = []; userProfile.astucesActives = true; allerA('repas'); });
  assert.deepEqual(await lireAstuce(page), { id: 'repas-semaine', titre: 'Ta semaine', rang: 'Astuce 1 sur 4', posee: true });
  // Rien ne s'assombrit ni ne bloque : pas de couche ouverte, l'écran reste utilisable.
  assert.equal(await page.evaluate(() => document.body.classList.contains('couche-ouverte')), false);
  await page.click('#astuce .astuce-ok');
  assert.deepEqual(await lireAstuce(page), { id: 'repas-bilan', titre: 'Bilan de la journée', rang: 'Astuce 2 sur 4', posee: true });
  // La croix masque toutes celles de l'écran, et seulement celles-là.
  await page.click('#astuce .astuce-fermer');
  assert.deepEqual(await page.evaluate(() => [!!document.getElementById('astuce'), userProfile.astucesVues.slice().sort(), userProfile.astucesActives]),
    [false, ['repas-bilan', 'repas-plus', 'repas-semaine', 'repas-stats'], true]);
  // Gardées dans le profil (synchronisé) : jamais remontrées.
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem(PROFILE_KEY)).astucesVues.length), 4);
  await page.evaluate(() => { allerA('stats'); allerA('repas'); });
  assert.equal(await lireAstuce(page), null);
  // Écran suivant : la sienne, seule de l'écran.
  await page.evaluate(() => allerA('stats'));
  assert.deepEqual(await lireAstuce(page), { id: 'stats-onglets', titre: 'Tes progrès', rang: 'Astuce', posee: true });
  await page.click('#astuce .astuce-ok');
  assert.equal(await lireAstuce(page), null);
  // Une feuille ouverte la retient ; elle apparaît quand la feuille se ferme.
  await page.evaluate(() => { ouvrirFeuilleRepas(); allerA('reglages'); });
  assert.equal(await lireAstuce(page), null);
  await page.evaluate(() => fermerFeuilles());
  assert.deepEqual(await lireAstuce(page), { id: 'profil-reglages', titre: 'Tes réglages', rang: 'Astuce 1 sur 2', posee: true });
  // Vitrine redessinée (changement de thème) : l'astuce est reposée aussitôt.
  await page.click('#astuce .astuce-ok');
  await page.evaluate(() => choisirTheme('dark'));
  assert.deepEqual(await lireAstuce(page), { id: 'profil-objectif', titre: 'Ton objectif', rang: 'Astuce 2 sur 2', posee: true });
}));

test("astuces : avec la barre d'onglets d'iOS (app iPhone), celle du + flotte au-dessus de la barre, pointe vers le rond de droite", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    ONGLETS_NATIFS = true; document.documentElement.classList.add('onglets-natifs');
    userProfile.astucesActives = true; userProfile.astucesVues = ['repas-semaine', 'repas-bilan', 'repas-stats']; allerA('repas');
    const d = document.getElementById('astuce'), c = d.getBoundingClientRect();
    return { id: d.dataset.astuce, flottante: d.parentNode === document.body, bas: Math.round(innerHeight - c.bottom), pointe: parseFloat(d.style.getPropertyValue('--pointe-x')) / c.width };
  });
  assert.deepEqual([r.id, r.flottante], ['repas-plus', true]);
  assert.ok(r.bas >= 14 && r.bas < 60, 'au-dessus de la barre : ' + r.bas);
  assert.ok(r.pointe > 0.85, 'pointe à droite : ' + r.pointe);
}));

test("astuces : chacune trouve sa place, dans l'ordre, séance en cours comprise ; toutes vues, elles se coupent ; Réglages les relance", () => avecAppli({}, async ({ page }) => {
  const vues = [], malPosees = [], rangs = [];
  // Lit l'astuce affichée et touche « Compris », jusqu'à ce qu'il n'y en ait plus.
  const suivre = async () => {
    for (let i = 0; i < 8; i++) {
      const a = await lireAstuce(page);
      if (!a) return;
      vues.push(a.id); rangs.push(a.rang);
      if (!a.posee) malPosees.push(a.id);
      await page.click('#astuce .astuce-ok');
    }
  };
  await page.evaluate(() => { userProfile.astucesVues = []; userProfile.astucesActives = true; allerA('repas'); });
  await suivre();
  await page.evaluate(() => { allerA('seance'); choisirModeSeance('muscu', true); });
  await suivre();
  // Séance libre, encore vide : « Tes séries » attend le premier exercice.
  await page.evaluate(() => demarrerSeanceLibre());
  assert.equal((await lireAstuce(page)).id, 'session-volume');
  await page.click('#astuce .astuce-ok');
  assert.equal((await lireAstuce(page)).id, 'session-terminer');
  vues.push('session-volume'); rangs.push('Astuce 1 sur 4');
  await page.evaluate(() => ajouterExerciceASession(toutesLesExercices().find(x => x.nom === 'Développé couché avec barre').id));
  await suivre();
  await page.evaluate(() => { musculationSessionActive = null; sauvegarderSessionActive(); renderSeance(); allerA('stats'); });
  await suivre();
  await page.evaluate(() => allerA('reglages'));
  await suivre();
  assert.deepEqual(vues, await page.evaluate(() => astucesApplicables().map(a => a.id)));
  assert.deepEqual(malPosees, []);
  // Le compte est celui de la partie de l'écran : Activité (3 sans IA), puis la séance en cours (4).
  assert.deepEqual(rangs, ['Astuce 1 sur 4', 'Astuce 2 sur 4', 'Astuce 3 sur 4', 'Astuce 4 sur 4', 'Astuce 1 sur 3', 'Astuce 2 sur 3', 'Astuce 3 sur 3',
    'Astuce 1 sur 4', 'Astuce 2 sur 4', 'Astuce 3 sur 4', 'Astuce 4 sur 4', 'Astuce', 'Astuce 1 sur 2', 'Astuce 2 sur 2']);
  // Toutes vues : elles se coupent.
  assert.deepEqual(await page.evaluate(() => { allerA('repas'); return [userProfile.astucesActives, userProfile.tutorielVu, !!document.getElementById('astuce')]; }), [false, true, false]);
  // Réglages › Aide : celles de la musculation seulement…
  await page.evaluate(() => { allerA('reglages'); document.getElementById('btn-visite-muscu').click(); });
  assert.deepEqual(await page.evaluate(() => [ecranActif, modeSeance, userProfile.astucesActives,
    ASTUCES.filter(a => !userProfile.astucesVues.includes(a.id)).every(a => a.groupe === 'muscu')]), ['seance', 'muscu', true, true]);
  assert.equal((await lireAstuce(page)).id, 'seance-mode');
  // … ou toutes.
  await page.evaluate(() => { allerA('reglages'); document.getElementById('btn-revoir-tutoriel').click(); });
  assert.deepEqual(await page.evaluate(() => [ecranActif, userProfile.astucesVues.length]), ['repas', 0]);
  assert.equal((await lireAstuce(page)).id, 'repas-semaine');
}));

test('Administration : les comptes en liste (pseudo, état, recherche, filtres), puis la page d\'un compte', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page, () => Object.assign({ 'rpc:admin_liste_comptes': [
      { utilisateur: 'admin', email: 'moi@x.fr', maj: Date.now(), nb_journees: 40 },
      { utilisateur: 'a1', email: 'alice@x.fr', maj: Date.now() - 1000, nb_journees: 12, cree_le: new Date(Date.now() - 90 * 864e5).toISOString(), derniere_connexion: new Date().toISOString() },
      { utilisateur: 'b2', email: 'bob@x.fr', maj: Date.now() - 2000, statut: 'suspendu' },
      { utilisateur: 'c3', email: 'carl@x.fr', maj: Date.now() - 40 * 864e5 }],
    'table:pseudos': [{ utilisateur: 'a1', pseudo: 'alice.fit' }, { utilisateur: 'b2', pseudo: 'bob' }],
    'table:withings_jetons:compte': { __erreur: { code: '42501', message: 'permission denied for table withings_jetons' } } }, { 'rpc:admin_compte_details': {
    appareils: [{ appareil: 'x', plateforme: 'iPhone · app Askēsis', version: VERSION_APPLI, synchro_le: new Date().toISOString(), en_attente: 0 },
      { appareil: 'y', plateforme: 'Mac · Safari', version: '2026-01-01', synchro_le: new Date(Date.now() - 6 * 864e5).toISOString(), en_attente: 2 }],
    erreurs_7j: 3, erreur: 'délai dépassé', gymbros: 4, signale: 1, ia_mois: 2 } }));
  const r = await page.evaluate(async () => {
    allerA('admin');
    await chargerAdmin();
    const lignes = () => [...document.querySelectorAll('#admin-liste-comptes .adm-compte')].map(b => [b.querySelector('b').textContent, b.querySelector('small').textContent, (b.querySelector('.adm-chip, .adm-droite') || {}).textContent]);
    const res = { toutes: lignes() };
    document.getElementById('admin-recherche').value = '@alice';
    rafraichirListeComptes();
    res.recherche = lignes();
    document.getElementById('admin-recherche').value = '';
    filtrerParStatut('suspendu');
    res.suspendus = lignes();
    filtrerParStatut('tous');
    document.querySelector('#admin-liste-comptes [data-compte="a1"]').click();
    await new Promise(ok => setTimeout(ok, 50));
    const texte = id => document.getElementById(id).textContent;
    res.page = { vue: adminVue, accueilCache: document.getElementById('admin-vue-accueil').classList.contains('hidden'), nom: texte('admin-compte-nom'), email: texte('admin-compte-email'),
      chips: texte('admin-compte-chips'), faits: [...document.querySelectorAll('#admin-compte-faits > div')].map(d => d.textContent),
      appareils: [...document.querySelectorAll('#admin-compte-diagnostic .ligne-reglage')].map(d => [d.querySelector('b').textContent, d.querySelector('small').textContent, (d.querySelector('.adm-etat, .adm-nb') || {}).textContent]),
      sensible: !document.getElementById('admin-zone-sensible').classList.contains('hidden') };
    ouvrirCompteAdmin('admin');
    res.moiSensible = !document.getElementById('admin-zone-sensible').classList.contains('hidden');
    afficherVueAdmin('accueil');
    return res;
  });
  assert.deepEqual(r.toutes, [['moi@x.fr', 'Ton compte', 'Toi'], ['@alice.fit', 'alice@x.fr', "à l'instant"], ['@bob', 'bob@x.fr', 'Suspendu'], ['carl@x.fr', 'Sans nom d’utilisateur', 'Inactif']]);
  assert.deepEqual(r.recherche, [['@alice.fit', 'alice@x.fr', "à l'instant"]]);
  assert.deepEqual(r.suspendus, [['@bob', 'bob@x.fr', 'Suspendu']]);
  assert.deepEqual([r.page.vue, r.page.accueilCache, r.page.nom, r.page.email, r.page.chips], ['compte', true, '@alice.fit', 'alice@x.fr', 'Actif']);
  assert.deepEqual(r.page.faits, ['Inscritil y a 3 mois', "Connexionà l'instant", 'Journées12', 'Gymbros4', 'Signalé1 fois', 'IA ce mois2 essais']);
  assert.equal(r.page.appareils[0][0], 'iPhone · app Askēsis');
  assert.match(r.page.appareils[0][1], /^Version du \d{1,2} \S+ · synchro à l'instant$/);
  assert.equal(r.page.appareils[0][2], 'À jour');
  assert.deepEqual(r.page.appareils[1], ['Mac · Safari', 'Version du 1 janv. · synchro il y a 6 j · 2 journées pas envoyées', 'Ancienne']);
  assert.deepEqual(r.page.appareils[2], ['Erreurs sur 7 jours', 'délai dépassé', '3']);
  assert.equal(r.page.sensible, true);
  assert.equal(r.moiSensible, false, 'pas de zone sensible sur son propre compte');
}));

test('Administration : « À surveiller » (tableau, signalements, erreurs, serveur) et la pastille des signalements', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page, () => Object.assign({ 'rpc:admin_liste_comptes': [
      { utilisateur: 'admin', email: 'moi@x.fr', maj: Date.now(), nb_journees: 40 },
      { utilisateur: 'a1', email: 'alice@x.fr', maj: Date.now() - 1000, nb_journees: 12, cree_le: new Date(Date.now() - 90 * 864e5).toISOString(), derniere_connexion: new Date().toISOString() },
      { utilisateur: 'b2', email: 'bob@x.fr', maj: Date.now() - 2000, statut: 'suspendu' },
      { utilisateur: 'c3', email: 'carl@x.fr', maj: Date.now() - 40 * 864e5 }],
    'table:pseudos': [{ utilisateur: 'a1', pseudo: 'alice.fit' }, { utilisateur: 'b2', pseudo: 'bob' }],
    'table:withings_jetons:compte': { __erreur: { code: '42501', message: 'permission denied for table withings_jetons' } } }, {
    'rpc:admin_tableau_de_bord': { comptes: 4, actifs_jour: 3, actifs_7j: 4, par_jour: [], en_seance: [{ pseudo: 'alice.fit' }] },
    'rpc:admin_signalements': q => q.args.p_traites ? [] : [{ id: 1, cible: 'a1', cible_pseudo: 'alice.fit', motif: 'Pub ou spam', cree_le: new Date().toISOString() }, { id: 2, cible: 'a1', cible_pseudo: 'alice.fit', cree_le: new Date().toISOString() }],
    'table:erreurs_appli:compte': 5,
    'table:abonnements:compte': { __404vide: true },
    'rpc:admin_apercu': { __erreur: { code: 'PGRST202', message: 'Could not find the function public.admin_apercu' } },
  }));
  const r = await page.evaluate(async () => {
    allerA('admin');
    await chargerAdmin();
    await chargerVeilleAdmin(true);
    const tuile = c => [document.getElementById('adm-v-' + c).textContent, document.getElementById('adm-s-' + c).textContent, document.getElementById('adm-t-' + c).className];
    return { tableau: tuile('tableau'), signal: tuile('signal'), erreurs: tuile('erreurs'), serveur: tuile('serveur'),
      pastille: document.querySelector('#nav-admin > .pastille-gymbro')?.textContent || null,
      alice: document.querySelector('#admin-liste-comptes [data-compte="a1"] .adm-chip').textContent };
  });
  assert.deepEqual(r.tableau, ['3', 'actifs aujourd’hui', '']);
  assert.deepEqual(r.signal, ['2', 'à traiter sous 24 h', 'alerte']);
  assert.deepEqual(r.erreurs, ['5', 'à regarder, sur 7 jours', '']);
  assert.deepEqual(r.serveur, ['1', 'point à régler', 'attention']);
  assert.equal(r.pastille, '2');
  assert.equal(r.alice, 'Signalé ×2');
}));

test('Administration : Serveur et SQL sonde chaque SQL sans rien modifier, signale le manquant et donne son SQL', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page, () => ({ 'table:erreurs_appli:compte': { __404vide: true }, 'table:withings_jetons:compte': { __erreur: { code: '42501', message: 'permission denied for table withings_jetons' } } }));
  const r = await page.evaluate(async () => {
    window.__appels = [];
    ouvrirServeurAdmin();
    await verifierServeurAdmin(true);
    await compterErreursAdmin();
    const tuileErreurs = [document.getElementById('adm-v-erreurs').textContent, document.getElementById('adm-s-erreurs').textContent];
    const lignes = [...document.querySelectorAll('#feuille-admin-serveur .adm-sql')].map(d => [d.dataset.sql, d.querySelector('[data-etat-sql]').textContent]);
    const admin = document.querySelector('.adm-sql[data-sql="admin"] .ligne-reglage');
    admin.click();
    return { lignes, bilan: [document.querySelector('#serveur-bilan b').textContent, document.querySelector('#serveur-bilan small').textContent],
      ouvert: admin.getAttribute('aria-expanded'), sql: document.getElementById('bloc-sql-admin').textContent, tuileErreurs,
      ecritures: window.__appels.filter(a => a[0] === 'from' && a[2] !== 'select').length,
      rpc: [...new Set(window.__appels.filter(a => a[0] === 'rpc').map(a => a[1]))].sort() };
  });
  assert.deepEqual(r.lignes, [['supabase', 'OK'], ['rls', 'OK'], ['accents', 'OK'], ['gymbro', 'OK'], ['pro', 'OK'], ['appstore', 'OK'], ['direct', 'OK'], ['admin', 'Manquant'], ['saison', 'OK'], ['withings', 'OK']]);
  assert.equal(r.bilan[0], '1 point à régler');
  assert.match(r.bilan[1], /^Vérifié à l'instant · Supabase répond en \d+ ms$/);
  assert.equal(r.ouvert, 'true');
  assert.match(r.sql, /create table if not exists public\.erreurs_appli/);
  assert.match(r.sql, /public\.est_admin\(\)/);
  assert.doesNotMatch(r.sql, /jambou592/, "l'administration ne dépend plus d'une adresse");
  assert.equal(r.ecritures, 0, 'le bilan ne modifie rien');
  assert.deepEqual(r.rpc, ['admin_regles_ouvertes', 'admin_signalements', 'gymbro_direct', 'gymbro_saisons', 'mes_defis']);
  assert.deepEqual(r.tuileErreurs, ['—', 'SQL « Administration » à passer'], 'table absente : pas « 0 erreur »');
}));

test("Administration : une règle d'accès ouverte à tous sur les tables de données est signalée en rouge, et le script 1 n'en crée plus", () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page, () => ({ 'rpc:admin_regles_ouvertes': 2, 'table:withings_jetons:compte': { __erreur: { code: '42501', message: 'permission denied for table withings_jetons' } } }));
  const r = await page.evaluate(async () => {
    ouvrirServeurAdmin();
    await verifierServeurAdmin(true);
    const rls = document.querySelector('.adm-sql[data-sql="rls"]');
    return { etat: rls.querySelector('[data-etat-sql]').textContent, rouge: rls.classList.contains('adm-sql--ko'), bilan: document.querySelector('#serveur-bilan b').textContent,
      script1: SQL_SUPABASE, script2: SQL_RLS };
  });
  assert.equal(r.etat, 'Accès ouvert à tous');
  assert.equal(r.rouge, true);
  assert.equal(r.bilan, '1 point à régler');
  assert.ok(!/using \(true\)/.test(r.script1), 'le script 1 ne crée plus de règle ouverte');
  assert.match(r.script1, /drop policy if exists "acces journees" on journees;/);
  assert.match(r.script2, /create or replace function public\.admin_regles_ouvertes\(\)/);
}));

test("balance Withings (lot 6) : l'appli ne détient aucun jeton — état, connexion avec « state », pesées et déconnexion passent par la fonction serveur ; un ancien jeton local est repris par le serveur puis effacé ; une table de jetons lisible est signalée", () => avecAppli({}, async ({ page, dialogues }) => {
  const r = await page.evaluate(async () => {
    const appels = [];
    let connecte = false;
    supa = { functions: { invoke: async (nom, o) => {
      appels.push([nom, JSON.parse(JSON.stringify(o.body))]);
      const a = o.body.action;
      if (a === 'etat') return { data: { connecte }, error: null };
      if (a === 'importer' || a === 'connecter') { connecte = true; return { data: { connecte: true }, error: null }; }
      if (a === 'deconnecter') { connecte = false; return { data: { connecte: false }, error: null }; }
      if (a === 'mesures') return { data: { status: 0, body: { measuregrps: [{ date: 1762560000, measures: [{ type: 1, value: 80400, unit: -3 }, { type: 6, value: 221, unit: -1 }] }] } }, error: null };
      return { data: null, error: { context: { status: 400, json: async () => ({ erreur: 'Action inconnue.' }) } } };
    } } };
    sessionUtilisateur = { id: 'u-1', email: 'moi@test.fr' };
    const res = {};
    // Un jeton gardé par une ancienne version (profil et appareil) : repris par le serveur, puis plus nulle part ici.
    const ancien = { access_token: 'acc-ancien', refresh_token: 'ref-ancien', expire_le: Date.now() + 1000, userid: 42 };
    localStorage.setItem(WITHINGS_TOKEN_LS, JSON.stringify(ancien));
    userProfile.withings = Object.assign({}, ancien);
    await rafraichirEtatWithings();
    res.importe = appels.filter(a => a[1].action === 'importer').map(a => [a[1].access_token, a[1].refresh_token, a[1].userid]);
    res.localApres = [localStorage.getItem(WITHINGS_TOKEN_LS), 'withings' in userProfile, 'withings' in JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}')];
    res.reliee = [etatWithings.connecte, !document.getElementById('withings-connecte-reglages').classList.contains('hidden'), document.getElementById('withings-deconnecte').classList.contains('hidden')];
    // Pesées : lues par le serveur, pré-remplies dans Mesures (poids et masse grasse de cette pesée).
    await importerPoidsWithings();
    res.mesures = [document.getElementById('mes-poids').value, document.getElementById('mes-grasse-pct').value, document.getElementById('mes-muscle-kg').value, document.getElementById('note-import-withings').textContent];
    // Déconnexion : le serveur oublie, l'appli repasse sur « Connecter ».
    await deconnexionWithings();
    res.deconnecte = [etatWithings.connecte, !document.getElementById('withings-deconnecte-reglages').classList.contains('hidden')];
    // Connexion : le lien part avec un « state » gardé sur l'appareil.
    const lien = document.querySelector('#withings-deconnecte-reglages a');
    const suivi = connexionWithings({ currentTarget: lien, preventDefault() { res.empeche = true; } });
    const u = new URL(lien.href);
    const state = u.searchParams.get('state');
    res.lien = [suivi, u.origin + u.pathname, u.searchParams.get('client_id') === WITHINGS_CLIENT_ID, u.searchParams.get('redirect_uri'), (state || '').length, JSON.parse(localStorage.getItem(WITHINGS_STATE_LS)).state === state];
    // Retour avec un mauvais « state » : rien n'est envoyé, l'URL est nettoyée.
    const avant = appels.length;
    history.replaceState({}, '', location.pathname + '?code=CODE-1&state=pirate');
    await traiterRetourWithings();
    res.mauvaisState = [appels.length - avant, etatWithings.connecte, location.search, localStorage.getItem(WITHINGS_STATE_LS)];
    // Le bon « state » : le code part seul (ni URL de retour, ni jeton), la balance est reliée.
    connexionWithings({ currentTarget: lien, preventDefault() {} });
    const bon = JSON.parse(localStorage.getItem(WITHINGS_STATE_LS)).state;
    history.replaceState({}, '', location.pathname + '?code=CODE-2&state=' + bon);
    await traiterRetourWithings();
    const connecter = appels.filter(a => a[1].action === 'connecter');
    res.connecter = [connecter.length, connecter[0] && connecter[0][1], etatWithings.connecte, location.search, localStorage.getItem(WITHINGS_STATE_LS)];
    res.actions = appels.map(a => a[0] + ':' + a[1].action);
    res.jetonSorti = JSON.stringify(appels.filter(a => a[1].action !== 'importer')).includes('acc-ancien');
    res.appliSansJeton = !/wbsapi\.withings\.net|withingsAccessTokenValide|enregistrerTokenWithings/.test(document.documentElement.outerHTML.slice(0, 0) + [...document.scripts].map(x => x.textContent).join(''));
    // Déconnecté du compte : plus d'état.
    definirSessionUtilisateur(null);
    res.sansCompte = [etatWithings.connecte, !document.getElementById('withings-deconnecte-reglages').classList.contains('hidden')];
    return res;
  });
  assert.deepEqual(r.importe, [['acc-ancien', 'ref-ancien', 42]], "l'ancien jeton part une fois au serveur");
  assert.deepEqual(r.localApres, [null, false, false], 'plus de jeton sur l\'appareil ni dans le profil');
  assert.deepEqual(r.reliee, [true, true, true], 'reliée : « Déconnecter » dans Réglages, bouton d\'import dans Mesures');
  assert.deepEqual(r.mesures.slice(0, 3), ['80.4', '22.1', '']);
  assert.match(r.mesures[3], /^Pesée du .* importée \(Poids, Masse grasse\) — vérifie puis enregistre\.$/);
  assert.deepEqual(r.deconnecte, [false, true]);
  assert.equal(r.empeche, undefined, 'la navigation vers Withings suit son cours');
  assert.deepEqual(r.lien, [true, 'https://account.withings.com/oauth2_user/authorize2', true, 'https://boulidjamal-lang.github.io/mon-coach/', 32, true]);
  assert.deepEqual(r.mauvaisState, [0, false, '', null], 'un code avec un autre « state » est ignoré');
  assert.deepEqual(r.connecter, [1, { action: 'connecter', code: 'CODE-2' }, true, '', null]);
  // Reliée (état, puis connexion) : les pesées des 90 derniers jours arrivent seules ; « Importer » relit la dernière.
  assert.deepEqual(r.actions, ['withings:importer', 'withings:etat', 'withings:mesures', 'withings:mesures', 'withings:deconnecter', 'withings:connecter', 'withings:mesures']);
  assert.equal(r.jetonSorti, false, 'aucun jeton ne circule hors de la reprise');
  assert.equal(r.appliSansJeton, true, "l'appli n'appelle plus Withings directement");
  assert.deepEqual(r.sansCompte, [false, true]);
  assert.ok(dialogues.some(d => /Balance Withings connectée/.test(d)), dialogues.join(' | '));
  assert.ok(dialogues.some(d => /ignorée/.test(d)));
  // Table lisible par l'administrateur = protection absente : signalée en rouge.
  await installerFauxAdmin(page, () => ({ 'table:withings_jetons:compte': 0 }));
  const s = await page.evaluate(async () => {
    ouvrirServeurAdmin();
    await verifierServeurAdmin(true);
    const w = document.querySelector('.adm-sql[data-sql="withings"]');
    return { etat: w.querySelector('[data-etat-sql]').textContent, rouge: w.classList.contains('adm-sql--ko'), sql: SQL_WITHINGS };
  });
  assert.deepEqual([s.etat, s.rouge], ['Accès ouvert à tous', true]);
  assert.match(s.sql, /revoke all on table public\.withings_jetons from public, anon, authenticated;/);
  assert.match(s.sql, /create trigger profil_sans_jetons before insert or update on public\.profil/);
}));

test("administration par identifiant (lot 8) : le serveur dit qui est administrateur (table admins), l'e-mail n'est plus qu'un repli, et tout le SQL passe par est_admin()", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const res = {};
    let reponse = true;
    supa = { rpc: async nom => ({ data: nom === 'est_admin' ? reponse : null, error: null }) };
    // Un compte quelconque, reconnu administrateur par le serveur : l'écran Administration s'ouvre.
    sessionUtilisateur = { id: 'u-9', email: 'quelqu.un@exemple.fr' };
    majUICompte();
    res.avant = [estCompteAdmin(), document.getElementById('nav-admin').classList.contains('hidden')];
    await verifierAdminServeur();
    res.apres = [estCompteAdmin(), document.getElementById('nav-admin').classList.contains('hidden')];
    // Le serveur dit non : l'écran se referme.
    reponse = false;
    await verifierAdminServeur();
    res.retire = [estCompteAdmin(), document.getElementById('nav-admin').classList.contains('hidden')];
    // L'adresse historique reste un repli le temps de la transition.
    sessionUtilisateur = { id: 'u-adm', email: ADMIN_EMAIL };
    res.repli = estCompteAdmin();
    // Tout le SQL passe par est_admin() ; plus aucune règle ne compare l'e-mail.
    const scripts = [SQL_SUPABASE, SQL_RLS, sqlAccents(), SQL_GYMBRO_PHOTOS, SQL_PRO, SQL_APP_STORE, SQL_GYMBRO_DIRECT, SQL_ADMIN, SQL_SAISON, SQL_WITHINGS].join('\n');
    res.sql = {
      table: /create table if not exists public\.admins \(/.test(SQL_RLS),
      fonction: /create or replace function public\.est_admin\(\)/.test(SQL_RLS),
      amorce: /insert into public\.admins \(utilisateur, note\)\s*select id, 'administrateur initial' from auth\.users where email = 'jambou592@gmail\.com'/.test(SQL_RLS),
      comparaisons: (scripts.match(/auth\.jwt\(\) ->> 'email'/g) || []).length,
      estAdmin: (scripts.match(/public\.est_admin\(\)/g) || []).length,
      garde: !/if not exists \(select 1 from pg_policies where schemaname = 'public' and tablename = 'exercices_base_overrides'\)/.test(SQL_GYMBRO_PHOTOS),
    };
    return res;
  });
  assert.deepEqual(r.avant, [false, true]);
  assert.deepEqual(r.apres, [true, false], 'reconnu par le serveur');
  assert.deepEqual(r.retire, [false, true]);
  assert.equal(r.repli, true);
  assert.deepEqual([r.sql.table, r.sql.fonction, r.sql.amorce, r.sql.garde], [true, true, true, true]);
  // Les seules lectures de l'e-mail qui restent : le repli dans est_admin() et l'auteur noté dans le journal (admin_consigner, journaliser_utilisateur).
  assert.equal(r.sql.comparaisons, 3, 'auth.jwt() ->> email : repli, admin_consigner, journaliser_utilisateur');
  assert.ok(r.sql.estAdmin >= 40, 'est_admin() partout : ' + r.sql.estAdmin);
}));

test("stockage local (lot 12) : les données vivent dans IndexedDB et localStorage n'en est qu'une copie — un stockage plein n'empêche plus d'enregistrer, les données reviennent sans localStorage, un changement de compte vide tout, et celles d'une ancienne version sont reprises", () => avecAppli({}, async ({ page, dialogues }) => {
  const jour = '2026-03-04';
  const r1 = await page.evaluate(async jour => {
    const res = { idb: !!baseIDB };
    appData[jour] = { meals: { lunch: [{ name: 'Riz', kcal: 200, p: 4, c: 44, f: 1 }] }, eauMl: 500 };
    res.sauve = saveData(jour);
    await new Promise(ok => setTimeout(ok, 150));
    const blocs = await lireTousIDB(baseIDB);
    res.dansIDB = !!(blocs[STORAGE_KEY] && blocs[STORAGE_KEY][jour]);
    res.copieLocale = !!(JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')[jour]);
    // localStorage plein : l'enregistrement passe quand même, sans alerte.
    const setItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = () => { throw new DOMException('plein', 'QuotaExceededError'); };
    appData[jour].eauMl = 750;
    res.sauvePlein = saveData(jour);
    res.sature = copieLocaleSaturee;
    localStorage.setItem = setItem;
    await new Promise(ok => setTimeout(ok, 150));
    res.eauIDB = (await lireTousIDB(baseIDB))[STORAGE_KEY][jour].eauMl;
    // Sans la copie localStorage, les données reviennent d'IndexedDB au prochain démarrage.
    localStorage.removeItem(STORAGE_KEY);
    return res;
  }, jour);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof allerA === 'function' && typeof appData === 'object' && Object.keys(appData).length > 0);
  const r2 = await page.evaluate(async jour => {
    const res = { eau: appData[jour] && appData[jour].eauMl };
    // Changement de compte : tout part, IndexedDB compris.
    viderDonneesLocales();
    await new Promise(ok => setTimeout(ok, 150));
    res.apresVidage = Object.keys(await lireTousIDB(baseIDB)).filter(k => k === STORAGE_KEY || k === PROFILE_KEY).length;
    // Une ancienne version n'avait que localStorage : repris au démarrage, puis rangé dans IndexedDB.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ '2025-12-25': { meals: { dinner: [{ name: 'Dinde', kcal: 300, p: 40, c: 0, f: 8 }] } } }));
    return res;
  }, jour);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof allerA === 'function' && typeof appData === 'object' && !!appData['2025-12-25']);
  const r3 = await page.evaluate(async () => {
    await new Promise(ok => setTimeout(ok, 150));
    const blocs = await lireTousIDB(baseIDB);
    return { repris: !!appData['2025-12-25'], dansIDB: !!(blocs[STORAGE_KEY] && blocs[STORAGE_KEY]['2025-12-25']) };
  });
  assert.deepEqual(r1, { idb: true, sauve: true, dansIDB: true, copieLocale: true, sauvePlein: true, sature: true, eauIDB: 750 });
  assert.equal(r2.eau, 750, "les données reviennent d'IndexedDB");
  assert.equal(r2.apresVidage, 0, 'plus rien dans IndexedDB après le changement de compte');
  assert.deepEqual(r3, { repris: true, dansIDB: true });
  assert.ok(!dialogues.some(d => /Impossible d'enregistrer/.test(d)), dialogues.join(' | '));
}));

test("profil fusionné (lot 12) : une pesée faite ici et une autre là-bas sont gardées toutes les deux, un champ changé d'un seul côté passe, changé des deux côtés il va au plus récent, une suppression ne revient pas", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const base = { age: 30, height: 180, poidsVise: 75, mesures: { '2026-01-01': { poids: 80 } }, alimentsFavoris: ['Riz'] };
    const local = { age: 31, height: 180, poidsVise: 75, mesures: { '2026-01-01': { poids: 80 }, '2026-01-02': { poids: 79.5 } }, alimentsFavoris: ['Riz', 'Œuf'] };
    const distant = { age: 30, height: 181, poidsVise: 74, mesures: { '2026-01-03': { poids: 79 } }, maj: 5 };
    return {
      f: fusionnerProfil(base, local, distant, true),
      g: fusionnerProfil(null, local, distant, false),
      conflitPoids: fusionnerProfil(base, Object.assign({}, local, { poidsVise: 73 }), distant, false).poidsVise,
      meme: memeProfil({ a: 1, maj: 2 }, { maj: 3, a: 1 }),
    };
  });
  assert.deepEqual(r.f, { age: 31, height: 181, poidsVise: 74, mesures: { '2026-01-02': { poids: 79.5 }, '2026-01-03': { poids: 79 } }, alimentsFavoris: ['Riz', 'Œuf'] });
  assert.deepEqual(r.g.mesures, { '2026-01-01': { poids: 80 }, '2026-01-02': { poids: 79.5 }, '2026-01-03': { poids: 79 } }, "sans base : rien n'est perdu");
  assert.deepEqual([r.g.age, r.g.height, r.g.poidsVise], [30, 181, 74], "sans base : le plus récent l'emporte sur les champs simples");
  assert.equal(r.conflitPoids, 74, 'changé des deux côtés : le plus récent');
  assert.equal(r.meme, true);
}));

test("taille de texte du système (lot 13) : la racine suit l'échelle du téléphone dans les bornes prévues, rien ne bouge là où le mot-clé n'existe pas, et le pincement pour zoomer reste permis", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const racine = document.documentElement;
    // Le harnais réduit les mouvements : toute transition dure 0,01 ms, mais elle n'avance qu'à l'image
    // suivante ; sous charge, aucune image en 40 ms. On attend donc que la valeur bouge (2 s au plus).
    const tour = () => new Promise(ok => setTimeout(ok, 40));
    const echelle = async v => {
      const avant = getComputedStyle(racine).fontSize;
      if (v == null) racine.style.removeProperty('--echelle-texte'); else racine.style.setProperty('--echelle-texte', v);
      for (let i = 0; i < 50 && getComputedStyle(racine).fontSize === avant; i++) await tour();
      await tour();
    };
    const base = parseFloat(getComputedStyle(racine).fontSize);
    const res = { supporte: CSS.supports('font', '-apple-system-body'), mesure: mesurerTailleTexteSysteme(), echelleIci: appliquerTailleTexteSysteme(), variableIci: racine.style.getPropertyValue('--echelle-texte') };
    // Ce qu'un iPhone réglé « plus grand » donnerait : la racine suit, bornée.
    await echelle('1.3');
    res.agrandi = Math.round(parseFloat(getComputedStyle(racine).fontSize) / base * 100) / 100;
    await echelle('0.85');
    res.reduit = Math.round(parseFloat(getComputedStyle(racine).fontSize) / base * 100) / 100;
    await echelle(null);
    res.retour = parseFloat(getComputedStyle(racine).fontSize) === base;
    res.bornes = [ECHELLE_TEXTE_MIN, ECHELLE_TEXTE_MAX];
    const viewport = document.querySelector('meta[name="viewport"]').content;
    res.zoom = [!/user-scalable\s*=\s*no/.test(viewport), !/maximum-scale/.test(viewport), getComputedStyle(document.documentElement).touchAction];
    return res;
  });
  // Chromium ne connaît pas -apple-system-body : rien n'est appliqué (ni ici, ni sur Android).
  assert.deepEqual([r.supporte, r.mesure, r.echelleIci, r.variableIci], [false, null, 1, '']);
  assert.deepEqual([r.agrandi, r.reduit, r.retour, r.bornes], [1.3, 0.85, true, [0.85, 1.35]]);
  assert.deepEqual(r.zoom, [true, true, 'manipulation'], 'pincement permis, double appui seul retiré');
}));

test("fibres, sucres, sel et AGS (lot 15) : comptés quand les aliments les portent, avec les repères du jour et le nombre d'aliments renseignés ; une étiquette les remplit d'elle-même, la saisie les garde", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const res = {};
    const jour = todayStr();
    const d = getDay(jour);
    d.meals.lunch = [{ name: 'Lentilles', grams: 200, kcal: 230, p: 18, c: 32, f: 1, fib: 15.6, suc: 1.2, sel: 0.02, ags: 0.1 }, { name: 'Pain', grams: 60, kcal: 160, p: 5, c: 30, f: 1 }];
    d.meals.dinner = [{ name: 'Charcuterie', grams: 100, kcal: 300, p: 20, c: 1, f: 24, fib: 0, suc: 0.5, sel: 5.4, ags: 9 }];
    const totaux = sumMeals(d);
    res.totaux = [totaux.fib, totaux.suc, totaux.sel, totaux.ags, totaux.renseignes, totaux.aliments, totaux.kcal];
    updateSummary(d);
    const el = document.getElementById('detail-nutri');
    res.affiche = [!el.classList.contains('hidden'), [...el.children].map(c => c.textContent.replace(/\s+/g, ' ').trim()).join(' | '), el.querySelector('.depasse') && el.querySelector('.depasse').textContent.replace(/\s+/g, ' ').trim()];
    res.reperes = reperesDetailsNutri(2000);
    // Sans détail : la ligne disparaît.
    d.meals.lunch = [{ name: 'Pain', grams: 60, kcal: 160, p: 5, c: 30, f: 1 }]; d.meals.dinner = [];
    updateSummary(d);
    res.cache = el.classList.contains('hidden');
    // Une étiquette OpenFoodFacts remplit les détails, la saisie les garde à la quantité près (sodium → sel × 2,5).
    activeMealId = 'lunch';
    fillFromOFF({ name: 'Yaourt nature', source: 'off', nutriments: { 'energy-kcal_100g': 60, 'proteins_100g': 4, 'carbohydrates_100g': 5, 'fat_100g': 3, 'fiber_100g': 0, 'sugars_100g': 4.8, 'sodium_100g': 0.04, 'saturated-fat_100g': 2 } });
    res.champs = ['man-fib100', 'man-suc100', 'man-sel100', 'man-ags100'].map(id => document.getElementById(id).value);
    document.getElementById('man-grams').value = '150';
    await validerAjoutManuel();
    const ajoute = getDay(currentDate).meals.lunch.slice(-1)[0];
    res.ajoute = [ajoute.name, ajoute.fib, ajoute.suc, ajoute.sel, ajoute.ags, Math.round(ajoute.kcal)];
    // La table d'aliments : ses colonnes de détails, quand elle en a (le sodium en mg devient du sel).
    res.ligne = detailsNutriDeLigne({ fib: 'Fibres alimentaires (g/100 g)', suc: 'Sucres (g/100 g)', sodium: 'Sodium (mg/100 g)', ags: 'AG saturés (g/100 g)' },
      { 'Fibres alimentaires (g/100 g)': '2,5', 'Sucres (g/100 g)': '-', 'Sodium (mg/100 g)': '400', 'AG saturés (g/100 g)': '1.1' });
    return res;
  });
  assert.deepEqual(r.totaux, [15.6, 1.7, 5.42, 9.1, 2, 3, 690]);
  assert.equal(r.affiche[0], true);
  assert.match(r.affiche[1], /^Fibres 15,6 g\/30 g \| Sucres 1,7 g\/\d+ g \| Sel 5,42 g\/5 g \| Gras saturés 9,1 g\/\d+ g \| sur 2 aliments sur 3$/);
  assert.match(r.affiche[2], /^Sel 5,42 g/, 'le sel au-dessus du repère est signalé');
  assert.deepEqual(r.reperes, { fib: 30, suc: 50, sel: 5, ags: 22 });
  assert.equal(r.cache, true);
  assert.deepEqual(r.champs, ['0', '4.8', '0.1', '2']);
  assert.deepEqual(r.ajoute, ['Yaourt nature', 0, 7.2, 0.15, 3, 90]);
  assert.deepEqual(r.ligne, { 'fiber_100g': 2.5, 'salt_100g': 1, 'saturated-fat_100g': 1.1 });
}));

test("aide cru/cuit (lot 15) : pour un féculent ou une viande pesés cuits, l'appli propose l'équivalent cru et ne convertit que sur demande ; rien pour un aliment déjà cuit", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const res = {};
    const nom = document.getElementById('man-name'), g = document.getElementById('man-grams'), note = document.getElementById('man-cru-cuit');
    const texte = () => note.classList.contains('hidden') ? null : note.textContent.replace(/\s+/g, ' ').trim();
    nom.value = 'Riz blanc, cru'; g.value = '200'; calculerApercuManuel();
    res.riz = texte();
    convertirCuitEnCru();
    res.converti = [g.value, texte()];
    annulerConversionCuit();
    res.annule = [g.value, texte()];
    nom.value = 'Riz cuit'; calculerApercuManuel();
    res.cuit = texte();
    nom.value = 'Poulet, blanc'; g.value = '150'; calculerApercuManuel();
    res.poulet = texte();
    nom.value = 'Pomme'; calculerApercuManuel();
    res.pomme = texte();
    res.facteurs = ['Pâtes complètes', 'Lentilles vertes', 'Saumon', 'Quinoa', 'Steak haché'].map(n => (aideCruCuit(n) || {}).facteur);
    return res;
  });
  assert.equal(r.riz, 'Valeurs pour le riz cru. Pesé cuit ? 200 g cuit ≈ 71 g cru. Compter 71 g cru');
  assert.deepEqual(r.converti, ['71', '200 g cuit comptés comme 71 g cru. Revenir à 200 g']);
  assert.deepEqual(r.annule, ['200', 'Valeurs pour le riz cru. Pesé cuit ? 200 g cuit ≈ 71 g cru. Compter 71 g cru']);
  assert.equal(r.cuit, null, 'déjà cuit : rien à convertir');
  assert.equal(r.poulet, 'Valeurs pour la viande cru. Pesé cuit ? 150 g cuit ≈ 200 g cru. Compter 200 g cru');
  assert.equal(r.pomme, null);
  assert.deepEqual(r.facteurs, [2.3, 2.5, 0.8, 3, 0.75]);
}));

test("aide cru/cuit : un mot qui finit par une lettre accentuée est reconnu (« grillé », « poêlé », « sauté » : déjà cuit ; « haché » : une viande), et un mot plus long n'en cache pas un autre", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const aide = n => { const a = aideCruCuit(n); return a ? a.nom : null; };
    return {
      cuits: ['Poulet grillé', 'Saumon poêlé', 'Bœuf sauté', 'BŒUF SAUTÉ', 'Crevettes sautées', 'Dinde grillée', 'Poulet rôti', 'Riz cuit', 'Lentilles vapeur'].map(aide),
      crus: ['Poulet grillé, cru avant cuisson', 'Saumon cru'].map(aide),
      viande: ['Haché', 'Steak haché', 'Viande hachée', 'Bœuf', 'Boeuf', 'ESCALOPE'].map(aide),
      autres: ['Rizé', 'Pâté de campagne', 'Rizière', 'Pâtes', 'PÂTES COMPLÈTES', 'Fèves sèches', 'Pois chiches'].map(aide),
    };
  });
  assert.deepEqual(r.cuits, [null, null, null, null, null, null, null, null, null], 'déjà cuit : rien à convertir');
  assert.deepEqual(r.crus, ['la viande', 'le poisson'], 'dit « cru » : l\'aide reste proposée');
  assert.deepEqual(r.viande, ['la viande', 'la viande', 'la viande', 'la viande', 'la viande', 'la viande']);
  assert.deepEqual(r.autres, [null, null, null, 'les pâtes', 'les pâtes', 'les légumineuses', 'les légumineuses']);
}));

test("feuille de style externe (lot 14) : le CSS vit dans assets/styles.css, la page n'en garde que la règle du dégradé SVG, et les jetons de dessin s'appliquent", () => avecAppli({}, async ({ page }) => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(RACINE, 'assets', 'styles.css'), 'utf8');
  const inline = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(m => m[1].trim());
  assert.match(html, /<link rel="stylesheet" href="assets\/styles\.css\?v=[0-9a-f]{10}">/);
  assert.deepEqual(inline.map(b => b.split('\n').length), [1], 'une seule règle encore dans la page');
  assert.match(inline[0], /url\(#grad-onglet\)/);
  assert.ok(css.length > 150000, 'la feuille contient le dessin : ' + css.length + ' octets');
  assert.ok(!/url\(#/.test(css), 'aucune référence à un élément de la page depuis la feuille');
  const r = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return { bg: cs.getPropertyValue('--bg').trim() !== '', texte: cs.getPropertyValue('--text').trim() !== '', police: getComputedStyle(document.body).fontFamily,
      // Sous file://, les règles d'une feuille externe ne se lisent pas (origine) : sa présence et ses effets suffisent.
      feuille: [...document.styleSheets].some(s => /assets\/styles\.css(\?v=[0-9a-f]+)?$/.test(s.href || '')),
      onglet: getComputedStyle(document.querySelector('.onglet')).display !== 'inline' };
  });
  assert.deepEqual([r.bg, r.texte, r.feuille, r.onglet], [true, true, true, true]);
  assert.match(r.police, /Inter|Manrope|system-ui|-apple-system/);
}));

test("app iPhone : même design que le site, écran par écran (couleurs, polices, rayons, marges), sans les gestes de l'ancien habillage iOS", async () => {
  const signature = async options => {
    const appli = await ouvrirAppli(navigateur, options);
    try {
      return await appli.page.evaluate(async () => {
        const pause = ms => new Promise(ok => setTimeout(ok, ms));
        const jour = todayStr(); const d = getDay(jour);
        d.meals.lunch = [{ name: 'Riz', grams: 150, kcal: 195, p: 4, c: 42, f: 1 }]; saveData(jour);
        const props = ['color', 'background-color', 'background-image', 'font-family', 'font-size', 'font-weight', 'letter-spacing', 'border-radius', 'border-top-width', 'box-shadow', 'padding-top', 'padding-left', 'margin-top', 'display', 'opacity', 'backdrop-filter'];
        const res = {};
        for (const nom of ['repas', 'seance', 'stats', 'reglages']) {
          allerA(nom); renderApp(); await pause(250);
          res[nom] = [...document.querySelectorAll('#ecran-' + nom + ' *')]
            .filter(e => e.getClientRects().length && !e.closest('.seulement-web, .seulement-ios'))
            .map(e => { const st = getComputedStyle(e); return (e.id ? '#' + e.id : e.tagName.toLowerCase() + '.' + [...e.classList].join('.')) + ' ' + props.map(p => st.getPropertyValue(p)).join('|'); });
        }
        res.corps = props.map(p => getComputedStyle(document.body).getPropertyValue(p)).join('|');
        // Plus de menu à l'appui long ni de glisser pour supprimer.
        allerA('repas'); renderApp(); await pause(100);
        const ligne = document.querySelector('#meals-container .food-item-ligne'), r = ligne.getBoundingClientRect();
        ligne.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.left + 30, clientY: r.top + 10, pointerId: 1, isPrimary: true }));
        await pause(700);
        res.menu = !!document.querySelector('.menu-ctx');
        document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
        res.compact = getComputedStyle(document.getElementById('titre-compact')).display;
        return res;
      });
    } finally { await appli.ctx.close(); }
  };
  const site = await signature({}), app = await signature({ natif: true });
  for (const nom of ['repas', 'seance', 'stats', 'reglages']) {
    const ecarts = app[nom].filter((l, i) => l !== site[nom][i]).slice(0, 5).map(l => 'app : ' + l + '\n  site : ' + (site[nom][app[nom].indexOf(l)] || '—'));
    assert.deepEqual(ecarts, [], 'écran ' + nom);
    assert.equal(app[nom].length, site[nom].length, 'écran ' + nom + ' : même nombre d\'éléments');
  }
  assert.equal(app.corps, site.corps, 'fond de page');
  assert.equal(app.menu, false, "pas de menu à l'appui long");
  assert.equal(app.compact, 'none', 'pas de titre compact');
});

test("sur le web, la refonte iOS ne change rien : quadrillage, boutons et aliments comme avant, pas de menu contextuel", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const pause = ms => new Promise(ok => setTimeout(ok, ms));
    const jour = todayStr(); const d = getDay(jour);
    d.meals.lunch = [{ name: 'Riz', grams: 150, kcal: 195, p: 4, c: 42, f: 1 }]; saveData(jour); renderMeals(d);
    const ligne = document.querySelector('#meals-container .food-item-ligne');
    const rect = ligne.getBoundingClientRect();
    ligne.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: rect.left + 30, clientY: rect.top + 18, pointerId: 1, button: 0 }));
    await pause(560);
    allerA('seance'); majTitreReplie(300);
    return { fond: getComputedStyle(document.body, '::before').display, menu: !!document.querySelector('.menu-ctx'), replie: document.documentElement.classList.contains('titre-replie'),
      compact: getComputedStyle(document.getElementById('titre-compact')).display, proteine: getComputedStyle(document.documentElement).getPropertyValue('--protein').trim() };
  });
  assert.equal(r.fond, 'block');
  assert.equal(r.menu, false);
  assert.equal(r.replie, false);
  assert.ok(['#ff7070', '#e0565c', '#f87171'].includes(r.proteine) || r.proteine !== '#e4575f', 'les macros du site inchangées : ' + r.proteine);
}));

test("sur le web, Repas garde sa roulette de cartes et son héros en carte", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    allerA('repas'); renderApp();
    return { affichage: getComputedStyle(document.getElementById('ecran-repas')).display, roulette: getComputedStyle(document.getElementById('cartes-stats-repas')).display,
      heros: getComputedStyle(document.querySelector('#ecran-repas .summary-card')).backgroundColor, eauBoutons: [...document.querySelectorAll('#bloc-eau .eau-boutons .btn-icone')].filter(b => getComputedStyle(b).display !== 'none').length };
  });
  assert.equal(r.affichage, 'block');
  assert.equal(r.roulette, 'flex');
  assert.equal(r.eauBoutons, 5);
}));

test("sur le web, Activité garde ses tuiles d'actions et sa prochaine séance en surface neutre (charte sobre), sans menu à l'appui long", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const pause = ms => new Promise(ok => setTimeout(ok, ms));
    musculationProgrammes = [{ id: 'p1', nom: 'Push', exercices: [{ exerciceId: toutesLesExercices()[0].id, series: [{ reps: 10, poids: 40 }] }] }];
    sauvegarderProgrammes(); allerA('seance'); choisirModeSeance('muscu'); renderSeance(); await pause(120);
    const tuile = document.querySelector('#ecran-seance .action-tuile'), sdj = document.querySelector('#ecran-seance .sdj');
    const pc = document.querySelector('#programmes-liste-container .pc'); const rect = pc.getBoundingClientRect();
    pc.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: rect.left + 40, clientY: rect.top + 40, pointerId: 1, button: 0 })); await pause(560);
    return { actions: getComputedStyle(document.querySelector('#ecran-seance .actions-grille')).display, chevron: getComputedStyle(tuile, '::after').content,
      sdj: getComputedStyle(sdj).backgroundColor, menu: document.getElementById('menu-programme-popup').classList.contains('hidden') };
  });
  assert.equal(r.actions, 'grid');
  assert.equal(r.chevron, 'none');
  assert.notEqual(r.sdj, 'rgb(214, 36, 110)');
  assert.equal(r.menu, true, "pas d'appui long sur le site");
}));

test("sur le web, Progrès garde son héros en carte, ses en-têtes de réglages en minuscules et son toast vert", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const pause = ms => new Promise(ok => setTimeout(ok, ms));
    allerA('stats'); renderApp(); await pause(150);
    const heros = document.querySelector('#ecran-stats .pg-heros');
    ouvrirModal('reglages-modal'); await pause(50);
    const titre = document.querySelector('#reglages-modal .reglages-titre'); fermerModal('reglages-modal');
    afficherAnnulation('Aliment retiré', () => {}); await pause(50);
    return { heros: heros ? getComputedStyle(heros).backgroundColor : null, titre: getComputedStyle(titre).textTransform, toast: getComputedStyle(document.querySelector('#toast-annuler button')).backgroundColor };
  });
  assert.ok(r.heros && r.heros !== 'rgba(0, 0, 0, 0)', 'héros en carte : ' + r.heros);
  assert.equal(r.titre, 'none');
  assert.equal(r.toast, 'rgb(52, 211, 153)');
}));

test("app iOS (refonte F) : le résumé publié pour les widgets et Siri (journée, séance à faire, poids), les adresses askesis:// (eau, pesée, séance lancée par une intention Siri), et la séance terminée inscrite dans Santé", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const pause = ms => new Promise(ok => setTimeout(ok, ms));
    donneesPretes = true;
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    musculationProgrammes = [{ id: 'p1', nom: 'Push', exercices: [{ exerciceId: exo.id, series: [{ reps: 10, poids: 40 }, { reps: 10, poids: 40 }] }] }];
    sauvegarderProgrammes();
    const auj = todayStr(), day = getDay(auj);
    day.eauMl = 500; day.weight = 79.2; getDay(shiftDate(auj, -3)).weight = 80.1; getDay(shiftDate(auj, -8)).weight = 80.8;
    day.meals.lunch = [{ name: 'Test', grams: 100, kcal: 400, p: 30, c: 40, f: 10 }];
    saveData(auj);
    window.__appelsNatifs.length = 0;
    renderApp(); await pause(700);
    const pub = window.__appelsNatifs.filter(a => a[0] === 'Resume' && a[1] === 'publier').pop();
    const res = { publie: !!pub, resume: pub && pub[2] && pub[2].resume };
    // Adresse d'un widget : un verre d'eau.
    traiterLienProfond('askesis://eau?ml=250'); await pause(200);
    res.eau = getDay(auj).eauMl;
    // Adresse : la pesée (feuille de saisie rapide).
    traiterLienProfond('askesis://poids'); await pause(200);
    res.pesee = document.getElementById('feuille-saisie-rapide').classList.contains('show') && saisieRapide === 'poids';
    fermerFeuilles();
    // Intention laissée par Siri, prise au retour au premier plan : la séance démarre.
    window.__reponsesNatives['Resume.intention'] = { url: 'askesis://seance/demarrer?id=p1' };
    prendreIntentionNative(); await pause(400);
    res.seance = musculationSessionActive && musculationSessionActive.programmeId;
    res.ecran = (document.querySelector('.ecran.actif') || {}).id;
    // Santé activée : la séance terminée y est inscrite avec sa dépense.
    localStorage.setItem('mc_sante_apple', '1');
    musculationSessionActive.exercices[0].series[0].fait = true;
    confirmer = () => Promise.resolve(true);
    window.__appelsNatifs.length = 0;
    await terminerSeance(); await pause(100);
    const sante = window.__appelsNatifs.find(a => a[0] === 'Entrainements' && a[1] === 'enregistrer');
    res.sante = sante && sante[2];
    await pause(700);
    const pub2 = window.__appelsNatifs.filter(a => a[0] === 'Resume' && a[1] === 'publier').pop();
    res.apres = pub2 && pub2[2].resume.seance;
    return res;
  });
  assert.ok(r.publie, 'un résumé publié');
  assert.equal(r.resume.journee.eauMl, 500);
  assert.equal(r.resume.journee.kcalConsommees, 400);
  assert.ok(r.resume.journee.kcalCible > 0 && r.resume.journee.proteinesCible > 0 && r.resume.journee.eauCibleMl > 0);
  assert.deepEqual([r.resume.seance.id, r.resume.seance.nom, r.resume.seance.enCours, r.resume.seance.exercices, r.resume.seance.series], ['p1', 'Push', false, 1, 2]);
  assert.equal(r.resume.poids.dernier, 79.2);
  assert.ok(Array.isArray(r.resume.poids.tendance) && r.resume.poids.tendance.length >= 2, 'une tendance');
  assert.equal(r.eau, 750);
  assert.equal(r.pesee, true);
  assert.equal(r.seance, 'p1');
  assert.equal(r.ecran, 'ecran-seance');
  assert.ok(r.sante && r.sante.type === 'musculation' && r.sante.fin > r.sante.debut && r.sante.kcal >= 0 && r.sante.titre === 'Push', JSON.stringify(r.sante));
  assert.ok(r.apres && r.apres.enCours === false, 'après la séance, le résumé repropose une séance à faire');
}));

test("sur le web, le résumé se calcule mais rien n'est publié ; sans Santé activée, rien n'est inscrit", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const pause = ms => new Promise(ok => setTimeout(ok, ms));
    publierResume(); await pause(500);
    const res = { appels: typeof window.__appelsNatifs, resume: construireResume() };
    res.sante = santeActive();
    return res;
  });
  assert.equal(r.appels, 'undefined');
  assert.equal(r.resume.journee.date.length, 10);
  assert.equal(r.sante, false);
}));

test("corps : les muscles du mannequin sont des masses pleines (contour de leur couleur, découpées au corps) ; le pictogramme d'un groupe est le mannequin cadré, partagé par <use>, et suit le sexe du profil ; le cardio garde l'ancien schéma", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const face = silhouetteSVG('face', { pectoraux: 'red' }, {});
    const res = { lisse: (face.match(/stroke-width="6"/g) || []).length, clip: /<g clip-path="url\(#sil\d+\)">/.test(face), pivot: /stroke-width="6"/.test(corpsPivotHTML({})) && /<g clip-path="url\(#cp\d+-face-c\)">/.test(corpsPivotHTML({})) };
    userProfile.gender = 'm';
    const pecs = svgSilhouetteGroupe('pectoraux'), quads = svgSilhouetteGroupe('quadriceps'), dos = svgSilhouetteGroupe('dos');
    res.pecs = [pecs.includes('<use href="#mannequin-homme-face"'), pecs.includes('--m-pectoraux: var(--corps-cible)'), pecs.includes('viewBox="120 150 520 760"')];
    res.quads = quads.includes('viewBox="120 650 520 760"');
    res.dos = dos.includes('<use href="#mannequin-homme-dos"');
    const sym = document.getElementById('symboles-mannequin');
    res.symboles = [!!sym, sym && sym.querySelectorAll('g[id^="mannequin-homme-"]').length, sym && sym.querySelectorAll('path').length > 50];
    userProfile.gender = 'f';
    res.femme = [svgSilhouetteGroupe('biceps').includes('#mannequin-femme-face'), document.getElementById('symboles-mannequin').dataset.sexe];
    res.cardio = svgSilhouetteGroupe('cardio').includes('<circle cx="50" cy="17"');
    // Les trapèzes : le cerf-volant complet (nuque, épaules, pointe au milieu du dos), dessiné en dernier, par-dessus le haut du dos.
    userProfile.gender = 'm';
    const dosTrap = silhouetteSVG('dos', { trapezes: 'red', dos: 'blue' }, {});
    res.trapezes = [dosTrap.includes('M1081 290C1061 299 1031 309 1005 319'), /fill="red"[^<]*\/><\/g><\/svg>$/.test(dosTrap), dosTrap.indexOf('fill="blue"') < dosTrap.lastIndexOf('fill="red"')];
    res.inconnu = svgSilhouetteGroupe('autre').includes('<circle cx="50" cy="17"');
    return res;
  });
  assert.ok(r.lisse > 50, 'chaque fibre porte le trait de lissage : ' + r.lisse);
  assert.equal(r.clip, true);
  assert.equal(r.pivot, true);
  assert.deepEqual(r.pecs, [true, true, true]);
  assert.equal(r.quads, true, 'les quadriceps cadrés sur les jambes');
  assert.equal(r.dos, true);
  assert.deepEqual(r.symboles, [true, 2, true]);
  assert.deepEqual(r.femme, [true, 'femme']);
  assert.equal(r.cardio, true);
  assert.equal(r.inconnu, true);
  assert.deepEqual(r.trapezes, [true, true, true], 'trapèzes complets et dessinés en dernier');
}));

test("IA par le serveur : sans clé personnelle, l'IA reste disponible (photo comprise) et chaque demande part avec sa tâche, vers la fonction tenue en us-east-1 ; l'administration ne distribue plus de clé", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const appels = [];
    supa = { functions: { invoke: async (nom, o) => { appels.push([nom, o.body]); return { data: { candidates: [{ content: { parts: [{ text: '[]' }] } }] }, error: null }; } } };
    sessionUtilisateur = { id: 'u-1', email: 'moi@test.fr' };
    userProfile.geminiKey = ''; userProfile.accordIA = true;
    iaServeur = { pret: true, pro: false, restant: 3 };
    appliquerGeminiKeyEffective();
    const res = { active: document.documentElement.classList.contains('ia-active'), dispo: iaDisponible(), indispo: iaIndisponible() };
    res.journee = await geminiTextes([{ text: 'x' }], 'journee', 1);
    await geminiCandidats([{ text: 'x' }], 'photo', 3);
    res.appels = appels.map(([nom, b]) => [nom, b.tache, b.candidats || 1]);
    // Sans serveur ni clé : rien n'est disponible, et la porte de la photo le dit.
    iaServeur = null; appliquerGeminiKeyEffective();
    res.sansRien = [iaDisponible(), document.documentElement.classList.contains('ia-active')];
    res.admin = [document.getElementById('admin-cle-edition'), typeof definirCleGeminiUtilisateur, /drop function if exists public\.admin_definir_cle_gemini/.test(SQL_RLS), /gemini_key text/.test(SQL_RLS)];
    return res;
  });
  assert.deepEqual({ active: r.active, dispo: r.dispo, indispo: r.indispo }, { active: true, dispo: true, indispo: false });
  assert.deepEqual(r.journee, ['[]']);
  assert.deepEqual(r.appels, [['ia?forceFunctionRegion=us-east-1', 'journee', 1], ['ia?forceFunctionRegion=us-east-1', 'photo', 3]]);
  assert.deepEqual(r.sansRien, [false, false]);
  assert.deepEqual(r.admin, [null, 'undefined', true, false]);
}));

test("IA : Google refuse le lieu d'où part la demande (« User location is not supported ») — message clair par le serveur ; par la clé du compte, la demande repart par le serveur s'il répond, sinon message clair", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const refus = { error: { code: 400, message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' } };
    const invocations = [];
    let serveur = 'refuse';
    supa = { functions: { invoke: async (nom, o) => {
      invocations.push([nom, (o && o.method) || 'POST']);
      if (o && o.method === 'GET') return serveur === 'absent' ? { data: null, error: { context: { status: 404, json: async () => ({}) } } } : { data: { pret: true, pro: true, restant: null }, error: null };
      if (serveur === 'refuse') return { data: null, error: { context: { status: 400, json: async () => Object.assign({ pro: true, restant: null }, refus) } } };
      return { data: { candidates: [{ content: { parts: [{ text: 'par le serveur' }] } }] }, error: null };
    } } };
    sessionUtilisateur = { id: 'u-1', email: 'moi@test.fr' };
    userProfile.accordIA = true;
    const res = {};
    // Par le serveur (ancienne fonction déployée, qui rend le texte de Google) : un message clair.
    await verifierIAServeur();
    try { await geminiTextes([{ text: 'x' }], 'photo', 1); } catch (e) { res.serveur = messageIA(e); }
    // Par la clé du compte (le serveur ne répondait pas au démarrage) : Google refuse le lieu du téléphone, la demande repart par le serveur.
    serveur = 'repond'; iaServeur = null; userProfile.geminiKey = 'cle-test'; appliquerGeminiKeyEffective();
    let directs = 0;
    window.fetch = async url => { if (/generativelanguage/.test(String(url))) directs++; return new Response(JSON.stringify(refus), { status: 400 }); };
    res.relais = await geminiTextes([{ text: 'x' }], 'photo', 1);
    // Ni serveur ni lieu accepté : un message clair à la place du texte de Google.
    serveur = 'absent'; iaServeur = null; appliquerGeminiKeyEffective();
    try { await geminiTextes([{ text: 'x' }], 'photo', 1); } catch (e) { res.direct = messageIA(e); }
    res.directs = directs;
    res.invocations = invocations;
    return res;
  });
  const ia = 'ia?forceFunctionRegion=us-east-1';
  assert.equal(r.serveur, "Google refuse pour l'instant les demandes d'IA venant du serveur de l'appli. Réessaie plus tard.");
  assert.deepEqual(r.relais, ['par le serveur']);
  assert.equal(r.direct, "Google n'accepte pas les demandes d'IA depuis l'endroit où tu te connectes (pays ou VPN).");
  assert.equal(r.directs, 2, 'deux demandes directes à Google, une par essai par la clé du compte');
  assert.deepEqual(r.invocations, [[ia, 'GET'], [ia, 'POST'], [ia, 'GET'], [ia, 'POST'], [ia, 'GET']]);
}));

test('Administration : signalements (motif, bio, « 2e fois ») ; classer et suspendre les traitent', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page, () => Object.assign({ 'rpc:admin_liste_comptes': [
      { utilisateur: 'admin', email: 'moi@x.fr', maj: Date.now(), nb_journees: 40 },
      { utilisateur: 'a1', email: 'alice@x.fr', maj: Date.now() - 1000, nb_journees: 12, cree_le: new Date(Date.now() - 90 * 864e5).toISOString(), derniere_connexion: new Date().toISOString() },
      { utilisateur: 'b2', email: 'bob@x.fr', maj: Date.now() - 2000, statut: 'suspendu' },
      { utilisateur: 'c3', email: 'carl@x.fr', maj: Date.now() - 40 * 864e5 }],
    'table:pseudos': [{ utilisateur: 'a1', pseudo: 'alice.fit' }, { utilisateur: 'b2', pseudo: 'bob' }],
    'table:withings_jetons:compte': { __erreur: { code: '42501', message: 'permission denied for table withings_jetons' } } }, {
    'rpc:admin_signalements': q => q.args.p_traites ? [] : [
      { id: 7, cree_le: new Date(Date.now() - 5 * 3600e3).toISOString(), motif: 'Pub ou spam', traite: false, auteur: 'b2', auteur_pseudo: 'bob', cible: 'a1', cible_pseudo: 'alice.fit', cible_bio: 'Coaching 💸', cible_nb: 2 },
      { id: 8, cree_le: new Date().toISOString(), motif: null, traite: false, auteur: 'a1', auteur_pseudo: 'alice.fit', cible: 'c3', cible_pseudo: null, cible_nb: 1 }],
  }));
  const r = await page.evaluate(async () => {
    allerA('admin');
    await chargerAdmin();
    await ouvrirSignalementsAdmin();
    const cartes = () => [...document.querySelectorAll('#admin-signal-liste .adm-signal')].map(c => [c.querySelector('.adm-qui b').textContent, c.querySelector('.adm-qui small').textContent,
      [...c.querySelectorAll('.adm-signal-tete .adm-chip')].map(x => x.textContent).join('|'), c.querySelector('.adm-motif b').textContent, c.querySelector('.adm-profil p').textContent,
      [...c.querySelectorAll('.adm-actions button')].map(b => b.textContent).join('|')]);
    // Avant 5 h du matin, « il y a 5 h » tombe la veille : l'appli écrit alors « hier ».
    const res = { cartes: cartes(), onglet: document.getElementById('signal-onglet-nb').textContent, avant5h: new Date().getHours() < 5 };
    window.__appels = [];
    [...document.querySelectorAll('#admin-signal-liste .adm-signal')][1].querySelector('.adm-actions button:last-child').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.classer = window.__appels.filter(a => a[0] === 'from' && a[2] === 'update' || a[1] === 'admin_consigner');
    window.__appels = [];
    const suspendre = [...document.querySelectorAll('#admin-signal-liste .adm-signal')][0].querySelector('.adm-actions .danger');
    adminComptes.a1.statut = null;
    window.__rep['rpc:admin_definir_blocage'] = () => { adminComptes.a1.statut = 'suspendu'; return null; };
    window.__rep['rpc:admin_liste_comptes'] = () => Object.values(adminComptes);
    suspendre.click();
    await new Promise(ok => setTimeout(ok, 200));
    validerMotif();
    await new Promise(ok => setTimeout(ok, 300));
    res.suspendre = window.__appels.filter(a => (a[0] === 'rpc' && /blocage|consigner/.test(a[1])) || (a[0] === 'from' && a[2] === 'update')).map(a => a.slice(0, 4));
    return res;
  });
  assert.equal(r.onglet, ' · 2');
  assert.deepEqual(r.cartes[0], ['@alice.fit', 'Signalé par @bob · ' + (r.avant5h ? 'hier' : 'il y a 5 h'), '2e fois', 'Pub ou spam', '« Coaching 💸 »', 'Voir le compte|Suspendre|Classer']);
  assert.deepEqual(r.cartes[1], ['Compte sans nom d’utilisateur', "Signalé par @alice.fit · à l'instant", '', 'Non précisé', 'Pas de bio, pas de photo.', 'Voir le compte|Suspendre|Classer']);
  assert.deepEqual(r.classer.map(a => a.slice(0, 5)), [['from', 'gymbros_signalements', 'update', [['eq', 'id', 8]], { traite: true }], ['rpc', 'admin_consigner', { p_action: 'signalement_classe', p_cible_id: 'c3', p_cible_libelle: null, p_motif: null, p_detail: { signale_par: '@alice.fit' } }]]);
  assert.deepEqual(r.suspendre, [['rpc', 'admin_definir_blocage', { p_utilisateur: 'a1', p_type: 'suspendu' }], ['rpc', 'admin_consigner', { p_action: 'suspendre', p_cible_id: 'a1', p_cible_libelle: 'alice@x.fr', p_motif: 'Signalé : Pub ou spam', p_detail: null }],
    ['from', 'gymbros_signalements', 'update', [['eq', 'cible', 'a1'], ['eq', 'traite', false]]]]);
}));

test('Erreurs : envoyées sans données perso, une fois, pas les coupures réseau ; regroupées pour l\'admin', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page, () => Object.assign({ 'rpc:admin_liste_comptes': [
      { utilisateur: 'admin', email: 'moi@x.fr', maj: Date.now(), nb_journees: 40 },
      { utilisateur: 'a1', email: 'alice@x.fr', maj: Date.now() - 1000, nb_journees: 12, cree_le: new Date(Date.now() - 90 * 864e5).toISOString(), derniere_connexion: new Date().toISOString() },
      { utilisateur: 'b2', email: 'bob@x.fr', maj: Date.now() - 2000, statut: 'suspendu' },
      { utilisateur: 'c3', email: 'carl@x.fr', maj: Date.now() - 40 * 864e5 }],
    'table:pseudos': [{ utilisateur: 'a1', pseudo: 'alice.fit' }, { utilisateur: 'b2', pseudo: 'bob' }],
    'table:withings_jetons:compte': { __erreur: { code: '42501', message: 'permission denied for table withings_jetons' } } }, { 'table:erreurs_appli': [
    { id: 1, utilisateur: 'a1', cree_le: new Date(Date.now() - 12 * 60000).toISOString(), type: 'synchro', message: 'délai dépassé', appareil: 'iPhone · app Askēsis', ecran: 'repas', version: '2026-01-01', detail: 'pile' },
    { id: 2, utilisateur: 'b2', cree_le: new Date(Date.now() - 3600e3).toISOString(), type: 'synchro', message: 'délai dépassé', appareil: 'Mac · Safari', ecran: 'stats', version: VERSION_APPLI },
    { id: 3, utilisateur: 'a1', cree_le: new Date(Date.now() - 2 * 3600e3).toISOString(), type: 'ia', message: 'Quota atteint', appareil: 'iPhone · app Askēsis', ecran: 'repas', version: VERSION_APPLI },
    { id: 4, utilisateur: 'a1', cree_le: new Date(Date.now() - 3 * 3600e3).toISOString(), type: 'js', message: 'déjà réglée', regle_le: new Date().toISOString() }] }));
  const r = await page.evaluate(async () => {
    sessionUtilisateur = { id: 'u1', email: 'u1@x.fr' };
    window.__appels = [];
    noterErreur('js', 'boum', 'pile 1');
    noterErreur('js', 'boum', 'pile 2');
    noterErreur('js', 'TypeError: Failed to fetch');
    majEtatSync('erreur', 'Synchronisation impossible : délai dépassé — tes données restent sur cet appareil.');
    await new Promise(ok => setTimeout(ok, 100));
    const envois = window.__appels.filter(a => a[1] === 'noter_erreur').map(a => [a[2].p_type, a[2].p_message, a[2].p_detail, a[2].p_version === VERSION_APPLI, a[2].p_ecran]);
    sessionUtilisateur = { id: 'admin', email: ADMIN_EMAIL };
    allerA('admin');
    await chargerAdmin();
    await ouvrirErreursAdmin();
    const res = { envois, avant1h: new Date().getHours() < 1, resume: document.getElementById('erreurs-resume').textContent,
      groupes: [...document.querySelectorAll('#admin-erreurs-liste .adm-err')].map(c => [c.querySelector('.adm-nb').textContent, c.querySelector('.adm-qui b').textContent, c.querySelector('.adm-qui small').textContent, c.querySelector('.adm-chips').textContent]) };
    window.__appels = [];
    const premier = document.querySelector('#admin-erreurs-liste .adm-err');
    premier.querySelector('.adm-err-tete').click();
    res.occurrences = [...premier.querySelectorAll('.adm-occ li')].map(l => l.textContent);
    [...premier.querySelectorAll('.adm-actions button')][1].click();
    await new Promise(ok => setTimeout(ok, 50));
    res.regle = window.__appels.filter(a => a[0] === 'from' && a[2] === 'update').map(a => [a[1], a[3]]);
    return res;
  });
  assert.deepEqual(r.envois, [['js', 'boum', 'pile 1', true, 'repas'], ['synchro', 'délai dépassé', null, true, 'repas']]);
  assert.equal(r.resume, '3 erreurs · 2 comptes touchés · dernière il y a 12 min · 1 réglée masquée');
  assert.equal(r.groupes.length, 2);
  assert.deepEqual(r.groupes[0].slice(0, 3), ['×2', 'Synchro : délai dépassé', '2 comptes · dernière il y a 12 min']);
  assert.match(r.groupes[0][3], /iPhone · app Askēsis.*Mac · Safari.*Ancienne version/);
  // Entre minuit et une heure, « il y a 1 h » tombe la veille : « hier ».
  assert.deepEqual(r.occurrences, ["@alice.fit · iPhone · app Askēsis · Repas du jouril y a 12 min", '@bob · Mac · Safari · Progrès' + (r.avant1h ? 'hier' : 'il y a 1 h')]);
  assert.deepEqual(r.regle, [['erreurs_appli', [['eq', 'type', 'synchro'], ['eq', 'message', 'délai dépassé'], ['is', 'regle_le', null]]]]);
}));

test('Appareil : après une synchro réussie, sa version, sa dernière synchro et ce qui attend (au plus toutes les 10 min)', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page);
  const r = await page.evaluate(async () => {
    sessionUtilisateur = { id: 'u1', email: 'u1@x.fr' };
    marquerJourModifie(todayStr());
    window.__appels = [];
    majEtatSync('ok', 'À jour');
    await new Promise(ok => setTimeout(ok, 50));
    majEtatSync('ok', 'À jour');
    await new Promise(ok => setTimeout(ok, 50));
    return window.__appels.filter(a => a[1] === 'noter_appareil').map(a => a[2]);
  });
  assert.equal(r.length, 1);
  assert.equal(r[0].p_version, await page.evaluate(() => VERSION_APPLI));
  assert.equal(r[0].p_en_attente, 1);
  assert.ok(Math.abs(new Date(r[0].p_synchro_le).getTime() - Date.now()) < 60000);
  assert.match(r[0].p_plateforme, / · /);
  assert.match(r[0].p_appareil, /^[a-z0-9]{8,}$/);
}));

test('Message à tous : publié par l\'admin, affiché en haut de Repas du jour, fermé pour de bon', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page);
  const r = await page.evaluate(async () => {
    allerA('admin');
    await ouvrirMessageAdmin();
    document.getElementById('message-texte').value = 'Mettez à jour <b>maintenant</b>';
    choisirOptionMessage('ton', 'important');
    choisirOptionMessage('bouton', 'maj');
    const a = document.getElementById('message-apercu');
    const apercu = [a.querySelector('small').textContent, a.querySelector('p').textContent, a.querySelector('.annonce-txt button').textContent, a.querySelector('.annonce').dataset.ton];
    window.__appels = [];
    window.__rep['table:annonces:insert'] = { id: 5 };
    await publierMessageAdmin();
    const ecrit = window.__appels.filter(a => a[0] === 'from' && a[1] === 'annonces' && a[2] !== 'select').map(a => [a[2], a[3], a[4]]);
    // Chez chacun.
    sessionUtilisateur = { id: 'u1', email: 'u1@x.fr' };
    window.__rep['table:annonces'] = [{ id: 5, texte: 'Mettez à jour <b>maintenant</b>', ton: 'important', bouton: 'maj', pour: 'tous', jusqua: null },
      { id: 4, texte: 'Pour les Pro', ton: 'info', pour: 'pro', jusqua: null }];
    allerA('repas');
    await chargerAnnonce(true);
    const el = document.getElementById('annonce');
    const visible = [!el.classList.contains('hidden'), el.dataset.ton, el.querySelector('p').textContent, el.querySelector('.annonce-txt button').textContent, !!el.querySelector('b')];
    fermerAnnonce();
    await chargerAnnonce(true);
    const apresFermeture = el.classList.contains('hidden');
    window.__rep['table:annonces'] = [{ id: 6, texte: 'Périmé', pour: 'tous', jusqua: new Date(Date.now() - 1000).toISOString() }];
    await chargerAnnonce(true);
    return { apercu, ecrit, visible, apresFermeture, perime: el.classList.contains('hidden') };
  });
  assert.deepEqual(r.apercu, ['Important · Askēsis', 'Mettez à jour <b>maintenant</b>', 'Mettre à jour', 'important']);
  assert.equal(r.ecrit[0][0], 'insert', 'le nouveau message d\'abord');
  assert.deepEqual(Object.assign({}, r.ecrit[0][2], { jusqua: !!r.ecrit[0][2].jusqua }), { texte: 'Mettez à jour <b>maintenant</b>', ton: 'important', bouton: 'maj', lien: null, pour: 'tous', jusqua: true });
  assert.deepEqual(r.ecrit[1].slice(0, 2), ['update', [['eq', 'retiree', false], ['neq', 'id', 5]]], 'puis les autres retirés');
  assert.deepEqual(r.visible, [true, 'important', 'Mettez à jour <b>maintenant</b>', 'Mettre à jour', false]);
  assert.equal(r.apresFermeture, true, 'fermé : il ne revient pas');
  assert.equal(r.perime, true, 'périmé : pas affiché');
}));

test('Tableau de bord : les chiffres de la semaine et 30 jours d\'actifs, une barre touchée affiche sa valeur', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page);
  const r = await page.evaluate(async () => {
    const jours = Array.from({ length: 30 }, (_, k) => ({ jour: shiftDate(todayStr(), k - 29), n: k === 10 ? 8 : 3 }));
    window.__rep['rpc:admin_tableau_de_bord'] = { comptes: 10, actifs_jour: 3, actifs_7j: 6, par_jour: jours, seances_7j: 23, seances_7j_avant: 19, repas_7j: 188, repas_7j_avant: 194,
      en_seance: [{ pseudo: 'karim' }], duos_7j: 3, duos_comptes_7j: 2, nouveaux_7j: ['nora'], usage_7j: { repas: 6, musculation: 4, cardio: 1, gymbro: 2 }, pro: { total: 9, fondateur: 7, offert: 0, payant: 2 } };
    allerA('admin');
    await ouvrirTableauAdmin();
    const c = document.getElementById('admin-tableau');
    const res = { heros: [c.querySelector('.adm-heros b').textContent, c.querySelector('.adm-heros span').textContent, c.querySelector('.adm-heros small').textContent],
      tuiles: [...c.querySelectorAll('.adm-tuiles > div')].map(d => [d.querySelector('small').textContent, d.querySelector('b').textContent, d.querySelector('em').textContent]),
      barres: c.querySelectorAll('.barre').length, cibles: c.querySelectorAll('.cible').length, bulle: c.querySelector('.adm-bulle-txt').textContent,
      usage: [...c.querySelectorAll('.adm-hbarres > span')].map(s => s.textContent) };
    c.querySelector('.cible[data-k="10"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    res.bulle2 = c.querySelector('.adm-bulle-txt').textContent;
    res.choisie = c.querySelectorAll('.barre--choisie').length;
    return res;
  });
  assert.deepEqual(r.heros, ['3', 'actifs aujourd’hui', '6 sur 7 jours · 10 comptes']);
  assert.deepEqual(r.tuiles, [['Séances · 7 j', '23', '▲ 4 vs les 7 jours d’avant'], ['Repas notés · 7 j', '188', '▼ 6 vs les 7 jours d’avant'], ['En séance maintenant', '1', '@karim'],
    ['Séances à deux · 7 j', '3', '2 comptes'], ['Nouveaux comptes · 7 j', '1', '@nora'], ['Askēsis Pro', '9', '7 fondateurs, 2 abonnés']]);
  assert.deepEqual([r.barres, r.cibles], [30, 30]);
  assert.match(r.bulle, / · 3 actifs$/);
  assert.match(r.bulle2, / · 8 actifs$/);
  assert.equal(r.choisie, 1);
  assert.deepEqual(r.usage, ['Repas', 'Musculation', 'Gymbro', 'Cardio']);
}));

test('Réglages : la version de l\'appli, et « Réparer l\'appli » oublie les fichiers gardés sans toucher aux données', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const t = todayStr();
    getDay(t).steps = 1234; saveData(t);
    const supprimes = [], desinscrits = [];
    Object.defineProperty(window, 'caches', { configurable: true, value: { keys: async () => ['anqaa-v1', 'autre'], delete: async k => { supprimes.push(k); return true; } } });
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { getRegistrations: async () => [{ unregister: async () => { desinscrits.push(1); return true; } }] } });
    rechargerPage = () => { window.__recharge = true; };
    derniereVerifVersion = Date.now();
    majVersionAffichee();
    const version = [document.getElementById('reglages-version').textContent, document.getElementById('reglages-version-etat').textContent];
    await reparerAppli();
    return { version, supprimes, desinscrits: desinscrits.length, recharge: !!window.__recharge, pas: getDay(t).steps, attendue: libelleVersion(VERSION_APPLI) };
  });
  assert.deepEqual(r.version, [r.attendue, 'À jour']);
  assert.match(r.attendue, /^\d{1,2} \S+ 20\d\d$/);
  assert.deepEqual(r.supprimes, ['anqaa-v1', 'autre']);
  assert.equal(r.desinscrits, 1);
  assert.equal(r.recharge, true);
  assert.equal(r.pas, 1234, 'les données restent');
}));

test('Administration : aliments à valider et base commune dans une seule fenêtre', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page);
  const r = await page.evaluate(async () => {
    allerA('admin');
    const etat = () => [document.getElementById('feuille-admin-aliments').classList.contains('show'),
      document.getElementById('aliments-panneau-valider').classList.contains('hidden'), document.getElementById('aliments-panneau-base').classList.contains('hidden'),
      document.querySelector('#aliments-onglets [aria-pressed="true"]').dataset.onglet];
    await afficherFeuillAlimentsPersonalises();
    const valider = etat();
    afficherFeuilleBaseAliments();
    return { valider, base: etat(), titre: document.getElementById('feuille-admin-aliments-titre').textContent };
  });
  assert.deepEqual(r.valider, [true, false, true, 'valider']);
  assert.deepEqual(r.base, [true, true, false, 'base']);
  assert.equal(r.titre, 'Aliments');
}));

test('Gymbro : demande, pastille, acceptation, comparaison réservée aux gymbros acceptés', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const appels = [];
    let liens = [
      { pseudo: 'alice', sens: 'recue', statut: 'attente' },
      { pseudo: 'bob', sens: 'envoyee', statut: 'attente' },
      { pseudo: 'carl', sens: 'envoyee', statut: 'acceptee' }
    ];
    const reponse = data => ({ then: ok => Promise.resolve({ data, error: null }).then(ok) });
    supa = {
      rpc: (nom, args) => {
        appels.push([nom, args]);
        if (nom === 'gymbro_mes_liens') return reponse(liens);
        if (nom === 'gymbro_repondre') { liens = liens.map(l => l.pseudo === args.p_pseudo ? { ...l, statut: 'acceptee' } : l); return reponse('acceptee'); }
        if (nom === 'gymbro_demander') { liens.push({ pseudo: args.p_pseudo, sens: 'envoyee', statut: 'attente' }); return reponse('attente'); }
        return reponse([]);
      },
      from: () => ({ select: () => reponse(null) })
    };
    sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' };
    const res = {};
    await chargerLiensGymbro();
    res.pastille = document.querySelector('#onglet-seance .pastille-gymbro')?.textContent;
    ouvrirGymbro();
    await new Promise(ok => setTimeout(ok, 50));
    res.sections = [...document.querySelectorAll('#gymbro-favoris > p')].map(p => p.textContent);
    document.querySelector('#gymbro-favoris .gymbro-accepter').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.reponse = appels.find(a => a[0] === 'gymbro_repondre');
    res.pastilleApres = document.querySelectorAll('.pastille-gymbro').length;
    res.seancesAlice = appels.some(a => a[0] === 'gymbro_seances' && a[1].p_pseudo === 'alice');
    // Pas encore gymbro : pas de séances demandées, une invitation à la place.
    const avant = appels.length;
    await comparerGymbro('dave');
    res.invitation = document.querySelector('#gymbro-comparaison .gymbro-invitation').textContent.includes('Envoyer une demande');
    res.seancesDave = appels.slice(avant).some(a => a[0] === 'gymbro_seances');
    document.querySelector('#gymbro-comparaison .gymbro-invitation .btn-primary').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.demande = appels.find(a => a[0] === 'gymbro_demander');
    res.apresDemande = document.querySelector('#gymbro-comparaison .gymbro-invitation').textContent.includes('Annuler la demande');
    return res;
  });
  assert.equal(r.pastille, '1');
  assert.deepEqual(r.sections, ['Demande reçue', 'Tes gymbros · 1', 'Demande envoyée']);
  assert.deepEqual(r.reponse, ['gymbro_repondre', { p_pseudo: 'alice', p_accepter: true }]);
  assert.equal(r.pastilleApres, 0);
  assert.ok(r.seancesAlice, 'une fois acceptée, la comparaison charge les séances');
  assert.ok(r.invitation);
  assert.equal(r.seancesDave, false);
  assert.deepEqual(r.demande, ['gymbro_demander', { p_pseudo: 'dave' }]);
  assert.ok(r.apresDemande);
}));

test("fil de l'espace Gymbros : cartes, respect, respects reçus", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const appels = [];
    const jour = todayStr();
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    const seance = (id, date, programmeNom) => ({ id, date, programmeNom, dureeMin: 52, exercices: [{ exerciceId: exo.id, series: [
      { poids: 100, reps: 5, fait: true }, { poids: 90, reps: 8, fait: true }, { poids: 120, reps: 1, fait: false }] }] });
    const reponse = data => ({ then: ok => Promise.resolve({ data, error: null }).then(ok) });
    supa = {
      rpc: (nom, args) => {
        appels.push([nom, args]);
        if (nom === 'gymbro_fil') return reponse([
          { pseudo: 'carl', seance_id: 's1', donnees: seance('s1', jour, 'Push'), respects: 2, mon_respect: false },
          { pseudo: 'alice', seance_id: 's2', donnees: seance('s2', decalerJours(jour, -1)), respects: 0, mon_respect: true },
          { pseudo: 'pirate', seance_id: 's3', donnees: { date: 'pas une date', exercices: [] } }
        ]);
        if (nom === 'gymbro_respects_recus') return reponse([{ pseudo: 'carl', seance_id: 'm1', seance_date: jour, cree_le: new Date().toISOString() }]);
        if (nom === 'gymbro_respect') return reponse(3);
        if (nom === 'gymbro_mes_liens') return reponse([{ pseudo: 'carl', sens: 'envoyee', statut: 'acceptee' }]);
        return reponse([]);
      },
      from: () => ({ select: () => reponse(null) })
    };
    sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' };
    userProfile.respectsVus = 0;
    const res = {};
    await chargerFilGymbros(true);
    res.pastille = document.querySelector('#onglet-seance .pastille-gymbro')?.textContent;
    ouvrirGymbro('fil');
    await new Promise(ok => setTimeout(ok, 50));
    const cartes = [...document.querySelectorAll('#fil-gymbros .fil-carte')];
    res.cartes = cartes.map(c => [...c.querySelector('.fil-qui').children].map(x => x.textContent.trim()).join(' '));
    res.stats = [...cartes[0].querySelector('.fil-stats').children].map(x => x.textContent.replace(/\s+/g, ' ').trim()).join(' | ');
    res.meilleure = cartes[0].textContent.includes('100 kg × 5');
    res.respects = document.querySelector('#fil-gymbros .fil-respects').textContent;
    res.pastilleApres = document.querySelectorAll('#onglet-seance .pastille-gymbro').length;
    cartes[0].querySelector('.fil-respect').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.appelRespect = appels.find(a => a[0] === 'gymbro_respect');
    res.bouton = document.querySelector('#fil-gymbros .fil-carte .fil-respect').textContent.trim();
    res.presse = document.querySelector('#fil-gymbros .fil-carte .fil-respect').getAttribute('aria-pressed');
    return res;
  });
  assert.equal(r.pastille, '1', 'un nouveau respect reçu');
  assert.deepEqual(r.cartes, ["@carl Aujourd'hui · Push", '@alice Hier · Séance libre'], 'la séance à la date invalide est écartée');
  assert.equal(r.stats, '52 min | 2 séries | 1 220 kg');
  assert.ok(r.meilleure);
  assert.match(r.respects, /1 respect reçu .*@carl/);
  assert.equal(r.pastilleApres, 0, 'les respects sont vus une fois le fil affiché');
  assert.deepEqual(r.appelRespect, ['gymbro_respect', { p_pseudo: 'carl', p_seance: 's1', p_actif: true }]);
  assert.equal(r.bouton, '💪 Respect · 3');
  assert.equal(r.presse, 'true');
}));

test("Gymbros : rangée d'Activité, record du fil, classement de la semaine, lien d'invitation", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const jour = todayStr();
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    const seance = (id, date, poids, nom) => ({ id, date, programmeNom: nom || 'Push', dureeMin: 50, exercices: [{ exerciceId: exo.id, series: [
      { poids, reps: 5, fait: true }, { poids, reps: 5, fait: true }] }] });
    const reponse = data => ({ then: ok => Promise.resolve({ data, error: null }).then(ok) });
    supa = {
      rpc: (nom, args) => {
        if (nom === 'gymbro_mes_liens') return reponse([{ pseudo: 'carl', sens: 'envoyee', statut: 'acceptee' }, { pseudo: 'alice', sens: 'recue', statut: 'acceptee' }, { pseudo: 'lea', sens: 'recue', statut: 'attente' }]);
        if (nom === 'gymbro_fil') return reponse([
          { pseudo: 'carl', seance_id: 'c1', donnees: seance('c1', jour, 100), respects: 0, mon_respect: false },
          { pseudo: 'alice', seance_id: 'a1', donnees: seance('a1', decalerJours(jour, -10), 60, 'Jambes'), respects: 0, mon_respect: false }]);
        if (nom === 'gymbro_seances' && args.p_pseudo === 'carl') return reponse([seance('c1', jour, 100), seance('c0', decalerJours(jour, -7), 90)].map(d => ({ donnees: d })));
        return reponse([]);
      },
      from: () => ({ select: () => reponse(null) })
    };
    sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' };
    monPseudo = { pseudo: 'jamal' };
    musculationHistorique.push(seance('m1', jour, 80));
    await chargerLiensGymbro();
    await chargerFilGymbros(true);
    allerA('seance');
    const res = {};
    const textes = sel => [...document.querySelectorAll(sel)].map(x => x.textContent.trim());
    res.noms = textes('#gymbros-rangee .gst small');
    res.sous = textes('#gymbros-rangee .gst em');
    res.anneaux = document.querySelectorAll('#gymbros-rangee .gav--actif').length;
    res.profil = !!document.querySelector('#gymbros-rangee-profil .gstrip');
    ouvrirGymbro('fil');
    await new Promise(ok => setTimeout(ok, 80));
    res.record = document.querySelector('#fil-gymbros .fil-carte .gcarte-rec')?.textContent;
    res.badge = document.getElementById('gymbro-badge-mes').textContent;
    choisirOngletGymbro('classement');
    // Le podium montre les trois premiers (la liste en dessous ne reprend que la suite).
    const podium = sel => ['p1', 'p2', 'p3'].map(c => document.querySelector(`#gymbro-vue-classement .gpod.${c} ${sel}`)).filter(Boolean).map(e => e.textContent.replace(/\s+/g, ''));
    res.classement = podium('b');
    res.valeurs = podium('.gpod-v');
    res.listeSuite = document.querySelectorAll('#gymbro-vue-classement .gcl').length;
    res.defi = document.querySelector('#gymbro-vue-classement .gdefi b').textContent;
    choisirMesureGymbro('seances');
    res.parSeances = podium('b');
    // Lien d'invitation : partagé avec mon nom, lu à l'ouverture puis retiré de l'adresse.
    Object.defineProperty(navigator, 'share', { configurable: true, value: async o => { res.partage = o.url; } });
    await partagerLienGymbro();
    history.replaceState({}, '', location.pathname + '?gymbro=Carl');
    lireInvitationGymbro();
    res.adresse = location.search;
    fermerModal('gymbro-modal');
    ouvrirInvitationGymbro();
    await new Promise(ok => setTimeout(ok, 80));
    res.ouvert = gymbroModalOuvert();
    res.fiche = document.querySelector('#gymbro-comparaison .gb-barre-retour h4')?.textContent;
    res.face = !!document.querySelector('#gymbro-comparaison .gface .gface-vs');
    return res;
  });
  assert.deepEqual(r.noms, ['Ajouter', '@lea', '@carl', '@alice']);
  assert.deepEqual(r.sous, ['Nouveau', 'Push · auj.', 'il y a 10 j']);
  assert.equal(r.anneaux, 1, "anneau pour qui s'est entraîné aujourd'hui");
  assert.ok(r.profil, 'la rangée est aussi dans le Profil');
  assert.match(r.record, /A battu son record : .*100 kg × 5/);
  assert.equal(r.badge, '1');
  assert.deepEqual(r.classement, ['@carl', 'Toi', '@alice']);
  assert.deepEqual(r.valeurs, ['1t', '800kg', '0kg']);
  assert.equal(r.listeSuite, 0, 'pas de liste qui répète le podium');
  assert.equal(r.defi, 'Plus que 200 kg');
  assert.deepEqual(r.parSeances, ['Toi', '@carl', '@alice']);
  assert.match(r.partage, /\?gymbro=jamal$/);
  assert.equal(r.adresse, '');
  assert.ok(r.ouvert);
  assert.equal(r.fiche, '@carl');
  assert.ok(r.face);
}));

test('profil : photo et bio, page profil d\'un gymbro, contenus piégés refusés', () => avecAppli({}, async ({ page, dialogues }) => {
  const r = await page.evaluate(async () => {
    const res = {};
    res.avatars = [
      estAvatarValide('data:image/jpeg;base64,/9j/4AAQ=='),
      estAvatarValide('data:image/svg+xml;base64,PHN2Zz4='),
      estAvatarValide('javascript:alert(1)'),
      estAvatarValide('data:image/jpeg;base64,AA" onerror="x')
    ];
    res.html = avatarHTML('bob', 'javascript:alert(1)');
    res.bios = ['Team prise de masse, 4 séances par semaine', 'je fais du support', 'constant et unique', 'fils de pute', 'Sale merde'].map(texteInterdit);
    // Enregistrement : la bio passe par profils (upsert), une bio insultante est bloquée avant l'envoi.
    const envois = [];
    const reponse = data => ({ then: ok => Promise.resolve({ data, error: null }).then(ok) });
    supa = { from: table => ({ upsert: ligne => { envois.push([table, ligne]); return reponse(null); }, select: () => ({ eq: () => ({ maybeSingle: () => reponse({ bio: 'ancienne', avatar: null }) }) }) }), rpc: () => reponse([]) };
    sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' };
    await chargerMonProfil();
    res.blocVisible = !document.getElementById('profil-perso').classList.contains('hidden');
    res.bioAffichee = document.getElementById('profil-bio').value;
    res.ok = await enregistrerProfil({ bio: '  Objectif : 100 kg au développé  ' });
    res.refuse = await enregistrerProfil({ bio: 'bande de connards' });
    res.envois = envois.map(([t, l]) => [t, l.utilisateur, l.bio]);
    // Page profil d'un gymbro : photo, bio, chiffres.
    profilsGymbros = { carl: { bio: 'Powerlifter <b>du dimanche</b>', avatar: 'data:image/jpeg;base64,/9j/4AAQ==', membreDepuis: Date.parse('2026-03-02') } };
    const jour = todayStr();
    const html = profilGymbroHTML('carl', [{ date: jour }, { date: decalerJours(jour, -7) }, { date: decalerJours(jour, -14) }, { date: decalerJours(jour, -35) }]);
    const div = document.createElement('div'); div.innerHTML = html;
    res.profil = { img: !!div.querySelector('img.avatar'), bio: div.querySelector('p').textContent, gras: !!div.querySelector('p b'), chiffres: [...div.querySelectorAll('.profil-gymbro-chiffres b')].map(b => b.textContent), depuis: div.querySelector('small').textContent };
    return res;
  });
  assert.deepEqual(r.avatars, [true, false, false, false]);
  assert.match(r.html, /^<span class="avatar"/);
  assert.deepEqual(r.bios, [false, false, false, true, true]);
  assert.ok(r.blocVisible);
  assert.equal(r.bioAffichee, 'ancienne');
  assert.equal(r.ok, true);
  assert.equal(r.refuse, false);
  assert.deepEqual(r.envois, [['profils', 'moi', 'Objectif : 100 kg au développé']]);
  assert.ok(dialogues.some(d => /mot non autorisé/.test(d)));
  assert.equal(r.profil.img, true);
  assert.equal(r.profil.bio, 'Powerlifter <b>du dimanche</b>');
  assert.equal(r.profil.gras, false);
  assert.equal(r.profil.chiffres[1], '3', '3 semaines d\'affilée');
  assert.equal(r.profil.depuis, 'Membre depuis mars 2026');
}));

test('Administration : pastilles quand des aliments sont à valider (admin seulement)', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const requetes = [];
    let restants = 3;
    const chaine = () => {
      const q = { filtres: [] };
      const o = {
        select: (cols, opts) => { q.select = [cols, opts]; return o; },
        eq: (c, v) => { q.filtres.push(['eq', c, v]); return o; },
        or: f => { q.filtres.push(['or', f]); return o; },
        then: ok => { requetes.push(q); return Promise.resolve({ count: restants, error: null }).then(ok); }
      };
      return o;
    };
    supa = { from: table => { requetes.push(table); return chaine(); }, rpc: () => ({ then: ok => Promise.resolve({ data: [], error: null }).then(ok) }) };
    const lire = () => ['nav-admin', 'onglet-profil'].map(id => document.querySelector('#' + id + ' > .pastille-gymbro')?.textContent || null)
      .concat(document.querySelector('[onclick="afficherFeuillAlimentsPersonalises()"] > .pastille-gymbro')?.textContent || null);
    const res = {};
    // Compte ordinaire : rien n'est demandé, aucune pastille admin.
    sessionUtilisateur = { id: 'u', email: 'quelquun@x.fr' };
    await compterAValiderAdmin();
    res.nonAdmin = { requetes: requetes.length, pastilles: lire() };
    // Admin : 3 aliments à valider.
    sessionUtilisateur = { id: 'admin', email: ADMIN_EMAIL };
    await compterAValiderAdmin();
    res.admin = lire();
    res.requete = requetes.slice(-2);
    // Tout est validé : les pastilles disparaissent.
    restants = 0;
    await compterAValiderAdmin();
    res.apres = lire();
    return res;
  });
  assert.deepEqual(r.nonAdmin, { requetes: 0, pastilles: [null, null, null] });
  assert.deepEqual(r.admin, ['3', '3', '3']);
  assert.equal(r.requete[0], 'aliments_partages');
  assert.deepEqual(r.requete[1].filtres, [['eq', 'valide', false], ['or', 'supprime.is.null,supprime.eq.false']]);
  assert.deepEqual(r.requete[1].select[1], { count: 'exact', head: true });
  assert.deepEqual(r.apres, [null, null, null]);
}));

test("des données piégées venant d'autres comptes ne s'exécutent jamais (Administration, Gymbro)", () => avecAppli({}, async ({ page }) => {
  await installerFauxSupabase(page);
  const etapes = [
    () => { allerA('admin'); return chargerAdmin(); },
    () => ouvrirCompteAdmin(Object.keys(adminComptes)[1]),
    () => chargerDetailsCompteAdmin(Object.keys(adminComptes)[1]),
    () => { afficherVueAdmin('accueil'); return chargerVeilleAdmin(true); },
    () => ouvrirSignalementsAdmin(),
    () => ouvrirErreursAdmin().then(() => document.querySelectorAll('.adm-err-tete').forEach(b => b.click())),
    () => ouvrirErreursAdmin(Object.keys(adminComptes)[1]),
    () => ouvrirMessageAdmin(),
    () => chargerAnnonce(true),
    () => { tableauAdmin = { comptes: 2, actifs_jour: 1, actifs_7j: 1, par_jour: [{ jour: todayStr(), n: 1 }], en_seance: [{ pseudo: __seancePiegee(1).notes }], nouveaux_7j: [__seancePiegee(1).notes] }; return ouvrirTableauAdmin(); },
    () => ouvrirServeurAdmin(),
    () => chargerApercuAdmin(),
    () => ouvrirJournalAdmin(),
    () => chargerAlimentsAdmin(),
    () => chargerExercicesAdmin(),
    () => chargerRecettesAdmin(),
    () => chargerStatsMuscuAdmin('u1', 'Compte'),
    () => voirDetailHistorique(muscuContexteActuel.historique[0].id),
    () => voirDetailProgramme([...muscuGroupesProgrammesCourant.keys()][0]),
    () => ouvrirHistoriqueExercice(muscuContexteActuel.historique[0].exercices[0].exerciceId),
    () => comparerGymbro('abc'),
    () => chargerLiensGymbro().then(() => ouvrirGymbro()),
    () => { const P = __seancePiegee(1).notes; filGymbrosDernier = Date.now(); filGymbros = [nettoyerSeanceFil({ pseudo: P, seance_id: 'x' + P, donnees: Object.assign(__seancePiegee(1), { programmeNom: P }), respects: 2 })]; respectsRecus = [{ pseudo: P, quand: 1 }]; renderFilGymbros(); },
    () => { allerA('seance'); renderRangeesGymbros(); },
    () => { ouvrirGymbro('mes'); return comparerGymbro(document.querySelector('#gymbro-favoris :is(.gli, .gdem) b').textContent.replace(/^@/, '')); },
    () => { const P = __seancePiegee(1).notes; gymbroLiens = [{ pseudo: P, sens: 'envoyee', statut: 'acceptee' }]; profilsGymbros[P.toLowerCase()] = { bio: P, avatar: P, membreDepuis: Date.now() }; return comparerGymbro(P); },
    () => { renderRangeesGymbros(); ouvrirGymbro('fil'); choisirOngletGymbro('classement'); choisirOngletGymbro('mes'); },
    () => { const P = __seancePiegee(1).notes; monProfil = { bio: P, avatar: 'data:image/jpeg;base64,AA" onerror="window.__xss=1' }; majUIProfilPerso(); },
    // Séance à plusieurs : l'invitation d'un autre compte (bandeau puis fenêtre), les séances en direct, l'invitation côté hôte.
    () => { document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); majCoucheOuverte(); const P = __seancePiegee(1).notes; duosGymbro = [{ id: 'duo1', hote: false, statut: 'attente', pseudo: P, creeLe: Date.now() - 60000, programme: { nom: P, ex: [{ id: 'x' + P, nom: P, n: 3, ss: false }, { id: toutesLesExercices()[0].id, nom: P, n: 2, ss: false }] } }]; directActif = true; gymbroLiensActifs = true; allerA('seance'); majBandeauInvitation(); ouvrirInvitationDuo(); },
    () => { document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); majCoucheOuverte(); return chargerDirect(true).then(() => { allerA('seance'); renderRangeesGymbros(); }); },
    () => chargerDefis(true).then(() => { ouvrirGymbro(); choisirOngletGymbro('classement'); }),
    () => chargerSaisonsGymbros().then(() => { document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); majCoucheOuverte(); allerA('reglages'); renderApp(); }),
    // Recettes et aliments partagés par d'autres comptes, exercices de la communauté.
    () => chargerRecettesPartagees().then(() => { allerA('repas'); repasFeuille = 'lunch'; depuisFeuille('recette'); }),
    () => { fermerFeuilles(); ouvrirFeuilleRepas('lunch'); const q = document.getElementById('ajout-q'); q.value = 'img'; q.dispatchEvent(new Event('input', { bubbles: true })); return new Promise(ok => setTimeout(ok, 900)); },
    () => { fermerFeuilles(); return chargerExercicesCommunaute('admin').then(() => { allerA('seance'); ouvrirPickerExercices('biblio'); const q = document.getElementById('picker-recherche'); q.value = 'img'; q.dispatchEvent(new Event('input', { bubbles: true })); }); }
  ];
  for (const etape of etapes) {
    await page.evaluate(`(${etape.toString()})()`);
    await page.waitForTimeout(250);
    assert.equal(await injectionsTrouvees(page), 0, 'code injecté exécuté après : ' + etape.toString());
  }
}));

test("des données piégées dans ses propres données ne s'exécutent jamais", () => avecAppli({}, async ({ page }) => {
  await page.evaluate(P => {
    const t = todayStr(), d = getDay(t);
    d.meals.lunch.push({ name: P, grams: 100, kcal: 100, p: 1, c: 1, f: 1, code: P });
    d.workouts.push({ type: 'course', time: 30, distance: 5, intensite: 2, note: P });
    saveData(t);
    musculationProgrammes.push({ id: 'p' + P, nom: P, exercices: [{ exerciceId: 'x' + P, nom: P, tempo: P, plage: P, series: [{ poids: P, reps: P }] }], maj: Date.now() });
    musculationHistorique.unshift({ id: 'h' + P, programmeId: 'p' + P, programmeNom: P, date: t, debut: Date.now() - 3e6, fin: Date.now(), dureeMin: 50, notes: P, maj: Date.now(),
      exercices: [{ exerciceId: toutesLesExercices()[0].id, nom: P, notes: P, tempo: P, series: [{ poids: 80, reps: 8, fait: true, technique: P, rir: P }] }] });
  }, P);
  const etapes = [
    () => { allerA('repas'); renderApp(); },
    () => { allerA('seance'); choisirModeSeance('muscu'); renderSeance(); },
    () => choisirModeSeance('cardio'),
    () => { allerA('stats'); ['poids', 'nutrition', 'activite', 'muscu'].forEach(o => choisirOngletStats(o)); },
    () => voirDetailHistorique(musculationHistorique[0].id),
    () => ouvrirEditionProgramme(musculationProgrammes[0].id),
    () => { document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); allerA('seance'); demarrerSeance(musculationProgrammes[0].id); renderSessionModal(); }
  ];
  for (const etape of etapes) {
    await page.evaluate(`(${etape.toString()})()`);
    await page.waitForTimeout(200);
    assert.equal(await injectionsTrouvees(page), 0, 'code injecté exécuté après : ' + etape.toString());
  }
}));

test("Repas du jour allégé : idées dans « Recette », pas dans Activité, bilan de la journée dans sa fenêtre", () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const j = getDay(todayStr());
    j.meals[MEALS[0]].push({ name: "Flocons d'avoine", grams: 80, kcal: 300, p: 10, c: 50, f: 6 });
    saveData(todayStr()); allerA('repas'); renderApp();
  });
  const r = await page.evaluate(() => ({
    idees: !!document.querySelector('#ecran-repas [onclick*="chercherRecettesMacros"]'),
    ideesDansRecette: !!document.querySelector('#feuille-choix-recette [onclick*="chercherRecettesMacros"]'),
    pasDansActivite: getComputedStyle(document.getElementById('carte-pas-seances')).display !== 'none' || !document.querySelector('#ecran-repas #carte-stats-pas'),
    bilanDansNutrition: !!document.querySelector('#depense-modal #carte-bilan-jour'),
    bilanDansRepas: !!document.querySelector('#ecran-repas #carte-bilan-jour'),
    vides: document.querySelectorAll('#meals-container .meal-card--vide').length,
    listesVides: document.querySelectorAll('#meals-container .meal-card--vide .food-list').length,
    macrosAliment: getComputedStyle(document.querySelector('#ecran-repas .food-macros')).display,
    pct: !!document.getElementById('pct-p')
  }));
  assert.deepEqual(r, { idees: false, ideesDansRecette: true, pasDansActivite: false, bilanDansNutrition: true, bilanDansRepas: false, vides: 3, listesVides: 0, macrosAliment: 'none', pct: false });
  // Eau (dans la roulette) : la gourde à gauche de la quantité, les cinq boutons sur une ligne dessous.
  const eau = await page.evaluate(() => {
    const r = s => document.querySelector('#bloc-eau ' + s).getBoundingClientRect(), g = r('.gourde'), q = r('.eau-texte'), b = r('.eau-boutons');
    const hauts = new Set([...document.querySelectorAll('#bloc-eau .eau-boutons .btn-icone')].map(x => Math.round(x.getBoundingClientRect().top)));
    return q.left > g.right - 1 && q.top < g.bottom && b.top > g.bottom - 1 && hauts.size === 1;
  });
  assert.ok(eau);
  // Toucher un aliment ouvre sa fenêtre (poids et macros).
  await page.click('#ecran-repas .food-info');
  assert.ok(await page.evaluate(() => document.getElementById('macros-popup-modal').classList.contains('show')));
}));

test('tout aliment ajouté part en validation dans la base, sauf s\'il y est déjà', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    // Fausse base : aliments partagés + base d'aliments, avec les requêtes réellement faites.
    const T = confSupabase().table;
    const db = { aliments_partages: [], [T]: [{ id: 1, nom: 'Pomme', code_barre: '999' }] };
    const envoyes = [];
    const requete = table => {
      const filtres = []; let ligne = null;
      const b = {
        select: () => b, limit: () => b, single: () => b,
        ilike: (c, v) => { filtres.push(x => String(x[c] || '').toLowerCase() === v.replace(/\\(.)/g, '$1').toLowerCase()); return b; },
        eq: (c, v) => { filtres.push(x => String(x[c]) === String(v)); return b; },
        insert: l => { ligne = l; return b; },
        then: (ok, ko) => {
          if (ligne) { (db[table] = db[table] || []).push(ligne); envoyes.push(ligne); return Promise.resolve({ data: ligne, error: null }).then(ok, ko); }
          return Promise.resolve({ data: (db[table] || []).filter(x => filtres.every(f => f(x))), error: null }).then(ok, ko);
        }
      };
      return b;
    };
    supa = { from: requete };
    sessionUtilisateur = { id: 'u1', email: 'membre@x.fr' };
    detecterSchemaAliments = async () => ({ vide: false, nom: 'nom', codeBarre: 'code_barre', cle: 'id' });
    const attendre = () => new Promise(res => setTimeout(res, 50));
    activeMealId = 'lunch';
    // 1) Produit scanné (OpenFoodFacts) : envoyé, en attente de validation.
    currentScannedFood = { name: 'Skyr nature', code: '123', kcal100: 60, p100: 10, c100: 4, f100: 0.2, unite: 'g', source: 'OpenFoodFacts' };
    document.getElementById('barcode-grams').value = 150;
    ajouterAlimentBarcode(); await attendre();
    // 2) Le même rescanné : pas de doublon.
    ajouterAlimentBarcode(); await attendre();
    // 3) Produit scanné déjà dans la base d'aliments (même code-barres) : rien.
    currentScannedFood = { name: 'Pomme Gala', code: '999', kcal100: 52, p100: 0.3, c100: 14, f100: 0.2, unite: 'g', source: 'OpenFoodFacts' };
    ajouterAlimentBarcode(); await attendre();
    // 4) Repris de « Déjà mangé » et absent de la base : envoyé.
    addItemToMeal('lunch', { name: 'Galette maison', grams: 100, kcal: 200, p: 5, c: 30, f: 6 }, { source: 'historique' }); await attendre();
    // 5) Pris tel quel dans notre base : rien.
    addItemToMeal('lunch', { name: 'Riz', grams: 100, kcal: 130, p: 3, c: 28, f: 0 }, { partager: false }); await attendre();
    return envoyes.map(e => [e.nom, e.code_barre, e.source, e.kcal100, 'valide' in e]);
  });
  assert.deepEqual(r, [['Skyr nature', '123', 'scan', 60, false], ['Galette maison', '', 'historique', 200, false]]);
}));

test("scan : un produit déjà dans notre base s'affiche sous notre nom, pas celui d'OpenFoodFacts", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const db = { aliments_partages: [{ nom: "Kok'o - oeufs dur", kcal100: 132, p100: 12, c100: 1, f100: 9, code_barre: '5413828000650', valide: false, createur_id: 'u1', supprime: false }] };
    const requete = table => {
      const filtres = [];
      const b = { select: () => b, limit: () => b, eq: (c, v) => { filtres.push(x => String(x[c]) === String(v)); return b; },
        then: (ok, ko) => Promise.resolve({ data: (db[table] || []).filter(x => filtres.every(f => f(x))), error: null }).then(ok, ko) };
      return b;
    };
    supa = { from: requete };
    sessionUtilisateur = { id: 'u1', email: 'membre@x.fr' };
    detecterSchemaAliments = async () => null;
    let appelsOFF = 0;
    const fetchOrigine = window.fetch;
    window.fetch = async url => { appelsOFF++; return { json: async () => ({ status: 1, product: { product_name: 'Kok\'o handgekookte gepelde eieren', brands: 'Kok\'o', nutriments: { 'energy-kcal_100g': 132 } } }) }; };
    const lire = () => [document.getElementById('barcode-name').value, (document.getElementById('barcode-source') || {}).textContent];
    // 1) Dans notre base (en attente, créé par moi) : notre nom, sans OpenFoodFacts.
    await chercherProduitOFFParCode('5413828000650');
    const a = [lire(), appelsOFF, currentScannedFood.dansNotreBase];
    // 2) Pas dans notre base mais déjà renommé chez nous : OpenFoodFacts, sous notre nom.
    db.aliments_partages = [];
    nomsParCode['5413828000650'] = 'Oeufs durs maison';
    await chercherProduitOFFParCode('5413828000650');
    const b = [lire(), appelsOFF, !!currentScannedFood.dansNotreBase];
    window.fetch = fetchOrigine;
    return { a, b };
  });
  assert.deepEqual(r.a, [["Kok'o - oeufs dur", 'Trouvé dans : ta base'], 0, true]);
  assert.deepEqual(r.b, [['Oeufs durs maison', 'Trouvé dans : OpenFoodFacts'], 1, false]);
}));

test("Administration : les doublons d'aliments sont fusionnés au lieu d'apparaître deux fois", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const T = confSupabase().table;
    const att = (id, nom, code_barre, cree_le) => ({ id, nom, code_barre, cree_le, valide: false, supprime: false });
    const db = {
      aliments_partages: [
        att('A', 'Skyr nature', '123', '2026-10-01'), att('B', 'Skyr Nature', '', '2026-10-02'),          // même nom
        att('C', 'Galette', '555', '2026-10-01'), att('D', 'Galette maison', '555', '2026-10-03'),       // même code-barres
        att('E', "Kok'o", '777', '2026-10-04'),                                                          // déjà validé
        { id: 'F', nom: "Kok'o - oeufs dur", code_barre: '777', cree_le: '2026-09-01', valide: true, supprime: false },
        att('G', 'Pomme', '999', '2026-10-05'),                                                          // déjà dans la base d'aliments
        att('H', 'Unique', '', '2026-10-05'),                                                            // seul : gardé
        att('I', 'Wrap', '', '2026-10-01'), att('J', 'wrap', '42', '2026-10-02')                         // le gardé récupère le code
      ],
      [T]: [{ id: 1, nom: 'Pomme Gala', code_barre: '999' }]
    };
    const majs = [];
    const requete = table => {
      const filtres = []; let maj = null;
      const b = {
        select: () => b, limit: () => b, or: () => b,
        eq: (c, v) => { filtres.push(x => String(x[c]) === String(v)); return b; },
        in: (c, vals) => { filtres.push(x => vals.map(String).includes(String(x[c]))); return b; },
        update: v => { maj = v; return b; },
        then: (ok, ko) => {
          const lignes = (db[table] || []).filter(x => filtres.every(f => f(x)));
          if (maj) { lignes.forEach(x => Object.assign(x, maj)); majs.push([lignes.map(x => x.id).sort().join(','), Object.keys(maj).join(',')]); }
          return Promise.resolve({ data: maj ? null : lignes, error: null }).then(ok, ko);
        }
      };
      return b;
    };
    supa = { from: requete, rpc: async () => ({ data: null, error: null }) };
    sessionUtilisateur = { id: 'admin', email: ADMIN_EMAIL };
    detecterSchemaAliments = async () => ({ vide: false, nom: 'nom', codeBarre: 'code_barre', cle: 'id' });
    const n = await fusionnerDoublonsAliments(true);
    const restants = db.aliments_partages.filter(a => !a.supprime).map(a => a.id + (a.code_barre ? ':' + a.code_barre : '')).sort();
    return { n, restants, majs, parQui: db.aliments_partages.find(a => a.id === 'B').supprime_par };
  });
  assert.equal(r.n, 5);
  assert.deepEqual(r.restants, ['A:123', 'C:555', 'F:777', 'H', 'I:42']);
  assert.deepEqual(r.majs, [['B,D,E,G,J', 'supprime,supprime_par,supprime_le'], ['I', 'code_barre']]);
  assert.match(r.parQui, /^fusion/);
}));

test("Administration : analyse des doublons de toute la base d'aliments (mêmes noms, codes, noms proches) et fusion", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const T = confSupabase().table;
    const base = (id, nom, kcal, prot, gluc, lip, code_barre) => ({ id, nom, kcal, prot, gluc, lip, code_barre: code_barre || '' });
    const part = (id, nom, kcal100, p100, c100, f100, o) => Object.assign({ id, nom, kcal100, p100, c100, f100, code_barre: '', valide: true, supprime: false, cree_le: '2026-10-01' }, o || {});
    const db = {
      [T]: [
        base(1, 'Blanc de poulet', 120, 23, 0, 2.5), base(2, 'Poulet blanc', 121, 23.2, 0, 2.4),        // noms proches, mêmes valeurs
        base(3, 'Riz basmati cuit', 130, 2.7, 28, 0.3), base(4, 'Riz basmati cuit', 350, 7, 78, 1),      // même nom, valeurs différentes
        base(5, 'Pomme', 52, 0.3, 14, 0.2, '999'),
        base(6, 'Banane', 89, 1.1, 20, 0.3)
      ],
      aliments_partages: [
        part('A', 'pomme', 52, 0.3, 14, 0.2),                                         // même nom que la base
        part('B', 'Pommes', 53, 0.3, 14, 0.2, { valide: false }),                      // pluriel
        part('C', 'Skyr', 60, 10, 4, 0.2, { code_barre: '123' }),
        part('D', 'Skyr nature', 62, 10, 4, 0.2, { code_barre: '123', cree_le: '2026-10-03' }),   // même code-barres
        part('E', 'Unique', 100, 1, 1, 1),
        part('F', 'Galette', 400, 9, 70, 8), part('G', 'Galettes', 120, 3, 20, 2, { valide: false }),   // noms proches, valeurs différentes
        part('K', 'banane', 89, 1.1, 20, 0.3, { code_barre: '777' }),                  // même nom, mais un code-barres à lui
        part('Z', 'Pomme', 52, 0.3, 14, 0.2, { supprime: true })                       // déjà retiré : ignoré
      ]
    };
    const ecrits = [], journal = [];
    let refuser = false;   // une règle d'accès qui refuse sans erreur : aucune ligne touchée
    const requete = table => {
      const filtres = []; let maj = null, efface = false, plage = null;
      const b = {
        select: () => b, limit: () => b, or: () => b,
        range: (de, a) => { plage = [de, a]; return b; },
        eq: (c, v) => { filtres.push(x => String(x[c]) === String(v)); return b; },
        in: (c, vals) => { filtres.push(x => vals.map(String).includes(String(x[c]))); return b; },
        update: v => { maj = v; return b; },
        delete: () => { efface = true; return b; },
        then: (ok, ko) => {
          let lignes = (db[table] || []).filter(x => filtres.every(f => f(x)));
          if ((maj || efface) && refuser) lignes = [];
          if (maj) { lignes.forEach(x => Object.assign(x, maj)); ecrits.push(['maj', table === T ? 'base' : table, lignes.map(x => x.id).join(',')]); }
          if (efface) { db[table] = db[table].filter(x => !lignes.includes(x)); ecrits.push(['efface', table === T ? 'base' : table, lignes.map(x => x.id).join(',')]); }
          if (plage) lignes = lignes.slice(plage[0], plage[1] + 1);
          return Promise.resolve({ data: lignes, error: null }).then(ok, ko);
        }
      };
      return b;
    };
    supa = { from: requete, rpc: async (nom, args) => { journal.push([nom, (args || {}).p_action, (args || {}).p_cible_libelle]); return { data: null, error: null }; } };
    sessionUtilisateur = { id: 'admin', email: ADMIN_EMAIL };
    detecterSchemaAliments = async () => ({ vide: false, nom: 'nom', codeBarre: 'code_barre', cle: 'id', kcal: 'kcal', prot: 'prot', gluc: 'gluc', lip: 'lip' });
    const questions = [];
    confirmer = async texte => { questions.push(texte); return true; };
    const lire = () => ({
      etat: document.getElementById('doublons-etat').textContent,
      bouton: (document.querySelector('#doublons-rapport .doublons-fusion') || {}).textContent || '',
      familles: [...document.querySelectorAll('#doublons-rapport .doublons-famille')].map(d => [d.querySelector('summary').textContent,
        [...d.querySelectorAll('.doublons-carte')].map(c => [...c.querySelectorAll('.doublons-ligne')].map(l => l.querySelector('b').textContent + (l.classList.contains('gardee') ? '*' : '')).join(' | '))])
    });
    const attendre = () => new Promise(ok => setTimeout(ok, 30));
    await ouvrirDoublonsAliments();
    const avant = lire();
    const ouverte = document.getElementById('feuille-doublons-aliments').classList.contains('show');
    await fusionnerDoublonsSurs();
    const apres = lire();
    // Retirer à la main : des aliments partagés, puis des lignes de la base.
    const retirer = nom => [...document.querySelectorAll('#doublons-rapport .doublons-ligne')].find(l => l.querySelector('b').textContent === nom).querySelector('button');
    retirer('Galettes').click(); await attendre();
    retirer('banane').click(); await attendre();
    const ligneRiz = () => [...document.querySelectorAll('#doublons-rapport .doublons-ligne:not(.gardee)')].find(l => /350 kcal/.test(l.textContent));
    // La base refuse sans erreur : la ligne reste, l'admin est prévenu.
    refuser = true;
    ligneRiz().querySelector('button').click(); await attendre();
    const refusee = lire();
    refuser = false;
    ligneRiz().querySelector('button').click(); await attendre();
    retirer('Poulet blanc').click(); await attendre();
    const fin = lire();
    // Sans compte admin, rien n'est lu.
    sessionUtilisateur = { id: 'u1', email: 'quelqu.un@example.com' };
    await ouvrirDoublonsAliments();
    const refus = document.getElementById('doublons-etat').textContent;
    return { avant, ouverte, apres, questions, refusee, fin, ecrits, journal, refus,
      restantsBase: db[T].map(a => a.id).join(','), retires: db.aliments_partages.filter(a => a.supprime).map(a => a.id + ':' + (a.supprime_par || '').split(' ')[0]).sort() };
  });
  assert.equal(r.ouverte, true);
  assert.equal(r.avant.etat, '6 aliments dans la base, 8 aliments partagés. 7 familles de doublons, 7 lignes en trop.');
  assert.equal(r.avant.bouton, 'Fusionner les doublons aux mêmes valeurs (3 lignes retirées)');
  assert.deepEqual(r.avant.familles, [
    ['Même nom ou même code-barres, mêmes valeurs — 3 familles, 3 en trop', ['Pomme* | pomme', 'Banane* | banane', 'Skyr* | Skyr nature']],
    ['Même nom ou même code-barres, valeurs différentes : à vérifier — 1 famille, 1 en trop', ['Riz basmati cuit* | Riz basmati cuit']],
    ['Noms proches, mêmes valeurs — 2 familles, 2 en trop', ['Blanc de poulet* | Poulet blanc', 'Pomme* | Pommes']],
    ['Noms proches, valeurs différentes : à vérifier — 1 famille, 1 en trop', ['Galette* | Galettes']]
  ]);
  // Un seul toucher : les aliments partagés en double sont retirés (récupérables). Restent à la main :
  // « Poulet blanc » (base d'aliments, nom seulement proche) et « banane » (son propre code-barres).
  assert.equal(r.questions[0], 'Retirer 3 doublons aux mêmes valeurs (un aliment de chaque famille est gardé) ?\n\n3 aliments partagés retirés (récupérables).\nLes repas déjà notés ne changent pas.');
  assert.deepEqual(r.ecrits[0], ['maj', 'aliments_partages', 'A,B,D']);
  assert.equal(r.apres.bouton, '');
  assert.equal(r.apres.etat, '6 aliments dans la base, 5 aliments partagés. 4 familles de doublons, 4 lignes en trop.');
  assert.deepEqual(r.apres.familles.map(f => f[1]), [['Banane* | banane'], ['Riz basmati cuit* | Riz basmati cuit'], ['Blanc de poulet* | Poulet blanc'], ['Galette* | Galettes']]);
  // À la main : la perte du code-barres est annoncée avant de confirmer.
  assert.equal(r.questions[1], 'Retirer « Galettes » ?\n\n1 aliment partagé retiré (récupérable).\nLes repas déjà notés ne changent pas.');
  assert.equal(r.questions[2], 'Retirer « banane » ?\n\n1 aliment partagé retiré (récupérable).\nSon code-barres (777) ne sera plus reconnu au scan.\nLes repas déjà notés ne changent pas.');
  assert.equal(r.questions[3], 'Retirer « Riz basmati cuit » ?\n\n1 ligne effacée de la base d’aliments.\nLes repas déjà notés ne changent pas.');
  assert.deepEqual(r.ecrits.slice(1), [['maj', 'aliments_partages', 'G'], ['maj', 'aliments_partages', 'K'], ['efface', 'base', ''], ['efface', 'base', '4'], ['efface', 'base', '2']]);
  assert.equal(r.refusee.etat, '1 ligne non retirée : la base a refusé la modification (droits d’administration).');
  assert.deepEqual(r.refusee.familles.map(f => f[1]), [['Riz basmati cuit* | Riz basmati cuit'], ['Blanc de poulet* | Poulet blanc']]);
  assert.equal(r.fin.etat, '4 aliments dans la base, 3 aliments partagés. Aucun doublon.');
  assert.deepEqual(r.fin.familles, []);
  assert.equal(r.questions.length, 6);
  assert.equal(r.restantsBase, '1,3,5,6');
  assert.deepEqual(r.retires, ['A:doublon', 'B:doublon', 'D:doublon', 'G:doublon', 'K:doublon', 'Z:']);
  assert.deepEqual(r.journal.filter(j => j[1] === 'aliments_fusionnes').map(j => j[2]), ['3 doublons retirés', '1 doublon retiré', '1 doublon retiré', '1 doublon retiré', '1 doublon retiré']);
  assert.equal(r.refus, "Réservé à l'administrateur connecté.");
}));

test('Recherche : un même aliment sous un autre nom (mots inversés, pluriel, « de ») ne s’affiche qu’une fois', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const n = (kcal, p, c, f) => ({ 'energy-kcal_100g': kcal, proteins_100g: p, carbohydrates_100g: c, fat_100g: f });
    chercherAlimentsSupabase = async () => ({ aliments: [
      { name: 'Poulet blanc', source: 'ciqual', nutriments: n(121, 23.2, 0, 2.4) },
      { name: 'Blanc de poulet', source: 'ciqual', nutriments: n(120, 23, 0, 2.5) },       // même aliment : masqué
      { name: 'Blancs de poulet panés', source: 'ciqual', nutriments: n(230, 15, 18, 11) },
      { name: 'Poulets blancs', source: 'ciqual', nutriments: n(165, 31, 0, 3.6) }          // nom proche, autres valeurs : gardé
    ] });
    chercherAlimentsPartages = async () => [{ nom: 'Poulet, blanc', kcal100: 122, p100: 23, c100: 0, f100: 2.5, valide: true }];
    chercherUSDA = async () => [{ nom: 'Chicken breast', kcal100: 120, p100: 22.5, c100: 0, f100: 2.6, source: 'usda' }];
    const res = await rechercherTousAliments('poulet');
    return res.suite.map(a => a.name);
  });
  assert.deepEqual(r, ['Poulet, blanc', 'Blancs de poulet panés', 'Poulets blancs', 'Chicken breast']);
}));

test('Repas du jour refait : anneaux, semaine, série de jours, coach', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const t = todayStr();
    [-2, -1, 0].forEach(k => { const d = shiftDate(t, k); getDay(d).meals[MEALS[0]].push({ name: 'Skyr', grams: 150, kcal: 600, p: 20, c: 60, f: 10 }); saveData(d); });
    allerA('repas'); renderApp();
    const cible = computeTargets(getDay(t), t).target;
    const a = document.getElementById('anneau-kcal'), tour = 2 * Math.PI * 72;
    const part = 1 - parseFloat(a.style.strokeDashoffset) / tour;
    const res = { part: Math.round(part * 100), attendu: Math.round(600 / cible * 100), trop: a.getAttribute('stroke'),
      jours: document.querySelectorAll('#semaine-jours .semaine-jour:not(.futur)').length, actif: document.querySelector('#semaine-jours .semaine-jour.actif b').textContent,
      dernier: [...document.querySelectorAll('#semaine-jours .semaine-jour:not(.futur)')].pop().dataset.date === t,
      futurs: [...document.querySelectorAll('#semaine-jours .semaine-jour.futur')].map(b => [b.dataset.date > t, b.disabled, b.getAttribute('aria-hidden')].join()),
      // Dernier jour : le dimanche de la semaine, ou aujourd'hui + 3 si c'est plus tard.
      dernierFutur: [...document.querySelectorAll('#semaine-jours .semaine-jour')].pop().dataset.date === [shiftDate(t, (7 - new Date(t + 'T12:00:00').getDay()) % 7), shiftDate(t, 3)].sort().pop(),
      serie: document.getElementById('serie-jours').textContent.trim(), coach: document.getElementById('coach-jour').textContent };
    // Dépassement : l'anneau passe à l'orange-rouge.
    getDay(t).meals[MEALS[1]].push({ name: 'Pizza', grams: 600, kcal: cible, p: 60, c: 200, f: 80 }); saveData(t); renderApp();
    res.tropApres = a.getAttribute('stroke'); res.libelle = document.getElementById('reste-libelle').textContent;
    return res;
  });
  assert.equal(r.part, r.attendu);
  assert.equal(r.trop, 'url(#grad-kcal)');
  // Roulette : 180 jours d'historique jusqu'à aujourd'hui, aujourd'hui au centre ; les jours
  // à venir de la semaine (3 au moins) suivent, grisés et inactifs, jusqu'au dimanche (au-delà s'il en manque).
  assert.equal(r.jours, 181);
  assert.equal(r.dernier, true);
  assert.ok(r.futurs.length >= 3 && r.futurs.length <= 9, String(r.futurs.length));
  assert.ok(r.futurs.every(f => f === 'true,true,true'), r.futurs.join(' '));
  assert.equal(r.dernierFutur, true);
  assert.equal(r.actif, String(new Date().getDate()));
  assert.equal(r.serie, '3');
  assert.match(r.coach, /Coach du jour/);
  assert.equal(r.tropApres, 'url(#grad-kcal-trop)');
  assert.equal(r.libelle, 'Dépassement');
  // Toucher hier : la roulette tourne jusqu'à hier, qui devient le jour affiché.
  await page.click(`#semaine-jours .semaine-jour[data-date="${await page.evaluate(() => shiftDate(todayStr(), -1))}"]`);
  await page.waitForFunction(() => currentDate === shiftDate(todayStr(), -1), null, { timeout: 3000 });
  assert.equal(await page.evaluate(() => document.querySelector('#semaine-jours .semaine-jour.actif').dataset.date), await page.evaluate(() => currentDate));
  // Faire défiler de 5 jours vers le passé : le jour qui s'arrête au centre s'affiche.
  await page.evaluate(() => { const c = document.getElementById('semaine-jours'); rouletteGeste = true; c.scrollLeft -= c.getBoundingClientRect().width / 7 * 5; });
  await page.waitForFunction(() => currentDate === shiftDate(todayStr(), -6), null, { timeout: 3000 });
  // « Aujourd'hui » ramène la roulette au bout.
  await page.click('#semaine-aujourdhui');
  await page.waitForFunction(() => currentDate === todayStr(), null, { timeout: 3000 });
}));

test("Coach du jour : suit l'eau bue, l'heure qui passe et le nouveau jour, sans recharger", () => avecAppli({}, async ({ page }) => {
  const etat = () => page.evaluate(() => ({ coach: document.querySelector('#coach-jour p').textContent, salut: document.getElementById('salut-nom').textContent, jour: currentDate }));
  // 17 h, la journée presque complète mais presque rien bu : le coach demande de boire.
  await page.clock.setFixedTime(new Date('2026-10-27T17:00:00'));
  await page.evaluate(() => {
    currentDate = todayStr();
    const day = getDay(currentDate), t = computeTargets(day, currentDate);
    day.meals[MEALS[1]].push({ name: 'Repas', grams: 100, kcal: t.target * 0.95, p: t.protein, c: t.carbs, f: t.fat });
    day.eauMl = 250; saveData(currentDate);
    allerA('repas'); renderApp();
  });
  assert.match((await etat()).coach, /Pense à boire/);
  // Boire : le conseil change aussitôt (avant, il fallait rouvrir l'appli).
  await page.evaluate(() => ajouterEau(3000));
  assert.match((await etat()).coach, /Objectif presque atteint/);
  // 19 h, l'appli restée ouverte : la minuterie de chaque minute voit l'heure changer.
  await page.clock.setFixedTime(new Date('2026-10-27T19:00:00'));
  await page.evaluate(() => suivreHeureCoach());
  assert.match((await etat()).salut, /^Bonsoir/);
  // Le lendemain matin, retour dans l'appli : elle passe au nouveau jour, conseil du matin.
  await page.clock.setFixedTime(new Date('2026-10-28T08:00:00'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const matin = await etat();
  assert.equal(matin.jour, '2026-10-28');
  assert.match(matin.coach, /Aujourd'hui\s:\s[\d\s]+\skcal/);
  assert.match(matin.salut, /^Bonjour/);
  // Toujours rien de noté à 11 h 30 : le conseil suit l'heure.
  await page.clock.setFixedTime(new Date('2026-10-28T11:30:00'));
  await page.evaluate(() => suivreHeureCoach());
  assert.match((await etat()).coach, /Rien de noté/);
}));

test('Coach du jour : sans recette qui convienne, une idée de protéines différente chaque jour, pour le repas à venir, et pas avant d\'être en retard', () => avecAppli({}, async ({ page }) => {
  // Trois semaines de blanc de poulet presque tous les soirs, du skyr le matin, et une fois du thon, des œufs, des crevettes.
  // Aucune recette disponible : le coach propose des aliments.
  await page.clock.setFixedTime(new Date('2026-10-27T08:00:00'));
  await page.evaluate(() => {
    recettesAskesisCache = [];
    for (let k = 1; k <= 20; k++) {
      const d = shiftDate(todayStr(), -k), j = getDay(d);
      j.meals.dinner.push({ name: 'Blanc de poulet', grams: 150, kcal: 165, p: 35, c: 0, f: 3 });
      j.meals.breakfast.push({ name: 'Skyr', grams: 150, kcal: 90, p: 15, c: 6, f: 0 });
      if (k === 3) j.meals.lunch.push({ name: 'Thon au naturel', grams: 100, kcal: 110, p: 26, c: 0, f: 1 });
      if (k === 5) j.meals.breakfast.push({ name: 'Oeufs brouillés', grams: 120, kcal: 180, p: 14, c: 1, f: 13 });
      if (k === 8) j.meals.dinner.push({ name: 'Crevettes', grams: 150, kcal: 150, p: 32, c: 0, f: 2 });
      saveData(d);
    }
    invaliderHistorique();
  });
  // Le coach à une date et une heure données, avec les repas de ce jour-là ([repas, aliment] ou une part des protéines visées).
  const coach = async (quand, repas) => {
    await page.clock.setFixedTime(new Date(quand));
    return page.evaluate(repas => {
      currentDate = todayStr();
      const day = getDay(currentDate), cible = computeTargets(day, currentDate).protein;
      MEALS.forEach(m => { day.meals[m] = []; });
      repas.forEach(([m, it]) => day.meals[m].push(Object.assign({}, it, it.partP != null ? { p: Math.round(cible * it.partP) } : {})));
      saveData(currentDate);
      allerA('repas'); renderApp();
      return document.querySelector('#coach-jour p').textContent;
    }, repas);
  };
  const pates = ['lunch', { name: 'Pâtes bolognaise', grams: 350, kcal: 600, p: 20, c: 90, f: 15 }];
  const soirs = [];
  for (const d of ['2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31']) soirs.push(await coach(d + 'T19:00:00', [pates]));
  soirs.forEach(m => assert.match(m, /^Il te manque \d+\sg de protéines, il te reste [\d\s]+\skcal\. Pour ce soir\s:\s.+ \((.+,\s)?\+\d+\sg\)/, m));
  assert.ok(soirs.every(m => !/\(\S*[ ]/.test(m.split(/Pour ce soir\s:\s/)[1].replace(/\) et /g, ')'))), 'parenthèses insécables');
  const idees = soirs.map(m => m.split(/Pour ce soir\s:\s/)[1].split(').')[0].split(' et ').map(x => x.split(' (')[0]));
  const premieres = idees.map(i => i[0]);
  // Cinq familles possibles le soir (ton poulet, poisson, œufs, crevettes, légumineuses) : une par soir.
  assert.equal(new Set(premieres).size, 5, 'une idée différente chaque soir : ' + premieres.join(' | '));
  // Et l'idée en plus d'un soir n'est pas la première du lendemain.
  idees.slice(1).forEach((i, n) => assert.ok(!idees[n].includes(i[0]), 'deux soirs de suite : ' + idees.map(x => x.join(' + ')).join(' | ')));
  assert.ok(idees.flat().includes('Blanc de poulet'), 'ton blanc de poulet reste dans le lot : ' + idees.map(x => x.join(' + ')).join(' | '));
  assert.ok(soirs.every(m => !/Skyr|whey/.test(m)), 'pas d\'idée de petit-déjeuner le soir');
  // Du thon déjà mangé à midi : pas de poisson ce soir.
  const apresThon = await coach('2026-11-02T19:00:00', [['lunch', { name: 'Thon au naturel', grams: 140, kcal: 160, p: 36, c: 0, f: 1 }]]);
  assert.match(apresThon, /Pour ce soir\s:\s/);
  assert.doesNotMatch(apresThon, /Thon/);
  // Midi, la moitié des protéines déjà prises au petit-déjeuner : dans le rythme, pas de reproche.
  assert.match(await coach('2026-11-01T12:00:00', [['breakfast', { name: 'Omelette', grams: 300, kcal: 500, partP: 0.5, c: 5, f: 30 }]]), /^Bon rythme\s:\s\d+\sg de protéines déjà\./);
  // Midi avec presque rien : une idée pour midi ; déjà déjeuné à 13 h : une idée pour la collation.
  assert.match(await coach('2026-11-01T12:00:00', [['breakfast', { name: 'Croissant', grams: 60, kcal: 250, p: 5, c: 28, f: 13 }]]), /Pour midi\s:\s/);
  assert.match(await coach('2026-11-01T13:00:00', [pates]), /Pour la collation\s:\s/);
  // Du poulet noté une fois en collation ne devient pas une idée de collation.
  const collation = await page.evaluate(() => {
    const d = shiftDate(todayStr(), -2); getDay(d).meals.snack.push({ name: 'Blanc de poulet', grams: 150, kcal: 165, p: 35, c: 0, f: 3 }); saveData(d); invaliderHistorique();
    return ideesProteines({ meals: {} }, 'snack', 1500, 100).map(i => i.nom);
  });
  assert.ok(!collation.includes('Blanc de poulet'), collation.join(' | '));
  // Jamais de whey proposé à qui n'en a jamais noté ; les lentilles, si.
  assert.doesNotMatch(await coach('2026-11-01T16:00:00', [pates]), /whey/);
  const neuf = await page.evaluate(() => { appData = {}; invaliderHistorique(); return ideesProteines({ meals: {} }, 'dinner', 1500, 100).map(i => i.nom); });
  assert.deepEqual(neuf, ['Lentilles'], 'compte neuf : ni viande, ni poisson, ni fruits de mer');
}));

test('Coach du jour : une analyse complète (programme, séance et record, récupération, reprise, poids, eau), ses actions et son écriture', () => avecAppli({}, async ({ page }) => {
  // Les constats du coach : [clé, texte sans balises, action].
  const analyse = () => page.evaluate(() => {
    currentDate = todayStr();
    const d = getDay(currentDate);
    return analyseCoach(d, sumMeals(d), computeTargets(d, currentDate)).map(c => [c.cle, c.texte.replace(/<[^>]+>/g, ''), c.action ? c.action.libelle : null]);
  });
  const constat = (liste, cle) => (liste.find(c => c[0] === cle) || [])[1] || '';
  const le = async (quand, prep) => { await page.clock.setFixedTime(new Date(quand)); if (prep) await page.evaluate(prep); return analyse(); };
  await page.evaluate(() => {
    const exos = toutesLesExercices();
    window.__pecs = exos.filter(e => e.groupe === 'pectoraux').slice(0, 2);
    window.__quads = exos.filter(e => e.groupe === 'quadriceps').slice(0, 2);
    // D'autres exercices de quadriceps que ceux de « Bas » : une vraie séance libre, pas le programme.
    window.__quadsLibres = exos.filter(e => e.groupe === 'quadriceps').slice(2, 4);
    const prog = (id, nom, liste) => ({ id, nom, maj: Date.now(), exercices: liste.map(e => ({ exerciceId: e.id, nom: e.nom, series: [{ poids: 40, reps: 10 }, { poids: 40, reps: 10 }, { poids: 40, reps: 10 }] })) });
    musculationProgrammes.push(prog('pa', 'Haut', window.__pecs), prog('pb', 'Bas', window.__quads));
    window.__seance = (date, programmeId, exos, poids) => {
      musculationHistorique.push({ id: 'h' + date + programmeId, programmeId, programmeNom: programmeId, date, debut: Date.now() - 3e6, fin: Date.now(), dureeMin: 48, maj: Date.now(),
        exercices: exos.map(e => ({ exerciceId: e.id, nom: e.nom, series: [0, 1, 2].map(() => ({ poids, reps: 8, fait: true })) })) });
      sauvegarderHistorique();
    };
  });

  // Mercredi 8 h, rien de noté, jamais pesé : le plan du jour, la séance « Haut » ; la pesée dans l'analyse.
  const matin = await le('2026-11-04T08:00:00');
  assert.equal(matin[0][0], 'vide');
  assert.match(matin[0][1], /Aujourd'hui\s:\s[\d\s]+\skcal dont \d+\sg de protéines, et ta séance Haut \(pectoraux/);
  assert.match(matin[0][1], /Petit-déjeuner protéiné\s:\s.+ \(1\sportion,\s\d+\skcal,\s\+\d+\sg\)\.$/);
  assert.equal(matin[0][2], 'Voir la recette');
  assert.match(constat(matin, 'seance'), /^Ta prochaine séance\s:\sHaut/);
  assert.match(constat(matin, 'pesee'), /Pèse-toi un matin, à jeun/);
  // La carte : le constat principal, son action, et l'analyse complète repliée puis dépliée.
  const carte = await page.evaluate(() => {
    allerA('repas'); renderApp();
    const c = document.getElementById('coach-jour');
    const avant = [c.querySelector('.coach-analyse').hidden, c.querySelector('.coach-plus').getAttribute('aria-expanded')];
    c.querySelector('.coach-plus').click();
    return { texte: c.querySelector('p').textContent, action: c.querySelector('.coach-actions button').textContent, avant,
      apres: [c.querySelector('.coach-analyse').hidden, c.querySelector('.coach-plus').getAttribute('aria-expanded'), c.querySelector('.coach-plus').textContent],
      points: c.querySelectorAll('.coach-analyse li').length };
  });
  assert.equal(carte.texte, matin[0][1]);
  assert.equal(carte.action, 'Voir la recette');
  assert.deepEqual(carte.avant, [true, 'false']);
  assert.deepEqual(carte.apres.slice(0, 2), [false, 'true']);
  assert.match(carte.apres[2], /^Masquer l'analyse/);
  assert.equal(carte.points, matin.length - 1);
  await page.evaluate(() => basculerAnalyseCoach());

  // Le soir, séance « Haut » faite avec un record (60 kg contre 50 la semaine d'avant), journée bien remplie.
  const soir = await le('2026-11-04T18:00:00', () => {
    window.__seance('2026-10-28', 'pa', window.__pecs, 50);
    window.__seance('2026-11-04', 'pa', window.__pecs, 60);
    const j = getDay(todayStr()), t = computeTargets(j, todayStr());
    j.meals.lunch = [{ name: 'Repas', grams: 500, kcal: Math.round(t.target * 0.6), p: t.protein, c: 100, f: 20 }];
    j.eauMl = quotaEauSuggere(todayStr()); saveData(todayStr());
  });
  assert.equal(soir[0][0], 'seance-faite');
  assert.match(soir[0][1], /^(Belle séance|Bien joué|Séance validée)\s:\s6 séries en 48\smin \(pectoraux/);
  assert.match(soir[0][1], /Nouveau record\s:\s.+ \(60\skg × 8\)/);

  // Jeudi 10 h : la veille, une séance libre a chargé les quadriceps ; la prochaine du programme (« Bas ») attendra.
  const jeudi = await le('2026-11-05T10:00:00', () => {
    window.__seance('2026-11-04', 'libre', window.__quadsLibres, 80);
    const j = getDay(todayStr()), t = computeTargets(j, todayStr());
    j.meals.breakfast = [{ name: 'Omelette', grams: 300, kcal: 500, p: Math.round(t.protein * 0.4), c: 5, f: 30 }]; saveData(todayStr());
  });
  assert.equal(jeudi[0][0], 'recuperation');
  assert.match(jeudi[0][1], /^Tes quadriceps ont beaucoup travaillé hier\. Si tu les sens encore, ta séance Bas peut attendre demain/);
  assert.equal(jeudi[0][2], 'Voir la séance Bas');

  // Une semaine plus tard, plus rien depuis : la reprise. Pesées en baisse de 0,5 kg par semaine, objectif 80 kg.
  const reprise = await le('2026-11-12T10:00:00', () => {
    for (let k = 35; k >= 1; k--) { const d = shiftDate(todayStr(), -k); getDay(d).weight = Math.round((85 - (35 - k) * 0.5 / 7) * 10) / 10; saveData(d); }
    userProfile.poidsVise = 80;
    [-2, -1].forEach(k => { const d = shiftDate(todayStr(), k); getDay(d).eauMl = 2000; saveData(d); });
    const j = getDay(todayStr()), t = computeTargets(j, todayStr());
    j.meals.breakfast = [{ name: 'Omelette', grams: 300, kcal: 500, p: Math.round(t.protein * 0.4), c: 5, f: 30 }]; saveData(todayStr());
  });
  assert.equal(reprise[0][0], 'reprise');
  assert.match(reprise[0][1], /^Ça fait 8 jours sans séance\..+ta prochaine, c'est Bas\./);
  assert.match(constat(reprise, 'poids'), /^Tu perds 0,5\skg par semaine.+À ce rythme, 80\skg vers le \d+ \S+\./);
  assert.equal(constat(reprise, 'pesee'), '', 'pesé hier : pas de rappel');
  // Typographie française : jamais une espace sécable avant « : ; ! ? » (un deux-points ne commence jamais une ligne).
  [...matin, ...soir, ...jeudi, ...reprise].forEach(c => assert.doesNotMatch(c[1], / [:;!?]/, c[1]));
  // Midi : qui note son eau d'habitude est relancé au rythme de la journée ; le bouton ajoute 250 ml.
  const midi = await le('2026-11-12T12:00:00');
  assert.match(constat(midi, 'eau'), /^Pense à boire\s:\s0\sL sur/);
  const eau = await page.evaluate(() => {
    allerA('repas'); renderApp();
    [...document.querySelectorAll('#coach-jour .coach-action')].find(b => b.textContent === '+250 ml d\'eau').click();
    return getDay(todayStr()).eauMl;
  });
  assert.equal(eau, 250);

  // Données piégées : un nom de programme reste du texte.
  await page.evaluate(() => { musculationProgrammes.find(p => p.id === 'pb').nom = '<img src=x onerror="window.__xss=1">'; allerA('repas'); renderApp(); });
  assert.deepEqual(await page.evaluate(() => [document.querySelectorAll('#coach-jour img').length, window.__xss || null]), [0, null]);

  // Sans mouvement réduit : trois points, puis le message s'écrit mot à mot ; un redessin pendant l'écriture ne la coupe pas.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.clock.setFixedTime(new Date('2026-11-12T19:00:00'));
  const ecrit = await page.evaluate(async () => {
    const j = getDay(todayStr());
    j.meals.lunch = [{ name: 'Pâtes', grams: 300, kcal: 600, p: 15, c: 110, f: 8 }]; saveData(todayStr());
    renderApp();
    const p = () => document.querySelector('#coach-jour .coach-texte');
    const pense = !!p().querySelector('.coach-pense');
    renderApp();
    const toujours = !!p().querySelector('.coach-pense');
    await new Promise(ok => setTimeout(ok, 1200));
    const mots = p().querySelectorAll('.cm').length;
    // L'écriture finie, plus aucun mot animé : rien ne peut rester flou ou à moitié affiché.
    await new Promise(ok => setTimeout(ok, 1600));
    return { pense, toujours, mots, apres: p().querySelectorAll('.cm').length, texte: p().textContent };
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(ecrit.pense, true);
  assert.equal(ecrit.toujours, true, 'le redessin garde l\'écriture en cours');
  assert.ok(ecrit.mots > 5, String(ecrit.mots));
  assert.equal(ecrit.apres, 0, 'texte simple une fois écrit');
  assert.match(ecrit.texte, /^Il te manque/);
}));

test('Séances prévues : la séance du soir comptée dès le matin, remplacée par la vraie, jamais un jour passé, un jour de repos ou une pause', () => avecAppli({}, async ({ page }) => {
  // Six semaines de séances le lundi, le mercredi et le vendredi vers 19 h, en tournant entre trois programmes.
  await page.clock.setFixedTime(new Date('2026-11-04T09:00:00'));
  await page.evaluate(() => {
    const exos = toutesLesExercices().slice(0, 5);
    const prog = (id, nom, n) => ({ id, nom, maj: Date.now(), exercices: exos.slice(0, n).map(e => ({ exerciceId: e.id, nom: e.nom, series: [0, 1, 2, 3].map(() => ({ poids: 40, reps: 10 })) })) });
    musculationProgrammes.push(prog('pa', 'Push', 5), prog('pb', 'Pull', 4), prog('pc', 'Jambes', 3));
    const auj = todayStr();
    let k = 0;
    for (let d = shiftDate(auj, -42); d < auj; d = shiftDate(d, 1)) {
      if (![1, 3, 5].includes(dateLocale(d).getDay())) continue;
      const p = musculationProgrammes[k++ % 3], debut = new Date(d + 'T19:05:00').getTime();
      musculationHistorique.unshift({ id: 'h' + k, programmeId: p.id, programmeNom: p.nom, date: d, debut, fin: debut + 3600e3, dureeMin: 60, maj: debut,
        exercices: p.exercices.map(e => ({ exerciceId: e.exerciceId, nom: e.nom, series: e.series.map(() => ({ poids: 40, reps: 10, fait: true })) })) });
      getDay(d).workouts.push({ type: 'musculation', time: 60, seriesFaites: p.exercices.length * 4, source: 'seance', nom: p.nom });
    }
    sauvegarderHistorique(); saveData();
  });
  // L'état du jour : la séance prévue, l'objectif avec et sans elle, la ligne sous « Il te reste », le coach.
  const etat = () => page.evaluate(() => {
    currentDate = todayStr(); allerA('repas'); renderApp();
    const j = getDay(currentDate), t = computeTargets(j, currentDate);
    const sauve = userProfile.seancesPrevues;
    userProfile.seancesPrevues = { mode: 'off' };
    const sans = computeTargets(j, currentDate).target;
    userProfile.seancesPrevues = sauve;
    const c = analyseCoach(j, sumMeals(j), t).map(x => [x.cle, x.texte.replace(/<[^>]+>/g, '')]);
    const heros = document.getElementById('seance-prevue-heros');
    const s = t.seancePrevue;
    return { prevue: s ? { nom: s.nom, kcal: s.kcal, series: s.series, moment: momentSeance(s), heure: heureSeanceTexte(s.heure) } : null, target: t.target, sans, prevueObjectif: t.prevueObjectif,
      attendu: programmeSuggere().p.nom, heros: heros.classList.contains('hidden') ? null : heros.textContent, coach: c,
      a_venir: prochainesSeances(7).map(x => [x.date, x.nom]) };
  });
  const constat = (e, cle) => (e.coach.find(c => c[0] === cle) || [])[1] || '';

  // Mercredi 9 h : la séance de ce soir est déjà dans l'objectif, avec la même formule que la vraie séance.
  const mer = await etat();
  assert.ok(mer.prevue, 'une séance prévue ce mercredi');
  assert.equal(mer.prevue.nom, mer.attendu, 'le programme qui suit dans la liste');
  assert.equal(mer.prevue.moment, 'ce soir');
  assert.equal(mer.prevue.heure, 'vers 19\u00a0h');
  const formule = await page.evaluate(s => { const p = dernierPoidsConnu(todayStr()); return Math.round(kcalSeance('musculation', 60, p, s, null, { bmr: metabolismeDeBase(p, todayStr()) })); }, mer.prevue.series);
  assert.equal(mer.prevue.kcal, formule);
  assert.ok(mer.prevue.kcal > 0);
  assert.equal(mer.target, mer.sans + mer.prevueObjectif, 'l\'objectif monte de la séance prévue');
  assert.match(mer.heros, /^dont\s\d+\skcal · séance\sce\ssoir$/, 'compris dans l\'objectif : « dont », pas « + »');
  assert.match(constat(mer, 'seance'), new RegExp(`^Ce soir, ta séance ${mer.prevue.nom} \\(.+\\)\\s:\\s\\+${mer.prevueObjectif}\\skcal déjà dans ton objectif\\.`));
  assert.equal(constat(mer, 'seance-pas-faite'), '', 'le matin, pas de rappel');

  // En sèche avec peu de pas, l'objectif est relevé au métabolisme de base : la séance
  // prévue n'ajoute que ce qui dépasse ce plancher, jamais un chiffre faux.
  const plancher = await page.evaluate(() => {
    const j = getDay(todayStr()), avant = { goal: j.goal, steps: j.steps };
    j.goal = 'seche'; j.steps = 100;
    const t = computeTargets(j, todayStr());
    // « Mes séances prévues » (Profil) dit pourquoi l'objectif monte moins que la dépense.
    renderSeancesPrevues();
    const note = document.querySelector('#bloc-seances-prevues .sp-ligne--jour + .sp-note').textContent;
    const sauve = userProfile.seancesPrevues;
    userProfile.seancesPrevues = { mode: 'off' };
    const sans = computeTargets(j, todayStr());
    userProfile.seancesPrevues = sauve;
    if (avant.goal === undefined) delete j.goal; else j.goal = avant.goal;
    j.steps = avant.steps;
    return { target: t.target, sans: sans.target, sansPlancher: sans.sousPlancher, ajout: t.prevueObjectif, moins20: Math.round(t.prevueKcal * 0.8), depense: t.prevueKcal, bmr: t.bmr, note };
  });
  assert.equal(plancher.sansPlancher, true, 'sans la séance, la sèche passait sous le métabolisme de base');
  assert.equal(plancher.target, plancher.sans + plancher.ajout);
  assert.ok(plancher.ajout >= 0 && plancher.ajout < plancher.moins20, 'moins que la dépense −20 % : le plancher relevait déjà l\'objectif');
  const nb = n => n.toLocaleString('fr-FR');
  assert.ok(plancher.note.startsWith(plancher.ajout > 0 ? `Objectif +${nb(plancher.ajout)}\u00a0kcal seulement :` : 'Objectif inchangé'), plancher.note);
  assert.ok(plancher.note.includes(`il ne descend jamais sous ton métabolisme de base (${nb(plancher.bmr)}\u00a0kcal)`), plancher.note);
  // Les suivantes dans l'ordre des programmes : vendredi puis lundi.
  assert.deepEqual(mer.a_venir.map(x => x[0]), ['2026-11-04', '2026-11-06', '2026-11-09']);
  const ordre = await page.evaluate(() => musculationProgrammes.map(p => p.nom));
  const i = ordre.indexOf(mer.prevue.nom);
  assert.deepEqual(mer.a_venir.map(x => x[1]), [0, 1, 2].map(k => ordre[(i + k) % 3]));

  // « Mes séances prévues », dans Profil (plus dans Ta journée, ouverte depuis Repas) : la séance du jour,
  // les suivantes, les jours repérés ; « Pas de séance aujourd'hui » la retire.
  const journee = await page.evaluate(() => {
    allerA('reglages'); renderApp();
    const b = document.getElementById('bloc-seances-prevues');
    const res = { ou: [!!b.closest('#ecran-reglages'), !!document.querySelector('#depense-modal #bloc-seances-prevues'), b.getBoundingClientRect().height > 0],
      cache: b.classList.contains('hidden'), lignes: [...b.querySelectorAll('.sp-ligne')].map(l => l.querySelector('.sp-nom b').textContent + ' ' + l.querySelector('.sp-kcal').textContent),
      repere: b.querySelector('.sp-reperes').textContent, detail: document.getElementById('detail-depense').textContent };
    [...b.querySelectorAll('button')].find(x => x.textContent === "Pas de séance aujourd'hui").click();
    res.apres = { exception: userProfile.seancesPrevues.exceptions[todayStr()], prevue: !!computeTargets(getDay(todayStr()), todayStr()).seancePrevue,
      bouton: [...b.querySelectorAll('button')].map(x => x.textContent).includes("J'ai une séance aujourd'hui"), heros: document.getElementById('seance-prevue-heros').classList.contains('hidden') };
    [...b.querySelectorAll('button')].find(x => x.textContent === "J'ai une séance aujourd'hui").click();
    res.retour = { exceptions: userProfile.seancesPrevues.exceptions || null, prevue: !!computeTargets(getDay(todayStr()), todayStr()).seancePrevue };
    allerA('repas');
    return res;
  });
  assert.deepEqual(journee.ou, [true, false, true]);
  assert.equal(journee.cache, false);
  assert.equal(journee.lignes.length, 3);
  assert.match(journee.lignes[0], new RegExp(`^${mer.prevue.nom} \\+${mer.prevue.kcal}\\skcal$`));
  assert.match(journee.repere, /^Repérés sur tes 6 dernières semaines\s:\slundi \(Jambes\), mercredi \(Push\) et vendredi \(Pull\)\.$/);
  // Ta journée : le sport sur une seule ligne, la séance prévue comprise (plus de ligne « Séance prévue » à part).
  assert.match(journee.detail, new RegExp(`Séance de sport \\(${mer.prevue.nom}, prévue\\)\\+ ${mer.prevue.kcal} kcal`));
  assert.equal(journee.detail.match(/[Ss]éances? (de sport|prévue)/g).length, 1, 'une seule ligne pour le sport');
  assert.deepEqual(journee.apres, { exception: false, prevue: false, bouton: true, heros: true });
  assert.deepEqual(journee.retour, { exceptions: null, prevue: true }, 'revenir à la règle efface l\'exception');
  // Un footing le matin et la séance de muscu ce soir : toujours une seule ligne, les deux additionnées.
  const avecFooting = await page.evaluate(() => {
    const j = getDay(todayStr());
    j.workouts.push({ type: 'course', time: 30, source: 'test' });
    const t = computeTargets(j, todayStr());
    majDetailDepense(j, t);
    const ligne = [...document.querySelectorAll('#detail-depense > div')].map(r => r.textContent).filter(x => /[Ss]éances? (de sport|prévue)/.test(x));
    const attendu = '+ ' + nombreFr(t.workoutKcal + t.prevueKcal, 0) + ' kcal', footing = t.workoutKcal;
    j.workouts.pop(); renderApp();
    return { ligne, attendu, footing, nom: t.seancePrevue && t.seancePrevue.nom };
  });
  assert.ok(avecFooting.footing > 0);
  assert.deepEqual(avecFooting.ligne, [`Séances de sport (dont ${mer.prevue.nom}, prévue)${avecFooting.attendu}`]);

  // Mercredi 21 h 30, toujours pas de séance : le coach propose de la retirer d'un geste.
  await page.clock.setFixedTime(new Date('2026-11-04T21:30:00'));
  const soir = await etat();
  assert.equal(constat(soir, 'seance'), '', 'plus de « Ce soir, ta séance… » à cette heure');
  assert.match(constat(soir, 'seance-pas-faite'), new RegExp(`^Ta séance ${soir.prevue.nom} n'est pas faite\\. Si tu ne la fais pas, retire-la\\s:\\sobjectif −${soir.prevueObjectif}\\skcal\\.$`));
  const retiree = await page.evaluate(() => {
    coachAnalyseOuverte = true; renderApp();
    const b = [...document.querySelectorAll('#coach-jour button')].find(x => x.textContent === "Pas de séance aujourd'hui");
    const avant = computeTargets(getDay(todayStr()), todayStr()).target;
    b.click();
    const t = computeTargets(getDay(todayStr()), todayStr());
    const r = { bouton: !!b, prevue: t.seancePrevue, baisse: avant - t.target, rappel: analyseCoach(getDay(todayStr()), sumMeals(getDay(todayStr())), t).some(c => c.cle === 'seance-pas-faite') };
    definirSeanceDuJour(true); coachAnalyseOuverte = false;
    return r;
  });
  assert.deepEqual(retiree, { bouton: true, prevue: null, baisse: soir.prevueObjectif, rappel: false });

  // Mercredi 21 h, la séance faite : sa vraie dépense remplace l'estimation.
  await page.clock.setFixedTime(new Date('2026-11-04T21:00:00'));
  const faite = await page.evaluate(() => {
    const j = getDay(todayStr());
    j.workouts.push({ type: 'musculation', time: 70, seriesFaites: 14, source: 'seance', nom: 'Push' }); saveData(todayStr());
    allerA('repas'); renderApp();
    const t = computeTargets(j, todayStr());
    return { prevue: t.seancePrevue, workout: t.workoutKcal, heros: document.getElementById('seance-prevue-heros').classList.contains('hidden') };
  });
  assert.equal(faite.prevue, null);
  assert.ok(faite.workout > 0);
  assert.equal(faite.heros, true);

  // Un jour passé n'a jamais de séance prévue, même un lundi sans séance.
  const passe = await page.evaluate(() => {
    const d = '2026-10-26';
    getDay(d).workouts = [];
    musculationHistorique.splice(0, musculationHistorique.length, ...musculationHistorique.filter(h => h.date !== d));
    return computeTargets(getDay(d), d).seancePrevue;
  });
  assert.equal(passe, null);

  // Jeudi : jour de repos, rien de prévu ; le coach annonce la prochaine.
  await page.clock.setFixedTime(new Date('2026-11-05T12:00:00'));
  const jeu = await etat();
  assert.equal(jeu.prevue, null);
  assert.equal(jeu.target, jeu.sans);
  assert.equal(jeu.heros, null);
  assert.match(constat(jeu, 'repos'), /^Jour de repos aujourd'hui\s:\sta prochaine séance, .+, est prévue demain soir\.$/);

  // Jours choisis (le jeudi en plus) puis aucun.
  const choisis = await page.evaluate(() => {
    choisirModeSeances('jours');
    const avant = userProfile.seancesPrevues.jours.slice();
    basculerJourSeance(4);
    const r = { avant, apres: userProfile.seancesPrevues.jours.slice(), prevue: !!computeTargets(getDay(todayStr()), todayStr()).seancePrevue };
    choisirModeSeances('off');
    r.off = prochainesSeances(7).length;
    choisirModeSeances('auto');
    return r;
  });
  assert.deepEqual(choisis.avant, [1, 3, 5], 'les jours choisis partent des jours repérés');
  assert.deepEqual(choisis.apres, [1, 3, 4, 5]);
  assert.equal(choisis.prevue, true);
  assert.equal(choisis.off, 0);

  // Deux semaines sans séance : c'est une pause, on ne prévoit plus rien.
  await page.clock.setFixedTime(new Date('2026-11-20T09:00:00'));
  const pause = await page.evaluate(() => ({ jours: habitudesSeance().jours, pause: habitudesSeance().pause, prevues: prochainesSeances(7).length }));
  assert.deepEqual(pause, { jours: [], pause: true, prevues: 0 });
}));

test('Séances prévues : chaque jour son programme, appris de tes séances (séances libres et programmes recréés reconnus), et ton ordre réel plutôt que celui de ta liste', () => avecAppli({}, async ({ page }) => {
  // Un split fixe sur 6 semaines : lundi Pecs Triceps (en séance libre), mercredi Jambes, jeudi Épaules,
  // samedi matin Dos Biceps (un programme supprimé puis recréé). La liste, elle, est dans un autre ordre.
  // L'ancien calcul (le suivant dans la liste après la dernière séance reconnue, Épaules) annonçait Pecs Triceps mercredi.
  await page.clock.setFixedTime(new Date('2026-11-03T20:00:00'));
  const r = await page.evaluate(() => {
    // Des exercices de groupes distincts : aucun muscle n'est « fatigué » d'une séance à la suivante.
    const exos = toutesLesExercices(), de = (g, n) => exos.filter(e => e.groupe === g).slice(0, n);
    const prog = (id, nom, liste) => ({ id, nom, maj: Date.now(), exercices: liste.map(e => ({ exerciceId: e.id, nom: e.nom, series: [0, 1, 2].map(() => ({ poids: 40, reps: 10 })) })) });
    musculationProgrammes.push(prog('pt', 'Pecs Triceps', [...de('pectoraux', 2), ...de('triceps', 2)]), prog('db', 'Dos Biceps', [...de('dos', 2), ...de('biceps', 2)]),
      prog('jb', 'Jambes', [...de('quadriceps', 2), ...de('ischios', 2)]), prog('ep', 'Épaules', de('epaules', 4)));
    const plan = { 1: ['pt', null, 'Séance libre', 3, '19:00'], 3: ['jb', 'jb', 'Jambes', 4, '19:00'], 4: ['ep', 'ep', 'Épaules', 4, '19:00'], 6: ['db', 'ancien-db', 'Dos Biceps', 4, '10:30'] };
    const auj = todayStr();
    for (let d = shiftDate(auj, -42); d < auj; d = shiftDate(d, 1)) {
      const x = plan[dateLocale(d).getDay()];
      if (!x) continue;
      const [pid, programmeId, programmeNom, nbExos, heure] = x, p = musculationProgrammes.find(q => q.id === pid);
      const debut = new Date(d + 'T' + heure + ':00').getTime();
      musculationHistorique.unshift({ id: 'h' + d, programmeId, programmeNom, date: d, debut, fin: debut + 3600e3, dureeMin: 60, maj: debut,
        exercices: p.exercices.slice(0, nbExos).map(e => ({ exerciceId: e.exerciceId, nom: e.nom, series: e.series.map(() => ({ poids: 40, reps: 10, fait: true })) })) });
    }
    sauvegarderHistorique();
    currentDate = auj; allerA('repas'); renderApp();
    const j = getDay(auj), t = computeTargets(j, auj);
    const lundi = prochainesSeances(7).find(x => x.date === '2026-11-09');
    const note = document.querySelector('#bloc-seances-prevues .sp-reperes').textContent;
    allerA('seance'); choisirModeSeance('muscu');
    const carte = document.querySelector('#vitrine-muscu .sdj');
    const carteMardi = [carte.querySelector('small').textContent, carte.querySelector('h4').textContent];
    allerA('repas');
    return {
      carteMardi,
      prevues: prochainesSeances(7).map(x => [x.date, x.nom, momentSeance(x)]),
      sdj: programmeSuggere().p.nom,
      repos: (analyseCoach(j, sumMeals(j), t).find(c => c.cle === 'repos') || {}).texte,
      note, lundi: [lundi.origine, lundi.nbBase, lundi.series]
    };
  });
  assert.deepEqual(r.prevues, [
    ['2026-11-04', 'Jambes', 'demain soir'], ['2026-11-05', 'Épaules', 'jeudi soir'],
    ['2026-11-07', 'Dos Biceps', 'samedi matin'], ['2026-11-09', 'Pecs Triceps', 'lundi soir']]);
  assert.equal(r.sdj, 'Jambes', 'la séance du jour suit ton ordre réel : après Pecs Triceps, Jambes');
  assert.deepEqual(r.carteMardi, ['Prochaine séance · demain soir', 'Jambes'], 'un mardi de repos, pas de « Séance du jour »');
  assert.match(r.repos.replace(/<[^>]+>/g, ''), /^Jour de repos aujourd'hui\s:\sta prochaine séance, Jambes, est prévue demain soir\.$/);
  assert.match(r.note, /^Repérés sur tes 5 dernières semaines\s:\slundi \(Pecs Triceps\), mercredi \(Jambes\), jeudi \(Épaules\) et samedi \(Dos Biceps\)\.$/);
  assert.deepEqual(r.lundi, ['historique', 3, 9], 'les séances libres du lundi servent à estimer Pecs Triceps (3 exercices × 3 séries)');

  // Le programme d'un jour fixé à la main l'emporte ; « Auto » le rend aux séances.
  const fixe = await page.evaluate(() => {
    allerA('reglages'); renderApp();
    const menus = () => [...document.querySelectorAll('#bloc-seances-prevues .sp-prog')].map(l => [l.querySelector('span').textContent, l.querySelector('select').selectedOptions[0].textContent]);
    const avant = menus();
    const sel = [...document.querySelectorAll('#bloc-seances-prevues .sp-prog')].find(l => l.querySelector('span').textContent === 'Mercredi').querySelector('select');
    sel.value = 'ep'; sel.dispatchEvent(new Event('change', { bubbles: true }));
    const res = { avant, demain: prochainesSeances(7)[0].nom, carte: seanceAAfficher().p.nom, note: document.querySelector('#bloc-seances-prevues .sp-reperes').textContent, reglage: userProfile.seancesPrevues.programmes };
    choisirProgrammeJour(3, '');
    res.apres = { demain: prochainesSeances(7)[0].nom, reglage: userProfile.seancesPrevues.programmes || null };
    allerA('repas');
    return res;
  });
  assert.deepEqual(fixe.avant, [['Lundi', 'Auto · Pecs Triceps'], ['Mercredi', 'Auto · Jambes'], ['Jeudi', 'Auto · Épaules'], ['Samedi', 'Auto · Dos Biceps']]);
  assert.equal(fixe.demain, 'Épaules');
  assert.equal(fixe.carte, 'Épaules');
  assert.match(fixe.note, /mercredi \(Épaules\)/);
  assert.deepEqual(fixe.reglage, { 3: 'ep' });
  assert.deepEqual(fixe.apres, { demain: 'Jambes', reglage: null });

  // Mercredi matin : la séance du jour et la séance prévue, c'est Jambes.
  await page.clock.setFixedTime(new Date('2026-11-04T09:00:00'));
  const mer = await page.evaluate(() => {
    allerA('seance'); choisirModeSeance('muscu');
    const carte = document.querySelector('#vitrine-muscu .sdj');
    return { sdj: programmeSuggere().p.nom, prevue: computeTargets(getDay(todayStr()), todayStr()).seancePrevue.nom, carte: carte.querySelector('small').textContent };
  });
  assert.deepEqual(mer, { sdj: 'Jambes', prevue: 'Jambes', carte: 'Séance du jour' });

  // Une rotation qui ne tombe pas sur les mêmes jours (4 programmes, 3 séances par semaine) : ton ordre réel
  // (A, C, B, D) plutôt que celui de la liste (A, B, C, D).
  const rotation = await page.evaluate(() => {
    musculationProgrammes.length = 0; musculationHistorique.length = 0;
    const exos = toutesLesExercices();
    ['A', 'B', 'C', 'D'].forEach((n, k) => musculationProgrammes.push({ id: 'r' + n, nom: n, maj: Date.now(),
      exercices: exos.slice(20 + k * 3, 23 + k * 3).map(e => ({ exerciceId: e.id, nom: e.nom, series: [0, 1, 2].map(() => ({ poids: 40, reps: 10 })) })) }));
    const ordre = ['A', 'C', 'B', 'D'], auj = todayStr();
    let i = 0;
    for (let d = shiftDate(auj, -44); d < auj; d = shiftDate(d, 1)) {
      if (![1, 3, 5].includes(dateLocale(d).getDay())) continue;
      const nom = ordre[i++ % 4], p = musculationProgrammes.find(q => q.nom === nom), debut = new Date(d + 'T18:00:00').getTime();
      musculationHistorique.unshift({ id: 'r' + d, programmeId: p.id, programmeNom: p.nom, date: d, debut, fin: debut + 3600e3, dureeMin: 60, maj: debut,
        exercices: p.exercices.map(e => ({ exerciceId: e.exerciceId, nom: e.nom, series: e.series.map(() => ({ poids: 40, reps: 10, fait: true })) })) });
    }
    sauvegarderHistorique();
    return { derniere: musculationHistorique[0].programmeNom, prevues: prochainesSeances(7).map(x => x.nom) };
  });
  const ordre = ['A', 'C', 'B', 'D'], k = ordre.indexOf(rotation.derniere);
  assert.deepEqual(rotation.prevues, [1, 2, 3].map(n => ordre[(k + n) % 4]));
}));

test('Coach du jour : une recette pour le repas à venir, qui tient dans le reste du jour et suit ce que tu manges', () => avecAppli({}, async ({ page }) => {
  // Trois semaines de poulet le soir et de skyr le matin, une fois du thon et des crevettes : ni bœuf, ni porc, ni alcool.
  await page.clock.setFixedTime(new Date('2026-10-27T08:00:00'));
  await page.evaluate(() => {
    for (let k = 1; k <= 20; k++) {
      const d = shiftDate(todayStr(), -k), j = getDay(d);
      j.meals.dinner.push({ name: 'Blanc de poulet', grams: 150, kcal: 165, p: 35, c: 0, f: 3 });
      j.meals.breakfast.push({ name: 'Skyr', grams: 150, kcal: 90, p: 15, c: 6, f: 0 });
      if (k === 3) j.meals.lunch.push({ name: 'Thon au naturel', grams: 100, kcal: 110, p: 26, c: 0, f: 1 });
      if (k === 8) j.meals.dinner.push({ name: 'Crevettes', grams: 150, kcal: 150, p: 32, c: 0, f: 2 });
      saveData(d);
    }
    invaliderHistorique();
  });
  // Le coach à une date et une heure données, avec les repas de ce jour-là.
  const coach = async (quand, repas) => {
    await page.clock.setFixedTime(new Date(quand));
    return page.evaluate(repas => {
      currentDate = todayStr();
      const day = getDay(currentDate);
      MEALS.forEach(m => { day.meals[m] = []; });
      repas.forEach(([m, it]) => day.meals[m].push(Object.assign({}, it)));
      saveData(currentDate);
      allerA('repas'); renderApp();
      const b = document.querySelector('#coach-jour .coach-actions button');
      return { texte: document.querySelector('#coach-jour p').textContent, action: b ? b.textContent : null, reste: computeTargets(day, currentDate).target - sumMeals(day).kcal };
    }, repas);
  };
  // Ce que contient une recette : la famille de chaque ingrédient, « porc » en plus pour le porc.
  const familles = noms => page.evaluate(noms => noms.map(n => {
    const r = recettesAskesis().concat(recettesPerso).find(x => x.nom === n);
    return r ? { repas: r.repas || [], kcal: totauxRecettePerso(r).parPortionKcal, f: r.ingredients.map(i => (familleAliment(i.nom) || '') + (estPorc(i.nom) ? 'porc' : '')) } : null;
  }), noms);
  const recette = (texte, moment) => (texte.split(new RegExp(`Pour ${moment}\\s:\\s`))[1] || '').split(' (1\u00a0portion')[0];
  const interdites = /🥩|🦪|🥓|🍷|🍺|🍸|whey|porc/;

  const pates = ['lunch', { name: 'Pâtes bolognaise', grams: 350, kcal: 600, p: 20, c: 90, f: 15 }];
  const soirs = [];
  for (const d of ['2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31']) soirs.push(await coach(d + 'T19:00:00', [pates]));
  soirs.forEach(s => {
    assert.match(s.texte, /^Il te manque \d+\sg de protéines, il te reste [\d\s]+\skcal\. Pour ce soir\s:\s.+ \(1\u00a0portion,\u00a0[\d\s]+\u00a0kcal,\u00a0\+\d+\u00a0g\)\./, s.texte);
    assert.equal(s.action, 'Voir la recette');
  });
  const noms = soirs.map(s => recette(s.texte, 'ce soir'));
  assert.equal(new Set(noms).size, 5, 'une recette différente chaque soir : ' + noms.join(' | '));
  const details = await familles(noms);
  details.forEach((d, i) => {
    assert.ok(d, 'recette inconnue : ' + noms[i]);
    assert.ok(d.repas.includes('dinner'), noms[i]);
    assert.ok(d.kcal <= soirs[i].reste * 1.05, `${noms[i]} : ${d.kcal} kcal pour ${soirs[i].reste} restantes`);
    assert.ok(!d.f.some(f => interdites.test(f)), `${noms[i]} : ${d.f.join(' ')}`);
  });

  // « Voir la recette » ouvre sa fiche ; « Ajouter une portion au dîner » l'ajoute au dîner et referme.
  const ajout = await page.evaluate(() => {
    document.querySelector('#coach-jour .coach-actions button').click();
    const fiche = document.getElementById('feuille-fiche-recette');
    const res = { ouverte: fiche.classList.contains('show'), titre: document.getElementById('fiche-recette-titre').textContent, bouton: fiche.querySelector('.recette-ajouter').textContent };
    fiche.querySelector('.recette-ajouter').click();
    const it = getDay(todayStr()).meals.dinner.slice(-1)[0];
    const r = recettesAskesis().find(x => x.nom === it.name);
    return Object.assign(res, { fermee: !fiche.classList.contains('show'), nom: it.name, kcal: it.kcal, attendu: totauxRecettePerso(r).parPortionKcal, ingredients: (it.ingredients || []).length, attenduIngr: r.ingredients.length });
  });
  assert.equal(ajout.ouverte, true);
  assert.equal(ajout.titre, noms[4]);
  assert.equal(ajout.bouton, 'Ajouter une portion au dîner');
  assert.equal(ajout.fermee, true);
  assert.equal(ajout.nom, noms[4]);
  assert.ok(Math.abs(ajout.kcal - ajout.attendu) <= Math.max(5, ajout.attendu * 0.03), `${ajout.kcal} pour ${ajout.attendu}`);
  assert.equal(ajout.ingredients, ajout.attenduIngr);

  // Mangée hier soir : pas reproposée aujourd'hui.
  const hier = await page.evaluate(nom => { const d = shiftDate(todayStr(), -1); getDay(d).meals.dinner.push({ name: nom, grams: 400, kcal: 500, p: 35, c: 40, f: 15 }); saveData(d); invaliderHistorique(); return nom; }, noms[4]);
  const lendemain = await coach('2026-10-31T19:00:00', [pates]);
  assert.equal(lendemain.action, 'Voir la recette');
  assert.notEqual(recette(lendemain.texte, 'ce soir'), hier);

  // Du poulet à midi : pas de poulet ce soir, quel que soit le jour.
  const poulet = ['lunch', { name: 'Blanc de poulet', grams: 150, kcal: 165, p: 35, c: 0, f: 3 }];
  const apresPoulet = [];
  for (const d of ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06']) apresPoulet.push(recette((await coach(d + 'T19:00:00', [poulet, pates])).texte, 'ce soir'));
  (await familles(apresPoulet.filter(Boolean))).forEach((d, i) => assert.ok(!d.f.includes('🍗'), apresPoulet[i]));

  // Le matin, rien de noté : une recette de petit-déjeuner, un tiers des kcal du jour au plus.
  const matin = await coach('2026-11-02T08:00:00', []);
  assert.equal(matin.action, 'Voir la recette');
  const [pdj] = await familles([recette(matin.texte.replace(/Petit-déjeuner protéiné\s:\s/, 'Pour le petit-déjeuner : '), 'le petit-déjeuner')]);
  assert.ok(pdj && pdj.repas.includes('breakfast'), matin.texte);
  assert.ok(pdj.kcal <= matin.reste * 0.35 * 1.05, `${pdj.kcal} kcal sur ${matin.reste}`);
  // L'après-midi, déjà déjeuné : une recette de collation (ou des aliments), jamais un plat.
  const gouter = await coach('2026-11-02T16:00:00', [['breakfast', { name: 'Café', grams: 200, kcal: 5, p: 0, c: 0, f: 0 }], pates]);
  assert.match(gouter.texte, /Pour la collation\s:\s/);
  const rc = recette(gouter.texte, 'la collation');
  if (gouter.action === 'Voir la recette') assert.ok((await familles([rc]))[0].repas.includes('snack'), rc);

  // Compte neuf : ni viande, ni poisson, ni fruits de mer, ni porc, ni alcool ; mais toujours une recette.
  const neuf = await page.evaluate(() => {
    appData = {}; invaliderHistorique();
    const res = [];
    for (let k = 0; k < 30; k++) { currentDate = shiftDate('2026-11-01', k); const r = recetteProposee({ meals: {} }, 'dinner', 2000, 120); res.push(r ? r.r.nom : null); }
    currentDate = todayStr();
    return res;
  });
  assert.ok(neuf.every(Boolean), neuf.join(' | '));
  assert.ok(new Set(neuf).size >= 4, neuf.join(' | '));
  (await familles([...new Set(neuf)])).forEach(d => assert.ok(!d.f.some(f => /🍗|🐟|🦐|🥩|🦪|🥓|🍷|🍺|🍸|whey|porc/.test(f)), d.f.join(' ')));
  // Du bœuf haché noté, jamais de porc : du bœuf peut venir, le porc jamais.
  const boeuf = await page.evaluate(() => {
    for (let k = 1; k <= 6; k++) { const d = shiftDate(todayStr(), -k); getDay(d).meals.dinner.push({ name: 'Steak haché 5%', grams: 125, kcal: 160, p: 26, c: 0, f: 6 }); saveData(d); }
    invaliderHistorique();
    const res = [];
    for (let k = 0; k < 60; k++) { currentDate = shiftDate('2026-11-01', k); const r = recetteProposee({ meals: {} }, 'dinner', 2000, 120); if (r) res.push(r.r.nom); }
    currentDate = todayStr();
    return [...new Set(res)];
  });
  const fb = await familles(boeuf);
  assert.ok(fb.some(d => d.f.includes('🥩')), 'le bœuf devient possible : ' + boeuf.join(' | '));
  assert.ok(!fb.some(d => d.f.some(f => /porc/.test(f))), 'jamais de porc : ' + boeuf.join(' | '));

  // Tes propres recettes en font partie ; leur nom reste du texte.
  await page.clock.setFixedTime(new Date('2026-11-02T19:00:00'));
  const perso = await page.evaluate(() => {
    recettesAskesisCache = [];
    recettesPerso = [{ id: 'p"1', nom: '<img src=x onerror="window.__xss=1">Mon dahl', portions: 2, ingredients: [
      { nom: 'Lentilles corail', grammes: 200, kcal100: 340, p100: 24, c100: 50, f100: 2 }, { nom: 'Lait de coco', grammes: 100, kcal100: 180, p100: 2, c100: 3, f100: 18 }] }];
    currentDate = todayStr();
    const day = getDay(currentDate);
    MEALS.forEach(m => { day.meals[m] = []; });
    day.meals.lunch.push({ name: 'Pâtes', grams: 350, kcal: 600, p: 20, c: 90, f: 15 });
    saveData(currentDate); renderApp();
    const c = document.getElementById('coach-jour');
    c.querySelector('.coach-actions button').click();
    return { texte: c.querySelector('p').textContent, images: document.querySelectorAll('#coach-jour img, #feuille-fiche-recette img').length, xss: window.__xss || null,
      titre: document.getElementById('fiche-recette-titre').textContent };
  });
  assert.match(perso.texte, /Pour ce soir\s:\s<img src=x onerror="window\.__xss=1">Mon dahl \(1\u00a0portion/);
  assert.deepEqual([perso.images, perso.xss], [0, null]);
  assert.equal(perso.titre, '<img src=x onerror="window.__xss=1">Mon dahl');
}));

test('Recettes Askēsis : une catégorie à la fois (celle du repas visé), la recherche sur toutes, la fiche avec sa source, une portion ajoutée en un geste', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    allerA('repas'); renderApp();
    ouvrirFeuilleRepas('snack'); depuisFeuille('recette');
    const liste = () => [...document.querySelectorAll('#choix-recette-askesis .off-suggestion')].map(b => b.querySelector('.off-nom').textContent);
    const puces = () => [...document.querySelectorAll('#choix-recette-categories button')].map(b => b.textContent + (b.getAttribute('aria-pressed') === 'true' ? '*' : ''));
    const de = cat => recettesAskesis().filter(x => x.categorie === cat).map(x => x.nom);
    const champ = document.getElementById('choix-recette-recherche');
    const compte = () => document.getElementById('choix-recette-compte').textContent;
    const chercher = q => { champ.value = q; champ.dispatchEvent(new Event('input', { bubbles: true })); return liste(); };
    const res = { total: recettesAskesis().length, parCategorie: Object.fromEntries(['plat', 'entree', 'petit-dej', 'collation', 'dessert', 'accompagnement', 'pain', 'sauce', 'boisson'].map(c => [c, de(c).length])),
      puces: puces(), collations: liste(), attendu: de('collation').sort((a, b) => a.localeCompare(b, 'fr')), compte: compte() };
    [...document.querySelectorAll('#choix-recette-categories button')].find(b => b.textContent === 'Desserts').click();
    res.desserts = liste().length; res.pucesDesserts = puces().filter(p => p.endsWith('*'));
    res.lentilles = chercher('LENTILLES'); res.pucesRecherche = puces().filter(p => p.endsWith('*')); res.compteRecherche = compte();
    // Le nom d'abord, puis les ingrédients : pour chaque résultat, [dans le nom, dans les ingrédients].
    res.lentillesOu = res.lentilles.map(n => { const x = recettesAskesis().find(y => y.nom === n); return [/lentilles/i.test(n), x.ingredients.some(i => /lentilles/i.test(i.nom)) || (x.lignes || []).some(l => /lentilles/i.test(l))]; });
    res.metas = [...document.querySelectorAll('#choix-recette-askesis .off-meta')].map(m => m.textContent);
    res.oeufs = chercher('oeufs');
    res.aucune = (chercher('zzzz'), document.getElementById('choix-recette-askesis').textContent);
    res.police = getComputedStyle(champ).fontSize;
    res.imbriques = document.querySelectorAll('#feuille-choix-recette button button').length;
    // Rouverte pour le dîner : les plats, sans la recherche d'avant.
    fermerFeuilles(); ouvrirFeuilleRepas('dinner'); depuisFeuille('recette');
    res.diner = { puces: puces().filter(p => p.endsWith('*')), champ: champ.value, nb: liste().length };
    return res;
  });
  assert.ok(r.total >= 1700, String(r.total));
  Object.entries(r.parCategorie).forEach(([c, n]) => assert.ok(n >= 10, `${c} : ${n}`));
  assert.deepEqual(r.puces, ['Toutes', 'Plats', 'Entrées et soupes', 'Petit-déjeuner', 'Collations*', 'Desserts', 'Accompagnements', 'Pains', 'Sauces et tartinades', 'Boissons']);
  assert.deepEqual(r.collations, r.attendu, 'les collations, par ordre alphabétique');
  assert.equal(r.compte, r.collations.length + ' recettes');
  assert.deepEqual(r.pucesDesserts, ['Desserts*']);
  assert.equal(r.desserts, r.parCategorie.dessert);
  // La recherche porte sur toutes les catégories ; chaque résultat dit la sienne.
  const parNom = r.lentillesOu.findIndex(([nom]) => !nom);
  assert.ok(parNom >= 4, 'les recettes aux lentilles dans leur nom en tête : ' + r.lentilles.join(' | '));
  assert.ok(r.lentillesOu.slice(parNom).length >= 3 && r.lentillesOu.slice(parNom).every(([nom, ingr]) => !nom && ingr), 'puis celles qui en contiennent');
  assert.deepEqual(r.pucesRecherche, [], 'aucune catégorie choisie pendant une recherche');
  assert.equal(r.compteRecherche, r.lentilles.length + ' recettes trouvées');
  r.metas.forEach(m => assert.match(m, /^(Plat|Entrée ou soupe|Petit-déjeuner|Collation|Dessert|Accompagnement|Pain|Sauce ou tartinade|Boisson) · \d+ kcal · P \d+ g · G \d+ g · L \d+ g — par portion$/, m));
  assert.ok(r.oeufs.length >= 5 && r.oeufs.slice(0, 5).every(n => /œufs|oeufs/i.test(n)), 'œ cherché comme oe : ' + r.oeufs.join(' | '));
  assert.match(r.aucune, /Aucune recette ne correspond/);
  assert.equal(r.police, '16px', 'pas de zoom de l\'iPhone sur le champ');
  assert.equal(r.imbriques, 0);
  assert.deepEqual(r.diner, { puces: ['Plats*'], champ: '', nb: r.parCategorie.plat });

  // Une recette de Wikilivres : valeurs par portion, ingrédients, étapes, la source et sa licence.
  const wl = await page.evaluate(() => {
    const champ = document.getElementById('choix-recette-recherche');
    champ.value = 'blanquette'; champ.dispatchEvent(new Event('input', { bubbles: true }));
    [...document.querySelectorAll('#choix-recette-askesis .off-suggestion')].find(x => x.querySelector('.off-nom').textContent === 'Blanquette de veau').click();
    const f = document.getElementById('fiche-recette'), lien = f.querySelector('.recette-source a');
    return { titre: document.getElementById('fiche-recette-titre').textContent, tuiles: [...f.querySelectorAll('.recette-macros small')].map(x => x.textContent),
      portions: f.querySelector('.note').textContent, ingredients: f.querySelectorAll('.recette-liste li').length, etapes: f.querySelectorAll('.recette-etapes li').length,
      lien: lien && lien.href, licence: f.querySelectorAll('.recette-source a')[1].href, source: f.querySelector('.recette-source').textContent, bouton: f.querySelector('.recette-ajouter').textContent,
      deux: ['feuille-choix-recette', 'feuille-fiche-recette'].map(id => document.getElementById(id).classList.contains('show')) };
  });
  assert.equal(wl.titre, 'Blanquette de veau');
  assert.deepEqual(wl.tuiles, ['kcal', 'Protéines', 'Glucides', 'Lipides']);
  assert.equal(wl.portions, 'Pour 4 portions : valeurs pour une portion.');
  assert.ok(wl.ingredients >= 8 && wl.etapes >= 5, `${wl.ingredients} ingrédients, ${wl.etapes} étapes`);
  assert.equal(wl.lien, 'https://fr.wikibooks.org/wiki/Livre_de_cuisine/Blanquette_de_veau');
  assert.match(wl.source, /^Recette « Blanquette de veau » des contributeurs du Livre de cuisine de Wikilivres, licence CC BY-SA 4\.0, texte adapté\. Valeurs nutritionnelles calculées avec la table CIQUAL 2020 \(Anses\)\.$/);
  assert.equal(wl.licence, 'https://creativecommons.org/licenses/by-sa/4.0/deed.fr');
  assert.equal(wl.bouton, 'Ajouter une portion au dîner');
  assert.deepEqual(wl.deux, [true, true], 'la fiche se pose sur la liste');
  // La fermer ramène à la liste ; une recette Askēsis s'ajoute au dîner, tout se referme.
  const ak = await page.evaluate(() => {
    document.querySelector('#feuille-fiche-recette .feuille-fermer').click();
    const liste = document.getElementById('feuille-choix-recette').classList.contains('show') && !document.getElementById('feuille-fiche-recette').classList.contains('show');
    const champ = document.getElementById('choix-recette-recherche');
    champ.value = 'poke bowl'; champ.dispatchEvent(new Event('input', { bubbles: true }));
    const b = document.querySelector('#choix-recette-askesis .off-suggestion');
    const nom = b.querySelector('.off-nom').textContent, meta = b.querySelector('.off-meta').textContent;
    b.click();
    const source = document.querySelector('#fiche-recette .recette-source').textContent;
    document.querySelector('#fiche-recette .recette-ajouter').click();
    const it = getDay(todayStr()).meals.dinner.slice(-1)[0];
    return { liste, nom, meta, source, ajoute: it && it.name, kcal: it && Math.round(it.kcal), ouvertes: document.querySelectorAll('.feuille.show').length };
  });
  assert.equal(ak.liste, true);
  assert.equal(ak.nom, 'Poke bowl au saumon');
  assert.match(ak.meta, /^Plat · \d+ kcal · P \d+ g · G \d+ g · L \d+ g — par portion$/);
  assert.match(ak.source, /^Recette Askēsis\. Valeurs nutritionnelles calculées avec la table CIQUAL 2020 \(Anses\)\.$/);
  assert.equal(ak.ajoute, ak.nom);
  assert.equal(String(ak.kcal), ak.meta.split(' ')[2]);
  assert.equal(ak.ouvertes, 0);
}));

test('Recettes traduites du Cookbook anglais : la fiche cite sa page, ses contributeurs et la licence ; chaque viande, poisson ou fruit de mer a sa famille pour le coach', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    allerA('repas'); renderApp();
    ouvrirFeuilleRepas('dinner'); depuisFeuille('recette');
    const champ = document.getElementById('choix-recette-recherche');
    champ.value = 'chawarma'; champ.dispatchEvent(new Event('input', { bubbles: true }));
    [...document.querySelectorAll('#choix-recette-askesis .off-suggestion')].find(x => x.querySelector('.off-nom').textContent === "Chawarma d'agneau").click();
    const f = document.getElementById('fiche-recette'), liens = f.querySelectorAll('.recette-source a');
    const en = recettesAskesis().filter(x => x.id.startsWith('en-'));
    // Une viande, un poisson ou un fruit de mer sans famille : le coach le proposerait à qui n'en mange pas.
    const animaux = /\b(poulet|dinde|canard|boeuf|veau|agneau|mouton|porc|jambon|lard|bacon|saucisses?|saindoux|poissons?|saumon|thon|cabillaud|haddock|crevettes?|crabe|surimi|palourdes?|moules?|huitres?|saint jacques|calamars?)\b/;
    const sansFamille = recettesAskesis().flatMap(x => x.ingredients.map(i => i.nom))
      .filter(n => animaux.test(normaliserRecherche(n)) && !estPorc(n) && !FAMILLES_ANIMALES.includes(familleAliment(n)));
    return { titre: document.getElementById('fiche-recette-titre').textContent, source: f.querySelector('.recette-source').textContent,
      lien: liens[0].href, licence: liens[1].href, lignes: [...f.querySelectorAll('.recette-liste li')].map(li => li.textContent),
      etapes: f.querySelectorAll('.recette-etapes li').length, nbEn: en.length, sansSource: en.filter(x => !x.source).length,
      categories: [...new Set(en.map(x => x.categorie))].sort(), sansFamille: [...new Set(sansFamille)],
      familles: ['Noix de Saint-Jacques', 'Palourdes', 'Haricots secs', 'Haricots verts', 'Bière'].map(familleAliment) };
  });
  assert.equal(r.titre, "Chawarma d'agneau");
  assert.match(r.source, /^Recette « Lamb Shawarma » des contributeurs du Cookbook de Wikibooks \(en anglais\), licence CC BY-SA 4\.0, traduite et adaptée\. Valeurs nutritionnelles calculées avec la table CIQUAL 2020 \(Anses\)\.$/);
  assert.equal(r.lien, 'https://en.wikibooks.org/wiki/Cookbook:Lamb_Shawarma');
  assert.equal(r.licence, 'https://creativecommons.org/licenses/by-sa/4.0/deed.fr');
  assert.deepEqual(r.lignes.slice(0, 4), ["1,5\u00a0kg d'agneau", "3 gousses d'ail", '120\u00a0ml de jus de citron', '2 oignons (300\u00a0g)']);
  assert.ok(r.etapes >= 5, String(r.etapes));
  assert.ok(r.nbEn >= 1280, String(r.nbEn));
  assert.equal(r.sansSource, 0);
  assert.deepEqual(r.categories, ['accompagnement', 'boisson', 'collation', 'dessert', 'entree', 'pain', 'petit-dej', 'plat', 'sauce']);
  assert.deepEqual(r.sansFamille, []);
  assert.deepEqual(r.familles, ['🦪', '🦪', '🫘', '🥗', '🍺']);
}));

test('Recettes Askēsis : bien rangées, affinages cumulables (protéinées, dans mon reste, végétariennes), tri et recherche dans les ingrédients, gardés d\'une fois sur l\'autre', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    // Des recettes qui étaient mal rangées.
    const cat = n => (recettesAskesis().find(x => x.nom === n) || {}).categorie;
    const rangees = ['Moussaka grecque', 'Guacamole', 'Pain de maïs', "Smoothie à l'orange", 'Croissants', 'Houmous et crudités', 'Riz basmati au citron', 'Soupe de lentilles corail et carottes'].map(cat);
    // Il reste 600 kcal aujourd'hui.
    const j = getDay(currentDate = todayStr()), t = computeTargets(j, currentDate);
    j.meals.lunch = [{ name: 'Repas', grams: 500, kcal: t.target - 600, p: 60, c: 100, f: 30 }]; saveData(currentDate);
    allerA('repas'); renderApp();
    ouvrirFeuilleRepas('dinner'); depuisFeuille('recette');
    const noms = () => [...document.querySelectorAll('#choix-recette-askesis .off-suggestion .off-nom')].map(b => b.textContent);
    const valeurs = () => [...document.querySelectorAll('#choix-recette-askesis .off-meta')].map(m => { const x = m.textContent.match(/(\d+) kcal · P (\d+) g/); return [Number(x[1]), Number(x[2])]; });
    const affinage = debut => [...document.querySelectorAll('#choix-recette-affinages button')].find(b => b.textContent.startsWith(debut));
    const tri = libelle => [...document.querySelectorAll('#choix-recette-tri button')].find(b => b.textContent === libelle);
    const res = { rangees, affinages: [...document.querySelectorAll('#choix-recette-affinages button')].map(b => b.textContent), plats: noms().length };
    affinage('Protéinées').click();
    res.proteinees = { nb: noms().length, min: Math.min(...valeurs().map(v => v[1])), presse: affinage('Protéinées').getAttribute('aria-pressed') };
    affinage('Mon reste').click();
    res.reste = { nb: noms().length, max: Math.max(...valeurs().map(v => v[0])) };
    affinage('Végétariennes').click();
    const animal = /\b(poulet|bœuf|boeuf|porc|veau|agneau|dinde|canard|jambon|lardons|bacon|saucisses?|thon|saumon|cabillaud|crevettes|poisson|moules)\b/i;
    res.vege = { nb: noms().length, avecAnimal: noms().filter(n => recettesAskesis().find(x => x.nom === n).ingredients.some(i => animal.test(i.nom))) };
    // Le tri : les plus protéinées d'abord, puis les moins caloriques.
    affinage('Végétariennes').click(); affinage('Mon reste').click();
    tri('Protéines').click();
    const p = valeurs().map(v => v[1]);
    res.triP = p.every((x, i) => !i || x <= p[i - 1]);
    tri('kcal').click();
    const k = valeurs().map(v => v[0]);
    res.triK = k.every((x, i) => !i || x >= k[i - 1]);
    // « Toutes » : chaque recette dit sa catégorie.
    [...document.querySelectorAll('#choix-recette-categories button')].find(b => b.textContent === 'Toutes').click();
    res.toutes = { nb: noms().length, meta: document.querySelector('#choix-recette-askesis .off-meta').textContent };
    // Gardés à la prochaine ouverture (sur cet appareil).
    fermerFeuilles(); ouvrirFeuilleRepas('lunch'); depuisFeuille('recette');
    res.gardes = { proteinees: affinage('Protéinées').getAttribute('aria-pressed'), tri: tri('kcal').getAttribute('aria-pressed'), memo: JSON.parse(localStorage.getItem('recettesFiltres')) };
    affinage('Protéinées').click(); tri('A–Z').click();
    // Une recherche sur un ingrédient : « tofu » trouve aussi les recettes au tofu qui ne le disent pas dans leur nom.
    const champ = document.getElementById('choix-recette-recherche');
    champ.value = 'tofu'; champ.dispatchEvent(new Event('input', { bubbles: true }));
    res.tofu = noms().map(n => { const x = recettesAskesis().find(y => y.nom === n); return [/tofu/i.test(n), x.ingredients.some(i => /tofu/i.test(i.nom)) || (x.lignes || []).some(l => /tofu/i.test(l))]; });
    return res;
  });
  assert.deepEqual(r.rangees, ['plat', 'sauce', 'pain', 'boisson', 'petit-dej', 'collation', 'accompagnement', 'entree']);
  assert.deepEqual(r.affinages, ['Protéinées ≥\u00a020\u00a0g', 'Mon reste ≤\u00a0600\u00a0kcal', 'Végétariennes']);
  assert.ok(r.proteinees.nb > 50 && r.proteinees.nb < r.plats, `${r.proteinees.nb} sur ${r.plats}`);
  assert.ok(r.proteinees.min >= 20);
  assert.equal(r.proteinees.presse, 'true');
  assert.ok(r.reste.nb > 0 && r.reste.nb < r.proteinees.nb && r.reste.max <= 600, JSON.stringify(r.reste));
  assert.ok(r.vege.nb > 0 && r.vege.nb < r.reste.nb, JSON.stringify(r.vege));
  assert.deepEqual(r.vege.avecAnimal, []);
  assert.equal(r.triP, true);
  assert.equal(r.triK, true);
  assert.ok(r.toutes.nb > r.proteinees.nb);
  assert.match(r.toutes.meta, /^(Plat|Entrée ou soupe|Petit-déjeuner|Collation|Dessert|Accompagnement|Pain|Sauce ou tartinade|Boisson) · /);
  assert.deepEqual(r.gardes, { proteinees: 'true', tri: 'true', memo: { tri: 'kcal', proteinees: true, reste: false, vege: false } });
  const parNom = r.tofu.findIndex(([nom]) => !nom);
  assert.ok(parNom >= 3 && r.tofu.slice(parNom).length >= 1 && r.tofu.slice(parNom).every(([nom, ingr]) => !nom && ingr), JSON.stringify(r.tofu));
}));

test('Recette : choisir le nombre de portions (½ à 4) avant de l\'ajouter, les valeurs suivent', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const rec = recettesAskesis().find(x => x.nom === 'Blanquette de veau'), t = totauxRecettePerso(rec);
    currentDate = todayStr(); allerA('repas'); renderApp();
    ouvrirFicheRecette(rec.id, 'dinner');
    const f = document.getElementById('fiche-recette');
    const etat = () => ({ nb: document.getElementById('fiche-recette-nb').textContent, kcal: f.querySelector('.recette-macros b').textContent,
      note: document.getElementById('fiche-recette-portions-note').textContent, bouton: f.querySelector('.recette-ajouter').textContent,
      moins: f.querySelector('.recette-portions button').disabled });
    const plus = () => f.querySelectorAll('.recette-portions button')[1].click(), moins = () => f.querySelector('.recette-portions button').click();
    const res = { parPortion: Math.round(t.parPortionKcal), un: etat() };
    moins(); res.demi = etat(); moins(); res.toujoursDemi = etat().nb;
    plus(); plus(); res.unEtDemi = etat();
    for (let k = 0; k < 8; k++) plus();
    res.max = etat().nb;
    moins(); moins(); moins(); moins(); moins(); // 1,5
    f.querySelector('.recette-ajouter').click();
    const it = getDay(todayStr()).meals.dinner.slice(-1)[0];
    res.ajoute = { nom: it.name, kcal: Math.round(it.kcal) };
    return res;
  });
  const fr = n => n.toLocaleString('fr-FR');
  assert.deepEqual(r.un, { nb: '1 portion', kcal: fr(r.parPortion), note: 'Pour 4 portions : valeurs pour une portion.', bouton: 'Ajouter une portion au dîner', moins: false });
  assert.equal(r.demi.nb, '½ portion');
  assert.equal(r.demi.bouton, 'Ajouter ½ portion au dîner');
  assert.equal(r.demi.moins, true);
  assert.equal(r.toujoursDemi, '½ portion', 'jamais moins d\'une demi-portion');
  assert.equal(r.unEtDemi.bouton, 'Ajouter 1,5 portion au dîner');
  assert.equal(r.unEtDemi.note, 'Pour 4 portions : valeurs pour 1,5 portion.');
  assert.ok(Math.abs(Number(r.unEtDemi.kcal.replace(/\s/g, '')) - r.parPortion * 1.5) <= 1, r.unEtDemi.kcal);
  assert.equal(r.max, '4 portions');
  assert.equal(r.ajoute.nom, 'Blanquette de veau');
  assert.ok(Math.abs(r.ajoute.kcal - r.parPortion * 1.5) <= r.parPortion * 0.03, JSON.stringify(r.ajoute));
}));

test('Repas du jour : « 62/1 821 kcal » et la roulette Pas / Hydratation / Poids', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const t = todayStr();
    for (let k = 12; k >= 0; k--) { const d = shiftDate(t, -k), j = getDay(d); j.steps = 5000 + k * 250; j.weight = 80 + k * 0.1; j.meals[MEALS[0]].push({ name: 'Test', kcal: 1500, p: 100, c: 150, f: 50 }); saveData(d); }
    allerA('repas'); renderApp();
  });
  // Ce qui reste en grand, puis « /objectif kcal » en petit, sur la même ligne.
  await page.waitForFunction(() => document.getElementById('reste-kcals').firstChild.nodeValue === (computeTargets(getDay(todayStr()), todayStr()).target - 1500).toLocaleString('fr-FR'));
  const ligne = await page.evaluate(() => {
    const el = document.getElementById('reste-kcals'), em = el.querySelector('em'), cible = computeTargets(getDay(todayStr()), todayStr()).target;
    const espaces = s => s.replace(/[  ]/g, ' '), nombre = document.createRange();
    nombre.selectNodeContents(el.firstChild);
    return { texte: espaces(el.textContent), attendu: espaces(`${(cible - 1500).toLocaleString('fr-FR')}/${cible.toLocaleString('fr-FR')} kcal`),
      plusGros: parseFloat(getComputedStyle(el).fontSize) > 2 * parseFloat(getComputedStyle(em).fontSize),
      memeLigne: Math.abs(nombre.getBoundingClientRect().bottom - em.getBoundingClientRect().bottom) < 8, anciennesTuiles: !!document.querySelector('.heros-puces') };
  });
  assert.equal(ligne.texte, ligne.attendu);
  assert.deepEqual([ligne.plusGros, ligne.memeLigne, ligne.anciennesTuiles], [true, true, false]);
  // La roulette : Pas, Hydratation, Poids sur une rangée qui défile, l'eau au centre au départ, les voisines estompées.
  const r = await page.evaluate(() => {
    const c = document.getElementById('cartes-stats-repas'), cartes = [...c.children];
    return { ordre: cartes.map(x => x.id), centre: c.querySelector(':scope > .actif').id, defile: c.scrollWidth > c.clientWidth,
      rangees: new Set(cartes.map(x => x.offsetTop)).size, estompees: cartes.filter(x => !x.classList.contains('actif')).every(x => Number(x.style.opacity) < 0.8),
      pas: document.querySelector('#carte-stats-pas .carte-stats-valeur b').textContent.replace(/\u202f/g, ' '), barresPas: document.querySelectorAll('#carte-stats-pas .tuile-graph rect').length,
      boutonsCoin: c.querySelectorAll('.tuile-plus').length, nutrition: !!document.getElementById('carte-stats-nutrition') };
  });
  assert.deepEqual(r.ordre, ['carte-stats-pas', 'bloc-eau', 'carte-stats-poids']);
  assert.equal(r.centre, 'bloc-eau');
  assert.ok(r.defile && r.rangees === 1 && r.estompees, JSON.stringify(r));
  assert.deepEqual([r.pas, r.barresPas, r.boutonsCoin, r.nutrition], ['5 000', 13, 0, false]);
  // Les boutons de l'eau agissent même quand sa carte est de côté (sans la ramener au centre).
  await page.evaluate(() => centrerCarteRoulette('carte-stats-pas', false));
  const eau = () => page.evaluate(() => Number(getDay(todayStr()).eauMl) || 0);
  const eauAvant = await eau();
  await page.evaluate(() => document.querySelector('#bloc-eau .eau-boutons .btn-icone').click());
  assert.equal(await eau(), eauAvant + 250);
  assert.equal(await page.evaluate(() => rouletteCartesCentre), 'carte-stats-pas');
  // Toucher une carte de côté l'amène au centre sans l'ouvrir ; au centre, elle ouvre la pesée du jour.
  await page.evaluate(() => document.getElementById('carte-stats-poids').click());
  await page.waitForFunction(() => carteAuCentre(document.getElementById('carte-stats-poids')) && document.getElementById('carte-stats-poids').classList.contains('actif'));
  assert.equal(await page.evaluate(() => document.getElementById('feuille-saisie-rapide').classList.contains('show')), false);
  // La carte au centre le reste quand l'écran se redessine.
  await page.evaluate(() => renderApp());
  assert.equal(await page.evaluate(() => document.querySelector('#cartes-stats-repas > .actif').id), 'carte-stats-poids');
  await page.evaluate(() => document.getElementById('carte-stats-poids').click());
  assert.deepEqual(await page.evaluate(() => [document.getElementById('feuille-saisie-rapide').classList.contains('show'), saisieRapide]), [true, 'poids']);
  await page.evaluate(() => fermerFeuilles());
  // Glisser jusqu'au bout vers la gauche : la carte Pas se pose au centre.
  await page.evaluate(() => { document.getElementById('cartes-stats-repas').scrollLeft = 0; });
  await page.waitForFunction(() => document.querySelector('#cartes-stats-repas > .actif').id === 'carte-stats-pas');
}));

test('Repas du jour : un repas se replie et se déplie par son en-tête, et le reste', () => avecAppli({ https: true }, async ({ page }) => {
  await page.evaluate(() => {
    const j = getDay(todayStr());
    j.meals[MEALS[0]].push({ name: 'Pain', grams: 80, kcal: 200, p: 7, c: 40, f: 2 }, { name: 'Beurre', grams: 10, kcal: 74, p: 0, c: 0, f: 8 });
    j.meals[MEALS[1]].push({ name: 'Riz', grams: 200, kcal: 260, p: 5, c: 56, f: 1 });
    saveData(todayStr()); allerA('repas'); renderApp();
  });
  const carte = id => `#meals-container .meal-card[data-repas="${id}"]`;
  const etat = id => page.evaluate(sel => {
    const c = document.querySelector(sel), l = c.querySelector('.food-list');
    return { replie: c.classList.contains('replie'), aria: c.querySelector('.repas-bascule').getAttribute('aria-expanded'),
      hauteur: Math.round(l.getBoundingClientRect().height), visible: getComputedStyle(l).visibility, kcal: c.querySelector('.meal-kcals').textContent.trim() };
  }, carte(id));
  // Déplié au départ ; toucher l'en-tête le replie : la liste disparaît, le total reste.
  let e = await etat('breakfast');
  assert.deepEqual([e.replie, e.aria, e.visible], [false, 'true', 'visible']);
  assert.ok(e.hauteur > 40, String(e.hauteur));
  await page.click(carte('breakfast') + ' .repas-bascule');
  await page.waitForFunction(sel => getComputedStyle(document.querySelector(sel + ' .food-list')).visibility === 'hidden', carte('breakfast'));
  e = await etat('breakfast');
  assert.deepEqual([e.replie, e.aria, e.hauteur, e.visible, e.kcal.replace(/\s+/g, ' ')], [true, 'false', 0, 'hidden', '274 kcal']);
  // Les autres repas ne bougent pas ; le + ajoute sans replier ni déplier.
  assert.equal((await etat('lunch')).replie, false);
  await page.click(carte('breakfast') + ' .repas-ajouter');
  assert.equal(await page.evaluate(() => document.getElementById('feuille-repas').classList.contains('show')), true);
  await page.evaluate(() => fermerFeuilles());
  assert.equal((await etat('breakfast')).replie, true);
  // Gardé quand l'écran se redessine et à la réouverture de l'appli.
  await page.evaluate(() => renderApp());
  assert.equal((await etat('breakfast')).replie, true);
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => typeof allerA === 'function' && document.querySelector('#meals-container .meal-card[data-repas]'));
  assert.equal((await etat('breakfast')).aria, 'false');
  // Au clavier : Entrée sur l'en-tête le déplie.
  await page.focus(carte('breakfast') + ' .repas-bascule');
  await page.keyboard.press('Enter');
  await page.waitForFunction(sel => getComputedStyle(document.querySelector(sel + ' .food-list')).visibility === 'visible', carte('breakfast'));
  assert.equal((await etat('breakfast')).aria, 'true');
}));

test('anciens styles visuels retirés : un choix enregistré n\'est plus appliqué', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => { localStorage.setItem('anqaa_style', 'systeme'); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof allerA === 'function');
  const r = await page.evaluate(() => ({ attr: document.documentElement.hasAttribute('data-style'), local: localStorage.getItem('anqaa_style'),
    selecteur: !!document.getElementById('styles-visuels'), fn: typeof choisirStyle }));
  assert.deepEqual(r, { attr: false, local: null, selecteur: false, fn: 'undefined' });
}));

test('le thème sombre ne casse aucun écran', () => avecAppli({ theme: 'dark' }, async ({ page }) => {
  for (const ecran of ['repas', 'seance', 'stats', 'reglages']) {
    await page.evaluate(e => allerA(e), ecran);
    await page.waitForTimeout(150);
  }
  await page.evaluate(() => { allerA('seance'); choisirModeSeance('cardio'); ouvrirCardio(); });
  assert.ok(await page.isVisible('#modal-cardio'));
}));

test('vitrines : Activité (corps, séance du jour, programmes), Cardio (arc, tracés), Profil (niveau, badges, objectif)', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const exos = toutesLesExercices();
    const pecs = exos.filter(e => e.groupe === 'pectoraux').slice(0, 2), jambes = exos.filter(e => e.groupe === 'quadriceps').slice(0, 2);
    const prog = (id, nom, liste) => ({ id, nom, maj: Date.now(), exercices: liste.map(e => ({ exerciceId: e.id, nom: e.nom, series: [{ poids: 40, reps: 10 }, { poids: 40, reps: 10 }] })) });
    musculationProgrammes.push(prog('pa', 'Haut', pecs), prog('pb', 'Bas', jambes));
    // « Haut » fait aujourd'hui : la séance du jour suggérée est « Bas », jamais faite.
    musculationHistorique.push({ id: 'h1', programmeId: 'pa', programmeNom: 'Haut', date: todayStr(), debut: Date.now() - 3e6, fin: Date.now(), dureeMin: 50, maj: Date.now(),
      exercices: pecs.map(e => ({ exerciceId: e.id, nom: e.nom, series: [{ poids: 50, reps: 10, fait: true }, { poids: 50, reps: 8, fait: true }] })) });
    sauvegarderHistorique();
    const j = getDay(todayStr()); j.workouts = [{ type: 'course', time: 30, distance: 5, intensite: 2, cardio: true }]; saveData(todayStr());
    allerA('seance'); choisirModeSeance('muscu');
  });
  const m = await page.evaluate(() => ({
    geant: document.querySelector('#vitrine-muscu .hx-geant').textContent,
    corps: !!document.querySelector('#vitrine-muscu .hx-corps svg path'),
    sdj: document.querySelector('#vitrine-muscu .sdj h4').textContent,
    // Plus de mosaïque (tonnage, records, séances par jour) : les records du mois
    // tiennent dans une pastille de « Ta semaine ».
    mosaique: document.querySelectorAll('#vitrine-muscu .bento').length,
    records: document.querySelector('#vitrine-muscu .hx-puce--record').textContent,
    programmes: [...document.querySelectorAll('#programmes-liste-container .pc b')].map(b => b.textContent),
    // Un seul affichage des programmes (le carrousel), pas de doublon.
    pcAilleurs: document.querySelectorAll('.pc').length - document.querySelectorAll('#programmes-liste-container .pc').length,
    ancienneListe: document.querySelectorAll('.programme-carte').length,
    pasEnBas: getComputedStyle(document.getElementById('carte-pas-seances')).display !== 'none'
  }));
  assert.deepEqual(m, { geant: '4', corps: true, sdj: 'Bas', mosaique: 0, records: '2 records ce mois', programmes: ['Haut', 'Bas'], pcAilleurs: 0, ancienneListe: 0, pasEnBas: false });
  // Le ⋯ d'une carte : modifier, dupliquer, supprimer — sans ouvrir l'aperçu.
  await page.click('#programmes-liste-container .pc:nth-child(1) .pc-options');
  assert.ok(await page.isVisible('#menu-programme-popup'));
  assert.equal(await page.evaluate(() => !!document.querySelector('#apercu-programme-modal.show')), false);
  await page.click('#menu-programme-popup [onclick*="modifier"]');
  assert.equal(await page.evaluate(() => programmeEnEdition && programmeEnEdition.nom), 'Haut');
  await page.evaluate(() => { programmeEnEdition = null; renderSeance(); });
  await page.click('#vitrine-muscu .sdj');
  await page.waitForSelector('#apercu-programme-modal.show');
  assert.match(await page.textContent('#apercu-programme-heros'), /Bas/);
  await page.evaluate(() => { fermerModal('apercu-programme-modal'); choisirModeSeance('cardio'); });
  const c = await page.evaluate(() => ({
    arc: !!document.querySelector('#seance-cardio .hx--cardio .arc-val'),
    // Plus de tracé décoratif : la vraie distance, et les séances groupées par mois.
    trace: document.querySelectorAll('#seance-cardio .cardio-seance .trace').length,
    valeur: document.querySelector('#seance-cardio .cardio-seance-val').textContent,
    mois: document.querySelectorAll('#seance-cardio .cardio-mois').length,
    longue: document.querySelector('#seance-cardio .bento .bt-n').textContent
  }));
  assert.deepEqual(c, { arc: true, trace: 0, valeur: '5 km', mois: 1, longue: '5km' });
  await page.evaluate(() => allerA('reglages'));
  const p = await page.evaluate(() => ({
    palier: document.querySelector('#vitrine-badges .sp-palier b').textContent,
    paliers: document.querySelectorAll('#vitrine-badges .sp-piste .sp-n').length,
    badges: document.querySelectorAll('#vitrine-badges .badge').length,
    objectifCache: getComputedStyle(document.getElementById('carte-objectif')).display
  }));
  // 1 séance (100 XP) + 1 cardio (60 XP), aucun repas : 160 XP, sous le premier palier (250 XP).
  assert.equal(p.badges, 8);
  assert.equal(p.palier, '0');
  assert.equal(p.paliers, 50);
  assert.equal(p.objectifCache, 'none');
  await page.click('#vitrine-profil .obj-tuile:has-text("Masse")');
  const o = await page.evaluate(() => ({ select: document.getElementById('objectif-select').value, goal: getDay(todayStr()).goal, on: document.querySelector('#vitrine-profil .obj-tuile.on').textContent.trim() }));
  assert.deepEqual(o, { select: 'masse', goal: 'masse', on: 'Masse' });
}));

test('séance : un record est fêté une fois, la série cochée « pop », le repos tourne en anneau', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const exo = toutesLesExercices().find(e => e.groupe === 'pectoraux');
    musculationHistorique.push({ id: 'h1', programmeId: null, programmeNom: 'Séance', date: shiftDate(todayStr(), -3), debut: Date.now() - 3e6, fin: Date.now(), dureeMin: 50, maj: Date.now(),
      exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 60, reps: 8, fait: true }, { poids: 60, reps: 8, fait: true }] }] });
    allerA('seance'); demarrerSeanceLibre(); ajouterExerciceASession(exo.id);
    const s = musculationSessionActive.exercices[0].series;
    s[0].poids = 70; s[0].reps = 8; s[1].poids = 70; s[1].reps = 8;
    basculerSerieSession(0, 0);
    const premier = { fete: document.getElementById('celebration').textContent, record: document.querySelectorAll('.serie-record').length,
      pop: !!document.querySelector('.serie-check.pop[data-serie="0_0"]'), anneau: !!document.querySelector('#repos-anneau-0_0') };
    document.getElementById('celebration').textContent = '';
    basculerSerieSession(0, 1); // même charge : pas un nouveau record
    // L'exercice terminé se replie : les records se comptent dans la séance.
    return { ...premier, deuxieme: document.getElementById('celebration').textContent, records: musculationSessionActive.exercices[0].series.filter(x => x.record).length };
  });
  assert.match(r.fete, /Nouveau record/);
  assert.deepEqual({ record: r.record, pop: r.pop, anneau: r.anneau, deuxieme: r.deuxieme, records: r.records }, { record: 1, pop: true, anneau: true, deuxieme: '', records: 1 });
}));

test('passe de saison : deux mois par saison, XP des séances, du cardio et des pesées, 50 paliers, cadre débloqué, tout repart de zéro à la saison suivante', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const res = {
      decoupe: [saisonDe('2026-11-09').id, saisonDe('2026-11-09').debut, saisonDe('2026-11-09').fin, saisonDe('2027-02-28').nom, saisonDe('2027-03-01').debut]
    };
    // La saison d'avant : 6 jours à 2 séances (une 3e le même jour ne compte pas), un record, un cardio, deux pesées.
    const prec = saisonDe(shiftDate(saisonDe(todayStr()).debut, -1));
    for (let k = 0; k < 6; k++) {
      const d = shiftDate(prec.debut, k);
      for (let n = 0; n < (k === 0 ? 3 : 2); n++) musculationHistorique.push({ id: 'p' + k + n, date: d, programmeNom: 'Test',
        exercices: [{ exerciceId: 'x', nom: 'X', series: [{ poids: 50, reps: 8, fait: true, record: k === 0 && n === 0 }] }] });
    }
    const j1 = getDay(shiftDate(prec.debut, 1)); j1.workouts.push({ type: 'course', time: 30, distance: 5, intensite: 2 }); j1.weight = 80; saveData(shiftDate(prec.debut, 1));
    const j2 = getDay(shiftDate(prec.debut, 2)); j2.weight = 79.8; saveData(shiftDate(prec.debut, 2));
    const p = passeSaison(prec);
    res.detail = [p.detail.muscu, p.detail.record, p.detail.cardio, p.detail.pesee, p.detail.journee];
    res.defis = p.detail.defiSemaine % 150 === 0 && p.xp === Object.values(p.detail).reduce((a, b) => a + b, 0);
    res.palier = p.palier >= 5 && p.palier === Math.floor(p.xp / 250);
    // La saison en cours repart de zéro ; le cadre Bronze (palier 5), gagné avant, reste.
    res.enCours = passeSaison().detail.muscu;
    allerA('reglages'); renderVitrineProfil();
    const q = sel => document.querySelectorAll('#vitrine-badges ' + sel).length;
    res.vue = { paliers: q('.sp-n'), recompenses: q('.sp-n.rec'), defis: q('.sp-defi'), cadres: q('.sp-cadre'), verrous: q('.sp-cadre.verrou'), classement: q('.carte-saison-cl') };
    res.cadreParDefaut = !!document.querySelector('#vitrine-profil .pf-av.cadre-av');
    choisirCadre('aucun');
    res.sansCadre = !document.querySelector('#vitrine-profil .pf-av.cadre-av') && userProfile.cadre === 'aucun';
    document.querySelector('#vitrine-badges .sp-cadre:not(.verrou):not(.on)').click();
    res.choisi = [userProfile.cadre, !!document.querySelector('#vitrine-profil .pf-av.cadre-av')];
    // Classement de la saison : un gymbro qui a publié sa saison en cours.
    gymbroLiens = [{ pseudo: 'carl', sens: 'envoyee', statut: 'acceptee' }];
    saisonsGymbros = [{ pseudo: 'carl', saison: { id: saisonDe(todayStr()).id, xp: 900, palier: 99, cadre: 'or' } }, { pseudo: 'vieux', saison: { id: prec.id, xp: 5000 } }];
    renderVitrineProfil();
    res.gymbros = [...document.querySelectorAll('#vitrine-badges .carte-saison-cl .gcl b')].map(b => b.textContent);
    res.palierGymbro = document.querySelector('#vitrine-badges .carte-saison-cl .gcl .gcl-sous').textContent;
    return res;
  });
  assert.deepEqual(r.decoupe, ['2026-6', '2026-11-01', '2026-12-31', 'Résolution', '2027-03-01']);
  assert.deepEqual(r.detail, [1200, 50, 60, 20, 0]);
  assert.equal(r.defis, true);
  assert.equal(r.palier, true);
  assert.equal(r.enCours, 0);
  assert.deepEqual(r.vue, { paliers: 50, recompenses: 10, defis: 3, cadres: 6, verrous: 4, classement: 0 });
  assert.equal(r.cadreParDefaut, true);
  assert.equal(r.sansCadre, true);
  assert.deepEqual(r.choisi, ['bronze', true]);
  assert.deepEqual(r.gymbros, ['@carl', 'Toi']);
  assert.equal(r.palierGymbro, 'Palier 3', 'le palier se recalcule d\'après l\'XP publiée');
}));

test('défis entre gymbros : mon score vient de mes séances, dépassé = bandeau, premier à la fin = badge et XP, invitation, lancer un défi', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page, () => ({}));
  const r = await page.evaluate(async () => {
    const auj = todayStr(), exo = toutesLesExercices().find(e => e.groupe === 'pectoraux');
    monPseudo = { pseudo: 'jamal', partage_seances: true };
    gymbroLiens = [{ pseudo: 'carl', sens: 'envoyee', statut: 'acceptee' }];
    window.__rep['rpc:gymbro_mes_liens'] = [{ pseudo: 'carl', sens: 'envoyee', statut: 'acceptee' }];
    // 80 kg × 5 avant-hier, 85 kg × 3 hier ; l'échauffement à 100 kg ne compte pas.
    musculationHistorique.push({ id: 's1', date: shiftDate(auj, -2), exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 80, reps: 5, fait: true }] }] });
    musculationHistorique.push({ id: 's2', date: shiftDate(auj, -1), exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 85, reps: 3, fait: true }, { poids: 100, reps: 1, fait: true, technique: 'echauffement' }] }] });
    const id1 = '11111111-1111-4111-8111-111111111111', id2 = '22222222-2222-4222-8222-222222222222', id3 = '33333333-3333-4333-8333-333333333333';
    window.__rep['rpc:mes_defis'] = [
      { id: id1, createur: 'carl', exercice_id: exo.id, exercice_nom: exo.nom, critere: 'charge', debut: shiftDate(auj, -3), fin: shiftDate(auj, 10), mon_statut: 'accepte',
        membres: [{ pseudo: 'carl', statut: 'accepte', score: 90 }, { pseudo: 'jamal', statut: 'accepte', score: 80 }] },
      { id: id2, createur: 'jamal', exercice_id: exo.id, exercice_nom: exo.nom, critere: 'tonnage', debut: shiftDate(auj, -9), fin: shiftDate(auj, -1), mon_statut: 'accepte',
        membres: [{ pseudo: 'jamal', statut: 'accepte', score: 655 }, { pseudo: 'carl', statut: 'accepte', score: 300 }] },
      { id: id3, createur: 'carl', exercice_id: 'autre', exercice_nom: '<img src=x onerror="window.__pirate=1">', critere: 'reps', debut: auj, fin: shiftDate(auj, 6), mon_statut: 'invite',
        membres: [{ pseudo: 'carl', statut: 'accepte', score: 0 }, { pseudo: 'jamal', statut: 'invite', score: 0 }] },
      { id: 'pas-un-identifiant', debut: auj, fin: auj, membres: [] }
    ];
    // J'étais premier au dernier passage : carl (90 kg) est passé devant.
    localStorage.setItem('askesis_defis_rangs', JSON.stringify({ [id1]: 1 }));
    await chargerDefis(true);
    const res = {
      defis: defisGymbros.length,
      scores: window.__appels.filter(a => a[0] === 'rpc' && a[1] === 'defi_score').map(a => [a[2].p_defi === id1, a[2].p_score]),
      toast: (document.getElementById('toast-defi') || {}).textContent || '',
      gagnes: JSON.parse(localStorage.getItem('askesis_defis_gagnes') || '[]').map(g => g.id === id2),
      fete: (document.getElementById('celebration') || {}).textContent || '',
      xp: passeSaison(saisonDe(shiftDate(auj, -1))).detail.defiGymbro,
      invitations: invitationsDefis().length
    };
    ouvrirGymbro('classement');
    const zone = document.getElementById('gymbro-vue-classement');
    res.cartes = [zone.querySelectorAll('.gdf').length, zone.querySelectorAll('.gdf--invite').length, zone.querySelectorAll('img[src="x"]').length, !!window.__pirate];
    res.moi = [...zone.querySelectorAll('.gdf')].map(c => { const m = c.querySelector('.gcl.moi em'); return m ? m.textContent : null; });
    res.coupe = zone.textContent.includes('🏆');
    await repondreDefi(id3, true);
    res.reponse = window.__appels.filter(a => a[1] === 'defi_repondre').map(a => a[2]);
    // Lancer un défi : l'exercice le plus fait est déjà choisi.
    ouvrirNouveauDefi();
    choisirDefi('jours', 7); choisirDefi('critere', 'reps');
    res.ouverte = document.getElementById('modal-defi').classList.contains('show') && !document.getElementById('defi-lancer').disabled;
    await lancerDefi();
    const c = window.__appels.filter(a => a[1] === 'defi_creer').map(a => a[2])[0];
    res.creation = c && [c.p_exercice_id === exo.id, c.p_critere, c.p_jours, c.p_debut === auj, c.p_pseudos];
    allerA('reglages'); renderVitrineProfil();
    res.vitrine = [...document.querySelectorAll('#vitrine-badges .badge b')].some(b => b.textContent === 'Vainqueur');
    res.exo = exo.nom;
    return res;
  });
  assert.equal(r.defis, 3, 'un défi mal formé est ignoré');
  assert.deepEqual(r.scores, [[true, 85]], 'seul le score qui a changé est publié');
  assert.equal(r.toast, `@carl t’a dépassé : ${r.exo}Voir`);
  assert.deepEqual(r.gagnes, [true]);
  assert.match(r.fete, /Défi gagné/);
  assert.equal(r.xp, 200);
  assert.equal(r.invitations, 1);
  assert.deepEqual(r.cartes, [3, 1, 0, false]);
  assert.deepEqual(r.moi, [null, '85kg', '655kg']);
  assert.equal(r.coupe, true);
  assert.deepEqual(r.reponse, [{ p_defi: '33333333-3333-4333-8333-333333333333', p_accepte: true }]);
  assert.equal(r.ouverte, true);
  assert.deepEqual(r.creation, [true, 'reps', 7, true, ['carl']]);
  assert.equal(r.vitrine, true);
}));

test('trophées : un badge tout juste gagné est fêté, une seule fois', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    localStorage.setItem('anqaa_trophees', JSON.stringify({ niveau: 1, badges: [] }));
    for (let k = 0; k < 3; k++) { const d = shiftDate(todayStr(), -k), j = getDay(d); j.meals[MEALS[0]].push({ name: 'Pomme', grams: 100, kcal: 52, p: 0, c: 14, f: 0 }); saveData(d); }
    renderApp();
    const fete = document.getElementById('celebration').textContent;
    document.getElementById('celebration').textContent = '';
    renderApp();
    return { fete, encore: document.getElementById('celebration').textContent, memo: JSON.parse(localStorage.getItem('anqaa_trophees')).badges };
  });
  assert.match(r.fete, /Badge débloqué : Série/);
  assert.equal(r.encore, '');
  assert.ok(r.memo.includes('serie'));
}));

test('trophées : un badge déjà gagné n\'est pas refêté quand ses données arrivent après le démarrage', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const d = todayStr(), j = getDay(d); j.meals[MEALS[0]].push({ name: 'Pomme', grams: 100, kcal: 52, p: 0, c: 14, f: 0 }); saveData(d);
    localStorage.setItem('anqaa_trophees', JSON.stringify({ niveau: niveauUtilisateur().n, badges: ['gymbro'] }));
    const fete = () => { const c = document.getElementById('celebration'); const t = c ? c.textContent : ''; if (c) c.textContent = ''; return t; };
    gymbroLiens = [];   // relance : la liste des gymbros n'est pas encore chargée
    renderApp(); const auDemarrage = fete();
    const memo = JSON.parse(localStorage.getItem('anqaa_trophees')).badges;
    gymbroLiens = [{ pseudo: 'carl', sens: 'envoyee', statut: 'acceptee' }];   // elle arrive
    renderApp(); const aLArrivee = fete();
    return { auDemarrage, aLArrivee, memo };
  });
  assert.equal(r.auDemarrage, '');
  assert.ok(r.memo.includes('gymbro'), 'le badge reste mémorisé');
  assert.equal(r.aLArrivee, '', 'pas de fête pour un badge déjà gagné');
}));

test('trophées : l\'arrivée des données au démarrage n\'est pas fêtée', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    renderApp(); // rien de noté : rien de mémorisé
    const avant = localStorage.getItem('anqaa_trophees');
    // Les données arrivent d'un coup (synchronisation) : plusieurs niveaux et badges.
    for (let k = 0; k < 25; k++) { const d = shiftDate(todayStr(), -k), j = getDay(d); j.meals[MEALS[0]].push({ name: 'Pomme', grams: 100, kcal: 52, p: 0, c: 14, f: 0 }); j.eauMl = 4000; saveData(d); }
    for (let k = 0; k < 12; k++) musculationHistorique.push({ id: 'h' + k, date: shiftDate(todayStr(), -k), exercices: [] });
    renderApp(); const premier = (document.getElementById('celebration') || {}).textContent || '';
    localStorage.setItem('anqaa_trophees', JSON.stringify({ niveau: 1, badges: [] }));
    renderApp(); const saut = (document.getElementById('celebration') || {}).textContent || '';
    return { avant, premier, saut };
  });
  assert.deepEqual(r, { avant: null, premier: '', saut: '' });
}));

test("saison exploitée : défis de la semaine dans Activité (un toucher ouvre le passe), l'XP annoncée sur le moment, palier et défi fêtés, arrivée de données et baisse muettes", () => avecAppli({}, async ({ page }) => {
  // Jeudi 26 novembre 2026 : lundi, mardi et mercredi sont dans la semaine.
  await page.clock.setFixedTime(new Date('2026-11-26T12:00:00'));
  const r1 = await page.evaluate(() => {
    const exo = toutesLesExercices().find(e => e.groupe === 'pectoraux');
    window.__seance = (id, date) => ({ id, date, programmeNom: 'Test', debut: Date.now(), fin: Date.now(), dureeMin: 45, maj: Date.now(),
      exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 50, reps: 8, fait: true }] }] });
    musculationHistorique.push(__seance('l1', '2026-11-23'));
    sauvegarderHistorique();
    allerA('seance'); choisirModeSeance('muscu'); renderApp();
    const b = document.querySelector('#vitrine-muscu .saison-bandeau');
    const res = { muscu: !!b, defis: b ? b.querySelectorAll('.sb-defi').length : 0, texte: b ? b.textContent.replace(/\s+/g, ' ') : '' };
    choisirModeSeance('cardio'); renderApp();
    res.cardio = !!document.querySelector('#seance-cardio .saison-bandeau');
    choisirModeSeance('muscu'); renderApp();
    return res;
  });
  assert.deepEqual([r1.muscu, r1.cardio, r1.defis], [true, true, 3]);
  assert.match(r1.texte, /Défis de la semaine.*150 XP avant le palier 1.*Muscu1 \/ 3/);
  await page.click('#vitrine-muscu .saison-bandeau');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => ecranActif), 'reglages', 'le bandeau ouvre le passe, dans Profil');
  const r2 = await page.evaluate(async () => {
    const attendre = ms => new Promise(f => setTimeout(f, ms));
    const c = () => document.getElementById('celebration');
    const lire = () => { const z = c(); const t = z ? z.textContent : ''; if (z) z.textContent = ''; celebrer.derniere = 0; return t; };
    await attendre(900); lire(); recalerXP();
    // Un cardio aujourd'hui : +60 XP (100 → 160), sans palier.
    const j = getDay(todayStr()); j.workouts.push({ type: 'course', time: 30, distance: 5, intensite: 2 }); saveData(todayStr());
    await attendre(900);
    const res = { xp: c().classList.contains('celebration--xp'), barre: !!c().querySelector('.celebration-barre i') };
    res.cardio = lire();
    // Le bandeau d'Activité (caché, on est dans Profil) a suivi, sans nouveau rendu.
    const bandeau = () => document.querySelector('#vitrine-muscu .saison-bandeau').textContent.replace(/\s+/g, ' ');
    res.bandeau1 = bandeau();
    // Une séance mardi : 160 → 260, le palier 1 est fêté (pas l'XP).
    musculationHistorique.push(__seance('m1', '2026-11-24')); sauvegarderHistorique();
    await attendre(900);
    res.palier = lire();
    // Une séance mercredi : 3 séances dans la semaine, défi bouclé (+100 +150) et palier 2, dans une seule fête.
    musculationHistorique.push(__seance('m2', '2026-11-25')); sauvegarderHistorique();
    await attendre(900);
    res.defi = lire();
    res.bandeau2 = bandeau();
    // Des données qui arrivent d'un coup (synchronisation) : rien.
    for (let k = 4; k <= 12; k++) musculationHistorique.push(__seance('s' + k, shiftDate('2026-11-26', -k)));
    sauvegarderHistorique();
    await attendre(900);
    res.synchro = lire();
    // Une séance supprimée : rien.
    musculationHistorique = musculationHistorique.filter(h => h.id !== 'm2'); sauvegarderHistorique();
    await attendre(900);
    res.baisse = lire();
    return res;
  });
  assert.deepEqual([r2.xp, r2.barre], [true, true]);
  assert.match(r2.cardio, /^\+60 XPSéance de cardio90 XP → palier 1$/);
  assert.match(r2.palier, /^Palier 1 atteint !/);
  assert.match(r2.defi, /^Défi réussi : 3 séances de muscu\+250 XP · palier 2 atteint$/);
  assert.match(r2.bandeau1, /90 XP avant le palier 1.*Muscu1 \/ 3/, 'le bandeau suit l\'XP sans attendre un rendu d\'Activité');
  assert.match(r2.bandeau2, /240 XP avant le palier 3.*Muscu\+150 XP/);
  assert.equal(r2.synchro, '', 'une arrivée de données n\'est pas annoncée');
  assert.equal(r2.baisse, '', 'une baisse ne se dit pas');
}));

test("vitrine vivante : un badge se touche (comment l'obtenir, où on en est), progression d'un badge à gagner, niveaux bronze → légende, un nouveau niveau fêté une fois, rien à la première fois", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const exo = toutesLesExercices().find(e => e.groupe === 'pectoraux');
    // Des séances d'il y a un an (saisons passées) : le palier en cours ne bouge pas.
    // (Espacées pour qu'aucune saison passée n'atteigne le palier 25 : le badge Explosif serait gagné.)
    const ajouter = (de, a, pas = 1, depart = 300) => { for (let k = de; k < a; k++) musculationHistorique.push({ id: 'v' + k, date: shiftDate(todayStr(), -depart - (k - de) * pas), programmeNom: 'T', exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 40, reps: 10, fait: true }] }] }); };
    const fete = () => { const c = document.getElementById('celebration'); const t = c ? c.textContent : ''; if (c) c.textContent = ''; return t; };
    ajouter(0, 12);
    allerA('reglages'); renderVitrineProfil();
    const badge = cle => document.querySelectorAll('#vitrine-badges .badge')[badgesVitrine.findIndex(x => x.cle === cle)];
    const res = {
      seances: [badge('seances').tagName, badge('seances').querySelector('.med em').textContent, badge('seances').querySelector('.med').hasAttribute('data-metal')],
      hydrate: [badge('eau').classList.contains('verrou'), !!badge('eau').querySelector('.badge-barre')]
    };
    badge('seances').click();
    res.fiche = [document.getElementById('feuille-badge').classList.contains('show'), document.getElementById('badge-fiche').textContent.replace(/\s+/g, ' ')];
    fermerFeuilles(); fete();
    // 50 séances : niveau Argent, fêté une fois.
    ajouter(12, 50, 1, 312);
    renderVitrineProfil(); res.argent = fete();
    renderVitrineProfil(); res.encore = fete();
    res.memo = JSON.parse(localStorage.getItem('anqaa_trophees')).niveaux.seances;
    // Mémoire d'avant les niveaux (version précédente) : 100 séances, rien n'est fêté.
    const m = JSON.parse(localStorage.getItem('anqaa_trophees')); delete m.niveaux; localStorage.setItem('anqaa_trophees', JSON.stringify(m));
    ajouter(50, 100, 3, 360);
    renderVitrineProfil(); res.premiere = fete();
    res.or = [badgesVitrine.find(x => x.cle === 'seances').nom, JSON.parse(localStorage.getItem('anqaa_trophees')).niveaux.seances];
    return res;
  });
  assert.deepEqual(r.seances, ['BUTTON', 'Bronze', true]);
  assert.deepEqual(r.hydrate, [true, true], 'un badge à gagner montre sa progression');
  assert.equal(r.fiche[0], true);
  assert.match(r.fiche[1], /SéancesNiveau Bronze · 1 sur 5 Chaque séance de musculation enregistrée compte.*12 \/ 50 séances pour le niveau Argent/);
  assert.match(r.argent, /^Séances : niveau Argent/);
  assert.equal(r.encore, '');
  assert.equal(r.memo, 2);
  assert.equal(r.premiere, '', 'la première fois avec les niveaux, rien n\'est fêté');
  assert.deepEqual(r.or, ['Centurion', 3]);
}));

test("bilan de saison : depuis le passe (saison en cours et passées), et ouvert une seule fois à l'arrivée d'une nouvelle saison", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(f => setTimeout(f, ms));
    const exo = toutesLesExercices().find(e => e.groupe === 'pectoraux');
    const seance = (id, date) => ({ id, date, programmeNom: 'T', exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 40, reps: 10, fait: true }] }] });
    const prec = saisonDe(shiftDate(saisonDe(todayStr()).debut, -1));
    // La saison d'avant : 4 séances et 2 pesées ; celle-ci : une séance.
    for (let k = 0; k < 4; k++) musculationHistorique.push(seance('p' + k, shiftDate(prec.debut, 2 * k)));
    for (const k of [1, 3]) { const d = shiftDate(prec.debut, k), j = getDay(d); j.weight = 80; saveData(d); }
    musculationHistorique.push(seance('c1', todayStr()));
    allerA('reglages'); renderVitrineProfil();
    const res = { prec: prec.nom + ' ' + prec.annee, pilules: [...document.querySelectorAll('#vitrine-badges .sp-bilan')].map(b => b.textContent.replace(/\s+/g, ' ').trim()) };
    document.querySelectorAll('#vitrine-badges .sp-bilan')[1].click();
    res.fiche = [document.getElementById('feuille-bilan-saison').classList.contains('show'), document.getElementById('bilan-saison-contenu').textContent.replace(/\s+/g, ' ')];
    fermerFeuilles();
    // La saison change : la dernière vue était la précédente.
    const m = JSON.parse(localStorage.getItem('anqaa_trophees')); m.saison = prec.id; m.palier = 3; localStorage.setItem('anqaa_trophees', JSON.stringify(m));
    renderVitrineProfil();
    res.fete = document.getElementById('celebration').textContent;
    await attendre(1300);
    res.auto = [document.getElementById('feuille-bilan-saison').classList.contains('show'), document.getElementById('bilan-saison-contenu').textContent.replace(/\s+/g, ' ')];
    fermerFeuilles();
    renderVitrineProfil(); await attendre(1300);
    res.uneFois = document.getElementById('feuille-bilan-saison').classList.contains('show');
    return res;
  });
  assert.equal(r.pilules.length, 2);
  assert.match(r.pilules[0], /^\S+En cours · palier 0 ›$/);
  assert.ok(r.pilules[1].startsWith(r.prec), r.pilules[1]);
  assert.equal(r.fiche[0], true);
  assert.match(r.fiche[1], new RegExp(`Saison terminée.*Saison ${r.prec}.*4séances de muscu.*2pesées`));
  assert.match(r.fete, /^Nouvelle saison/);
  assert.equal(r.auto[0], true, 'le bilan de la saison passée s\'ouvre de lui-même');
  assert.match(r.auto[1], new RegExp(`Saison ${r.prec}.*C'est parti`));
  assert.equal(r.uneFois, false, 'une seule fois');
}));

test('animations : les chiffres défilent jusqu\'à leur valeur exacte', () => avecAppli({ animations: true }, async ({ page }) => {
  await page.evaluate(() => { const j = getDay(todayStr()); j.meals[MEALS[1]].push({ name: 'Riz', grams: 100, kcal: 1234, p: 3, c: 28, f: 0 }); saveData(todayStr()); allerA('repas'); renderApp(); });
  await page.waitForFunction(() => document.getElementById('total-kcals').textContent.replace(/\s/g, '') === '1234');
  await page.evaluate(() => { allerA('seance'); choisirModeSeance('cardio'); });
  await page.waitForFunction(() => /^0/.test(document.querySelector('#seance-cardio .cardio-gros').textContent));
}));

test('bouton + : l\'action utile de chaque écran', () => avecAppli({}, async ({ page }) => {
  const ouvert = () => page.evaluate(() => [...document.querySelectorAll('.feuille.show, .modal.show')].map(m => m.id).join(','));
  const fermer = () => page.evaluate(() => { fermerFeuilles(); document.querySelectorAll('.modal.show').forEach(m => fermerModal(m.id)); });
  await page.evaluate(() => { musculationProgrammes.push({ id: 'pz', nom: 'Jambes', exercices: [], maj: Date.now() }); allerA('repas'); });
  await page.click('#onglet-plus'); assert.equal(await ouvert(), 'feuille-repas'); await fermer();
  await page.evaluate(() => { allerA('seance'); choisirModeSeance('muscu'); });
  assert.equal(await page.getAttribute('#onglet-plus', 'aria-label'), 'Lancer une séance');
  await page.click('#onglet-plus'); assert.equal(await ouvert(), 'feuille-activite');
  assert.match(await page.textContent('#opt-seance-jour'), /Séance du jour\s*Jambes/);
  await page.click('#opt-seance-jour'); assert.equal(await ouvert(), 'apercu-programme-modal'); await fermer();
  await page.evaluate(() => choisirModeSeance('cardio'));
  await page.click('#onglet-plus'); assert.equal(await ouvert(), 'modal-cardio'); await fermer();
  // Progrès : pas de + (grisé, rien ne s'ouvre), sur tous les onglets.
  for (const o of ['resume', 'poids', 'muscu']) {
    await page.evaluate(o => ouvrirStats(o), o);
    assert.equal(await page.isDisabled('#onglet-plus'), true);
    await page.evaluate(() => actionPlus()); assert.equal(await ouvert(), '');
  }
  // Profil : pas de + non plus (masqué, à sa place), comme sur la barre native.
  await page.evaluate(() => allerA('reglages'));
  assert.equal(await page.isDisabled('#onglet-plus'), true);
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('onglet-plus')).visibility), 'hidden');
  // Séance en cours : plein écran, barre d'onglets cachée ; l'ajout d'exercice
  // passe par le bouton de la séance, « Réduire » ramène à l'écran d'avant.
  await page.evaluate(() => { allerA('seance'); choisirModeSeance('muscu'); demarrerSeanceLibre(); });
  assert.equal(await page.getAttribute('#onglet-plus', 'aria-label'), 'Ajouter un exercice');
  assert.equal(await page.evaluate(() => document.body.classList.contains('mode-seance')), true);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.onglets')).pointerEvents), 'none');
  await page.click('#seance-vue-active button:has-text("Ajouter un exercice")'); assert.equal(await ouvert(), 'picker-exercices-modal'); await fermer();
  await page.click('.seance-reduire');
  assert.deepEqual(await page.evaluate(() => [ecranActif, document.body.classList.contains('mode-seance'), document.getElementById('bandeau-seance-flottant').classList.contains('hidden')]), ['reglages', false, false]);
  await page.click('#bandeau-seance-flottant');
  assert.deepEqual(await page.evaluate(() => [ecranActif, document.body.classList.contains('mode-seance')]), ['seance', true]);
}));

test("séance en cours : en-tête (chrono, avancée, corps) et un mini-cadran par muscle", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    musculationProgrammes.push({ id: 'pc', nom: 'Push', exercices: [{ exerciceId: exo.id, series: [{ poids: 60, reps: 8 }, { poids: 60, reps: 8 }, { poids: 60, reps: 8 }] }], maj: Date.now() });
    allerA('seance'); demarrerSeance('pc');
    basculerSerieSession(0, 0);
    const res = {};
    res.titre = document.getElementById('titre-session-modal').textContent;
    res.chrono = /^\d+:\d{2}$/.test(document.getElementById('session-chrono').textContent);
    res.avancee = document.querySelector('#session-progression .sh-prog-t').textContent.replace(/\s+/g, ' ').trim();
    res.corps = !!document.querySelector('#session-corps svg.corps-svg');
    const c = document.querySelector('#session-zones .mc');
    res.cadran = [c.querySelector('.mc-n').textContent, c.querySelector('.mc-a').textContent];
    c.click();
    res.detail = document.querySelector('#session-zones .mc-detail').textContent;
    document.querySelector('#session-zones .mc').click();
    res.ferme = !document.querySelector('#session-zones .mc-detail');
    basculerCorpsSession();
    res.agrandi = document.getElementById('session-entete').classList.contains('agrandi');
    return res;
  });
  assert.equal(r.titre, 'Push');
  assert.ok(r.chrono, 'chrono en minutes:secondes');
  assert.equal(r.avancee, '1/3 séries · exo 1/1');
  assert.ok(r.corps);
  assert.deepEqual(r.cadran, ['Pectoraux', '+1 auj.']);
  assert.match(r.detail, /^Pectoraux · .* dont 1 aujourd'hui\./);
  assert.ok(r.ferme);
  assert.ok(r.agrandi);
}));

test('vidéos HD : préchargées au démarrage de la séance, reprises telles quelles par la fiche et l\'agrandissement', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    // Une vidéo ajoutée à un exercice créé par l'utilisateur (plus aucune vidéo tierce par défaut ; un exercice de
    // la bibliothèque, lui, montre son mouvement en 3D même s'il a une vidéo : voir le test suivant).
    musculationExosPerso.push({ id: 'perso-filme', nom: 'Exercice maison filmé', groupe: 'biceps', secondaires: [], materiel: 'haltere', perso: true, video: 'https://exemple.fr/demo.mp4' });
    const exo = trouverExercice('perso-filme');
    const url = videoExercice(exo).video;
    musculationProgrammes.push({ id: 'pv', nom: 'Test', exercices: [{ exerciceId: exo.id, series: [{ poids: 20, reps: 8 }] }], maj: Date.now() });
    allerA('seance'); demarrerSeance('pv');
    const prechargee = videosHD.get(url);
    afficherFicheExerciceBiblio(exo.id);
    const fiche = document.querySelector('#fiche-exercice-container video.hd');
    agrandirVideoExercice(exo.id);
    const zoom = document.querySelector('#video-zoom-media video.hd');
    fermerVideoExercice();
    return { prechargee: !!prechargee, memeFiche: fiche === prechargee, memeZoom: zoom === prechargee,
      revenue: document.querySelector('#fiche-exercice-container video.hd') === prechargee, src: fiche && fiche.getAttribute('src') === url };
  });
  assert.deepEqual(r, { prechargee: true, memeFiche: true, memeZoom: true, revenue: true, src: true });
}));

test("toute copie de SmartWorkout est reconnue à son adresse et écartée", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => ({
    copies: ['https://cdn.exemple.com/smartworkout/x.mp4', 'https://smart-workout.b-cdn.net/v.mp4', 'https://api.smartworkout.app/asset/video/1.mp4'].map(mediaTiersInterdit),
    autre: mediaTiersInterdit('https://videos.exemple.fr/squat.mp4')
  }));
  assert.deepEqual([r.copies, r.autre], [[true, true, true], false]);
}));

test("bêta : les fiches montrent la vidéo SmartWorkout (copie dans l'appli, source citée, aucun lien vers leurs serveurs), l'agrandissement aussi ; un exercice maison n'en a pas", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const res = { beta: VIDEOS_SW_BETA };
    afficherFicheExerciceBiblio('sw-crunch-avec-ramene-de-genoux'); choisirOngletFiche('technique');
    const f = document.getElementById('fiche-exercice-container');
    const place = f.querySelector('.fiche-exo-video .hd-place, .fiche-exo-video video');
    res.url = place && (place.dataset.url || place.getAttribute('src'));
    res.source = { texte: (f.querySelector('.fiche-exo-note-source') || {}).textContent || '', lien: !!f.querySelector('.fiche-exo-note-source a'), smartworkoutEnLigne: /smartworkout\.app/i.test(f.innerHTML) };
    fermerModal('fiche-exercice-modal');
    agrandirVideoExercice('sw-crunch-avec-ramene-de-genoux');
    res.zoom = /assets\/videos-sw\/[0-9a-f-]+\.mp4/.test(document.getElementById('video-zoom-media').innerHTML);
    fermerVideoExercice();
    res.maison = videoExercice({ id: 'maison', nom: 'Maison', groupe: 'biceps', perso: true });
    // Lien SmartWorkout posé dans Administration (exercice de la base sans entrée dans la table) : la copie locale et son
    // aperçu local servent de vidéo et de miniature (sans aperçu, l'iPhone laisse la case vide).
    const idv = VIDEOS_SMARTWORKOUT['sw-crunch-avec-ramene-de-genoux'][0];
    const corrige = { id: 'e9999', nom: 'Corrigé', groupe: 'abdos', materiel: 'poids_corps', video: 'https://api.smartworkout.app/asset/video/' + idv + '.mp4' };
    res.lienAdmin = { video: videoExercice(corrige).video, miniature: medaillonExercice(corrige).slice(0, 120),
      inconnu: videoExercice({ id: 'e9998', nom: 'Inconnu', video: 'https://api.smartworkout.app/asset/video/00000000-0000-0000-0000-000000000000.mp4' }) };
    VIDEOS_SW_BETA = false;
    res.horsBeta = videoExercice(trouverExercice('sw-crunch-avec-ramene-de-genoux'));
    return res;
  });
  assert.equal(r.beta, true);
  assert.match(r.url, /^assets\/videos-sw\/[0-9a-f-]+\.mp4$/);   // copie locale (autorisation déclarée), lue sans attendre
  assert.ok(require('node:fs').statSync(require('node:path').join(__dirname, '..', r.url)).size > 5000);
  assert.deepEqual([/Vidéo : SmartWorkout/.test(r.source.texte), r.source.lien, r.source.smartworkoutEnLigne], [true, false, false]);
  assert.deepEqual([r.zoom, r.maison, r.horsBeta], [true, null, null]);
  assert.match(r.lienAdmin.video, /^assets\/videos-sw\/[0-9a-f-]+\.mp4$/);
  assert.match(r.lienAdmin.miniature, /^<img [^>]*src="assets\/videos-sw\/[0-9a-f-]+\.jpg"/);
  assert.equal(r.lienAdmin.inconnu, null);   // un lien SmartWorkout sans copie dans l'appli n'est jamais lu en ligne
}));

test("séance : aucune vidéo en boucle ni préchargée pour les exercices SmartWorkout ; cocher une série ne crée aucune balise vidéo (l'iPhone se figeait à chaque toucher)", () => avecAppli({ animations: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const ids = toutesLesExercices().filter(e => !e.perso && estVideoSmartWorkout(videoExercice(e))).slice(0, 4).map(e => e.id);
    musculationProgrammes.push({ id: 'pvid', nom: 'Vidéos', exercices: ids.map(id => ({ exerciceId: id, series: [{ poids: 20, reps: 10 }, { poids: 20, reps: 10 }] })), maj: Date.now() });
    const creees = [];
    const creer = Document.prototype.createElement;
    document.createElement = function (t, ...a) { if (String(t).toLowerCase() === 'video') creees.push(t); return creer.call(this, t, ...a); };
    allerA('seance'); demarrerSeance('pvid');
    await new Promise(ok => setTimeout(ok, 900));
    const res = { exos: ids.length, videos: document.querySelectorAll('#session-exercices-container video').length,
      apercus: document.querySelectorAll('#session-exercices-container .exo-ligne-vignette img.vignette-sw').length,
      bouclesDifferees: document.querySelectorAll('#session-exercices-container img.vignette-differee').length,
      prechargees: videosHDAttente.length + [...videosHD.keys()].filter(u => u.startsWith(SW_LOCAL)).length };
    validerPaveSerie(0, 0); validerPaveSerie(0, 1);
    await new Promise(ok => setTimeout(ok, 900));
    res.videosApres = document.querySelectorAll('#session-exercices-container video').length;
    res.creees = creees.length;
    document.createElement = creer;
    return res;
  });
  assert.equal(r.exos, 4);
  assert.deepEqual([r.videos, r.apercus, r.bouclesDifferees, r.prechargees, r.videosApres, r.creees], [0, 4, 0, 0, 0, 0]);
}));

test("bêta : dans les listes, l'aperçu SmartWorkout s'anime (sa vidéo locale en boucle par-dessus, quatre au plus) ; image fixe en mouvement réduit", () => avecAppli({ animations: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const res = { html: medaillonExercice(trouverExercice('sw-crunch-avec-ramene-de-genoux')) };
    ouvrirBibliotheque();
    await new Promise(ok => setTimeout(ok, 2500));
    const vids = [...document.querySelectorAll('#picker-liste-exercices video.vignette-video')];
    res.boucles = vids.length; res.jouent = vids.filter(v => v.classList.contains('prete')).length;
    res.cachees = vids.filter(v => getComputedStyle(v).opacity === '0').length;
    res.sources = vids.slice(0, 2).map(v => v.getAttribute('src'));
    // Les vidéos sont en H.264 : tous les navigateurs des téléphones le lisent, pas forcément celui d'une machine de tests.
    res.h264 = document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E"') !== '';
    fermerModal('picker-exercices-modal');
    return res;
  });
  assert.match(r.html, /^<img class="vignette-sw vignette-differee" src="assets\/videos-sw\/[0-9a-f-]+\.jpg"[^>]* data-video="assets\/videos-sw\/[0-9a-f-]+\.mp4"/);
  assert.ok(r.boucles >= 1 && r.boucles <= 4, 'de une à quatre boucles : ' + r.boucles);
  if (r.h264) assert.ok(r.jouent >= 1, 'au moins une boucle joue');
  // Un navigateur qui ne sait pas lire ce format ne montre aucune boucle : l'image fixe reste, rien de noir ni de vide.
  else assert.ok(r.jouent === 0 && r.cachees === r.boucles, `sans lecture possible, l'image fixe reste : ${JSON.stringify(r)}`);
  r.sources.forEach(src => assert.match(src, /^assets\/videos-sw\/[0-9a-f-]+\.mp4$/));
}));

test("frictions : confirmation de l'appli (plus de fenêtre du navigateur), série supprimée avec Annuler, quantité prête à taper, mot de passe plus gardé", () => avecAppli({}, async ({ page, dialogues }) => {
  // Vraie fenêtre de l'appli : Abandonner une séance demande confirmation.
  await page.evaluate(() => {
    confirmer = window.__confirmerReel; informer = window.__informerReel;
    const exo = toutesLesExercices()[0];
    musculationProgrammes.push({ id: 'pf', nom: 'Test', exercices: [{ exerciceId: exo.id, series: [{ poids: 20, reps: 8 }, { poids: 20, reps: 8 }] }], maj: Date.now() });
    allerA('seance'); demarrerSeance('pf');
    abandonnerSeance();
  });
  await page.waitForSelector('#modal-dialogue.show');
  assert.match(await page.textContent('#dialogue-texte'), /Abandonner cette séance/);
  assert.equal(await page.textContent('#dialogue-oui'), 'Abandonner');
  await page.click('#dialogue-non');
  assert.ok(await page.evaluate(() => !!musculationSessionActive), 'Annuler garde la séance');
  // alert() passe aussi par la fenêtre de l'appli.
  await page.evaluate(() => alert('Bonjour'));
  await page.waitForSelector('#modal-dialogue.show');
  assert.equal(await page.isHidden('#dialogue-non'), true);
  await page.click('#dialogue-oui');
  // Série supprimée tout de suite, avec Annuler.
  await page.evaluate(() => retirerSerieSession(0, 1));
  assert.equal(await page.evaluate(() => musculationSessionActive.exercices[0].series.length), 1);
  await page.click('#toast-annuler button');
  assert.equal(await page.evaluate(() => musculationSessionActive.exercices[0].series.length), 2);
  // Aliment choisi : la quantité est sélectionnée, prête à être remplacée.
  const q = await page.evaluate(() => {
    ouvrirManuel('lunch');
    selectionnerProduitOFF({ name: 'Riz cuit', nutriments: { 'energy-kcal_100g': 130 } });
    const c = document.activeElement;
    return { id: c.id, tout: c.selectionStart === 0 && c.selectionEnd === c.value.length };
  });
  assert.deepEqual(q, { id: 'man-grams', tout: true });
  // « Se souvenir de moi » : plus de case, plus de mot de passe gardé.
  const mdp = await page.evaluate(() => {
    localStorage.setItem('mc_identifiants_sauvegardes', JSON.stringify({ email: 'a@b.fr', mdp: 'secret' }));
    tenterConnexionAutomatique();
    return { reste: localStorage.getItem('mc_identifiants_sauvegardes'), caseSouvenir: !!document.getElementById('compte-souvenir') };
  });
  assert.deepEqual(mdp, { reste: null, caseSouvenir: false });
  assert.equal(dialogues.length, 0, 'aucune fenêtre du navigateur');
}));

test('séance : pavé de saisie à la salle (− / +, pas selon le matériel, valider)', () => avecAppli({}, async ({ page }) => {
  const r0 = await page.evaluate(() => {
    const exo = toutesLesExercices().find(e => e.materiel === 'barre');
    musculationHistorique.push({ id: 'h1', date: shiftDate(todayStr(), -2), exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 60, reps: 8, fait: true }, { poids: 60, reps: 8, fait: true }] }] });
    allerA('seance'); demarrerSeanceLibre(); ajouterExerciceASession(exo.id);
    const s = musculationSessionActive.exercices[0].series; s.forEach(x => { x.poids = null; x.reps = null; }); renderSessionModal();
    return { paves: document.querySelectorAll('.serie-pave').length, poids: document.getElementById('pave-poids-0_0').value, reps: document.getElementById('pave-reps-0_0').value,
      ligne: !!document.getElementById('serie-poids-0_0'), titre: document.querySelector('#pave-0_0 .pave-titre').textContent,
      prec: document.querySelector('#pave-0_0 .pave-prec').textContent, numero: !!document.querySelector('#pave-0_0 .serie-num-btn'), typeBouton: document.querySelector('#pave-0_0 .pave-titre').tagName };
  });
  // Pré-rempli avec la dernière perf, un seul pavé (la série à faire), qui
  // remplace sa ligne : numéro, perf précédente et validation sont dedans.
  assert.deepEqual(r0, { paves: 1, poids: '60', reps: '8', ligne: false, titre: 'Série 1', prec: 'Préc. 60kg×8', numero: false, typeBouton: 'BUTTON' });
  const plus = '#pave-0_0 .pave-champ:has(#pave-poids-0_0) .pave-btn:last-of-type';
  await page.click(plus); await page.click(plus);
  await page.click('#pave-0_0 .pave-champ:has(#pave-reps-0_0) .pave-btn:first-of-type');
  let r = await page.evaluate(() => ({ poids: document.getElementById('pave-poids-0_0').value, valeur: musculationSessionActive.exercices[0].series[0].poids, reps: document.getElementById('pave-reps-0_0').value }));
  assert.deepEqual(r, { poids: '65', valeur: 65, reps: '7' }); // barre : 2,5 kg par pas
  await page.click('#pave-0_0 .pave-valider');
  r = await page.evaluate(() => ({ fait: musculationSessionActive.exercices[0].series[0].fait, valeurs: [musculationSessionActive.exercices[0].series[0].poids, musculationSessionActive.exercices[0].series[0].reps], pave: !!document.getElementById('pave-0_1'), suivant: document.getElementById('pave-poids-0_1').value, ligne: !!document.getElementById('serie-poids-0_0') }));
  // Validée ; le pavé passe à la série suivante, qui reprend la charge ; la série faite redevient une ligne.
  assert.deepEqual(r, { fait: true, valeurs: [65, 7], pave: true, suivant: '65', ligne: true });
  // Toucher le chiffre pour taper une valeur (virgule acceptée).
  await page.fill('#pave-poids-0_1', '72,5');
  await page.press('#pave-poids-0_1', 'Enter');
  await page.locator('#pave-poids-0_1').evaluate(el => el.blur());
  r = await page.evaluate(() => ({ valeur: musculationSessionActive.exercices[0].series[1].poids, affiche: document.getElementById('pave-poids-0_1').value }));
  assert.deepEqual(r, { valeur: 72.5, affiche: '72,5' });
  // « Série 2 ▾ » ouvre le type de série.
  await page.click('#pave-0_1 .pave-titre');
  await page.click('#menu-technique-popup button[onclick="choisirTechniqueMenu(\'degressif\')"]');
  r = await page.evaluate(() => ({ technique: musculationSessionActive.exercices[0].series[1].technique, titre: document.querySelector('#pave-0_1 .pave-titre').textContent }));
  assert.deepEqual(r, { technique: 'degressif', titre: 'Série 2 · Dégressif' });
}));

test('séance : au poids du corps aucune charge n\'est demandée ; une tenue se note en secondes, au chronomètre', () => avecAppli({}, async ({ page }) => {
  const r0 = await page.evaluate(async () => {
    allerA('seance'); await demarrerSeanceLibre();
    ['e115', 'e13', 'e1'].forEach(id => ajouterExerciceASession(id));   // Planche, Pompe, Développé couché avec barre
    musculationSessionActive.exercices.forEach(e => { e.replie = false; });
    renderSessionModal();
    const bloc = i => document.querySelectorAll('.session-exo-bloc')[i];
    const entete = i => [...bloc(i).querySelectorAll('.serie-entete span')].map(x => x.textContent.trim()).filter(Boolean);
    return {
      planche: { charge: !!document.getElementById('pave-poids-0_0'), duree: document.getElementById('pave-reps-0_0').value, libelle: bloc(0).querySelector('.pave-champ small').textContent,
        unite: document.getElementById('pave-unite-reps-0_0').textContent, chrono: bloc(0).querySelector('.pave-chrono span').textContent, lest: !!bloc(0).querySelector('.pave-lest'),
        entete: entete(0), tempo: !!document.getElementById('tempo-seance-0'), objectif: document.getElementById('objectif-seance-0').placeholder, ligneCharge: !!document.getElementById('serie-poids-0_1') },
      pompe: { charge: !!document.getElementById('pave-poids-1_0'), libelle: bloc(1).querySelector('.pave-champ small').textContent, lest: bloc(1).querySelector('.pave-lest').textContent, entete: entete(1), tempo: !!document.getElementById('tempo-seance-1') },
      couche: { charge: !!document.getElementById('pave-poids-2_0'), libelles: [...bloc(2).querySelectorAll('.pave-champ small')].map(x => x.textContent), entete: entete(2), ligneCharge: !!document.getElementById('serie-poids-2_1') }
    };
  });
  assert.deepEqual(r0.planche, { charge: false, duree: '30', libelle: 'Durée', unite: 's', chrono: 'Chronomètre', lest: false, entete: ['Série', 'Préc.', 'Sec.'], tempo: false, objectif: '30-60', ligneCharge: false });
  assert.deepEqual(r0.pompe, { charge: false, libelle: 'Répétitions', lest: '+ Ajouter un lest', entete: ['Série', 'Préc.', 'Reps'], tempo: true });
  // Un exercice chargé ne change pas : charge et répétitions.
  assert.deepEqual(r0.couche, { charge: true, libelles: ['Charge', 'Répétitions'], entete: ['Série', 'Préc.', 'Kg', 'Reps'], ligneCharge: true });

  // La durée se règle de 5 s en 5 s, ou se tape : « 1:30 » vaut 90 secondes, dites en clair sous le chiffre.
  await page.click('#pave-0_0 .pave-champ:has(#pave-reps-0_0) .pave-btn:last-of-type');
  let r = await page.evaluate(() => ({ valeur: musculationSessionActive.exercices[0].series[0].reps, affiche: document.getElementById('pave-reps-0_0').value }));
  assert.deepEqual(r, { valeur: 35, affiche: '35' });
  await page.fill('#pave-reps-0_0', '1:30');
  await page.locator('#pave-reps-0_0').evaluate(el => el.blur());
  r = await page.evaluate(() => ({ valeur: musculationSessionActive.exercices[0].series[0].reps, affiche: document.getElementById('pave-reps-0_0').value, unite: document.getElementById('pave-unite-reps-0_0').textContent }));
  assert.deepEqual(r, { valeur: 90, affiche: '90', unite: 's · 1 min 30' });

  // Le chronomètre part au toucher ; à l'arrêt, la durée écoulée devient celle de la série.
  await page.click('#pave-chrono-0_0');
  r = await page.evaluate(() => {
    const set = musculationSessionActive.exercices[0].series[0];
    const marche = !!set.chrono && document.getElementById('pave-chrono-0_0').classList.contains('pave-chrono--marche');
    set.chrono = Date.now() - 42400;   // 42 secondes ont passé
    document.getElementById('pave-chrono-0_0').dataset.chrono = set.chrono;
    majChronosTenue();
    return { marche, texte: document.querySelector('#pave-chrono-0_0 span').textContent };
  });
  assert.deepEqual(r, { marche: true, texte: '0:42 · Arrêter' });
  await page.click('#pave-chrono-0_0');
  r = await page.evaluate(() => ({ reps: musculationSessionActive.exercices[0].series[0].reps, chrono: musculationSessionActive.exercices[0].series[0].chrono, affiche: document.getElementById('pave-reps-0_0').value }));
  assert.deepEqual(r, { reps: 42, chrono: undefined, affiche: '42' });
  // Valider pendant que le chronomètre tourne l'arrête et note la durée ; pas de « reps en réserve » pour une tenue.
  await page.click('#pave-chrono-0_0');
  await page.evaluate(() => { musculationSessionActive.exercices[0].series[0].chrono = Date.now() - 65300; });
  await page.click('#pave-0_0 .pave-valider');
  r = await page.evaluate(() => {
    const s = musculationSessionActive.exercices[0].series[0];
    return { fait: s.fait, poids: s.poids, reps: s.reps, chrono: 'chrono' in s, rir: !!document.querySelector('.rir-bande'), ligne: document.getElementById('serie-reps-0_0').value, suivant: document.getElementById('pave-reps-0_1').value };
  });
  assert.deepEqual(r, { fait: true, poids: 0, reps: 65, chrono: false, rir: false, ligne: '65', suivant: '65' });

  // Pompes : « Ajouter un lest » fait apparaître la charge, appelée lest ; sans lui, la série ne note que les répétitions.
  await page.evaluate(() => document.querySelectorAll('.session-exo-bloc')[1].querySelector('.pave-lest').click());
  r = await page.evaluate(() => {
    const bloc = document.querySelectorAll('.session-exo-bloc')[1];
    return { libelles: [...bloc.querySelectorAll('.pave-champ small')].map(x => x.textContent), entete: [...bloc.querySelectorAll('.serie-entete span')].map(x => x.textContent.trim()).filter(Boolean), bouton: !!bloc.querySelector('.pave-lest') };
  });
  assert.deepEqual(r, { libelles: ['Lest', 'Répétitions'], entete: ['Série', 'Préc.', 'Lest', 'Reps'], bouton: false });
}));

test('exercices sans charge : la série se dit en répétitions ou en durée, et un record se bat sans kilos', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const jour = n => shiftDate(todayStr(), -n);
    const seance = (id, n, exoId, series) => ({ id, date: jour(n), debut: Date.now() - n * 86400000, exercices: [{ exerciceId: exoId, nom: trouverExercice(exoId).nom, series: series.map(([poids, reps]) => ({ poids, reps, fait: true })) }] });
    musculationHistorique.push(
      seance('p2', 2, 'e115', [[0, 75], [0, 60]]), seance('p9', 9, 'e115', [[0, 60], [0, 45]]),
      seance('q2', 2, 'e13', [[0, 15], [0, 12]]), seance('q9', 9, 'e13', [[0, 12], [0, 12]]),
      seance('t2', 2, 'e20', [[0, 14]]), seance('t9', 9, 'e20', [[10, 6]]),
      seance('c2', 2, 'e1', [[80, 8]]), seance('c9', 9, 'e1', [[75, 8]]));
    musculationHistorique.sort((a, b) => b.date.localeCompare(a.date));
    const planche = trouverExercice('e115'), pompe = trouverExercice('e13'), traction = trouverExercice('e20'), couche = trouverExercice('e1');
    const b = meilleur1RM('e115'), c = meilleur1RM('e1');
    const h = id => musculationHistorique.find(x => x.id === id);
    // En séance : une planche plus longue que jamais est un record, dit en durée.
    allerA('seance'); await demarrerSeanceLibre(); ajouterExerciceASession('e115');
    const set = musculationSessionActive.exercices[0].series[0];
    set.reps = 80; set.poids = 0; basculerSerieSession(0, 0);
    return {
      mesures: [mesureExercice(planche), mesureExercice(pompe), mesureExercice(couche), mesureExercice(trouverExercice('e153')), mesureExercice(trouverExercice('e211')), mesureExercice(null)].map(m => [m.sansCharge, m.temps, m.aPart].map(Number).join('')),
      textes: [texteSerie(planche, 0, 45), texteSerie(planche, 0, 90), texteSerie(pompe, 0, 12), texteSerie(traction, 10, 6), texteSerie(couche, 80, 8), texteSerie(trouverExercice('sw-planche-avec-poids'), 20, 45), texteSerie(pompe, null, null)],
      durees: [texteDuree(59), texteDuree(60), texteDuree(125), texteDuree(3900), lireDuree('90'), lireDuree('1:30'), lireDuree('2 min'), lireDuree('1 min 05'), lireDuree('abc')],
      meilleure: [b.reps, b.poids, c.poids, c.reps, c.valeur === unRmEstime(80, 8)],
      // Tractions : 14 au poids du corps valent mieux que 6 avec 10 kg de lest ; plus de répétitions vaut toujours plus.
      ordre: [valeurSerie(traction, 0, 14) > valeurSerie(traction, 10, 6), valeurSerie(pompe, 0, 40) > valeurSerie(pompe, 0, 30), valeurSerie(planche, 0, 0), valeurSerie(couche, 0, 10)],
      pastilles: [recordsExerciceSeance(musculationHistorique, h('p2'), h('p2').exercices[0]), recordsExerciceSeance(musculationHistorique, h('q2'), h('q2').exercices[0]), recordsExerciceSeance(musculationHistorique, h('c2'), h('c2').exercices[0])],
      tableau: tableSeriesHTML(h('p2').exercices[0]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      tableauCharge: tableSeriesHTML(h('c2').exercices[0]).includes('1RM est.'),
      record: { fait: set.fait, record: set.record === true, ligne: document.querySelector('.serie-record').textContent.trim() },
      fiche: resumeFicheHTML('e115', musculationHistorique).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '),
      ficheCharge: resumeFicheHTML('e1', musculationHistorique).includes('1RM estimé')
    };
  });
  // sansCharge, temps, à part : planche, pompe, développé couché, tractions lestées, vélo, exercice inconnu.
  assert.deepEqual(r.mesures, ['111', '101', '000', '000', '111', '000']);
  assert.deepEqual(r.textes, ['45 s', '1 min 30', '12 reps', '+10 kg × 6', '80 kg × 8', '20 kg · 45 s', '— reps']);
  assert.deepEqual(r.durees, ['59 s', '1 min', '2 min 05', '1 h 05', 90, 90, 120, 65, null]);
  assert.deepEqual(r.meilleure, [75, 0, 80, 8, true], 'la meilleure planche est la plus longue ; avec une charge, le 1RM estimé ne change pas');
  assert.deepEqual(r.ordre, [true, true, 0, 0]);
  assert.deepEqual(r.pastilles, [['DURÉE'], ['RÉPS'], ['1RM', 'POIDS', 'VOL']]);
  assert.equal(r.tableau, 'Série Durée 1 1 min 15 2 1 min');
  assert.equal(r.tableauCharge, true);
  assert.deepEqual(r.record, { fait: true, record: true, ligne: 'Nouveau record · 1 min 20' });
  assert.ok(r.fiche.includes('Tenue la plus longue 1 min 15') && r.fiche.includes('Meilleure séance (temps total) 2 min 15') && !r.fiche.includes('1RM estimé') && !r.fiche.includes('Charge la plus lourde'), r.fiche);
  assert.equal(r.ficheCharge, true);
}));

test('bibliothèque : chaque exercice dit s\'il se charge et s\'il se chronomètre ; le programme suit', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const tous = toutesLesExercices(), nom = n => tous.find(e => e.nom === n), m = n => { const x = mesureExercice(nom(n)); return (x.sansCharge ? 'sans charge' : 'charge') + (x.temps ? ', temps' : ''); };
    ouvrirCreationProgramme();
    programmeEnEdition.exercices = [{ exerciceId: 'e115', series: [{ poids: null, reps: 45 }] }, { exerciceId: 'e13', series: [{ poids: null, reps: 12 }] }, { exerciceId: 'e1', series: [{ poids: 60, reps: 8 }] }];
    renderProgrammeExercicesEnEdition();
    const blocs = [...document.querySelectorAll('#programme-exercices-container .exo-en-programme')];
    const lire = b => ({ entete: [...b.querySelectorAll('.serie-entete span')].map(x => x.textContent), champs: b.querySelectorAll('.serie-ligne input').length, tempo: !!b.querySelector('input[id^="tempo-prog-"]'), lest: !!b.querySelector('.btn-ajouter-lest') });
    return {
      classes: ['Planche', 'Planche latérale', 'Gainage en position creuse', 'Chaise contre le mur', 'Suspension passive', 'Posture de l\'enfant', 'Pompe', 'Traction', 'Dips', 'Burpee', 'Tractions lestées', 'Dips avec poids',
        'Vélo', 'Rameur', 'Corde à sauter', 'Planche avec poids', 'Roulade avec roue abdominale', 'Développé couché avec barre', 'Curl biceps avec élastique', 'Squat gobelet avec kettlebell'].map(n => n + ' : ' + m(n)),
      // Cohérence des indications : « charge: false » seulement hors poids du corps, « charge: true » seulement au poids du corps.
      incoherents: EXERCICES_BASE.filter(e => (e.charge === false && e.materiel === 'poids_corps') || (e.charge === true && e.materiel !== 'poids_corps') || ('temps' in e && e.temps !== true)).map(e => e.id),
      auTemps: tous.filter(e => e.temps).length, sansCharge: tous.filter(e => mesureExercice(e).sansCharge).length, total: tous.length,
      programme: blocs.map(lire)
    };
  });
  assert.deepEqual(r.classes, ['Planche : sans charge, temps', 'Planche latérale : sans charge, temps', 'Gainage en position creuse : sans charge, temps', 'Chaise contre le mur : sans charge, temps',
    'Suspension passive : sans charge, temps', 'Posture de l\'enfant : sans charge, temps', 'Pompe : sans charge', 'Traction : sans charge', 'Dips : sans charge', 'Burpee : sans charge', 'Tractions lestées : charge', 'Dips avec poids : charge',
    'Vélo : sans charge, temps', 'Rameur : sans charge, temps', 'Corde à sauter : sans charge, temps', 'Planche avec poids : charge, temps', 'Roulade avec roue abdominale : sans charge', 'Développé couché avec barre : charge',
    'Curl biceps avec élastique : charge', 'Squat gobelet avec kettlebell : charge']);
  assert.deepEqual(r.incoherents, []);
  // Bibliothèque complète de SmartWorkout (1 069 exercices depuis le 28/11/2026, dont beaucoup d'étirements, d'échauffements et de cardio).
  assert.ok(r.auTemps >= 125 && r.auTemps <= 145 && r.sansCharge >= 365 && r.sansCharge <= 400, `${r.auTemps} au temps, ${r.sansCharge} sans charge sur ${r.total}`);
  assert.deepEqual(r.programme, [
    { entete: ['Série', 'Durée (s)'], champs: 1, tempo: false, lest: false },
    { entete: ['Série', 'Répétitions'], champs: 1, tempo: true, lest: true },
    { entete: ['Série', 'Poids (kg)', 'Répétitions'], champs: 2, tempo: true, lest: false }]);
}));

test('Bibliothèque : chaque exercice compté pour le bon muscle, le cardio hors du volume, aucun nom en double', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const g = nom => (EXERCICES_BASE.find(e => e.nom === nom) || {}).groupe;
    const noms = EXERCICES_BASE.map(e => e.nom);
    return {
      groupes: ['Soulevé de terre roumain', 'Soulevé de terre', 'Hip thrust à la barre', 'Hip thrust avec haltère', 'Good morning avec barre', 'Butterfly inversé',
        'Développé poussé avec barre', 'Rameur', 'Course à pied', 'Extension du dos', 'Squat', 'Développé couché avec barre', 'Traction'].map(g),
      doublons: noms.filter((n, i) => noms.indexOf(n) !== i),
      cardioAvecSecondaires: EXERCICES_BASE.filter(e => e.groupe === 'cardio' && (e.secondaires || []).length).map(e => e.nom),
      principalEnSecondaire: EXERCICES_BASE.filter(e => (e.secondaires || []).includes(e.groupe)).map(e => e.nom)
    };
  });
  assert.deepEqual(r.groupes, ['ischios', 'ischios', 'fessiers', 'fessiers', 'ischios', 'epaules', 'epaules', 'cardio', 'cardio', 'lombaires', 'quadriceps', 'pectoraux', 'dos']);
  assert.deepEqual(r.doublons, []);
  assert.deepEqual(r.cardioAvecSecondaires, [], 'une course ne compte pas dans le volume de musculation');
  assert.deepEqual(r.principalEnSecondaire, []);
}));

test('séance du jour : le programme suivant dans l\'ordre de la liste', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    ['A', 'B', 'C'].forEach(n => musculationProgrammes.push({ id: 'p' + n, nom: n, exercices: [], maj: Date.now() }));
    const fait = (id, k) => musculationHistorique.unshift({ id: 'h' + id + k, programmeId: id, programmeNom: id, date: shiftDate(todayStr(), -k), fin: Date.now() - k * 1000, exercices: [] });
    const res = [programmeSuggere().p.nom];   // rien de fait : le premier
    fait('pB', 2); res.push(programmeSuggere().p.nom);   // après B : C
    fait('pA', 5); res.push(programmeSuggere().p.nom);   // A plus ancien : toujours C
    fait('pC', 1); res.push(programmeSuggere().p.nom);   // après C, le dernier : retour à A
    musculationHistorique.unshift({ id: 'libre', programmeId: null, date: todayStr(), exercices: [] });
    res.push(programmeSuggere().p.nom);   // une séance vide ne compte pas
    allerA('seance'); choisirModeSeance('muscu');
    res.push(document.querySelector('#vitrine-muscu .sdj h4').textContent);
    return res;
  });
  assert.deepEqual(r, ['A', 'C', 'C', 'A', 'A', 'A']);
}));

test('séance du jour : le corps se montre du côté où le programme travaille le plus (« Dos Biceps » de dos)', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const ids = g => toutesLesExercices().filter(e => e.groupe === g).map(e => e.id);
    const prog = (nom, groupes) => {
      const vus = {};
      return { id: 'p' + nom, nom, maj: Date.now(), exercices: groupes.map(g => { vus[g] = (vus[g] || 0) + 1; return { exerciceId: ids(g)[vus[g] - 1], series: [{ poids: 20, reps: 10 }] }; }) };
    };
    // Planche du dos à droite de celle de face ; cadrage des jambes plus bas.
    const vue = sel => { const vb = document.querySelector(sel + ' svg').getAttribute('viewBox').split(' ').map(Number); return (vb[0] > 700 ? 'dos' : 'face') + (vb[1] >= 600 ? ' jambes' : ''); };
    const cas = { 'Dos Biceps': ['dos', 'dos', 'biceps', 'biceps', 'lombaires'], Push: ['pectoraux', 'pectoraux', 'epaules', 'triceps'],
      Jambes: ['quadriceps', 'ischios', 'ischios', 'mollets'], 'Biceps Dos': ['biceps', 'dos'], 'Dos et biceps': ['dos', 'biceps'] };
    const res = {};
    Object.entries(cas).forEach(([nom, groupes]) => {
      musculationProgrammes = [prog(nom, groupes)];
      allerA('seance'); choisirModeSeance('muscu');
      const vues = [vue('#vitrine-muscu .sdj-corps'), vue('#programmes-liste-container .pc-corps')];
      ouvrirFeuilleActivite(); vues.push(vue('#opt-seance-jour .sdj-corps')); fermerFeuilles();
      apercuProgramme(musculationProgrammes[0].id); vues.push(vue('#apercu-programme-heros .prog-heros-corps')); fermerModal('apercu-programme-modal');
      res[nom] = vues.join(' | ');
      if (nom === 'Dos Biceps') {
        res.allumes = document.querySelectorAll('#vitrine-muscu .sdj-corps path[fill="var(--corps-cible)"]').length;
        // Les muscles, puis le nombre d'exercices sur sa propre ligne (« 5 » et « exercices » jamais séparés).
        res.sousTitre = document.querySelector('#vitrine-muscu .sdj p').innerHTML;
      }
    });
    return res;
  });
  const quatre = v => [v, v, v, v].join(' | ');
  assert.deepEqual(r, { 'Dos Biceps': quatre('dos'), Push: quatre('face'), Jambes: quatre('dos jambes'), 'Biceps Dos': quatre('face'), 'Dos et biceps': quatre('dos'), allumes: r.allumes, sousTitre: 'Dos, Biceps, Lombaires<br>5&nbsp;exercices' });
  assert.ok(r.allumes >= 4, 'dos et lombaires allumés : ' + r.allumes);
}));

test("bibliothèque : muscles secondaires d'un exercice personnalisé, à la création et à la modification, comptés pour moitié", () => avecAppli({}, async ({ page }) => {
  const puces = sel => page.evaluate(sel => ({ proposes: [...document.querySelectorAll(sel + ' .puce-groupe')].map(b => b.dataset.groupe),
    choisis: [...document.querySelectorAll(sel + ' .puce-groupe[aria-pressed="true"]')].map(b => b.textContent) }), sel);
  await page.evaluate(() => { allerA('seance'); choisirModeSeance('muscu'); ouvrirBibliotheque(); });
  await page.click('#picker-exercices-modal button:has-text("Créer un exercice personnalisé")');
  await page.fill('#perso-nom', 'Rowing assis machine');
  await page.selectOption('#perso-groupe', 'dos');
  await page.click('#perso-secondaires .puce-groupe:has-text("Biceps")');
  await page.click('#perso-secondaires .puce-groupe:has-text("Avant-bras")');
  const creation = await puces('#perso-secondaires');
  // En-tête : le principal en rose franc, les secondaires visibles (vue de dos : avant-bras) en rose atténué.
  const attenues = await page.evaluate(() => document.querySelectorAll('#perso-heros path[fill^="color-mix"]').length);
  const surtitre = () => page.evaluate(() => document.querySelector('#perso-heros small').textContent);
  const surtitreCreation = await surtitre();
  await page.click('#perso-valider-btn');
  const r = await page.evaluate(() => {
    const e = musculationExosPerso[musculationExosPerso.length - 1];
    document.getElementById('picker-recherche').value = 'rowing assis machine';
    rendrePickerExercices();
    return { id: e.id, groupe: e.groupe, secondaires: e.secondaires, ligne: document.querySelector('#picker-liste-exercices .exo-ligne .exo-ligne-meta').textContent,
      series: ajouterSeriesParGroupe({}, [{ exerciceId: e.id, series: [1, 2, 3].map(() => ({ poids: 40, reps: 10, fait: true })) }]) };
  });
  assert.equal(creation.proposes.includes('dos'), false, 'le principal n\'est pas proposé en secondaire');
  assert.equal(creation.proposes.length, 13);
  assert.deepEqual(creation.choisis, ['Biceps', 'Avant-bras']);
  assert.ok(attenues > 0);
  assert.deepEqual([r.groupe, r.secondaires, r.ligne], ['dos', ['biceps', 'avant_bras'], 'Dos Biceps, Avant-bras']);
  assert.deepEqual(r.series, { dos: 3, biceps: 1.5, avant_bras: 1.5 });
  // Modifier depuis la fiche : les secondaires reviennent cochés ; un nouveau principal en sort.
  await page.evaluate(id => { afficherFicheExerciceBiblio(id); choisirOngletFiche('technique'); }, r.id);
  await page.click('#fiche-exercice-container button:has-text("Modifier cet exercice")');
  const avant = await puces('#perso-secondaires');
  assert.deepEqual([surtitreCreation, await surtitre()], ['Nouvel exercice', 'Exercice personnalisé']);
  await page.selectOption('#perso-groupe', 'biceps');
  const apres = await puces('#perso-secondaires');
  await page.click('#perso-valider-btn');
  const modifie = await page.evaluate(id => { const e = musculationExosPerso.find(x => x.id === id); return [e.groupe, e.secondaires]; }, r.id);
  assert.deepEqual(avant.choisis, ['Biceps', 'Avant-bras']);
  assert.deepEqual([apres.proposes.includes('biceps'), apres.proposes.includes('dos'), apres.choisis], [false, true, ['Avant-bras']]);
  assert.deepEqual(modifie, ['biceps', ['avant_bras']]);
}));

test("Administration : muscles secondaires d'un exercice de la base, modifiables depuis sa fiche", () => avecAppli({}, async ({ page }) => {
  const serveur = creerServeur();
  await brancherServeur(page, serveur, 'u1');
  const r = await page.evaluate(async () => {
    const e = toutesLesExercices().find(x => x.nom === 'Rowing barre buste penché');
    const bouton = () => [...document.querySelectorAll('#fiche-exercice-container button')].find(b => /Modifier pour tous/.test(b.textContent));
    afficherFicheExerciceBiblio(e.id);
    const res = { id: e.id, horsAdmin: !!bouton() };
    fermerModal('fiche-exercice-modal');
    sessionUtilisateur = { id: 'admin', email: ADMIN_EMAIL };
    ouvrirBibliotheque();
    afficherFicheExerciceBiblio(e.id);
    bouton().click();
    const modale = document.getElementById('modal-edit-exercice-admin');
    res.dessus = modale.classList.contains('show') && Number(getComputedStyle(modale).zIndex) > Number(getComputedStyle(document.getElementById('picker-exercices-modal')).zIndex);
    res.avant = choixSecondaires('edit-exo-secondaires');
    document.querySelector('#edit-exo-secondaires [data-groupe="triceps"]').click();
    res.faisceaux = [...document.querySelectorAll('#edit-exo-faisceaux .admin-faisceaux-groupe')].map(d => d.dataset.groupe);
    await sauvegarderEditionExerciceAdmin();
    res.ferme = !modale.classList.contains('show');
    res.base = trouverExercice(e.id).secondaires;
    return res;
  });
  const correction = serveur.tables.get('exercices_base_overrides').get(r.id);
  assert.deepEqual([r.horsAdmin, r.dessus, r.ferme], [false, true, true]);
  assert.deepEqual(r.avant, ['epaules', 'biceps', 'triceps', 'avant_bras']);
  assert.deepEqual(r.faisceaux, ['dos', 'epaules', 'biceps']);
  assert.deepEqual(correction.donnees.secondaires, ['epaules', 'biceps', 'avant_bras']);
  assert.deepEqual(r.base, ['epaules', 'biceps', 'avant_bras']);
}));

test('bibliothèque de base : les tirages comptent les biceps, les développés les triceps, les squats les fessiers', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const sec = nom => { const e = toutesLesExercices().find(x => x.nom === nom); if (!e) throw new Error('introuvable : ' + nom); return e.secondaires; };
    const res = {
      tractions: sec('Tractions lestées').includes('biceps'), rowing: sec('Rowing barre buste penché').includes('biceps'),
      brasTendus: sec('Tirage vertical bras tendus').includes('biceps'), pullover: sec('Pull-over à la machine').includes('biceps'),
      smith: ['triceps', 'epaules'].every(g => sec('Développé couché à la Smith machine').includes(g)),
      epaules: sec('Développé épaules avec haltères').includes('triceps'),
      overhead: sec('Squat avec barre au-dessus de la tête').includes('fessiers'), sissy: sec('Squat sissy pondéré en position agenouillée').includes('fessiers')
    };
    // Une séance « Dos » : chaque série de rowing compte une demi-série de biceps.
    const e = toutesLesExercices().find(x => x.nom === 'Rowing barre buste penché');
    res.series = ajouterSeriesParGroupe({}, [{ exerciceId: e.id, series: [1, 2, 3, 4].map(() => ({ poids: 60, reps: 10, fait: true })) }]).biceps;
    return res;
  });
  assert.deepEqual(r, { tractions: true, rowing: true, brasTendus: false, pullover: false, smith: true, epaules: true, overhead: true, sissy: false, series: 2 });
}));

test("bibliothèque : les doublons sont fusionnés, programmes et séances passent sur l'exercice gardé", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const ids = new Set(toutesLesExercices().map(e => e.id));
    const noms = toutesLesExercices().map(e => e.nom.toLocaleLowerCase('fr'));
    const res = {
      sourcesPresentes: Object.keys(FUSIONS_BIBLIOTHEQUE).filter(s => ids.has(s)),
      ciblesAbsentes: Object.values(FUSIONS_BIBLIOTHEQUE).filter(c => !ids.has(c)),
      ciblesFusionnees: Object.values(FUSIONS_BIBLIOTHEQUE).filter(c => FUSIONS_BIBLIOTHEQUE[c]),
      nomsEnDouble: noms.filter((n, i) => noms.indexOf(n) !== i),
      // L'ancienne fiche reste lisible pour les séances qui l'utilisaient.
      ancienneFiche: (trouverExercice('sw-kickboxing') || {}).nom
    };
    // Un programme et une séance passée sur un doublon passent sur l'exercice gardé.
    musculationProgrammes.push({ id: 'p-doublon', nom: 'Test', exercices: [{ exerciceId: 'sw-crunchs-en-bicyclette', nom: 'Crunchs en bicyclette', series: [] }] });
    musculationHistorique.unshift({ id: 'h-doublon', date: todayStr(), exercices: [{ exerciceId: 'sw-squat-gobelet', nom: 'Squat gobelet', series: [{ poids: 0, reps: 12, fait: true }] }] });
    appliquerOverridesBase([]);
    const p = musculationProgrammes.find(x => x.id === 'p-doublon').exercices[0];
    const h = musculationHistorique.find(x => x.id === 'h-doublon').exercices[0];
    res.programme = [p.exerciceId, p.nom];
    res.seance = [h.exerciceId, h.nom, h.series.length];
    // Une simple correction de l'admin (nom) sur un doublon ne le fait pas revenir.
    appliquerOverridesBase([{ id: 'sw-kickboxing', donnees: { nom: 'Kickboxing renommé' } }]);
    res.apresCorrection = toutesLesExercices().some(e => e.id === 'sw-kickboxing');
    // L'admin a fusionné dans l'autre sens : pas de boucle, l'exercice reste dans la bibliothèque.
    appliquerOverridesBase([{ id: 'e338', donnees: { fusionneVers: 'sw-curl-avec-halteres-en-supination' } }]);
    res.sensInverse = [toutesLesExercices().some(e => e.id === 'sw-curl-avec-halteres-en-supination'), toutesLesExercices().some(e => e.id === 'e338'), cibleFusion('e338')];
    return res;
  });
  assert.deepEqual([r.sourcesPresentes, r.ciblesAbsentes, r.ciblesFusionnees, r.nomsEnDouble], [[], [], [], []]);
  assert.equal(r.ancienneFiche, 'Kickboxing');
  assert.deepEqual(r.programme, ['e244', 'Crunch vélo']);
  assert.deepEqual(r.seance, ['sw-squat', 'Squat', 1]);
  assert.equal(r.apresCorrection, false);
  assert.deepEqual(r.sensInverse, [true, false, 'sw-curl-avec-halteres-en-supination']);
}));

test('bibliothèque : le matériel suit ce que montre la vignette (machine, barre, haltères…)', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const exo = nom => { const e = toutesLesExercices().find(x => x.nom === nom); if (!e) throw new Error('introuvable : ' + nom); return e.materiel + '/' + e.groupe; };
    return ['Développé couché à la machine', 'Squat avec barre basse', 'Élévation des mollets assis', 'Course sur tapis roulant', 'Épaulé avec kettlebell',
      'Traction en levier avant', 'Planche latérale avec coquille', 'Pompes prise serrée'].map(exo);
  });
  assert.deepEqual(r, ['machine/pectoraux', 'barre/quadriceps', 'machine/mollets', 'machine/cardio', 'kettlebell/dos',
    'poids_corps/dos', 'poids_corps/fessiers', 'poids_corps/triceps']);
}));

test("bibliothèque : un muscle choisi montre aussi les exercices où il est secondaire", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    ouvrirBibliotheque();
    choisirGroupePicker('biceps');
    const lire = () => ({ compte: document.getElementById('picker-resultats-compte').textContent,
      titres: [...document.querySelectorAll('#picker-liste-exercices .picker-titre-bloc')].map(t => t.textContent),
      noms: [...document.querySelectorAll('#picker-liste-exercices .exo-ligne-nom')].map(n => n.firstChild.textContent.trim()) });
    const res = { biceps: lire() };
    // Tous les biceps d'abord ; avec une recherche, seulement ceux qui le travaillent en secondaire.
    document.getElementById('picker-recherche').value = 'rowing barre buste';
    rendrePickerExercices();
    res.rowing = lire();
    const ligne = [...document.querySelectorAll('#picker-liste-exercices > *')].map(x => x.classList.contains('picker-titre-bloc') ? 'titre' : 'exercice');
    res.ordre = ligne.slice(0, 2);
    choisirGroupePicker('dos'); res.dos = lire().titres;
    return res;
  });
  assert.match(r.biceps.compte, /^\d+ exercices · \d+ en muscle secondaire$/);
  assert.deepEqual(r.biceps.titres, [], 'le premier paquet ne montre que des exercices de biceps');
  assert.ok(r.biceps.noms.length > 0);
  assert.deepEqual([r.rowing.compte, r.rowing.titres, r.ordre], ['2 en muscle secondaire', ['Travaillent aussi les biceps'], ['titre', 'exercice']]);
  assert.deepEqual(r.rowing.noms, ['Rowing barre buste penché', 'Rowing barre buste penché prise supination']);
  assert.deepEqual(r.dos, []);
}));

test('nouvelle version en ligne : bandeau « Mettre à jour » au retour dans l\'appli, seulement si le code a changé', () => avecAppli({}, async ({ page }) => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  const r = await page.evaluate(async html => {
    const res = {};
    // L'empreinte de la page qui tourne est celle du fichier : rien ne modifie ses styles et scripts en route.
    res.memeEmpreinte = empreinteDocument(document) === empreinteDocument(new DOMParser().parseFromString(html, 'text/html'));
    empreintePage = empreinteDocument(document);
    const appels = [];
    let reponse = html, etag = '"v1"';
    window.fetch = async (url, o) => { appels.push([String(url).replace(/^.*\//, ''), o && o.cache]); return new Response(reponse, { status: 200, headers: { etag } }); };
    const bandeau = () => !!document.querySelector('#toast-maj.visible');
    await verifierNouvelleVersion(true); res.identique = bandeau();
    reponse = '<!doctype html><title>Wi-Fi</title><p>Connecte-toi au réseau</p>'; etag = '"portail"';
    await verifierNouvelleVersion(true); res.portail = bandeau();
    reponse = html.replace('/* Le reflet spéculaire', 'window.x = 1;\n/* Le reflet spéculaire'); etag = '"v2"';
    await verifierNouvelleVersion(); res.tropTot = bandeau();   // moins d'une minute après la dernière vérification
    derniereVerifVersion = 0;
    await verifierNouvelleVersion(); res.nouvelle = bandeau();
    res.texte = document.getElementById('toast-maj').textContent;
    let recharge = false;
    rechargerPage = () => { recharge = true; };
    appels.length = 0;
    await mettreAJourAppli(document.querySelector('#toast-maj button'));
    res.miseAJour = [recharge, appels];
    return res;
  }, html);
  assert.equal(r.memeEmpreinte, true);
  assert.deepEqual([r.identique, r.portail, r.tropTot, r.nouvelle], [false, false, false, true]);
  assert.equal(r.texte, 'Nouvelle version disponibleMettre à jour×');
  // La page est reprise sur le réseau, puis les fichiers qu'elle demande (feuille de style comprise), à leur adresse à empreinte.
  assert.equal(r.miseAJour[0], true);
  assert.deepEqual(r.miseAJour[1].slice(0, 2), [['', 'reload'], ['index.html', 'reload']]);
  assert.deepEqual(r.miseAJour[1].slice(2).map(a => [a[0].replace(/\?v=[0-9a-f]+$/, '?v='), a[1]]).sort(), [['donnees.js?v=', 'reload'], ['recettes.js?v=', 'reload'], ['styles.css?v=', 'reload']]);
}));

test('bilan de fin de séance : récapitulatif (tonnage, séries, records, écart), plus d\'avis IA', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const exo = toutesLesExercices().find(e => e.groupe === 'pectoraux');
    musculationProgrammes.push({ id: 'pb', nom: 'Pecs', exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 60, reps: 8 }, { poids: 60, reps: 8 }] }], maj: Date.now() });
    musculationHistorique.push({ id: 'h0', programmeId: 'pb', programmeNom: 'Pecs', date: shiftDate(todayStr(), -3), dureeMin: 40, exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 60, reps: 8, fait: true }, { poids: 60, reps: 8, fait: true }] }] });
    allerA('seance'); demarrerSeance('pb');
    musculationSessionActive.exercices[0].series.forEach(s => { s.poids = 70; s.reps = 8; s.fait = true; });
    terminerSeance();
    const z = document.getElementById('bilan-seance-recap');
    return { titre: z.querySelector('h4').textContent, tonnage: z.querySelector('.bilan-geant b').textContent.replace(/\s/g, ''),
      tuiles: [...z.querySelectorAll('.bilan-tuile b')].map(b => b.textContent), records: z.querySelectorAll('.bilan-records > div').length,
      ecart: z.querySelector('.bilan-ecart').textContent.trim(), ia: !!document.getElementById('bilan-seance-container') || /coach/i.test(document.getElementById('bilan-seance-modal').textContent) };
  });
  assert.deepEqual(r, { titre: 'Pecs', tonnage: '1120', tuiles: ['< 1', '2', '1'], records: 1, ecart: '▲ 17 % vs la dernière fois', ia: false });
}));

test('séance : repos à rebours réglable (retenu dans le programme), disques à la barre', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const exo = toutesLesExercices().find(e => e.materiel === 'barre');
    musculationProgrammes.push({ id: 'pr', nom: 'Force', exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 100, reps: 5 }, { poids: 100, reps: 5 }, { poids: 100, reps: 5 }] }], maj: Date.now() });
    allerA('seance'); demarrerSeance('pr'); replierTousExercicesSession(false);
    const res = { disques: document.getElementById('pave-disques-0_0').textContent.replace(/\s+/g, ' ').trim() };
    basculerSerieSession(0, 0);
    res.chrono = document.getElementById('repos-chrono-0_0').textContent;
    ajusterReposExo(0, 15);
    res.apres = document.getElementById('repos-chrono-0_0').textContent;
    res.retenu = musculationProgrammes.find(p => p.id === 'pr').exercices[0].repos;
    // Fin du repos : la barre passe à « Go ! »
    reposActifs['0_0'] = Date.now() - 106 * 1000; majReposActifs();
    res.fini = document.getElementById('repos-barre-0_0').classList.contains('fini');
    res.go = document.getElementById('repos-libelle-0_0').textContent;
    res.plus = document.getElementById('repos-chrono-0_0').textContent;
    return res;
  });
  assert.deepEqual(r, { disques: 'Par côté :2515', // 100 kg : 40 kg par côté = 25 + 15
    chrono: '1:30', apres: '1:45', retenu: 105, fini: true, go: 'Go !', plus: '+0:01' });
}));

test('repas : annuler une suppression, « Comme hier », favoris, pesée et pas rapides, eau libre, icônes', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const hier = shiftDate(todayStr(), -1), jh = getDay(hier);
    jh.meals[MEALS[0]].push({ name: "Flocons d'avoine", grams: 80, kcal: 300, p: 10, c: 50, f: 6 }, { name: 'Lait demi-écrémé', grams: 200, kcal: 92, p: 6, c: 10, f: 3 });
    saveData(hier);
    allerA('repas'); currentDate = todayStr(); renderApp();
    const res = {};
    // « Comme hier »
    ouvrirFeuilleRepas(MEALS[0]);
    res.hier = !document.getElementById('opt-hier').classList.contains('hidden') && document.getElementById('opt-hier-titre').textContent;
    copierRepasPrecedent();
    res.copies = getDay(todayStr()).meals[MEALS[0]].map(x => x.name);
    res.icones = [...document.querySelectorAll('#meals-container .food-initiale')].slice(0, 2).map(x => x.textContent);
    // Suppression puis annulation
    supprimerAliment(MEALS[0], 0);
    res.apresSuppr = getDay(todayStr()).meals[MEALS[0]].length;
    document.querySelector('#toast-annuler button').click();
    res.apresAnnul = getDay(todayStr()).meals[MEALS[0]].map(x => x.name);
    // Pesée rapide
    ouvrirSaisieRapide('poids'); document.getElementById('saisie-rapide-champ').value = 81.4; validerSaisieRapide();
    res.poids = [getDay(todayStr()).weight, userProfile.mesures[todayStr()].poids];
    // Pas : la carte « Pas du jour », au centre de la roulette, ouvre la saisie
    centrerCarteRoulette('carte-stats-pas', false); document.getElementById('carte-stats-pas').click();
    res.feuillePas = document.getElementById('feuille-saisie-rapide').classList.contains('show');
    document.getElementById('saisie-rapide-plus').click(); document.getElementById('saisie-rapide-plus').click(); validerSaisieRapide();
    res.pas = getDay(todayStr()).steps;
    // Eau libre
    const avant = Number(getDay(todayStr()).eauMl) || 0;
    ouvrirSaisieRapide('eau'); document.getElementById('saisie-rapide-champ').value = 330; validerSaisieRapide();
    res.eau = (Number(getDay(todayStr()).eauMl) || 0) - avant;
    // Favori : en tête de « Déjà mangé »
    const cle = historique().find(e => /lait/i.test(e.nom)).cle;
    basculerAlimentFavori(cle);
    res.favoriEnTete = chercherDansHistorique('')[0].name;
    return res;
  });
  assert.deepEqual(r, { hier: 'Hier', copies: ["Flocons d'avoine", 'Lait demi-écrémé'], icones: ['🥣', '🥛'], apresSuppr: 1, apresAnnul: ["Flocons d'avoine", 'Lait demi-écrémé'],
    poids: [81.4, 81.4], feuillePas: true, pas: 1000, eau: 330, favoriEnTete: 'Lait demi-écrémé' });
}));

test("ajout à un repas : une seule feuille — les habituels DU repas en un toucher (quantité de la dernière fois à ce repas), portion réglée sur place, elle reste ouverte, le dernier ajout s'annule, recherche unique (base avec cru/cuit, IA), formulaire par-dessus, repas repris et annulable", () => avecAppli({}, async ({ page, erreurs }) => {
  const r = await page.evaluate(async () => {
    const t = todayStr(), j = k => shiftDate(t, -k);
    const al = (name, grams, kcal) => ({ name, grams, unite: 'g', kcal, p: 10, c: 10, f: 2 });
    const poser = (k, repas, items) => { const d = getDay(j(k)); d.meals[repas].push(...items); saveData(j(k)); };
    poser(3, 'breakfast', [al('Banane', 120, 108)]);
    poser(3, 'lunch', [al('Poulet', 150, 248), al('Riz', 200, 260)]);
    poser(2, 'breakfast', [al('Banane', 100, 90)]);
    poser(2, 'lunch', [al('Poulet', 180, 297)]);
    poser(1, 'breakfast', [al('Banane', 130, 117)]);
    poser(1, 'dinner', [al('Poulet', 120, 198)]);
    // Repas posés directement, sans passer par l'ajout : l'historique des
    // aliments (gardé en cache) est à refaire. Selon l'heure, le démarrage l'a
    // déjà construit, vide, et la liste « Souvent au déjeuner » manquait la nuit.
    invaliderHistorique();
    currentDate = t; allerA('repas'); renderApp();
    const res = {};
    const noms = () => [...document.querySelectorAll('#ajout-corps .ajout-liste .ajout-nom')].map(n => n.textContent);
    const sections = () => [...document.querySelectorAll('#ajout-corps .ajout-section > span')].map(n => n.textContent);
    const pied = () => document.getElementById('ajout-pied').textContent;
    const ouverte = id => document.getElementById(id).classList.contains('show');
    ouvrirFeuilleRepas('lunch');
    res.titre = document.getElementById('feuille-repas-titre').textContent;
    res.sections = sections();
    res.habituels = noms();
    // « + » : le poulet tel qu'au dernier déjeuner (180 g), pas celui du dîner d'hier (120 g).
    document.querySelector('#ajout-corps .ajout-ligne .ajout-plus').click();
    const dej = () => getDay(t).meals.lunch;
    res.ajoute = dej().map(x => [x.name, x.grams, Math.round(x.kcal)]);
    res.resteOuverte = ouverte('feuille-repas');
    res.coche = document.querySelector('#ajout-corps .ajout-ligne .ajout-plus').classList.contains('fait');
    res.pied = pied();
    // Retoucher la coche : l'aliment est retiré, le « + » revient ; un toucher de plus le remet.
    const plus = () => document.querySelector('#ajout-corps .ajout-ligne .ajout-plus');
    plus().click();
    res.decoche = [dej().length, plus().classList.contains('fait'), plus().textContent];
    plus().click();
    res.recoche = [dej().map(x => [x.name, x.grams]), plus().classList.contains('fait')];
    document.querySelector('#ajout-pied .ajout-annuler').click();
    res.apresAnnul = dej().length;
    res.piedApres = [pied(), !!document.querySelector('#ajout-pied .ajout-annuler')];
    // Petit-déjeuner : la banane, à la quantité du dernier petit-déjeuner.
    choisirRepasFeuille('breakfast');
    res.titreMatin = document.querySelector('#ajout-repas button[aria-pressed="true"]').textContent;
    res.matin = [...document.querySelectorAll('#ajout-corps .ajout-liste .ajout-ligne')].map(l => l.querySelector('.ajout-nom').textContent + ' ' + l.querySelector('.ajout-meta').textContent);
    // Recherche unique : déjà mangé, recettes, et toujours la saisie à la main.
    choisirRepasFeuille('lunch');
    const champ = document.getElementById('ajout-q');
    champ.value = 'poul'; majRechercheAjout();
    await new Promise(ok => setTimeout(ok, 700));
    res.recherche = sections();
    res.libre = document.querySelector('#ajout-corps .ajout-libre .ajout-nom').textContent;
    document.querySelector('#ajout-corps .ajout-libre .ajout-info').click();
    res.saisieLibre = [ouverte('manual-modal'), ouverte('feuille-repas'), document.getElementById('man-name').value];
    res.dessus = Number(getComputedStyle(document.getElementById('manual-modal')).zIndex) > Number(getComputedStyle(document.getElementById('feuille-repas')).zIndex);
    fermerModal('manual-modal');
    // Toucher la ligne : le réglage de la portion, sur place (quantité du dernier déjeuner, choix autour, kcal en direct).
    document.querySelector('#ajout-corps .ajout-liste .ajout-info').click();
    const portion = () => document.querySelector('#ajout-corps .ajout-portion');
    res.reglage = [portion().querySelector('input').value, [...portion().querySelectorAll('.ajout-choix button')].map(b => b.textContent),
      portion().querySelector('.ajout-choix [aria-pressed="true"]').textContent, portion().querySelector('.ajout-portion-kcal b').textContent];
    [...portion().querySelectorAll('.ajout-choix button')].find(b => b.textContent === '90 g').click();
    res.reglage90 = portion().querySelector('.ajout-portion-kcal b').textContent;
    portion().querySelector('.ajout-pas[data-pas="1"]').click();
    res.reglagePlus = portion().querySelector('input').value;
    portion().querySelector('.ajout-valider').click();
    res.apresReglage = [dej().map(x => [x.name, x.grams, Math.round(x.kcal)]), !!portion(), ouverte('feuille-repas')];
    retirerAlimentAjoute(t, dej()[0]);
    // « Modifier les valeurs » : le formulaire complet, rempli, par-dessus la feuille ; ajouté, la feuille est toujours là.
    document.querySelector('#ajout-corps .ajout-liste .ajout-info').click();
    portion().querySelector('.ajout-modifier').click();
    res.detail = [document.getElementById('man-name').value, document.getElementById('man-grams').value];
    document.getElementById('man-grams').value = '200';
    await validerAjoutManuel();
    res.apresDetail = [dej().map(x => [x.name, x.grams]), ouverte('manual-modal'), ouverte('feuille-repas'), pied()];
    res.reste = /il te reste|dépassé/.test(document.querySelector('#ajout-pied .ajout-reste').textContent);
    retirerAlimentAjoute(t, dej()[0]);
    // Un aliment de la base : 100 g proposés, et pour le riz pesé cuit, compté cru.
    window.chercherAlimentsSupabase = async () => ({ aliments: [{ name: 'Riz basmati', source: 'base', nutriments: { 'energy-kcal_100g': 350, proteins_100g: 7, carbohydrates_100g: 78, fat_100g: 1 } }] });
    // Les aliments créés par les utilisateurs sont aussi cherchés (comme dans la recherche de toujours).
    window.chercherAlimentsPartages = async () => [{ nom: 'Riz cantonais maison', kcal100: 160, p100: 5, c100: 25, f100: 4, code_barre: '', source: 'partage', est_mien: false, valide: true }];
    champ.value = 'riz basm'; majRechercheAjout();
    await new Promise(ok => setTimeout(ok, 500));
    res.sourcesBase = sections().filter(t => /Créés par les utilisateurs|Base d’aliments/.test(t));
    const riz = [...document.querySelectorAll('#ajout-corps .ajout-ligne')].find(l => l.querySelector('.ajout-nom').textContent === 'Riz basmati');
    res.rizSansPlus = !riz.querySelector('.ajout-plus');
    riz.querySelector('.ajout-info').click();
    res.riz = [portion().querySelector('input').value, portion().querySelector('.ajout-portion-kcal b').textContent];
    portion().querySelector('.ajout-cuit .pilule').click();
    portion().querySelector('.ajout-valider').click();
    res.rizAjoute = dej().map(x => [x.name, x.grams, x.cuit, Math.round(x.kcal)]);
    retirerAlimentAjoute(t, dej()[0]);
    // Plusieurs mots, l'IA prête : « Demander à l'IA » ouvre l'analyse avec la phrase.
    geminiKey = 'cle-test';
    window.analyserRepasGemini = () => { window.__phraseIA = document.getElementById('ai-description').value; };
    champ.value = '2 oeufs et une tartine'; majRechercheAjout();
    await new Promise(ok => setTimeout(ok, 400));
    const ia = document.querySelector('#ajout-corps .ajout-ia');
    res.ia = ia && ia.querySelector('.ajout-nom').textContent;
    ia.querySelector('.ajout-info').click();
    res.iaOuverte = [ouverte('ai-modal'), window.__phraseIA];
    fermerModal('ai-modal'); geminiKey = '';
    // Repas repris : copié d'un toucher, feuille fermée, bandeau pour annuler.
    champ.value = ''; majRechercheAjout();
    res.reprise = document.getElementById('opt-hier-titre').textContent;
    document.getElementById('opt-hier').click();
    res.apresReprise = [dej().map(x => x.name), ouverte('feuille-repas'), document.getElementById('toast-annuler').textContent];
    document.querySelector('#toast-annuler button').click();
    res.apresAnnulReprise = dej().map(x => x.name);
    return res;
  });
  assert.equal(r.titre, 'Ajouter');   // le repas visé se lit dans le sélecteur
  assert.deepEqual(r.sections, ['Reprendre un repas', 'Souvent au déjeuner', 'Recettes']);
  assert.deepEqual(r.habituels, ['Poulet', 'Riz'], 'au déjeuner, pas la banane du matin');
  assert.deepEqual(r.ajoute, [['Poulet', 180, 297]]);
  assert.equal(r.resteOuverte, true);
  assert.equal(r.coche, true);
  assert.match(r.pied, /^Déjeuner · 297 kcal1 aliment · il te reste [\d\s\u202f]+ kcal aujourd’huiAnnuler le dernierTerminé$/);
  assert.deepEqual(r.decoche, [0, false, '+']);
  assert.deepEqual(r.recoche, [[['Poulet', 180]], true]);
  assert.equal(r.apresAnnul, 0);
  assert.match(r.piedApres[0], /^Déjeuner · 0 kcal0 aliment · il te reste .*Terminé$/);
  assert.equal(r.piedApres[1], false);
  assert.equal(r.titreMatin, 'Petit-déj');
  assert.deepEqual(r.matin, ['Banane 130 g · 117 kcal']);
  assert.equal(r.recherche[0], 'Déjà mangé');
  assert.ok(r.recherche.includes('Recettes Askēsis'), JSON.stringify(r.recherche));
  assert.equal(r.libre, 'Saisir « poul » à la main');
  assert.deepEqual(r.saisieLibre, [true, true, 'poul']);
  assert.equal(r.dessus, true);
  assert.deepEqual(r.reglage, ['180', ['90 g', '180 g', '270 g', '360 g'], '180 g', '297']);
  assert.equal(r.reglage90, '149');
  assert.equal(r.reglagePlus, '100');
  assert.deepEqual(r.apresReglage, [[['Poulet', 100, 165]], false, true]);
  assert.deepEqual(r.detail, ['Poulet', '180']);
  assert.equal(r.reste, true);
  assert.deepEqual(r.sourcesBase, ['Créés par les utilisateurs', 'Base d’aliments']);
  assert.equal(r.rizSansPlus, true);
  assert.deepEqual(r.riz, ['100', '350']);
  assert.deepEqual(r.rizAjoute, [['Riz basmati', 36, 100, 126]]);
  assert.equal(r.ia, 'Demander à l’IA : « 2 oeufs et une tartine »');
  assert.deepEqual(r.iaOuverte, [true, '2 oeufs et une tartine']);
  assert.deepEqual(r.apresDetail.slice(0, 3), [[['Poulet', 200]], false, true]);
  assert.match(r.apresDetail[3], /^Déjeuner · .* kcal1 aliment · /);
  assert.equal(r.reprise, await page.evaluate(() => { const d = formatDateDisplay(shiftDate(todayStr(), -2)); return d.charAt(0).toUpperCase() + d.slice(1); }));
  assert.deepEqual(r.apresReprise.slice(0, 2), [['Poulet'], false]);
  assert.match(r.apresReprise[2], /Déjeuner repris : 1 aliment/);
  assert.deepEqual(r.apresAnnulReprise, []);
  assert.deepEqual(erreurs, []);
}));

test('thème « Auto » : suit le réglage clair/sombre du téléphone, même en cours de route ; flou coupé si moins de transparence', () => avecAppli({}, async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => choisirTheme('auto'));
  const lire = () => page.evaluate(() => ({ theme: document.documentElement.dataset.theme, pref: localStorage.getItem('elite_theme'),
    actif: document.querySelector('#segment-theme [aria-pressed="true"], #segment-theme .actif')?.textContent.trim() || null }));
  const sombre = await lire();
  await page.emulateMedia({ colorScheme: 'light' });
  // Le navigateur signale le changement à la prochaine image : on l'attend.
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 3000 }).catch(() => {});
  const clair = await lire();
  assert.deepEqual([sombre.theme, sombre.pref, clair.theme, clair.pref], ['dark', 'auto', 'light', 'auto']);
  assert.equal(clair.actif, 'Auto');
  // Un choix explicite ne bouge plus avec le système.
  await page.evaluate(() => choisirTheme('dark'));
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal((await lire()).theme, 'dark');
  // Flou derrière les fenêtres : présent d'ordinaire, coupé avec « réduire la transparence » ou peu de mémoire.
  const flou = () => page.evaluate(() => getComputedStyle(document.querySelector('.modal')).backdropFilter);
  // Un changement de thème retire le flou une image (deux fois, à 80 ms d'écart) pour forcer le repeint.
  await page.waitForFunction(() => !document.documentElement.classList.contains('theme-repaint'));
  await page.waitForTimeout(200);
  assert.notEqual(await flou(), 'none');
  await page.evaluate(() => document.documentElement.classList.add('flou-leger'));
  assert.equal(await flou(), 'none');
  // Pas de service worker hors http(s) (fichier ouvert en local, tests).
  assert.equal(await page.evaluate(() => navigator.serviceWorker ? navigator.serviceWorker.controller : null), null);
}));

test('Progrès : résumé en une phrase, projection, maintenance réelle, constats, période en pastille, mensurations, force', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const t = todayStr();
    userProfile.mesures = {};
    for (let k = 0; k <= 34; k++) {
      const d = shiftDate(t, -k), j = getDay(d), we = [0, 6].includes(new Date(d + 'T12:00:00').getDay());
      j.weight = Math.round((80 + k * 0.03) * 100) / 100;
      j.meals[MEALS[0]].push({ name: 'Poulet rôti', grams: 300, kcal: we ? 2500 : 2000, p: 150, c: 200, f: 70 });
      saveData(d);
    }
    userProfile.mesures[shiftDate(t, -25)] = { tailleCm: 86 };
    userProfile.mesures[shiftDate(t, -2)] = { tailleCm: 84.5 };
    userProfile.poidsVise = 78;
    const exo = toutesLesExercices().find(e => e.groupe === 'pectoraux');
    const seance = (id, date, poids) => ({ id, programmeNom: 'Pecs', date, debut: Date.now(), fin: Date.now(), dureeMin: 50, maj: Date.now(),
      exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids, reps: 10, fait: true }, { poids, reps: 10, fait: true }, { poids, reps: 9, fait: true }] }] });
    musculationHistorique.push(seance('a1', shiftDate(t, -45), 60), seance('a2', shiftDate(t, -38), 60), seance('b1', shiftDate(t, -20), 62.5), seance('b2', shiftDate(t, -6), 65));
    const j = getDay(t); j.workouts = j.workouts || []; j.workouts.push({ type: 'course', time: 30, distance: 5, intensite: 2, cardio: true }); saveData(t);
    buildMasterArrays();
    choisirPeriodeStats('30');
    ouvrirProgres();
  });
  await page.waitForTimeout(300);
  let r = await page.evaluate(() => ({
    phrase: document.querySelector('.pg-heros h3').textContent,
    sous: document.querySelector('.pg-heros p').textContent,
    courbe: !!document.querySelector('.pg-heros .pg-h-courbe .pg-h-proj'),
    tuiles: document.querySelectorAll('#pg-resume .pg-tuile--lien').length,
    maint: Number((document.querySelector('#pg-resume .pg-maint b').textContent.match(/[\d\s ]+/) || [''])[0].replace(/\D/g, '')),
    faits: [...document.querySelectorAll('#pg-resume .pg-fait')].map(f => f.textContent.replace(/\s+/g, ' ').trim()),
    serie: document.querySelector('#pg-resume .pg-serie').textContent,
    cal: document.querySelectorAll('#pg-resume .pg-cal i').length,
    ligne: document.getElementById('stats-periode-resume').textContent
  }));
  assert.match(r.phrase, /^Tu perds 0,2 kg par semaine sans perdre de force\.$/);
  assert.match(r.sous, /objectif 78 kg vers le/);
  assert.ok(r.courbe);
  assert.equal(r.tuiles, 4);
  assert.ok(r.maint >= 2300 && r.maint <= 2450, 'maintenance ' + r.maint);
  assert.ok(r.faits.some(f => /1 record/.test(f)), r.faits.join(' | '));
  assert.ok(r.faits.some(f => /Le week-end : \+500 kcal/.test(f)), r.faits.join(' | '));
  assert.match(r.serie, /35 jours\s*de suite.*record 35/);
  assert.equal(r.cal, 30);
  assert.match(r.ligne, /comparé aux 30 jours d’avant$/);
  // Une tuile ouvre son onglet.
  await page.click('#pg-resume .pg-tuile--lien');
  assert.equal(await page.evaluate(() => categorieStatsActive()), 'poids');
  // La période : pastille, menu, choix, menu refermé.
  await page.click('#pg-periode-btn');
  assert.equal(await page.evaluate(() => document.getElementById('pg-periode-menu').classList.contains('hidden')), false);
  await page.click('#stats-periode button:nth-child(3)');
  r = await page.evaluate(() => ({ p: periodeStats, lib: document.getElementById('pg-periode-lib').textContent, ferme: document.getElementById('pg-periode-menu').classList.contains('hidden') }));
  assert.deepEqual(r, { p: '90', lib: '3 mois', ferme: true });
  await page.evaluate(() => choisirPeriodeStats('30'));
  // Corps : mensurations et leur écart, projection.
  r = await page.evaluate(() => ({ mesures: document.getElementById('pg-mensurations').textContent.replace(/\s+/g, ' '), proj: document.getElementById('pg-projection-corps').textContent }));
  assert.match(r.mesures, /Tour de taille\s*84,5 cm\s*−1,5 cm/);
  assert.match(r.proj, /objectif 78 kg vers le/);
  // Repas : un seul graphique visible, choisi au sélecteur ; week-ends marqués.
  await page.evaluate(() => choisirOngletStats('nutrition'));
  await page.waitForFunction(() => caloriesChartInstance && caloriesChartInstance.options.plugins.weekEnds);
  await page.click('#nutri-series-nav button:nth-child(5)');
  r = await page.evaluate(() => ({ actives: [...document.querySelectorAll('#ecran-stats .nutri-serie--active')].map(d => d.dataset.serie),
    weekEnds: caloriesChartInstance.options.plugins.weekEnds.dates.length, top: document.querySelector('#pg-top-aliments b').textContent }));
  assert.deepEqual(r, { actives: ['eau'], weekEnds: 30, top: 'Poulet rôti' });
  // Cardio : la semaine en cours et ce qu'il manque.
  await page.evaluate(() => choisirOngletStats('activite'));
  assert.match(await page.textContent('#pg-cardio-semaine'), /30 \/ 150 min.*Encore 120 min/s);
  // Muscu : force exercice par exercice, bulle au toucher d'une case.
  await page.evaluate(() => choisirOngletStats('muscu'));
  await page.waitForTimeout(250);
  assert.match(await page.textContent('#pg-force .pg-lift em'), /↗ \+\d+ %/);
  await page.click('#pg-grille-muscu .zones-case:not(.vide)');
  r = await page.evaluate(() => { const b = document.getElementById('pg-bulle'); return { visible: b.classList.contains('visible'), texte: b.textContent }; });
  assert.ok(r.visible);
  assert.match(r.texte, /Pectoraux · .* : \d+(,\d)? séries?/);
  // Poids visé : effacé, la phrase invite à en fixer un.
  await page.evaluate(() => { userProfile.poidsVise = null; choisirOngletStats('resume'); majToutesStats(); });
  assert.match(await page.textContent('.pg-heros p'), /Fixe un poids visé/);
}));

test("Progrès rangé : les pas dans Cardio (courbe dessinée sans passer par Repas), plus de « Prévision vs réalité », le Résumé ne répète pas le poids, grille muscu repliée, titres d'une seule taille sur iPhone", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const t = todayStr(), attendre = ms => new Promise(fin => setTimeout(fin, ms));
    for (let k = 0; k <= 20; k++) {
      const d = shiftDate(t, -k), j = getDay(d);
      j.weight = Math.round((80 + k * 0.05) * 100) / 100;
      j.steps = 6000 + k * 100;
      j.meals[MEALS[0]].push({ name: 'Riz', grams: 300, kcal: 2000, p: 120, c: 250, f: 60 });
      saveData(d);
    }
    // Deux grands muscles et deux petits travaillés.
    const exo = g => toutesLesExercices().find(e => e.groupe === g);
    const seance = (id, date) => ({ id, programmeNom: 'Tout', date, debut: Date.now(), fin: Date.now(), dureeMin: 50, maj: Date.now(),
      exercices: ['pectoraux', 'dos', 'mollets', 'abdos'].map(g => ({ exerciceId: exo(g).id, nom: exo(g).nom, series: [1, 2, 3].map(() => ({ poids: 20, reps: 10, fait: true })) })) });
    musculationHistorique.push(seance('s1', shiftDate(t, -9)), seance('s2', shiftDate(t, -3)));
    sauvegarderHistorique();
    buildMasterArrays();
    choisirPeriodeStats('30');
    ouvrirProgres();
    await attendre(300);
    const res = {};
    res.puces = [...document.querySelectorAll('.pg-heros-puces > div span')].map(x => x.textContent);
    res.tuilePoids = document.querySelector('#pg-resume .pg-tuile--lien').textContent.replace(/\s+/g, ' ');
    // Cardio tout de suite, sans passer par Repas (qui dessinait la courbe des pas).
    choisirOngletStats('activite');
    await attendre(300);
    res.pas = { tete: document.getElementById('pg-pas-tete').textContent.replace(/\s+/g, ' '),
      onglet: stepsChartInstance ? stepsChartInstance.canvas.closest('.stats-tab').dataset.tab : null,
      jours: stepsChartInstance ? stepsChartInstance.data.datasets[0].data.filter(v => v > 0).length : 0, largeur: stepsChartInstance ? stepsChartInstance.width : 0 };
    choisirOngletStats('poids');
    await attendre(300);
    const corps = document.querySelector('#ecran-stats .stats-tab[data-tab="poids"]');
    res.corps = { pas: !!corps.querySelector('#stepsChart, #pg-pas-tete'), prevision: /Prévision vs réalité/.test(corps.textContent), tuiles: corps.querySelectorAll('#grille-cles .cle').length };
    choisirOngletStats('muscu');
    await attendre(300);
    const lignes = () => [...document.querySelectorAll('#pg-grille-muscu .zones-grille-ligne:not(.zones-grille-tete) [role="rowheader"]')].map(x => x.textContent);
    const bouton = () => document.querySelector('#pg-grille-muscu .zones-grille-plus');
    res.grille = { avant: lignes(), bouton: bouton().textContent, encours: document.querySelector('#pg-grille-muscu .zones-grille-encours').textContent,
      lundi: String(dateLocale(lundiDeLaSemaine(t)).getDate()) };
    bouton().click();
    Object.assign(res.grille, { apres: lignes(), bouton2: bouton().textContent, ouvert: bouton().getAttribute('aria-expanded') });
    // Titres de section : une seule taille, d'un onglet à l'autre (hors volets repliés de Muscu).
    res.titres = {};
    for (const o of ONGLETS_STATS) {
      choisirOngletStats(o);
      await attendre(60);
      const tab = document.querySelector(`#ecran-stats .stats-tab[data-tab="${o}"]`);
      res.titres[o] = [...new Set([...tab.querySelectorAll('.pg-h, .titre-section')].filter(h => !h.closest('.pg-repli') && h.offsetParent).map(h => getComputedStyle(h).fontSize))];
    }
    res.ios = document.documentElement.classList.contains('app-ios');
    return res;
  });
  // Résumé : la variation du poids est dans la tuile Poids, plus en double dans la grande carte.
  assert.deepEqual(r.puces, ['force (1RM est.)', 'jours dans la cible']);
  assert.match(r.tuilePoids, /Poids.*kg.*[−+][\d,]+ kg/);
  // Cardio : les pas, avec leur courbe, dessinée sans avoir ouvert Repas.
  assert.match(r.pas.tete, /pas \/ jour/);
  assert.equal(r.pas.onglet, 'activite');
  assert.ok(r.pas.jours >= 20 && r.pas.largeur > 0, JSON.stringify(r.pas));
  // Corps : ni pas ni « Prévision vs réalité » (doublon de « Ta maintenance réelle »).
  assert.deepEqual(r.corps, { pas: false, prevision: false, tuiles: 2 });
  // Muscu : les grands muscles d'abord ; les autres derrière le bouton, sous les premiers.
  assert.ok(r.grille.avant.includes('Pectoraux') && r.grille.avant.includes('Dos'), r.grille.avant.join());
  assert.ok(!r.grille.avant.includes('Mollets') && !r.grille.avant.includes('Abdominaux'), r.grille.avant.join());
  assert.match(r.grille.bouton, /^Voir (les \d+ autres muscles|l'autre muscle)$/);
  assert.deepEqual(r.grille.apres.slice(0, r.grille.avant.length), r.grille.avant);
  assert.ok(r.grille.apres.includes('Mollets') && r.grille.apres.includes('Abdominaux'), r.grille.apres.join());
  assert.equal(r.grille.bouton2, 'Seulement les grands muscles');
  assert.equal(r.grille.ouvert, 'true');
  assert.equal(r.grille.encours, r.grille.lundi, 'la semaine en cours porte la date de son lundi');
  // Une seule taille de titre dans tout Progrès, sur iPhone.
  assert.equal(r.ios, true);
  assert.equal(new Set(Object.values(r.titres).flat()).size, 1, JSON.stringify(r.titres));
}));

test('Progrès : pesées sur une partie de la période, le rythme se rapporte aux jours pesés et colle à la maintenance réelle', () => avecAppli({}, async ({ page }) => {
  // 30 jours de repas notés, mais des pesées seulement les 19 derniers jours (−1 kg par semaine).
  // Diviser l'écart de tendance par les 30 jours donnait 0,5 kg par semaine, alors que la
  // maintenance réelle, calculée sur les jours pesés, annonçait un déficit de près de 1 kg.
  await page.evaluate(() => {
    const t = todayStr();
    for (let k = 0; k <= 29; k++) {
      const d = shiftDate(t, -k), j = getDay(d);
      if (k <= 18) j.weight = Math.round((90 + k / 7) * 100) / 100;
      j.meals[MEALS[0]].push({ name: 'Poulet rôti', grams: 300, kcal: 2000, p: 150, c: 200, f: 70 });
      saveData(d);
    }
    buildMasterArrays();
    choisirPeriodeStats('30');
    ouvrirProgres();
  });
  await page.waitForTimeout(300);
  const r = await page.evaluate(() => ({
    phrase: document.querySelector('.pg-heros h3').textContent,
    maint: document.querySelector('#pg-resume .pg-maint').textContent.replace(/\s+/g, ' ')
  }));
  const m = r.maint.match(/([\d ]+) kcal.*Sur ces 30 jours, tu manges (\d+) % de ta maintenance → −(\d+),(\d) kg par semaine/);
  assert.ok(m, r.maint);
  const kcal = Number(m[1].replace(/\D/g, '')), pct = Number(m[2]), rythme = Number(m[3] + '.' + m[4]);
  // Le déficit que donne la maintenance réelle, converti en kilos par semaine, est le rythme affiché.
  const deficit = (1 - pct / 100) * kcal * 7 / 7700;
  assert.ok(Math.abs(deficit - rythme) <= 0.08, `déficit ${deficit.toFixed(2)} kg/sem. contre ${rythme} affiché`);
  assert.ok(rythme >= 0.8 && rythme <= 1, 'rythme ' + rythme);
  assert.match(r.phrase, new RegExp('^Tu perds ' + m[3] + ',' + m[4] + ' kg par semaine'));
}));

test('Progrès : toucher « Ta maintenance réelle » l\'explique avec les chiffres de la période, ou dit ce qu\'il manque', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const t = todayStr();
    for (let k = 0; k <= 29; k++) {
      const d = shiftDate(t, -k), j = getDay(d);
      if (k <= 18) j.weight = Math.round((90 + k / 7) * 100) / 100;
      j.meals[MEALS[0]].push({ name: 'Poulet rôti', grams: 300, kcal: 2000, p: 100, c: 200, f: 70 });
      saveData(d);
    }
    buildMasterArrays();
    choisirPeriodeStats('30');
    ouvrirProgres();
  });
  await page.waitForTimeout(300);
  const carte = '#pg-resume .pg-maint--lien';
  assert.match(await page.getAttribute(carte, 'aria-label'), /^Ta maintenance réelle : [\d\s  ]+ kcal par jour, tu en manges \d+ %\. Voir l'explication$/);
  await page.click(carte);
  await page.waitForSelector('#feuille-maintenance.show');
  const lire = () => page.evaluate(() => {
    const f = document.getElementById('feuille-maintenance');
    const kcal = el => Number(el.textContent.replace(/[^\d]/g, ''));
    const lignes = [...f.querySelectorAll('.mx-calcul li')];
    return {
      tete: f.querySelector('.mx-tete b').textContent,
      carte: document.querySelector('#pg-resume .pg-maint b').textContent,
      lignes: lignes.map(l => [l.querySelector('span').textContent, l.querySelector('b').textContent.trim()]),
      valeurs: lignes.map(l => kcal(l.querySelector('b'))),
      anneau: document.querySelector('#pg-resume .pg-maint .pg-anneau text').textContent,
      repere: (f.querySelector('.mx-repere') || {}).textContent,
      zone: (f.querySelector('.mx-zones .ici') || {}).textContent,
      barre: f.querySelectorAll('.mx-barre i.ici').length,
      texte: f.querySelector('.mx').textContent.replace(/\s+/g, ' '),
      focus: document.activeElement === f.querySelector('.feuille-fermer'),
      large: f.querySelector('.feuille-contenu').scrollWidth <= f.querySelector('.feuille-contenu').clientWidth
    };
  });
  let r = await lire();
  assert.equal(r.tete, r.carte);
  // Le calcul s'additionne : mangé + puisé dans les réserves = maintenance.
  assert.deepEqual(r.lignes.map(l => l[0]), ['Mangé', 'Puisé dans tes réserves', 'Ta maintenance']);
  assert.match(r.lignes[1][1], /^\+ /);
  assert.equal(r.valeurs[0] + r.valeurs[1], r.valeurs[2]);
  assert.equal(r.valeurs[2], Number(r.carte.replace(/[^\d]/g, '')));
  assert.match(r.texte, /ta tendance a baissé de \d+,\d kg en \d+ jours/);
  // Le pourcentage de la carte, placé sur l'échelle, avec la zone et le rythme de la balance.
  assert.equal(r.repere, r.anneau);
  assert.equal(r.barre, 1);
  const pct = Number(r.anneau.replace(/[^\d]/g, ''));
  assert.match(r.zone, pct < 75 ? /^Gros déficit/ : pct < 95 ? /^Déficit/ : /./);
  assert.match(r.texte, /Sur ta balance, ça donne −\d,\d\s?kg par semaine\./);
  // 100 g de protéines pour 92 kg environ : sous 1,6 g par kilo, la feuille le dit.
  assert.match(r.texte, /Tu es à 1,\d g de protéines par kilo : vise au moins 1,6 g, soit environ 1\d5 g par jour/);
  assert.match(r.texte, /Pour un chiffre juste/);
  assert.ok(r.focus, 'la croix prend le focus');
  assert.ok(r.large, 'rien ne dépasse sur le côté');
  // Se ferme par sa croix ; s'ouvre aussi au clavier.
  await page.click('#feuille-maintenance .feuille-fermer');
  assert.equal(await page.$('#feuille-maintenance.show'), null);
  await page.focus(carte);
  await page.keyboard.press('Enter');
  await page.waitForSelector('#feuille-maintenance.show');
  // Sans pesées : la carte attend, la feuille dit ce qu'il manque.
  await page.evaluate(() => {
    fermerFeuilles();
    const t = todayStr();
    for (let k = 0; k <= 29; k++) { const d = shiftDate(t, -k); delete getDay(d).weight; saveData(d); }
    buildMasterArrays();
    majToutesStats();
  });
  await page.waitForTimeout(200);
  await page.click(carte);
  await page.waitForSelector('#feuille-maintenance.show');
  r = await lire();
  assert.equal(r.tete, 'Bientôt');
  assert.deepEqual(r.lignes.map(l => l[1]), ['0 / 4', '0 / 14 j', '0 / 10']);
  assert.match(r.texte, /Ce qu'il faut pour la calculer/);
}));

test("maintenance réelle : la même sur 7 jours, 30 jours et 3 mois (calculée sur les 3 derniers mois), ce qu'on en mange suit la période ; 6 mois seulement s'il manque des pesées", () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const t = todayStr();
    // 60 jours pesés et notés (−0,05 kg par jour), un peu moins mangé les 7 derniers.
    for (let k = 1; k <= 60; k++) {
      const d = shiftDate(t, -k), j = getDay(d);
      j.weight = Math.round((85 + 0.05 * k) * 100) / 100;
      j.meals[MEALS[0]].push({ name: 'Poulet rôti', grams: 300, kcal: k <= 7 ? 1800 : 2100, p: 150, c: 200, f: 70 });
      saveData(d);
    }
    buildMasterArrays();
    choisirPeriodeStats('30');
    ouvrirProgres();
  });
  await page.waitForTimeout(300);
  const lire = cle => page.evaluate(cle => {
    choisirPeriodeStats(cle);
    const { s, e } = bornesPlage(), b = bilanPeriode(s, e);
    const c = document.querySelector('#pg-resume .pg-maint');
    return { kcal: Number(c.querySelector('b').textContent.replace(/\D/g, '')), texte: c.textContent.replace(/\s+/g, ' '), moy: b.moyConso, jours: e - s + 1 };
  }, cle);
  const r7 = await lire('7'), r30 = await lire('30'), r90 = await lire('90');
  // Sur 7 jours, plus de « Bientôt » : le même chiffre qu'à 30 jours et 3 mois.
  assert.ok(r7.kcal > 2000 && r7.kcal < 3000, r7.texte);
  assert.deepEqual([r30.kcal, r90.kcal], [r7.kcal, r7.kcal]);
  assert.match(r7.texte, /Calculée sur tes 3 derniers mois \(pesées, repas notés\), pas sur une formule\. Sur ces 7 jours, tu manges (\d+) % de ta maintenance/);
  // Ce qu'on en mange, lui, est celui de la période affichée.
  const pct = r => Number(r.texte.match(/tu manges (\d+) %/)[1]);
  assert.equal(pct(r7), Math.round(r7.moy / r7.kcal * 100));
  assert.equal(pct(r30), Math.round(r30.moy / r30.kcal * 100));
  assert.ok(pct(r7) < pct(r30), `${pct(r7)} % sur 7 jours, ${pct(r30)} % sur 30`);
  assert.match(r30.texte, /Sur ces 30 jours, tu manges/);
  // La feuille, sur 7 jours : le calcul sur les 3 mois, ce qu'on en mange sur les 7 jours.
  await page.evaluate(() => choisirPeriodeStats('7'));
  await page.click('#pg-resume .pg-maint--lien');
  await page.waitForSelector('#feuille-maintenance.show');
  let f = await page.evaluate(() => {
    const f = document.getElementById('feuille-maintenance');
    return { tete: f.querySelector('.mx-tete b').textContent, h4: [...f.querySelectorAll('h4')].map(h => h.textContent), fenetre: (f.querySelector('.mx-fenetre') || {}).textContent };
  });
  assert.equal(Number(f.tete.replace(/\D/g, '')), r7.kcal);
  assert.match(f.h4[0], /^Le calcul, du /);
  assert.equal(f.h4[1], `Sur ces 7 jours, tu en manges ${pct(r7)} %`);
  assert.equal(f.fenetre, "Toujours calculée sur tes 3 derniers mois, quelle que soit la période affichée : sur quelques jours, la balance bouge surtout avec l'eau.");
  // Deux pesées seulement sur les 3 derniers mois, assez avant : la maintenance va chercher 6 mois.
  await page.evaluate(() => {
    fermerFeuilles();
    const t = todayStr();
    for (let k = 1; k <= 60; k++) if (k !== 1 && k !== 30) { delete getDay(shiftDate(t, -k)).weight; saveData(shiftDate(t, -k)); }
    for (let k = 100; k <= 140; k++) {
      const d = shiftDate(t, -k), j = getDay(d);
      j.weight = Math.round((90 + 0.05 * (k - 100)) * 100) / 100;
      j.meals[MEALS[0]].push({ name: 'Poulet rôti', grams: 300, kcal: 2100, p: 150, c: 200, f: 70 });
      saveData(d);
    }
    buildMasterArrays();
    choisirPeriodeStats('7');
  });
  await page.waitForTimeout(200);
  const r6 = await lire('7');
  assert.match(r6.texte, /Calculée sur tes 6 derniers mois \(pesées, repas notés\)/);
  await page.click('#pg-resume .pg-maint--lien');
  await page.waitForSelector('#feuille-maintenance.show');
  f = await page.evaluate(() => document.querySelector('#feuille-maintenance .mx-fenetre').textContent);
  assert.equal(f, 'Calculée sur tes 6 derniers mois : sur 3 mois, il manquait des pesées ou des repas notés.');
}));

test('maintenance réelle : le gras (9 440 kcal le kilo) et la masse maigre (1 816) comptés à part quand la balance mesure la masse grasse', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const ligne = (n, f) => Array.from({ length: n }, (_, t) => f(t));
    // Perte de 0,7 kg par semaine, dont 80 % de gras : 28 mesures sur 27 jours.
    const perte = ligne(28, t => { const w = 90 - 0.1 * t, fm = 18 - 0.08 * t; return [t, w, fm / w * 100]; });
    const a = partGrasMaigre(-0.1, perte, 28);
    // Que du muscle (le gras ne bouge pas) : 0,49 kg par semaine.
    const b = partGrasMaigre(-0.07, ligne(28, t => { const w = 90 - 0.07 * t; return [t, w, 18 / w * 100]; }), 28);
    const arr = v => Math.round(v * 100) / 100 + 0;
    return {
      perte: [arr(a.penteGras), arr(a.penteMaigre), Math.round(a.kcalJour), a.mesures, Math.round(-0.1 * KCAL_PAR_KG)],
      muscle: [arr(b.penteGras), arr(b.penteMaigre), Math.round(b.kcalJour), Math.round(-0.07 * KCAL_PAR_KG)],
      peu: partGrasMaigre(-0.1, perte.slice(0, 5), 28),
      courte: partGrasMaigre(-0.1, perte.slice(0, 12), 28).raison,
      // ±1,5 kg de gras d'un jour à l'autre : trop de bruit pour une pente.
      bruit: partGrasMaigre(-0.1, perte.map((p, k) => [p[0], p[1], (18 - 0.08 * p[0] + (k % 2 ? 1.5 : -1.5)) / p[1] * 100]), 28).raison,
      // 1 kg de masse maigre par semaine : ce n'est pas le corps, c'est la mesure.
      incoherent: partGrasMaigre(-0.1, ligne(28, t => { const w = 90 - 0.1 * t, fm = 18 + 0.043 * t; return [t, w, fm / w * 100]; }), 28).raison
    };
  });
  // −0,08 kg de gras × 9 440 − 0,02 kg de masse maigre × 1 816 = −792 kcal par jour (7 700 kcal par kilo disaient −770).
  assert.deepEqual(r.perte, [-0.08, -0.02, -792, 28, -770]);
  // Perdre du muscle : 127 kcal puisés par jour, pas 539 — la maintenance est 412 kcal plus basse.
  assert.deepEqual(r.muscle, [0, -0.07, -127, -539]);
  assert.deepEqual(r.peu, { raison: 'peu', mesures: 5 });
  assert.equal(r.courte, 'courte');
  assert.equal(r.bruit, 'bruit');
  assert.equal(r.incoherent, 'incoherent');
}));

test('Progrès : avec la masse grasse de la balance, la maintenance sépare le gras puisé et la masse maigre perdue ; sans assez de mesures, la feuille dit pourquoi', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => {
    const t = todayStr();
    // 0,06 kg par jour, dont 0,02 de gras : surtout de la masse maigre.
    for (let k = 0; k <= 29; k++) {
      const d = shiftDate(t, -k), j = getDay(d), w = Math.round((88 + 0.06 * k) * 1000) / 1000, fm = 18 + 0.02 * k;
      j.weight = w;
      j.meals[MEALS[0]].push({ name: 'Poulet rôti', grams: 300, kcal: 2000, p: 100, c: 200, f: 70 });
      userProfile.mesures = userProfile.mesures || {};
      userProfile.mesures[d] = { poids: w, grassePct: fm / w * 100 };
      saveData(d);
    }
    saveData();
    buildMasterArrays();
    choisirPeriodeStats('30');
    ouvrirProgres();
  });
  await page.waitForTimeout(300);
  const lire = () => page.evaluate(() => {
    const f = document.getElementById('feuille-maintenance');
    const lignes = [...f.querySelectorAll('.mx-calcul li')];
    return {
      carte: document.querySelector('#pg-resume .pg-maint').textContent.replace(/\s+/g, ' '),
      lignes: lignes.map(l => l.querySelector('span').textContent),
      valeurs: lignes.map(l => (l.querySelector('b').textContent.trim().startsWith('−') ? -1 : 1) * Number(l.querySelector('b').textContent.replace(/[^\d]/g, ''))),
      details: lignes.map(l => ((l.querySelector('small') || {}).textContent || '').replace(/\u00a0/g, ' ')),
      note: ((f.querySelector('.mx-calcul + .mx-note') || {}).textContent || '').replace(/\u00a0/g, ' '),
      conseils: f.querySelector('.mx-conseils').textContent
    };
  });
  await page.click('#pg-resume .pg-maint--lien');
  await page.waitForSelector('#feuille-maintenance.show');
  let r = await lire();
  assert.match(r.carte, /Calculée sur tes 3 derniers mois \(pesées, masse grasse, repas notés\), pas sur une formule\./);
  assert.deepEqual(r.lignes, ['Mangé', 'Gras puisé', 'Masse maigre perdue', 'Ta maintenance']);
  // 0,02 kg de gras par jour × 9 440 = 189 kcal ; le reste, la masse maigre ; les lignes s'additionnent.
  assert.equal(r.valeurs[0], 2000);
  assert.equal(r.valeurs[1], 189);
  assert.equal(r.valeurs[0] + r.valeurs[1] + r.valeurs[2], r.valeurs[3]);
  // À 7 700 kcal le kilo, la même tendance aurait donné environ 2 420 kcal.
  assert.ok(r.valeurs[3] >= 2240 && r.valeurs[3] <= 2260, String(r.valeurs[3]));
  assert.match(r.details[1], /^ta masse grasse a baissé de 0,\d kg en \d+ jours \(1 kg de gras ≈ 9 440 kcal\)$/);
  assert.match(r.details[2], /^ta masse maigre \(muscle, eau, glycogène\) a baissé de [\d,]+ kg \(1 kg ≈ 1 816 kcal\)$/);
  assert.match(r.note, /^Calculé avec ta masse grasse : 29 mesures de ta balance sur ces jours-là\./);
  assert.doesNotMatch(r.conseils, /Si ta balance mesure la masse grasse/);
  // Cinq mesures seulement : 7 700 kcal par kilo, et la feuille dit pourquoi.
  await page.evaluate(() => {
    fermerFeuilles();
    const t = todayStr();
    for (let k = 5; k <= 29; k++) delete userProfile.mesures[shiftDate(t, -k)].grassePct;
    saveData(); buildMasterArrays(); majToutesStats();
  });
  await page.waitForTimeout(200);
  await page.click('#pg-resume .pg-maint--lien');
  await page.waitForSelector('#feuille-maintenance.show');
  r = await lire();
  assert.deepEqual(r.lignes, ['Mangé', 'Puisé dans tes réserves', 'Ta maintenance']);
  assert.match(r.carte, /Calculée sur tes 3 derniers mois \(pesées, repas notés\), pas sur une formule\./);
  assert.equal(r.note, "Ta masse grasse n'est pas prise en compte : 5 mesures sur ces jours-là, il en faut 8 étalées sur 21 jours. Le calcul garde 1 kg ≈ 7 700 kcal.");
  assert.match(r.conseils, /Si ta balance mesure la masse grasse \(Withings, Apple Santé\), pèse-toi dessus presque chaque jour/);
}));

test('balance Withings : les pesées des 90 derniers jours complètent les jours sans pesée (poids, masse grasse, muscle), sans rien écraser, au plus toutes les 30 minutes', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    sessionUtilisateur = { id: 'u-1', email: 'moi@test.fr' };
    etatWithings = { connecte: true, connu: true };
    const auj = todayStr(), hier = shiftDate(auj, -1), avant = shiftDate(auj, -2);
    const ts = (d, h) => Math.floor(new Date(d + 'T' + h).getTime() / 1000);
    const appels = [];
    supa = { functions: { invoke: async (nom, o) => { appels.push([nom, o.body]); return { data: { status: 0, body: { measuregrps: [
      { date: ts(auj, '07:30:00'), measures: [{ type: 1, value: 80430, unit: -3 }, { type: 6, value: 183, unit: -1 }, { type: 76, value: 6250, unit: -2 }] },
      { date: ts(auj, '06:00:00'), measures: [{ type: 1, value: 81000, unit: -3 }, { type: 6, value: 190, unit: -1 }] },   // plus ancienne le même jour : ignorée
      { date: ts(hier, '07:00:00'), measures: [{ type: 1, value: 81200, unit: -3 }, { type: 6, value: 185, unit: -1 }] },
      { date: ts(avant, '07:00:00'), measures: [{ type: 1, value: 81500, unit: -3 }, { type: 6, value: 186, unit: -1 }] }
    ] } }, error: null }; } } };
    getDay(hier).weight = 82; saveData(hier);              // saisi à la main : gardé
    userProfile.mesures = { [avant]: { grassePct: 20 } };  // déjà mesuré : gardé
    const n = await synchroniserWithings(true);
    const encore = await synchroniserWithings();           // moins de 30 minutes après : pas d'appel
    const m = d => userProfile.mesures[d] || {};
    return { n, encore, appels: appels.map(a => [a[0], a[1].action, Math.round((Date.now() / 1000 - a[1].depuis) / 86400)]),
      auj: [getDay(auj).weight, m(auj).poids ?? null, m(auj).grassePct ?? null, m(auj).muscleKg ?? null],
      hier: [getDay(hier).weight, m(hier).poids ?? null, m(hier).grassePct ?? null],
      avant: [getDay(avant).weight, m(avant).poids ?? null, m(avant).grassePct ?? null] };
  });
  assert.deepEqual(r, { n: 3, encore: 0, appels: [['withings', 'mesures', 90]],
    auj: [80.4, 80.4, 18.3, 62.5], hier: [82, null, 18.5], avant: [81.5, 81.5, 20] });
}));

test('nouvel utilisateur : « Premiers pas » se coche dès le premier repas noté, le questionnaire écrit ses nombres à la française', () => avecAppli({}, async ({ page }) => {
  // La carte telle qu'elle est juste après le questionnaire.
  await page.evaluate(() => {
    userProfile.onboarding = new Date().toISOString();
    userProfile.premiersPas = { interets: INTERETS.slice(), masque: false };
    allerA('repas'); renderApp();
  });
  const etape = () => page.evaluate(() => {
    const e = [...document.querySelectorAll('#premiers-pas .pp-etape')].find(x => /premier repas/.test(x.textContent));
    return { fait: e.classList.contains('pp-fait'), compte: document.querySelector('#premiers-pas .pp-anneau b').textContent };
  });
  assert.deepEqual(await etape(), { fait: false, compte: '1/5' });
  // Un aliment ajouté : l'étape se coche sans changer d'écran.
  await page.evaluate(() => addItemToMeal('breakfast', { name: 'Banane', grams: 120, kcal: 107, p: 1, c: 24, f: 0 }));
  assert.deepEqual(await etape(), { fait: true, compte: '2/5' });
  // La carte terminée ne présume pas du genre.
  await page.evaluate(() => { userProfile.premiersPas.interets = ['nutrition']; const j = getDay(todayStr()); j.steps = 6000; saveData(todayStr()); renderPremiersPas(); });
  assert.equal(await page.textContent('#premiers-pas h3'), "Bravo, c'est parti !");
  // Le résultat du questionnaire : 1 813, pas 1813.
  const r = await page.evaluate(() => {
    ouvrirBilanInitial();
    onbReponses.gender = 'm'; onbReponses.pasHabituels = 6000; onbReponses.goal = 'seche';
    document.getElementById('onb-age').value = 29; document.getElementById('onb-taille').value = 178; document.getElementById('onb-poids').value = 84;
    onbSuivant(4);
    return { cible: document.getElementById('onb-cible').textContent, detail: document.getElementById('onb-detail').textContent };
  });
  assert.match(r.cible, /^\d\s\d{3}$/);
  assert.match(r.detail, /Métabolisme de base\d\s\d{3} kcal/);
  assert.match(r.detail, /Dépense estimée\d\s\d{3} kcal/);
  // 1 813 kcal, c'est aussi son métabolisme de base : le questionnaire dit pourquoi.
  assert.match(r.detail, /ne descend pas sous ton métabolisme de base/);
  // « Indique tes pas du jour → Faire » ouvre la saisie des pas (le champ de l'écran Activité est masqué).
  const pas = await page.evaluate(() => {
    bilanForce = false; fermerModal('modal-bienvenue');
    faireEtapePremiersPas('pas');
    return { ecran: ecranActif, feuille: document.getElementById('feuille-saisie-rapide').classList.contains('show'), titre: document.getElementById('saisie-rapide-titre').textContent };
  });
  assert.deepEqual(pas, { ecran: 'repas', feuille: true, titre: 'Pas du jour' });
  // « Ta journée » écrit ses nombres à la française.
  const journee = await page.evaluate(() => { fermerFeuilles(); ouvrirDepense(); const d = document.getElementById('detail-depense').textContent; fermerModal('depense-modal'); return d; });
  assert.match(journee, /Dépense totale estimée\d\s\d{3} kcal/);
}));

test('sans réseau au lancement : recherche d\'aliment et connexion parlent à l\'utilisateur, pas de « projet Supabase »', () => avecAppli({}, async ({ page, dialogues }) => {
  // Ici, comme sur un iPhone ouvert hors réseau la première fois, la bibliothèque Supabase n'a pas pu se charger.
  const r = await page.evaluate(async () => {
    const avant = !!supa;
    const utilisateur = (await chercherAlimentsSupabase('banane')).probleme;
    sessionUtilisateur = { id: 'admin', email: ADMIN_EMAIL };
    const admin = (await chercherAlimentsSupabase('banane')).probleme;
    sessionUtilisateur = null;
    await connexionOuCreerCompte();
    return { avant, utilisateur, admin, note: document.getElementById('note-compte').textContent, intro: document.getElementById('compte-intro').textContent };
  });
  assert.equal(r.avant, false);
  assert.doesNotMatch(r.utilisateur, /Supabase|table|colonne/i);
  assert.match(r.utilisateur, /ne répond pas pour l'instant.*saisir les valeurs à la main/);
  assert.match(r.admin, /projet Supabase/, "l'administrateur garde le détail");
  // « Se connecter » sans bibliothèque : on retente de la charger, puis on dit qu'il n'y a pas de réseau.
  assert.equal(r.note, "Pas de réseau pour l'instant : connecte-toi dès que tu as du signal.");
  assert.ok(!dialogues.some(d => /Supabase/.test(d)), dialogues.join(' | '));
  assert.match(r.intro, /crée ton compte/);
}));

test('profil : le formulaire suit le profil enregistré et une saisie vide ne remplace rien', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    onbReponses.gender = 'f'; onbReponses.goal = 'seche'; onbReponses.pasHabituels = 6000;
    document.getElementById('onb-age').value = '41'; document.getElementById('onb-taille').value = '163'; document.getElementById('onb-poids').value = '68';
    await onbTerminer();
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    allerA('reglages');
    const formulaire = ['base-gender', 'base-age', 'base-height'].map(id => document.getElementById(id).value);
    // Corriger un seul champ ne réécrit pas les autres avec des valeurs par défaut.
    const sel = document.getElementById('base-gender'); sel.value = 'm'; sel.dispatchEvent(new Event('change'));
    const apresSexe = [userProfile.gender, userProfile.age, userProfile.height];
    // Un âge effacé garde l'ancien, et le champ le réaffiche.
    const age = document.getElementById('base-age'); age.value = ''; age.dispatchEvent(new Event('change'));
    const ageGarde = age.value;
    // Profil arrivé d'un autre appareil : le formulaire se met à jour.
    Object.assign(userProfile, { age: 52, height: 181 }); renderApp();
    return { formulaire, apresSexe, ageGarde, synchro: ['base-age', 'base-height'].map(id => document.getElementById(id).value) };
  });
  assert.deepEqual(r.formulaire, ['f', '41', '163']);
  assert.deepEqual(r.apresSexe, ['m', 41, 163]);
  assert.equal(r.ageGarde, '41');
  assert.deepEqual(r.synchro, ['52', '181']);
}));

test("boissons : l'hydratation suit la boisson (ajout, suppression, annulation, quantité), pas l'alcool", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const eau = () => Number(getDay(currentDate).eauMl) || 0;
    const ajouter = async (nom, ml) => { ouvrirManuel('breakfast'); uniteCourante = 'ml'; activeMealId = 'breakfast';
      document.getElementById('man-name').value = nom; document.getElementById('man-grams').value = ml; document.getElementById('man-kcal100').value = 45; await validerAjoutManuel(); };
    const e = {};
    await ajouter('Lait demi-écrémé', 250); e.lait = eau();
    await ajouter('Bière blonde', 500); e.biere = eau();
    await ajouter('Bière sans alcool', 330); e.sansAlcool = eau();
    supprimerAliment('breakfast', getDay(currentDate).meals.breakfast.findIndex(i => /Lait/.test(i.name))); e.suppression = eau();
    document.querySelector('#toast-annuler button').click(); e.annulation = eau();
    ouvrirPoidsAliment(document.querySelector('#meals-container .food-info[data-nom^="Lait"]'));
    document.getElementById('macros-popup-poids').value = 400; validerPoidsAliment(); e.quantite = eau();
    return e;
  });
  assert.deepEqual(r, { lait: 250, biere: 250, sansAlcool: 580, suppression: 330, annulation: 580, quantite: 730 });
}));

test("quantité modifiée : fibres, sucres, sel, gras saturés et poids cuit suivent, comme les calories ; une boisson dupliquée compte dans l'eau bue", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const jour = getDay(currentDate);
    const eau = () => Number(getDay(currentDate).eauMl) || 0;
    jour.meals.lunch = [
      { name: 'Riz basmati', grams: 100, unite: 'g', kcal: 352, p: 7.2, c: 78, f: 0.9, fib: 1.4, suc: 0.5, sel: 0.01, ags: 0.2, cuit: 280 },
      { name: 'Poulet', grams: 150, kcal: 165, p: 31, c: 0, f: 3.6, fib: '', suc: null },
      { name: 'Jus de pomme', grams: 200, unite: 'ml', kcal: 100, p: 0.2, c: 23, f: 0.2, suc: 20, eauMl: 200 },
    ];
    jour.eauMl = 200;
    saveData(currentDate); renderMeals(jour);
    const info = nom => document.querySelector('#meals-container .food-info[data-nom="' + nom + '"]');
    const aliment = nom => JSON.parse(JSON.stringify(getDay(currentDate).meals.lunch.find(i => i.name === nom)));
    const res = {};
    // Le riz passe de 100 g à 250 g.
    ouvrirPoidsAliment(info('Riz basmati')); document.getElementById('macros-popup-poids').value = 250; validerPoidsAliment();
    res.riz = aliment('Riz basmati');
    // Un détail inconnu (vide, absent) le reste : il ne devient pas un zéro.
    ouvrirPoidsAliment(info('Poulet')); document.getElementById('macros-popup-poids').value = 300; validerPoidsAliment();
    res.poulet = aliment('Poulet');
    // Le jus passe de ml à g, à 300 : la densité (1,04) fait le lien pour les sucres comme pour les calories.
    ouvrirPoidsAliment(info('Jus de pomme')); document.querySelector('#macros-popup-unite button[data-unite="g"]').click();
    document.getElementById('macros-popup-poids').value = 300; validerPoidsAliment();
    res.jus = aliment('Jus de pomme'); res.eauApresG = eau();
    // Une boisson dupliquée compte dans l'eau ; la retirer rend l'eau d'avant.
    getDay(currentDate).meals.lunch.push({ name: 'Lait', grams: 250, unite: 'ml', kcal: 115, p: 8, c: 12, f: 4, eauMl: 250 });
    ajusterEauJour(currentDate, 250); saveData(currentDate);
    res.eauAvantCopie = eau();
    dupliquerAliment('lunch', getDay(currentDate).meals.lunch.findIndex(i => i.name === 'Lait'));
    res.laits = getDay(currentDate).meals.lunch.filter(i => i.name === 'Lait').length; res.eauApresCopie = eau();
    supprimerAliment('lunch', getDay(currentDate).meals.lunch.findIndex(i => i.name === 'Lait'));
    res.eauApresRetrait = eau();
    return res;
  });
  const cent = x => Math.round(x * 100) / 100;
  assert.deepEqual(Object.assign({}, r.riz, { kcal: cent(r.riz.kcal), p: cent(r.riz.p), c: cent(r.riz.c), f: cent(r.riz.f) }),
    { name: 'Riz basmati', grams: 250, unite: 'g', kcal: 880, p: 18, c: 195, f: 2.25, fib: 3.5, suc: 1.25, sel: 0.03, ags: 0.5, cuit: 700 });
  assert.deepEqual([r.poulet.grams, r.poulet.kcal, r.poulet.fib, r.poulet.suc], [300, 330, '', null]);
  assert.deepEqual([r.jus.unite, r.jus.grams, r.jus.eauMl, Math.round(r.jus.kcal * 100) / 100, r.jus.suc], ['g', 300, undefined, 144.23, 28.85]);
  assert.equal(r.eauApresG, 0);
  assert.deepEqual([r.eauAvantCopie, r.laits, r.eauApresCopie, r.eauApresRetrait], [250, 2, 500, 250]);
}));

test("unité g / ml : choisie à la saisie d'un nouvel aliment et changée sur un aliment du jour (densité, eau bue)", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const eau = () => Number(getDay(currentDate).eauMl) || 0, presse = id => [...document.querySelectorAll('#' + id + ' button')].map(b => b.dataset.unite + ':' + b.getAttribute('aria-pressed'));
    ouvrirManuel('breakfast'); activeMealId = 'breakfast';
    const r = { depart: presse('man-unite') };
    document.querySelector('#man-unite button[data-unite="ml"]').click();
    r.choisi = [uniteCourante, presse('man-unite')];
    document.getElementById('man-name').value = 'Jus de pomme'; document.getElementById('man-grams').value = 200; document.getElementById('man-kcal100').value = 50;
    await validerAjoutManuel();
    const jour = () => getDay(currentDate).meals.breakfast, jus = () => jour().find(i => i.name === 'Jus de pomme');
    r.ajoute = [jus().unite, jus().grams, Math.round(jus().kcal), eau()];
    // Fiche de l'aliment : ml -> g ; même nombre, la densité du jus (1,04) fait le lien, il ne compte plus dans l'eau.
    ouvrirPoidsAliment(document.querySelector('#meals-container .food-info[data-nom="Jus de pomme"]'));
    r.fiche = presse('macros-popup-unite');
    document.querySelector('#macros-popup-unite button[data-unite="g"]').click(); validerPoidsAliment();
    r.enG = [jus().unite, jus().grams, Math.round(jus().kcal), jus().eauMl, eau()];
    ouvrirPoidsAliment(document.querySelector('#meals-container .food-info[data-nom="Jus de pomme"]'));
    document.querySelector('#macros-popup-unite button[data-unite="ml"]').click(); validerPoidsAliment();
    r.enMl = [jus().unite, jus().grams, Math.round(jus().kcal), eau()];
    return r;
  });
  assert.deepEqual(r.depart, ['g:true', 'ml:false']);
  assert.deepEqual(r.choisi, ['ml', ['g:false', 'ml:true']]);
  assert.deepEqual(r.ajoute, ['ml', 200, 104, 200]);
  assert.deepEqual(r.fiche, ['g:false', 'ml:true']);
  assert.deepEqual(r.enG, ['g', 200, 100, undefined, 0]);
  assert.deepEqual(r.enMl, ['ml', 200, 104, 200]);
}));

test('chiffres : même tendance du poids sur Repas du jour et Progrès, moyenne des journées terminées, nombres à la française', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const t = todayStr();
    userProfile.mesures = {};
    for (let k = 35; k >= 0; k--) {
      const d = shiftDate(t, -k), jour = getDay(d);
      jour.weight = Math.round((80 + k * 0.06 + (k % 3) * 0.2) * 10) / 10;
      jour.meals[MEALS[0]].push({ name: 'Test', kcal: k === 0 ? 400 : 1800 + (k % 5) * 40, p: 140, c: 200, f: 60 });
      saveData(d);
    }
    userProfile.mesures[t] = { poids: 80.3, grassePct: 17.5, muscleKg: 36.4 };
    allerA('repas'); renderApp();
    const poids = document.querySelector('#carte-stats-poids').textContent.match(/−[0-9,]+ kg\/sem\./)[0];
    const mesure = document.getElementById('resume-mesures').textContent;
    choisirPeriodeStats('30'); allerA('stats');
    await new Promise(res => setTimeout(res, 400));
    const phrase = document.querySelector('.pg-heros').textContent;
    choisirOngletStats('nutrition');
    await new Promise(res => setTimeout(res, 300));
    return { poids, phrase, moyRepas: document.querySelector('#ecran-stats').textContent.replace(/\s+/g, ' '), mesure };
  });
  const rythme = r.poids.replace('−', '').replace(' kg/sem.', '');
  assert.match(r.phrase, new RegExp('Tu perds ' + rythme + ' kg par semaine'));
  // 29 journées terminées (aujourd'hui, entamé, n'entre pas dans la moyenne).
  assert.match(r.moyRepas, /1\s883\s*kcal/);
  assert.match(r.mesure, /80,3 kg · 17,5 % de masse grasse · 36,4 kg de muscle/);
}));

/* Deux appareils d'un même compte (téléphone et tablette) sur un faux serveur. */
async function deuxAppareils(corps) {
  const serveur = creerServeur();
  const tel = await ouvrirAppli(navigateur, {}), tab = await ouvrirAppli(navigateur, {});
  try {
    await brancherServeur(tel.page, serveur, 'u1');
    await brancherServeur(tab.page, serveur, 'u1');
    await corps(tel.page, tab.page, serveur);
    assert.deepEqual(tel.erreurs, [], 'erreurs JavaScript (téléphone)');
    assert.deepEqual(tab.erreurs, [], 'erreurs JavaScript (tablette)');
  } finally { await tel.ctx.close(); await tab.ctx.close(); }
}
const noterAliment = (page, repas, nom) => page.evaluate(([r, n]) => {
  const j = todayStr(); getDay(j).meals[r].push({ name: n, grams: 100, unite: 'g', kcal: 100, p: 5, c: 15, f: 2 }); saveData(j);
}, [repas, nom]);
const retirerAliment = (page, repas, nom) => page.evaluate(([r, n]) => {
  const j = todayStr(), l = getDay(j).meals[r]; l.splice(l.findIndex(i => i.name === n), 1); saveData(j);
}, [repas, nom]);
const journee = page => page.evaluate(() => { const d = getDay(todayStr()); return { matin: d.meals.breakfast.map(i => i.name), midi: d.meals.lunch.map(i => i.name), eau: Number(d.eauMl) || 0 }; });
const synchro = (page, raison = 'auto') => page.evaluate(r => synchroniser(r), raison);

test('synchro : une journée modifiée sur deux appareils est fusionnée, rien ne se perd', () => deuxAppareils(async (tel, tab) => {
  await noterAliment(tel, 'breakfast', 'Flocons');
  await synchro(tel); await synchro(tab);
  assert.deepEqual((await journee(tab)).matin, ['Flocons']);
  // Le téléphone, hors ligne : une banane, deux bananes identiques, 500 ml d'eau, et il retire les flocons.
  await noterAliment(tel, 'breakfast', 'Banane'); await noterAliment(tel, 'breakfast', 'Banane');
  await tel.evaluate(() => ajouterEau(500));
  await retirerAliment(tel, 'breakfast', 'Flocons');
  // Pendant ce temps, la tablette note son déjeuner et 250 ml, et l'envoie.
  await noterAliment(tab, 'lunch', 'Poulet');
  await tab.evaluate(() => ajouterEau(250));
  await synchro(tab);
  // Le téléphone revient en ligne : fusion, puis la tablette la récupère.
  await synchro(tel); await synchro(tab);
  const attendu = { matin: ['Banane', 'Banane'], midi: ['Poulet'], eau: 750 };
  assert.deepEqual(await journee(tel), attendu);
  assert.deepEqual(await journee(tab), attendu);
  // Plus rien en attente d'envoi.
  assert.deepEqual(await tel.evaluate(() => joursModifies()), {});
}));

test("synchro : après la première, seules les nouveautés sont téléchargées, et un appareil à l'heure décalée est vu", () => deuxAppareils(async (tel, tab, serveur) => {
  await noterAliment(tel, 'breakfast', 'Pain');
  await synchro(tel); await synchro(tab);
  const lectures = () => serveur.journal.filter(q => q.table === 'journees' && q.op === 'select');
  const avant = lectures().length;
  // L'horloge de la tablette retarde de 3 heures.
  await tab.evaluate(() => { const vrai = Date.now; Date.now = () => vrai() - 3 * 3600e3; });
  await noterAliment(tab, 'lunch', 'Riz');
  await synchro(tab); await synchro(tel);
  const suivantes = lectures().slice(avant);
  // Lecture incrémentale : ce qui a changé depuis le repère — et, pour l'appareil qui a une journée à envoyer, cette
  // journée-là aussi, quelle que soit sa version (il n'écrase jamais ce qu'il n'a pas relu).
  const depuis = q => q.filtres.some(f => f[0] === 'gt' && f[1] === 'maj') || (q.ou || []).some(o => /^maj\.gt\.\d+,jour\.in\.\(/.test(o));
  assert.ok(suivantes.length >= 2 && suivantes.every(depuis), 'lecture incrémentale : ' + JSON.stringify(suivantes.map(q => [q.filtres, q.ou])));
  const jourTab = await tab.evaluate(() => todayStr());
  assert.ok(suivantes[0].ou && suivantes[0].ou[0].includes(`jour.in.(${jourTab})`), 'la tablette relit la journée qu\'elle envoie : ' + JSON.stringify(suivantes[0].ou));
  assert.ok(!suivantes[1].ou, 'le téléphone, qui n\'a rien à envoyer, ne relit que ce qui a changé');
  assert.deepEqual((await journee(tel)).midi, ['Riz']);
  // Recettes et exercices des autres : relus seulement lors d'une synchro complète.
  const recettes = serveur.journal.filter(q => q.table === 'recettes_perso').length;
  await synchro(tel);
  assert.equal(serveur.journal.filter(q => q.table === 'recettes_perso').length, recettes);
  await synchro(tel, 'manuel');
  assert.ok(serveur.journal.filter(q => q.table === 'recettes_perso').length > recettes);
}));

test('synchro : après une déconnexion, la reconnexion retélécharge les journées et n\'écrase rien', () => deuxAppareils(async (tel, tab) => {
  await noterAliment(tab, 'breakfast', 'Flocons');
  await synchro(tab); await synchro(tel);
  assert.deepEqual((await journee(tel)).matin, ['Flocons']);
  // « Se déconnecter » vide le téléphone, puis on se reconnecte au même compte.
  await tel.evaluate(() => { viderDonneesLocales(); sessionUtilisateur = null; });
  assert.equal(await tel.evaluate(() => Object.keys(localStorage).filter(k => /^mc_sync_/.test(k)).length), 0);
  await tel.evaluate(() => { sessionUtilisateur = { id: 'u1', email: 'u1@test.fr' }; });
  await synchro(tel, 'connexion');
  assert.deepEqual((await journee(tel)).matin, ['Flocons']);
  // Un aliment noté ensuite s'ajoute à la journée du serveur au lieu de l'écraser.
  await noterAliment(tel, 'lunch', 'Riz');
  await synchro(tel); await synchro(tab);
  assert.deepEqual(await journee(tab), { matin: ['Flocons'], midi: ['Riz'], eau: 0 });
}));

test('synchro : un appareil vidé en gardant son état de synchro (version précédente) récupère ses journées', () => deuxAppareils(async (tel, tab) => {
  await noterAliment(tab, 'breakfast', 'Flocons');
  await synchro(tab); await synchro(tel);
  await tel.evaluate(() => { appData = {}; effacerBloc(STORAGE_KEY); });
  await synchro(tel, 'connexion');
  assert.deepEqual((await journee(tel)).matin, ['Flocons']);
  assert.deepEqual(await tel.evaluate(() => joursModifies()), {});
}));

test('synchro : une journée modifiée des deux côtés sans version commune garde les aliments des deux', () => deuxAppareils(async (tel, tab) => {
  // La tablette envoie ses flocons ; le téléphone, jamais synchronisé avec
  // cette version, avait noté une banane de son côté.
  await noterAliment(tab, 'breakfast', 'Flocons');
  await synchro(tab);
  await noterAliment(tel, 'breakfast', 'Banane');
  await synchro(tel); await synchro(tab);
  assert.deepEqual((await journee(tel)).matin.sort(), ['Banane', 'Flocons']);
  assert.deepEqual((await journee(tab)).matin.sort(), ['Banane', 'Flocons']);
}));

test("synchro : un envoi qui échoue juste après une fusion ne double rien à la reprise (aliment de l'autre appareil, eau)", () => deuxAppareils(async (tel, tab, serveur) => {
  await noterAliment(tel, 'breakfast', 'Flocons');
  await synchro(tel); await synchro(tab);
  // Le téléphone note une banane hors ligne ; la tablette note du pain et 250 ml d'eau, et les envoie.
  await noterAliment(tel, 'breakfast', 'Banane');
  await noterAliment(tab, 'breakfast', 'Pain');
  await tab.evaluate(() => ajouterEau(250));
  await synchro(tab);
  // Le téléphone revient : il reçoit et fusionne, mais son envoi échoue (réseau coupé entre la réception et l'envoi).
  const vrai = serveur.traiter;
  serveur.traiter = async req => (req.table === 'journees' && req.op === 'upsert' ? { data: null, error: { message: 'réseau coupé' } } : vrai(req));
  await synchro(tel);
  serveur.traiter = vrai;
  const fusion = { matin: ['Banane', 'Flocons', 'Pain'], midi: [], eau: 250 };
  const trie = j => Object.assign(j, { matin: j.matin.slice().sort() });
  assert.deepEqual(trie(await journee(tel)), fusion);
  assert.match(await tel.evaluate(() => document.getElementById('note-sync').textContent), /Synchronisation impossible/);
  // Ce qui a été reçu est gardé avec la version du serveur qui va avec : la journée fusionnée, la base, la version vue.
  const garde = await tel.evaluate(() => { const j = todayStr(); return { journee: (JSON.parse(localStorage.getItem(STORAGE_KEY))[j].meals.breakfast || []).map(i => i.name).sort(),
    base: (basesSync('u1')[j].meals.breakfast || []).map(i => i.name).sort(), vue: etatSync('u1').connus.journees[j], attente: Object.keys(joursModifies()) }; });
  const surServeur = () => [...serveur.tables.get('journees').values()][0];
  assert.deepEqual(garde, { journee: ['Banane', 'Flocons', 'Pain'], base: ['Flocons', 'Pain'], vue: surServeur().maj, attente: [garde.attente[0]] });
  // Reprise : rien n'est doublé, ni sur le téléphone, ni sur le serveur, ni sur la tablette.
  await synchro(tel);
  assert.deepEqual(trie(await journee(tel)), fusion);
  assert.deepEqual(surServeur().donnees.meals.breakfast.map(i => i.name).sort(), ['Banane', 'Flocons', 'Pain']);
  assert.equal(surServeur().donnees.eauMl, 250);
  await synchro(tab);
  assert.deepEqual(trie(await journee(tab)), fusion);
  assert.deepEqual(await tel.evaluate(() => joursModifies()), {});
  // Et si la tablette a encore changé la journée entre l'échec et la reprise, la fusion repart de ce qui a été reçu.
  await noterAliment(tel, 'lunch', 'Riz');
  await noterAliment(tab, 'lunch', 'Poulet');
  await tab.evaluate(() => ajouterEau(250));
  await synchro(tab);
  serveur.traiter = async req => (req.table === 'journees' && req.op === 'upsert' ? { data: null, error: { message: 'réseau coupé' } } : vrai(req));
  await synchro(tel);
  serveur.traiter = vrai;
  await noterAliment(tab, 'lunch', 'Salade');
  await synchro(tab);
  await synchro(tel); await synchro(tab);
  const fin = { matin: ['Banane', 'Flocons', 'Pain'], midi: ['Poulet', 'Riz', 'Salade'], eau: 500 };
  const trieTout = j => Object.assign(j, { matin: j.matin.slice().sort(), midi: j.midi.slice().sort() });
  assert.deepEqual(trieTout(await journee(tel)), fin);
  assert.deepEqual(trieTout(await journee(tab)), fin);
}));

test("synchro : un compte de plus de 1 000 journées est relu en entier (le serveur n'en rend que 1 000 par demande), sans rien renvoyer par-dessus", () => deuxAppareils(async (tel, tab, serveur) => {
  // 1 050 journées sur le serveur (un long historique), chacune avec un aliment, notée le jour même.
  const jours = await tel.evaluate(() => Array.from({ length: 1050 }, (x, k) => shiftDate(todayStr(), -(k + 1))));
  const version = k => Date.now() - (k + 1) * 86400000;
  await serveur.traiter({ table: 'journees', op: 'upsert', onConflict: 'utilisateur,jour', lignes: jours.map((j, k) => ({ utilisateur: 'u1', jour: j, maj: version(k),
    donnees: { weight: null, goal: null, steps: 0, workouts: [], meals: { breakfast: [], lunch: [{ name: 'Riz ' + j, grams: 100, kcal: 130, p: 3, c: 28, f: 0 }], snack: [], dinner: [] }, maj: version(k) } })) });
  // Sur le téléphone, une vieille copie de la plus ancienne de ces journées, vide et jamais synchronisée.
  await tel.evaluate(j => { getDay(j); ecrireBloc(STORAGE_KEY, appData); }, jours[1049]);
  const avant = serveur.journal.length;
  await synchro(tel, 'connexion');
  assert.equal(await tel.evaluate(l => l.filter(j => appData[j] && appData[j].meals.lunch.length === 1 && appData[j].meals.lunch[0].name === 'Riz ' + j).length, jours), 1050, 'toutes les journées sont arrivées');
  const demandes = serveur.journal.slice(avant).filter(q => q.table === 'journees');
  assert.equal(demandes.filter(q => q.op === 'select').length, 2, 'deux pages lues');
  // Seule la journée d'aujourd'hui (nouvelle) part : aucune journée du serveur n'est renvoyée par-dessus.
  assert.deepEqual(demandes.filter(q => q.op === 'upsert').map(q => q.lignes.length), [1]);
  assert.equal([...serveur.tables.get('journees').values()].filter(l => jours.includes(l.jour) && l.maj < Date.now() - 80000000 && l.donnees.meals.lunch.length === 1).length, 1050);
  // Et la lecture incrémentale suivante reste une seule petite demande.
  const apres = serveur.journal.length;
  await synchro(tel);
  assert.equal(serveur.journal.slice(apres).filter(q => q.table === 'journees' && q.op === 'select').length, 1);
}));

test("synchro : plus de 200 journées à envoyer et un lot qui échoue — une journée déjà partie, modifiée avant la reprise, n'est pas doublée", () => deuxAppareils(async (tel, tab, serveur) => {
  const aliment = nom => ({ name: nom, grams: 100, unite: 'g', kcal: 130, p: 3, c: 28, f: 0 });
  const jours = await tel.evaluate(a => {
    const t = todayStr(), l = [];
    for (let k = 1; k <= 230; k++) { const j = shiftDate(t, -k); getDay(j).meals.lunch.push(a); l.push(j); }
    l.forEach(j => { appData[j].maj = Date.now(); marquerJourModifie(j); });
    ecrireBloc(STORAGE_KEY, appData);
    return l;
  }, aliment('Riz'));
  await synchro(tel);
  assert.equal(serveur.tables.get('journees').size, 231);   // les 230, et aujourd'hui
  // Chaque journée reçoit un aliment de plus : 230 journées à renvoyer, en deux lots. Le second échoue.
  await tel.evaluate(([l, a]) => { l.forEach(j => { appData[j].meals.lunch.push(a); appData[j].maj = Date.now(); marquerJourModifie(j); }); ecrireBloc(STORAGE_KEY, appData); }, [jours, aliment('Poulet')]);
  const vrai = serveur.traiter;
  let lots = 0;
  serveur.traiter = async req => (req.table === 'journees' && req.op === 'upsert' && ++lots === 2 ? { data: null, error: { message: 'réseau coupé' } } : vrai(req));
  await synchro(tel);
  serveur.traiter = vrai;
  assert.equal(lots, 2);
  assert.equal(await tel.evaluate(() => Object.keys(joursModifies()).length), 30, 'les 200 premières sont parties');
  // Une journée du premier lot (déjà partie) est encore modifiée avant la reprise.
  await tel.evaluate(([j, a]) => { getDay(j).meals.lunch.push(a); saveData(j); }, [jours[0], aliment('Salade')]);
  await synchro(tel);
  assert.deepEqual(await tel.evaluate(j => getDay(j).meals.lunch.map(i => i.name), jours[0]), ['Riz', 'Poulet', 'Salade']);
  const lignes = [...serveur.tables.get('journees').values()];
  assert.deepEqual(lignes.find(l => l.jour === jours[0]).donnees.meals.lunch.map(i => i.name), ['Riz', 'Poulet', 'Salade']);
  assert.ok(lignes.every(l => l.jour === jours[0] || !jours.includes(l.jour) || l.donnees.meals.lunch.map(i => i.name).join() === 'Riz,Poulet'), 'toutes les journées sont arrivées, sans doublon');
  assert.deepEqual(await tel.evaluate(() => joursModifies()), {});
  await synchro(tab, 'manuel');
  assert.deepEqual(await tab.evaluate(j => getDay(j).meals.lunch.map(i => i.name), jours[0]), ['Riz', 'Poulet', 'Salade']);
}));

/* Ce qui change sur l'appareil PENDANT qu'un envoi est en route (la demande attend la réponse du serveur) ne doit
   ni être perdu, ni être défait ensuite. `pendant` joue un geste de la personne au moment où la demande arrive. */
const pendantLEnvoi = async (serveur, quand, geste, corps) => {
  const vrai = serveur.traiter;
  let fois = 0;
  serveur.traiter = async req => { if (quand(req) && !fois++) await geste(); return vrai(req); };
  try { await corps(); } finally { serveur.traiter = vrai; }
  return fois;
};

test("synchro : un aliment noté pendant l'envoi de la journée survit à une modification venue d'un autre appareil", () => deuxAppareils(async (tel, tab, serveur) => {
  await noterAliment(tel, 'breakfast', 'Flocons');
  await synchro(tel); await synchro(tab);
  await noterAliment(tel, 'breakfast', 'Banane');
  // Pendant que la banane part, une pomme est notée sur le téléphone.
  const fois = await pendantLEnvoi(serveur, q => q.table === 'journees' && q.op === 'upsert', () => noterAliment(tel, 'breakfast', 'Pomme'), () => synchro(tel));
  assert.equal(fois, 1);
  assert.deepEqual([...serveur.tables.get('journees').values()][0].donnees.meals.breakfast.map(i => i.name), ['Flocons', 'Banane']);
  // La tablette reçoit la banane, ajoute du pain, l'envoie ; le téléphone envoie ensuite sa pomme.
  await synchro(tab);
  await noterAliment(tab, 'breakfast', 'Pain');
  await synchro(tab);
  await synchro(tel); await synchro(tab);
  assert.deepEqual((await journee(tel)).matin.sort(), ['Banane', 'Flocons', 'Pain', 'Pomme']);
  assert.deepEqual((await journee(tab)).matin.sort(), ['Banane', 'Flocons', 'Pain', 'Pomme']);
}));

test("synchro : une journée tout juste reçue, modifiée avant la fin de la synchro, garde ce qu'on y a noté quand un autre appareil la modifie aussi", () => deuxAppareils(async (tel, tab, serveur) => {
  await synchro(tel);
  // La tablette note des flocons. Le téléphone a un changement de profil à envoyer : sa synchro reçoit la journée,
  // puis envoie le profil — et pendant cet envoi, une pomme est notée dans la journée tout juste reçue.
  await noterAliment(tab, 'breakfast', 'Flocons');
  await synchro(tab);
  await tel.evaluate(() => { userProfile.weight = 72; saveData(); });
  const fois = await pendantLEnvoi(serveur, q => q.table === 'profil' && q.op === 'upsert', () => noterAliment(tel, 'breakfast', 'Pomme'), () => synchro(tel));
  assert.equal(fois, 1);
  assert.deepEqual((await journee(tel)).matin, ['Flocons', 'Pomme']);
  // La base gardée est ce que le serveur a envoyé, pas la journée d'après.
  assert.deepEqual(await tel.evaluate(() => basesSync('u1')[todayStr()].meals.breakfast.map(i => i.name)), ['Flocons']);
  await noterAliment(tab, 'breakfast', 'Pain');
  await synchro(tab);
  await synchro(tel); await synchro(tab);
  assert.deepEqual((await journee(tel)).matin.sort(), ['Flocons', 'Pain', 'Pomme']);
  assert.deepEqual((await journee(tab)).matin.sort(), ['Flocons', 'Pain', 'Pomme']);
}));

test("synchro : un réglage du profil changé pendant l'envoi du profil n'est pas défait à la synchro suivante", () => deuxAppareils(async (tel, tab, serveur) => {
  await synchro(tel);
  await tel.evaluate(() => { userProfile.weight = 71; saveData(); });
  // Pendant que le poids part, l'âge et un réglage d'exercice sont changés.
  const fois = await pendantLEnvoi(serveur, q => q.table === 'profil' && q.op === 'upsert',
    () => tel.evaluate(() => { userProfile.age = 41; userProfile.reglagesExos = Object.assign({}, userProfile.reglagesExos, { e1: { repos: 90 } }); saveData(); }), () => synchro(tel));
  assert.equal(fois, 1);
  const lu = page => page.evaluate(() => ({ age: userProfile.age, repos: ((userProfile.reglagesExos || {}).e1 || {}).repos, poids: userProfile.weight }));
  assert.deepEqual(await lu(tel), { age: 41, repos: 90, poids: 71 });
  await synchro(tel);
  assert.deepEqual(await lu(tel), { age: 41, repos: 90, poids: 71 }, 'défait par la synchro suivante');
  const s = [...serveur.tables.get('profil').values()][0].donnees;
  assert.deepEqual({ age: s.age, repos: s.reglagesExos.e1.repos, poids: s.weight }, { age: 41, repos: 90, poids: 71 });
  await synchro(tab);
  assert.deepEqual(await lu(tab), { age: 41, repos: 90, poids: 71 });
}));

test("synchro musculation : une séance supprimée pendant un envoi ne revient pas ; une séance reçue pendant une suppression arrive quand même", () => deuxAppareils(async (tel, tab, serveur) => {
  const jour = await tel.evaluate(() => todayStr());
  await tel.evaluate(j => {
    musculationProgrammes = [{ id: 'p1', nom: 'Push', exercices: [], maj: 1000 }];
    musculationHistorique = [{ id: 's1', date: j, debut: 1, fin: 2, dureeMin: 30, exercices: [], maj: 1000 }, { id: 's0', date: j, debut: 1, fin: 2, dureeMin: 20, exercices: [], maj: 1000 }];
    sauvegarderProgrammes(); sauvegarderHistorique();
  }, jour);
  await synchro(tel); await synchro(tab);
  assert.deepEqual(await tab.evaluate(() => musculationHistorique.map(h => h.id).sort()), ['s0', 's1']);
  // Le programme est renommé ; pendant qu'il part, la séance s1 est supprimée.
  await tel.evaluate(() => { musculationProgrammes[0].nom = 'Push A'; musculationProgrammes[0].maj = Date.now(); sauvegarderProgrammes(); });
  const supprimer = id => tel.evaluate(i => { musculationHistorique = musculationHistorique.filter(h => h.id !== i); sauvegarderHistorique(); ajouterSuppressionMuscu('seances_musculation', i); }, id);
  const fois = await pendantLEnvoi(serveur, q => q.table === 'programmes_musculation' && q.op === 'upsert', () => supprimer('s1'), () => synchro(tel));
  assert.equal(fois, 1);
  await synchro(tel);
  assert.deepEqual(await tel.evaluate(() => musculationHistorique.map(h => h.id)), ['s0'], 'la séance supprimée est revenue');
  assert.equal(serveur.tables.get('seances_musculation').get('u1|s1').donnees.supprime, true);
  await synchro(tel, 'manuel');
  assert.deepEqual(await tel.evaluate(() => musculationHistorique.map(h => h.id)), ['s0']);
  // La tablette fait une séance s2. Pendant que le téléphone la reçoit, s0 y est supprimée : s2 arrive quand même.
  await synchro(tab);
  await tab.evaluate(j => { musculationHistorique.unshift({ id: 's2', date: j, debut: 3, fin: 4, dureeMin: 40, exercices: [], maj: Date.now() }); sauvegarderHistorique(); }, jour);
  await synchro(tab);
  const recu = await pendantLEnvoi(serveur, q => q.table === 'seances_musculation' && q.op === 'select', () => supprimer('s0'), () => synchro(tel));
  assert.equal(recu, 1);
  assert.deepEqual(await tel.evaluate(() => musculationHistorique.map(h => h.id)), ['s2']);
  assert.deepEqual(await tel.evaluate(() => JSON.parse(localStorage.getItem(MUSCU_HISTORIQUE_KEY)).map(h => h.id)), ['s2']);
  await synchro(tel); await synchro(tab);
  assert.deepEqual(await tab.evaluate(() => musculationHistorique.map(h => h.id)), ['s2']);
}));

test("compte : un mot de passe faux le dit simplement ; « Créer un compte » à part (nom, deux cases) ; « Mot de passe oublié ? » ; changer son mot de passe une fois connecté", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const appels = { signUp: [], reset: [], signOut: 0 };
    let existe = false;
    supa = { auth: {
      signInWithPassword: async () => ({ error: { message: 'Invalid login credentials' } }),
      signUp: async o => { appels.signUp.push({ email: o.email, consentement: o.options.data.consentement }); return { data: { user: { identities: existe ? [] : [{}] }, session: null }, error: null }; },
      resetPasswordForEmail: async email => { appels.reset.push(email); return { error: null }; },
      signOut: async () => { appels.signOut++; return { error: null }; },
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) },
      rpc: async () => ({ data: true, error: null }) };
    const champ = id => document.getElementById(id);
    const visible = id => !champ(id).classList.contains('hidden');
    const out = { autocompletes: [champ('compte-email-input').autocomplete, champ('compte-pseudo-input').autocomplete] };
    // Connexion : mot de passe faux.
    champ('compte-email-input').value = 'moi@exemple.fr';
    champ('compte-mdp-input').value = 'mauvais12';
    await connexionOuCreerCompte();
    out.connexion = { note: champ('note-compte').textContent, nom: visible('compte-pseudo-wrap'), cases: visible('compte-accord-wrap'), bouton: champ('compte-bouton').textContent, signUp: appels.signUp.length };
    // Mot de passe oublié : sans adresse, puis avec.
    champ('compte-email-input').value = '';
    await motDePasseOublie();
    out.oublieSansEmail = champ('note-compte').textContent;
    champ('compte-email-input').value = 'moi@exemple.fr';
    const attente = motDePasseOublie();
    await new Promise(ok => setTimeout(ok, 30));
    out.fenetre = [champ('titre-creer-compte').textContent, champ('creer-compte-texte').textContent];
    validerConfirmationCompte();
    await attente;
    out.oublie = { note: champ('note-compte').textContent, reset: appels.reset.slice() };
    // Créer un compte : nom (l'email collé par Safari est ignoré), puis les deux cases.
    document.querySelector('#compte-liens-connexion .lien:last-child').click();
    out.creation = { nom: visible('compte-pseudo-wrap'), cases: visible('compte-accord-wrap'), bouton: champ('compte-bouton').textContent, retour: visible('compte-liens-creation'), mdp: champ('compte-mdp-input').getAttribute('autocomplete') };
    champ('compte-email-input').value = 'nouveau@exemple.fr';
    champ('compte-mdp-input').value = 'secret123';
    champ('compte-pseudo-input').value = 'nouveau@exemple.fr';
    await connexionOuCreerCompte();
    out.sansNom = [champ('note-compte').textContent, champ('compte-pseudo-input').value];
    champ('compte-pseudo-input').value = 'jamal.fit';
    champ('compte-accord-conditions').checked = true;
    await connexionOuCreerCompte();
    out.uneCase = [champ('note-compte').textContent, appels.signUp.length];
    champ('compte-accord-sante').checked = true;
    await connexionOuCreerCompte();
    out.cree = [champ('note-compte').textContent, appels.signUp.length, appels.signUp[0] && appels.signUp[0].consentement];
    // Compte créé, adresse à confirmer : la fenêtre est repassée en « Se connecter », adresse et mot de passe gardés.
    out.apresCreation = { bouton: champ('compte-bouton').textContent, nom: visible('compte-pseudo-wrap'), email: champ('compte-email-input').value, mdp: champ('compte-mdp-input').value };
    // Adresse déjà inscrite : rien n'est créé, retour à la connexion.
    existe = true;
    choisirModeCompte('creation');
    champ('compte-pseudo-input').value = 'jamal.fit';
    champ('compte-accord-conditions').checked = true; champ('compte-accord-sante').checked = true;
    await connexionOuCreerCompte();
    out.existe = { note: champ('note-compte').textContent, bouton: champ('compte-bouton').textContent, nom: visible('compte-pseudo-wrap'), cases: [champ('compte-accord-conditions').checked, champ('compte-accord-sante').checked] };
    // Connecté : changer son mot de passe ; Annuler ne déconnecte pas.
    ouvrirChangementMdp();
    out.changer = champ('modal-nouveau-mdp').classList.contains('show');
    annulerNouveauMdp();
    out.deconnexions = appels.signOut;
    return out;
  });
  assert.deepEqual(r.autocompletes, ['username', 'nickname']);
  assert.deepEqual(r.connexion, { note: 'Email ou mot de passe incorrect.', nom: false, cases: false, bouton: 'Se connecter', signUp: 0 });
  assert.match(r.oublieSansEmail, /^Tape d'abord ton adresse email/);
  assert.deepEqual(r.fenetre, ['Mot de passe oublié', 'Recevoir à moi@exemple.fr un email pour choisir un nouveau mot de passe ?']);
  assert.deepEqual(r.oublie, { note: 'Email envoyé à moi@exemple.fr : suis le lien pour choisir un nouveau mot de passe.', reset: ['moi@exemple.fr'] });
  assert.deepEqual(r.creation, { nom: true, cases: true, bouton: 'Créer mon compte', retour: true, mdp: 'new-password' });
  assert.deepEqual(r.sansNom, ["Choisis un nom d'utilisateur.", '']);
  assert.deepEqual(r.uneCase, ['Coche les deux cases pour créer ton compte.', 0]);
  assert.match(r.cree[0], /^Compte créé : ouvre le lien reçu par email/);
  assert.equal(r.cree[1], 1);
  assert.deepEqual(r.apresCreation, { bouton: 'Se connecter', nom: false, email: 'nouveau@exemple.fr', mdp: 'secret123' });
  assert.deepEqual([r.cree[2].conditions, r.cree[2].sante], [1, true]);
  assert.deepEqual(r.existe, { note: 'Un compte existe déjà avec cette adresse : connecte-toi, ou touche « Mot de passe oublié ? ».', bouton: 'Se connecter', nom: false, cases: [false, false] });
  assert.equal(r.changer, true);
  assert.equal(r.deconnexions, 0);
}));

test("compte plus ancien : les conditions s'acceptent une fois (deux cases), sinon déconnexion ; un compte qui les a acceptées n'est pas dérangé", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const maj = [], sorties = [];
    supa = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }), then: (ok) => ok({ data: [], error: null }) }), then: (ok) => ok({ data: [], error: null }) }) }),
      rpc: async () => ({ data: [], error: null }), functions: { invoke: async () => ({ data: null, error: { context: { status: 404 } } }) },
      storage: { from: () => ({ list: async () => ({ data: [], error: null }) }) },
      auth: { updateUser: async o => { maj.push(o.data.consentement); return { data: {}, error: null }; },
        signOut: async () => { sorties.push(1); definirSessionUtilisateur(null); return { error: null }; },
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) } };
    const ouverte = () => document.getElementById('accord-modal').classList.contains('show');
    const out = {};
    // Déjà accepté : rien ne s'ouvre.
    definirSessionUtilisateur({ id: 'a', email: 'a@x.fr', user_metadata: { consentement: { conditions: 1, sante: true, le: '2026-11-01T00:00:00Z' } } });
    out.dejaAccepte = ouverte();
    definirSessionUtilisateur(null);
    // Ancien compte : la fenêtre s'ouvre, ne se ferme ni par Échap ni à côté.
    definirSessionUtilisateur({ id: 'b', email: 'b@x.fr', user_metadata: {} });
    out.ouverte = ouverte();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fermerBackdropSiCible(document.getElementById('accord-modal'));
    fermerModal('accord-modal');
    out.toujoursOuverte = ouverte();
    out.boutonAvant = document.getElementById('accord-ok').disabled;
    document.getElementById('accord-conditions').click();
    out.boutonUneCase = document.getElementById('accord-ok').disabled;
    document.getElementById('accord-sante').click();
    out.boutonDeuxCases = document.getElementById('accord-ok').disabled;
    document.getElementById('accord-ok').click();
    await new Promise(ok => setTimeout(ok, 50));
    out.fermee = !ouverte();
    out.maj = maj.map(c => [c.conditions, c.sante]);
    // Hors ligne au moment d'accepter : pas redemandé sur cet appareil, enregistré à la connexion suivante.
    definirSessionUtilisateur(null);
    definirSessionUtilisateur({ id: 'b', email: 'b@x.fr', user_metadata: {} });
    out.redemande = ouverte();
    out.majApres = maj.length;
    // Refus : déconnexion.
    definirSessionUtilisateur(null);
    definirSessionUtilisateur({ id: 'c', email: 'c@x.fr' });
    document.querySelector('#accord-modal .btn-secondaire').click();
    await new Promise(ok => setTimeout(ok, 50));
    out.refus = { sorties: sorties.length, ouverte: ouverte(), session: sessionUtilisateur };
    return out;
  });
  assert.equal(r.dejaAccepte, false);
  assert.deepEqual([r.ouverte, r.toujoursOuverte], [true, true]);
  assert.deepEqual([r.boutonAvant, r.boutonUneCase, r.boutonDeuxCases], [true, true, false]);
  assert.equal(r.fermee, true);
  assert.deepEqual(r.maj, [[1, true]]);
  assert.deepEqual([r.redemande, r.majApres], [false, 2]);
  assert.deepEqual(r.refus, { sorties: 1, ouverte: false, session: null });
}));

test("pages légales : dans l'app, la version iPhone (Apple, Apple Santé, sans Stripe) ; sur le site, la version web", async () => {
  const nav = await lancerNavigateur();
  try {
    const page = await nav.newPage();
    const lire = async (fichier, ios) => {
      await page.goto('file://' + path.join(__dirname, '..', fichier) + (ios ? '?app=ios' : ''));
      return page.evaluate(() => ({ texte: document.body.innerText, liens: [...document.querySelectorAll('a[href$="html"], a[href*=".html?"]')].map(a => a.getAttribute('href')) }));
    };
    const cgvIos = await lire('cgv.html', true), cgvWeb = await lire('cgv.html', false);
    assert.match(cgvIos.texte, /Réglages de l'iPhone › ton nom › Abonnements/);
    assert.match(cgvIos.texte, /au moins 24 heures avant/);
    assert.match(cgvIos.texte, /tolérance zéro/i);
    assert.doesNotMatch(cgvIos.texte, /Stripe|Withings|‹ Askēsis/);
    assert.match(cgvWeb.texte, /Stripe/);
    assert.doesNotMatch(cgvWeb.texte, /reportaproblem/);
    assert.ok(cgvIos.liens.length && cgvIos.liens.every(h => h.endsWith('?app=ios')), 'les liens entre pages gardent la version iPhone');
    const confIos = await lire('confidentialite.html', true), confWeb = await lire('confidentialite.html', false);
    assert.match(confIos.texte, /Apple Santé/);
    assert.match(confIos.texte, /ne les stocke pas dans iCloud/);
    assert.doesNotMatch(confIos.texte, /Stripe|Withings/);
    assert.match(confWeb.texte, /Stripe/);
    const mentIos = await lire('mentions-legales.html', true), mentWeb = await lire('mentions-legales.html', false);
    assert.doesNotMatch(mentIos.texte, /SmartWorkout|ExerciseDB|wger/);
    assert.match(mentWeb.texte, /SmartWorkout/);
    assert.match(mentIos.texte, /CC BY-SA 4\.0/);
  } finally { await nav.close(); }
});

test('compte : le nom choisi à la création n\'est pas redemandé quand Supabase annonce la session plusieurs fois', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    // Faux Supabase : la table des noms répond de plus en plus lentement,
    // comme des requêtes parties en même temps qui reviennent dans le désordre.
    const pseudos = new Map();
    let lectures = 0;
    const requete = table => {
      const q = { op: 'select', filtres: {} };
      const api = {
        select() { return api; }, eq(c, v) { q.filtres[c] = v; return api; }, gt() { return api; }, in() { return api; },
        order() { return api; }, limit() { return api; }, range() { return api; }, not() { return api; }, is() { return api; },
        maybeSingle() { q.un = true; return api; }, single() { q.un = true; return api; },
        upsert(l) { q.op = 'upsert'; q.ligne = Array.isArray(l) ? l[0] : l; return api; },
        update() { q.op = 'update'; return api; }, insert() { q.op = 'upsert'; return api; }, delete() { q.op = 'delete'; return api; },
        then(ok, ko) {
          if (table === 'pseudos' && q.op === 'upsert') { pseudos.set(q.ligne.utilisateur, q.ligne); return Promise.resolve({ data: null, error: null }).then(ok, ko); }
          if (table === 'pseudos') {
            const vu = pseudos.get(q.filtres.utilisateur) || null;   // lu tout de suite, rendu plus tard
            const attente = 80 * ++lectures;
            return new Promise(res => setTimeout(() => res({ data: vu, error: null }), attente)).then(ok, ko);
          }
          return Promise.resolve({ data: q.un ? null : [], error: null }).then(ok, ko);
        }
      };
      return api;
    };
    supa = { from: requete, rpc: async () => ({ data: [], error: null }),
      functions: { invoke: async () => ({ data: null, error: { context: { status: 404 } } }) },
      storage: { from: () => ({ list: async () => ({ data: [], error: null }) }) },
      auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) } };
    sessionUtilisateur = null;
    localStorage.setItem(PSEUDO_ATTENTE_LS, 'jamal.fit');
    const u = { id: 'nouveau', email: 'nouveau@exemple.fr' };
    // Session relue, puis annoncée deux fois par Supabase.
    definirSessionUtilisateur(u); definirSessionUtilisateur(u); definirSessionUtilisateur(u);
    await new Promise(res => setTimeout(res, 1200));
    return { pseudo: monPseudo && monPseudo.pseudo, enregistre: (pseudos.get('nouveau') || {}).pseudo,
      fenetre: document.getElementById('pseudo-modal').classList.contains('show') };
  });
  assert.equal(r.enregistre, 'jamal.fit');
  assert.equal(r.pseudo, 'jamal.fit');
  assert.equal(r.fenetre, false, 'le nom d\'utilisateur est redemandé');
}));

test('accueil : « Bonjour » suit le nom d\'utilisateur, jamais le début de l\'adresse email', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    supa = { from: () => ({ upsert: () => ({ then: ok => Promise.resolve({ data: null, error: null }).then(ok) }) }) };
    sessionUtilisateur = { id: 'u1', email: 'boulid.jamal@gmail.com' };
    monPseudo = null; renderApp();
    const salut = () => document.getElementById('salut-nom').textContent.replace(/^Bonsoir/, 'Bonjour');
    const sansNom = salut();
    await enregistrerPseudo('jamal.fit');
    return { sansNom, avecNom: salut(), fiche: document.querySelector('#vitrine-profil .pf-id h3').textContent };
  });
  assert.equal(r.sansNom, 'Bonjour');
  assert.equal(r.avecNom, 'Bonjour Jamal.fit');
  assert.match(r.fiche, /^@jamal\.fit/);
}));

test('Activité : le corps de la semaine pivote (face ↔ dos) sans ouvrir le détail', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => { allerA('seance'); choisirModeSeance('muscu'); window.scrollTo(0, 0); });
  const etat = () => page.evaluate(() => {
    const el = document.querySelector('#vitrine-muscu .corps-pivot');
    return { vue: el.dataset.vue, bouton: document.querySelector('#vitrine-muscu .cp-bouton b').textContent, ecran: ecranActif,
      vues: el.querySelectorAll('.cp-face, .cp-dos').length };
  });
  const attendre = () => page.waitForTimeout(250);
  assert.deepEqual(await etat(), { vue: 'face', bouton: 'Dos', ecran: 'seance', vues: 2 });
  // Toucher le corps : demi-tour, et le détail de la semaine ne s'ouvre pas.
  await page.click('#vitrine-muscu .corps-pivot');
  await attendre();
  assert.deepEqual(await etat(), { vue: 'dos', bouton: 'Face', ecran: 'seance', vues: 2 });
  // Le bouton le remet de face ; la vitrine redessinée garde la vue choisie.
  await page.click('#vitrine-muscu .cp-bouton');
  await attendre();
  assert.equal((await etat()).vue, 'face');
  // Glisser du doigt vers la gauche : il pivote et se cale de dos.
  const b = await page.locator('#vitrine-muscu .corps-pivot').boundingBox();
  await page.mouse.move(b.x + b.width / 2 + 60, b.y + b.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(b.x + b.width / 2 + 60 - i * 15, b.y + b.height / 2);
  await page.mouse.up();
  await page.waitForTimeout(900);
  assert.equal((await etat()).vue, 'dos');
  // Pire cas : des mouvements groupés dans la même milliseconde. L'élan reste
  // plafonné : un demi-tour exactement, pas plusieurs tours au hasard.
  const tour = await page.evaluate(() => new Promise(fin => {
    const el = document.querySelector('#vitrine-muscu .corps-pivot');
    el.corpsPivot.regler(0);
    const r = el.getBoundingClientRect(), y = r.top + r.height / 2;
    const ev = (type, x) => el.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 7, bubbles: true, isPrimary: true }));
    ev('pointerdown', r.left + r.width / 2 + 60);
    for (let i = 1; i <= 10; i++) ev('pointermove', r.left + r.width / 2 + 60 - i * 15);
    ev('pointerup', r.left + r.width / 2 - 90);
    setTimeout(() => fin(el.corpsPivot.angle), 1500);
  }));
  assert.equal(Math.abs(tour), 180, 'angle final : ' + tour);
  await page.evaluate(() => renderVitrineMuscu());
  assert.deepEqual(await etat(), { vue: 'dos', bouton: 'Face', ecran: 'seance', vues: 2 });
  // Le titre, lui, ouvre toujours le détail de la semaine.
  const t = await page.locator('#vitrine-muscu .hx-titre').boundingBox();
  await page.mouse.click(t.x + 20, t.y + t.height / 2);
  assert.equal(await page.evaluate(() => ecranActif), 'stats');
  await page.evaluate(() => { corpsPivotVue = 'face'; });
}));

test('bibliothèque : classiques en tête puis l\'alphabet ; icônes d\'aliments ; objectifs du premier lancement', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const noms = () => [...document.querySelectorAll('#picker-liste-exercices .exo-ligne-nom')].map(n => n.firstChild.textContent.trim());
    ouvrirPickerExercices('bibliotheque');
    const res = { tete: noms().slice(0, 5) };
    const champ = document.getElementById('picker-recherche');
    champ.value = 'curl'; rendrePickerExercices();
    res.curl = noms().slice(0, 3);
    const l = noms(), k = l.filter(n => /^curl/i.test(n)).length;
    res.toutesCurl = k > 3 && l.slice(0, k).every(n => /^curl/i.test(n));
    champ.value = ''; document.getElementById('picker-filtre-groupe').value = 'abdos'; rendrePickerExercices();
    const abdos = noms(); const apres = abdos.slice(2);
    res.abdos = abdos.slice(0, 2);
    res.alpha = apres.every((n, i) => !i || COLLATEUR_FR.compare(apres[i - 1], n) <= 0);
    fermerModal('picker-exercices-modal');
    res.icones = ['Thé vert', 'Escalope de veau', 'Laitue', 'Gâteau au chocolat', 'Pain au chocolat', 'Œufs brouillés', 'Plat mystère'].map(iconeAliment);
    getDay(todayStr()).meals[MEALS[0]].push({ name: 'Plat mystère', grams: 100, kcal: 100, p: 1, c: 1, f: 1 }); saveData(todayStr()); allerA('repas'); renderApp();
    res.ligne = [...document.querySelectorAll('.food-initiale')].map(x => x.textContent.trim()).pop();
    res.objectifs = [...document.querySelectorAll('#onb-objectif .onb-option')].map(b => b.dataset.valeur + ':' + b.querySelector('strong').textContent);
    return res;
  });
  assert.deepEqual(r.tete, ['Squat avec barre', 'Développé couché avec barre', 'Soulevé de terre', 'Développé militaire', 'Traction']);
  assert.deepEqual(r.curl, ['Curl à la barre', 'Curl prise marteau', r.curl[2]]);
  assert.match(r.curl[2], /^Curl/);
  assert.equal(r.toutesCurl, true);
  assert.deepEqual(r.abdos, ['Planche', 'Crunch abdominal']);
  assert.equal(r.alpha, true);
  assert.deepEqual(r.icones, ['🍵', '🥩', '🥗', '🍰', '🥐', '🍳', '🍽️']);
  assert.equal(r.ligne, '🍽️');
  assert.deepEqual(r.objectifs, ['seche:Sèche', 'maintien:Maintien', 'masse:Prise de masse', 'recomposition:Recomposition']);
}));

test('IA : cachée sans clé liée au compte, visible avec', () => avecAppli({}, async ({ page, dialogues }) => {
  const etat = () => page.evaluate(() => {
    const vu = sel => { const e = document.querySelector(sel); return !!e && getComputedStyle(e).display !== 'none'; };
    const avant = [ecranActif];
    allerA('repas'); ouvrirFeuilleRepas(repasDuMoment());
    const r = { classe: document.documentElement.classList.contains('ia-active'), photo: vu('#opt-photo'), idees: vu('.idees-recette'),
      bilanJour: vu('#carte-bilan-jour'), periode: vu('.stats-bilan'), programme: vu('[onclick="ouvrirAssistantProgrammeIA()"].action-tuile'),
      aideIA: vu('#aide-routine-modal .btn-primary.ia-seulement'), exercicesLarge: getComputedStyle(document.querySelector('.pleine-sans-ia')).gridColumnStart };
    fermerFeuilles(); allerA(avant[0]);
    r.astucesIA = astucesApplicables().filter(a => a.ia).length;
    r.texteBilan = ASTUCES.find(a => a.id === 'repas-bilan').texte;
    return r;
  });
  const sans = await etat();
  assert.deepEqual([sans.classe, sans.photo, sans.idees, sans.bilanJour, sans.periode, sans.programme, sans.aideIA], [false, false, false, false, false, false, false]);
  assert.equal(sans.exercicesLarge, '1');
  assert.equal(sans.astucesIA, 0);
  assert.doesNotMatch(sans.texteBilan, /IA/);
  // Appelée quand même (écran resté ouvert) : un message clair, rien ne s'ouvre.
  await page.evaluate(() => ouvrirPhoto(MEALS[0]));
  assert.equal(await page.evaluate(() => document.getElementById('ai-modal').classList.contains('show')), false);
  assert.match(dialogues.pop(), /pas activée sur ton compte/);
  // Clé liée au compte (synchronisée avec le profil) : tout réapparaît.
  await page.evaluate(() => { userProfile.geminiKey = 'AIza-test'; appliquerGeminiKeyEffective(); });
  const avec = await etat();
  assert.deepEqual([avec.classe, avec.photo, avec.idees, avec.bilanJour, avec.periode, avec.programme, avec.aideIA], [true, true, true, true, true, true, true]);
  assert.equal(avec.astucesIA, 1);
  assert.match(avec.texteBilan, /par l'IA/);
}));

test('accessibilité : zoom permis, champs à 16 px, pas de bouton dans un bouton, cartes au clavier, zones de 44 px', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const t = todayStr();
    for (let k = 0; k < 12; k++) { const d = shiftDate(t, -k); getDay(d).meals[MEALS[0]].push({ name: 'Riz', grams: 100, kcal: 1800, p: 100, c: 200, f: 60 }); saveData(d); }
    musculationProgrammes.push({ id: 'pa', nom: 'Haut', exercices: [], maj: Date.now() });
    const res = { viewport: document.querySelector('meta[name="viewport"]').content, toucher: getComputedStyle(document.documentElement).touchAction };
    const champs = [...document.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=color]):not([type=hidden]), select:not(.hidden), textarea')];
    res.petitsChamps = champs.filter(c => parseFloat(getComputedStyle(c).fontSize) < 16).map(c => c.id || c.className);
    const imbriques = [];
    for (const e of ['repas', 'seance', 'stats', 'reglages']) {
      allerA(e); if (e === 'stats') ouvrirStats('resume'); renderApp();
      document.querySelectorAll('button, a[href], [role="button"]').forEach(b => {
        if (b.querySelector('button, a[href], input, select, textarea, [role="button"], [tabindex]:not([tabindex="-1"])')) imbriques.push(e + ':' + (b.id || b.className));
      });
    }
    res.imbriques = imbriques;
    allerA('stats'); ouvrirStats('resume');
    res.casesSansRole = document.querySelectorAll('i[data-bulle]:not([role="img"])').length;
    allerA('repas');
    const zone = getComputedStyle(document.querySelector('.repas-ajouter'), '::after');
    res.zone = [parseFloat(zone.width) >= 44, parseFloat(zone.height) >= 44];
    return res;
  });
  assert.doesNotMatch(r.viewport, /user-scalable|maximum-scale/);
  assert.equal(r.toucher, 'manipulation');
  assert.deepEqual(r.petitsChamps, []);
  assert.deepEqual(r.imbriques, []);
  assert.equal(r.casesSansRole, 0);
  assert.deepEqual(r.zone, [true, true]);
  // Le résumé des calories s'ouvre au clavier (Entrée sur son bouton) comme au doigt.
  await page.focus('#ecran-repas .summary-card .carte-action');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.getElementById('depense-modal').classList.contains('show')), true);
  await page.evaluate(() => fermerModal('depense-modal'));
  // Une carte de programme : le toucher l'ouvre toujours une seule fois.
  await page.evaluate(() => { allerA('seance'); choisirModeSeance('muscu'); window.__apercus = 0; apercuProgramme = () => { window.__apercus++; }; });
  await page.click('#programmes-liste-container .pc b');
  await page.focus('#programmes-liste-container .pc .carte-action'); await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.__apercus), 2);
}));

test("eau : l'eau versée coule, monte avec le total, puis tout revient au calme dans l'état final", () => avecAppli({ animations: true }, async ({ page }) => {
  await page.evaluate(() => { getDay(currentDate).eauMl = 1000; saveData(currentDate); allerA('repas'); renderApp(); document.getElementById('bloc-eau').scrollIntoView(); });
  await page.waitForTimeout(1300);
  // Deux appuis rapprochés : un seul filet, la pastille cumule.
  await page.evaluate(() => { ajouterEau(250); ajouterEau(250); });
  await page.waitForFunction(() => document.getElementById('gourde').dataset.filet === '1', null, { timeout: 3000 });
  const pendant = await page.evaluate(() => ({ anime: !!gourdeAnim, pastille: document.getElementById('eau-ajout').textContent,
    ouverte: document.getElementById('gourde').classList.contains('ouverte'), donnee: getDay(currentDate).eauMl }));
  assert.deepEqual(pendant, { anime: true, pastille: '+500 ml', ouverte: true, donnee: 1500 });
  await page.waitForFunction(() => !gourdeAnim, null, { timeout: 8000 });
  await page.waitForFunction(() => document.getElementById('gourde').dataset.calme === '1' && document.getElementById('gourde').dataset.particules === '0', null, { timeout: 9000 });
  const fin = await page.evaluate(() => {
    const quota = quotaEauSuggere(currentDate), g = document.getElementById('gourde');
    return { texte: document.getElementById('eau-texte').textContent === `${texteLitres(1500)} / ${texteLitres(quota)} L`,
      niveau: g.dataset.niveau === partGourde(1500, quota).toFixed(3), particules: g.dataset.particules, filet: g.dataset.filet,
      calme: g.dataset.calme, ouverte: g.classList.contains('ouverte') };
  });
  assert.deepEqual(fin, { texte: true, niveau: true, particules: '0', filet: '', calme: '1', ouverte: false });
  // Retrait : le niveau baisse sans filet, et l'animation s'arrête aussi.
  await page.evaluate(() => retirerEau());
  assert.equal(await page.evaluate(() => !!gourdeAnim && !document.getElementById('gourde').classList.contains('ouverte')), true);
  await page.waitForFunction(() => !gourdeAnim, null, { timeout: 8000 });
  assert.match(await page.textContent('#eau-texte'), /^1,25 \//);
}));

test("démarrage : 2,5 s à chaque lancement — le T se forme puis va se poser dans la barre du haut ; simple fondu en mouvement réduit", async () => {
  // Horloge figée dès le départ : les étapes de l'écran de démarrage
  // (minuteries) n'avancent que quand le test le décide.
  async function lancer(ctx) {
    const page = await ctx.newPage();
    const erreurs = [];
    page.on('pageerror', e => erreurs.push(e.message));
    await page.clock.install({ time: new Date('2026-10-23T08:00:00') });
    await page.clock.pauseAt(new Date('2026-10-23T08:00:01'));
    await page.goto('file://' + path.join(RACINE, 'index.html'), { waitUntil: 'load' });
    await page.waitForFunction(() => typeof allerA === 'function' && typeof Chart !== 'undefined');
    // Compte « connecté » : la fenêtre de connexion fermée, Repas du jour affiché.
    await page.evaluate(() => { connexionObligatoire = false; document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); document.body.classList.remove('couche-ouverte'); });
    return { page, erreurs };
  }
  const etat = page => page.evaluate(() => {
    const s = document.getElementById('splash-screen'), logo = document.querySelector('.app-bar .logo-anqa');
    return { affiche: getComputedStyle(s).display !== 'none', logo: logo.style.opacity, lettres: s.querySelectorAll('.spl-lettre').length };
  });
  const contexte = reducedMotion => navigateur.newContext({ viewport: { width: 390, height: 844 }, reducedMotion }).then(async ctx => {
    await ctx.route(/^https?:/, r => /\/npm\/chart\.js@/.test(r.request().url())
      ? r.fulfill({ path: path.join(RACINE, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js'), contentType: 'application/javascript' }) : r.abort());
    await ctx.addInitScript(() => { try { localStorage.setItem('installPopupVu', String(Date.now())); } catch (e) {} });
    return ctx;
  });

  const ctx = await contexte('no-preference');
  try {
    // Animation complète : le T reste jusqu'à 1,8 s…
    const { page, erreurs } = await lancer(ctx);
    await page.clock.runFor(1750);
    assert.deepEqual(await etat(page), { affiche: true, logo: '', lettres: 7 });
    // … puis s'envole vers le logo de la barre (caché le temps du vol)…
    await page.clock.runFor(100);
    assert.equal((await etat(page)).logo, '0');
    const arrivee = await page.evaluate(() => {
      const t = document.querySelector('#splash-screen .spl-t');
      t.getAnimations().forEach(a => a.finish());
      const r = t.getBoundingClientRect(), l = document.querySelector('.app-bar .logo-anqa').getBoundingClientRect();
      // Le masque du logo est en « contain » dans sa case : même largeur, centré en hauteur.
      return [r.left - l.left, r.width - l.width, (r.top + r.height / 2) - (l.top + l.height / 2)].map(v => Math.round(Math.abs(v)));
    });
    assert.deepEqual(arrivee, [0, 0, 0], 'le T se pose exactement sur le logo de la barre');
    // … et s'y pose : l'écran disparaît à 2,5 s, le vrai logo reprend sa place.
    await page.clock.runFor(800);
    assert.deepEqual(await etat(page), { affiche: false, logo: '', lettres: 7 });
    assert.deepEqual(erreurs, []);

    // Lancement suivant (nouvel onglet, même appareil) : la même animation, la même durée.
    const deux = await lancer(ctx);
    await deux.page.clock.runFor(1750);
    assert.deepEqual(await etat(deux.page), { affiche: true, logo: '', lettres: 7 });
    await deux.page.clock.runFor(100);
    assert.equal((await etat(deux.page)).logo, '0');
    await deux.page.clock.runFor(800);
    assert.deepEqual(await etat(deux.page), { affiche: false, logo: '', lettres: 7 });
    // Rechargé dans la même session (mise à jour de l'appli) : pas d'écran de démarrage.
    await deux.page.reload({ waitUntil: 'load' });
    assert.equal((await etat(deux.page)).affiche, false);
    assert.deepEqual(deux.erreurs, []);
  } finally {
    await ctx.close();
  }

  // Mouvement réduit : rien ne bouge, l'écran fond simplement à 2,2 s, sans envol.
  const ctxReduit = await contexte('reduce');
  try {
    const { page, erreurs } = await lancer(ctxReduit);
    await page.clock.runFor(2150);
    assert.deepEqual(await etat(page), { affiche: true, logo: '', lettres: 7 });
    await page.clock.runFor(450);
    assert.deepEqual(await etat(page), { affiche: false, logo: '', lettres: 7 });
    assert.deepEqual(erreurs, []);
  } finally {
    await ctxReduit.close();
  }
});

test("connexion : ouverte d'elle-même (lancement sans session), elle ne fait pas surgir le clavier ; ouverte à la main, le champ email prend le focus", () => avecAppli({}, async ({ page }) => {
  const focus = () => page.evaluate(() => new Promise(r => setTimeout(() => r((document.activeElement && document.activeElement.id) || ''), 150)));
  // Lancement sans session : la fenêtre de connexion s'ouvre seule, sans focus.
  await page.evaluate(() => definirSessionUtilisateur(null));
  assert.equal(await page.evaluate(() => document.getElementById('compte-modal').classList.contains('show')), true);
  assert.equal(await focus(), '');
  // Pendant l'écran de démarrage, aucune fenêtre ne prend le focus.
  await page.evaluate(() => { connexionObligatoire = false; fermerModal('compte-modal'); document.getElementById('splash-screen').style.display = ''; ouvrirModal('compte-modal'); });
  assert.equal(await focus(), '');
  // Ouverte à la main, une fois l'appli affichée : le champ email est prêt.
  await page.evaluate(() => { fermerModal('compte-modal'); document.getElementById('splash-screen').style.display = 'none'; ouvrirModal('compte-modal'); });
  assert.equal(await focus(), 'compte-email-input');
}));

test("bande unie en haut (contre le flou d'iOS) : couleur du fond, absente du Profil, couleur de l'écran de démarrage tant qu'il est là", () => avecAppli({}, async ({ page }) => {
  // Lu une image plus tard : en mouvement réduit, chaque changement de couleur
  // passe par une transition de 0,01 ms.
  const lire = () => page.evaluate(() => new Promise(fin => requestAnimationFrame(() => requestAnimationFrame(() => fin(0))))).then(() => page.evaluate(() => {
    const b = document.querySelector('.bord-haut'), r = b.getBoundingClientRect(), cs = getComputedStyle(b);
    return { affichee: cs.display !== 'none', fixe: cs.position === 'fixed', haut: r.top, pleineLargeur: r.width === innerWidth, assezHaute: r.height >= 12,
      memeFond: cs.backgroundColor === getComputedStyle(document.body).backgroundColor, fond: cs.backgroundColor };
  }));
  await page.evaluate(() => allerA('repas'));
  const repas = await lire();
  assert.deepEqual({ ...repas, fond: undefined }, { affichee: true, fixe: true, haut: 0, pleineLargeur: true, assezHaute: true, memeFond: true, fond: undefined });
  // Avec l'encoche (59 px), la bande dépasse l'heure de 8 px : iOS cherche
  // l'élément fixe 4 px sous la zone de l'heure.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
  assert.equal(await page.evaluate(() => document.querySelector('.bord-haut').getBoundingClientRect().height), 67);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0, left: 0, right: 0 } });
  await page.evaluate(() => allerA('reglages'));
  assert.equal((await lire()).affichee, false);
  await page.evaluate(() => { allerA('repas'); document.documentElement.classList.add('spl-actif'); });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.bord-haut')).backgroundColor === 'rgb(255, 255, 255)', null, { timeout: 3000 });
  await page.evaluate(() => document.documentElement.classList.remove('spl-actif'));
}));

test("app iPhone : une fois la page défilée, rien ne se pose en haut (plus de titre compact, comme sur le site) ; réglages marche/arrêt en interrupteurs ; pas de sélection de texte hors des champs", () => avecAppli({ natif: true }, async ({ page }) => {
  // Au défilement, rien ne reste posé en haut : ni titre compact, ni barre, ni bande.
  await page.evaluate(() => { document.body.style.minHeight = '4000px'; allerA('seance'); window.scrollTo(0, 700); majTitreReplie(700); });
  await page.waitForTimeout(200);
  const enHaut = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(e => {
    const st = getComputedStyle(e);
    if (st.position !== 'fixed' || st.display === 'none' || st.visibility === 'hidden' || +st.opacity === 0) return false;
    const r = e.getBoundingClientRect();
    return r.height > 0 && r.height < 200 && r.top < 60 && r.bottom > 0;
  }).map(e => e.className + ':' + e.textContent.trim()));
  assert.deepEqual(enHaut, []);
  await page.evaluate(() => allerA('stats'));
  const r = await page.evaluate(() => {
    const largeur = id => getComputedStyle(document.getElementById(id)).width;
    return { interrupteurs: [...document.querySelectorAll('input.interrupteur')].map(i => i.id + ':' + i.getAttribute('role') + ':' + getComputedStyle(i).width).sort(),
      accords: ['accord-conditions', 'accord-sante', 'compte-accord-conditions', 'compte-accord-sante'].map(largeur),
      selection: [getComputedStyle(document.body).userSelect, getComputedStyle(document.getElementById('compte-email-input')).userSelect] };
  });
  assert.deepEqual(r.interrupteurs, ['ajustement-balance', 'design2-interrupteur', 'partage-masquer-charges', 'profil-partage', 'profil-partage-direct', 'rappel-avant', 'rappel-defi', 'rappel-eau', 'rappel-pesee', 'rappel-proteines',
    'rappel-seance', 'rappel-serie', 'reglage-demander-rir', 'vitrine-ajustement'].map(id => id + ':switch:51px').sort());
  // Les cases d'accord (conditions, données de santé) restent des cases.
  assert.deepEqual(r.accords, ['22px', '22px', '22px', '22px']);
  assert.deepEqual(r.selection, ['none', 'text']);
}));

test("rappels : l'heure tient dans son champ, y compris sur un téléphone réglé en 12 heures (« 06:00 PM »)", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(() => {
    ouvrirModal('reglages-modal');
    const champ = document.getElementById('rappel-heure-proteines'), ligne = champ.closest('.rappel-ligne');
    champ.disabled = false;
    const b = champ.getBoundingClientRect(), i = ligne.querySelector('input.interrupteur').getBoundingClientRect(), l = ligne.getBoundingClientRect();
    // La largeur dont l'heure a besoin, avec la police de cette machine : le même champ, sans borne.
    const libre = champ.cloneNode(true);
    libre.removeAttribute('id');
    libre.style.cssText = 'min-width: 0 !important; max-width: none !important;';
    champ.after(libre);
    const besoin = libre.getBoundingClientRect().width;
    libre.remove();
    return { largeur: b.width, besoin, min: getComputedStyle(champ).minWidth, douze: new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12,
      avantInterrupteur: b.right <= i.left + 0.5, dansLaLigne: b.left >= l.left && i.right <= l.right + 0.5 };
  });
  // 76 px au moins (« 18:00 »), et la place de « 06:00 PM » quand l'appareil compte en 12 heures : avant, 76 px fixes le coupaient.
  assert.ok(r.min === '76px' && r.largeur >= 76 && r.largeur <= 124, JSON.stringify(r));
  // Le champ prend la largeur de son heure (jusqu'à 124 px), quelle que soit la police : il n'est pas coupé.
  assert.ok(Math.abs(r.largeur - Math.min(124, Math.max(76, r.besoin))) < 1, 'le champ doit suivre la largeur de son heure : ' + JSON.stringify(r));
  if (r.douze) assert.ok(r.besoin > 76 && r.largeur > 76, 'en 12 heures, le champ doit s\'élargir : ' + JSON.stringify(r));
  assert.ok(r.avantInterrupteur && r.dansLaLigne, JSON.stringify(r));
}));

test("app iPhone : clavier ouvert, une fenêtre garde la place du site, tout son contenu passe au-dessus du clavier ; elle reprend sa taille quand il se ferme", () => avecAppli({ natif: true }, async ({ page }) => {
  const clavier = h => page.evaluate(h => window.dispatchEvent(Object.assign(new Event(h ? 'keyboardWillShow' : 'keyboardWillHide'), { keyboardHeight: h })), h);
  const mesure = sel => page.evaluate(sel => { const c = document.querySelector(sel), r = c.getBoundingClientRect(), d = [...c.children].pop().getBoundingClientRect();
    return { bas: Math.round(window.innerHeight - r.bottom), haut: Math.round(r.top), dernier: Math.round(window.innerHeight - d.bottom) }; }, sel);
  for (const [ouvrir, sel] of [["ouvrirModal('compte-modal')", '#compte-modal .modal-content'], ["ouvrirSaisieRapide('poids')", '#feuille-saisie-rapide .feuille-contenu']]) {
    await page.evaluate(f => { fermerFeuilles(); document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); (0, eval)(f); }, ouvrir);
    await page.waitForTimeout(700);
    const avant = await mesure(sel);
    await clavier(336);
    await page.waitForTimeout(600);
    const e = await mesure(sel);
    assert.ok(e.dernier >= 336 - 2 && e.haut >= 0, sel + ' son contenu passe au-dessus du clavier : ' + JSON.stringify(e));
    await clavier(0);
    await page.waitForTimeout(600);
    const apres = await mesure(sel);
    assert.ok(Math.abs(apres.haut - avant.haut) <= 2, sel + ' reprend sa taille : ' + JSON.stringify(apres));
  }
}));

test("app iPhone, iOS 26 et plus : la barre d'onglets native remplace celle de la page et suit l'écran, les fenêtres, le « + » et la séance en cours", () => avecAppli({ natif: true }, async ({ page }) => {
  // Sans barre native (iOS plus ancien) : la page garde la sienne.
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('onglets-natifs')), false);
  await page.evaluate(async () => {
    window.__ecouteurs = {};
    window.__reponsesNatives['Onglets.etat'] = { actif: true };
    window.__reponsesNatives['Onglets.addListener'] = (nom, f) => { window.__ecouteurs[nom] = f; return {}; };
    allerA('repas');
    window.__appelsNatifs.length = 0;
    await initOngletsNatifs();
  });
  const appels = () => page.evaluate(() => window.__appelsNatifs.filter(a => a[0] === 'Onglets' && a[1] !== 'addListener' && a[1] !== 'gelerDefilement').map(a => a[1] + ' ' + JSON.stringify(a[2])));
  const gels = () => page.evaluate(() => window.__appelsNatifs.filter(a => a[0] === 'Onglets' && a[1] === 'gelerDefilement').map(a => a[2].actif));
  const pause = () => page.evaluate(() => new Promise(f => requestAnimationFrame(() => requestAnimationFrame(f))));
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.onglets')).display), 'none');
  assert.deepEqual((await appels()).slice(0, 3), ['etat null', 'selectionner {"nom":"repas"}', 'afficher {"visible":true}']);
  // L'écran choisi dans la page : la barre suit ; sur Progrès (et le Profil), pas de « + ».
  await page.evaluate(() => { window.__appelsNatifs.length = 0; allerA('stats'); });
  assert.deepEqual(await appels(), ['selectionner {"nom":"stats"}', 'plus {"visible":false,"libelle":"Ajouter une pesée"}']);
  // Administration n'a pas d'onglet : la barre montre le Profil, et toucher le
  // Profil (déjà en surbrillance) ou un autre onglet ramène à son écran.
  await page.evaluate(() => { window.__appelsNatifs.length = 0; allerA('admin'); });
  assert.ok((await appels()).includes('selectionner {"nom":"reglages"}'), JSON.stringify(await appels()));
  await page.evaluate(() => window.__ecouteurs.retouche({ nom: 'reglages' }));
  assert.equal(await page.evaluate(() => ecranActif), 'reglages');
  await page.evaluate(() => { allerA('admin'); window.__ecouteurs.retouche({ nom: 'repas' }); });
  assert.equal(await page.evaluate(() => ecranActif), 'repas');
  // L'onglet de l'écran affiché, touché à nouveau : on reste, la page remonte.
  await page.evaluate(() => { window.scrollTo(0, 300); window.__ecouteurs.retouche({ nom: 'repas' }); });
  assert.equal(await page.evaluate(() => ecranActif), 'repas');
  await page.evaluate(() => allerA('stats'));
  // Une feuille ouverte : la barre se cache, puis revient.
  await page.evaluate(() => { window.__appelsNatifs.length = 0; allerA('repas'); ouvrirFeuilleRepas('lunch'); });
  await pause();
  assert.ok((await appels()).includes('afficher {"visible":false}'), JSON.stringify(await appels()));
  // La page derrière la feuille est gelée côté iPhone, puis dégelée à la fermeture.
  assert.deepEqual(await gels(), [true]);
  await page.evaluate(() => { window.__appelsNatifs.length = 0; fermerFeuilles(); });
  await pause();
  assert.deepEqual(await appels(), ['afficher {"visible":true}']);
  // Un onglet touché dans la barre native : la page change d'écran ; le « + » agit sur l'écran affiché.
  await page.evaluate(() => window.__ecouteurs.onglet({ nom: 'seance' }));
  assert.equal(await page.evaluate(() => ecranActif), 'seance');
  await page.waitForTimeout(550);   // deux « + » à moins d'une demi-seconde n'en font qu'un
  await page.evaluate(() => window.__ecouteurs.plus());
  assert.equal(await page.evaluate(() => document.getElementById('feuille-activite').classList.contains('show')), true);
  await page.evaluate(() => fermerFeuilles());
  // Séance en cours, réduite : posée au-dessus de la barre native, et rouverte d'un appui.
  await page.evaluate(async () => { await demarrerSeanceLibre(); window.__appelsNatifs.length = 0; allerA('repas'); majBandeauSeanceFlottant(); });
  const acc = (await appels()).filter(a => a.startsWith('accessoire'));
  assert.ok(acc.length && /"titre":"Séance libre"/.test(acc[acc.length - 1]) && /"depuis":\d+/.test(acc[acc.length - 1]), JSON.stringify(acc));
  assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('bandeau-seance-flottant')).display), 'none');
}));

test("barre d'onglets : l'icône de l'onglet actif garde tous ses traits (manche de la fourchette de Repas)", () => avecAppli({}, async ({ page }) => {
  // L'onglet actif se dessine d'une couleur unie, celle du texte : tous les
  // traits sont peints. (Un dégradé calculé sur la boîte de chaque trait ne
  // peindrait pas un trait parfaitement droit, de largeur nulle : celui qui
  // reste défini l'est dans les coordonnées de l'icône.)
  const r = await page.evaluate(() => {
    allerA('repas');
    const g = document.getElementById('grad-onglet');
    const icone = document.querySelector('#onglet-repas .icone-ui');
    const temoin = document.createElement('i');
    temoin.style.color = 'var(--text)';
    document.body.appendChild(temoin);
    const texte = getComputedStyle(temoin).color;
    temoin.remove();
    return { unites: g.getAttribute('gradientUnits'), actif: document.getElementById('onglet-repas').classList.contains('actif'),
      manche: [...icone.querySelectorAll('path')].some(p => p.getAttribute('d') === 'M7 2v20'), trait: getComputedStyle(icone).stroke === texte };
  });
  assert.deepEqual(r, { unites: 'userSpaceOnUse', actif: true, manche: true, trait: true });
}));

test('habillage sobre : accent noir (blanc adouci en sombre « ardoise »), silhouettes en couleur avec les muscles travaillés en rose', () => avecAppli({ theme: 'light' }, async ({ page }) => {
  const lire = () => page.evaluate(() => {
    const fill = el => el ? getComputedStyle(el).fill : null;
    const vise = sel => document.querySelector(`${sel} path[fill="var(--corps-cible)"]`);
    const neutre = document.querySelector('.sdj-corps path[fill="var(--corps-neutre)"]');
    return { primaire: getComputedStyle(document.documentElement).getPropertyValue('--primary').trim(),
      sdj: fill(vise('.sdj-corps')), programme: fill(vise('.pc-corps')), neutre: fill(neutre) };
  });
  await page.evaluate(() => {
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    musculationProgrammes.push({ id: 'pc', nom: 'Push', exercices: [{ exerciceId: exo.id, series: [{ poids: 60, reps: 8 }] }], maj: Date.now() });
    allerA('seance'); choisirModeSeance('muscu');
  });
  const clair = await lire();
  await page.evaluate(() => choisirTheme('dark'));
  // Le changement de thème passe en fondu : on lit les couleurs une fois arrivées.
  await page.waitForTimeout(600);
  const sombre = await lire();
  assert.deepEqual(clair, { primaire: '#0b0b0c', sdj: 'rgb(219, 39, 119)', programme: 'rgb(219, 39, 119)', neutre: 'rgb(212, 212, 218)' });
  assert.deepEqual(sombre, { primaire: '#eef1f6', sdj: 'rgb(244, 114, 182)', programme: 'rgb(244, 114, 182)', neutre: 'rgb(44, 49, 60)' });
}));

test("image de partage : noir et blanc quel que soit le thème (barres blanches sur fond noir, grille fine)", () => avecAppli({ theme: 'light' }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    musculationHistorique.push({ id: 'h1', date: todayStr(), programmeNom: 'Push', dureeMin: 50,
      exercices: [{ exerciceId: exo.id, series: [{ poids: 60, reps: 8, fait: true }, { poids: 60, reps: 8, fait: true }] }] });
    allerA('stats');
    ouvrirPartageStats();
    const img = document.getElementById('partage-stats-img');
    for (let i = 0; i < 100 && !(img.src || '').startsWith('data:image/png'); i++) await new Promise(r => setTimeout(r, 50));
    await img.decode();
    const cv = document.createElement('canvas');
    cv.width = img.naturalWidth; cv.height = img.naturalHeight;
    const x = cv.getContext('2d');
    x.drawImage(img, 0, 0);
    const px = (a, b) => [...x.getImageData(a, b, 1, 1).data.slice(0, 3)];
    // Fond hors grille ; première barre (muscle le plus travaillé, pleine largeur).
    return { taille: [cv.width, cv.height], fond: px(30, 30), grille: px(61, 30), barre: px(540, 977) };
  });
  assert.deepEqual(r.taille, [1080, 1920]);
  assert.deepEqual(r.fond, [10, 10, 11]);
  assert.ok(r.grille[0] > 15 && r.grille[0] < 40, `grille visible mais discrète : ${r.grille}`);
  assert.deepEqual(r.barre, [245, 245, 247]);
}));

test("Profil : la page montre « moi » (identité, objectif, corps, badges), l'engrenage tous les réglages, « Modifier » le nom, la photo et la bio", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    allerA('reglages');
    const ecran = document.getElementById('ecran-reglages');
    const blocs = ['vitrine-profil', 'carte-corps', 'gymbros-rangee-profil', 'vitrine-badges'];
    const ordre = [...ecran.children].filter(e => blocs.includes(e.id)).map(e => e.id);
    const dans = (sel, id) => !!document.querySelector(`${sel} #${id}`);
    document.querySelector('#vitrine-profil .pf-modif').click();
    const modifier = document.getElementById('profil-modif-modal').classList.contains('show');
    fermerModal('profil-modif-modal');
    // La balance : « Connecter » dans les réglages, puis « Déconnecter » une fois reliée.
    const visible = id => !document.getElementById(id).classList.contains('hidden');
    const balance = [visible('withings-deconnecte-reglages'), visible('withings-connecte-reglages')];
    return {
      ordre,
      corps: ['base-gender', 'base-age', 'base-height', 'resume-mesures'].every(id => dans('#carte-corps', id)),
      reglages: ['reglages-email', 'reglages-puce-sync', 'segment-theme', 'btn-revoir-tutoriel', 'btn-visite-muscu', 'btn-premiers-pas', 'bloc-installer-app', 'withings-deconnecte-reglages'].every(id => dans('#reglages-modal', id)),
      identite: ['profil-pseudo', 'profil-perso', 'profil-bio', 'profil-partage'].every(id => dans('#profil-modif-modal', id)),
      compteSansBalance: !document.querySelector('#compte-modal .lien-connexion-withings'),
      modifier, balance,
      titres: [...ecran.querySelectorAll('.vitrine-sec h3')].map(h => h.textContent)
    };
  });
  assert.deepEqual(r.ordre, ['vitrine-profil', 'carte-corps', 'gymbros-rangee-profil', 'vitrine-badges']);
  assert.deepEqual(r.titres, ['Mon objectif', 'Mes séances prévues', 'Mon corps', 'Passe de saison', 'Vitrine']);
  assert.deepEqual([r.corps, r.reglages, r.identite, r.compteSansBalance, r.modifier], [true, true, true, true, true]);
  assert.deepEqual(r.balance, [true, false]);
}));

// Un faux Supabase pour le Pro : la table « abonnements » (absente, vide,
// ou une ligne), les fonctions d'admin et la fonction serveur « ia ».
async function installerFauxPro(page, etat) {
  await page.evaluate(etat => {
    window.__pro = { etat, rpc: [], ia: [] };
    sessionUtilisateur = { id: 'u1', email: 'moi@exemple.fr' };
    supa = {
      from: () => {
        const q = { select: () => q, eq: () => q, maybeSingle: async () => window.__pro.etat === 'absente'
          ? { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.abonnements' in the schema cache" } }
          : { data: window.__pro.etat, error: null } };
        return q;
      },
      rpc: async (nom, args) => { window.__pro.rpc.push([nom, args]); window.__pro.etat = args.p_offert ? { formule: 'offert', statut: 'actif', fin: null } : null; return { error: null }; },
      functions: { invoke: async (nom, o) => window.__pro.ia.shift()(o) }
    };
  }, etat);
}

test("Pro : rien n'est verrouillé tant que le SQL Pro n'est pas exécuté ; ensuite, verrous pour un compte gratuit, aucun pour un fondateur", () => avecAppli({}, async ({ page }) => {
  await installerFauxPro(page, 'absente');
  const lire = () => page.evaluate(async () => {
    await chargerAbonnementPro();
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    const res = { verrous: document.documentElement.classList.contains('verrous-pro'), acces: accesPro(), ligne: document.getElementById('ligne-pro').classList.contains('hidden') ? null : [document.getElementById('pro-statut').textContent, document.getElementById('pro-bouton-ligne').textContent] };
    // Photos, balance, période longue : la fenêtre Pro à la place.
    ouvrirPhotosProgression();
    res.photos = document.getElementById('photos-modal').classList.contains('show') ? 'photos' : document.getElementById('pro-modal').classList.contains('show') ? document.querySelector('#pro-contenu .pro-raison').textContent : '?';
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    res.balance = connexionWithings({ preventDefault() {} });
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    choisirPeriodeStats('30'); choisirPeriodeStats('365');
    res.periode = periodeStats;
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    allerA('reglages');
    res.pastilleNom = !!document.querySelector('#vitrine-profil .pf-id .pastille-pro--abonne');
    return res;
  });
  const sansTable = await lire();
  assert.deepEqual(sansTable, { verrous: false, acces: true, ligne: null, photos: 'photos', balance: true, periode: '365', pastilleNom: false });

  await page.evaluate(() => { window.__pro.etat = null; });
  const gratuit = await lire();
  assert.deepEqual(gratuit, { verrous: true, acces: false, ligne: ['Gratuit', 'Découvrir'], photos: 'Les photos de progression font partie de Pro.', balance: false, periode: '30', pastilleNom: false });
  // Un bloc avancé de Progrès est flouté ; le toucher ouvre la fenêtre Pro.
  const bloc = await page.evaluate(() => {
    ouvrirStats('resume');
    const g = document.querySelector('#pg-resume .pg-maint');
    const apres = getComputedStyle(g, '::after').content;
    g.click();
    return [apres, document.getElementById('pro-modal').classList.contains('show')];
  });
  assert.deepEqual(bloc, ['"Pro · Débloquer"', true]);
  // L'offre : deux formules, l'annuel choisi ; sans liens de paiement, « bientôt ».
  const offre = await page.evaluate(() => ({
    formules: [...document.querySelectorAll('.pro-formule')].map(b => [b.querySelector('span').textContent, b.getAttribute('aria-checked')]),
    bouton: [document.getElementById('pro-essai').textContent, document.getElementById('pro-essai').disabled]
  }));
  assert.deepEqual(offre, { formules: [['29,99 € / an', 'true'], ['3,99 € / mois', 'false']], bouton: ['Paiement bientôt disponible', true] });

  await page.evaluate(() => { window.__pro.etat = { formule: 'fondateur', statut: 'actif', fin: null }; });
  const fondateur = await lire();
  assert.deepEqual(fondateur, { verrous: false, acces: true, ligne: ['Membre fondateur · à vie', 'Voir'], photos: 'photos', balance: true, periode: '365', pastilleNom: true });

  // Abonnement payé mais arrivé à sa fin : retour au gratuit.
  await page.evaluate(() => { window.__pro.etat = { formule: 'an', statut: 'actif', fin: new Date(Date.now() - 60e3).toISOString() }; });
  assert.equal((await lire()).verrous, true);
}));

test("Pro : l'IA passe par le serveur quand il répond (3 essais par mois), puis propose Pro ; lien de paiement au nom du compte", () => avecAppli({}, async ({ page }) => {
  await installerFauxPro(page, null);
  const r = await page.evaluate(async () => {
    const reponse = (status, corps) => ({ data: null, error: { context: new Response(JSON.stringify(corps), { status }) } });
    window.__pro.ia.push(
      () => ({ data: { pret: true, pro: false, restant: 1 }, error: null }),
      o => ({ data: { candidates: [{ content: { parts: [{ text: 'Belle journée.' }] } }], restant: 0, corps: o.body }, error: null }),
      () => reponse(402, { erreur: 'Tes 3 essais IA du mois sont utilisés. Passe à Pro pour continuer.', code: 'pro_requis', restant: 0 })
    );
    await chargerAbonnementPro();
    await verifierIAServeur();
    const res = { active: document.documentElement.classList.contains('ia-active'), puce: document.querySelector('.puce-ia').textContent };
    res.texte = await geminiGenerate([{ text: 'Analyse ma journée' }], 'texte');
    res.puceApres = document.querySelector('.puce-ia').textContent;
    try { await geminiGenerate([{ text: 'Encore' }], 'texte'); } catch (e) { res.erreur = messageIA(e); }
    res.fenetre = document.getElementById('pro-modal').classList.contains('show') && document.querySelector('#pro-contenu .pro-raison').textContent;
    // Paiement : le lien Stripe porte l'identifiant et l'email du compte.
    PRO_LIENS.an = 'https://buy.stripe.com/test_annuel'; PRO_LIENS.mois = 'https://buy.stripe.com/test_mensuel';
    renderPro();
    const bouton = document.getElementById('pro-essai');
    res.avantAccord = [bouton.textContent, bouton.disabled];
    document.getElementById('pro-accord').click();
    res.apresAccord = bouton.disabled;
    let ouverte = null;
    window.open = url => { ouverte = url; return {}; };
    choisirFormulePro('mois');
    commencerPro();
    res.lien = ouverte;
    res.suivi = !!localStorage.getItem('askesis_pro_paiement');
    return res;
  });
  assert.deepEqual([r.active, r.puce, r.texte, r.puceApres], [true, '1 essai IA gratuit ce mois-ci', 'Belle journée.', 'Essais IA du mois utilisés · Pro pour continuer']);
  assert.equal(r.erreur, 'Tes 3 essais IA du mois sont utilisés. Passe à Pro pour continuer.');
  assert.equal(r.fenetre, 'Tes 3 essais IA du mois sont utilisés.');
  assert.deepEqual([r.avantAccord, r.apresAccord], [['Essayer 14 jours gratuitement', true], false]);
  assert.equal(r.lien, 'https://buy.stripe.com/test_mensuel?client_reference_id=u1&prefilled_email=moi%40exemple.fr&locale=fr');
  assert.equal(r.suivi, true);
}));

test('Pro : l\'administrateur offre le Pro à un compte, puis le retire', () => avecAppli({}, async ({ page }) => {
  await installerFauxPro(page, null);
  const r = await page.evaluate(async () => {
    const etat = () => [document.querySelector('#admin-pro b').textContent, [...document.querySelectorAll('#admin-pro .pilule')].map(b => b.textContent)];
    const res = [];
    await afficherProAdmin('u2'); res.push(etat());
    await basculerProAdmin('u2', true); res.push(etat());
    await basculerProAdmin('u2', false); res.push(etat());
    return { res, rpc: window.__pro.rpc };
  });
  assert.deepEqual(r.res, [['Gratuit', ['Offrir Pro']], ['Pro offert', ['Retirer']], ['Gratuit', ['Offrir Pro']]]);
  assert.deepEqual(r.rpc, [['admin_offrir_pro', { p_utilisateur: 'u2', p_offert: true }], ['admin_offrir_pro', { p_utilisateur: 'u2', p_offert: false }]]);
}));

/* ---------- App iOS : un faux iPhone (window.AppNatif imité, voir outils.js)
   note chaque appel aux modules natifs ; sur le web, rien ne doit changer. ---------- */
const appelsNatifs = page => page.evaluate(() => window.__appelsNatifs.map(([m, f, o]) => ({ m, f, o })));
const appelsDe = async (page, module, methode) => (await appelsNatifs(page)).filter(a => a.m === module && (!methode || a.f === methode));

test('app iOS : sur le web, rien ne change (aucun module natif, caméra du navigateur, ni Apple Santé)', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const vibrations = [];
    navigator.vibrate = m => { vibrations.push(m); return true; };
    vibrer('alerte'); vibrer('selection');
    const ligne = id => getComputedStyle(document.getElementById(id).closest('.ligne-reglage')).display;
    return { natif: NATIF, classe: document.documentElement.classList.contains('app-ios'), installee: estAppInstallee(), vibrations,
      retour: urlRetourEmail() === location.origin + location.pathname, lecteur: getComputedStyle(document.getElementById('reader')).display,
      sante: ligne('sante-inactive'), withings: ligne('withings-deconnecte-reglages') };
  });
  assert.deepEqual(r, { natif: null, classe: false, installee: false, vibrations: [[120, 80, 120], 4], retour: true, lecteur: 'block', sante: 'none', withings: 'flex' });
}));

test("balance Withings : quand Supabase répond à la place de la fonction (session refusée, fonction qui ne démarre pas, rien de lisible), le message dit le code et la raison", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    sessionUtilisateur = { id: 'u-1', email: 'moi@test.fr' };
    const essai = async erreur => { supa = { functions: { invoke: async () => ({ data: null, error: erreur }) } }; return (await appelWithings('etat')).erreur; };
    const reponse = (status, corps) => ({ context: { status, json: async () => corps } });
    return [
      await essai(reponse(404, { code: 'NOT_FOUND', message: 'Requested function was not found' })),
      await essai(reponse(401, { code: 401, message: 'Invalid JWT' })),
      await essai(reponse(503, { code: 'BOOT_ERROR', message: 'Function failed to start (please check logs)' })),
      await essai(reponse(502, { erreur: 'Withings a refusé la connexion. Relance « Connecter ».' })),
      await essai({ context: new TypeError('Load failed') })
    ];
  });
  assert.deepEqual(r, [
    'La connexion Withings attend le déploiement de la fonction serveur « withings ».',
    'Le serveur Withings ne répond pas (erreur 401 : Invalid JWT). Réessaie dans un instant.',
    'Le serveur Withings ne répond pas (erreur 503 : Function failed to start (please check logs)). Réessaie dans un instant.',
    'Withings a refusé la connexion. Relance « Connecter ».',
    'Le serveur Withings ne répond pas (aucune réponse lisible : réseau, ou fonction « withings » qui ne démarre pas). Réessaie dans un instant.'
  ]);
}));

test("app iOS : la balance Withings se montre au compte qui peut s'en servir, se relie dans une feuille de l'app (« state » exigé, code au serveur) et importe ses pesées ; Pro n'y est jamais proposé", () => avecAppli({ natif: true }, async ({ page, dialogues }) => {
  const r = await page.evaluate(async () => {
    const appels = [];
    const serveur = { connecte: false, autorise: false, etat404: false, connecter: null };
    supa = { functions: { invoke: async (nom, o) => {
      appels.push(o.body.action + (o.body.code ? ':' + o.body.code : ''));
      const a = o.body.action;
      if (a === 'etat') return serveur.etat404 ? { data: null, error: { context: { status: 404, json: async () => ({}) } } } : { data: { connecte: serveur.connecte, autorise: serveur.autorise }, error: null };
      if (a === 'connecter') {
        if (serveur.connecter) return serveur.connecter;
        serveur.connecte = true; return { data: { connecte: true }, error: null };
      }
      if (a === 'mesures') return { data: { status: 0, body: { measuregrps: [{ date: 1762560000, measures: [{ type: 1, value: 79800, unit: -3 }, { type: 6, value: 205, unit: -1 }, { type: 76, value: 6010, unit: -2 }] }] } }, error: null };
      return { data: { connecte: false }, error: null };
    } } };
    sessionUtilisateur = { id: 'u-1', email: 'moi@test.fr', admin: false };
    const vue = () => {
      const ligne = document.getElementById('ligne-withings-reglages');
      const off = document.getElementById('withings-deconnecte'), on = document.getElementById('withings-connecte');
      const montre = el => !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none';
      return [montre(ligne), montre(off), montre(on)];
    };
    const res = {};
    // Compte gratuit, Pro en place sur le serveur : rien de la balance dans l'app.
    await rafraichirEtatWithings();
    res.gratuit = vue();
    // Le serveur l'ouvre à ce compte : la ligne des réglages et le bouton de Mesures, sans pastille Pro.
    serveur.autorise = true;
    await rafraichirEtatWithings();
    res.autorise = vue();
    res.sansPro = [...document.querySelectorAll('#ligne-withings-reglages .pastille-pro, #withings-deconnecte .pastille-pro')].every(p => getComputedStyle(p).display === 'none');
    res.noteSafari = getComputedStyle(document.querySelector('#withings-deconnecte .note')).display;
    // « Connecter » : la feuille s'ouvre sur la page Withings, avec l'adresse de retour du site et un « state » neuf.
    let reponse = o => ({ url: o.retour + '?code=CODE-APP&state=' + new URL(o.url).searchParams.get('state') });
    window.__reponsesNatives['ConnexionWeb.ouvrir'] = o => reponse(o);
    const lien = document.querySelector('#withings-deconnecte a');
    res.suivi = connexionWithings({ currentTarget: lien, preventDefault() { res.empeche = true; } });
    for (let i = 0; i < 40 && !serveur.connecte; i++) await new Promise(ok => setTimeout(ok, 25));
    await new Promise(ok => setTimeout(ok, 50));
    const ouverture = window.__appelsNatifs.filter(a => a[0] === 'ConnexionWeb' && a[1] === 'ouvrir').map(a => a[2]);
    const u = new URL(ouverture[0].url);
    res.ouverture = [ouverture.length, u.origin + u.pathname, u.searchParams.get('client_id') === WITHINGS_CLIENT_ID, u.searchParams.get('redirect_uri'), ouverture[0].retour, ouverture[0].titre, u.searchParams.get('state').length];
    res.relie = [serveur.connecte, etatWithings.connecte, localStorage.getItem(WITHINGS_STATE_LS), vue()];
    // Import : les pesées lues par le serveur remplissent Mesures ; le bouton garde son icône.
    await importerPoidsWithings();
    res.mesures = [document.getElementById('mes-poids').value, document.getElementById('mes-grasse-pct').value, document.getElementById('mes-muscle-kg').value,
      !!document.querySelector('#btn-import-withings svg')];
    // Un retour qui ne porte pas le « state » de la demande : rien ne part au serveur.
    serveur.connecte = false; etatWithings.connecte = false; majUIWithings();
    reponse = o => ({ url: o.retour + '?code=CODE-PIRATE&state=autre' });
    await connexionWithingsNatif();
    // Refus chez Withings (bon « state », pas de code) ; feuille fermée par la personne.
    reponse = o => ({ url: o.retour + '?error=access_denied&state=' + new URL(o.url).searchParams.get('state') });
    await connexionWithingsNatif();
    reponse = () => ({ annule: true });
    await connexionWithingsNatif();
    res.sansCode = [appels.filter(a => /^connecter/.test(a)), localStorage.getItem(WITHINGS_STATE_LS)];
    // Le serveur refuse (Pro exigé) : pas de fenêtre Pro dans l'app, un mot, et la balance quitte l'écran.
    reponse = o => ({ url: o.retour + '?code=CODE-REFUS&state=' + new URL(o.url).searchParams.get('state') });
    serveur.connecter = { data: null, error: { context: { status: 402, json: async () => ({ erreur: 'La balance Withings fait partie de Pro.', code: 'pro_requis' }) } } };
    await connexionWithingsNatif();
    res.refus = [document.getElementById('pro-modal').classList.contains('show'), vue()];
    // L'administrateur la voit même quand le serveur ne répond pas encore (fonction pas déployée).
    serveur.etat404 = true;
    sessionUtilisateur.admin = true;
    await rafraichirEtatWithings();
    res.admin = vue();
    // Fonction pas encore déployée : on le dit tout de suite, sans passer par la page Withings.
    const avantAdmin = window.__appelsNatifs.length;
    await connexionWithingsNatif();
    res.adminSansServeur = window.__appelsNatifs.slice(avantAdmin).filter(a => a[0] === 'ConnexionWeb').length;
    // Une app sans le module natif : on le dit, rien ne s'ouvre.
    const avant = window.__appelsNatifs.length;
    AppNatif.disponible = nom => nom !== 'ConnexionWeb';
    await connexionWithingsNatif();
    res.sansModule = window.__appelsNatifs.slice(avant).filter(a => a[0] === 'ConnexionWeb').length;
    res.appels = appels;
    return res;
  });
  assert.deepEqual(r.gratuit, [false, false, false], 'compte sans accès : la balance n\'apparaît pas');
  assert.deepEqual(r.autorise, [true, true, false], 'accès ouvert : « Connecter » dans Réglages et dans Mesures');
  assert.equal(r.sansPro, true, 'aucune pastille Pro dans l\'app');
  assert.equal(r.noteSafari, 'none', "l'astuce « Ouvrir dans Safari » reste au web");
  assert.deepEqual([r.suivi, r.empeche], [false, true], 'le lien ne part pas dans Safari');
  assert.deepEqual(r.ouverture, [1, 'https://account.withings.com/oauth2_user/authorize2', true, 'https://boulidjamal-lang.github.io/mon-coach/', 'https://boulidjamal-lang.github.io/mon-coach/', 'Withings', 32]);
  assert.deepEqual(r.relie, [true, true, null, [true, false, true]], 'reliée : le code est parti, le « state » est consommé, Mesures propose l\'import');
  assert.deepEqual(r.mesures, ['79.8', '20.5', '60.1', true]);
  assert.deepEqual(r.sansCode, [['connecter:CODE-APP'], null], 'ni « state » étranger, ni refus, ni feuille fermée n\'envoient de code');
  assert.deepEqual(r.refus, [false, [false, false, false]]);
  assert.deepEqual(r.admin, [true, true, false], "l'administrateur garde la balance sous les yeux");
  assert.equal(r.adminSansServeur, 0, 'pas de page Withings tant que la fonction serveur manque');
  assert.ok(dialogues.some(d => /attend le déploiement de la fonction serveur/.test(d)), dialogues.join(' | '));
  assert.equal(r.sansModule, 0);
  assert.ok(dialogues.some(d => /Balance Withings connectée/.test(d)), dialogues.join(' | '));
  assert.ok(dialogues.some(d => /ignorée/.test(d)));
  assert.ok(dialogues.some(d => /Connexion Withings annulée/.test(d)));
  assert.ok(dialogues.some(d => /n'est pas ouverte sur ce compte/.test(d)));
  assert.ok(dialogues.some(d => /mets-la à jour/.test(d)));
  assert.ok(!dialogues.some(d => /Apple Santé/.test(d)), "plus de renvoi vers Apple Santé à la place de la balance");
}));

test('app iOS : démarrage, barre d\'état, liens externes et partage passent par les modules de l\'iPhone', () => avecAppli({ natif: true }, async ({ page }) => {
  const depart = await appelsNatifs(page);
  assert.ok(depart.some(a => a.m === 'ScreenOrientation' && a.f === 'lock' && a.o.orientation === 'portrait'), 'portrait au démarrage');
  assert.ok(depart.some(a => a.m === 'SplashScreen' && a.f === 'hide'), "l'écran de lancement d'iOS laisse la place");
  await page.evaluate(() => { window.__appelsNatifs.length = 0; choisirTheme('dark'); choisirTheme('light'); });
  assert.deepEqual((await appelsDe(page, 'StatusBar', 'setStyle')).map(a => a.o.style), ['DARK', 'LIGHT']);
  const r = await page.evaluate(async () => {
    window.__appelsNatifs.length = 0;
    window.__reponsesNatives['Filesystem.writeFile'] = o => ({ uri: 'file:///cache/' + o.path });
    const a = document.createElement('a');
    a.href = 'confidentialite.html'; a.target = '_blank'; a.textContent = 'Confidentialité';
    document.body.appendChild(a); a.click(); a.remove();
    const fenetre = window.open('https://world.openfoodfacts.org/', '_blank');
    partageBlob = new Blob(['png'], { type: 'image/png' });
    await partagerImageStats();
    return { fenetre: !!fenetre, installee: estAppInstallee(), retour: urlRetourEmail(), classe: document.documentElement.classList.contains('app-ios') };
  });
  assert.deepEqual(r, { fenetre: true, installee: true, retour: 'https://boulidjamal-lang.github.io/mon-coach/', classe: true });
  const liste = await appelsNatifs(page);
  assert.deepEqual(liste.filter(a => a.m === 'Browser').map(a => a.o.url),
    ['https://boulidjamal-lang.github.io/mon-coach/confidentialite.html?app=ios', 'https://world.openfoodfacts.org/']);
  const ecrit = liste.find(a => a.m === 'Filesystem' && a.f === 'writeFile');
  assert.deepEqual([ecrit.o.path, ecrit.o.directory, ecrit.o.data], ['bilan-askesis.png', 'CACHE', Buffer.from('png').toString('base64')]);
  assert.deepEqual(liste.find(a => a.m === 'Share').o.files, ['file:///cache/bilan-askesis.png']);
}));

test('app iOS : en séance, écran gardé allumé, retour tactile, et rappel de fin de repos programmé puis annulé', () => avecAppli({ natif: true }, async ({ page }) => {
  const debut = await page.evaluate(() => {
    window.__reponsesNatives['LocalNotifications.checkPermissions'] = { display: 'prompt' };
    window.__reponsesNatives['LocalNotifications.requestPermissions'] = { display: 'granted' };
    allerA('seance'); choisirModeSeance('muscu');
    demarrerSeanceLibre();
    ajouterExerciceASession(toutesLesExercices().find(e => e.groupe === 'pectoraux').id);
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    modifierSerieSession(0, 0, 'poids', '60');
    modifierSerieSession(0, 0, 'reps', '10');
    const t0 = Date.now();
    basculerSerieSession(0, 0);
    return { t0, repos: reposCibleExo(0), nom: libelleExercice(trouverExercice(musculationSessionActive.exercices[0].exerciceId)) };
  });
  await page.waitForFunction(() => window.__appelsNatifs.some(a => a[0] === 'LocalNotifications' && a[1] === 'schedule'));
  assert.equal((await appelsDe(page, 'KeepAwake', 'keepAwake')).length, 1);
  assert.ok((await appelsDe(page, 'Haptics', 'impact')).some(a => a.o.style === 'MEDIUM'), 'un petit choc quand la série est cochée');
  // (addListener : toucher un rappel ouvre le bon écran, branché au démarrage.)
  // (Le rappel « Séance en pause », n° 42700, a son propre test.)
  const deRepos = a => a.f !== 'schedule' || a.o.notifications[0].id < 42000;
  assert.deepEqual((await appelsDe(page, 'LocalNotifications')).filter(deRepos).map(a => a.f).filter(f => f !== 'cancel' && f !== 'addListener'), ['checkPermissions', 'requestPermissions', 'schedule']);
  const n = (await appelsDe(page, 'LocalNotifications', 'schedule'))[0].o.notifications[0];
  assert.equal(n.id, 41000);
  assert.equal(n.title, 'Repos terminé');
  assert.equal(n.sound, 'fin-repos.wav');
  assert.ok(n.body.startsWith(debut.nom));
  const fin = new Date(n.schedule.at).getTime() - debut.t0;
  assert.ok(Math.abs(fin - debut.repos * 1000) < 2000, `fin du repos prévue à ${fin} ms`);
  // Repos arrêté : la notification part ; séance finie : l'écran peut s'éteindre.
  await page.evaluate(() => arreterRepos(0, 0));
  await page.waitForFunction(() => window.__appelsNatifs.some(a => a[0] === 'LocalNotifications' && a[1] === 'cancel'));
  assert.deepEqual((await appelsDe(page, 'LocalNotifications', 'cancel')).map(a => a.o).find(o => o.notifications[0].id < 42000), { notifications: [{ id: 41000 }] });
  await page.evaluate(() => terminerSeance());
  await page.waitForTimeout(300);
  assert.equal((await appelsDe(page, 'KeepAwake', 'allowSleep')).length, 1);
}));

test('app iOS : Apple Santé remplit les pas et les pesées, sans jamais écraser une saisie', () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const auj = todayStr(), hier = shiftDate(auj, -1);
    const a = (d, h) => new Date(d + 'T' + h).toISOString();
    window.__reponsesNatives['Health.isAvailable'] = { available: true };
    window.__reponsesNatives['Health.queryAggregated'] = { samples: [{ startDate: a(hier, '00:00:00'), value: 3000 }, { startDate: a(auj, '00:00:00'), value: 12000.4 }] };
    // Pesées et % de masse grasse (HealthKit le donne de 0 à 1).
    window.__reponsesNatives['Health.readSamples'] = o => o.dataType === 'bodyFat'
      ? { samples: [{ startDate: a(auj, '08:00:00'), value: 0.183 }, { startDate: a(hier, '08:00:00'), value: 0.19 }] }
      : { samples: [{ startDate: a(auj, '08:00:00'), value: 80.43 }, { startDate: a(hier, '08:00:00'), value: 81 }] };
    getDay(hier).steps = 5000; getDay(hier).weight = 82; saveData(hier);
    userProfile.mesures = { [hier]: { grassePct: 20.5 } };   // déjà mesuré : gardé
    await activerSante();
    const visible = id => !document.getElementById(id).classList.contains('hidden');
    const lu = { pas: getDay(auj).steps, poids: getDay(auj).weight, mesure: userProfile.mesures[auj].poids, gras: userProfile.mesures[auj].grassePct,
      pasHier: getDay(hier).steps, poidsHier: getDay(hier).weight, grasHier: userProfile.mesures[hier].grassePct, reglage: localStorage.getItem('mc_sante_apple'),
      connecte: visible('sante-active'), aConnecter: visible('sante-inactive') };
    // Santé reliée par une version qui ne lisait pas la masse grasse : l'accès est redemandé une seule fois.
    localStorage.removeItem('mc_sante_gras');
    await lireSante(true); await lireSante(true);
    return lu;
  });
  assert.deepEqual(r, { pas: 12000, poids: 80.4, mesure: 80.4, gras: 18.3, pasHier: 5000, poidsHier: 82, grasHier: 20.5, reglage: '1', connecte: true, aConnecter: false });
  const demandes = await appelsDe(page, 'Health', 'requestAuthorization');
  assert.deepEqual(demandes.map(d => d.o), [{ read: ['steps', 'weight', 'bodyFat'] }, { read: ['steps', 'weight', 'bodyFat'] }]);
  const lectures = (await appelsDe(page, 'Health', 'readSamples')).map(x => x.o);
  assert.deepEqual([...new Set(lectures.map(o => o.dataType))], ['weight', 'bodyFat']);
  assert.ok(lectures.every(o => { const j = (Date.now() - new Date(o.startDate)) / 864e5; return j > 89.9 && j < 91.1 && o.limit === 500; }), JSON.stringify(lectures));
  await page.evaluate(() => desactiverSante());
  assert.equal(await page.evaluate(() => localStorage.getItem('mc_sante_apple')), null);
}));

test("calculs (lot 9) : protéines sur la masse maigre estimée au-delà d'un IMC de 30, plancher jamais sous 1 200 / 1 500 kcal, objectif signalé comme estimé sans âge ni taille, densité des liquides, nombres groupés, horizon de la projection", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const auj = todayStr();
    const cibles = (profil, goal) => { Object.assign(userProfile, profil); const j = getDay(auj); j.goal = goal; j.weight = profil.weight; j.workouts = []; j.steps = 0; return computeTargets(j, auj, { sansSemaine: true }); };
    const obese = cibles({ weight: 120, height: 180, age: 35, gender: 'm' }, 'seche');
    const normal = cibles({ weight: 80, height: 180, age: 30, gender: 'm' }, 'seche');
    const petite = cibles({ weight: 50, height: 160, age: 30, gender: 'f' }, 'seche');
    delete userProfile.age; delete userProfile.height;
    const inconnu = cibles({ weight: 80, gender: 'm' }, 'maintien');
    renderApp();
    const badgeVisible = !document.getElementById('objectif-estime').classList.contains('hidden');
    const complet = cibles({ weight: 80, height: 180, age: 30, gender: 'm' }, 'maintien');
    renderApp();
    const badgeCache = document.getElementById('objectif-estime').classList.contains('hidden');
    return { obese: [obese.protein, obese.protein * 4 + obese.carbs * 4 + obese.fat * 9 - obese.target], normal: normal.protein, petite: [petite.plancher, petite.target, petite.plancherRaison],
      estime: [inconnu.estime, complet.estime, badgeVisible, badgeCache],
      densites: [densiteLiquide("Huile d'olive"), densiteLiquide('Lait demi-écrémé'), densiteLiquide('Miel'), densiteLiquide('Eau')], groupe: nombreFr(1905, 0) };
  });
  assert.ok(r.obese[0] >= 150 && r.obese[0] <= 185, 'protéines sur une masse maigre estimée (~76 kg × 2,2), pas 264 g : ' + r.obese[0]);
  assert.ok(Math.abs(r.obese[1]) <= 2, 'macros cohérentes avec la cible');
  assert.equal(r.normal, 176);
  assert.deepEqual(r.petite, [1200, 1200, 'minimum']);
  assert.deepEqual(r.estime, [true, false, true, true]);
  assert.deepEqual(r.densites, [0.92, 1.03, 1.4, 1]);
  assert.equal(r.groupe, '1 905');
  // Saisie manuelle : 100 ml d'huile à 900 kcal/100 g = 828 kcal, et la quantité reste en ml.
  const h = await page.evaluate(() => {
    ouvrirModal('manual-modal'); uniteCourante = 'ml';
    document.getElementById('man-name').value = "Huile d'olive"; document.getElementById('man-grams').value = 100; document.getElementById('man-kcal100').value = 900;
    document.getElementById('man-p100').value = 0; document.getElementById('man-c100').value = 0; document.getElementById('man-f100').value = 100;
    const n = getDay(currentDate).meals[activeMealId || 'lunch'].length;
    return validerAjoutManuel().then(() => { const it = getDay(currentDate).meals[activeMealId || 'lunch'][n]; return it && [Math.round(it.kcal), it.grams, it.unite]; });
  });
  assert.deepEqual(h, [828, 100, 'ml']);
}));

test("interface (lot 10) : chaque champ a un nom accessible, aucun texte sous 12 px sur Repas, « + » masqué sur Progrès et Profil, séance à faire en tête d'une semaine vide, contraste du texte secondaire, animation d'entrée réduite, page jamais défilable de côté", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(() => {
    const sansNom = [...document.querySelectorAll('input:not([type="hidden"]), select, textarea')].filter(i => !(i.id && document.querySelector(`label[for="${i.id}"]`)) && !i.closest('label') && !i.getAttribute('aria-label') && !i.getAttribute('aria-labelledby')).map(i => i.id || i.name || i.className);
    allerA('repas'); renderApp();
    const petits = [...new Set([...document.querySelectorAll('#ecran-repas *')].filter(el => el.offsetParent && [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(el).fontSize) < 11.9).map(el => el.className + ' ' + getComputedStyle(el).fontSize))];
    const plusRepas = getComputedStyle(document.getElementById('onglet-plus')).visibility;
    allerA('seance'); choisirModeSeance('muscu'); renderApp();
    const ordre = [...document.querySelectorAll('#vitrine-muscu > *')].map(e => e.className.split(' ')[0]);
    const anim = getComputedStyle(document.getElementById('ecran-seance')).animationName;
    const lum = c => { const [r, g, b] = c.match(/\d+(\.\d+)?/g).slice(0, 3).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const probe = document.createElement('span'); probe.style.color = 'var(--text-muted)'; probe.style.background = 'var(--bg)'; document.body.appendChild(probe);
    const cs = getComputedStyle(probe); const [a, b] = [lum(cs.color), lum(cs.backgroundColor)].sort((x, y) => y - x); probe.remove();
    allerA('stats'); const plusStats = [document.getElementById('onglet-plus').disabled, getComputedStyle(document.getElementById('onglet-plus')).visibility];
    allerA('reglages'); const plusProfil = getComputedStyle(document.getElementById('onglet-plus')).visibility;
    return { sansNom, petits, ordre, anim, ratio: Math.round((a + 0.05) / (b + 0.05) * 100) / 100, plusStats, plusProfil, plusRepas, clip: getComputedStyle(document.documentElement).overflowX };
  });
  assert.deepEqual(r.sansNom, []);
  assert.deepEqual(r.petits, []);
  assert.equal(r.ordre[0], 'sdj', 'semaine vide : la séance à faire passe en tête');
  assert.deepEqual([r.plusStats, r.plusProfil, r.plusRepas], [[true, 'hidden'], 'hidden', 'visible']);
  assert.ok(r.ratio >= 5, 'contraste du texte secondaire : ' + r.ratio);
  assert.equal(r.anim, 'none', "animations réduites : l'écran n'est pas animé");
  assert.equal(r.clip, 'clip');
}));

test("garde-fous : l'excès des jours d'avant de la semaine est repris sur les jours qui restent ; une journée trop peu notée ne compte pas ; une séance oubliée s'arrête", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const auj = todayStr(), lundi = lundiDe(auj), hier = shiftDate(auj, -1);
    const base = computeTargets(getDay(auj), auj, { sansSemaine: true }).target;
    const noter = (d, kcal) => { const j = getDay(d); j.meals.lunch = [{ name: 'Test', grams: 100, kcal, p: 0, c: 0, f: 0 }]; saveData(d); };
    const res = { lundi: auj === lundi };
    if (auj !== lundi) {
      noter(hier, Math.round(base * 1.5));   // une journée bien au-dessus
      const t = computeTargets(getDay(auj), auj);
      res.baisse = t.reprise > 0 && t.target === base - t.reprise && t.reprise <= Math.round(base * 0.15 / 10) * 10 + 10;
      noter(hier, Math.round(base * 0.4));   // une journée à peine notée : ignorée
      res.ignoree = computeTargets(getDay(auj), auj).reprise === 0;
    }
    // Séance oubliée : 2 h sans rien toucher, elle s'arrête 10 min après la dernière action.
    const debut = Date.now() - 4 * 3600000;
    musculationSessionActive = { id: 's1', programmeId: null, programmeNom: 'Test', debut, derniereAction: debut + 50 * 60000, exercices: [], notes: '' };
    return res;
  });
  if (!r.lundi) assert.deepEqual({ baisse: r.baisse, ignoree: r.ignoree }, { baisse: true, ignoree: true });
  await page.evaluate(() => { confirmer = () => Promise.resolve(true); return terminerSeance(); });
  const duree = await page.evaluate(() => musculationHistorique[0] && musculationHistorique[0].dureeMin);
  assert.equal(duree, 60);
}));

test('garde-fous de saisie : une valeur hors norme est signalée (on garde ou on corrige), une valeur impossible est refusée', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const vus = []; let reponse = false;
    confirmer = t => { vus.push(t); return Promise.resolve(reponse); };
    informer = t => { vus.push(t); return Promise.resolve(true); };
    const attendre = () => new Promise(f => setTimeout(f, 0));
    const res = {};
    // Aliment de 2 500 kcal : noté tout de suite, retiré si on ne le garde pas.
    const n = getDay(currentDate).meals.lunch.length;
    addItemToMeal('lunch', { name: 'Pizza', grams: 300, kcal: 2500, p: 0, c: 0, f: 0 }, { partager: false });
    res.ajoute = getDay(currentDate).meals.lunch.length === n + 1;
    await attendre();
    res.retire = getDay(currentDate).meals.lunch.length === n;
    // Pesée impossible : refusée, la feuille reste ouverte.
    ouvrirSaisieRapide('poids'); document.getElementById('saisie-rapide-champ').value = '750'; validerSaisieRapide();
    await attendre();
    res.peseeRefusee = !(getDay(todayStr()).weight === 750);
    // 70 000 pas : demandé, gardé si on confirme.
    reponse = true;
    ouvrirSaisieRapide('pas'); document.getElementById('saisie-rapide-champ').value = '70000'; validerSaisieRapide();
    await attendre();
    res.pas = document.getElementById('daily-steps').value === '70000';
    // Série à 1 000 kg : pas cochée si on corrige.
    reponse = false;
    musculationSessionActive = { id: 's1', programmeNom: 'Test', debut: Date.now(), exercices: [{ exerciceId: 'x', nom: 'X', series: [{ poids: 1000, reps: 8, fait: false }] }], notes: '' };
    basculerSerieSession(0, 0);
    await attendre();
    res.serie = musculationSessionActive.exercices[0].series[0].fait === false;
    musculationSessionActive = null;
    // Cardio : 42 km de course en 1 h, c'est demandé.
    res.cardio = !!alerteCardio('course', 60, 42) && !alerteCardio('course', 60, 12);
    res.messages = vus.length;
    return res;
  });
  assert.deepEqual(r, { ajoute: true, retire: true, peseeRefusee: true, pas: true, serie: true, cardio: true, messages: 4 });
}));

test("gourde : une bouteille dessinée image par image ; un défilement rapide fait tanguer l'eau, qui s'apaise ensuite", () => avecAppli({ animations: true }, async ({ page }) => {
  await page.evaluate(() => {
    document.body.style.minHeight = '4000px'; allerA('repas'); renderApp();
    getDay(currentDate).eauMl = 1000; majJaugeEau();
    document.getElementById('bloc-eau').scrollIntoView({ block: 'center' });
  });
  await page.waitForFunction(() => document.getElementById('gourde').dataset.calme === '1', null, { timeout: 4000 });
  // La toile est bien dessinée (pas vide).
  assert.equal(await page.evaluate(() => {
    const c = document.getElementById('gourde-toile'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
    return n > c.width * c.height * 0.2;
  }), true);
  await page.evaluate(() => { const y = window.scrollY; window.scrollTo(0, y + 4); setTimeout(() => window.scrollTo(0, y + 150), 20); });
  await page.waitForFunction(() => document.getElementById('gourde').dataset.calme === '0', null, { timeout: 2000 });
  await page.waitForFunction(() => document.getElementById('gourde').dataset.calme === '1', null, { timeout: 8000 });
}));

test("gourde : l'eau suit le téléphone — penché, le niveau reste à l'horizontale ; peu d'eau, elle se rassemble dans le coin ; secoué, elle clapote ; à plat, à l'envers ou hors de l'écran, rien ne penche", () => avecAppli({ animations: true }, async ({ page }) => {
  // Navigateur (Safari) : aucune demande d'autorisation, donc aucune fenêtre système.
  await page.evaluate(() => {
    window.__demandes = [];
    DeviceOrientationEvent.requestPermission = () => { window.__demandes.push('orientation'); return Promise.resolve('granted'); };
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  assert.deepEqual(await page.evaluate(() => window.__demandes), []);
  await page.evaluate(() => {
    allerA('repas'); renderApp();
    getDay(currentDate).eauMl = 1000; majJaugeEau();
    document.getElementById('bloc-eau').scrollIntoView({ block: 'center' });
  });
  const calme = (v, timeout) => page.waitForFunction(v => document.getElementById('gourde').dataset.calme === v, v, { timeout });
  await page.waitForFunction(() => document.getElementById('gourde').dataset.calme === '1' && capteursGourdeActifs, null, { timeout: 4000 });
  const pencher = (beta, gamma) => page.evaluate(([b, g]) => window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { alpha: 0, beta: b, gamma: g })), [beta, gamma]);
  // La surface près de chaque paroi (la houle et le ménisque comptent peu).
  const surface = () => page.evaluate(() => {
    const p = surfaceGourde(ySurfaceGourde(moteurGourde.part));
    return { gauche: p[2][1], droite: p[GOURDE_N - 2][1], fondDroite: GOURDE_VIDE - p[GOURDE_N][1], cible: moteurGourde.inclCible, pente: moteurGourde.inclTel };
  });
  // Téléphone penché, côté droit plus bas : l'eau reste à l'horizontale, elle monte donc côté droit de la bouteille.
  await pencher(60, 30);
  await calme('0', 2000);
  await calme('1', 6000);
  let r = await surface();
  assert.ok(Math.abs(r.cible + 0.2887) < 0.005, 'pente voulue : ' + r.cible);
  assert.ok(r.gauche - r.droite > 6, 'surface plus haute à droite : ' + JSON.stringify(r));
  // Presque vide : l'eau se rassemble dans le coin bas, sans disparaître.
  await page.evaluate(() => { getDay(currentDate).eauMl = 0; majJaugeEau(); });
  await page.waitForFunction(() => Math.abs(moteurGourde.part - moteurGourde.cible) < 0.002 && Math.abs(moteurGourde.vPart) < 0.001, null, { timeout: 6000 });
  r = await surface();
  assert.ok(r.fondDroite > 4, "de l'eau dans le coin droit : " + JSON.stringify(r));
  // À plat sur la table, ou tenu à l'envers : rien ne penche.
  for (const [beta, gamma] of [[0, 30], [-60, 20]]) {
    await pencher(beta, gamma);
    await page.waitForFunction(() => Math.abs(moteurGourde.inclTel) < 0.01 && Math.abs(moteurGourde.vTel) < 0.002, null, { timeout: 6000 });
    assert.equal(await page.evaluate(() => moteurGourde.inclCible), 0);
  }
  // Une secousse : l'eau clapote, puis s'apaise.
  await page.evaluate(() => { getDay(currentDate).eauMl = 1000; majJaugeEau(); });
  await pencher(60, 0);
  await calme('1', 8000);
  await page.evaluate(() => window.dispatchEvent(new DeviceMotionEvent('devicemotion', {
    acceleration: { x: 9, y: 0, z: 0 }, accelerationIncludingGravity: { x: 9, y: 8.5, z: 4.9 }, rotationRate: { alpha: 0, beta: 0, gamma: 0 }, interval: 16 })));
  await calme('0', 2000);
  assert.equal(await page.evaluate(() => moteurGourde.sensAxes), 1);
  await calme('1', 8000);
  // Hors de l'écran Repas : les capteurs ne sont plus écoutés, la bouteille repart droite.
  await page.evaluate(() => allerA('stats'));
  await page.waitForFunction(() => !capteursGourdeActifs, null, { timeout: 2000 });
  await pencher(60, 30);
  assert.equal(await page.evaluate(() => moteurGourde.inclCible), 0);
}));

test("app iOS : l'accès aux capteurs (pour la gourde) se demande au premier toucher, une seule fois, sans fenêtre ; le reflet des cartes reste fixe", () => avecAppli({ natif: true, animations: true }, async ({ page }) => {
  await page.evaluate(() => {
    window.__demandes = [];
    DeviceOrientationEvent.requestPermission = () => { window.__demandes.push('orientation'); return Promise.resolve('granted'); };
    DeviceMotionEvent.requestPermission = () => { window.__demandes.push('mouvement'); return Promise.resolve('granted'); };
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await page.evaluate(() => document.body.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  assert.deepEqual(await page.evaluate(() => window.__demandes), ['orientation', 'mouvement']);
  const reflet = () => page.evaluate(() => document.documentElement.style.getPropertyValue('--lx'));
  const avant = await reflet();
  await page.evaluate(() => window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { alpha: 0, beta: 40, gamma: 30 })));
  await page.waitForTimeout(400);
  assert.equal(await reflet(), avant);
}));

test("app iOS : le scanner de l'app (macro, mise au point rapide) remplace la caméra du navigateur ; l'ancien module reste en secours", () => avecAppli({ natif: true }, async ({ page }) => {
  await page.evaluate(() => {
    window.__reponsesNatives['Scanner.scanner'] = { code: '3017620422003' };
    chercherProduitOFFParCode = async code => { window.__codeCherche = code; };
    ouvrirBarcode('lunch');
  });
  await page.waitForFunction(() => window.__codeCherche);
  const r = await page.evaluate(() => ({ code: window.__codeCherche, champ: document.getElementById('manual-barcode-input').value,
    lecteur: getComputedStyle(document.getElementById('reader')).display, fenetre: document.getElementById('barcode-modal').classList.contains('show') }));
  assert.deepEqual(r, { code: '3017620422003', champ: '3017620422003', lecteur: 'none', fenetre: true });
  assert.deepEqual((await appelsDe(page, 'Scanner', 'scanner'))[0].o, { consigne: 'Vise le code-barres du produit' });
  assert.equal((await appelsDe(page, 'CapacitorBarcodeScanner', 'scanBarcode')).length, 0);
  // Fermé sans code : rien ; caméra refusée ; pas de caméra (dit, jamais silencieux).
  const essai = reponse => page.evaluate(async rep => {
    const dits = [];
    window.__codeCherche = null;
    informer = t => { dits.push(t); return Promise.resolve(true); };
    window.__reponsesNatives['Scanner.scanner'] = rep.erreur ? () => { throw Object.assign(new Error(rep.erreur[1]), { code: rep.erreur[0] }); } : rep;
    await scannerNatif();
    return { dits, cherche: window.__codeCherche };
  }, reponse);
  assert.deepEqual(await essai({ annule: true }), { dits: [], cherche: null });
  assert.match((await essai({ erreur: ['refus', 'Appareil photo refusé'] })).dits[0], /refusé à Askēsis : autorise-le dans Réglages › Askēsis › Appareil photo/);
  assert.deepEqual((await essai({ erreur: ['indisponible', "Pas d'appareil photo"] })).dits, ["Le scanner n'a pas pu s'ouvrir. Tape le code-barres à la main en attendant."]);
  // Une version de l'app sans ce module : l'ancien scanner, avec tous les réglages qu'il exige.
  await page.evaluate(() => {
    window.__reponsesNatives['Scanner.scanner'] = () => { throw Object.assign(new Error('"Scanner" plugin is not implemented on ios'), { code: 'UNIMPLEMENTED' }); };
    window.__reponsesNatives['CapacitorBarcodeScanner.scanBarcode'] = { ScanResult: '5449000000996', format: 9 };
    window.__codeCherche = null;
    scannerNatif();
  });
  await page.waitForFunction(() => window.__codeCherche === '5449000000996');
  assert.deepEqual((await appelsDe(page, 'CapacitorBarcodeScanner', 'scanBarcode'))[0].o,
    { hint: 17, scanInstructions: 'Vise le code-barres du produit', scanButton: false, scanText: ' ', cameraDirection: 1, scanOrientation: 1 });
  // Ses refus : fermé (rien), caméra refusée, autre erreur (dite, avec son code).
  const messages = [];
  for (const [codeErreur, message] of [['OS-PLUG-BARC-0006', 'Couldn’t scan because the process was cancelled.'],
    ['OS-PLUG-BARC-0007', 'Couldn’t scan because camera access wasn’t provided.'], ['OS-PLUG-BARC-0008', 'Scanning parameters are invalid.']]) {
    messages.push(await page.evaluate(async ([c, m]) => {
      const dits = [];
      informer = t => { dits.push(t); return Promise.resolve(true); };
      window.__reponsesNatives['CapacitorBarcodeScanner.scanBarcode'] = () => { throw Object.assign(new Error(m), { code: c }); };
      await scannerNatif();
      return dits;
    }, [codeErreur, message]));
  }
  assert.deepEqual(messages[0], []);
  assert.match(messages[1][0], /refusé à Askēsis : autorise-le dans Réglages › Askēsis › Appareil photo/);
  assert.match(messages[2][0], /^Le scanner n'a pas pu s'ouvrir\. .*\(OS-PLUG-BARC-0008\)$/);
}));

test('compte : accord avant l\'IA (un refus n\'envoie rien), suppression du compte, signaler et bloquer un gymbro', () => avecAppli({}, async ({ page }) => {
  const ia = await page.evaluate(async () => {
    let requetes = 0;
    const f = window.fetch;
    window.fetch = (...a) => { requetes++; return f(...a); };
    confirmer = () => Promise.resolve(false);
    let refus = null;
    try { await geminiGenerate([{ text: 'Bonjour' }], 'texte'); } catch (e) { refus = e.message; }
    confirmer = () => Promise.resolve(true);
    const accord = await accordIA();
    const texte = document.getElementById('accord-ia-etat').textContent;
    retirerAccordIA();
    window.fetch = f;
    return { refus, requetes, accord, texte, retire: !('accordIA' in userProfile), vide: document.getElementById('accord-ia-etat').textContent };
  });
  assert.match(ia.refus, /rien n'a été envoyé/);
  assert.equal(ia.requetes, 0);
  assert.equal(ia.accord, true);
  assert.match(ia.texte, /Partage avec l'IA \(Gemini\) accepté le/);
  assert.deepEqual([ia.retire, ia.vide], [true, '']);

  const sup = await page.evaluate(async () => {
    const trace = [];
    sessionUtilisateur = { id: 'u-1', email: 'moi@test.fr' };
    supa = {
      storage: { from: b => ({ list: async d => { trace.push(['list', b, d]); return { data: [{ name: '2026-10-01_a.jpg' }] }; },
        remove: async c => { trace.push(['remove', c]); return { error: null }; } }) },
      rpc: async n => { trace.push(['rpc', n]); return { error: null }; },
      auth: { signOut: async () => { trace.push(['signOut']); return {}; } }
    };
    getDay(todayStr()).steps = 4321; saveData(todayStr());
    await supprimerMonCompte();
    supa = null;
    return { trace, local: localStorage.getItem(STORAGE_KEY) };
  });
  assert.deepEqual(sup.trace, [['list', 'photos-progression', 'u-1'], ['remove', ['u-1/2026-10-01_a.jpg']], ['rpc', 'supprimer_mon_compte'], ['signOut']]);
  assert.equal(sup.local, null);

  const gb = await page.evaluate(async () => {
    const rpc = [];
    sessionUtilisateur = { id: 'u-1' };
    supa = { rpc: async (n, a) => { rpc.push([n, a]); return { data: [], error: null }; } };
    gymbroLiensActifs = [];
    await comparerGymbro('bob');
    const boutons = [...document.querySelectorAll('#gymbro-comparaison .gb-moderation button')].map(b => b.textContent);
    const signal = signalerGymbro('bob');
    const titre = document.getElementById('titre-signaler').textContent;
    document.querySelector('#modal-signaler [onclick="choisirMotifSignalement(\'Pub ou spam\')"]').click();
    await signal;
    await bloquerGymbro('bob');
    supa = null;
    return { boutons, titre, rpc: rpc.filter(([n]) => /signaler|bloquer/.test(n)) };
  });
  assert.deepEqual(gb.boutons, ['Signaler', 'Bloquer']);
  assert.equal(gb.titre, 'Signaler @bob');
  assert.deepEqual(gb.rpc, [['gymbro_signaler', { p_pseudo: 'bob', p_motif: 'Pub ou spam' }], ['gymbro_bloquer', { p_pseudo: 'bob' }]]);
}));

test('app iOS, Pro en vente : Pro se paie via Apple (prix d\'Apple, achat relié au compte puis vérifié par le serveur)', () => avecAppli({ natif: true }, async ({ page }) => {
  await page.evaluate(() => {
    PRO_EN_VENTE_APP = true;
    PRO_APPLE.an = 'askesis.pro.an'; PRO_APPLE.mois = 'askesis.pro.mois';
    window.__reponsesNatives['NativePurchases.getProducts'] = { products: [
      { identifier: 'askesis.pro.an', priceString: '29,99 €' }, { identifier: 'askesis.pro.mois', priceString: '3,99 €' }] };
    window.__reponsesNatives['NativePurchases.purchaseProduct'] = { transactionId: '1000' };
    const fin = new Date(Date.now() + 14 * 86400e3).toISOString();
    window.__invocations = [];
    let abonnement = null;
    sessionUtilisateur = { id: '6f1c2b8e-0000-4000-8000-000000000001', email: 'moi@test.fr' };
    supa = {
      functions: { invoke: async (nom, o) => {
        window.__invocations.push([nom, o && o.body]);
        if (nom === 'achats-apple') abonnement = { formule: 'an', statut: 'essai', fin };
        return { data: { pro: true }, error: null };
      } },
      from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: abonnement, error: null }) }) }) })
    };
    ouvrirPro();
  });
  await page.waitForFunction(() => produitsApple && document.querySelector('.pro-formule span').textContent.includes('29,99'));
  const fenetre = await page.evaluate(() => ({ prix: [...document.querySelectorAll('.pro-formule span')].map(s => s.textContent),
    pied: document.getElementById('pro-pied').textContent, restaurer: document.querySelector('.pro-actualiser').textContent,
    cgv: getComputedStyle(document.querySelector('#pro-contenu .pro-accord')).display, bouton: document.getElementById('pro-essai').disabled,
    balance: document.getElementById('pro-contenu').textContent.includes('Withings') }));
  assert.deepEqual(fenetre.prix, ['29,99 € / an', '3,99 € / mois']);
  assert.match(fenetre.pied, /14 jours gratuits, puis 29,99 € \/ an.*Réglages › ton nom › Abonnements.*Conditions d'utilisation · Confidentialité/);
  assert.deepEqual([fenetre.restaurer, fenetre.cgv, fenetre.bouton, fenetre.balance], ['Restaurer mes achats', 'none', false, false]);
  await page.click('#pro-essai');
  await page.waitForFunction(() => estPro());
  const achat = (await appelsDe(page, 'NativePurchases', 'purchaseProduct'))[0].o;
  assert.deepEqual(achat, { productIdentifier: 'askesis.pro.an', productType: 'subs', appAccountToken: '6f1c2b8e-0000-4000-8000-000000000001' });
  assert.deepEqual(await page.evaluate(() => window.__invocations[0]), ['achats-apple', { transactionId: '1000' }]);
  await page.evaluate(() => { supa = null; });
}));

test("app iOS : ni vidéo SmartWorkout, ni GIF ExerciseDB, ni image wger ; les autres images gardent leur source", () => avecAppli({ natif: true }, async ({ page }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; });   // règle hors bêta : sans les vidéos SmartWorkout
  const requetes = [];
  page.on('request', r => requetes.push(r.url()));
  const r = await page.evaluate(async () => {
    const fiche = id => {
      afficherFicheExerciceBiblio(id);
      choisirOngletFiche('technique');
      const z = document.querySelector('.fiche-onglet[data-onglet="technique"]');
      const res = { videos: z.querySelectorAll('video').length, img: (z.querySelector('.fiche-exo-image img') || {}).src || null,
        schema: !!z.querySelector('.schema-repli'), source: [...z.querySelectorAll('.fiche-exo-note-source')].map(p => p.textContent.trim()),
        sw: /smartworkout/i.test(z.innerHTML), corps: [...z.querySelectorAll('.corps-exo figcaption')].map(f => f.textContent) };
      fermerModal('fiche-exercice-modal');
      return res;
    };
    const res = {
      swSeul: fiche('sw-crunch-avec-ramene-de-genoux'),
      swEtImage: fiche('e130'),
      gif: fiche('e96'),
      wger: fiche('e168'),
      vignette: medaillonExercice(trouverExercice('sw-crunch-avec-ramene-de-genoux'), true),
      lienSW: videoExercice({ id: 'x', video: 'https://api.smartworkout.app/asset/video/1e4902a0-05fc-4ab0-8fcd-5e745eb096af.mp4' }),
      autreVideo: videoExercice({ id: 'y', video: 'https://exemple.fr/demo.mp4', videoPoster: 'https://api.smartworkout.app/asset/image/4e939dab' })
    };
    agrandirVideoExercice('sw-crunch-avec-ramene-de-genoux');
    res.agrandi = document.getElementById('video-zoom-media').innerHTML;
    fermerVideoExercice();
    prechargerVideosExercices(['sw-crunch-avec-ramene-de-genoux', 'e130']);
    ouvrirBibliotheque();
    await new Promise(ok => setTimeout(ok, 900));
    res.listeSW = /smartworkout|miniatures/.test(document.getElementById('picker-liste-exercices').innerHTML);
    return res;
  });
  assert.deepEqual(r.swSeul, { videos: 0, img: null, schema: true, source: ['En vif, le muscle travaillé.'], sw: false, corps: ['Face', 'Dos'] });
  assert.equal(r.swEtImage.videos, 0);
  assert.match(r.swEtImage.img, /RepDB/);
  assert.deepEqual(r.swEtImage.source, ['Image : RepDB']);
  assert.deepEqual([r.gif.img, r.gif.schema, r.wger.img, r.wger.schema], [null, true, null, true]);
  // La vignette : ni vidéo, ni image tierce.
  assert.doesNotMatch(r.vignette, /miniatures|smartworkout|<video/);
  assert.doesNotMatch(r.agrandi, /video|smartworkout/i);
  assert.match(r.agrandi, /schema-repli/);
  assert.equal(r.lienSW, null);
  assert.deepEqual(r.autreVideo, { video: 'https://exemple.fr/demo.mp4', poster: null, page: 'https://exemple.fr/demo.mp4' });
  assert.equal(r.listeSW, false);
  assert.deepEqual(requetes.filter(u => /smartworkout|exercisedb|wger|miniatures/i.test(u)), []);
}));

test("site : comme l'app, ni vidéo SmartWorkout ni GIF ExerciseDB (schéma des muscles à la place) ; chaque image d'exercice cite sa source", () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; });   // règle hors bêta : sans les vidéos SmartWorkout
  const r = await page.evaluate(() => {
    const fiche = id => {
      afficherFicheExerciceBiblio(id);
      choisirOngletFiche('technique');
      const z = document.querySelector('.fiche-onglet[data-onglet="technique"]');
      const res = { video: !!z.querySelector('.fiche-exo-video'), source: [...z.querySelectorAll('.fiche-exo-note-source')].map(p => p.textContent.trim()) };
      fermerModal('fiche-exercice-modal');
      return res;
    };
    return { sw: fiche('sw-crunch-avec-ramene-de-genoux'), repdb: fiche('e1'), illustration: fiche('e336'), photo: fiche('e1001'), gif: fiche('e96'),
      vignette: medaillonExercice(trouverExercice('sw-crunch-avec-ramene-de-genoux'), true) };
  });
  assert.equal(r.sw.video, false); assert.match(r.sw.source.join(' '), /^En vif, le muscle/);
  assert.deepEqual(r.repdb, { video: false, source: ['Image : RepDB'] });
  assert.deepEqual(r.illustration, { video: false, source: ['Illustration : Everkinetic, adaptée par Bryl Lim (CC BY-SA 4.0)'] });
  assert.deepEqual(r.photo, { video: false, source: ['Image : RepDB'] });
  assert.equal(r.gif.video, false); assert.match(r.gif.source.join(' '), /^En vif, le muscle/);
  assert.doesNotMatch(r.vignette, /miniatures|smartworkout/);
}));

test("app iOS, Pro pas encore en vente : rien n'est verrouillé ni ne parle de Pro, seuls les essais d'IA restent comptés", () => avecAppli({ natif: true }, async ({ page }) => {
  await installerFauxPro(page, null);
  const lire = () => page.evaluate(async () => {
    await chargerAbonnementPro();
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    const res = { verrous: document.documentElement.classList.contains('verrous-pro'), acces: accesPro(), ajustement: ajustementActif(),
      ligne: !document.getElementById('ligne-pro').classList.contains('hidden') };
    ouvrirPhotosProgression();
    res.photos = document.getElementById('photos-modal').classList.contains('show');
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    return res;
  });
  assert.deepEqual(await lire(), { verrous: false, acces: true, ajustement: true, ligne: false, photos: true });
  // Essais d'IA du mois épuisés : un message, sans fenêtre Pro ni mention de Pro.
  const ia = await page.evaluate(async () => {
    iaServeur = { pret: true, pro: false, restant: 1 };
    window.__pro.ia.push(() => ({ data: null, error: { context: { status: 402, json: async () => ({ code: 'pro_requis', restant: 0, erreur: 'Tes 3 essais IA du mois sont utilisés. Passe à Pro pour continuer.' }) } } }));
    let message = '';
    try { await geminiParServeur([{ text: 'x' }], 'texte'); } catch (e) { message = e.message; }
    return { message, fenetrePro: document.getElementById('pro-modal').classList.contains('show'),
      puces: [...document.querySelectorAll('.puce-ia')].map(p => p.textContent).filter(Boolean) };
  });
  assert.equal(ia.message, 'Tes 3 essais IA du mois sont utilisés : ils reviennent le mois prochain.');
  assert.equal(ia.fenetrePro, false);
  assert.ok(ia.puces.length && ia.puces.every(t => t === 'Essais IA du mois utilisés'), ia.puces.join(' | '));
  // Le jour où Pro est mis en vente dans l'app : les verrous reviennent pour un compte gratuit.
  await page.evaluate(() => { PRO_EN_VENTE_APP = true; });
  const enVente = await lire();
  assert.deepEqual([enVente.verrous, enVente.acces, enVente.ligne], [true, false, true]);
}));

test("app iOS, Pro en vente : offres d'Apple introuvables (réseau, produits pas encore validés) : « Réessayer », jamais de paiement externe", () => avecAppli({ natif: true }, async ({ page }) => {
  const lire = () => page.evaluate(() => ({ bouton: document.getElementById('pro-essai').textContent, actif: !document.getElementById('pro-essai').disabled,
    pied: document.getElementById('pro-pied').textContent.trim(), externe: /stripe|carte bancaire|site web/i.test(document.getElementById('pro-contenu').textContent) }));
  await page.evaluate(() => {
    PRO_EN_VENTE_APP = true;
    sessionUtilisateur = { id: '6f1c2b8e-0000-4000-8000-000000000001', email: 'moi@test.fr' };
    delete window.__reponsesNatives['NativePurchases.getProducts'];
    ouvrirPro();
  });
  await page.waitForFunction(() => produitsAppleEtat === 'erreur');
  const avant = await lire();
  assert.deepEqual([avant.bouton, avant.actif, avant.externe], ['Réessayer', true, false]);
  assert.match(avant.pied, /^Les offres d'Apple ne se chargent pas\. Vérifie ta connexion, puis réessaie\./);
  assert.deepEqual(await page.evaluate(() => PRO_APPLE), { an: 'askesis.pro.an', mois: 'askesis.pro.mois' });
  await page.evaluate(() => {
    window.__reponsesNatives['NativePurchases.getProducts'] = { products: [
      { identifier: 'askesis.pro.an', priceString: '29,99 €' }, { identifier: 'askesis.pro.mois', priceString: '3,99 €' }] };
  });
  await page.click('#pro-essai');
  await page.waitForFunction(() => !!produitsApple);
  const apres = await lire();
  assert.deepEqual([apres.bouton, apres.actif, apres.externe], ['Essayer 14 jours gratuitement', true, false]);
  assert.equal((await appelsDe(page, 'NativePurchases', 'purchaseProduct')).length, 0, "réessayer ne lance pas d'achat");
}));

test("app iOS : les pages légales s'ouvrent dans leur version iPhone, les autres liens tels quels", () => avecAppli({ natif: true }, async ({ page }) => {
  const URL_SITE = await page.evaluate(() => URL_SITE_WEB);
  await page.evaluate(() => {
    ouvrirLienExterne('cgv.html');
    ouvrirLienExterne('confidentialite.html');
    ouvrirLienExterne('https://exemple.fr/cgv.html');
  });
  const urls = (await appelsDe(page, 'Browser', 'open')).map(a => a.o.url);
  assert.deepEqual(urls, [URL_SITE + 'cgv.html?app=ios', URL_SITE + 'confidentialite.html?app=ios', 'https://exemple.fr/cgv.html']);
}));

/* ---------------- Gymbro en direct et séance à deux ---------------- */
test('Gymbro en direct : anneau vert, « En ce moment » dans le fil, sa séance série par série, encouragement', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const tous = toutesLesExercices();
    const id = nom => tous.find(e => e.nom === nom).id;
    const appels = [];
    const reponse = data => ({ then: (ok, ko) => Promise.resolve({ data, error: null }).then(ok, ko) });
    let direct = [{ pseudo: 'karim', maj: new Date().toISOString(), donnees: { v: 1, nom: 'Push', debut: Date.now() - 26 * 60000, repos: Date.now() - 48000, rc: 120,
      ex: [{ id: id('Développé couché avec barre'), nom: 'Développé couché avec barre', n: 3, s: [[80, 8, 0], [80, 8, 0], [82.5, 6, 1]] },
        { id: id('Développé incliné avec haltères'), nom: 'Incliné', n: 3, s: [[28, 10, 0], null, null] },
        { id: 'inconnu', nom: '<img src=x onerror=alert(1)>', n: 2, s: [null, null] }] } }];
    supa = {
      rpc: (nom, args) => {
        appels.push([nom, args]);
        if (nom === 'gymbro_mes_liens') return reponse([{ pseudo: 'ines', sens: 'envoyee', statut: 'acceptee' }, { pseudo: 'karim', sens: 'recue', statut: 'acceptee' }]);
        if (nom === 'gymbro_direct') return reponse({ direct, duos: [] });
        if (nom === 'gymbro_encourager') return reponse(true);
        return reponse([]);
      },
      from: () => ({ select: () => reponse(null) })
    };
    sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' };
    monPseudo = { pseudo: 'jamal', partage_seances: true };
    await chargerLiensGymbro();
    await chargerDirect(true);
    allerA('seance');
    const res = {};
    const textes = sel => [...document.querySelectorAll(sel)].map(x => x.textContent.replace(/\s+/g, ' ').trim());
    res.rangee = textes('#gymbros-rangee .gst small');
    res.sous = textes('#gymbros-rangee .gst em');
    res.anneau = document.querySelectorAll('#gymbros-rangee .gav--direct').length;
    ouvrirGymbro('fil');
    await new Promise(ok => setTimeout(ok, 80));
    res.sections = textes('#fil-gymbros .gb-sec');
    res.maintenant = textes('#fil-gymbros .direct-maintenant > *');
    res.stats = textes('#fil-gymbros .direct-carte .fil-stats > div');
    document.querySelector('#fil-gymbros .direct-carte .gcomp').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.etats = [...document.querySelectorAll('#gymbro-comparaison .direct-ex')].map(x => x.className.replace('direct-ex direct-ex--', ''));
    res.chips = textes('#gymbro-comparaison .direct-ex--fait .direct-chip');
    res.repos = textes('#gymbro-comparaison .direct-repos');
    res.injection = !!document.querySelector('#gymbro-comparaison img[src="x"]');
    res.inconnu = textes('#gymbro-comparaison .direct-ex--avenir b');
    document.querySelector('#gymbro-comparaison .direct-encourager').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.encourage = appels.find(a => a[0] === 'gymbro_encourager');
    res.bouton = document.querySelector('#gymbro-comparaison .direct-encourager').textContent.trim();
    res.grise = document.querySelector('#gymbro-comparaison .direct-encourager').disabled;
    // Karim a fini (ou coupé le partage) : plus rien en direct.
    direct = [];
    await chargerDirect(true);
    res.apres = document.querySelector('#gymbro-comparaison .gvide b').textContent;
    retourRechercheGymbro();
    res.sectionsApres = textes('#fil-gymbros .gb-sec');
    res.anneauApres = document.querySelectorAll('#gymbros-rangee .gav--direct').length;
    return res;
  });
  assert.deepEqual(r.rangee, ['Ajouter', '@karim', '@ines'], "en séance : en tête de la rangée");
  assert.equal(r.sous[0], 'En séance');
  assert.equal(r.anneau, 1);
  assert.deepEqual(r.sections, ['En ce moment']);
  assert.equal(r.maintenant[1], 'Exercice 2 sur 3');
  assert.equal(r.maintenant[2], 'Développé incliné avec haltères');
  assert.match(r.maintenant[3], /^Série 2 sur 3 · au repos depuis 0:4\d$/);
  assert.deepEqual(r.stats, ['4 séries', '2 055 kg', '🏆 1 record']);
  assert.deepEqual(r.etats, ['fait', 'encours', 'avenir']);
  assert.deepEqual(r.chips, ['80kg×8', '80kg×8', '82,5kg×6 🏆']);
  assert.match(r.repos[0], /^Au repos depuis 0:4\d$/);
  assert.ok(!r.injection, "le nom d'exercice venu d'un autre compte est échappé");
  assert.deepEqual(r.inconnu, ['<img src=x onerror=alert(1)>']);
  assert.deepEqual(r.encourage, ['gymbro_encourager', { p_pseudo: 'karim' }]);
  assert.equal(r.bouton, '💪 Envoyé');
  assert.ok(r.grise, 'un 💪 par minute');
  assert.equal(r.apres, 'Plus en séance');
  assert.deepEqual(r.sectionsApres, []);
  assert.equal(r.anneauApres, 0);
}));

test('Ma séance en direct : envoyée à chaque série (jamais les notes), 💪 reçus, effacée si on coupe le partage ou si on abandonne', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const appels = [];
    let recus = [];
    const reponse = data => ({ then: (ok, ko) => Promise.resolve({ data, error: null }).then(ok, ko) });
    supa = {
      rpc: (nom, args) => {
        appels.push([nom, JSON.parse(JSON.stringify(args || null))]);
        if (nom === 'gymbro_mes_liens') return reponse([{ pseudo: 'karim', sens: 'envoyee', statut: 'acceptee' }]);
        if (nom === 'gymbro_direct') return reponse({ direct: [], duos: [] });
        if (nom === 'direct_publier') return reponse(recus);
        return reponse(null);
      },
      from: () => ({ select: () => reponse(null) })
    };
    sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' };
    monPseudo = { pseudo: 'jamal', partage_seances: true };
    await chargerLiensGymbro();
    await chargerDirect(true);
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    musculationProgrammes = [{ id: 'p1', nom: 'Push', exercices: [{ exerciceId: exo.id, series: [{ poids: 60, reps: 8 }, { poids: 60, reps: 8 }] }] }];
    await demarrerSeance('p1');
    musculationSessionActive.notes = 'note secrète';
    basculerSerieSession(0, 0);
    await new Promise(ok => setTimeout(ok, 1500));
    const pub = appels.filter(a => a[0] === 'direct_publier');
    const res = { envoi: pub[pub.length - 1] && pub[pub.length - 1][1] };
    // Un 💪 de Karim revient avec l'envoi suivant.
    recus = [{ pseudo: 'karim', cree_le: new Date().toISOString() }];
    basculerSerieSession(0, 1);
    await new Promise(ok => setTimeout(ok, 1500));
    res.fete = document.getElementById('celebration').textContent;
    // Partage coupé en pleine séance : ce qui était visible disparaît.
    basculerPartageDirect(false);
    await new Promise(ok => setTimeout(ok, 80));
    res.efface = appels.filter(a => a[0] === 'direct_terminer').length;
    res.envoisCoupe = appels.filter(a => a[0] === 'direct_publier').length;
    basculerSerieSession(0, 1);
    await new Promise(ok => setTimeout(ok, 1500));
    res.envoisApres = appels.filter(a => a[0] === 'direct_publier').length;
    basculerPartageDirect(true);
    await new Promise(ok => setTimeout(ok, 80));
    await abandonnerSeance();
    await new Promise(ok => setTimeout(ok, 80));
    res.effaceAbandon = appels.filter(a => a[0] === 'direct_terminer').length;
    return res;
  });
  assert.deepEqual(r.envoi.p_donnees.ex[0].s, [[60, 8, 0], null]);
  assert.equal(r.envoi.p_donnees.nom, 'Push');
  assert.equal(r.envoi.p_duo, null);
  assert.ok(!JSON.stringify(r.envoi).includes('secrète'), 'les notes ne partent jamais');
  assert.match(r.fete, /@karim t’encourage 💪/);
  assert.equal(r.efface, 1);
  assert.equal(r.envoisApres, r.envoisCoupe, 'plus rien ne part une fois le partage coupé');
  assert.equal(r.effaceAbandon, 2);
}));

test("Séance à deux, côté hôte : invitation sans mes charges, il rejoint, sa ligne sous l'exercice, son record annoncé, on se quitte", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const appels = [];
    const reponse = data => ({ then: (ok, ko) => Promise.resolve({ data, error: null }).then(ok, ko) });
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    let etat = { direct: [], duos: [] };
    supa = {
      rpc: (nom, args) => {
        appels.push([nom, JSON.parse(JSON.stringify(args || null))]);
        if (nom === 'gymbro_mes_liens') return reponse([{ pseudo: 'karim', sens: 'envoyee', statut: 'acceptee' }]);
        if (nom === 'gymbro_direct') return reponse(etat);
        if (nom === 'duo_inviter') return reponse('d-1');
        if (nom === 'direct_publier') return reponse([]);
        return reponse(null);
      },
      from: () => ({ select: () => reponse(null) })
    };
    sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' };
    monPseudo = { pseudo: 'jamal', partage_seances: true };
    await chargerLiensGymbro();
    await chargerDirect(true);
    musculationProgrammes = [{ id: 'p1', nom: 'Push', exercices: [{ exerciceId: exo.id, series: [{ poids: 60, reps: 8 }, { poids: 60, reps: 8 }, { poids: 60, reps: 8 }] }] }];
    await demarrerSeance('p1');
    const res = {};
    res.bouton = document.querySelector('#session-duo .duo-bouton b').textContent;
    document.querySelector('#session-duo .duo-bouton').click();
    res.liste = [...document.querySelectorAll('#duo-inviter-liste .duo-ami b')].map(b => b.textContent);
    document.querySelector('#duo-inviter-liste .gbtn').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.invitation = appels.find(a => a[0] === 'duo_inviter');
    res.attente = document.querySelector('#session-duo .duo-t b').textContent;
    // Karim accepte et commence : une série faite au développé couché.
    etat = { duos: [{ id: 'd-1', pseudo: 'karim', statut: 'acceptee', hote: true, cree_le: new Date().toISOString() }],
      direct: [{ pseudo: 'karim', maj: new Date().toISOString(), donnees: { v: 1, nom: 'Push', debut: Date.now(), ex: [{ id: exo.id, nom: 'x', n: 3, s: [[80, 8, 0], null, null] }] } }] };
    await chargerDirect(true);
    res.rejoint = document.getElementById('celebration').textContent;
    res.avec = document.querySelector('#session-duo .duo-t b').textContent;
    const ligne = () => [...document.querySelectorAll('#session-exercices-container .duo-ligne .direct-chip, #session-exercices-container .duo-ligne .duo-etat')].map(x => x.textContent.trim());
    res.ligne = ligne();
    // Il bat son record.
    etat.direct[0].donnees.ex[0].s = [[80, 8, 0], [85, 6, 1], null];
    await chargerDirect(true);
    res.record = document.getElementById('celebration').textContent;
    res.ligne2 = ligne();
    // Mes séries partent avec le duo.
    basculerSerieSession(0, 0);
    await new Promise(ok => setTimeout(ok, 1500));
    const pub = appels.filter(a => a[0] === 'direct_publier');
    res.duoPublie = pub.length ? pub[pub.length - 1][1].p_duo : null;
    await menuDuo();
    await new Promise(ok => setTimeout(ok, 50));
    res.quitte = appels.find(a => a[0] === 'duo_quitter');
    res.apres = document.querySelector('#session-duo .duo-bouton b').textContent;
    res.lignes = document.querySelectorAll('#session-exercices-container .duo-ligne').length;
    return res;
  });
  assert.equal(r.bouton, "S'entraîner avec un gymbro");
  assert.deepEqual(r.liste, ['@karim']);
  assert.equal(r.invitation[1].p_pseudo, 'karim');
  assert.deepEqual(r.invitation[1].p_programme.ex.map(e => e.n), [3]);
  assert.ok(!JSON.stringify(r.invitation[1]).includes('poids'), 'mes charges ne partent pas');
  assert.equal(r.attente, 'Invitation envoyée à @karim');
  assert.match(r.rejoint, /@karim te rejoint/);
  assert.equal(r.avec, 'Avec @karim');
  assert.deepEqual(r.ligne, ['80kg×8', 'En cours']);
  assert.match(r.record, /@karim : record battu 🏆.*85 kg × 6/);
  assert.deepEqual(r.ligne2, ['80kg×8', '85kg×6 🏆', 'En cours']);
  assert.equal(r.duoPublie, 'd-1');
  assert.deepEqual(r.quitte, ['duo_quitter', { p_id: 'd-1' }]);
  assert.equal(r.apres, "S'entraîner avec un gymbro");
  assert.equal(r.lignes, 0);
}));

test("Séance à deux, côté invité : l'invitation sur n'importe quel écran, il rejoint avec ses propres charges", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const appels = [];
    const reponse = data => ({ then: (ok, ko) => Promise.resolve({ data, error: null }).then(ok, ko) });
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    const programme = { nom: 'Push', debut: Date.now() - 3 * 60000, ex: [{ id: exo.id, nom: 'Développé couché avec barre', n: 3 }, { id: 'perso-x', nom: 'Mon exo maison', n: 2 }] };
    supa = {
      rpc: (nom, args) => {
        appels.push([nom, JSON.parse(JSON.stringify(args || null))]);
        if (nom === 'gymbro_mes_liens') return reponse([{ pseudo: 'jamal', sens: 'recue', statut: 'acceptee' }]);
        if (nom === 'gymbro_direct') return reponse({ direct: [], duos: [{ id: 'd-9', pseudo: 'jamal', statut: 'attente', hote: false, programme, cree_le: new Date().toISOString() }] });
        if (nom === 'duo_repondre') return reponse(args.p_accepter ? programme : null);
        return reponse([]);
      },
      from: () => ({ select: () => reponse(null) })
    };
    sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' };
    monPseudo = { pseudo: 'karim', partage_seances: true };
    // Ma dernière fois au développé couché : 70 kg.
    musculationHistorique.unshift({ id: 'h1', date: decalerJours(todayStr(), -3), programmeNom: 'Haut', exercices: [{ exerciceId: exo.id,
      series: [{ poids: 70, reps: 8, fait: true }, { poids: 70, reps: 7, fait: true }, { poids: 70, reps: 6, fait: true }, { poids: 65, reps: 8, fait: true }] }] });
    allerA('repas');
    await chargerLiensGymbro();
    await chargerDirect(true);
    const res = {};
    const b = document.getElementById('duo-invitation');
    res.visible = !b.classList.contains('hidden');
    res.texte = [...b.querySelectorAll('b, small, .duo-invit-ok')].map(x => x.textContent.trim());
    b.click();
    res.titre = document.getElementById('duo-rejoindre-titre').textContent;
    res.lignes = [...document.querySelectorAll('#duo-rejoindre-corps .duo-rj small')].map(x => x.textContent);
    document.querySelector('#duo-rejoindre-modal .btn-primary').click();
    await new Promise(ok => setTimeout(ok, 80));
    res.reponse = appels.find(a => a[0] === 'duo_repondre');
    const s = musculationSessionActive;
    res.seance = s && { nom: s.programmeNom, duo: s.duo, ex: s.exercices.map(e => ({ nom: e.nom, n: e.series.length, poids: e.series[0].poids })) };
    res.ecran = ecranActif;
    res.bandeau = document.getElementById('duo-invitation').classList.contains('hidden');
    return res;
  });
  assert.ok(r.visible, "l'invitation apparaît sur l'écran Repas");
  assert.deepEqual(r.texte, ["@jamal t'invite à sa séance", "Push · 2 exercices · à l'instant", 'Rejoindre']);
  assert.equal(r.titre, 'Séance de @jamal');
  assert.match(r.lignes[0], /^3 séries · toi la dernière fois : 70 kg × 8$/);
  assert.match(r.lignes[1], /pas dans ta bibliothèque/);
  assert.deepEqual(r.reponse, ['duo_repondre', { p_id: 'd-9', p_accepter: true }]);
  assert.equal(r.seance.nom, 'Push');
  assert.deepEqual(r.seance.duo, { id: 'd-9', pseudo: 'jamal', hote: false, statut: 'acceptee' });
  assert.equal(r.seance.ex.length, 2);
  assert.equal(r.seance.ex[0].n, 3, 'même nombre de séries que lui');
  assert.equal(r.seance.ex[0].poids, 70, 'mes propres charges');
  assert.deepEqual(r.seance.ex[1], { nom: 'Mon exo maison', n: 2, poids: null });
  assert.equal(r.ecran, 'seance');
  assert.ok(r.bandeau, "l'invitation disparaît une fois acceptée");
}));

test("Séance à deux depuis une séance libre : l'invitation arrive même sans exercice, ses exercices s'ajoutent d'un geste", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const appels = [];
    const reponse = data => ({ then: (ok, ko) => Promise.resolve({ data, error: null }).then(ok, ko) });
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    const debut = Date.now() - 2 * 60000;
    const programme = { nom: 'Séance libre', debut, ex: [] };
    const etat = { duos: [{ id: 'd-7', pseudo: 'jamal', statut: 'attente', hote: false, programme, cree_le: new Date().toISOString() }],
      direct: [{ pseudo: 'jamal', maj: new Date().toISOString(), donnees: { v: 1, nom: 'Séance libre', debut, ex: [] } }] };
    supa = {
      rpc: (nom, args) => {
        appels.push([nom, JSON.parse(JSON.stringify(args || null))]);
        if (nom === 'gymbro_mes_liens') return reponse([{ pseudo: 'jamal', sens: 'recue', statut: 'acceptee' }]);
        if (nom === 'gymbro_direct') return reponse(etat);
        if (nom === 'duo_repondre') return reponse(programme);
        if (nom === 'direct_publier') return reponse([]);
        return reponse([]);
      },
      from: () => ({ select: () => reponse(null) })
    };
    sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' };
    monPseudo = { pseudo: 'karim', partage_seances: true };
    allerA('repas');
    await chargerLiensGymbro();
    await chargerDirect(true);
    const res = {};
    const b = document.getElementById('duo-invitation');
    res.visible = !b.classList.contains('hidden');
    res.texte = [...b.querySelectorAll('b, small')].map(x => x.textContent.trim());
    b.click();
    res.tete = document.querySelector('#duo-rejoindre-corps .duo-rj-tete b').textContent;
    res.note = document.querySelector('#duo-rejoindre-corps .duo-note').textContent;
    document.querySelector('#duo-rejoindre-modal .btn-primary').click();
    await new Promise(ok => setTimeout(ok, 80));
    const s = musculationSessionActive;
    res.seance = s && { nom: s.programmeNom, exercices: s.exercices.length, duo: s.duo && s.duo.statut };
    // Jamal ajoute un exercice : je peux l'ajouter d'un geste, et sa ligne apparaît dessous.
    etat.duos[0].statut = 'acceptee';
    etat.direct[0].donnees.ex = [{ id: exo.id, nom: exo.nom, n: 3, s: [[60, 10, 0], null, null] }];
    await chargerDirect(true);
    const ajouter = document.querySelector('#session-duo .duo-ajouter');
    res.ajouter = ajouter && ajouter.textContent.replace(/\s+/g, ' ').trim();
    ajouter.click();
    await new Promise(ok => setTimeout(ok, 50));
    res.apres = musculationSessionActive.exercices.map(e => e.exerciceId === exo.id);
    res.ligne = [...document.querySelectorAll('#session-exercices-container .duo-ligne .direct-chip')].map(x => x.textContent.trim());
    res.ajouterApres = !!document.querySelector('#session-duo .duo-ajouter');
    return res;
  });
  assert.ok(r.visible, "l'invitation d'une séance libre vide s'affiche");
  assert.deepEqual(r.texte, ["@jamal t'invite à sa séance", "Séance libre · à l'instant"]);
  assert.equal(r.tete, 'Séance libre');
  assert.match(r.note, /Pas encore d'exercice/);
  assert.deepEqual(r.seance, { nom: 'Séance libre', exercices: 0, duo: 'acceptee' });
  assert.equal(r.ajouter, '+ Ajouter son exercice : Développé couché avec barre');
  assert.deepEqual(r.apres, [true]);
  assert.deepEqual(r.ligne, ['60kg×10']);
  assert.ok(!r.ajouterApres, 'plus rien à ajouter');
}));

test("Ajouter un gymbro par son nom d'utilisateur : le + de la rangée ouvre la recherche, Ajouter et Accepter en un geste", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const appels = [];
    let liens = [{ pseudo: 'lea', sens: 'recue', statut: 'attente' }, { pseudo: 'karim', sens: 'envoyee', statut: 'acceptee' }];
    const tous = [{ pseudo: 'sofiane.fit', partage_seances: true }, { pseudo: 'sophie', partage_seances: false }, { pseudo: 'lea', partage_seances: true }, { pseudo: 'karim', partage_seances: true }];
    const reponse = data => ({ then: (ok, ko) => Promise.resolve({ data, error: null }).then(ok, ko) });
    let motif = '';
    const chaine = { select: () => chaine, ilike: (c, m) => { motif = m; return chaine; }, neq: () => chaine, order: () => chaine,
      limit: () => reponse(tous.filter(x => x.pseudo.startsWith(motif.replace('%', '')))) };
    supa = {
      rpc: (nom, args) => {
        appels.push([nom, args]);
        if (nom === 'gymbro_mes_liens') return reponse(liens);
        if (nom === 'gymbro_demander') { liens.push({ pseudo: args.p_pseudo, sens: 'envoyee', statut: 'attente' }); return reponse('attente'); }
        if (nom === 'gymbro_repondre') { liens = liens.map(l => l.pseudo === args.p_pseudo ? { ...l, statut: 'acceptee' } : l); return reponse('acceptee'); }
        return reponse([]);
      },
      from: () => chaine
    };
    sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' };
    monPseudo = { pseudo: 'jamal', partage_seances: true };
    await chargerLiensGymbro();
    allerA('seance');
    const res = {};
    const plus = document.querySelector('#gymbros-rangee .gst');
    res.plus = plus.querySelector('small').textContent;
    plus.click();
    await new Promise(ok => setTimeout(ok, 50));
    res.onglet = gymbroOnglet;
    res.focus = document.activeElement && document.activeElement.id;
    res.monNom = document.getElementById('gymbro-mon-nom').textContent;
    const lignes = () => [...document.querySelectorAll('#gymbro-resultats .grech-res')].map(x => [x.querySelector('b').textContent, x.querySelector('.gbtn').textContent.trim()]);
    await lancerRechercheGymbro('@So');
    res.avant = lignes();
    document.querySelector('#gymbro-resultats .grech-res .gbtn').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.demande = appels.find(a => a[0] === 'gymbro_demander');
    res.apres = lignes();
    await lancerRechercheGymbro('le');
    document.querySelector('#gymbro-resultats .grech-res .gbtn').click();
    await new Promise(ok => setTimeout(ok, 50));
    res.accepte = appels.find(a => a[0] === 'gymbro_repondre');
    res.lea = lignes();
    await lancerRechercheGymbro('ka');
    res.karim = lignes();
    res.sections = [...document.querySelectorAll('#gymbro-favoris > p')].map(p => p.textContent);
    // Depuis « S'entraîner ensemble » aussi.
    fermerModal('gymbro-modal');
    res.lienDuo = document.querySelector('#duo-inviter-modal .duo-ajout-lien').textContent;
    return res;
  });
  assert.equal(r.plus, 'Ajouter');
  assert.equal(r.onglet, 'mes');
  assert.equal(r.focus, 'gymbro-recherche', 'le clavier s\'ouvre sur la recherche');
  assert.equal(r.monNom, 'Ou dis-lui de te chercher : @jamal');
  assert.deepEqual(r.avant, [['@sofiane.fit', 'Ajouter'], ['@sophie', 'Ajouter']]);
  assert.deepEqual(r.demande, ['gymbro_demander', { p_pseudo: 'sofiane.fit' }]);
  assert.deepEqual(r.apres, [['@sofiane.fit', 'Envoyée ✓'], ['@sophie', 'Ajouter']]);
  assert.deepEqual(r.accepte, ['gymbro_repondre', { p_pseudo: 'lea', p_accepter: true }]);
  assert.deepEqual(r.lea, [['@lea', 'Gymbro ✓']]);
  assert.deepEqual(r.karim, [['@karim', 'Gymbro ✓']]);
  assert.deepEqual(r.sections, ['Tes gymbros · 2', 'Demande envoyée']);
  assert.match(r.lienDuo, /Ajouter un gymbro par son nom d'utilisateur/);
}));

test('objectif adapté à la balance : chaque lundi, les repas notés et les pesées corrigent la formule, avec ses garde-fous', () => avecAppli({}, async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-04T09:00:00'));
  const r = await page.evaluate(() => {
    userProfile.height = 180; userProfile.age = 30; userProfile.gender = 'm';
    const auj = todayStr();
    // 8 semaines de repas notés (kcal par jour) et une pesée tous les deux jours (pente en kg par semaine).
    const remplir = (kcal, pente) => {
      for (let k = 56; k >= 1; k--) {
        const d = shiftDate(auj, -k), j = getDay(d);
        j.meals = { breakfast: [], lunch: [{ name: 'Repas', grams: 500, kcal, p: 150, c: 200, f: 60 }], snack: [], dinner: [] };
        j.weight = k % 2 === 0 ? Math.round((85 - (56 - k) * pente / 7) * 10) / 10 : null;
        if (k === 56) j.goal = 'seche';
      }
      saveData();
      return computeTargets(getDay(auj), auj);
    };
    const res = {};
    res.vide = computeTargets(getDay(auj), auj).correction;
    res.rappelsWeb = getComputedStyle(document.getElementById('carte-rappels')).display;
    // 2 000 kcal par jour et 0,5 kg perdu par semaine : la vraie dépense est d'environ 2 550 kcal.
    const t = remplir(2000, 0.5);
    res.perte = { correction: t.correction, formule: t.tdeeFormule, tdee: t.tdee, bmr: t.bmr, plancher: t.plancher, reelle: t.ajustement.reelle, target: t.target, cibleBase: t.cibleBase, goal: t.goal };
    res.semaines = [];
    for (let k = 6; k >= 0; k--) { const c = correctionMaintenance(shiftDate(lundiDe(auj), -7 * k)); res.semaines.push(c ? c.kcal : 0); }
    res.memeSemaine = computeTargets(getDay(shiftDate(auj, -1)), shiftDate(auj, -1)).correction;
    // Ta journée : la ligne et d'où elle vient.
    currentDate = auj; renderApp(); ouvrirDepense();
    res.detail = document.getElementById('detail-depense').textContent;
    fermerModal('depense-modal');
    // Ce qu'on note cette semaine ne compte qu'à partir de lundi prochain.
    const v = versionDonnees;
    saveData(auj); res.cetteSemaine = versionDonnees === v;
    saveData(shiftDate(lundiDe(auj), -1)); res.avantLundi = versionDonnees !== v;
    // Désactivé dans le Profil : la formule seule.
    allerA('reglages'); renderApp();
    const caseVitrine = () => document.getElementById('vitrine-ajustement');
    res.caseAvant = caseVitrine().checked;
    caseVitrine().click();
    res.coupe = { correction: computeTargets(getDay(auj), auj).correction, profil: userProfile.ajustementBalance, case: caseVitrine().checked, texte: caseVitrine().closest('label').textContent };
    caseVitrine().click();
    res.remis = { correction: computeTargets(getDay(auj), auj).correction, profil: 'ajustementBalance' in userProfile };
    // Stable mais seulement 1 600 kcal notées : −15 % au plus, et le plancher baisse avec.
    const bas = remplir(1600, 0);
    res.stable = { correction: bas.correction, formule: bas.tdeeFormule, bmr: bas.bmr, plancher: bas.plancher };
    // Des jours à moitié notés (700 kcal) ne comptent pas : rien à corriger.
    res.moitie = remplir(700, 0).correction;
    return res;
  });
  assert.equal(r.vide, 0, 'rien de noté : la formule seule');
  assert.equal(r.rappelsWeb, 'none', 'les rappels n\'existent que dans l\'app iPhone');
  assert.ok(r.perte.correction > 0, JSON.stringify(r.perte));
  assert.ok(Math.abs(r.perte.reelle - 2550) < 80, `dépense réelle ${r.perte.reelle}`);
  assert.equal(r.perte.tdee, r.perte.formule + r.perte.correction);
  assert.ok(r.perte.correction <= Math.round(r.perte.formule * 0.15) + 10, 'pas plus de 15 % de la formule');
  assert.equal(r.perte.plancher, r.perte.bmr, 'un ajustement en hausse ne relève pas le plancher');
  assert.equal(r.perte.cibleBase, Math.max(r.perte.plancher, Math.round(r.perte.tdee * 0.8)), 'sèche : −20 % de la dépense ajustée (avant la reprise de la semaine)');
  r.semaines.forEach((c, i) => { if (i) assert.ok(Math.abs(c - r.semaines[i - 1]) <= 100, `100 kcal au plus d'une semaine à l'autre : ${r.semaines}`); });
  assert.equal(r.memeSemaine, r.perte.correction, 'le même ajustement toute la semaine');
  assert.ok(r.detail.includes(`Ajustement d'après ta balance+ ${r.perte.correction} kcal`), r.detail);
  assert.match(r.detail, /tu dépenses environ 2\s5\d\d\skcal par jour ; la formule en prévoyait/);
  assert.deepEqual([r.cetteSemaine, r.avantLundi], [true, true]);
  assert.equal(r.caseAvant, true);
  assert.equal(r.coupe.correction, 0);
  assert.equal(r.coupe.profil, false);
  assert.equal(r.coupe.case, false);
  assert.match(r.coupe.texte, /Désactivé : ton objectif suit la formule seule/);
  assert.deepEqual(r.remis, { correction: r.perte.correction, profil: false });
  assert.ok(r.stable.correction < 0 && Math.abs(r.stable.correction + r.stable.formule * 0.15) <= 20, JSON.stringify(r.stable));
  assert.ok(r.stable.plancher < r.stable.bmr, 'un ajustement en baisse baisse aussi le plancher');
  assert.equal(r.moitie, 0, 'les jours à moitié notés ne comptent pas');
}));

test('rappels sur l\'iPhone : activés avec l\'autorisation, recalculés à chaque saisie, et ils ouvrent le bon écran', () => avecAppli({ natif: true }, async ({ page, dialogues }) => {
  await page.clock.setFixedTime(new Date('2026-11-04T09:00:00'));
  const r = await page.evaluate(async () => {
    let accord = 'prompt';
    window.__reponsesNatives['LocalNotifications.checkPermissions'] = () => ({ display: accord });
    window.__reponsesNatives['LocalNotifications.requestPermissions'] = () => { accord = window.__refus ? 'denied' : 'granted'; return { display: accord }; };
    const notifs = () => window.__appelsNatifs.filter(a => a[0] === 'LocalNotifications');
    const attendre = async () => { await new Promise(ok => setTimeout(ok, 900)); await fileRappels; };
    const programmes = () => { const s = notifs().filter(a => a[1] === 'schedule').pop(); return s ? s[2].notifications : []; };
    const res = {};
    // Sans rappel activé : aucun appel aux notifications.
    renderApp(); await attendre();
    res.ecoute = notifs().filter(a => a[1] === 'addListener').map(a => a[2]);
    res.auDepart = notifs().filter(a => a[1] !== 'addListener').length;
    ouvrirModal('reglages-modal'); await new Promise(ok => setTimeout(ok, 150));
    res.visible = getComputedStyle(document.getElementById('carte-rappels')).display !== 'none';
    res.focus = document.activeElement && document.activeElement.id;
    // Refusée : la case se décoche, avec l'explication.
    window.__refus = true;
    const c = document.getElementById('rappel-proteines');
    c.checked = true; await changerRappel('proteines');
    res.refus = { case: c.checked, reglage: reglagesRappels().proteines.on };
    // Accordée : 7 jours de rappels de protéines à 18 h.
    window.__refus = false; accord = 'prompt';
    c.checked = true; await changerRappel('proteines'); await attendre();
    res.permission = notifs().map(a => a[1]).filter(f => /Permissions/.test(f));
    res.proteines = programmes().map(n => [n.id, new Date(n.schedule.at).toISOString().slice(0, 16), n.title, n.body, n.extra.rappel]);
    // Un repas protéiné : le rappel du jour disparaît, les autres restent.
    getDay(todayStr()).meals.lunch.push({ name: 'Poulet', grams: 600, kcal: 900, p: 190, c: 0, f: 20 });
    saveData(todayStr()); renderApp(); await attendre();
    res.apresRepas = programmes().map(n => n.id);
    res.annules = (notifs().filter(a => a[1] === 'cancel').pop() || [, , { notifications: [] }])[2].notifications.length;
    // Toucher un rappel : la séance ouvre « Mes séances prévues » (Profil), la pesée sa saisie.
    ouvrirDepuisRappel({ rappel: 'seance', date: todayStr() }); await new Promise(ok => setTimeout(ok, 200));
    res.toucheSeance = ecranActif === 'reglages' && !document.getElementById('depense-modal').classList.contains('show');
    allerA('repas');
    ouvrirDepuisRappel({ rappel: 'pesee' }); await new Promise(ok => setTimeout(ok, 200));
    res.touchePesee = document.getElementById('feuille-saisie-rapide').classList.contains('show');
    fermerFeuilles();
    // Tout coupé : les rappels programmés sont annulés.
    c.checked = false; await changerRappel('proteines'); await attendre();
    res.coupe = { dernier: notifs().pop()[1], programmes: localStorage.getItem('mc_rappels_programmes') };
    return res;
  });
  assert.equal(r.auDepart, 0, 'sans rappel activé, l\'appli ne touche pas aux notifications');
  assert.deepEqual(r.ecoute, ['localNotificationActionPerformed'], 'toucher un rappel est écouté dès le démarrage');
  assert.equal(r.visible, true);
  assert.notEqual(r.focus, 'rappel-heure-proteines', 'le sélecteur d\'heure ne s\'ouvre pas tout seul');
  assert.deepEqual(r.refus, { case: false, reglage: false });
  // Refusée puis accordée : demandée seulement en activant, puis juste vérifiée.
  assert.deepEqual(r.permission, ['checkPermissions', 'requestPermissions', 'checkPermissions', 'requestPermissions', 'checkPermissions']);
  assert.ok(dialogues.some(d => /Les notifications sont coupées pour Askēsis/.test(d)), dialogues.join(' | '));
  assert.equal(r.proteines.length, 7, JSON.stringify(r.proteines));
  assert.deepEqual(r.proteines[0].slice(0, 3), [42000, '2026-11-04T18:00', 'Protéines']);
  assert.match(r.proteines[0][3], /^Rien de noté aujourd'hui : ton objectif est de \d+ g de protéines\.$/);
  assert.equal(r.proteines[0][4], 'proteines');
  assert.deepEqual(r.proteines.map(x => x[0]), [42000, 42001, 42002, 42003, 42004, 42005, 42006]);
  assert.deepEqual(r.apresRepas, [42001, 42002, 42003, 42004, 42005, 42006], 'protéines atteintes : plus de rappel aujourd\'hui');
  assert.equal(r.annules, 49, 'tous les rappels (7 sortes, 7 jours) sont annulés avant d\'être reprogrammés');
  assert.equal(r.toucheSeance, true);
  assert.equal(r.touchePesee, true);
  assert.deepEqual(r.coupe, { dernier: 'cancel', programmes: null });
}));

/* ---------- Audit : données mal formées, séries sans charge, séance oubliée, rappels, cadre, zones de toucher ---------- */

/* Le tour des écrans : chaque étape rend l'erreur qu'elle lève, s'il y en a une. */
const TOUR_ECRANS = () => {
  const etapes = [
    ['repas', () => { allerA('repas'); currentDate = todayStr(); renderApp(); }],
    ['veille', () => { changerDate(-1); changerDate(1); }],
    ['feuille', () => { ouvrirFeuilleRepas('lunch'); fermerFeuilles(); }],
    ['activité', () => { allerA('seance'); choisirModeSeance('muscu'); renderApp(); }],
    ['cardio', () => { choisirModeSeance('cardio'); }],
    ['progrès', () => { ouvrirStats('resume'); }],
    ['poids', () => { choisirOngletStats('poids'); }],
    ['nutrition', () => { choisirOngletStats('nutrition'); }],
    ['activité (progrès)', () => { choisirOngletStats('activite'); }],
    ['muscu (progrès)', () => { choisirOngletStats('muscu'); }],
    ['profil', () => { allerA('reglages'); renderApp(); }],
    ['saison', () => { passeSaison(); verifierTrophees({ muet: true }); badgesUtilisateur(); }],
    ['rappels', () => { rappelsPrevus(); }],
    ['bibliothèque', () => { ouvrirBibliotheque(); document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); }],
    ['retour', () => { allerA('repas'); renderApp(); }]
  ];
  const res = [];
  for (const [nom, f] of etapes) { try { f(); } catch (e) { res.push(nom + ' : ' + (e && e.message || e)); } }
  return res;
};

test("données mal formées dans le stockage : l'appli démarre, répare ce qui se lit, et tous les écrans s'affichent", () => avecAppli({ https: true }, async ({ page }) => {
  const { preparer } = require('./outils');
  const relancer = async () => {
    await page.waitForTimeout(500);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof donneesPretes !== 'undefined' && donneesPretes === true && typeof Chart !== 'undefined', null, { timeout: 20000 });
    await page.waitForTimeout(400);
    await preparer(page);
  };
  // Des données saines, puis une valeur de la mauvaise forme à chaque endroit qui bloquait le démarrage.
  await page.evaluate(() => {
    const t = todayStr(), j = k => shiftDate(t, -k);
    for (let k = 7; k >= 0; k--) { const d = getDay(j(k)); d.weight = 80; d.meals.lunch.push({ name: 'Riz', grams: 100, unite: 'g', kcal: 130, p: 3, c: 28, f: 0 }); d.workouts.push({ type: 'course', time: 30, distance: 5 }); }
    const exo = toutesLesExercices()[0];
    musculationProgrammes = [{ id: 'p1', nom: 'Push', creeLe: Date.now(), maj: Date.now(), exercices: [{ exerciceId: exo.id, series: [{ poids: 50, reps: 8 }] }] }];
    musculationHistorique = [{ id: 'h1', programmeId: 'p1', programmeNom: 'Push', date: j(1), debut: Date.now() - 9e7, fin: Date.now() - 8.7e7, dureeMin: 50, maj: Date.now(),
      exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 50, reps: 8, fait: true }] }] }];
    appData[j(8)] = 'x'; appData[j(9)] = null; appData[j(10)] = [];
    appData[j(2)].meals = 'x';
    appData[j(3)].meals.lunch = 'x';
    appData[j(4)].meals.lunch = {};
    appData[j(5)].meals.lunch.push(null, 'pomme', { name: 42, grams: 100, kcal: 100, p: 1, c: 1, f: 1 });
    appData[j(6)].workouts = 'x';
    appData[t].workouts = [null, { type: 'course', time: 20 }];
    musculationHistorique.unshift(null, 'x', { id: 'h2', date: t, exercices: null },
      { id: 'h3', date: t, exercices: [null, { exerciceId: exo.id, series: null }, { exerciceId: exo.id, series: [null, { poids: 60, reps: 5, fait: true }] }] });
    musculationProgrammes.unshift(null, { id: 'p2', nom: 'X' }, { id: 'p3', nom: 'Y', exercices: [null] });
    musculationExosPerso.push(null);
    userProfile.ajustements = [null, 'x', { l: 'abc', k: 'x' }];
    ecrireBloc(STORAGE_KEY, appData); ecrireBloc(PROFILE_KEY, userProfile); ecrireBloc(MUSCU_PROGRAMMES_KEY, musculationProgrammes);
    ecrireBloc(MUSCU_HISTORIQUE_KEY, musculationHistorique); ecrireBloc(MUSCU_EXOS_PERSO_KEY, musculationExosPerso);
    localStorage.setItem(MUSCU_SESSION_KEY, '[null]');
  });
  await relancer();
  const r = await page.evaluate(tour => {
    const t = todayStr(), j = k => shiftDate(t, -k);
    return {
      illisibles: [8, 9, 10].filter(k => j(k) in appData),
      repas: [2, 3, 4].map(k => [typeof appData[j(k)].meals, Array.isArray(appData[j(k)].meals.lunch) ? appData[j(k)].meals.lunch.length : 'pas une liste']),
      aliments: appData[j(5)].meals.lunch.map(i => i.name),
      sport: [appData[j(6)].workouts, appData[t].workouts.length],
      seances: musculationHistorique.map(h => h.id), h2: musculationHistorique.find(h => h.id === 'h2').exercices,
      h3: musculationHistorique.find(h => h.id === 'h3').exercices.map(e => e.series.length),
      programmes: musculationProgrammes.map(p => [p.id, p.exercices.length]),
      perso: musculationExosPerso.length, session: musculationSessionActive, ajustements: userProfile.ajustements,
      tour: (0, eval)('(' + tour + ')')()
    };
  }, TOUR_ECRANS.toString());
  assert.deepEqual(r.illisibles, [], 'une journée qui n\'est pas un objet est retirée');
  assert.deepEqual(r.repas, [['object', 0], ['object', 0], ['object', 0]], 'un repas de la mauvaise forme redevient une liste vide');
  assert.deepEqual(r.aliments, ['Riz', '42'], 'les aliments illisibles sont retirés, un nom qui n\'est pas du texte le devient');
  assert.deepEqual(r.sport, [[], 1]);
  assert.deepEqual(r.seances, ['h2', 'h3', 'h1']);
  assert.deepEqual(r.h2, []);
  assert.deepEqual(r.h3, [0, 1]);
  assert.deepEqual(r.programmes, [['p2', 0], ['p3', 0], ['p1', 1]]);
  assert.deepEqual([r.perso, r.session, r.ajustements], [0, null, []]);
  assert.deepEqual(r.tour, [], 'aucun écran ne lève d\'erreur');
  // Des blocs entiers de la mauvaise forme (une liste là où il faut un objet, du texte là où il faut une liste).
  await page.evaluate(() => {
    ecrireBloc(MUSCU_HISTORIQUE_KEY, {}); ecrireBloc(MUSCU_PROGRAMMES_KEY, 'x'); ecrireBloc(MUSCU_EXOS_PERSO_KEY, [null]);
    ecrireBloc(STORAGE_KEY, [null]); ecrireBloc(PROFILE_KEY, 'x');
    localStorage.setItem(MUSCU_SESSION_KEY, '{"a":{"b":null},"0":7}');
  });
  await relancer();
  const r2 = await page.evaluate(tour => ({ jours: estObjetSimple(appData), listes: [musculationHistorique, musculationProgrammes, musculationExosPerso].map(l => Array.isArray(l) && l.length),
    session: musculationSessionActive, tour: (0, eval)('(' + tour + ')')() }), TOUR_ECRANS.toString());
  assert.deepEqual(r2, { jours: true, listes: [0, 0, 0], session: null, tour: [] });
}));

test("démarrage : une étape qui lève une erreur est signalée sans arrêter les suivantes", async () => {
  const appli = await ouvrirAppli(navigateur, { https: true });
  try {
    const { page, erreurs } = appli;
    // Au prochain démarrage, le calcul de l'XP lève une erreur (comme le ferait une donnée inattendue).
    await page.addInitScript(() => { window.addEventListener('DOMContentLoaded', () => { window.recalerXP = () => { throw new Error('étape cassée'); }; }); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof donneesPretes !== 'undefined' && donneesPretes === true, null, { timeout: 20000 });
    await page.waitForTimeout(300);
    const r = await page.evaluate(() => ({ pretes: donneesPretes, ecran: ecranActif, resume: !!document.querySelector('#ecran-repas .summary-card') }));
    assert.deepEqual(r, { pretes: true, ecran: 'repas', resume: true }, 'le reste du démarrage a bien eu lieu');
    assert.ok(erreurs.some(e => /étape cassée/.test(e)), 'l\'erreur reste signalée : ' + erreurs.join(' | '));
  } finally { await appli.ctx.close(); }
});

test("synchronisation : des lignes mal formées sur le serveur n'arrêtent ni la synchronisation ni l'affichage", async () => {
  const serveur = creerServeur();
  const appli = await ouvrirAppli(navigateur, {});
  try {
    const { page, erreurs } = appli;
    const [j1, j2, j3, j4] = await page.evaluate(() => [1, 2, 3, 4].map(k => shiftDate(todayStr(), -k)));
    const maj = Date.now() - 1000, u = 'u1';
    const table = (nom, lignes) => serveur.tables.set(nom, new Map(lignes.map((l, i) => [String(i), l])));
    table('journees', [
      { utilisateur: u, jour: j1, donnees: 'x', maj },
      { utilisateur: u, jour: j2, donnees: { weight: 80, meals: 'x', workouts: 'x' }, maj },
      { utilisateur: u, jour: j3, donnees: { meals: { lunch: [null, 'pomme', { name: 'Riz', grams: 100, kcal: 130, p: 3, c: 28, f: 0 }] }, workouts: [null] }, maj },
      { utilisateur: u, jour: j4, donnees: { weight: 79.5, meals: { lunch: [{ name: 'Pâtes', grams: 200, kcal: 300, p: 10, c: 60, f: 2 }] }, workouts: [] }, maj }
    ]);
    table('profil', [{ utilisateur: u, donnees: { height: 181, age: 31, gender: 'm', onboarding: '2026-01-01T00:00:00.000Z', ajustements: [null, 'x', { l: 'abc' }] }, maj }]);
    table('seances_musculation', [
      { utilisateur: u, id: 's1', donnees: 'x', maj },
      { utilisateur: u, id: 's2', donnees: { date: j4, exercices: [null, { exerciceId: 'e1', series: null }, { exerciceId: 'e1', series: [null, { poids: 50, reps: 8, fait: true }] }] }, maj },
      { utilisateur: u, id: 's3', donnees: null, maj }
    ]);
    table('programmes_musculation', [{ utilisateur: u, id: 'p1', donnees: { nom: 'Sans exercices' }, maj }, { utilisateur: u, id: 'p2', donnees: [1, 2], maj }]);
    table('exercices_perso_musculation', [{ utilisateur: u, id: 'x1', donnees: 'x', maj }]);
    await brancherServeur(page, serveur, u);
    const r = await page.evaluate(async tour => {
      await synchroniser('manuel');
      const jour = d => appData[d];
      return {
        etat: document.getElementById('puce-sync').getAttribute('data-etat'),
        recues: Object.keys(appData).sort(),
        j2: jour(shiftDate(todayStr(), -2)) && [jour(shiftDate(todayStr(), -2)).weight, jour(shiftDate(todayStr(), -2)).meals.lunch, jour(shiftDate(todayStr(), -2)).workouts],
        j3: jour(shiftDate(todayStr(), -3)) && [jour(shiftDate(todayStr(), -3)).meals.lunch.map(i => i.name), jour(shiftDate(todayStr(), -3)).workouts],
        j4: jour(shiftDate(todayStr(), -4)) && jour(shiftDate(todayStr(), -4)).meals.lunch.map(i => i.name),
        profil: [userProfile.height, userProfile.ajustements],
        seances: musculationHistorique.map(h => [h.id, h.exercices.map(e => e.series.length)]),
        programmes: musculationProgrammes.map(p => [p.id, p.exercices]),
        perso: musculationExosPerso.length,
        tour: (0, eval)('(' + tour + ')')()
      };
    }, TOUR_ECRANS.toString());
    assert.equal(r.etat, 'ok', 'la synchronisation aboutit');
    assert.ok(!r.recues.includes(j1), 'une journée illisible est ignorée');
    assert.deepEqual(r.j2, [80, [], []], 'une journée mal formée est réparée');
    assert.deepEqual(r.j3, [['Riz'], []]);
    assert.deepEqual(r.j4, ['Pâtes'], 'les journées saines arrivent');
    assert.deepEqual(r.profil, [181, []]);
    assert.deepEqual(r.seances, [['s2', [0, 1]]]);
    assert.deepEqual(r.programmes, [['p1', []]]);
    assert.equal(r.perso, 0);
    assert.deepEqual(r.tour, [], 'aucun écran ne lève d\'erreur');
    // Une deuxième synchronisation (comparaison avec ce qui est déjà là) aboutit aussi.
    assert.equal(await page.evaluate(async () => { await synchroniser('manuel'); return document.getElementById('puce-sync').getAttribute('data-etat'); }), 'ok');
    assert.deepEqual(erreurs, [], 'erreurs JavaScript dans la page');
  } finally { await appli.ctx.close(); }
});

test("Progrès › Musculation : des séries cochées sans charge ne vident plus l'onglet (force, séries par muscle)", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const t = todayStr(), tous = toutesLesExercices();
    const barre = tous.find(e => e.materiel === 'barre' && e.groupe === 'pectoraux'), haltere = tous.find(e => e.materiel === 'haltere' && e.groupe === 'biceps');
    const seance = (k, id, series) => ({ id: 'h' + k, programmeNom: 'Test', date: shiftDate(t, -k), debut: Date.now() - k * 864e5, fin: Date.now() - k * 864e5 + 36e5, dureeMin: 60, maj: Date.now(),
      exercices: [{ exerciceId: id, nom: 'x', series }] });
    // Deux séances où les séries sont cochées sans charge ni répétitions.
    musculationHistorique = [seance(1, barre.id, [{ poids: null, reps: null, fait: true }, { poids: 0, reps: 0, fait: true }]), seance(3, barre.id, [{ fait: true }])];
    sauvegarderHistorique();
    if (typeof invaliderHistorique === 'function') invaliderHistorique();
    choisirPeriodeStats('30'); allerA('stats'); choisirOngletStats('muscu');
    await new Promise(ok => setTimeout(ok, 500));
    const res = { force: document.getElementById('pg-force').textContent.trim(), grille: !!document.querySelector('#pg-grille-muscu .zones-grille'),
      lignes: document.querySelectorAll('#pg-grille-muscu .zones-grille-ligne').length };
    // Une séance mesurable s'ajoute : seul cet exercice est classé.
    musculationHistorique.unshift(seance(2, haltere.id, [{ poids: 14, reps: 10, fait: true }]));
    sauvegarderHistorique();
    if (typeof invaliderHistorique === 'function') invaliderHistorique();
    renderStatsMuscu();
    res.classes = document.querySelectorAll('#pg-force .pg-lift').length;
    res.serie = document.querySelector('#pg-force .pg-lift span').textContent;
    return res;
  });
  assert.match(r.force, /^Tes séries sont cochées sans charge ni répétitions/);
  assert.equal(r.grille, true, 'la grille des séries par muscle est dessinée');
  assert.ok(r.lignes >= 2, 'avec au moins un muscle');
  assert.equal(r.classes, 1);
  assert.match(r.serie, /meilleure série 14 kg × 10/);
}));

test("séance oubliée : terminée le lendemain, elle est rangée au jour où elle a commencé et ne compte que le temps d'entraînement ; la question est posée au retour dans l'appli", () => avecAppli({}, async ({ page, dialogues }) => {
  await page.clock.setFixedTime(new Date('2026-11-18T08:00:00'));
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const t = todayStr(), hier = shiftDate(t, -1), res = {};
    const exo = toutesLesExercices().find(e => e.groupe === 'pectoraux' && e.materiel === 'barre');
    const nouvelle = () => {
      allerA('seance'); choisirModeSeance('muscu'); demarrerSeanceLibre(); ajouterExerciceASession(exo.id);
      document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
      return musculationSessionActive;
    };
    // Commencée hier à 18 h 30, dernière série cochée à 19 h 20, appli jamais rouverte depuis.
    const s = nouvelle();
    s.exercices[0].series.forEach(x => { x.poids = 60; x.reps = 8; x.fait = true; });
    s.debut = new Date(hier + 'T18:30:00').getTime();
    s.derniereAction = new Date(hier + 'T19:20:00').getTime();
    delete s.tempsMort;
    majChronoSession();
    res.chrono = document.getElementById('session-chrono').textContent;
    res.duree = Math.round(dureeSeanceEnCours(s) / 60000);
    // Au retour dans l'appli : la question (acceptée d'office dans les tests : « Terminer »).
    await proposerFinSeanceOubliee(); await attendre(300);
    const h = musculationHistorique[0];
    res.seance = h && [h.date === hier, h.dureeMin, new Date(h.fin).getHours() + ':' + String(new Date(h.fin).getMinutes()).padStart(2, '0')];
    res.sportHier = getDay(hier).workouts.filter(w => w.type === 'musculation').map(w => w.time);
    res.sportAuj = getDay(t).workouts.filter(w => w.type === 'musculation').length;
    res.encore = !!musculationSessionActive;
    document.querySelectorAll('.modal.show').forEach(m => fermerModal(m.id));
    // Reprise : le temps mort est mis de côté, le chrono repart d'où il en était.
    const s2 = nouvelle();
    s2.debut = Date.now() - 180 * 60000;
    s2.derniereAction = Date.now() - 150 * 60000;
    delete s2.tempsMort;
    const garde = confirmer;
    confirmer = texte => { window.__noterDialogue(String(texte)); return Promise.resolve(false); };
    await proposerFinSeanceOubliee(); await attendre(100);
    res.reprise = [Math.round(s2.tempsMort / 60000), Math.round(tempsActifSeance(s2) / 60000), s2.derniereAction === Date.now(), musculationSessionActive === s2];
    await proposerFinSeanceOubliee();   // plus rien à demander : une action vient d'avoir lieu
    // Laissée ouverte sans rien cocher : on propose de l'abandonner.
    s2.derniereAction = Date.now() - 200 * 60000;
    confirmer = texte => { window.__noterDialogue(String(texte)); return Promise.resolve(true); };
    await proposerFinSeanceOubliee(); await attendre(100);
    res.abandon = [!!musculationSessionActive, musculationHistorique.length];
    confirmer = garde;
    return res;
  });
  assert.equal(r.chrono, '1:00:00', 'le chrono montre le temps d\'entraînement : 50 min, plus 10 min après la dernière action');
  assert.equal(r.duree, 60);
  assert.deepEqual(r.seance, [true, 60, '19:30'], 'rangée à hier, 60 min, finie à 19 h 30');
  assert.deepEqual(r.sportHier, [60]);
  assert.equal(r.sportAuj, 0);
  assert.equal(r.encore, false);
  assert.deepEqual(r.reprise, [140, 40, true, true], '150 min sans action : 140 min de temps mort, 40 min d\'entraînement');
  assert.deepEqual(r.abandon, [false, 1], 'abandonnée : rien de plus dans l\'historique');
  const questions = dialogues.filter(d => /Ta séance « Séance libre »/.test(d));
  assert.equal(questions.length, 3, dialogues.join(' | '));
  assert.match(questions[0], /est en pause depuis hier 19:20\.\n\nLa terminer \? Elle comptera 60 minutes : le temps passé sans rien toucher n'est pas compté\./);
  assert.match(questions[2], /est restée ouverte depuis \d\d:\d\d, sans série cochée\.\n\nL'abandonner \? Rien ne sera enregistré\./);
}));

test("app iOS, séance oubliée : rappel « Séance en pause » 30 min après la dernière action, activité en direct périmée au même moment, chrono sans temps mort", () => avecAppli({ natif: true }, async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-18T18:30:20'));
  const r = await page.evaluate(async () => {
    window.__reponsesNatives['LocalNotifications.checkPermissions'] = { display: 'granted' };
    const file = async () => { await new Promise(ok => setTimeout(ok, 150)); await fileRappelsRepos; await new Promise(ok => setTimeout(ok, 50)); };
    const appels = (m, f) => window.__appelsNatifs.filter(a => a[0] === m && (!f || a[1] === f)).map(a => a[2]);
    allerA('seance'); choisirModeSeance('muscu');
    demarrerSeanceLibre();
    ajouterExerciceASession(toutesLesExercices().find(e => e.groupe === 'pectoraux' && e.materiel === 'barre').id);
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    modifierSerieSession(0, 0, 'poids', '60'); modifierSerieSession(0, 0, 'reps', '10');
    await file();
    const res = { avantRepos: appels('LocalNotifications', 'schedule').length };
    // Première série cochée : le repos demande l'autorisation ; elle est connue, le rappel de pause suit.
    basculerSerieSession(0, 0); await file();
    const pauses = () => appels('LocalNotifications', 'schedule').map(o => o.notifications[0]).filter(n => n.id === 42700);
    const p = pauses().pop();
    res.pause = p && [p.title, p.body, new Date(p.schedule.at).getHours() + ':' + String(new Date(p.schedule.at).getMinutes()).padStart(2, '0'), p.extra];
    res.drapeau = localStorage.getItem('mc_rappel_pause');
    const act = appels('ActiviteSeance').pop();
    res.activite = [act.depuis === musculationSessionActive.debut, new Date(act.perimeLe).getHours() + ':' + String(new Date(act.perimeLe).getMinutes()).padStart(2, '0')];
    // Toucher la notification ouvre l'écran Activité.
    allerA('repas'); ouvrirDepuisRappel({ rappel: 'pause' }); await new Promise(ok => setTimeout(ok, 200));
    res.touche = ecranActif;
    // Séance terminée : le rappel est retiré.
    await terminerSeance(); await file();
    res.annule = appels('LocalNotifications', 'cancel').some(o => o.notifications.some(n => n.id === 42700));
    res.drapeauFin = localStorage.getItem('mc_rappel_pause');
    return res;
  });
  assert.equal(r.avantRepos, 0, 'aucune notification tant que l\'autorisation n\'est pas connue');
  assert.deepEqual(r.pause, ['Séance en pause', "Séance libre : tu as fini ? Touche pour la terminer, seul ton temps d'entraînement est compté.", '19:01', { rappel: 'pause' }]);
  assert.equal(r.drapeau, '1');
  assert.deepEqual(r.activite, [true, '19:01'], 'l\'activité en direct est périmée 30 min après la dernière action');
  assert.equal(r.touche, 'seance');
  assert.equal(r.annule, true);
  assert.equal(r.drapeauFin, null);
}));

test("rappels : une heure avant la séance, série de jours en danger, défi de la semaine à portée, protéines et eau en un seul message", () => avecAppli({ natif: true }, async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-04T09:00:00'));   // un mercredi
  const r = await page.evaluate(async () => {
    window.__reponsesNatives['LocalNotifications.checkPermissions'] = { display: 'granted' };
    const t = todayStr(), res = {};
    userProfile.height = 180; userProfile.age = 30; userProfile.gender = 'm';
    // Cinq jours d'affilée avec un repas noté, rien aujourd'hui.
    for (let k = 5; k >= 1; k--) getDay(shiftDate(t, -k)).meals.lunch.push({ name: 'Repas', grams: 500, kcal: 2000, p: 150, c: 200, f: 60 });
    // Deux séances de muscu cette semaine (lundi et mardi, à 18 h 30) : il en manque une pour le défi.
    const exo = toutesLesExercices().find(e => e.groupe === 'pectoraux' && e.materiel === 'barre');
    musculationProgrammes = [{ id: 'p1', nom: 'Push', creeLe: Date.now(), maj: Date.now(), exercices: [{ exerciceId: exo.id, series: [{ poids: 60, reps: 8 }, { poids: 60, reps: 8 }] }] }];
    [1, 2].forEach(k => {
      const d = shiftDate(t, -k), debut = new Date(d + 'T18:30:00').getTime();
      musculationHistorique.unshift({ id: 'h' + k, programmeId: 'p1', programmeNom: 'Push', date: d, debut, fin: debut + 36e5, dureeMin: 60, maj: debut,
        exercices: [{ exerciceId: exo.id, nom: 'x', series: [{ poids: 60, reps: 8, fait: true }] }] });
      getDay(d).workouts.push({ type: 'musculation', time: 60, seriesFaites: 1, source: 'seance', nom: 'Push' });
    });
    // Une séance prévue aujourd'hui.
    userProfile.seancesPrevues = { mode: 'jours', jours: [dateLocale(t).getDay()], exceptions: {}, programmes: {} };
    sauvegarderProgrammes(); sauvegarderHistorique(); saveData();
    if (typeof invaliderHistorique === 'function') invaliderHistorique();
    const regler = r => localStorage.setItem('mc_rappels', JSON.stringify(r));
    const TOUS = { proteines: { on: true, heure: '18:00' }, eau: { on: true, heure: '16:00' }, avant: { on: true }, serie: { on: true, heure: '20:30' }, defi: { on: true, heure: '10:00' } };
    regler(TOUS);
    const hm = d => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const lire = () => rappelsPrevus().map(p => ({ id: p.id, jour: Math.round((new Date(p.date + 'T12:00:00') - new Date(t + 'T12:00:00')) / 864e5), heure: hm(p.at), titre: p.titre, texte: p.texte, type: p.type }));
    const un = (liste, type, jour) => liste.filter(p => p.type === type && (jour == null || p.jour === jour));
    let l = lire();
    res.types = [...new Set(l.map(p => p.type))].sort();
    res.fusion = un(l, 'proteines', 0)[0];
    res.eauSeule = un(l, 'eau').length;
    res.avant = un(l, 'avant');
    res.serie = un(l, 'serie');
    res.defi = un(l, 'defi');
    // Programmés pour de bon, et le toucher ouvre le bon écran.
    rappelsSignature = ''; majRappels(); await new Promise(ok => setTimeout(ok, 1000)); await fileRappels;
    const programmes = window.__appelsNatifs.filter(a => a[0] === 'LocalNotifications' && a[1] === 'schedule').pop()[2].notifications;
    res.programmes = programmes.filter(n => ['avant', 'serie', 'defi'].includes(n.extra.rappel)).map(n => n.id).sort();
    allerA('repas'); ouvrirDepuisRappel({ rappel: 'avant' }); await new Promise(ok => setTimeout(ok, 200));
    res.toucheAvant = ecranActif;
    allerA('repas'); ouvrirDepuisRappel({ rappel: 'defi' }); await new Promise(ok => setTimeout(ok, 200));
    res.toucheDefi = ecranActif;
    // Déjà en séance : plus de rappel de séance pour aujourd'hui ; séance abandonnée, il revient.
    demarrerSeanceLibre(); document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    res.enSeance = un(lire(), 'avant').length;
    abandonnerSeanceMaintenant();
    res.apresSeance = un(lire(), 'avant').length;
    // L'eau est bue, les protéines manquent : le rappel de protéines seul, à son heure.
    getDay(t).eauMl = 3000; saveData(t);
    l = lire(); res.proteinesSeules = un(l, 'proteines', 0).map(p => [p.heure, p.titre]);
    // Les protéines y sont, l'eau manque : l'hydratation seule, à son heure. Et la journée notée : la série passe à demain.
    getDay(t).eauMl = 0; getDay(t).meals.lunch.push({ name: 'Poulet', grams: 600, kcal: 900, p: 190, c: 0, f: 20 }); saveData(t);
    l = lire(); res.eauApres = un(l, 'eau', 0).map(p => [p.heure, p.titre, p.texte]); res.proteinesApres = un(l, 'proteines', 0).length;
    res.serieApres = un(l, 'serie').map(p => [p.jour, p.id, p.titre]);
    // Heure de l'eau après celle des protéines : le message commun part à la plus tardive.
    getDay(t).meals.lunch.pop(); saveData(t);
    regler(Object.assign({}, TOUS, { eau: { on: true, heure: '19:15' } }));
    res.fusionTardive = un(lire(), 'proteines', 0).map(p => p.heure);
    return res;
  });
  assert.deepEqual(r.types, ['avant', 'defi', 'proteines', 'serie']);
  assert.deepEqual([r.fusion.id, r.fusion.heure, r.fusion.titre], [42000, '18:00', 'Protéines et eau']);
  assert.match(r.fusion.texte, /^Rien de noté aujourd'hui : il te reste \d+ g de protéines et \d(,\d)? L d'eau\.$/);
  assert.equal(r.eauSeule, 0, 'pas de deuxième notification pour l\'eau');
  assert.equal(r.avant.length, 1, JSON.stringify(r.avant));
  assert.deepEqual([r.avant[0].id, r.avant[0].jour, r.avant[0].heure, r.avant[0].titre], [42400, 0, '17:30', 'Séance Push']);
  assert.match(r.avant[0].texte, /^Dans 1 h, comme d'habitude : environ \d+ min, \d+ séries?\.$/);
  assert.deepEqual(r.serie.map(p => [p.id, p.jour, p.heure, p.titre, p.texte]), [[42500, 0, '20:30', "Ta série de 5 jours s'arrête ce soir", "Rien de noté aujourd'hui : note un repas avant minuit pour la garder."]]);
  assert.deepEqual(r.defi.map(p => [p.id, p.jour, p.heure, p.titre, p.texte]), [
    [42603, 3, '10:00', 'Défi de la semaine', 'Plus que 1 séance de muscu pour réussir « 3 séances de muscu » : +150 XP. Fin dimanche soir.'],
    [42604, 4, '10:00', 'Défi de la semaine', 'Plus que 1 séance de muscu pour réussir « 3 séances de muscu » : +150 XP. Fin ce soir.']]);
  assert.deepEqual(r.programmes, [42400, 42500, 42603, 42604]);
  assert.equal(r.toucheAvant, 'seance');
  assert.equal(r.toucheDefi, 'seance');
  assert.deepEqual([r.enSeance, r.apresSeance], [0, 1], 'pas de « dans 1 h » pendant une séance');
  assert.deepEqual(r.proteinesSeules, [['18:00', 'Protéines']]);
  assert.equal(r.proteinesApres, 0);
  assert.equal(r.eauApres.length, 1);
  assert.deepEqual(r.eauApres[0].slice(0, 2), ['16:00', 'Hydratation']);
  assert.deepEqual(r.serieApres, [[1, 42501, "Ta série de 6 jours s'arrête ce soir"]]);
  assert.deepEqual(r.fusionTardive, ['19:15']);
}));

test("rappels activés mais notifications coupées dans l'iPhone : le Profil le dit, et rien n'est programmé dans le vide", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    let accord = 'denied';
    window.__reponsesNatives['LocalNotifications.checkPermissions'] = () => ({ display: accord });
    localStorage.setItem('mc_rappels', JSON.stringify({ proteines: { on: true, heure: '18:00' } }));
    const note = document.getElementById('rappels-coupes');
    const visible = () => !note.classList.contains('hidden') && getComputedStyle(note).display !== 'none';
    const programmes = () => window.__appelsNatifs.filter(a => a[0] === 'LocalNotifications' && a[1] === 'schedule').length;
    const passer = async () => { rappelsSignature = ''; majRappels(); await new Promise(ok => setTimeout(ok, 1000)); await fileRappels; };
    const res = { auDepart: visible() };
    allerA('reglages'); renderApp(); await passer();
    res.coupees = [visible(), document.getElementById('rappel-proteines').checked, programmes()];
    res.texte = note.textContent;
    // Notifications rétablies dans les réglages de l'iPhone : l'alerte part, les rappels sont programmés.
    accord = 'granted'; await passer();
    res.retablies = [visible(), programmes() > 0];
    // Plus aucun rappel activé : pas d'alerte, même notifications coupées.
    accord = 'denied'; document.getElementById('rappel-proteines').checked = false; await changerRappel('proteines'); await passer();
    res.sansRappel = visible();
    return res;
  });
  assert.equal(r.auDepart, false);
  assert.deepEqual(r.coupees, [true, true, 0]);
  assert.match(r.texte, /^Les notifications sont coupées pour Askēsis sur cet iPhone : aucun rappel ne sonnera\./);
  assert.deepEqual(r.retablies, [false, true]);
  assert.equal(r.sansRappel, false);
}));

test("le site ne s'affiche pas dans le cadre d'un autre site", async () => {
  const appli = await ouvrirAppli(navigateur, { https: true });
  try {
    const { page, ctx } = appli;
    assert.notEqual(await page.evaluate(() => getComputedStyle(document.documentElement).display), 'none', 'en pleine fenêtre, la page s\'affiche');
    const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
    assert.doesNotMatch(html.match(/<meta http-equiv="Content-Security-Policy"[^>]*>/)[0], /frame-ancestors/, 'ignorée dans une balise meta : la protection est dans la page');
    // La même page dans le cadre d'un autre site.
    const hote = await ctx.newPage();
    await hote.route('https://autre-site.test/', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><iframe src="https://appli.test/index.html" style="width:390px;height:700px"></iframe>' }));
    await hote.goto('https://autre-site.test/');
    await hote.waitForFunction(() => location.host === 'appli.test' || (window.frames.length === 1), null, { timeout: 15000 });
    if (new URL(hote.url()).host !== 'appli.test') {
      const cadre = hote.frames().find(f => f.url().includes('appli.test'));
      await cadre.waitForFunction(() => typeof allerA === 'function', null, { timeout: 20000 });
      assert.equal(await cadre.evaluate(() => getComputedStyle(document.documentElement).display), 'none', 'encadrée, la page ne s\'affiche pas');
    }
  } finally { await appli.ctx.close(); }
});

test("zones de toucher : les petits boutons repérés par l'audit se touchent sur 44 px", () => avecAppli({}, async ({ page }) => {
  const mesurer = sel => page.evaluate(async sel => {
    await new Promise(ok => setTimeout(ok, 350));
    const el = [...document.querySelectorAll(sel)].find(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const dedans = (x, y) => { const e = document.elementFromPoint(x, y); return !!e && (e === el || el.contains(e)); };
    if (!dedans(cx, cy)) return [0, 0];
    let haut = 0, bas = 0, gauche = 0, droite = 0;
    while (haut < 60 && dedans(cx, cy - haut - 1)) haut++;
    while (bas < 60 && dedans(cx, cy + bas + 1)) bas++;
    while (gauche < 200 && dedans(cx - gauche - 1, cy)) gauche++;
    while (droite < 200 && dedans(cx + droite + 1, cy)) droite++;
    return [gauche + droite + 1, haut + bas + 1];
  }, sel);
  await page.evaluate(() => {
    const t = todayStr(), exo = toutesLesExercices().find(e => e.groupe === 'pectoraux' && e.materiel === 'barre');
    for (let k = 3; k >= 0; k--) getDay(shiftDate(t, -k)).meals.lunch.push({ name: 'Riz', grams: 100, unite: 'g', kcal: 130, p: 3, c: 28, f: 0 });
    musculationProgrammes = [{ id: 'p1', nom: 'Push', creeLe: Date.now(), maj: Date.now(), exercices: [{ exerciceId: exo.id, series: [{ poids: 60, reps: 8 }, { poids: 60, reps: 8 }] }] }];
    musculationHistorique = [1, 4].map(k => { const d = shiftDate(t, -k), debut = new Date(d + 'T18:30:00').getTime();
      return { id: 'h' + k, programmeId: 'p1', programmeNom: 'Push', date: d, debut, fin: debut + 36e5, dureeMin: 60, maj: debut, exercices: [{ exerciceId: exo.id, nom: 'x', series: [{ poids: 60, reps: 8, fait: true }, { poids: 60, reps: 7, fait: true }] }] }; });
    sauvegarderProgrammes(); sauvegarderHistorique(); saveData();
    if (typeof invaliderHistorique === 'function') invaliderHistorique();
    allerA('repas'); changerDate(-1);
  });
  const z = {};
  z.aujourdhui = await mesurer('#semaine-aujourdhui');
  await page.evaluate(() => { changerDate(1); ouvrirFeuilleRepas('lunch'); });
  z.section = await mesurer('#feuille-repas .ajout-section button');
  await page.evaluate(() => { fermerFeuilles(); depuisFeuille('recette'); });
  z.tri = await mesurer('.recette-tri button');
  await page.evaluate(() => { fermerFeuilles(); document.querySelectorAll('.modal.show').forEach(m => fermerModal(m.id)); allerA('seance'); choisirModeSeance('muscu'); renderApp(); });
  z.dos = await mesurer('.hx--pivot > .cp-bouton');
  await page.evaluate(() => { renderStatsMuscu(); voirDetailHistorique(musculationHistorique[0].id); });
  z.courbe = await mesurer('#historique-detail-modal .hd-exo-courbe');
  await page.evaluate(() => { document.querySelectorAll('.modal.show').forEach(m => fermerModal(m.id)); renderStatsMuscu(); ouvrirHistoriqueExercice(musculationHistorique[0].exercices[0].exerciceId); });
  await page.waitForTimeout(900);
  z.puce = await mesurer('#fiche-exercice-modal .fh-chip');
  z.agrandir = await mesurer('#fiche-exercice-modal .fh-agrandir');
  await page.evaluate(async () => { document.querySelectorAll('.modal.show').forEach(m => fermerModal(m.id)); await demarrerSeance('p1'); });
  await page.waitForTimeout(700);
  z.nom = await mesurer('button.session-exo-nom');
  z.prec = await mesurer('.serie-prec');
  await page.evaluate(() => { musculationSessionActive = null; sauvegarderSessionActive(); afficherVueSeance(); });
  for (const [nom, zone] of Object.entries(z)) {
    assert.ok(zone, 'bouton introuvable : ' + nom);
    // « Préc. » tient dans la ligne d'une série, haute de 38 px.
    const mini = nom === 'prec' ? 38 : 44;
    assert.ok(zone[0] >= 44 && zone[1] >= mini, `${nom} : zone de ${zone[0]} × ${zone[1]} px`);
  }
}));

test("Progrès › Musculation : le graphique des groupes musculaires affiche le nom de chaque groupe", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const t = todayStr(), tous = toutesLesExercices();
    // Une séance qui touche dix groupes musculaires.
    const groupes = [...new Set(tous.map(e => e.groupe))].filter(g => GROUPES_MUSCULAIRES[g]).slice(0, 10);
    const debut = Date.now() - 864e5;
    musculationHistorique = [{ id: 'h1', programmeNom: 'Complet', date: shiftDate(t, -1), debut, fin: debut + 36e5, dureeMin: 60, maj: debut,
      exercices: groupes.map(g => ({ exerciceId: tous.find(e => e.groupe === g).id, nom: 'x', series: [{ poids: 20, reps: 10, fait: true }] })) }];
    sauvegarderHistorique();
    if (typeof invaliderHistorique === 'function') invaliderHistorique();
    choisirPeriodeStats('30'); allerA('stats'); choisirOngletStats('muscu');
    await new Promise(ok => setTimeout(ok, 700));
    const g = window.muscuGroupeChartInstance;
    // Le graphique est dans une section repliée : on l'ouvre, comme pour le lire.
    g.canvas.closest('details').open = true;
    await new Promise(ok => setTimeout(ok, 400));
    return { groupes: groupes.length, etiquettes: g.data.labels.length, affichees: g.scales.y.ticks.length, sansSaut: g.options.scales.y.ticks.autoSkip === false,
      police: g.options.scales.y.ticks.font.size, hauteur: g.canvas.parentElement.getBoundingClientRect().height };
  });
  assert.equal(r.groupes, 10);
  assert.equal(r.etiquettes, 10);
  assert.equal(r.affichees, 10, 'un nom par barre');
  assert.equal(r.sansSaut, true);
  assert.ok(r.police >= 11);
  assert.ok(r.hauteur >= 10 * 26, `hauteur ${r.hauteur}`);
}));

test('objectif adapté : réservé à Pro (cadenas et fenêtre Pro pour un compte gratuit, actif pour un fondateur)', () => avecAppli({}, async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-04T09:00:00'));
  await installerFauxPro(page, null);
  const r = await page.evaluate(async () => {
    userProfile.height = 180; userProfile.age = 30; userProfile.gender = 'm';
    const auj = todayStr();
    for (let k = 56; k >= 1; k--) {
      const j = getDay(shiftDate(auj, -k));
      j.meals.lunch.push({ name: 'Repas', grams: 500, kcal: 2000, p: 150, c: 200, f: 60 });
      if (k % 2 === 0) j.weight = Math.round((85 - (56 - k) * 0.5 / 7) * 10) / 10;
    }
    saveData();
    await chargerAbonnementPro();
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show'));
    allerA('reglages'); renderApp();
    const res = { acces: accesPro(), correction: computeTargets(getDay(auj), auj).correction,
      verrou: document.getElementById('vitrine-ajustement-pro') && document.getElementById('vitrine-ajustement-pro').textContent, caseLibre: !!document.getElementById('vitrine-ajustement') };
    document.getElementById('vitrine-ajustement-pro').click();
    res.fenetre = document.getElementById('pro-modal').classList.contains('show') ? document.querySelector('#pro-contenu .pro-raison').textContent : null;
    res.avantage = document.getElementById('pro-contenu').textContent.includes("Objectif adapté à ta balanceCorrigé chaque lundi d'après tes repas notés et tes pesées");
    fermerModal('pro-modal');
    window.__pro.etat = { formule: 'fondateur', statut: 'actif', fin: null };
    await chargerAbonnementPro();
    res.fondateur = { acces: accesPro(), correction: computeTargets(getDay(auj), auj).correction, case: !!document.getElementById('vitrine-ajustement'), cadenas: !!document.getElementById('vitrine-ajustement-pro') };
    return res;
  });
  assert.equal(r.acces, false);
  assert.equal(r.correction, 0, 'compte gratuit : la formule seule');
  assert.match(r.verrou, /^Ajuster d'après ma balanceProAvec Pro, ton objectif est corrigé chaque lundi/);
  assert.equal(r.caseLibre, false);
  assert.equal(r.fenetre, "L'objectif adapté à ta balance fait partie de Pro.");
  assert.equal(r.avantage, true, 'listé dans les avantages de Pro');
  assert.equal(r.fondateur.acces, true);
  assert.ok(r.fondateur.correction > 0, 'Pro : l\'ajustement s\'applique');
  assert.deepEqual([r.fondateur.case, r.fondateur.cadenas], [true, false]);
}));

test('objectif adapté : un historique par semaine, gardé dans le profil, figé une fois la semaine passée, visible dans Ta journée', () => avecAppli({}, async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-04T09:00:00'));
  const r = await page.evaluate(() => {
    userProfile.height = 180; userProfile.age = 30; userProfile.gender = 'm';
    const auj = todayStr();
    for (let k = 56; k >= 1; k--) {
      const j = getDay(shiftDate(auj, -k));
      j.meals.lunch.push({ name: 'Repas', grams: 500, kcal: 2000, p: 150, c: 200, f: 60 });
      if (k % 2 === 0) j.weight = Math.round((85 - (56 - k) * 0.5 / 7) * 10) / 10;
    }
    saveData();
    currentDate = auj; renderApp();
    const h = userProfile.ajustements;
    const res = { semaines: h.map(x => x.l), rec: h.map(x => !!x.rec), fidele: h.every(x => { const a = correctionMaintenance(x.l); return a.kcal === x.k && a.reelle === x.r && a.jours === x.j && a.pesees === x.p; }) };
    ouvrirDepense();
    const d = document.getElementById('hist-ajust');
    res.liste = d ? [...d.querySelectorAll('li')].map(li => li.textContent) : null;
    fermerModal('depense-modal');
    return res;
  });
  // Les semaines déjà notées sont reconstituées (marquées), la semaine en cours est la vraie.
  assert.deepEqual(r.semaines, ['2026-09-28', '2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26', '2026-11-02']);
  assert.deepEqual(r.rec, [true, true, true, true, true, false]);
  assert.equal(r.fidele, true, 'chaque ligne reprend l\'ajustement appliqué cette semaine-là');
  assert.equal(r.liste.length, 6);
  assert.match(r.liste[0], /^Cette semaine\+\d+\skcaldépense réelle 2\s5\d\d$/);
  assert.match(r.liste[1], /^Sem\. du 26 oct\.\+\d+\skcaldépense réelle /);

  // Une semaine plus tard : la nouvelle s'ajoute. Changer de vieux repas ne réécrit pas les semaines passées.
  await page.clock.setFixedTime(new Date('2026-11-11T09:00:00'));
  const r2 = await page.evaluate(() => {
    const avant = JSON.stringify(userProfile.ajustements);
    for (let d = '2026-10-12'; d <= '2026-10-31'; d = shiftDate(d, 1)) { getDay(d).meals.lunch[0].kcal = 1600; saveData(d); }
    const recalcul = correctionMaintenance('2026-11-02').kcal;
    currentDate = todayStr(); renderApp();
    const h = userProfile.ajustements;
    return { avantInchange: JSON.stringify(h.slice(0, -1)) === avant, recalcul, garde: h[h.length - 2].k, nouvelle: [h[h.length - 1].l, !!h[h.length - 1].rec], stockee: JSON.parse(localStorage.getItem(PROFILE_KEY)).ajustements.length === h.length };
  });
  assert.equal(r2.avantInchange, true, 'les semaines passées restent comme elles ont été appliquées');
  assert.notEqual(r2.recalcul, r2.garde, 'recalculée aujourd\'hui, la semaine du 2 novembre aurait changé');
  assert.deepEqual(r2.nouvelle, ['2026-11-09', false]);
  assert.equal(r2.stockee, true, 'gardé dans le profil enregistré (donc synchronisé)');
}));

test('Administration : l\'historique de l\'objectif adapté d\'un compte, semaine par semaine', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page, () => ({
    'rpc:admin_liste_comptes': [{ utilisateur: 'admin', email: 'moi@x.fr', maj: Date.now(), nb_journees: 40 }, { utilisateur: 'a1', email: 'alice@x.fr', maj: Date.now(), nb_journees: 60 }],
    'table:profil': { donnees: { ajustementBalance: false, ajustements: [
      { l: '2026-10-26', k: 200, r: 2500, f: 2300, j: 27, p: 13, rec: 1 },
      { l: '2026-11-02', k: -140, r: 2130, f: 2270, j: 28, p: 14 }] } }
  }));
  const r = await page.evaluate(async () => {
    allerA('admin');
    await chargerAdmin();
    ouvrirCompteAdmin('a1');
    await new Promise(ok => setTimeout(ok, 100));
    const c = document.getElementById('admin-ajustement');
    return { lignes: [...c.querySelectorAll('tbody tr')].map(tr => [...tr.cells].map(td => td.textContent)), pied: c.querySelector('.adm-ajust-pied').textContent,
      demande: window.__appels.filter(a => a[1] === 'profil').map(a => a[3]) };
  });
  assert.deepEqual(r.lignes, [
    ['2 nov.', '−140 kcal', '2 130', '2 270', '28 · 14'],
    ['26 oct.*', '+200 kcal', '2 500', '2 300', '27 · 13']]);
  assert.match(r.pied, /^Réglage : désactivé par l'utilisateur ; ne s'applique qu'avec Pro\. \* semaine reconstituée/);
  assert.ok(r.demande.some(f => JSON.stringify(f) === JSON.stringify([['eq', 'utilisateur', 'a1']])), JSON.stringify(r.demande));
}));

test('photo IA : Gemini mesure (unités, volume × densité), trois estimations en une demande, la médiane, puis le haut de la marge', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    geminiKey = 'cle-test';
    changerReglageIA('web', false);   // les estimations seules, sans valeurs cherchées en ligne
    let envoi = null;
    const estimation = (riz, pomme, huile) => JSON.stringify({ type: 'aliment', echelle: 'assiette ~26 cm', aliments: [
      { name: 'Riz cuit', surface_cm2: 120, hauteur_cm: 2.5, volume_ml: riz, densite: 0.8, grams: 999, marge: 25, kcal100: 130, p100: 2.7, c100: 28, f100: 0.3 },
      { name: 'Pomme', unites: 1, poids_unite: pomme, grams: 999, marge: 2, kcal100: 52, p100: 0.3, c100: 14, f100: 0.2 },
      { name: 'Huile d\'olive', volume_ml: huile, densite: 0.92, grams: 10, kcal100: 900, p100: 0, c100: 0, f100: 100 }] });
    window.geminiCandidats = async (parts, type, n) => {
      envoi = { texte: parts[0].text, type, n };
      return [estimation(250, 170, 10),
        // La deuxième voit un aliment de plus, et une densité impossible pour l'huile : le poids donné reprend.
        JSON.stringify({ type: 'aliment', aliments: [
          { name: 'Riz basmati cuit', volume_ml: 200, densite: 0.8, grams: 160, marge: 30, kcal100: 130, p100: 2.7, c100: 28, f100: 0.3 },
          { name: 'Pomme', unites: 1, poids_unite: 190, marge: 10, kcal100: 52, p100: 0.3, c100: 14, f100: 0.2 },
          { name: 'Huile d\'olive', volume_ml: 12, densite: 920, grams: 11, kcal100: 900, p100: 0, c100: 0, f100: 100 },
          { name: 'Persil', grams: 2, kcal100: 36, p100: 3, c100: 6, f100: 1 }] }),
        estimation(300, 180, 14)];
    };
    ouvrirModal('ai-modal', true);
    document.getElementById('ai-description').value = 'du riz, une pomme et un filet d\'huile';
    await analyserRepasGemini();
    const res = {
      envoi: { type: envoi.type, n: envoi.n, mesure: /Mesure avant d'estimer/.test(envoi.texte) && /"volume_ml": number ou null/.test(envoi.texte) && /"poids_unite": number ou null/.test(envoi.texte) && /"marge": number/.test(envoi.texte) },
      retenus: detectedBufferGemini.map(a => [a.name, a.estime, a.marge, a.grams, a.nbEstimations]),
      lignes: [...document.querySelectorAll('#detected-ingredients-list .detected-row')].map(l => [l.querySelector('span').textContent.replace(/\s/g, ' '), l.querySelector('input').value]),
      astuce: document.getElementById('ai-astuce-photo').textContent
    };
    activeMealId = 'lunch';
    ajouterIngredientsGemini();
    res.repas = getDay(currentDate).meals.lunch.map(i => [i.name, i.grams, Math.round(i.kcal)]);
    // Une seule estimation (modèle sans réponses multiples) : la même chaîne de calcul.
    window.geminiCandidats = async () => [estimation(250, 170, 10)];
    ouvrirModal('ai-modal', true);
    await analyserRepasGemini();
    res.seule = detectedBufferGemini.map(a => [a.name, a.estime, a.nbEstimations]);
    res.ligneSeule = document.querySelector('#detected-ingredients-list .detected-row span').textContent.replace(/\s/g, ' ');
    return res;
  });
  assert.deepEqual(r.envoi, { type: 'photo', n: 3, mesure: true });
  // Riz : 200, 160, 240 g → médiane 200 g, marge médiane 25 % → 250 g. Pomme : 170, 180, 190 → 180 g ; marges 2, 10, 2 → 2, remontée à 5 %.
  // Huile : 9,2 g, 11 g (densité impossible), 12,9 g → 11 g, marge 20 % par défaut. Le persil, vu une seule fois, ne reste pas.
  assert.deepEqual(r.retenus, [['Riz cuit', 200, 25, 250, 3], ['Pomme', 180, 5, 189, 3], ['Huile d\'olive', 11, 20, 13, 3]]);
  assert.deepEqual(r.lignes[0], ['Riz cuitÀ vérifier · estimé≈ 250 ml × 0,8 g/ml → 200 g · +25 % · médiane de 3', '250']);
  assert.deepEqual(r.lignes[1], ['PommeÀ vérifier · estimé1 × 180 g → 180 g · +5 % · médiane de 3', '189']);
  assert.match(r.astuce, /^Prends la photo un peu de biais/);
  assert.deepEqual(r.repas, [['Riz cuit', 250, 325], ['Pomme', 189, 98], ['Huile d\'olive', 13, 117]]);
  assert.deepEqual(r.seule, [['Riz cuit', 200, 1], ['Pomme', 170, 1], ['Huile d\'olive', 9, 1]]);
  assert.equal(r.ligneSeule, 'Riz cuitÀ vérifier · estimé≈ 250 ml × 0,8 g/ml → 200 g · +25 %');
}));

test('Gemini : trois réponses demandées en une requête ; si le modèle refuse, une seule, et il s\'en souvient', () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    geminiKey = 'cle-test'; userProfile.accordIA = true; iaServeur = null;
    const corps = [];
    let refuse = true;
    window.fetch = async (url, o) => {
      const b = JSON.parse(o.body); corps.push(b.generationConfig || null);
      if (b.generationConfig && refuse) return new Response(JSON.stringify({ error: { message: 'Multiple candidates is not enabled for this model' } }), { status: 400 });
      const n = b.generationConfig ? b.generationConfig.candidateCount : 1;
      return new Response(JSON.stringify({ candidates: Array.from({ length: n }, (_, k) => ({ content: { parts: [{ text: 'réponse ' + k }] } })) }), { status: 200 });
    };
    const res = {};
    res.refus = await geminiCandidats([{ text: 'x' }], 'photo', 3);
    res.ensuite = await geminiCandidats([{ text: 'x' }], 'photo', 3);
    localStorage.removeItem('mc_ia_une_reponse'); refuse = false;
    res.trois = await geminiCandidats([{ text: 'x' }], 'photo', 3);
    res.simple = await geminiGenerate([{ text: 'x' }]);
    res.corps = corps;
    return res;
  });
  assert.deepEqual(r.refus, ['réponse 0']);
  assert.deepEqual(r.ensuite, ['réponse 0']);
  assert.deepEqual(r.trois, ['réponse 0', 'réponse 1', 'réponse 2']);
  assert.equal(r.simple, 'réponse 0');
  assert.deepEqual(r.corps, [{ candidateCount: 3 }, null, null, { candidateCount: 3 }, null], 'après un refus, plus de demande multiple pour ce modèle');
}));


/* ---------- Atlas musculaire 3D ---------- */
test("app iPhone : quand le clavier s'ouvre ou se ferme, la feuille d'ajout ne bouge pas (le clavier passe par-dessus son bas)", () => avecAppli({ animations: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    document.documentElement.classList.add('app-ios');
    ouvrirFeuilleRepas('lunch');
    await new Promise(ok => setTimeout(ok, 800));
    const c = document.querySelector('#feuille-repas .feuille-contenu');
    const suivre = async () => { const hauts = []; for (let i = 0; i < 12; i++) { hauts.push(c.getBoundingClientRect().top); await new Promise(ok => setTimeout(ok, 40)); } return hauts; };
    const depart = c.getBoundingClientRect().top;
    hauteurClavier(336);
    const montee = await suivre();
    hauteurClavier(0);
    const descente = await suivre();
    return { depart, montee, descente };
  });
  // Grande feuille : le clavier passe par-dessus son bas, elle ne bouge plus du tout.
  assert.ok(r.montee.concat(r.descente).every(h => Math.abs(h - r.depart) <= 2), 'le haut de la feuille bouge : ' + r.montee.concat(r.descente).map(Math.round).join(' '));
}));

test("séance : un glissement arrivé au seuil remplace ou retire l'exercice même si l'iPhone le finit par « pointercancel »", () => avecAppli({}, async ({ page, dialogues }) => {
  const r = await page.evaluate(async () => {
    const exo = toutesLesExercices().find(e => /squat/i.test(e.nom) && e.materiel === 'barre');
    musculationProgrammes = [{ id: 'p1', nom: 'Jambes', creeLe: Date.now(), maj: Date.now(), exercices: [{ exerciceId: exo.id, series: [{ poids: 60, reps: 8 }] }] }];
    sauvegarderProgrammes(); allerA('seance'); choisirModeSeance('muscu'); renderApp(); await demarrerSeance('p1');
    await new Promise(ok => setTimeout(ok, 300));
    const glisser = (dx) => {
      const e = document.querySelector('.session-exo-entete'), b = e.getBoundingClientRect();
      const x = b.left + 20, y = b.top + b.height / 2, o = { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true };
      e.dispatchEvent(new PointerEvent('pointerdown', { ...o, clientX: x, clientY: y }));
      for (let k = 1; k <= 10; k++) e.dispatchEvent(new PointerEvent('pointermove', { ...o, clientX: x + dx * k / 10, clientY: y }));
      e.dispatchEvent(new PointerEvent('pointercancel', { ...o, clientX: 0, clientY: 0 }));
    };
    glisser(220);
    await new Promise(ok => setTimeout(ok, 200));
    const picker = document.getElementById('picker-exercices-modal').classList.contains('show') && pickerMode === 'session-remplacer';
    return { picker };
  });
  assert.ok(r.picker, 'glisser à droite jusqu\'au seuil ouvre « Remplacer » même terminé par pointercancel');
}));

test("séance en cours : en tenant un exercice près du bas de l'écran, la page défile toute seule et on le pose plus loin sans le lâcher", () => avecAppli({}, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await page.evaluate(() => {
    allerA('seance'); choisirModeSeance('muscu');
    musculationSessionActive = { programmeId: null, programmeNom: null, debut: Date.now(), notes: '',
      exercices: toutesLesExercices().slice(0, 14).map(e => ({ exerciceId: e.id, nom: e.nom, series: [{ poids: 40, reps: 10 }, { poids: 40, reps: 10 }] })) };
    sauvegarderSessionActive(); renderSeance();
  });
  const avant = await page.evaluate(() => musculationSessionActive.exercices.map(e => e.exerciceId));
  await page.locator('#session-exercices-container .session-exo-entete').first().evaluate(el => el.scrollIntoView({ block: 'center' }));
  const b = await page.locator('#session-exercices-container .session-exo-nom').first().boundingBox();
  const x = b.x + 20, y = b.y + b.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.waitForTimeout(600);
  const haut0 = await page.evaluate(() => window.scrollY);
  // Le doigt descend tout en bas de l'écran et y reste.
  for (let k = 1; k <= 10; k++) await page.mouse.move(x, y + (585 - y) * k / 10);
  await page.waitForTimeout(1500);
  const haut1 = await page.evaluate(() => window.scrollY);
  await page.mouse.up(); await page.waitForTimeout(300);
  const ordre = await page.evaluate(() => musculationSessionActive.exercices.map(e => e.exerciceId));
  assert.ok(haut1 > haut0 + 150, `la page défile pendant qu'on tient l'exercice (${haut0} → ${haut1})`);
  assert.ok(ordre.indexOf(avant[0]) >= 8, 'le premier exercice est posé bien plus bas : position ' + ordre.indexOf(avant[0]));
}));

test("app iPhone : une fenêtre avec un champ (ex. « Lancer un défi ») ne retombe pas puis remonte quand le clavier s'ouvre", () => avecAppli({ animations: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    document.documentElement.classList.add('app-ios');
    const m = document.getElementById('modal-defi');
    m.classList.add('show');
    await new Promise(ok => setTimeout(ok, 900));
    const c = m.querySelector('.modal-content');
    const suivre = async () => { const hauts = []; for (let i = 0; i < 12; i++) { hauts.push(c.getBoundingClientRect().top); await new Promise(ok => setTimeout(ok, 40)); } return hauts; };
    const depart = c.getBoundingClientRect().top;
    hauteurClavier(480);   // assez haut pour que la fenêtre doive rétrécir
    const montee = await suivre();
    hauteurClavier(0);
    const descente = await suivre();
    return { depart, montee, descente, hauteur: c.getBoundingClientRect().height };
  });
  assert.ok(Math.max(...r.montee) <= r.depart + 2, 'la fenêtre retombe avant de remonter : ' + r.depart + ' → ' + r.montee.map(Math.round).join(' '));
  assert.ok(Math.min(...r.descente) >= -2, 'la fenêtre sort par le haut : ' + r.descente.map(Math.round).join(' '));
}));

test("icône d'un aliment : le mot principal décide (premier mot-clé du nom), noms anglais reconnus ; toucher l'icône du journal la change pour cet aliment", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const auto = ['Alpro Dessert chocolat', 'Lait chocolaté protéiné', 'Skyr Pomme Cuite', 'Tagliatelle saumon', 'Salade de poulet', 'White grapes', 'Chicken breast', 'Pinsa à garnir', 'Riz au lait', 'Pain au chocolat'].map(iconeAliment);
    getDay(currentDate).meals.lunch = [{ name: 'Plat mystère', grams: 100, unite: 'g', kcal: 100, p: 5, c: 10, f: 3 }];
    allerA('repas'); renderApp();
    const b = document.querySelector('#meals-container button.food-initiale--icone');
    const avant = b && b.textContent;
    b.click();
    await new Promise(ok => setTimeout(ok, 200));
    const ouverte = document.getElementById('icone-aliment-modal').classList.contains('show');
    [...document.querySelectorAll('#icone-aliment-grille .icone-choix')].find(x => x.textContent === '🍕').click();
    await new Promise(ok => setTimeout(ok, 200));
    const apres = document.querySelector('#meals-container button.food-initiale--icone').textContent;
    return { auto, avant, ouverte, apres, ailleurs: iconeAliment('plat  MYSTÈRE'), garde: JSON.parse(JSON.stringify(userProfile.iconesAliments || {})) };
  });
  assert.deepEqual(r.auto, ['🍮', '🥛', '🥣', '🍝', '🥗', '🍇', '🍗', '🍕', '🍮', '🥐']);
  assert.deepEqual([r.avant, r.ouverte, r.apres, r.ailleurs], ['🍽️', true, '🍕', '🍕']);
  assert.deepEqual(r.garde, { 'plat mystere': '🍕' }, "le choix est retenu par nom d'aliment, dans le profil");
}));

test("icônes des aliments : presque toutes les recettes et tous leurs ingrédients courants ont la leur ; un mot « contenant » (boulettes de…, crème de…) ne décide pas", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    if (typeof chargerRecettes === 'function') { try { await chargerRecettes(); } catch (e) {} }
    const R = RECETTES_ASKESIS, ing = {};
    R.forEach(x => (x.ingredients || []).forEach(i => { ing[i.nom] = (ing[i.nom] || 0) + 1; }));
    const sansIng = Object.entries(ing).filter(([n]) => iconeAlimentAuto(n) === '🍽️');
    return { total: R.length, sansRecette: R.filter(x => iconeAlimentAuto(x.nom) === '🍽️').length,
      ingredients: Object.keys(ing).length, sansIngPoids: sansIng.reduce((a, [, c]) => a + c, 0),
      contenants: ['Boulettes de thon', 'Pain de viande', 'Crème de pois chiches', 'Boulettes de bœuf', 'Crème'].map(iconeAlimentAuto) };
  });
  assert.ok(r.total > 1500 && r.sansRecette <= 20, `${r.sansRecette} recettes sans icône sur ${r.total}`);
  assert.ok(r.sansIngPoids <= 20, `${r.sansIngPoids} usages d'ingrédients sans icône`);
  assert.deepEqual(r.contenants, ['🐟', '🥩', '🫘', '🥩', '🥛']);
}));

test("code-barres : ouvert sans clavier ; un code complet collé ou tapé se cherche tout seul ; « Coller » colle le presse-papiers et cherche", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const cherches = [];
    window.chercherProduitOFFParCode = async c => { cherches.push(c); };
    window.startScanner = () => {};
    ouvrirBarcode('lunch');
    await new Promise(ok => setTimeout(ok, 200));
    const i = document.getElementById('manual-barcode-input'), b = document.getElementById('btn-code-manuel');
    const res = { focus: document.activeElement === i, bouton: b.textContent, valides: ['3017620422003', '96385074', '012345678905', '3017620422004', '12345'].map(codeBarreComplet) };
    i.value = '301762042200'; i.dispatchEvent(new Event('input')); await new Promise(ok => setTimeout(ok, 50));
    res.incomplet = cherches.length; res.bouton2 = b.textContent;
    i.value = '3017620422003'; i.dispatchEvent(new Event('input')); await new Promise(ok => setTimeout(ok, 50));
    res.apresSaisie = cherches.slice();
    i.value = ''; codeBarreSaisi();
    Object.defineProperty(navigator, 'clipboard', { value: { readText: async () => ' 5449000000996\n' }, configurable: true });
    await actionCodeManuel();
    res.apresCollage = cherches.slice(); res.champ = i.value;
    return res;
  });
  assert.equal(r.focus, false, 'pas de clavier sous la caméra');
  assert.deepEqual([r.bouton, r.bouton2], ['Coller', 'Chercher']);
  assert.deepEqual(r.valides, ['3017620422003', '96385074', '012345678905', null, null]);
  assert.equal(r.incomplet, 0, 'un code incomplet ne part pas');
  assert.deepEqual(r.apresSaisie, ['3017620422003']);
  assert.deepEqual([r.apresCollage, r.champ], [['3017620422003', '5449000000996'], '5449000000996']);
}));

test("app iPhone : la fenêtre d'analyse IA ne remonte pas de toute la hauteur du clavier quand on touche la description (au plus la moitié, en douceur)", () => avecAppli({ animations: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    document.documentElement.classList.add('app-ios');
    ouvrirModal('ai-modal', true);
    await new Promise(ok => setTimeout(ok, 900));
    const c = document.querySelector('#ai-modal .modal-content'), depart = c.getBoundingClientRect().top;
    hauteurClavier(336);
    const hauts = [];
    for (let k = 0; k < 14; k++) { hauts.push(c.getBoundingClientRect().top); await new Promise(ok => setTimeout(ok, 40)); }
    hauteurClavier(0);
    return { depart, hauts, bas: c.getBoundingClientRect().bottom };
  });
  assert.ok(Math.max(...r.hauts) <= r.depart + 2, 'elle ne retombe pas : ' + r.hauts.map(Math.round).join(' '));
  assert.ok(r.depart - Math.min(...r.hauts) <= 336 / 2 + 2, `elle monte au plus de la moitié du clavier (336 px), centrée comme sur le site (${Math.round(r.depart)} → ${Math.round(Math.min(...r.hauts))})`);
}));

test("blocage : un verrou d'écran resté sans fenêtre visible se lève au premier toucher, est noté, et la barre d'onglets revient ; une vraie fenêtre ouverte le garde", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const notes = []; const orig = noterErreur; noterErreur = (t, m) => notes.push(t);
    document.querySelectorAll('.modal.show').forEach(m => fermerModal(m.id)); fermerFeuilles();
    const res = {};
    ouvrirModal('ai-modal', true);
    document.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
    res.avecFenetre = document.body.classList.contains('couche-ouverte');
    fermerModal('ai-modal');
    // La fenêtre disparaît sans passer par fermerModal (cas à risque) :
    document.body.classList.add('couche-ouverte');
    const m = document.getElementById('ai-modal'); m.classList.add('show'); m.style.display = 'none';
    document.dispatchEvent(new TouchEvent('touchstart', { bubbles: true }));
    res.leve = !document.body.classList.contains('couche-ouverte');
    res.showRetire = !m.classList.contains('show');
    m.style.display = '';
    res.notes = notes.slice(); noterErreur = orig;
    return res;
  });
  assert.equal(r.avecFenetre, true, 'une fenêtre visible garde le verrou');
  assert.equal(r.leve, true, 'le verrou orphelin est levé');
  assert.equal(r.showRetire, true);
  assert.deepEqual(r.notes, ['verrou']);
}));

test("séance : glisser « Remplacer » ouvre la liste, et le doigt qui se lève sur son fond ne la referme plus ; un vrai toucher sur le fond la ferme", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const exo = toutesLesExercices().find(e => /squat/i.test(e.nom) && e.materiel === 'barre');
    musculationProgrammes = [{ id: 'p1', nom: 'Jambes', creeLe: Date.now(), maj: Date.now(), exercices: [{ exerciceId: exo.id, series: [{ poids: 60, reps: 8 }] }] }];
    sauvegarderProgrammes(); allerA('seance'); choisirModeSeance('muscu'); renderApp(); await demarrerSeance('p1');
    await new Promise(ok => setTimeout(ok, 300));
    const toucher = (type, cible, x, y) => {
      const t = new Touch({ identifier: 3, target: cible, clientX: x, clientY: y });
      cible.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [t], changedTouches: [t] }));
    };
    const e = document.querySelector('.session-exo-entete'), b = e.getBoundingClientRect();
    const x = b.left + 20, y = b.top + b.height / 2, o = { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true };
    toucher('touchstart', e, x, y);
    e.dispatchEvent(new PointerEvent('pointerdown', { ...o, clientX: x, clientY: y }));
    for (let k = 1; k <= 10; k++) e.dispatchEvent(new PointerEvent('pointermove', { ...o, clientX: x + 22 * k, clientY: y }));
    e.dispatchEvent(new PointerEvent('pointerup', { ...o, clientX: x + 220, clientY: y }));
    const m = document.getElementById('picker-exercices-modal');
    const fond = document.elementFromPoint(3, 3);
    // Le doigt se lève : l'iPhone envoie « touchend » à l'élément où il avait commencé.
    toucher('touchend', e, 3, 3);
    await new Promise(ok => setTimeout(ok, 100));
    const resteOuverte = m.classList.contains('show') && pickerMode === 'session-remplacer';
    // Un vrai toucher sur le fond, lui, la ferme.
    toucher('touchstart', fond, 3, 3); toucher('touchend', fond, 3, 3);
    return { fondEstModale: fond === m, resteOuverte, fermee: !m.classList.contains('show') };
  });
  assert.ok(r.fondEstModale, 'le point (3,3) est bien le fond de la liste');
  assert.ok(r.resteOuverte, 'la liste ouverte par le glissement reste ouverte');
  assert.ok(r.fermee, 'un toucher commencé et fini sur le fond la ferme');
}));

test("fiche d'un gymbro : qui mène cette semaine, régularité sur 8 semaines, ses records, ce qu'il travaille, duel resserré et séances détaillées", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const bench = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    const squat = toutesLesExercices().find(e => /squat/i.test(e.nom) && e.materiel === 'barre');
    const seance = (date, poids, exos) => ({ id: 's' + date + poids, date, programmeNom: 'Push', dureeMin: 55,
      exercices: exos.map(ex => ({ exerciceId: ex.id, series: [{ poids, reps: 5, fait: true }, { poids, reps: 5, fait: true }] })) });
    const auj = todayStr();
    musculationHistorique = [seance(auj, 80, [bench, squat]), seance(decalerJours(auj, -9), 75, [bench])];
    // Deux séances aujourd'hui pour lui : il mène la semaine quel que soit le jour (même un lundi).
    const siennes = [seance(auj, 100, [bench, squat]), Object.assign(seance(auj, 95, [bench]), { id: 'bis' }), seance(decalerJours(auj, -2), 90, [bench, squat]), seance(decalerJours(auj, -20), 85, [bench, squat])];
    sessionUtilisateur = { id: 'u', email: 'moi@exemple.fr' }; monPseudo = { pseudo: 'jamal' };
    gymbroLiensActifs = true; gymbroLiens = [{ pseudo: 'carl', sens: 'envoyee', statut: 'acceptee' }];
    supa = { rpc: async (nom) => nom === 'gymbro_seances' ? { data: siennes.map(d => ({ donnees: d })), error: null } : { data: [], error: null } };
    ouvrirModal('gymbro-modal', true);
    await comparerGymbro('carl');
    const c = document.getElementById('gymbro-comparaison'), t = sel => [...c.querySelectorAll(sel)].map(e => e.textContent.replace(/\s+/g, ' ').trim());
    return { sections: t('.gb-sec'), verdict: t('.gsem-verdict')[0], colonnes: c.querySelectorAll('.greg-c').length, records: t('.grec-l b'),
      muscles: t('.gmu:not(.gmu-tete) > span:first-child'), duel: t('.gduel-bilan')[0], ecart: t('.gecart'), exos: t('.gseance li span') };
  });
  assert.deepEqual(r.sections, ['Cette semaine', 'Régularité · 8 semaines', 'Ses records · 30 jours', "Ce qu'il travaille · 30 jours", 'Vos exercices communs', 'Ses dernières séances']);
  assert.match(r.verdict, /@carl mène/);
  assert.equal(r.colonnes, 8);
  assert.ok(r.records.some(x => /Développé couché/.test(x)), 'son record au développé couché : ' + r.records);
  assert.ok(r.muscles.length >= 1);
  assert.match(r.duel, /@carl est devant/);
  assert.ok(r.ecart.every(x => /^−\d+ kg$/.test(x)), 'écart en kg : ' + r.ecart);
  assert.ok(r.exos.includes('Développé couché avec barre'));
}));

test("app iPhone : une fenêtre ouverte gèle la page derrière (le clavier ne la fait plus défiler) et le défilement natif est coupé puis rendu", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    window.AppNatif = undefined;
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    document.documentElement.classList.add('app-ios');
    allerA('seance'); choisirModeSeance('cardio'); renderApp();
    document.body.style.minHeight = '4000px';
    window.scrollTo(0, 300); await attendre(50);
    ouvrirModal('modal-cardio', true); await attendre(50);
    // L'iPhone fait défiler la vue pour montrer le champ touché (la vue elle-même, pas une demande de l'appli) :
    defilerVrai(0, 700); await attendre(80);
    const pendant = { vue: window.scrollY, page: Math.round(document.body.getBoundingClientRect().top), lue: defilementPage() };
    fermerModal('modal-cardio'); await attendre(50);
    const rendu = window.scrollY;
    window.scrollTo(0, 900); await attendre(80);
    return { pendant, rendu, apres: window.scrollY };
  });
  // La page est figée à sa place (vue en haut, page décalée de ses 300 px) : iOS n'a plus de défilement
  // à prendre en compte, le curseur d'un champ de fenêtre est dessiné à sa place.
  assert.deepEqual(r.pendant, { vue: 0, page: -300, lue: 300 }, 'la page reste où elle était tant que la fenêtre est ouverte');
  assert.equal(r.rendu, 300, 'fenêtre fermée, la page retrouve son défilement');
  assert.equal(r.apres, 900, 'puis défile de nouveau');
}));

test("app iPhone : page figée sous une fenêtre — changer d'onglet en la fermant ouvre le nouvel écran en haut, un élément amené en vue juste après la fermeture vient bien, le bandeau du haut ne se déplie pas derrière la fenêtre, et l'app reçoit « tenir la vue en haut »", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const res = {};
    document.body.style.minHeight = '4000px';
    allerA('repas'); await attendre(50);
    // 1. Fermer puis changer d'onglet (rejoindre une séance, lancer un programme depuis une fenêtre).
    window.scrollTo(0, 600); await attendre(80);
    const replieAvant = document.querySelector('.app-bar').classList.contains('app-bar--compact');
    ouvrirModal('sync-info-modal'); await attendre(120);
    res.figee = { position: document.body.style.position, vue: window.scrollY, lue: defilementPage() > 500 };
    res.bandeauStable = document.querySelector('.app-bar').classList.contains('app-bar--compact') === replieAvant && replieAvant === true;
    res.gel = window.__appelsNatifs.filter(a => a[0] === 'Onglets' && a[1] === 'gelerDefilement').map(a => a[2]).pop();
    fermerModal('sync-info-modal'); allerA('seance'); await attendre(150);
    res.fermePuisOnglet = { ecran: ecranActif, y: window.scrollY, position: document.body.style.position };
    // 2. Changer d'onglet puis fermer.
    allerA('repas'); await attendre(50); window.scrollTo(0, 600); await attendre(80);
    ouvrirModal('sync-info-modal'); await attendre(120);
    allerA('seance'); fermerModal('sync-info-modal'); await attendre(150);
    res.ongletPuisFerme = { ecran: ecranActif, y: window.scrollY };
    // 3. Fermer puis amener un élément de la page en vue (le repas où l'on vient d'ajouter).
    allerA('repas'); await attendre(50); window.scrollTo(0, 0); await attendre(80);
    ouvrirModal('sync-info-modal'); await attendre(120);
    fermerModal('sync-info-modal');
    const cible = document.createElement('div'); cible.style.cssText = 'height:40px'; document.querySelector('#ecran-repas').appendChild(cible);
    cible.scrollIntoView({ block: 'start' }); await attendre(200);
    res.amene = { haut: Math.round(cible.getBoundingClientRect().top) || 0, y: window.scrollY > 100 };
    // 4. Ouvrir et fermer sans rien demander : la page ne dérive pas d'un pixel.
    window.scrollTo(0, 600); await attendre(80);
    const y0 = window.scrollY;
    for (let i = 0; i < 3; i++) { ouvrirModal('sync-info-modal'); await attendre(90); fermerModal('sync-info-modal'); await attendre(90); }
    res.derive = window.scrollY - y0;
    res.degel = window.__appelsNatifs.filter(a => a[0] === 'Onglets' && a[1] === 'gelerDefilement').map(a => a[2]).pop();
    return res;
  });
  assert.deepEqual(r.figee, { position: 'fixed', vue: 0, lue: true });
  assert.equal(r.bandeauStable, true, 'le bandeau replié ne se déplie pas derrière la fenêtre');
  assert.deepEqual(r.gel, { actif: true, haut: true }, "l'app tient la vue en haut (elle ne lit plus la position, pas encore à jour quand le message lui arrive)");
  assert.deepEqual(r.fermePuisOnglet, { ecran: 'seance', y: 0, position: '' });
  assert.deepEqual(r.ongletPuisFerme, { ecran: 'seance', y: 0 });
  assert.deepEqual(r.amene, { haut: 0, y: true }, "l'élément demandé est amené en haut de l'écran");
  assert.equal(r.derive, 0);
  assert.deepEqual(r.degel, { actif: false });
}));

test("app iPhone : la fenêtre cardio est posée en haut et ne change ni de place ni de taille quand le clavier sort ; le champ « Durée » vient juste au-dessus de lui et du bouton Enregistrer, qui se pose sur le clavier", () => avecAppli({ animations: true }, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    document.documentElement.classList.add('app-ios');
    allerA('seance'); choisirModeSeance('cardio'); renderApp();
    ouvrirCardio();
    await attendre(500);
    const champ = document.getElementById('cardio-duree');
    const fen = document.querySelector('#modal-cardio .modal-content'), avant = fen.getBoundingClientRect();
    champ.focus();
    hauteurClavier(336);
    window.dispatchEvent(new Event('keyboardDidShow'));
    await attendre(700);
    const a = champ.getBoundingClientRect(), bouton = document.querySelector('#modal-cardio .fen-enregistrer').getBoundingClientRect();
    const apres = fen.getBoundingClientRect();
    hauteurClavier(0);
    await attendre(50);
    const fin = fen.getBoundingClientRect();
    return { bas: a.bottom, haut: a.top, bouton: bouton.top, basBouton: bouton.bottom, clavier: innerHeight - 336, bouge: Math.abs(apres.top - avant.top), taille: Math.abs(apres.height - avant.height),
      remise: Math.abs(fin.height - avant.height) < 1 && !fen.classList.contains('avec-cale') && !fen.style.height };
  });
  assert.ok(r.bas <= r.bouton, `le champ (bas ${Math.round(r.bas)}) passe au-dessus du bouton (${Math.round(r.bouton)})`);
  assert.ok(r.bas <= r.clavier && r.haut >= 0, `le champ est au-dessus du clavier (${Math.round(r.haut)}–${Math.round(r.bas)}, clavier à ${r.clavier})`);
  assert.ok(r.bouge < 2 && r.taille < 2, `la fenêtre ne bouge pas (déplacement ${Math.round(r.bouge)}) et garde sa taille (écart ${Math.round(r.taille)})`);
  assert.ok(r.basBouton <= r.clavier && r.basBouton >= r.clavier - 12, `« Enregistrer » se pose juste au-dessus du clavier (bas ${Math.round(r.basBouton)}, clavier à ${r.clavier})`);
  assert.equal(r.remise, true, 'clavier refermé, la fenêtre retrouve sa forme (ni cale, ni hauteur figée)');
}));

test("app iPhone : une seule règle de clavier — le champ touché est placé dès le toucher (avant que le clavier sorte, même en mouvement réduit), rien ne bouge quand le clavier sort, la fenêtre ne change ni de place ni de taille, tout est remis ensuite ; un doigt qui glisse sur un champ (défilement) ne prépare rien", async () => {
  for (const animations of [true, false]) {
    await avecAppli({ natif: true, animations }, async ({ page }) => {
      await page.setViewportSize({ width: 393, height: 852 });
      await page.evaluate(() => { allerA('reglages'); ouvrirMesuresModal(); });
      await page.waitForTimeout(600);
      const mesure = () => page.evaluate(() => {
        const el = document.getElementById('mes-bras-cm'), b = el.closest('.modal-content');
        const r = el.getBoundingClientRect(), rb = b.getBoundingClientRect(), e = b.querySelector('.fen-enregistrer').getBoundingClientRect();
        return { haut: Math.round(r.top), bas: Math.round(r.bottom), fen: [Math.round(rb.top), Math.round(rb.bottom)], bouton: Math.round(e.bottom), actif: document.activeElement === el, cale: b.classList.contains('avec-cale') };
      });
      const avant = await mesure();
      assert.ok(avant.bas > 852 - 336, 'au départ, le champ est là où le clavier arrivera');
      const p = await page.evaluate(() => { const r = document.getElementById('mes-bras-cm').getBoundingClientRect(); return { x: r.left + 30, y: r.top + r.height / 2 }; });
      // Un doigt posé sur le champ puis glissé (geste de défilement) : rien n'est préparé, rien ne saute.
      await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y), o = { bubbles: true, cancelable: true, pointerType: 'touch', clientX: x, clientY: y };
        el.dispatchEvent(new PointerEvent('pointerdown', o));
        el.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, o, { clientY: y - 60 })));
      }, p);
      const glisse = await mesure();
      assert.deepEqual([glisse.cale, glisse.haut], [false, avant.haut], 'un glissé sur un champ ne prépare pas la fenêtre');
      await page.mouse.move(p.x, p.y); await page.mouse.down();
      const pose = await mesure();
      assert.equal(pose.cale, true, 'la fenêtre est préparée au toucher');
      assert.ok(pose.bas <= 852 - 336 && pose.haut >= 59, `le champ est déjà au-dessus du clavier à venir (${pose.haut}–${pose.bas}, mouvement ${animations ? 'normal' : 'réduit'})`);
      assert.deepEqual(pose.fen, avant.fen, 'la fenêtre ne change ni de place ni de taille');
      await page.mouse.up();
      await page.waitForTimeout(100);
      const focus = await mesure();
      assert.equal(focus.actif, true);
      await page.evaluate(() => { const e = new Event('keyboardWillShow'); e.keyboardHeight = 291; window.dispatchEvent(e); });
      await page.waitForTimeout(350);
      await page.evaluate(() => window.dispatchEvent(new Event('keyboardDidShow')));
      await page.waitForTimeout(550);
      const sorti = await mesure();
      assert.deepEqual([sorti.haut, sorti.bas, sorti.fen], [pose.haut, pose.bas, avant.fen], 'rien ne bouge quand le clavier sort');
      assert.ok(sorti.bouton <= 852 - 336 && sorti.bas < sorti.bouton, '« Enregistrer » est posé au-dessus du clavier, le champ au-dessus de lui');
      // D'un champ à l'autre, clavier ouvert : un champ de texte (clavier plus haut) ne fait rien descendre.
      await page.evaluate(() => { document.activeElement.blur(); window.dispatchEvent(new Event('keyboardWillHide')); });
      await page.waitForTimeout(700);
      const fin = await page.evaluate(() => { const b = document.querySelector('#mesures-modal .modal-content'), rb = b.getBoundingClientRect(); return { fen: [Math.round(rb.top), Math.round(rb.bottom)], cale: b.classList.contains('avec-cale'), h: b.style.height, attendu: document.documentElement.classList.contains('clavier-attendu') }; });
      assert.deepEqual(fin, { fen: avant.fen, cale: false, h: '', attendu: false }, 'clavier refermé : la fenêtre retrouve sa forme');
    });
  }
});

test("app iPhone : les fenêtres qui ont un champ à taper sont posées en haut, les autres centrées quand elles tiennent ; la saisie rapide (poids, pas, eau) se présente en haut, déjà au-dessus du clavier", () => avecAppli({ natif: true }, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const boite = id => { const b = document.querySelector('#' + id + ' :is(.modal-content, .feuille-contenu)').getBoundingClientRect(); return [Math.round(b.top), Math.round(b.bottom)]; };
    const res = {};
    allerA('reglages');
    ouvrirPseudoModal(); await attendre(80); res.pseudo = boite('pseudo-modal'); fermerModal('pseudo-modal');
    ouvrirModal('sync-info-modal'); await attendre(80); res.info = boite('sync-info-modal'); fermerModal('sync-info-modal');
    ouvrirModal('reglages-modal'); await attendre(80); res.reglages = boite('reglages-modal'); fermerModal('reglages-modal');
    allerA('repas'); ouvrirSaisieRapide('poids'); await attendre(80);
    res.saisie = boite('feuille-saisie-rapide');
    const champ = document.getElementById('saisie-rapide-champ').getBoundingClientRect();
    res.champSaisie = champ.bottom < 852 - 336;
    return res;
  });
  assert.ok(r.pseudo[0] <= 80, `la fenêtre du pseudo (un champ) part du haut (${r.pseudo})`);
  const milieu = (r.info[0] + r.info[1]) / 2;
  assert.ok(Math.abs(milieu - 426) < 40 && r.info[0] > 150, `une fenêtre sans champ est centrée (${r.info})`);
  assert.ok(r.reglages[0] >= 0 && r.reglages[1] <= 852, `une fenêtre haute sans champ tient à l'écran sans passer sous le haut (${r.reglages})`);
  assert.ok(r.saisie[0] <= 80 && r.champSaisie, `la saisie rapide est en haut, son champ au-dessus du clavier (${r.saisie})`);
}));

test("champs rendus par le code (séries d'une séance, tempo, répétitions visées, zones de volume, incréments) : jamais sous 16 px, sinon l'iPhone zoome la page au toucher", () => avecAppli({ natif: true }, async ({ page }) => {
  for (const largeur of [375, 393]) {
    await page.setViewportSize({ width: largeur, height: 812 });
    const petits = await page.evaluate(async () => {
      const attendre = ms => new Promise(ok => setTimeout(ok, ms));
      const tous = toutesLesExercices();
      musculationProgrammes = [{ id: 'p16', nom: 'Essai', creeLe: Date.now(), maj: Date.now(), exercices: tous.slice(0, 2).map(e => ({ exerciceId: e.id, series: [1, 2, 3].map(() => ({ poids: 40, reps: 8, technique: null })), supersetSuivant: false })) }];
      sauvegarderProgrammes();
      allerA('seance'); choisirModeSeance('muscu'); demarrerSeance('p16'); await attendre(300);
      const lire = racine => [...racine.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=hidden]), textarea, select')]
        .filter(c => c.getClientRects().length && parseFloat(getComputedStyle(c).fontSize) < 16).map(c => (c.getAttribute('aria-label') || c.id || c.className) + ' ' + getComputedStyle(c).fontSize);
      const res = lire(document.getElementById('ecran-seance'));
      ouvrirReglagesMuscu(); await attendre(150);
      res.push(...lire(document.getElementById('muscu-reglages-modal')));
      fermerModal('muscu-reglages-modal');
      ouvrirReglagesMuscu('seance'); await attendre(150);
      res.push(...lire(document.getElementById('muscu-reglages-modal')));
      fermerModal('muscu-reglages-modal');
      musculationSessionActive = null; sauvegarderSessionActive();
      return res;
    });
    assert.deepEqual(petits, [], 'champs sous 16 px à ' + largeur + ' px de large');
  }
}));

test("feuille d'ajout : ouvrir un résultat range le clavier de la recherche et garde le nom de l'aliment visible au-dessus du réglage ; le « + » de la ligne ajoute la quantité réglée, pas la portion habituelle", () => avecAppli({ natif: true }, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const t = todayStr();
    getDay(t).meals.breakfast = [{ name: 'Blanc de poulet grillé', grams: 150, unite: 'g', kcal: 248, p: 46, c: 0, f: 5 }]; saveData(t);
    getDay(shiftDate(t, -1)).meals.lunch = [{ name: 'Blanc de poulet grillé', grams: 150, unite: 'g', kcal: 248, p: 46, c: 0, f: 5 }]; saveData(shiftDate(t, -1));
    invaliderHistorique();   // repas posés à la main : « Déjà mangé » est relu
    allerA('repas'); ouvrirFeuilleRepas('lunch'); await attendre(200);
    const q = document.getElementById('ajout-q');
    q.focus(); hauteurClavier(336); window.dispatchEvent(new Event('keyboardDidShow'));
    q.value = 'poul'; q.dispatchEvent(new Event('input', { bubbles: true }));
    await attendre(500);
    const ligne = [...document.querySelectorAll('#ajout-corps .ajout-ligne')].find(l => /Blanc de poulet/.test(l.textContent));
    ligne.querySelector('.ajout-info').click();
    const actifApres = document.activeElement === q;
    hauteurClavier(0);   // l'iPhone range le clavier quand le champ perd la main
    await attendre(120);
    const zone = document.getElementById('ajout-corps').getBoundingClientRect(), l = ligne.getBoundingClientRect(), pan = ligne.nextElementSibling.getBoundingClientRect();
    const res = { clavierRange: !actifApres, nomVisible: l.top >= zone.top - 1, panneauVisible: pan.bottom <= zone.bottom + 1 };
    // Quantité réglée à 180 g, puis le « + » de la ligne.
    const champ = ligne.nextElementSibling.querySelector('.ajout-qte input');
    champ.value = '180'; champ.dispatchEvent(new Event('input', { bubbles: true }));
    ligne.querySelector('.ajout-plus').click();
    await attendre(80);
    res.ajoute = getDay(t).meals.lunch.map(x => x.name + ' ' + x.grams);
    res.panneauFerme = !document.querySelector('#ajout-corps .ajout-portion');
    return res;
  });
  assert.deepEqual(r, { clavierRange: true, nomVisible: true, panneauVisible: true, ajoute: ['Blanc de poulet grillé 180'], panneauFerme: true });
}));

test("séance à plusieurs : « Rejoindre la séance » garde la fenêtre ouverte et le dit (« Connexion à la séance… ») jusqu'à la réponse du serveur, sans second envoi ; en cas d'échec, l'invitation reste proposée", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const tous = toutesLesExercices();
    const prog = { nom: 'Dos Biceps', ex: tous.slice(0, 3).map(e => ({ id: e.id, nom: e.nom, n: 3, ss: false })) };
    const appels = [];
    let echec = false;
    supa = { rpc: (nom, args) => { appels.push(nom); return new Promise(ok => setTimeout(() => ok(nom === 'duo_repondre' ? (echec ? { data: null, error: { message: 'réseau' } } : { data: prog, error: null }) : { data: [], error: null }), nom === 'duo_repondre' ? 300 : 0)); },
      from: () => ({ select: () => Promise.resolve({ data: [], error: null }) }), auth: { getSession: async () => ({ data: { session: null } }) } };
    sessionUtilisateur = { id: 'u1', email: 'moi@exemple.fr' };
    const inviter = () => { duosGymbro = [{ id: 'duo1', hote: false, statut: 'attente', pseudo: 'alfomoso', creeLe: Date.now() - 60000, programme: prog }]; directActif = true; duoIgnores.clear(); };
    const res = {};
    // 1. Échec : la fenêtre se ferme sur le message, l'invitation reste là.
    inviter(); echec = true;
    allerA('seance'); ouvrirInvitationDuo(); await attendre(60);
    const bouton = document.querySelector('#duo-rejoindre-modal .btn-primary');
    bouton.click(); await attendre(450);
    res.apresEchec = { invitation: !!invitationDuo(), seance: !!musculationSessionActive, bouton: bouton.textContent + '/' + bouton.disabled };
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); majCoucheOuverte();
    // 2. Réussite : fenêtre ouverte et bouton en attente pendant la réponse, un seul envoi malgré deux touchers.
    echec = false; appels.length = 0;
    ouvrirInvitationDuo(); await attendre(60);
    bouton.click(); bouton.click();
    await attendre(100);
    res.pendant = { ouverte: document.getElementById('duo-rejoindre-modal').classList.contains('show'), texte: bouton.textContent, inactif: bouton.disabled, seance: !!musculationSessionActive };
    await attendre(500);
    res.apres = { ouverte: document.getElementById('duo-rejoindre-modal').classList.contains('show'), seance: musculationSessionActive ? musculationSessionActive.programmeNom + ' ' + musculationSessionActive.exercices.length : null,
      ecran: ecranActif, envois: appels.filter(a => a === 'duo_repondre').length, bouton: bouton.textContent + '/' + bouton.disabled };
    musculationSessionActive = null; sauvegarderSessionActive();
    // 3. Réponse perdue en route : le serveur avait noté l'acceptation, le second essai reçoit « plus valable ».
    //    La séance démarre quand même, avec les exercices de l'invitation.
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); majCoucheOuverte();
    inviter();
    gymbroLiens = [{ pseudo: 'alfomoso', sens: 'envoyee', statut: 'acceptee' }]; gymbroLiensActifs = true; directDernier = 0;
    supa.rpc = (nom) => { appels.push(nom); return Promise.resolve(nom === 'duo_repondre' ? { data: null, error: { message: 'invitation_expiree' } }
      : nom === 'gymbro_direct' ? { data: { direct: [], duos: [{ id: 'duo1', pseudo: 'alfomoso', statut: 'acceptee', hote: false, programme: null, cree_le: new Date().toISOString() }] }, error: null }
      : { data: [], error: null }); };
    allerA('repas'); ouvrirInvitationDuo(); await attendre(60);
    bouton.click(); await attendre(300);
    res.perdue = { seance: musculationSessionActive ? musculationSessionActive.programmeNom + ' ' + musculationSessionActive.exercices.length : null, ecran: ecranActif,
      ouverte: document.getElementById('duo-rejoindre-modal').classList.contains('show') };
    musculationSessionActive = null; sauvegarderSessionActive();
    return res;
  });
  assert.deepEqual(r.perdue, { seance: 'Dos Biceps 3', ecran: 'seance', ouverte: false }, "l'acceptation déjà notée par le serveur n'empêche pas de rejoindre");
  assert.deepEqual(r.apresEchec, { invitation: true, seance: false, bouton: 'Rejoindre la séance/false' });
  assert.deepEqual(r.pendant, { ouverte: true, texte: 'Connexion à la séance…', inactif: true, seance: false });
  assert.deepEqual(r.apres, { ouverte: false, seance: 'Dos Biceps 3', ecran: 'seance', envois: 1, bouton: 'Rejoindre la séance/false' });
}));

test("boutons qui attendent le serveur : le bouton touché passe en attente (insensible, signalé) si la réponse tarde, et revient ensuite ; une réponse immédiate ne le fait pas clignoter", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const res = {};
    let delai = 500;
    const vrai = window.demanderGymbro;
    // L'action réelle est remplacée par une attente : seul l'habillage du bouton est vérifié ici.
    const b = document.createElement('button'); b.textContent = 'Ajouter'; document.body.appendChild(b);
    const lente = () => new Promise(ok => setTimeout(ok, delai));
    b.addEventListener('click', () => { occuper(boutonTouche, lente()); });
    b.click(); await attendre(260);
    res.pendant = [b.classList.contains('occupe'), b.getAttribute('aria-busy'), getComputedStyle(b).pointerEvents];
    await attendre(400);
    res.apres = [b.classList.contains('occupe'), b.getAttribute('aria-busy')];
    delai = 20; b.click(); await attendre(60);
    res.rapide = b.classList.contains('occupe'); await attendre(200);
    res.rapideApres = b.classList.contains('occupe');
    res.habillees = ['inviterDuo', 'demanderGymbro', 'repondreGymbro', 'synchroniser', 'deconnexionCompte'].every(n => typeof window[n] === 'function' && /occuper/.test(String(window[n])));
    b.remove();
    return res;
  });
  assert.deepEqual(r, { pendant: [true, 'true', 'none'], apres: [false, null], rapide: false, rapideApres: false, habillees: true });
}));

test("nouveau design : la grille de régularité tient dans sa carte (20 semaines visibles, les plus récentes à droite), cases carrées et lignes régulières", () => avecAppli({}, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const r = await page.evaluate(async () => {
    const t = todayStr();
    for (let k = 0; k < 30; k++) { const d = shiftDate(t, -k); getDay(d).meals.lunch = [{ name: 'Riz', grams: 100, kcal: 1500, p: 80, c: 150, f: 50 }]; saveData(d); }
    changerDesign2(true); allerA('reglages'); renderApp();
    await new Promise(ok => setTimeout(ok, 200));
    const g = document.querySelector('.reg-grille'), carte = g.closest('.regularite').getBoundingClientRect(), gr = g.getBoundingClientRect();
    const c = [...g.children].map(x => x.getBoundingClientRect());
    const colonnes = new Set(c.map(x => Math.round(x.left))).size, lignes = [...new Set(c.map(x => Math.round(x.top)))].sort((a, b) => a - b);
    const pas = lignes.slice(1).map((y, i) => y - lignes[i]);
    const auj = g.querySelector('.auj').getBoundingClientRect();
    const res = { colonnes, lignes: lignes.length, dansLaCarte: gr.left >= carte.left && gr.right <= carte.right + 0.5 && c.every(x => x.right <= carte.right + 0.5),
      carrees: c.every(x => Math.abs(x.width - x.height) < 1), regulier: Math.max(...pas) - Math.min(...pas) <= 1, aujVisible: auj.right <= carte.right && auj.left > carte.left + carte.width * 0.8 };
    changerDesign2(false);
    return res;
  });
  assert.deepEqual(r, { colonnes: 20, lignes: 7, dansLaCarte: true, carrees: true, regulier: true, aujVisible: true });
}));

test("touche « retour » du clavier dans une fenêtre : champ suivant quand il y en a un, bouton principal au dernier champ d'une petite fenêtre (connexion), clavier rangé dans un long formulaire ou une recherche ; la touche l'annonce", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const entree = el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const res = {};
    // Connexion : e-mail → mot de passe → bouton.
    ouvrirModal('compte-modal', true); await attendre(60);
    const email = document.getElementById('compte-email-input'), mdp = document.getElementById('compte-mdp-input');
    let clics = 0;
    const bouton = [...document.querySelectorAll('#compte-modal .btn-primary')].find(b => b.getClientRects().length);
    bouton.addEventListener('click', ev => { clics++; ev.stopImmediatePropagation(); ev.preventDefault(); }, true);
    email.focus(); res.indiceEmail = email.enterKeyHint;
    entree(email); res.versMdp = document.activeElement === mdp;
    res.indiceMdp = mdp.enterKeyHint;
    entree(mdp); res.clics = clics;
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); majCoucheOuverte();
    // Long formulaire (cardio) : au dernier champ de texte, le clavier se range, rien n'est enregistré.
    allerA('seance'); ouvrirCardio(); await attendre(80);
    const note = document.getElementById('cardio-note');
    const avant = getDay(currentDate).workouts.length;
    note.focus(); res.indiceNote = note.enterKeyHint;
    entree(note); res.noteRangee = document.activeElement !== note;
    res.rienEnregistre = getDay(currentDate).workouts.length === avant && document.getElementById('modal-cardio').classList.contains('show');
    fermerModal('modal-cardio');
    // Recherche : le clavier se range pour montrer les résultats.
    allerA('repas'); ouvrirFeuilleRepas('lunch'); await attendre(80);
    const q = document.getElementById('ajout-q');
    q.focus(); res.indiceRecherche = q.enterKeyHint || q.getAttribute('enterkeyhint');
    entree(q); res.rechercheRangee = document.activeElement !== q;
    fermerFeuilles();
    // Une zone de texte garde son retour à la ligne.
    ouvrirModal('profil-modif-modal', true); await attendre(60);
    const bio = document.getElementById('profil-bio');
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    if (bio) { bio.focus(); bio.dispatchEvent(ev); }
    res.zoneTexte = !ev.defaultPrevented;
    return res;
  });
  assert.deepEqual(r, { indiceEmail: 'next', versMdp: true, indiceMdp: 'go', clics: 1, indiceNote: 'done', noteRangee: true, rienEnregistre: true,
    indiceRecherche: 'search', rechercheRangee: true, zoneTexte: true });
}));

test("demandes au serveur : sans réponse au bout du délai la demande est abandonnée (elle ne reste plus en suspens), une panne de réseau se dit en clair, et une réponse normale passe telle quelle", () => avecAppli({}, async ({ page }) => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  assert.match(html, /createClient\(c\.url, c\.cle, \{ global: \{ fetch: fetchSupabase \} \}\)/, 'le client du serveur passe par fetchSupabase');
  const r = await page.evaluate(async () => {
    const res = { delais: [delaiDemande('https://x.supabase.co/rest/v1/journees'), delaiDemande('https://x.supabase.co/functions/v1/ia'), delaiDemande('https://x.supabase.co/storage/v1/object/photos/a.jpg')] };
    const vraiFetch = window.fetch, vraiDelai = delaiDemande;
    const dire = e => e.name + ': ' + e.message;
    // 1. Le serveur ne répond jamais : abandon au bout du délai.
    let arrete = false;
    window.fetch = (u, o) => new Promise((ok, ko) => o.signal.addEventListener('abort', () => { arrete = true; ko(new DOMException('aborted', 'AbortError')); }));
    delaiDemande = () => 60;
    const t0 = Date.now();
    const e1 = await fetchSupabase('https://x.supabase.co/rest/v1/journees', { method: 'GET' }).catch(e => e);
    res.muet = [dire(e1), arrete, Date.now() - t0 < 1500, estMessageReseau(e1.message)];
    // 2. Réseau coupé (le navigateur refuse) : même phrase.
    window.fetch = () => Promise.reject(new TypeError('Load failed'));
    res.coupe = dire(await fetchSupabase('https://x.supabase.co/rest/v1/profil').catch(e => e));
    // 3. Réponse normale : rendue telle quelle, sans attendre le délai.
    window.fetch = async (u, o) => new Response('{"ok":true}', { status: 200 });
    const rep = await fetchSupabase('https://x.supabase.co/rest/v1/profil', { headers: { apikey: 'x' } });
    res.normal = [rep.status, await rep.text()];
    // 4. L'appelant a son propre arrêt : respecté, et son abandon n'est pas maquillé en panne.
    const sien = new AbortController();
    window.fetch = (u, o) => new Promise((ok, ko) => o.signal.addEventListener('abort', () => ko(new DOMException('aborted', 'AbortError'))));
    const p4 = fetchSupabase('https://x.supabase.co/rest/v1/profil', { signal: sien.signal }).catch(e => e.name);
    sien.abort();
    res.arretAppelant = await p4;
    window.fetch = vraiFetch; delaiDemande = vraiDelai;
    return res;
  });
  const phrase = 'Connexion : pas de réponse du serveur (réseau lent ou coupé). Réessaie dans un instant.';
  assert.deepEqual(r.delais, [20000, 120000, 120000], "20 s, et 2 min pour l'IA et l'envoi de photos");
  assert.deepEqual(r.muet, [phrase, true, true, true]);
  assert.equal(r.coupe, phrase);
  assert.deepEqual(r.normal, [200, '{"ok":true}']);
  assert.equal(r.arretAppelant, 'AbortError');
}));

test("messages et bandeaux flottants du bas : affichés ensemble (séance réduite, invitation d'un gymbro, « Nouvelle version », « Annuler », info), ils s'empilent sans se recouvrir, et reprennent leur place quand l'un s'en va", () => avecAppli({}, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const tous = toutesLesExercices();
    musculationProgrammes = [{ id: 'pf', nom: 'Push', creeLe: Date.now(), maj: Date.now(), exercices: tous.slice(0, 2).map(e => ({ exerciceId: e.id, series: [{ poids: 40, reps: 8, technique: null }], supersetSuivant: false })) }];
    allerA('seance'); demarrerSeance('pf'); allerA('repas'); await attendre(150);
    duosGymbro = [{ id: 'duo1', hote: false, statut: 'attente', pseudo: 'alfomoso', creeLe: Date.now() - 60000, programme: { nom: 'Dos', ex: [{ id: tous[0].id, nom: 'x', n: 3, ss: false }] } }];
    directActif = true; sessionUtilisateur = { id: 'u1' }; majBandeauInvitation();
    proposerMiseAJour();
    afficherAnnulation('« Riz » retiré', () => {});
    afficherInfo('Copié');
    await attendre(450);
    const rect = id => { const el = document.getElementById(id), q = el.getBoundingClientRect(); return { id, haut: Math.round(q.top), bas: Math.round(q.bottom), visible: getComputedStyle(el).opacity !== '0' && getComputedStyle(el).display !== 'none' }; };
    const ids = ['bandeau-seance-flottant', 'duo-invitation', 'toast-maj', 'toast-annuler', 'toast-info'];
    const res = { tous: ids.map(rect) };
    // « Nouvelle version » refermée : ceux du dessus redescendent d'un étage.
    const avant = rect('toast-annuler').bas;
    document.getElementById('toast-maj').classList.remove('visible');
    await attendre(120);
    res.redescend = rect('toast-annuler').bas > avant;
    musculationSessionActive = null; sauvegarderSessionActive(); majBandeauSeanceFlottant();
    return res;
  });
  assert.ok(r.tous.every(x => x.visible), 'les cinq sont affichés : ' + JSON.stringify(r.tous));
  // Du plus durable en bas au plus bref en haut, sans recouvrement.
  for (let i = 1; i < r.tous.length; i++) assert.ok(r.tous[i].bas <= r.tous[i - 1].haut, `${r.tous[i].id} (${r.tous[i].haut}–${r.tous[i].bas}) est au-dessus de ${r.tous[i - 1].id} (${r.tous[i - 1].haut}–${r.tous[i - 1].bas})`);
  assert.ok(r.tous[r.tous.length - 1].haut > 60, 'la pile tient sous le haut de l\'écran');
  assert.equal(r.redescend, true);
}));

test("app iPhone (barre d'onglets d'iOS 26) : les fenêtres et feuilles prennent la marge du bas donnée par l'app (sans la barre), elles ne bougent donc pas quand la barre se cache à leur ouverture", () => avecAppli({ natif: true }, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const cdp = await page.context().newCDPSession(page);
  const marges = bas => cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: bas, left: 0, right: 0 } });
  const boite = id => page.evaluate(id => { const b = document.querySelector('#' + id + ' :is(.modal-content, .feuille-contenu)').getBoundingClientRect(); return [Math.round(b.top), Math.round(b.bottom)]; }, id);
  // L'app annonce la barre d'iOS et la marge du bas de l'écran (34) ; barre visible, iOS annonce 83 à la page.
  await marges(83);
  await page.evaluate(async () => { window.__reponsesNatives['Onglets.etat'] = { actif: true, onglet: 'repas', page: 'repas', basFenetre: 34 }; await initOngletsNatifs(); });
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--bas-fenetre')), '34px');
  await page.evaluate(() => { allerA('seance'); ouvrirFeuilleActivite(); });
  await page.waitForTimeout(150);
  const feuilleBarreVisible = await boite('feuille-activite');
  await marges(34);   // la barre s'est cachée : iOS n'annonce plus que la marge de l'écran
  await page.waitForTimeout(150);
  assert.deepEqual(await boite('feuille-activite'), feuilleBarreVisible, 'la feuille ne bouge pas quand la barre se cache');
  await page.evaluate(() => { fermerFeuilles(); ouvrirModal('sync-info-modal'); });
  await page.waitForTimeout(100);
  const fenetreSansBarre = await boite('sync-info-modal');
  await marges(83);
  await page.waitForTimeout(150);
  assert.deepEqual(await boite('sync-info-modal'), fenetreSansBarre, 'la fenêtre centrée ne bouge pas quand la barre revient');
  // Sans cette marge (site, anciens iPhone) : la marge d'iOS sert, comme avant.
  await page.evaluate(() => { fermerModal('sync-info-modal'); document.documentElement.style.removeProperty('--bas-fenetre'); ouvrirFeuilleActivite(); });
  await page.waitForTimeout(150);
  const avec83 = await boite('feuille-activite');
  await marges(34);
  await page.waitForTimeout(150);
  assert.notDeepEqual(await boite('feuille-activite'), avec83, "sans la marge de l'app, la feuille suit la marge d'iOS");
}));

test("la dernière fenêtre ouverte passe devant : « Gérer » (le compte) et l'état de la synchronisation, ouverts depuis Réglages, se posent par-dessus lui (ils s'ouvraient derrière) ; une fenêtre ouverte depuis une feuille aussi ; refermée, chacune retrouve son rang", () => avecAppli({}, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const r = await page.evaluate(async () => {
    // Le rang est lu une fois l'écran redessiné (en mouvement réduit, tout changement de style passe par une transition de 0,01 ms).
    const attendre = ms => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(ok, ms))));
    const devant = id => { const c = document.getElementById(id), b = (c.querySelector('.modal-content, .feuille-contenu') || c).getBoundingClientRect();
      const d = document.elementFromPoint(b.left + b.width / 2, b.top + Math.min(b.height / 2, 160)); return !!d && c.contains(d); };
    const res = {};
    allerA('reglages');
    ouvrirModal('reglages-modal', true); await attendre(40);
    // Les deux boutons de Réglages, touchés pour de vrai.
    document.querySelector('#reglages-modal [onclick*="sync-info-modal"]').click(); await attendre(40);
    res.synchro = devant('sync-info-modal');
    fermerModal('sync-info-modal'); await attendre(20);
    res.rangRendu = document.getElementById('sync-info-modal').style.zIndex === '';
    document.querySelector('#reglages-modal [onclick*="compte-modal"]').click(); await attendre(40);
    res.compte = devant('compte-modal');
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); majCoucheOuverte(); await attendre(20);
    // Une fenêtre de rang inférieur ouverte depuis une feuille.
    allerA('seance'); ouvrirFeuilleActivite(); await attendre(40);
    ouvrirModal('aide-routine-modal', true); await attendre(40);
    res.depuisFeuille = devant('aide-routine-modal');
    // Redemandée alors qu'elle est déjà ouverte derrière une autre : elle revient devant.
    ouvrirModal('sync-info-modal', true); await attendre(40);
    ouvrirModal('aide-routine-modal', true); await attendre(40);
    res.redemandee = devant('aide-routine-modal');
    document.querySelectorAll('.modal.show, .feuille.show').forEach(m => m.classList.remove('show')); majCoucheOuverte(); await attendre(20);
    // Seule, une fenêtre garde le rang de la feuille de style.
    ouvrirModal('aide-routine-modal', true); await attendre(20);
    res.seule = document.getElementById('aide-routine-modal').style.zIndex;
    fermerModal('aide-routine-modal');
    return res;
  });
  assert.deepEqual(r, { synchro: true, rangRendu: true, compte: true, depuisFeuille: true, redemandee: true, seule: '' });
}));

test("au lancement sans compte connecté et sans réseau, la fenêtre de connexion verrouille déjà la page (elle restait posée sur une page qui défilait, barre d'onglets par-dessus)", async () => {
  for (const natif of [false, true]) {
    const ctx = await navigateur.newContext({ viewport: { width: 393, height: 852 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
    try {
      // Aucun réseau : la bibliothèque de connexion ne se charge pas, personne ne répond jamais « pas de session ».
      await ctx.route(/^https?:/, r => /\/npm\/chart\.js@/.test(r.request().url())
        ? r.fulfill({ path: path.join(RACINE, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js'), contentType: 'application/javascript' }) : r.abort());
      await ctx.addInitScript(() => { try { localStorage.setItem('installPopupVu', String(Date.now())); } catch (e) {} });
      if (natif) await ctx.addInitScript(() => {
        const module = () => new Proxy({}, { get: () => () => Promise.resolve({}) });
        window.AppNatif = new Proxy({ plateforme: 'ios', version: 'test', disponible: () => true }, { get: (c, n) => n in c ? c[n] : (c[n] = module()) });
      });
      const page = await ctx.newPage();
      const erreurs = [];
      page.on('pageerror', e => erreurs.push(e.message));
      await page.goto('file://' + path.join(RACINE, 'index.html'), { waitUntil: 'load' });
      await page.waitForFunction(() => typeof allerA === 'function' && typeof Chart !== 'undefined');
      await page.waitForTimeout(600);
      const r = await page.evaluate(() => ({
        connexion: document.getElementById('compte-modal').classList.contains('show'),
        verrou: document.body.classList.contains('couche-ouverte'),
        figee: getComputedStyle(document.body).position === 'fixed'
      }));
      // Sur le site, la page est bloquée par le verrou seul ; dans l'app iPhone, elle est en plus figée.
      assert.deepEqual(r, { connexion: true, verrou: true, figee: natif }, natif ? 'app iPhone' : 'site');
      assert.deepEqual(erreurs, []);
    } finally { await ctx.close(); }
  }
});

test("une fenêtre qui s'ouvre toute seule attend son tour : le questionnaire de départ ne passe pas devant la fenêtre ouverte, et la demande du nom d'utilisateur laisse d'abord finir la synchro du compte (elle s'affichait, puis le questionnaire venait la recouvrir en pleine saisie)", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const ouverte = id => document.getElementById(id).classList.contains('show');
    const res = {};
    sessionUtilisateur = { id: 'u1', email: 'u1@test.fr' };
    delete userProfile.onboarding;
    // Questionnaire : une fenêtre est ouverte, il attend ; refermée, il s'ouvre.
    ouvrirModal('reglages-modal', true);
    verifierBilanInitial();
    res.pendantReglages = ouverte('modal-bienvenue');
    fermerModal('reglages-modal');
    await attendre(1200);
    res.apresReglages = ouverte('modal-bienvenue');
    // Nom d'utilisateur : synchro en cours, il attend ; puis le questionnaire est là, il attend encore.
    monPseudo = null; monPseudoIndispo = false;
    bilanForce = false; fermerModal('modal-bienvenue');
    syncEnCours = true;
    proposerPseudoQuandLibre(0);
    await attendre(100);
    res.pendantSynchro = ouverte('pseudo-modal');
    syncEnCours = false;
    await attendre(800);
    res.apresSynchro = ouverte('pseudo-modal');
    fermerModal('pseudo-modal');
    userProfile.onboarding = new Date().toISOString();
    return res;
  });
  assert.deepEqual(r, { pendantReglages: false, apresReglages: true, pendantSynchro: false, apresSynchro: true });
}));

test("« Réduire les animations » : une fenêtre redemandée reste devant (la fenêtre de connexion, à la déconnexion, retombait derrière celle encore ouverte)", () => avecAppli({}, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const r = await page.evaluate(async () => {
    const attendre = () => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(ok, 30))));
    const devant = id => { const c = document.getElementById(id), b = (c.querySelector('.modal-content, .feuille-contenu') || c).getBoundingClientRect();
      const d = document.elementFromPoint(b.left + b.width / 2, b.top + Math.min(b.height / 2, 120)); return !!d && c.contains(d); };
    const res = { reduit: matchMedia('(prefers-reduced-motion: reduce)').matches };
    // « Par où veux-tu commencer ? » vient après la fenêtre du compte dans la page : à rang égal, c'est elle qui passe devant.
    ouvrirModal('modal-interets', true); await attendre();
    ouvrirModal('compte-modal', true);
    res.aussitot = devant('compte-modal');
    await attendre();
    res.ouverte = devant('compte-modal');
    ouvrirModal('compte-modal', true);   // redemandée, comme à la déconnexion
    res.redemandeeAussitot = devant('compte-modal');
    await attendre();
    res.redemandee = devant('compte-modal');
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); majCoucheOuverte();
    return res;
  });
  assert.deepEqual(r, { reduit: true, aussitot: true, ouverte: true, redemandeeAussitot: true, redemandee: true });
}));

test("déconnexion : la séance en cours est annoncée perdue avant (et abandonnée), les fenêtres ouvertes se referment, ce qui n'existait que sur l'appareil part avec le compte (recettes perso, programme en cours d'écriture, photos des repas), et l'accueil du jour revient ; les badges et défis mémorisés ne passent pas au compte suivant, mais restent pour la même personne", () => avecAppli({}, async ({ page, dialogues }) => {
  const serveur = creerServeur();
  await brancherServeur(page, serveur, 'u1');
  const r = await page.evaluate(async () => {
    const res = {};
    const accord = { consentement: { conditions: 1, sante: true } };
    supa.auth.signOut = async () => { definirSessionUtilisateur(null); return { error: null }; };
    localStorage.setItem('mc_compte_local', 'u1'); localStorage.setItem('mc_dernier_compte', 'u1');
    // Ce que la personne a sur l'appareil.
    localStorage.setItem(RECETTES_PERSO_KEY, JSON.stringify([{ id: 'r1', nom: 'Ma recette', portions: 1, ingredients: [] }]));
    recettesPerso = JSON.parse(localStorage.getItem(RECETTES_PERSO_KEY));
    localStorage.setItem(PHOTOS_REPAS_LS, JSON.stringify({ [todayStr() + '_lunch']: 'data:image/jpeg;base64,AAAA' }));
    localStorage.setItem('anqaa_trophees', JSON.stringify({ niveau: 9, badges: ['equipe'], niveaux: {}, saison: 's', palier: 2 }));
    localStorage.setItem('askesis_defis_gagnes', JSON.stringify([{ fin: '2026-01-01', exercice: 'squat' }]));
    allerA('seance'); choisirModeSeance('muscu'); demarrerSeanceLibre();
    ajouterExerciceASession(toutesLesExercices()[0].id);
    document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); majCoucheOuverte();
    ouvrirCreationProgramme(); sauvegarderProgrammeEnEdition();
    res.brouillon = !!localStorage.getItem(MUSCU_PROGRAMME_EDITION_KEY);
    document.querySelectorAll('.modal.show, .feuille.show').forEach(m => m.classList.remove('show')); majCoucheOuverte();
    choisirJour ? (currentDate = shiftDate(todayStr(), -3)) : null;
    allerA('reglages'); ouvrirModal('reglages-modal', true); ouvrirModal('compte-modal', true);
    await deconnexionCompte();
    await new Promise(ok => setTimeout(ok, 50));
    res.apres = {
      seance: !!musculationSessionActive, seanceGardee: !!localStorage.getItem(MUSCU_SESSION_KEY),
      brouillon: !!programmeEnEdition || !!localStorage.getItem(MUSCU_PROGRAMME_EDITION_KEY),
      recettes: recettesPerso.length + (localStorage.getItem(RECETTES_PERSO_KEY) ? 1 : 0),
      photos: !!localStorage.getItem(PHOTOS_REPAS_LS),
      couches: [...document.querySelectorAll('.modal.show, .feuille.show')].map(c => c.id),
      ecran: ecranActif, jour: currentDate === todayStr(), verrou: document.body.classList.contains('couche-ouverte'),
      souvenirs: !!localStorage.getItem('anqaa_trophees') && !!localStorage.getItem('askesis_defis_gagnes')
    };
    // La même personne revient : ses badges mémorisés sont toujours là.
    supa.auth.getSession = async () => ({ data: { session: null } });
    definirSessionUtilisateur({ id: 'u1', email: 'u1@test.fr', user_metadata: accord });
    res.memePersonne = !!localStorage.getItem('anqaa_trophees') && !!localStorage.getItem('askesis_defis_gagnes');
    definirSessionUtilisateur(null);
    // Une autre personne se connecte : rien de la première ne lui est montré.
    definirSessionUtilisateur({ id: 'u2', email: 'u2@test.fr', user_metadata: accord });
    res.autrePersonne = !!localStorage.getItem('anqaa_trophees') || !!localStorage.getItem('askesis_defis_gagnes');
    res.dernier = localStorage.getItem('mc_dernier_compte');
    return res;
  });
  assert.equal(r.brouillon, true);
  assert.deepEqual(r.apres, { seance: false, seanceGardee: false, brouillon: false, recettes: 0, photos: false, couches: ['compte-modal'], ecran: 'repas', jour: true, verrou: true, souvenirs: true });
  assert.equal(r.memePersonne, true, 'la même personne retrouve ses badges mémorisés');
  assert.equal(r.autrePersonne, false, 'une autre personne ne voit pas les badges ni les défis de la première');
  assert.equal(r.dernier, 'u2');
  assert.ok(dialogues.some(d => /Une séance est en cours : te déconnecter l'abandonne/.test(d)), 'la perte de la séance en cours est annoncée');
}));

test("déconnexion pendant une synchro : la réponse du serveur arrivée après ne remet pas les données de la personne partie sur l'appareil (elles repartaient vers le compte suivant), et la déconnexion attend la synchro en vol avant son dernier envoi", () => avecAppli({}, async ({ page }) => {
  const serveur = creerServeur();
  await brancherServeur(page, serveur, 'u1');
  const jour = await page.evaluate(() => todayStr());
  // Le serveur a une journée, une séance et une recette de u1.
  await serveur.traiter({ table: 'journees', op: 'upsert', onConflict: 'utilisateur,jour', lignes: [{ utilisateur: 'u1', jour, maj: 5000, donnees: { meals: { lunch: [{ name: 'Repas de u1', grams: 100, kcal: 100, p: 1, c: 1, f: 1 }] }, workouts: [], maj: 5000 } }] });
  await serveur.traiter({ table: 'seances_musculation', op: 'upsert', onConflict: 'utilisateur,id', lignes: [{ utilisateur: 'u1', id: 's1', maj: 5000, donnees: { id: 's1', date: jour, debut: 1, fin: 2, dureeMin: 30, exercices: [], maj: 5000 } }] });
  await serveur.traiter({ table: 'recettes_perso', op: 'upsert', onConflict: 'utilisateur,id', lignes: [{ utilisateur: 'u1', id: 'r1', maj: 1, donnees: { id: 'r1', nom: 'Recette de u1', portions: 1, ingredients: [] } }] });
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const res = {};
    // Serveur lent : chaque lecture met 250 ms.
    const vrai = supa.from;
    supa.from = t => { const q = vrai(t), then = q.then; q.then = (ok, ko) => new Promise(f => setTimeout(f, 250)).then(() => then.call(q, ok, ko)); return q; };
    supa.auth.signOut = async () => { definirSessionUtilisateur(null); return { error: null }; };
    localStorage.setItem('mc_compte_local', 'u1');
    // 1) Synchro en vol, la personne s'en va (session terminée, appareil vidé) avant la réponse.
    const vol = synchroniser('manuel');
    chargerRecettesPerso();
    await attendre(60);
    definirSessionUtilisateur(null);
    viderDonneesLocales();
    await vol; await attendre(900);
    res.apresDepart = {
      repas: Object.values(appData).some(j => j && j.meals && (j.meals.lunch || []).length),
      seances: musculationHistorique.length, recettes: recettesPerso.length,
      stock: [MUSCU_HISTORIQUE_KEY, RECETTES_PERSO_KEY].filter(k => { const v = localStorage.getItem(k); return v && v !== '[]'; }),
      enCours: syncEnCours, etat: document.getElementById('puce-sync').getAttribute('data-etat')
    };
    // 2) Reconnectée : une modification notée pendant une synchro en vol part bien avant la déconnexion.
    sessionUtilisateur = { id: 'u1', email: 'u1@test.fr' };
    connexionObligatoire = false; document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); majCoucheOuverte();
    await synchroniser('manuel');
    res.revenu = ((appData[todayStr()] || { meals: {} }).meals.lunch || []).map(a => a.name);
    const vol2 = synchroniser('manuel');
    await attendre(30);
    const j = getDay(todayStr()); j.meals.dinner = [{ name: 'Noté au dernier moment', grams: 50, kcal: 50, p: 1, c: 1, f: 1 }];
    saveData(todayStr());
    await deconnexionCompte();
    await vol2;
    return res;
  });
  assert.deepEqual(r.apresDepart, { repas: false, seances: 0, recettes: 0, stock: [], enCours: false, etat: r.apresDepart.etat });
  assert.notEqual(r.apresDepart.etat, 'erreur', "une synchro interrompue par le départ n'est pas une erreur");
  assert.deepEqual(r.revenu, ['Repas de u1']);
  const ligne = [...serveur.tables.get('journees').values()].find(l => l.utilisateur === 'u1' && l.jour === jour);
  assert.deepEqual((ligne.donnees.meals.dinner || []).map(a => a.name), ['Noté au dernier moment'], 'la dernière modification est partie avant la déconnexion');
}));

test("déconnexion sans réseau : ce qui n'a pas pu être envoyé n'est plus effacé sans rien dire — la perte est annoncée, « Annuler » garde tout (compte et données), « Se déconnecter quand même » déconnecte", () => avecAppli({}, async ({ page, dialogues }) => {
  const serveur = creerServeur();
  await brancherServeur(page, serveur, 'u1');
  const r = await page.evaluate(async () => {
    const res = {};
    supa.auth.signOut = async () => { definirSessionUtilisateur(null); return { error: null }; };
    localStorage.setItem('mc_compte_local', 'u1');
    await synchroniser('manuel');
    // Le serveur ne répond plus : un aliment est noté, il reste sur l'appareil.
    const vrai = supa.from;
    supa.from = t => { const q = vrai(t); q.then = (ok, ko) => Promise.resolve({ data: null, error: { message: 'Connexion impossible' } }).then(ok, ko); return q; };
    const j = getDay(todayStr()); j.meals.lunch = [{ name: 'Noté sans réseau', grams: 100, kcal: 100, p: 1, c: 1, f: 1 }];
    saveData(todayStr());
    // « Annuler » : rien ne bouge.
    const confirmerTest = confirmer;
    confirmer = async t => { window.__noterDialogue(String(t)); return false; };
    await deconnexionCompte();
    res.annule = { session: !!sessionUtilisateur, repas: (getDay(todayStr()).meals.lunch || []).map(a => a.name), enAttente: Object.keys(joursModifies()).length };
    // « Se déconnecter quand même ».
    confirmer = confirmerTest;
    await deconnexionCompte();
    res.confirme = { session: !!sessionUtilisateur, repas: ((appData[todayStr()] || { meals: {} }).meals.lunch || []).length };
    return res;
  });
  assert.deepEqual(r.annule, { session: true, repas: ['Noté sans réseau'], enAttente: 1 });
  assert.deepEqual(r.confirme, { session: false, repas: 0 });
  assert.equal(dialogues.filter(d => /n'a pas pu être envoyé et sera perdu si tu te déconnectes maintenant/.test(d)).length, 2);
}));

test("app iPhone : ouvrir une fenêtre n'appelle jamais Keyboard.setScroll (il cassait les touchers de toute l'appli sur iOS)", () => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  assert.ok(!/['"]Keyboard['"]\s*,\s*['"]setScroll['"]/.test(html) && !/Keyboard\.setScroll\(/.test(html));
});

test("app iPhone : dès qu'on touche un champ, il est déjà placé au-dessus du clavier à venir ; clavier refermé puis rouvert, il reste au même endroit", () => avecAppli({ animations: true }, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    document.documentElement.classList.add('app-ios');
    allerA('seance'); choisirModeSeance('cardio'); renderApp(); ouvrirCardio();
    await attendre(600);
    const champ = document.getElementById('cardio-duree');
    champ.blur(); await attendre(50);
    const ouvrir = async () => { champ.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); champ.focus(); await attendre(30); const avant = champ.getBoundingClientRect().bottom; hauteurClavier(336); window.dispatchEvent(new Event('keyboardDidShow')); await attendre(700); return { avant, apres: champ.getBoundingClientRect().bottom }; };
    const fermer = async () => { champ.blur(); hauteurClavier(0); window.dispatchEvent(new Event('keyboardDidHide')); await attendre(700); };
    const un = await ouvrir(); await fermer(); const deux = await ouvrir(); await fermer();
    return { un, deux, limite: innerHeight - 336 };
  });
  assert.ok(r.un.avant <= r.limite, `avant le clavier, le champ est déjà au-dessus de lui (${Math.round(r.un.avant)} ≤ ${r.limite})`);
  assert.ok(Math.abs(r.un.apres - r.deux.apres) <= 2, `rouvert, le champ revient au même endroit (${Math.round(r.un.apres)} / ${Math.round(r.deux.apres)})`);
  assert.ok(r.deux.apres <= r.limite, 'et toujours au-dessus du clavier');
}));

test("app iPhone : le pavé numérique (plus bas que le clavier de lettres) ne fait pas descendre la fenêtre sous le curseur ; sa hauteur est retenue pour la fois suivante", () => avecAppli({ animations: true }, async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    document.documentElement.classList.add('app-ios');
    try { localStorage.removeItem('anqa_claviers'); } catch (e) {}
    claviersVus = {}; dernierClavier = 336;
    const el = document.createElement('div'); el.dataset.meal = 'm'; el.dataset.index = '0';
    getDay(currentDate).meals.m = [{ name: 'Skyr', grams: 170, kcal: 92, p: 15, c: 7, f: 0 }];
    ouvrirPoidsAliment(el); await attendre(600);
    const champ = document.getElementById('macros-popup-poids');
    champ.blur(); await attendre(50);
    const ouvrir = async () => {
      champ.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); champ.focus(); await attendre(40);
      const avant = champ.getBoundingClientRect().top; hauteurClavier(291); window.dispatchEvent(new Event('keyboardDidShow')); await attendre(700);
      return { avant, apres: champ.getBoundingClientRect().top, prevu: getComputedStyle(document.documentElement).getPropertyValue('--clavier-prevu').trim() };
    };
    const fermer = async () => { champ.blur(); hauteurClavier(0); window.dispatchEvent(new Event('keyboardDidHide')); await attendre(700); };
    const un = await ouvrir(); await fermer(); const deux = await ouvrir(); await fermer();
    // Le curseur est recalé une fois le pavé sorti (la valeur est gardée).
    const vrai = window.recalerCurseur, recales = [];
    window.recalerCurseur = c => { recales.push(c && c.id); vrai(c); };
    await ouvrir();
    const curseur = { valeur: champ.value, recales };
    window.recalerCurseur = vrai; await fermer();
    fermerModal('macros-popup-modal');
    return { un, deux, curseur, retenu: JSON.parse(localStorage.getItem('anqa_claviers') || '{}') };
  });
  assert.ok(Math.abs(r.un.apres - r.un.avant) <= 2, `première fois : le champ ne bouge pas quand le pavé sort (${Math.round(r.un.avant)} → ${Math.round(r.un.apres)})`);
  assert.equal(r.retenu.chiffres, 291);
  assert.equal(r.deux.prevu, '291px', 'la fois suivante, la cale prévue a la hauteur du pavé');
  assert.ok(Math.abs(r.deux.apres - r.deux.avant) <= 2, `et le champ ne bouge pas non plus (${Math.round(r.deux.avant)} → ${Math.round(r.deux.apres)})`);
  assert.equal(r.curseur.valeur, '170', 'la valeur est gardée');
  assert.ok(r.curseur.recales.length >= 1 && r.curseur.recales.every(id => id === 'macros-popup-poids'), `le curseur est recalé dans son champ une fois le pavé sorti (${r.curseur.recales.join(', ')})`);
}));

test("ajout d'aliment : un code-barres collé dans la recherche principale cherche le produit tout de suite ; un code incomplet propose une ligne", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const cherches = [];
    chercherProduitOFFParCode = async code => { cherches.push(code); };
    allerA('repas'); ouvrirFeuilleRepas('lunch');
    const q = document.getElementById('ajout-q');
    q.value = '3017620422003'; majRechercheAjout();
    const ouvert = document.getElementById('barcode-modal').classList.contains('show');
    const champCode = document.getElementById('manual-barcode-input').value;
    fermerModal('barcode-modal');
    q.value = '30176204'; majRechercheAjout();   // 8 chiffres, clé fausse
    await new Promise(ok => setTimeout(ok, 300));
    const ligne = [...document.querySelectorAll('#ajout-corps .ajout-ia')].map(e => e.textContent).join(' ');
    return { cherches, ouvert, champCode, ligne, placeholder: q.placeholder };
  });
  assert.deepEqual(r.cherches, ['3017620422003']);
  assert.ok(r.ouvert, 'le produit s’affiche sans passer par la caméra');
  assert.equal(r.champCode, '3017620422003');
  assert.match(r.ligne, /Chercher le code-barres 30176204/);
  assert.match(r.placeholder, /code-barres/);
}));

test("analyse IA : la photo est réduite (1536 px au plus, JPEG) avant l'envoi", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 4032; c.height = 3024;
    const x = c.getContext('2d'); for (let i = 0; i < 400; i++) { x.fillStyle = `hsl(${i * 7},70%,50%)`; x.fillRect((i * 97) % 4000, (i * 53) % 3000, 120, 90); }
    const blob = await new Promise(ok => c.toBlob(ok, 'image/png'));
    const fichier = new File([blob], 'repas.png', { type: 'image/png' });
    const p = await photoPourIA(fichier);
    const img = await new Promise(ok => { const i = new Image(); i.onload = () => ok(i); i.src = 'data:image/jpeg;base64,' + p.data; });
    return { mime: p.mime_type, l: img.naturalWidth, h: img.naturalHeight, avant: blob.size, apres: Math.round(p.data.length * 3 / 4) };
  });
  assert.equal(r.mime, 'image/jpeg');
  assert.equal(Math.max(r.l, r.h), 1536);
  assert.ok(r.apres < r.avant, `plus légère (${r.avant} → ${r.apres} octets)`);
}));

test("app iPhone : Apple Intelligence analyse le repas (photo et texte), les valeurs sont cherchées en ligne, l'aliment introuvable reste « à vérifier », quantités réglables, total et ajout au repas", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const recu = [];
    window.__reponsesNatives['IAApple.etat'] = { appareil: true, vision: true, raison: '' };
    window.__reponsesNatives['IAApple.analyserRepas'] = async a => {
      recu.push([a.texte, a.image.length > 100]);
      return { json: JSON.stringify({ type: 'aliment', nom: '', aliments: [
        { name: 'Saumon fumé', grams: 80, marge: 10, kcal100: 150, p100: 20, c100: 0, f100: 8, x: 55, y: 40 },
        { name: 'Piments marinés', grams: 40, marge: 20, kcal100: 30, p100: 1, c100: 5, f100: 0, x: 22, y: 47 }] }) };
    };
    // La base : le saumon y est (Ciqual), pas les piments ; Open Food Facts ne répond pas.
    rechercherTousAliments = async q => ({ deja: [], suite: /saumon/i.test(q) ? [{ name: 'Saumon fumé', source: 'base', nutriments: { 'energy-kcal_100g': 178, proteins_100g: 22.5, carbohydrates_100g: 0.5, fat_100g: 9.9 } }] : [] });
    chercherOpenFoodFactsNom = async () => [];
    etatIAIphoneLu = false;
    await ouvrirPhoto('lunch');
    const res = { puce: document.querySelector('#ai-modal .puce-ia').classList.contains('hidden') };
    const c = document.createElement('canvas'); c.width = 64; c.height = 64; c.getContext('2d').fillRect(0, 0, 30, 30);
    const blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg'));
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'r.jpg', { type: 'image/jpeg' }));
    const inp = document.getElementById('ai-file-input'); inp.files = dt.files; inp.dispatchEvent(new Event('change'));
    await new Promise(ok => setTimeout(ok, 100));
    document.getElementById('ai-description').value = 'grosse part de saumon';
    await analyserRepasGemini();
    res.recu = recu.slice();
    res.moteur = document.getElementById('ia-moteur').textContent;
    res.citation = document.getElementById('ia-citation').textContent;
    res.reperes = [...document.querySelectorAll('#ia-reperes .ia-repere')].map(e => e.textContent);
    res.lignes = [...document.querySelectorAll('#detected-ingredients-list .ia-al')].map(l => [l.querySelector('b').textContent, l.querySelector('small').textContent, l.querySelector('input').value, l.querySelector('.ia-kc').textContent]);
    pasQuantiteIA(0, 1);
    res.apresPlus = document.querySelector('#detected-ingredients-list .ia-al input').value;
    res.total = document.querySelector('#ia-total .ia-gros').textContent;
    res.bouton = document.getElementById('ai-results-btn-texte').textContent;
    activeMealId = 'lunch';
    confirmerDetectionGemini();
    res.repas = getDay(currentDate).meals.lunch.map(i => [i.name, i.grams, Math.round(i.kcal)]);
    // Sans iOS 27 (pas de vision) : une photo seule ne suffit pas, le texte oui.
    window.__reponsesNatives['IAApple.etat'] = { appareil: true, vision: false, raison: '' };
    etatIAIphoneLu = false;
    await ouvrirPhoto('dinner');
    const dt2 = new DataTransfer(); dt2.items.add(new File([blob], 'r.jpg', { type: 'image/jpeg' }));
    inp.files = dt2.files; inp.dispatchEvent(new Event('change'));
    await new Promise(ok => setTimeout(ok, 100));
    await analyserRepasGemini();
    res.sansVision = document.getElementById('error-display').textContent;
    document.getElementById('ai-description').value = 'saumon';
    recu.length = 0;
    await analyserRepasGemini();
    res.texteSeul = [recu[0], document.getElementById('ia-photo').classList.contains('hidden')];
    return res;
  });
  assert.equal(r.puce, true, "pas de compteur d'essais avec Apple Intelligence");
  assert.deepEqual(r.recu, [['grosse part de saumon', true]]);
  assert.equal(r.moteur, 'Apple Intelligence');
  assert.equal(r.citation, '« grosse part de saumon »');
  assert.deepEqual(r.reperes, ['Saumon fumé', 'Piments marinés']);
  // Saumon : 80 g + 10 % = 88 g, valeurs de Ciqual (178 kcal/100 g). Piments : estimés, 40 g + 20 % = 48 g.
  // Le saumon est dans ta base sous ce nom ; les piments n'y sont pas : l'aliment sera créé, avec l'estimation de l'IA.
  assert.deepEqual(r.lignes, [['Saumon fumé', 'Ta base80 g · +10 %', '88', '157'], ['Piments marinés', 'Nouvel alimentvaleurs estimées par l’IA40 g · +20 %', '48', '14']]);
  assert.equal(r.apresPlus, '90');
  assert.equal(r.total, '175kcal');
  assert.equal(r.bouton, 'Ajouter au déjeuner · 175 kcal');
  assert.deepEqual(r.repas, [['Saumon fumé', 90, 160], ['Piments marinés', 48, 14]]);
  assert.match(r.sansVision, /pas encore les photos \(iOS 27\)/);
  assert.deepEqual(r.texteSeul, [['saumon', false], true]);
}));

test("app iPhone : réglages de l'IA (Apple Intelligence ou IA en ligne, valeurs en ligne, coach) ; le coach du jour passe par Apple Intelligence", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    window.__reponsesNatives['IAApple.etat'] = { appareil: true, vision: false, raison: '' };
    const consignes = [];
    window.__reponsesNatives['IAApple.analyser'] = async a => { consignes.push(a.prompt); return { texte: 'Bravo, continue.' }; };
    await ouvrirReglagesIA();
    const res = {};
    const cartes = () => [...document.querySelectorAll('#ia-reglages .ia-carte')].map(c => [c.querySelector('b').textContent, c.getAttribute('aria-pressed'), c.querySelector('.ia-pastille').textContent]);
    res.cartes = cartes();
    res.note = document.querySelector('#ia-reglages .ia-note').textContent;
    res.interrupteurs = [...document.querySelectorAll('#ia-reglages input.interrupteur')].map(i => i.checked);
    res.coach = await geminiGenerate([{ text: 'Analyse ma journée' }], 'journee');
    res.consignes = consignes.slice();
    document.querySelectorAll('#ia-reglages .ia-carte')[2].click();
    res.apres = [cartes().map(c => c[1]), moteurIAActif()];
    changerReglageIA('moteur', 'apple');
    document.querySelectorAll('#ia-reglages input.interrupteur')[0].click();
    res.web = reglagesIA().web;
    majLigneIA();
    res.ligne = document.getElementById('ia-ligne-etat').textContent;
    return res;
  });
  assert.deepEqual(r.cartes, [['Apple Intelligence', 'true', 'Prête · texte'], ['IA locale', 'false', 'À télécharger · 3,6 Go'], ['IA en ligne', 'false', 'Internet nécessaire']]);
  assert.match(r.note, /la photo arrive avec iOS 27/);
  assert.deepEqual(r.interrupteurs, [true, true]);
  assert.equal(r.coach, 'Bravo, continue.');
  assert.deepEqual(r.consignes, ['Analyse ma journée']);
  assert.deepEqual(r.apres, [['false', 'false', 'true'], 'gemini']);
  assert.equal(r.web, false);
  assert.equal(r.ligne, 'Apple Intelligence');
}));

test("scanner du site : une copie opaque gardée n'est plus servie ; la bibliothèque absente est redemandée avant d'abandonner", () => avecAppli({}, async ({ page }) => {
  const sw = fs.readFileSync(path.join(RACINE, 'sw.js'), 'utf8');
  assert.match(sw, /const CACHE = 'anqaa-v2';/);
  assert.match(sw, /if \(enCache && enCache\.type !== 'opaque'\) return enCache;/);
  const r = await page.evaluate(async () => {
    const res = { alertes: [], demarre: [] };
    window.alert = m => res.alertes.push(m);
    delete window.Html5Qrcode;
    chargerBibliothequeScanner = async () => false;
    await startScanner();
    chargerBibliothequeScanner = async () => {
      window.Html5Qrcode = class { constructor(id) { res.demarre.push(id); } start() { return Promise.resolve(); } stop() { return Promise.resolve(); } clear() {} getState() { return 2; } };
      return true;
    };
    await startScanner();
    return res;
  });
  assert.deepEqual(r.alertes, ["Le scanner n'a pas pu se charger (réseau). Saisis le code à la main, ou réessaie dans un instant."]);
  assert.deepEqual(r.demarre, ['reader']);
}));

test("analyse IA : l'IA choisit parmi les entrées de ta base (nom identique pris tout de suite, « aucune » → aliment créé), valeurs impossibles écartées, autres entrées proposées d'un toucher, total annoncé respecté", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const entree = (name, source, kcal, p, c, f) => ({ name, source, nutriments: { 'energy-kcal_100g': kcal, proteins_100g: p, carbohydrates_100g: c, fat_100g: f } });
    const base = {
      poulet: [entree('Poulet', 'historique', 232, 62, 0, 6), entree('Poulet, filet, sans peau, cru', 'base', 112, 23.5, 0, 1.9), entree('Poulet, filet, sans peau, cuit', 'base', 121, 26.2, 0, 1.7)],
      courgettes: [entree('Courgettes', 'base', 16, 1.2, 1.9, 0.3)],
      sauce: [entree('Sauce tomate', 'base', 45, 1.5, 7, 1.2)]
    };
    rechercherTousAliments = async q => ({ deja: [], suite: base[Object.keys(base).find(k => normaliserRecherche(q).includes(k))] || [] });
    chercherOpenFoodFactsNom = async () => [];
    const res = {};
    res.candidats = (await candidatsIA('poulet')).map(e => e.name);
    geminiKey = 'cle-test';
    window.geminiCandidats = async () => [JSON.stringify({ type: 'recette', nom: 'Poulet poêlée', aliments: [
      { name: 'poulet', grams: 150, marge: 5, kcal100: 232, p100: 62, c100: 0, f100: 6 },
      { name: 'courgettes', grams: 60, marge: 5, kcal100: 20, p100: 1, c100: 3, f100: 0.3 },
      { name: 'poivrons rouges', grams: 50, marge: 5, kcal100: 30, p100: 1, c100: 6, f100: 0.3 },
      { name: 'sauce maison', grams: 40, marge: 5, kcal100: 90, p100: 2, c100: 8, f100: 5.5 }] })];
    const consignes = [];
    geminiTextes = async parts => { consignes.push(parts[0].text); return [JSON.stringify({ choix: [{ aliment: 1, entree: 1 }, { aliment: 2, entree: 0 }] })]; };
    const partages = [];
    enregistrerAlimentDansBase = async it => partages.push(it.name);
    ouvrirModal('ai-modal', true);
    document.getElementById('ai-description').value = 'Poulet et sa poêlée de légumes pour 400 g au total';
    await analyserRepasGemini();
    res.consigne = consignes[0] || '';
    res.lignes = detectedBufferGemini.map(a => [a.name, a.grams, a.nouveau ? 'créé' : a.source]);
    res.note = document.getElementById('ai-note-marge').textContent;
    res.puces = [...document.querySelectorAll('#detected-ingredients-list .ia-al')[0].querySelectorAll('.ia-autres button')].map(b => b.textContent);
    // L'autre entrée, choisie d'un toucher : le poulet cuit.
    document.querySelectorAll('#detected-ingredients-list .ia-al')[0].querySelector('.ia-autres button').click();
    res.apresToucher = [detectedBufferGemini[0].name, detectedBufferGemini[0].kcal100];
    activeMealId = 'lunch';
    enregistrerRecettePersoDistant = async () => true;
    await creerEtLoguerRecetteGemini();
    res.partages = partages;
    return res;
  });
  // Le « poulet » impossible (62 g de protéines pour 232 kcal) n'est jamais proposé ; ta base d'abord.
  assert.deepEqual(r.candidats, ['Poulet, filet, sans peau, cru', 'Poulet, filet, sans peau, cuit']);
  // Seuls le poulet et la sauce sont demandés à l'IA (les courgettes ont un nom identique), avec la description.
  assert.match(r.consigne, /Aliment 1 : poulet \(200 g\)\n  1\) Poulet, filet, sans peau, cru · 112 kcal/);
  assert.match(r.consigne, /Aliment 2 : sauce maison/);
  assert.doesNotMatch(r.consigne, /courgettes/);
  assert.match(r.consigne, /« Poulet et sa poêlée de légumes pour 400 g au total »/);
  // 300 g vus → 400 g ; poulet : l'entrée 1 choisie par l'IA ; sauce : « aucune » → créée ; poivrons : rien de proche → créés.
  assert.deepEqual(r.lignes, [['Poulet, filet, sans peau, cru', 200, 'Ta base'], ['Courgettes', 80, 'Ta base'], ['poivrons rouges', 67, 'créé'], ['sauce maison', 53, 'créé']]);
  assert.match(r.note, /ramenés au total que tu as donné/);
  assert.deepEqual(r.puces, ['Poulet, filet, sans peau, cuit 121 kcal', 'Créer « poulet »']);
  assert.deepEqual(r.apresToucher, ['Poulet, filet, sans peau, cuit', 121]);
  assert.deepEqual(r.partages, ['poivrons rouges', 'sauce maison'], 'seuls les aliments créés partent dans ta base');
}));

test("analyse IA : un aliment se retire d'un toucher, un oubli s'ajoute par son nom (cherché dans ta base), rien trouvé → message ; liste vide → bouton désactivé", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const entree = (name, source, kcal, p, c, f) => ({ name, source, nutriments: { 'energy-kcal_100g': kcal, proteins_100g: p, carbohydrates_100g: c, fat_100g: f } });
    rechercherTousAliments = async q => ({ deja: [], suite: normaliserRecherche(q).includes('sauce') ? [entree('Sauce tomate', 'base', 45, 1.5, 7, 1.2)] : [] });
    chercherOpenFoodFactsNom = async () => [];
    ouvrirModal('ai-modal', true);
    typeDetectionGemini = 'recette';
    const al = (name, kcal100) => ({ name, grams: 100, kcal100, p100: 1, c100: 1, f100: 1, cherche: true, source: 'Ta base' });
    detectedBufferGemini = [al('Pâte à pizza', 260), al('Légumes vapeur', 35)];
    etatFenetreIA('resultat');
    renderDetectedRows();
    const res = {};
    document.querySelectorAll('#detected-ingredients-list .ia-retirer')[1].click();
    res.apresRetrait = detectedBufferGemini.map(a => a.name);
    document.getElementById('ia-ajout-nom').value = 'sauce tomate';
    await ajouterAlimentIA();
    res.apresAjout = detectedBufferGemini.map(a => [a.name, a.grams, a.kcal100]);
    res.total = document.querySelector('#ia-total .ia-gros').textContent;
    document.getElementById('ia-ajout-nom').value = 'truc introuvable';
    await ajouterAlimentIA();
    res.msg = document.getElementById('ia-ajout-msg').textContent;
    res.nb = detectedBufferGemini.length;
    document.querySelectorAll('#detected-ingredients-list .ia-retirer').forEach(() => document.querySelector('#detected-ingredients-list .ia-retirer').click());
    res.desactive = document.getElementById('ai-results-btn').disabled;
    return res;
  });
  assert.deepEqual(r.apresRetrait, ['Pâte à pizza']);
  assert.deepEqual(r.apresAjout, [['Pâte à pizza', 100, 260], ['Sauce tomate', 100, 45]]);
  assert.match(r.total, /^305/);
  assert.equal(r.msg, 'Rien trouvé pour « truc introuvable ». Essaie un autre nom.');
  assert.equal(r.nb, 2);
  assert.equal(r.desactive, true);
}));


test("app iPhone : avec Apple Intelligence, le choix de l'entrée passe par le modèle de l'iPhone (réponse guidée), sans réseau vers une IA", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    window.__reponsesNatives['IAApple.etat'] = { appareil: true, vision: false, raison: '' };
    window.__reponsesNatives['IAApple.analyserRepas'] = async () => ({ json: JSON.stringify({ type: 'aliment', aliments: [{ name: 'riz cuit', grams: 200, marge: 10, kcal100: 130, p100: 2.7, c100: 28, f100: 0.3, x: -1, y: -1 }] }) });
    const consignes = [];
    // Le « modèle » choisit l'entrée cuite, quel que soit son rang dans la liste.
    window.__reponsesNatives['IAApple.choisir'] = async a => {
      consignes.push(a.consigne);
      const k = Number((a.consigne.match(/ {2}(\d+)\) Riz blanc, cuit/) || [])[1]);
      return { json: JSON.stringify({ choix: [{ aliment: 1, entree: k }] }) };
    };
    const entree = (name, kcal, p, c, f) => ({ name, source: 'base', nutriments: { 'energy-kcal_100g': kcal, proteins_100g: p, carbohydrates_100g: c, fat_100g: f } });
    rechercherTousAliments = async () => ({ deja: [], suite: [entree('Riz blanc, cru', 352, 7, 78, 0.6), entree('Riz blanc, cuit', 130, 2.6, 28.6, 0.3)] });
    chercherOpenFoodFactsNom = async () => [];
    geminiTextes = async () => { throw new Error('pas d\'IA en ligne'); };
    etatIAIphoneLu = false;
    await ouvrirPhoto('lunch');
    document.getElementById('ai-description').value = '200 g de riz';
    await analyserRepasGemini();
    return { consignes: consignes.length, riz: [detectedBufferGemini[0].name, detectedBufferGemini[0].kcal100, detectedBufferGemini[0].source] };
  });
  assert.equal(r.consignes, 1);
  assert.deepEqual(r.riz, ['Riz blanc, cuit', 130, 'Ta base']);
}));

test("app iPhone : IA locale (Gemma 4) — téléchargement avec sa progression dans Profil, puis analyse, choix des entrées et coach sur l'iPhone quand Apple Intelligence manque", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const res = {};
    let telecharge = false, ecoute = null;
    window.__reponsesNatives['IAApple.etat'] = { appareil: false, vision: false, raison: "Cet iPhone n'a pas Apple Intelligence" };
    window.__reponsesNatives['IALocale.etat'] = () => ({ compatible: true, telecharge, enCours: false, progression: telecharge ? 1 : 0 });
    window.__reponsesNatives['IALocale.addListener'] = (nom, f) => { ecoute = f; return {}; };
    let finir;
    window.__reponsesNatives['IALocale.telecharger'] = () => new Promise(ok => { finir = ok; });
    const consignes = [];
    window.__reponsesNatives['IALocale.analyserJSON'] = async a => {
      const schema = JSON.parse(a.schema);
      consignes.push([a.prompt.slice(0, 40), a.image.length > 100, a.maxTokens, Object.keys(schema.properties).join(',')]);
      if (schema.properties.choix) return { json: '{"choix": [{"aliment": 1, "entree": 1}]}' };
      return { json: JSON.stringify({ type: 'aliment', nom: '', aliments: [{ name: 'riz cuit', grams: 200, kcal100: 130, p100: 2.7, c100: 28, f100: 0.3 }] }) };
    };
    window.__reponsesNatives['IALocale.analyser'] = async a => { consignes.push([a.prompt.slice(0, 40), a.image.length > 100, a.maxTokens, 'texte']); return { texte: 'Belle journée.' }; };
    rechercherTousAliments = async () => ({ deja: [], suite: [{ name: 'Riz blanc, cuit', source: 'base', nutriments: { 'energy-kcal_100g': 130, proteins_100g: 2.6, carbohydrates_100g: 28.6, fat_100g: 0.3 } }] });
    chercherOpenFoodFactsNom = async () => [];
    await ouvrirReglagesIA();
    const cartes = () => [...document.querySelectorAll('#ia-reglages .ia-carte')].map(c => [c.querySelector('b').textContent, c.disabled, c.querySelector('.ia-pastille').textContent]);
    res.avant = cartes();
    res.bouton = document.querySelector('#ia-reglages .ia-telech .btn').textContent;
    res.moteurAvant = moteurIAActif();
    // Téléchargement : la progression s'affiche, puis l'IA locale devient le moteur.
    const fin = telechargerIALocale();
    await new Promise(ok => setTimeout(ok, 30));
    ecoute({ valeur: 0.42 });
    res.pendant = document.querySelector('#ia-telechargement .ia-telech-txt').textContent;
    telecharge = true; finir({ telecharge: true });
    await fin;
    res.apres = cartes();
    res.moteurApres = [moteurIAActif(), reglagesIA().moteur, document.getElementById('ia-ligne-etat').textContent];
    res.supprimer = !!document.querySelector('#ia-reglages .ia-lien');
    // Analyse d'un texte, choix de l'entrée, puis coach : tout par l'IA locale.
    await ouvrirPhoto('lunch');
    document.getElementById('ai-description').value = '200 g de riz';
    await analyserRepasGemini();
    res.moteur = document.getElementById('ia-moteur').textContent;
    res.riz = [detectedBufferGemini[0].name, detectedBufferGemini[0].source];
    res.coach = await geminiGenerate([{ text: 'Analyse ma journée' }], 'journee');
    res.consignes = consignes.map(c => [c[0].slice(0, 20), c[1], c[2], c[3]]);
    return res;
  });
  assert.deepEqual(r.avant, [['Apple Intelligence', true, "Cet iPhone n'a pas Apple Intelligence"], ['IA locale', true, 'À télécharger · 3,6 Go'], ['IA en ligne', false, 'Internet nécessaire']]);
  assert.equal(r.bouton, 'Télécharger Gemma 4 E2B · 3,6 Go');
  assert.equal(r.moteurAvant, 'gemini');
  assert.equal(r.pendant, 'Téléchargement · 42 %');
  assert.deepEqual(r.apres[1], ['IA locale', false, 'Prête · photo et texte']);
  assert.deepEqual(r.moteurApres, ['locale', 'locale', 'IA locale · Gemma 4']);
  assert.equal(r.supprimer, true);
  assert.equal(r.moteur, 'IA locale · Gemma 4');
  assert.deepEqual(r.riz, ['Riz blanc, cuit', 'Ta base']);
  // Analyse et choix : réponses au format imposé (schéma JSON) ; coach : texte libre.
  assert.deepEqual(r.consignes, [["Aucune photo n'est f", false, 900, 'type,nom,aliments'], ['Pour chaque aliment ', false, 300, 'choix'], ['Analyse ma journée', false, 700, 'texte']]);
}));

test("IA locale, cas réel : consigne courte, une estimation sans calories n'est pas créée, une estimation plausible l'est, et ta base est trouvée même quand la recherche complète traîne", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    window.__reponsesNatives['IAApple.etat'] = { appareil: false };
    window.__reponsesNatives['IALocale.etat'] = { compatible: true, telecharge: true };
    const prompts = [];
    window.__reponsesNatives['IALocale.analyserJSON'] = async a => {
      prompts.push(a.prompt);
      if (JSON.parse(a.schema).properties.choix) return { json: '{"choix": [{"aliment": 1, "entree": 1}]}' };
      return { json: JSON.stringify({ type: 'recette', nom: 'riz aux morceaux de poulet', aliments: [
        { name: 'riz', grams: 150, kcal100: 130, p100: 2.7, c100: 28, f100: 0.3 },
        { name: 'poulet', grams: 200, kcal100: 0, p100: 0, c100: 0, f100: 0 },
        { name: 'brocoli', grams: 90, kcal100: 35, p100: 2.8, c100: 4, f100: 0.4 }] }) };
    };
    // La recherche complète ne répond pas (USDA lente) ; ta base, elle, répond.
    rechercherTousAliments = () => new Promise(() => {});
    chercherAlimentsSupabase = async q => ({ aliments: /riz/.test(q) ? [{ name: 'Riz blanc, cuit', source: 'base', nutriments: { 'energy-kcal_100g': 130, proteins_100g: 2.6, carbohydrates_100g: 28.6, fat_100g: 0.3 } }] : [] });
    chercherAlimentsPartages = async () => [];
    chercherOpenFoodFactsNom = async () => [];
    etatIAIphoneLu = false;
    await ouvrirPhoto('lunch');
    document.getElementById('ai-description').value = 'poêlée de poulet au riz et brocoli';
    await analyserRepasGemini();
    return {
      consigne: /Repères : une portion de viande/.test(prompts[0]) && !/volume_ml/.test(prompts[0]),
      lignes: detectedBufferGemini.map(a => [a.name, a.estime, a.nouveau ? 'créé' : a.source || 'à vérifier'])
    };
  });
  assert.equal(r.consigne, true, "l'IA locale a la consigne courte, sans volumes ni densités");
  // Riz : trouvé dans ta base (choisi par l'IA) ; poulet : sans calories → à vérifier, pas créé ; brocoli : estimation plausible → créé.
  assert.deepEqual(r.lignes, [['Riz blanc, cuit', 150, 'Ta base'], ['poulet', 200, 'à vérifier'], ['brocoli', 90, 'créé']]);
}));

test("analyse IA : un modèle qui boucle (« poire, pomme, poire, pomme… ») ne donne chaque aliment qu'une fois, 12 au plus", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    window.__reponsesNatives['IAApple.etat'] = { appareil: false };
    window.__reponsesNatives['IALocale.etat'] = { compatible: true, telecharge: true };
    const al = name => ({ name, grams: 50, kcal100: 50, p100: 1, c100: 10, f100: 0.2 });
    const liste = [al('Thon'), al('Poire'), al('Pomme'), al('poire'), al('Pomme ')];
    for (let i = 0; i < 20; i++) liste.push(al('Aliment ' + i));
    window.__reponsesNatives['IALocale.analyserJSON'] = async () => ({ json: JSON.stringify({ type: 'recette', nom: 'Assiette', aliments: liste }) });
    changerReglageIA('web', false);
    etatIAIphoneLu = false;
    await ouvrirPhoto('lunch');
    document.getElementById('ai-description').value = 'assiette';
    await analyserRepasGemini();
    return detectedBufferGemini.map(a => a.name);
  });
  assert.deepEqual(r.slice(0, 4), ['Thon', 'Poire', 'Pomme', 'Aliment 0']);
  assert.equal(r.length, 12);
}));

test("app iPhone : deux modèles d'IA locale au choix (Gemma 4, Qwen3-VL), chacun téléchargé et supprimé à part ; le nom du moteur suit le choix", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    window.__reponsesNatives['IAApple.etat'] = { appareil: false };
    let choisi = 'gemma';
    const choix = [];
    window.__reponsesNatives['IALocale.etat'] = () => ({ compatible: true, telecharge: choisi === 'gemma', modeleId: choisi,
      taille: choisi === 'gemma' ? 3.6e9 : 3.11e9,
      modeles: [{ id: 'gemma', nom: 'Gemma 4 E2B', taille: 3.6e9, telecharge: true }, { id: 'qwen4b', nom: 'Qwen3-VL 4B', taille: 3.11e9, telecharge: false }] });
    window.__reponsesNatives['IALocale.choisirModele'] = a => { choix.push(a.id); choisi = a.id; return { modeleId: a.id }; };
    changerReglageIA('moteur', 'locale');
    await ouvrirReglagesIA();
    const lire = () => ({
      modeles: [...document.querySelectorAll('#ia-reglages .ia-modele')].map(b => [b.querySelector('b').textContent, b.querySelector('em').textContent, b.getAttribute('aria-checked')]),
      action: (document.querySelector('#ia-reglages .ia-lien') || document.querySelector('#ia-reglages .ia-telech .btn')).textContent,
      moteur: NOMS_MOTEURS_IA[moteurIAActif()]
    });
    const avant = lire();
    document.querySelectorAll('#ia-reglages .ia-modele')[1].click();
    await new Promise(ok => setTimeout(ok, 50));
    const apres = lire();
    return { avant, apres, choix };
  });
  assert.deepEqual(r.avant.modeles, [['Gemma 4 E2B', 'Téléchargé', 'true'], ['Qwen3-VL 4B', '3,1 Go', 'false']]);
  assert.equal(r.avant.action, 'Supprimer Gemma 4 E2B (3,6 Go)');
  assert.equal(r.avant.moteur, 'IA locale · Gemma 4');
  assert.deepEqual(r.choix, ['qwen4b']);
  assert.deepEqual(r.apres.modeles.map(m => m[2]), ['false', 'true']);
  assert.equal(r.apres.action, 'Télécharger Qwen3-VL 4B · 3,1 Go');
  // Qwen pas encore téléchargé : l'analyse passe par l'IA en ligne en attendant.
  assert.equal(r.apres.moteur, 'IA en ligne');
}));

test("app iPhone : une fenêtre ne fait pas sortir le clavier toute seule (le champ attend d'être touché), sauf la recherche d'aliment ; sur le site, le champ reçoit le focus", async () => {
  const lire = async natif => { let r; await avecAppli({ natif }, async ({ page }) => { r = await page.evaluate(async () => {
    const attendre = () => new Promise(ok => setTimeout(ok, 150));
    ouvrirModal('macros-popup-modal'); await attendre();
    const poids = document.activeElement && document.activeElement.id;
    fermerModal('macros-popup-modal'); await attendre();
    ouvrirModal('manual-modal'); await attendre();
    const recherche = document.activeElement && document.activeElement.tagName;
    return { ios: document.documentElement.classList.contains('app-ios'), poids, recherche };
  }); }); return r; };
  const app = await lire(true), site = await lire(false);
  assert.equal(app.ios, true);
  assert.notEqual(app.poids, 'macros-popup-poids');
  assert.equal(app.recherche, 'INPUT');
  assert.equal(site.poids, 'macros-popup-poids');
});

test("nouveau design (bêta) : désactivé par défaut (rien ne change) ; activé dans les réglages, la frise des repas, la régularité du profil, la photo du repas analysé et la couleur de l'onglet ; gardé sur l'appareil", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    const auj = todayStr();
    getDay(auj).meals.lunch = [{ name: 'Saumon fumé', grams: 100, kcal: 180, p: 22, c: 0, f: 10 }];
    getDay(shiftDate(auj, -1)).meals.lunch = [{ name: 'Riz', grams: 200, kcal: 260, p: 5, c: 56, f: 1 }];
    saveData(auj); saveData(shiftDate(auj, -1));
    allerA('repas'); renderApp(); await attendre(100);
    const avant = { classe: document.documentElement.classList.contains('design2'), frise: !!document.querySelector('.frise-journee') };
    document.getElementById('design2-interrupteur').checked = true;
    document.getElementById('design2-interrupteur').dispatchEvent(new Event('change'));
    await attendre(100);
    const frise = document.querySelector('.frise-journee');
    const etapes = [...frise.querySelectorAll('.frise-etape')].map(e => e.classList.contains('fait'));
    // La photo du repas analysé, gardée sur l'appareil, en tête de sa carte.
    const c = document.createElement('canvas'); c.width = 64; c.height = 48; c.getContext('2d').fillRect(0, 0, 30, 30);
    const fichier = new File([await new Promise(ok => c.toBlob(ok, 'image/jpeg'))], 'r.jpg', { type: 'image/jpeg' });
    await garderPhotoRepas(auj, 'lunch', fichier);
    const photo = !!document.querySelector('.meal-card[data-repas=lunch] .repas-photo');
    allerA('reglages'); await attendre(150);
    const reg = document.querySelector('.regularite');
    const accent = getComputedStyle(document.body).getPropertyValue('--acc').trim();
    return { avant, etapes, photo, cases: reg ? reg.querySelectorAll('.reg-grille i:not(.vide)').length : 0, suivis: reg ? reg.querySelector('.frise-tete span').textContent : '',
      garde: localStorage.getItem('anqa_design2'), accent };
  });
  assert.deepEqual(r.avant, { classe: false, frise: false }, 'désactivé par défaut : rien ne change');
  assert.deepEqual(r.etapes, [false, true, false, false], 'la frise : seul le déjeuner est noté');
  assert.equal(r.photo, true);
  assert.ok(r.cases > 100, 'la régularité sur 20 semaines');
  assert.equal(r.suivis, '2 jours suivis en 20 semaines');
  assert.equal(r.garde, '1');
  assert.ok(/^#7148e0|^#a78bfa/i.test(r.accent), `la couleur du Profil (${r.accent})`);
}));

test("app iPhone : le journal de l'IA locale s'affiche dans Profil, ouvert quand le dernier essai a été interrompu", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    window.__reponsesNatives['IAApple.etat'] = { appareil: false };
    window.__reponsesNatives['IALocale.etat'] = { compatible: true, telecharge: true, journal: ['20:01:02 · Analyse demandée (format imposé, avec photo) · 5200 Mo libres', '20:01:03 · Chargement du modèle… · 5100 Mo libres'] };
    await ouvrirReglagesIA();
    const j = document.querySelector('#ia-reglages .ia-journal');
    return [j.open, j.querySelector('summary').textContent, j.querySelector('pre').textContent.split('\n').length];
  });
  assert.deepEqual(r, [true, 'Dernier essai de l’IA locale interrompu', 2]);
}));

test("IA locale avec une photo : indices du détecteur de l'iPhone et de quatre gros plans, puis la voie normale (image transmise), puis le format imposé en texte seul si la réponse est illisible ; sans photo, le format imposé direct", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    window.__reponsesNatives['IAApple.etat'] = { appareil: false };
    window.__reponsesNatives['IALocale.etat'] = { compatible: true, telecharge: true };
    window.__reponsesNatives['IAApple.etiquettes'] = { etiquettes: [{ nom: 'table', confiance: 0.9 }, { nom: 'smoked_salmon', confiance: 0.7 }, { nom: 'bread', confiance: 0.4 }, { nom: 'radish', confiance: 0.05 }] };
    const appels = [];
    let consigne = '';
    window.__reponsesNatives['IALocale.analyser'] = async a => {
      if (/^Gros plan/.test(a.prompt)) { appels.push(['zone', a.image.length > 100, a.maxTokens]); return { texte: appels.length === 1 ? 'saumon fumé, pain, radis.' : '- Pain\n- fromage frais' }; }
      consigne = a.prompt;
      appels.push(['texte', a.image.length > 100]); return { texte: 'Je vois du riz (200 g) et du poulet grillé (150 g).' };
    };
    window.__reponsesNatives['IALocale.analyserJSON'] = async a => {
      appels.push(['json', a.image.length > 100, /Je vois du riz/.test(a.prompt)]);
      if (JSON.parse(a.schema).properties.choix) return { json: '{"choix": []}' };
      return { json: JSON.stringify({ type: 'aliment', nom: '', aliments: [{ name: 'riz cuit', grams: 200, kcal100: 130, p100: 2.7, c100: 28, f100: 0.3 }, { name: 'poulet grillé', grams: 150, kcal100: 165, p100: 31, c100: 0, f100: 3.6 }] }) };
    };
    rechercherTousAliments = async () => ({ deja: [], suite: [] });
    chercherOpenFoodFactsNom = async () => [];
    etatIAIphoneLu = false;
    await ouvrirPhoto('lunch');
    const c = document.createElement('canvas'); c.width = 64; c.height = 64; c.getContext('2d').fillRect(0, 0, 30, 30);
    const blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg'));
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'r.jpg', { type: 'image/jpeg' }));
    const inp = document.getElementById('ai-file-input'); inp.files = dt.files; inp.dispatchEvent(new Event('change'));
    await new Promise(ok => setTimeout(ok, 100));
    await analyserRepasGemini();
    const avecPhoto = { appels: appels.slice(), noms: detectedBufferGemini.map(a => a.name), consigne };
    appels.length = 0;
    await ouvrirPhoto('lunch');
    document.getElementById('ai-description').value = 'riz et poulet';
    await analyserRepasGemini();
    return { avecPhoto, sansPhoto: appels.slice() };
  });
  // Photo : quatre gros plans (noms seulement), puis la voie normale avec l'image ;
  // réponse illisible → format imposé en texte seul, sur cette réponse.
  assert.deepEqual(r.avecPhoto.appels, [['zone', true, 60], ['zone', true, 60], ['zone', true, 60], ['zone', true, 60], ['texte', true], ['json', false, true]]);
  // Les indices : noms des gros plans sans doublon, étiquettes du détecteur sans la table ni les trop incertaines.
  assert.match(r.avecPhoto.consigne, /Aliments repérés en gros plan : saumon fumé, pain, radis, fromage frais\./);
  assert.match(r.avecPhoto.consigne, /Indices d'un détecteur d'images \(en anglais\) : smoked salmon, bread\./);
  assert.deepEqual(r.avecPhoto.noms, ['riz cuit', 'poulet grillé']);
  assert.deepEqual(r.sansPhoto, [['json', false, false]]);
}));
