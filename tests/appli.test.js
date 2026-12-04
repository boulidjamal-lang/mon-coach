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
  const liste = sw.match(/const A_PRECHARGER = \[([^\]]*)\]/)[1];
  for (const f of ["'index.html'", "'assets/styles.css'", "'assets/donnees.js'", "'assets/recettes.js'"]) assert.ok(liste.includes(f), f);
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  assert.ok(html.includes('<script src="assets/donnees.js"></script>'));
  // Les recettes ne bloquent plus la page : chargées à part, mais toujours préchargées hors ligne.
  assert.ok(!html.includes('<script src="assets/recettes.js"></script>'), 'plus de balise bloquante pour les recettes');
  assert.ok(html.includes("s.src = 'assets/recettes.js'"), 'chargeur à la demande');
  for (const f of ['assets/styles.css', 'assets/donnees.js', 'assets/recettes.js']) assert.ok(fs.existsSync(path.join(RACINE, f)), f);
});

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
  await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // règle hors bêta : sans les vidéos SmartWorkout, avec les mouvements 3D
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

test("rotations de l'épaule : la coiffe des rotateurs travaille (sous-scapulaire en interne, sous-épineux et petit rond en externe) — en rose plein dans la 3D, nommée dans la liste et la fiche", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const coiffe = role => ({ groupe: 'epaules', faisceau: null, role });
    const S = [
      { id: 'subscapulaire', app: [coiffe('stabilisateur')] }, { id: 'infra_epineux', app: [coiffe('stabilisateur')] },
      { id: 'petit_rond', app: [coiffe('stabilisateur')] }, { id: 'supra_epineux', app: [coiffe('stabilisateur')] },
      { id: 'deltoide_anterieur', app: [{ groupe: 'epaules', faisceau: 'delt_ant', role: 'principal' }] }
    ];
    const N = neutresExerciceAtlas(), plein = melangerCouleurs(N.muscle, couleurCssAtlas('--corps-cible', '#f472b6'), 1);
    const pleins = id => { const c = carteExerciceAtlas(trouverExercice(id), S).couleurs; return S.filter(x => c[x.id] === plein).map(x => x.id); };
    const ids = ['e1267', 'e1268', 'e1269', 'sw-rotation-externe-en-decubitus-lateral', 'sw-rotation-externe-de-l-x27-epaule-en-position-assise', 'sw-rotation-cubaine-avec-halteres', 'e43'];
    const res = { exos: ids.map(id => { const e = trouverExercice(id); return [e.nom, e.materiel, e.groupe]; }), pleins: ids.map(pleins),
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
  // Rotation interne : le sous-scapulaire (et, en surface, le deltoïde antérieur) ; externe : sous-épineux et petit rond.
  assert.deepEqual(r.pleins, [['subscapulaire', 'deltoide_anterieur'], ['infra_epineux', 'petit_rond'], ['infra_epineux', 'petit_rond'], ['infra_epineux', 'petit_rond'],
    ['infra_epineux', 'petit_rond'], ['infra_epineux', 'petit_rond'], []]);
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
  assert.equal(r.feuille, true); assert.equal(r.cache, true); assert.match(r.titre, /^Ajouter à : /);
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

test("feuille de style externe (lot 14) : le CSS vit dans assets/styles.css, la page n'en garde que la règle du dégradé SVG, et les jetons de dessin s'appliquent", () => avecAppli({}, async ({ page }) => {
  const html = fs.readFileSync(path.join(RACINE, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(RACINE, 'assets', 'styles.css'), 'utf8');
  const inline = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(m => m[1].trim());
  assert.ok(html.includes('<link rel="stylesheet" href="assets/styles.css">'));
  assert.deepEqual(inline.map(b => b.split('\n').length), [1], 'une seule règle encore dans la page');
  assert.match(inline[0], /url\(#grad-onglet\)/);
  assert.ok(css.length > 150000, 'la feuille contient le dessin : ' + css.length + ' octets');
  assert.ok(!/url\(#/.test(css), 'aucune référence à un élément de la page depuis la feuille');
  const r = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return { bg: cs.getPropertyValue('--bg').trim() !== '', texte: cs.getPropertyValue('--text').trim() !== '', police: getComputedStyle(document.body).fontFamily,
      // Sous file://, les règles d'une feuille externe ne se lisent pas (origine) : sa présence et ses effets suffisent.
      feuille: [...document.styleSheets].some(s => (s.href || '').endsWith('assets/styles.css')),
      onglet: getComputedStyle(document.querySelector('.onglet')).display !== 'inline' };
  });
  assert.deepEqual([r.bg, r.texte, r.feuille, r.onglet], [true, true, true, true]);
  assert.match(r.police, /Inter|Manrope|system-ui|-apple-system/);
}));

test("app iOS (refonte B) : fond système nu, échelle SF, bouton principal en accent, grand titre replié en barre compacte, menu contextuel à l'appui long, cran haptique des sélecteurs", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const pause = ms => new Promise(ok => setTimeout(ok, ms));
    const res = {};
    const racine = getComputedStyle(document.documentElement);
    res.fond = [getComputedStyle(document.body, '::before').display, getComputedStyle(document.body, '::before').backgroundImage.includes('linear-gradient')];
    res.proteine = racine.getPropertyValue('--protein').trim();
    allerA('seance'); renderApp();
    res.titre = getComputedStyle(document.querySelector('#ecran-seance .titre-ecran')).fontSize;
    const btn = document.querySelector('.btn-primary');
    res.primaire = btn ? getComputedStyle(btn).backgroundColor : null;
    // Le grand titre passé sous la barre d'état : le titre compact prend le relais, pas sur Repas, pas sous une fenêtre.
    majTitreReplie(300); await pause(60);
    const compact = document.getElementById('titre-compact');
    res.replie = [document.documentElement.classList.contains('titre-replie'), compact.textContent, getComputedStyle(compact).opacity];
    allerA('repas'); renderApp(); majTitreReplie(300); await pause(60);
    res.replieRepas = [compact.textContent, getComputedStyle(compact).opacity];
    majTitreReplie(0);
    res.deplie = document.documentElement.classList.contains('titre-replie');
    // Menu contextuel : appui long sur un aliment → dupliquer, puis supprimer.
    const jour = todayStr(); const d = getDay(jour);
    d.meals.lunch = [{ name: 'Riz', grams: 150, kcal: 195, p: 4, c: 42, f: 1 }]; saveData(jour); renderMeals(d);
    window.__appelsNatifs.length = 0;
    // La liste se redessine à chaque action : la ligne se relit à chaque appui.
    const appui = async () => { const ligne = document.querySelector('#meals-container .food-item-ligne'); const rect = ligne.getBoundingClientRect(); ligne.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: rect.left + 30, clientY: rect.top + 18, pointerId: 1, button: 0 })); await pause(560); };
    await appui();
    const menu = document.querySelector('.menu-ctx');
    res.menu = menu ? [...menu.querySelectorAll('button')].map(b => b.textContent.trim()) : null;
    res.menuTitre = menu && menu.querySelector('.menu-ctx-titre').textContent;
    res.haptiqueMenu = window.__appelsNatifs.filter(a => a[0] === 'Haptics').map(a => a[1] + ':' + (a[2] && a[2].style || a[2] && a[2].type || ''));
    menu.querySelectorAll('button')[1].click(); await pause(50);
    res.apresDupliquer = [getDay(jour).meals.lunch.length, !!document.querySelector('.menu-ctx')];
    // Un appui trop court ou qui bouge n'ouvre rien.
    const l2 = document.querySelector('#meals-container .food-item-ligne');
    const rect = l2.getBoundingClientRect();
    l2.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: rect.left + 30, clientY: rect.top + 18, pointerId: 1, button: 0 }));
    document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: rect.left + 60, clientY: rect.top + 18, pointerId: 1 }));
    await pause(560);
    res.bouge = !!document.querySelector('.menu-ctx');
    await appui();
    document.querySelector('.menu-ctx button.destructif').click(); await pause(50);
    res.apresSupprimer = getDay(jour).meals.lunch.length;
    // Le voile ferme le menu ; le cran haptique sur un sélecteur.
    await appui(); document.querySelector('.menu-ctx-voile').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    res.ferme = !document.querySelector('.menu-ctx');
    // Le toucher qui a fermé le menu ne touche pas ce qu'il y avait dessous ; le suivant, si.
    const info = document.querySelector('#meals-container .food-info'); info.click(); await pause(30);
    res.clicAvale = !document.querySelector('#poids-modal.show, #modal-poids.show, .modal.show');
    window.__appelsNatifs.length = 0;
    const segment = document.querySelector('#seance-mode-nav button'); if (segment) segment.click();
    res.haptiqueSegment = window.__appelsNatifs.filter(a => a[0] === 'Haptics').map(a => a[1]);
    return res;
  });
  assert.deepEqual(r.fond, ['block', true], 'la grille de fond du site reste dans l\'app (demandée)');
  assert.ok(['#e4575f', '#ff7b7b'].includes(r.proteine), r.proteine);
  assert.equal(r.titre, '34px', 'grand titre de 34 pt');
  assert.equal(r.primaire, 'rgb(214, 36, 110)', 'bouton principal en accent');
  assert.deepEqual(r.replie, [true, 'Activité', '1']);
  assert.deepEqual(r.replieRepas, ['Repas', '0'], 'Repas garde sa bande du haut');
  assert.equal(r.deplie, false, 'déplié à 0');
  assert.deepEqual(r.menu, ['Modifier la quantité', 'Dupliquer', 'Supprimer'], 'le menu et ses trois actions');
  assert.equal(r.menuTitre, 'Riz', 'le menu dit quel aliment');
  assert.deepEqual(r.haptiqueMenu, ['impact:MEDIUM'], 'un impact moyen à l\'ouverture');
  assert.deepEqual(r.apresDupliquer, [2, false], 'dupliquer : deux aliments, menu fermé');
  assert.equal(r.bouge, false, 'un doigt qui bouge n\'ouvre pas le menu');
  assert.equal(r.apresSupprimer, 1, 'supprimer');
  assert.equal(r.ferme, true, 'le voile ferme le menu');
  assert.equal(r.clicAvale, true, 'le toucher qui ferme le menu ne touche pas ce qu\'il y a dessous');
  assert.ok(r.haptiqueSegment.includes('selectionChanged'), r.haptiqueSegment.join(','));
}));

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

test("app iOS (refonte C) : Repas en héros nu, coach en bandeau, journal en listes groupées puis trois tuiles fixes ; une tuile s'ouvre au toucher, l'eau répond à l'appui long ; le site garde sa roulette", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const pause = ms => new Promise(ok => setTimeout(ok, ms));
    const jour = todayStr(); const d = getDay(jour);
    d.meals.breakfast = [{ name: 'Flocons', grams: 60, kcal: 220, p: 8, c: 36, f: 4 }, { name: 'Lait', grams: 250, unite: 'ml', kcal: 115, p: 8, c: 12, f: 4 }];
    d.eauMl = 500; saveData(jour); allerA('repas'); renderApp(); await pause(80);
    const ecran = document.getElementById('ecran-repas');
    const ordre = id => getComputedStyle(document.getElementById(id)).order;
    const res = { affichage: getComputedStyle(ecran).display, ordres: [ordre('coach-jour'), ordre('meals-container'), ordre('cartes-stats-repas')].map(Number),
      heros: getComputedStyle(document.querySelector('#ecran-repas .summary-card')).backgroundColor,
      reste: getComputedStyle(document.getElementById('reste-kcals')).fontSize,
      tuiles: getComputedStyle(document.getElementById('cartes-stats-repas')).gridTemplateColumns.split(' ').length,
      roulette: [...document.querySelectorAll('#cartes-stats-repas > *')].map(e => getComputedStyle(e).transform),
      ligne: document.querySelector('#meals-container .food-item-ligne').getBoundingClientRect().height,
      coachHalo: getComputedStyle(document.getElementById('coach-jour'), '::before').display };
    // Toucher la tuile des pas ouvre la saisie (plus d'interception de la roulette).
    document.getElementById('carte-stats-pas').click(); await pause(60);
    res.saisie = [...document.querySelectorAll('.feuille.show, .modal.show')].map(e => e.id);
    document.querySelectorAll('.feuille.show, .modal.show').forEach(m => m.classList.remove('show')); document.body.classList.remove('couche-ouverte');
    // L'eau : un « + » visible, l'appui long propose les autres quantités.
    const boutons = [...document.querySelectorAll('#bloc-eau .eau-boutons .btn-icone')].map(b => getComputedStyle(b).display);
    res.eauBoutons = boutons;
    const tuile = document.getElementById('bloc-eau'); const rect = tuile.getBoundingClientRect();
    tuile.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: rect.left + 20, clientY: rect.top + 20, pointerId: 1, button: 0 })); await pause(560);
    const menu = document.querySelector('.menu-ctx');
    res.menuEau = menu ? [...menu.querySelectorAll('button')].map(b => b.textContent.trim()) : null;
    const avant = Number(getDay(jour).eauMl) || 0;
    menu.querySelectorAll('button')[1].click(); await pause(60);
    res.eau = [avant, Number(getDay(jour).eauMl) || 0];
    return res;
  });
  assert.equal(r.affichage, 'flex');
  assert.deepEqual(r.ordres, [2, 3, 4], 'coach, puis repas, puis tuiles');
  assert.equal(r.heros, 'rgba(0, 0, 0, 0)', 'le héros n\'est plus une carte');
  assert.equal(r.reste, '34px', 'le reste est le chiffre héros');
  assert.equal(r.tuiles, 3, 'trois tuiles');
  assert.ok(r.roulette.every(tr => tr === 'none'), 'plus d\'inclinaison : ' + r.roulette.join(' | '));
  assert.ok(r.ligne >= 44, 'rangée d\'aliment d\'au moins 44 pt : ' + r.ligne);
  assert.equal(r.coachHalo, 'none');
  assert.ok(r.saisie.length >= 1, 'la tuile des pas ouvre la saisie : ' + r.saisie.join(','));
  assert.deepEqual(r.eauBoutons.slice(1), ['none', 'none', 'none', 'none']);
  assert.notEqual(r.eauBoutons[0], 'none');
  assert.deepEqual(r.menuEau, ['+ 250 ml', '+ 500 ml', '+ 1 L', 'Autre quantité…', 'Retirer 250 ml']);
  assert.deepEqual(r.eau, [500, 1000]);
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

test("app iOS (refonte D) : Activité en héros nu, prochaine séance en rose plein lisible, « Créer et explorer » en liste groupée, appui long sur un programme pour ses options ; le site garde ses tuiles et son dégradé", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const pause = ms => new Promise(ok => setTimeout(ok, ms));
    const exo = toutesLesExercices().find(e => e.nom === 'Développé couché avec barre');
    musculationProgrammes = [{ id: 'p1', nom: 'Push', exercices: [{ exerciceId: exo.id, series: [{ reps: 10, poids: 40 }, { reps: 10, poids: 40 }] }] }];
    sauvegarderProgrammes();
    // Deux séries faites cette semaine : le héros montre son grand chiffre.
    musculationHistorique = [{ id: 'h1', date: todayStr(), programmeId: 'p1', programmeNom: 'Push', exercices: [{ exerciceId: exo.id, nom: exo.nom, series: [{ poids: 40, reps: 10, fait: true }, { poids: 40, reps: 10, fait: true }] }] }];
    allerA('seance'); choisirModeSeance('muscu'); renderSeance(); await pause(120);
    const hx = document.querySelector('#ecran-seance .hx');
    const res = { heroFond: getComputedStyle(hx).backgroundImage, heroHalo: getComputedStyle(hx, '::before').display,
      geant: (document.querySelector('#ecran-seance .hx-geant, #ecran-seance .hx-vide b') || {}).tagName ? getComputedStyle(document.querySelector('#ecran-seance .hx-geant, #ecran-seance .hx-vide b')).fontFamily : null };
    const sdj = document.querySelector('#ecran-seance .sdj');
    res.sdj = sdj ? [getComputedStyle(sdj).backgroundColor, getComputedStyle(sdj).backgroundImage, getComputedStyle(sdj).color] : null;
    const grille = document.querySelector('#ecran-seance .actions-grille');
    res.actions = [getComputedStyle(grille).display, getComputedStyle(grille.querySelector('.action-tuile')).display, getComputedStyle(grille.querySelector('.action-tuile'), '::after').content];
    res.primaire = getComputedStyle(document.querySelector('#ecran-seance .btn-primary')).backgroundColor;
    // Appui long sur la carte du programme : ses options s'ouvrent.
    const pc = document.querySelector('#programmes-liste-container .pc'); const rect = pc.getBoundingClientRect();
    window.__appelsNatifs.length = 0;
    pc.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: rect.left + 40, clientY: rect.top + 40, pointerId: 1, button: 0 })); await pause(560);
    res.options = !document.getElementById('menu-programme-popup').classList.contains('hidden');
    res.haptique = window.__appelsNatifs.filter(a => a[0] === 'Haptics').map(a => a[1] + ':' + (a[2] && a[2].style || ''));
    return res;
  });
  assert.equal(r.heroFond, 'none', 'héros sans dégradé');
  assert.equal(r.heroHalo, 'none');
  assert.ok(r.geant && /rounded/i.test(r.geant), 'chiffre héros arrondi : ' + r.geant);
  assert.ok(r.sdj, 'une prochaine séance proposée');
  assert.deepEqual([r.sdj[0], r.sdj[1], r.sdj[2]], ['rgb(214, 36, 110)', 'none', 'rgb(255, 255, 255)'], 'bloc rose plein, texte blanc');
  assert.deepEqual(r.actions, ['block', 'grid', '"›"']);
  assert.equal(r.primaire, 'rgb(214, 36, 110)');
  assert.equal(r.options, true, 'les options du programme s\'ouvrent');
  assert.ok(r.haptique.includes('impact:MEDIUM'), r.haptique.join(','));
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

test("app iOS (refonte E) : Progrès en héros nu et tuiles en surfaces, objectif actif teinté d'accent, réglages en liste groupée (en-têtes en capitales, rangées de 44 pt), champs sur fond système, toast en capsule avec l'action en accent", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const pause = ms => new Promise(ok => setTimeout(ok, ms));
    allerA('stats'); renderApp(); await pause(150);
    const heros = document.querySelector('#ecran-stats .pg-heros'), tuile = document.querySelector('#ecran-stats .pg-tuile');
    const res = { heros: heros ? [getComputedStyle(heros).backgroundColor, getComputedStyle(heros).boxShadow, getComputedStyle(heros.querySelector('h3')).fontSize] : null,
      tuile: tuile ? [getComputedStyle(tuile).boxShadow, getComputedStyle(tuile.querySelector('b')).fontFamily] : null };
    allerA('reglages'); renderApp(); await pause(150);
    const on = document.querySelector('#ecran-reglages .obj-tuile.on');
    res.objectif = on ? [getComputedStyle(on).boxShadow, getComputedStyle(on).color, getComputedStyle(on.querySelector('.obj-ic')).backgroundColor] : null;
    res.modif = getComputedStyle(document.querySelector('#ecran-reglages .pf-modif')).color;
    ouvrirModal('reglages-modal'); await pause(100);
    const titre = document.querySelector('#reglages-modal .reglages-titre'), ligne = document.querySelector('#reglages-modal .ligne-reglage');
    res.reglages = [getComputedStyle(titre).textTransform, Math.round(ligne.getBoundingClientRect().height) >= 44, getComputedStyle(ligne.querySelector('.ligne-txt b')).fontWeight];
    fermerModal('reglages-modal');
    const champ = document.querySelector('#base-age');
    res.champ = [getComputedStyle(champ).borderTopWidth, getComputedStyle(champ).borderTopLeftRadius];
    afficherAnnulation('Aliment retiré', () => {}); await pause(50);
    const toast = document.getElementById('toast-annuler'), bouton = toast.querySelector('button');
    res.toast = [getComputedStyle(toast).borderTopLeftRadius, getComputedStyle(bouton).backgroundColor, getComputedStyle(bouton).color];
    const vide = document.createElement('div'); vide.className = 'vide'; vide.textContent = 'Rien'; document.body.appendChild(vide);
    res.vide = getComputedStyle(vide).fontSize; vide.remove();
    return res;
  });
  assert.ok(r.heros, 'un héros sur Progrès');
  assert.deepEqual([r.heros[0], r.heros[1], r.heros[2]], ['rgba(0, 0, 0, 0)', 'none', '22px'], 'héros nu, phrase en 22 pt');
  assert.ok(r.tuile && r.tuile[0] === 'none' && /rounded/i.test(r.tuile[1]), 'tuile sans ombre, chiffre arrondi : ' + r.tuile);
  assert.ok(r.objectif, 'un objectif actif');
  assert.deepEqual([r.objectif[0], r.objectif[1], r.objectif[2]], ['none', 'rgb(214, 36, 110)', 'rgb(214, 36, 110)'], 'objectif actif teinté');
  assert.equal(r.modif, 'rgb(214, 36, 110)');
  assert.deepEqual(r.reglages, ['uppercase', true, '400']);
  assert.deepEqual(r.champ, ['0px', '12px']);
  assert.deepEqual(r.toast, ['999px', 'rgba(0, 0, 0, 0)', 'rgb(214, 36, 110)']);
  assert.equal(r.vide, '15px');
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

test('Administration : les animations à valider, chacune à côté de sa référence, en grand d\'un toucher, une seule à la fois, et nulle part ailleurs', () => avecAppli({}, async ({ page }) => {
  await installerFauxAdmin(page);
  const r = await page.evaluate(async () => {
    allerA('admin');
    ouvrirAnimationsAdmin();
    const blocs = [...document.querySelectorAll('#admin-animations-liste .adm-anim')];
    const noms = blocs.map(b => b.querySelector('b').textContent);
    basculerAnimationAdmin(blocs[0].querySelector('button'));
    const v1 = [...blocs[0].querySelectorAll('video')].map(v => v.getAttribute('src'));
    // En grand : la vidéo touchée sur tout l'écran, puis l'autre, puis fermée.
    agrandirAnimationAdmin(blocs[0].querySelector('.adm-anim-duo figure'));
    const grand1 = document.querySelector('.adm-anim-plein video').getAttribute('src');
    document.querySelector('.adm-anim-plein-autre').click();
    const grand2 = document.querySelector('.adm-anim-plein video').getAttribute('src');
    document.querySelector('.adm-anim-plein-fermer').click();
    const grandFerme = !document.querySelector('.adm-anim-plein');
    basculerAnimationAdmin(blocs[1].querySelector('button'));
    const ouverts = document.querySelectorAll('#admin-animations-liste video').length;
    fermerFeuilles();
    const apresFermeture = document.querySelectorAll('#admin-animations-liste video').length;
    // Hors de cette feuille, aucune page ne lit assets/animations.
    const ailleurs = [...document.querySelectorAll('video, img, source')].filter(e => /assets\/animations\//.test(e.getAttribute('src') || '') && !e.closest('#feuille-admin-animations')).length;
    return { n: blocs.length, noms, v1, grand1, grand2, grandFerme, ouverts, apresFermeture, ailleurs, fichiers: ANIMATIONS_A_VALIDER.map(a => a[1]) };
  });
  assert.equal(r.n, r.fichiers.length);
  assert.ok(r.n >= 1 && !r.noms.some(n => !n));
  assert.equal(r.v1[0], 'assets/animations/' + r.fichiers[0] + '.mp4', 'la vidéo maison à gauche');
  assert.match(r.v1[1] || '', /^assets\/videos-sw\/.+\.mp4$/, 'la référence à droite');
  assert.deepEqual([r.grand1, r.grand2, r.grandFerme], [r.v1[0], r.v1[1], true], 'en grand : l\'une, puis l\'autre, puis fermée');
  assert.equal(r.ouverts, 2, 'une seule comparaison ouverte à la fois');
  assert.equal(r.apresFermeture, 0, 'les vidéos s\'arrêtent avec la feuille');
  assert.equal(r.ailleurs, 0);
  for (const f of r.fichiers) assert.ok(fs.existsSync(path.join(RACINE, 'assets', 'animations', f + '.mp4')), f + '.mp4 présent');
}));

test('Administration : la nouvelle 3D — le corps détaillé sur chaque exercice animé, éclairé comme les vidéos, la référence dessous, arrêtée avec la feuille', () => avecAppli({ https: true }, async ({ page }) => {
  await installerFauxAdmin(page);
  await page.evaluate(() => { allerA('admin'); ouvrirNouvelle3DAdmin(); listerNouvelle3DAdmin('curl'); });
  const n = await page.evaluate(() => document.querySelectorAll('#admin-3d-liste button').length);
  assert.ok(n >= 3, 'la recherche trouve les curls : ' + n);
  await page.evaluate(() => montrerNouvelle3DAdmin('e338'));
  await page.waitForFunction(() => document.querySelector('#admin-3d-vue canvas') || /pas pu/.test(document.getElementById('admin-3d-vue').textContent), null, { timeout: 120000 });
  const r = await page.evaluate(() => ({ toile: !!document.querySelector('#admin-3d-vue canvas'), ref: (document.querySelector('#admin-3d-ref video') || {}).getAttribute ? document.querySelector('#admin-3d-ref video').getAttribute('src') : null, niveau: admin3D && admin3D.atlas.niveauPeau(), sommets: admin3D && admin3D.atlas.mesures().sommets }));
  assert.ok(r.toile, 'le corps détaillé s\'affiche');
  assert.equal(r.niveau, 2, 'peau de la tête, des mains et des pieds seulement');
  assert.ok(r.sommets > 400000, 'le corps détaillé (et non l\'atlas de l\'appli) : ' + r.sommets + ' sommets');
  assert.match(r.ref || '', /^assets\/videos-sw\/.+\.mp4$/, 'la référence dessous');
  const apres = await page.evaluate(() => { fermerFeuilles(); return { a: admin3D, toile: !!document.querySelector('#admin-3d-vue canvas'), ref: document.querySelectorAll('#admin-3d-ref video').length }; });
  assert.deepEqual(apres, { a: null, toile: false, ref: 0 }, 'tout s\'arrête avec la feuille');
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
    () => { const P = __seancePiegee(1).notes; monProfil = { bio: P, avatar: 'data:image/jpeg;base64,AA" onerror="window.__xss=1' }; majUIProfilPerso(); }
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

test("une vidéo ou des photos posées autrefois dans Administration ne remplacent plus la 3D d'un exercice de la bibliothèque (miniature, fiche, séance) ; toute copie de SmartWorkout est écartée", () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // règle hors bêta : sans les vidéos SmartWorkout, avec les mouvements 3D
  const r = await page.evaluate(() => {
    // Les corrections telles que le serveur les rend (exercices_base_overrides) : une vidéo hébergée ailleurs
    // que chez SmartWorkout, des photos.
    appliquerOverridesBase([{ id: 'e265', donnees: { video: 'https://videos.exemple.fr/squat.mp4', img: ['https://images.exemple.fr/squat.jpg'] } }]);
    const exo = trouverExercice('e265');
    const res = { vignette: medaillonExercice(exo).slice(0, 80), vignetteSeance: medaillonExercice(exo, true).slice(0, 80) };
    afficherFicheExerciceBiblio('e265');
    const fiche = document.getElementById('fiche-exercice-container');
    res.fiche = { trois_d: !!fiche.querySelector('#fiche-exo-3d'), video: !!fiche.querySelector('.fiche-exo-video, video.hd') };
    fermerModal('fiche-exercice-modal');
    // En séance : la vidéo n'est pas préchargée, et toucher la miniature ouvre l'atlas sur le mouvement.
    prechargerVideosExercices(['e265']);
    res.prechargee = videosHDAttente.includes('https://videos.exemple.fr/squat.mp4') || videosHD.has('https://videos.exemple.fr/squat.mp4');
    const vrai = window.ouvrirAtlas; let appel = null;
    window.ouvrirAtlas = (mode, options) => { appel = [mode, options]; };
    agrandirVideoExercice('e265');
    window.ouvrirAtlas = vrai;
    res.appel = appel;
    // Une copie de SmartWorkout hébergée ailleurs est reconnue à son adresse.
    res.copies = ['https://cdn.exemple.com/smartworkout/x.mp4', 'https://smart-workout.b-cdn.net/v.mp4', 'https://api.smartworkout.app/asset/video/1.mp4'].map(mediaTiersInterdit);
    res.autre = mediaTiersInterdit('https://videos.exemple.fr/squat.mp4');
    return res;
  });
  assert.match(r.vignette, /^<img class="vignette-3d[^"]*" src="assets\/atlas\/vignettes\/e265\.webp"/);
  assert.match(r.vignetteSeance, /^<img class="vignette-3d[^"]*" src="assets\/atlas\/vignettes\/e265\.webp"/);
  assert.deepEqual(r.fiche, { trois_d: true, video: false });
  assert.equal(r.prechargee, false);
  assert.deepEqual(r.appel, ['exercice', { exercice: 'e265' }]);
  assert.deepEqual([r.copies, r.autre], [[true, true, true], false]);
}));

test("vidéo filmée du corps 3D (aucune pour l'instant) : posée sur un exercice, la fiche la montre avec le crédit CC BY de son auteur, et la 3D reste à portée d'un bouton", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; VIDEOS_CORPS['sw-muscle-up'] = 'assets/videos-corps/sw-muscle-up.mp4';
    afficherFicheExerciceBiblio('sw-muscle-up'); choisirOngletFiche('technique');
    const fiche = document.getElementById('fiche-exercice-container');
    const v = fiche.querySelector('.fiche-exo-film video');
    const res = { src: v && v.getAttribute('src'), muet: !!(v && v.muted), enLigne: !!(v && v.hasAttribute('playsinline')),
      credit: /AaronJOlson/.test(fiche.textContent) && /CC BY 4\.0/.test(fiche.textContent), troisD: !!fiche.querySelector('#fiche-exo-3d') };
    basculerMediaFiche('sw-muscle-up', '3d');
    res.apres3D = { troisD: !!fiche.querySelector('#fiche-exo-3d'), retour: /Voir la vidéo/.test(fiche.textContent) };
    basculerMediaFiche('sw-muscle-up', 'film');
    res.retourFilm = !!fiche.querySelector('.fiche-exo-film video');
    fermerModal('fiche-exercice-modal');
    // Un autre exercice garde son mouvement en 3D.
    afficherFicheExerciceBiblio('e265');
    res.autre = { film: !!document.querySelector('#fiche-exercice-container .fiche-exo-film'), troisD: !!document.querySelector('#fiche-exercice-container #fiche-exo-3d') };
    fermerModal('fiche-exercice-modal');
    return res;
  });
  assert.deepEqual(r, { src: 'assets/videos-corps/sw-muscle-up.mp4', muet: true, enLigne: true, credit: true, troisD: false,
    apres3D: { troisD: true, retour: true }, retourFilm: true, autre: { film: false, troisD: true } });
}));

test("bêta : les fiches montrent la vidéo SmartWorkout (copie dans l'appli, source citée, aucun lien vers leurs serveurs), l'agrandissement aussi ; la 3D reste à un bouton ; un exercice maison n'en a pas", () => avecAppli({}, async ({ page }) => {
  const r = await page.evaluate(() => {
    const res = { beta: VIDEOS_SW_BETA };
    afficherFicheExerciceBiblio('sw-crunch-avec-ramene-de-genoux'); choisirOngletFiche('technique');
    const f = document.getElementById('fiche-exercice-container');
    const place = f.querySelector('.fiche-exo-video .hd-place, .fiche-exo-video video');
    res.url = place && (place.dataset.url || place.getAttribute('src'));
    res.source = { texte: (f.querySelector('.fiche-exo-note-source') || {}).textContent || '', lien: !!f.querySelector('.fiche-exo-note-source a'), smartworkoutEnLigne: /smartworkout\.app/i.test(f.innerHTML) };
    res.troisD = !!f.querySelector('#fiche-exo-3d');
    basculerMediaFiche('sw-crunch-avec-ramene-de-genoux', '3d');
    res.apres3D = { troisD: !!f.querySelector('#fiche-exo-3d'), retour: /Voir la vidéo/.test(f.textContent) };
    basculerMediaFiche('sw-crunch-avec-ramene-de-genoux', 'sw');
    res.retour = !!f.querySelector('.fiche-exo-video');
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
  assert.deepEqual([r.troisD, r.apres3D, r.retour, r.zoom, r.maison, r.horsBeta], [false, { troisD: true, retour: true }, true, true, null, null]);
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
    res.sources = vids.slice(0, 2).map(v => v.getAttribute('src'));
    fermerModal('picker-exercices-modal');
    return res;
  });
  assert.match(r.html, /^<img class="vignette-sw vignette-differee" src="assets\/videos-sw\/[0-9a-f-]+\.jpg"[^>]* data-video="assets\/videos-sw\/[0-9a-f-]+\.mp4"/);
  assert.ok(r.boucles >= 1 && r.boucles <= 4, 'de une à quatre boucles : ' + r.boucles);
  assert.ok(r.jouent >= 1, 'au moins une boucle joue');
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
  assert.deepEqual(r.miseAJour, [true, [['', 'reload'], ['index.html', 'reload'], ['donnees.js', 'reload'], ['recettes.js', 'reload']]]);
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
  assert.deepEqual(r, { hier: 'Comme hier', copies: ["Flocons d'avoine", 'Lait demi-écrémé'], icones: ['🥣', '🥛'], apresSuppr: 1, apresAnnul: ["Flocons d'avoine", 'Lait demi-écrémé'],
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
    res.titreMatin = document.getElementById('feuille-repas-titre').textContent;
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
    res.reste = /Il te reste|dépassé/.test(document.querySelector('#ajout-pied .ajout-reste').textContent);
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
  assert.equal(r.titre, 'Ajouter à : Déjeuner');
  assert.deepEqual(r.sections, ['Reprendre un repas', 'Souvent au déjeuner', 'Recettes']);
  assert.deepEqual(r.habituels, ['Poulet', 'Riz'], 'au déjeuner, pas la banane du matin');
  assert.deepEqual(r.ajoute, [['Poulet', 180, 297]]);
  assert.equal(r.resteOuverte, true);
  assert.equal(r.coche, true);
  assert.match(r.pied, /^Déjeuner · 1 aliment · 297 kcalIl te reste [\d\s\u202f]+ kcal aujourd’huiAnnuler le dernier$/);
  assert.deepEqual(r.decoche, [0, false, '+']);
  assert.deepEqual(r.recoche, [[['Poulet', 180]], true]);
  assert.equal(r.apresAnnul, 0);
  assert.match(r.piedApres[0], /^Déjeuner · 0 aliment · 0 kcalIl te reste /);
  assert.equal(r.piedApres[1], false);
  assert.equal(r.titreMatin, 'Ajouter à : Petit-déjeuner');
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
  assert.match(r.apresDetail[3], /Déjeuner · 1 aliment/);
  assert.equal(r.reprise, 'Comme le ' + await page.evaluate(() => formatDateDisplay(shiftDate(todayStr(), -2)).toLowerCase()));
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
  assert.ok(suivantes.length >= 2 && suivantes.every(q => q.filtres.some(f => f[0] === 'gt')), 'lecture incrémentale : ' + JSON.stringify(suivantes.map(q => q.filtres)));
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
    // Adresse déjà inscrite : rien n'est créé, retour à la connexion.
    existe = true;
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
  assert.match(r.cree[0], /^Compte créé/);
  assert.equal(r.cree[1], 1);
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

test("app iPhone : une fois la page défilée, seul le titre compact de l'écran se pose en haut (refonte iOS B) ; réglages marche/arrêt en interrupteurs ; pas de sélection de texte hors des champs", () => avecAppli({ natif: true }, async ({ page }) => {
  // Au défilement, le grand titre passe sous la barre d'état et le titre compact prend le relais : rien d'autre en haut.
  await page.evaluate(() => { document.body.style.minHeight = '4000px'; allerA('seance'); window.scrollTo(0, 700); majTitreReplie(700); });
  await page.waitForTimeout(200);
  const enHaut = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(e => {
    const st = getComputedStyle(e);
    if (st.position !== 'fixed' || st.display === 'none' || st.visibility === 'hidden' || +st.opacity === 0) return false;
    const r = e.getBoundingClientRect();
    return r.height > 0 && r.height < 200 && r.top < 60 && r.bottom > 0;
  }).map(e => e.className + ':' + e.textContent.trim()));
  assert.deepEqual(enHaut, ['titre-compact:Activité']);   // le titre compact, et rien d'autre : ni barre, ni bande
  await page.evaluate(() => allerA('stats'));
  const r = await page.evaluate(() => {
    const largeur = id => getComputedStyle(document.getElementById(id)).width;
    return { interrupteurs: [...document.querySelectorAll('input.interrupteur')].map(i => i.id + ':' + i.getAttribute('role') + ':' + getComputedStyle(i).width).sort(),
      accords: ['accord-conditions', 'accord-sante', 'compte-accord-conditions', 'compte-accord-sante'].map(largeur),
      selection: [getComputedStyle(document.body).userSelect, getComputedStyle(document.getElementById('compte-email-input')).userSelect] };
  });
  assert.deepEqual(r.interrupteurs, ['ajustement-balance', 'partage-masquer-charges', 'profil-partage', 'profil-partage-direct', 'rappel-avant', 'rappel-defi', 'rappel-eau', 'rappel-pesee', 'rappel-proteines',
    'rappel-seance', 'rappel-serie', 'reglage-demander-rir', 'vitrine-ajustement'].map(id => id + ':switch:51px').sort());
  // Les cases d'accord (conditions, données de santé) restent des cases.
  assert.deepEqual(r.accords, ['22px', '22px', '22px', '22px']);
  assert.deepEqual(r.selection, ['none', 'text']);
}));

test("app iPhone : verre liquide sur ce qui flotte (Musculation / Cardio, onglets et période de Progrès, série, « Ajouter » de Tes gymbros) ; dans chaque sélecteur, une bulle glisse sous le choix", () => avecAppli({ natif: true }, async ({ page }) => {
  await page.evaluate(() => { sessionUtilisateur = { id: 'moi', email: 'moi@x.fr' }; gymbroLiensActifs = true; gymbroLiens = []; renderRangeesGymbros(); allerA('seance'); choisirModeSeance('muscu'); });
  await page.waitForTimeout(300);
  const verre = sels => page.evaluate(sels => sels.map(s => /blur/.test(getComputedStyle(document.querySelector(s)).backdropFilter)), sels);
  assert.deepEqual(await verre(['#seance-mode-nav', '#stats-onglets-nav', '#gymbros-rangee .gav--inviter > i', '#pg-periode-btn', '#serie-jours']), [true, true, true, true, true]);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#gymbros-rangee .gav--inviter > i')).borderTopStyle), 'none');
  // La bulle se cale sur le bouton choisi, et le suit ; sur les barres en verre, le choix s'écrit en rose.
  const bulle = id => page.evaluate(id => {
    const seg = document.getElementById(id), choisi = seg.querySelector(':scope > button[aria-pressed="true"]');
    return { posee: seg.classList.contains('a-bulle') && getComputedStyle(seg, '::after').content !== 'none',
      cale: seg.style.getPropertyValue('--bulle-x') === choisi.offsetLeft + 'px' && seg.style.getPropertyValue('--bulle-l') === choisi.offsetWidth + 'px',
      fond: getComputedStyle(choisi).backgroundColor, couleur: getComputedStyle(choisi).color, autre: getComputedStyle(seg.querySelector(':scope > button[aria-pressed="false"]')).color };
  }, id);
  assert.deepEqual(await bulle('seance-mode-nav'), { posee: true, cale: true, fond: 'rgba(0, 0, 0, 0)', couleur: 'rgb(214, 36, 110)', autre: 'rgb(0, 0, 0)' });
  await page.evaluate(() => choisirModeSeance('cardio'));
  await page.waitForTimeout(200);
  assert.deepEqual(await bulle('seance-mode-nav'), { posee: true, cale: true, fond: 'rgba(0, 0, 0, 0)', couleur: 'rgb(214, 36, 110)', autre: 'rgb(0, 0, 0)' });
  // Progrès : la barre est cachée tant qu'on n'y est pas, la bulle s'y pose en arrivant.
  await page.evaluate(() => { allerA('stats'); choisirOngletStats('poids'); });
  await page.waitForTimeout(300);
  assert.deepEqual(await bulle('stats-onglets-nav'), { posee: true, cale: true, fond: 'rgba(0, 0, 0, 0)', couleur: 'rgb(214, 36, 110)', autre: 'rgb(0, 0, 0)' });
  // Dans une fenêtre (thème des Réglages) : la même bulle, sur le fond gris du sélecteur.
  await page.evaluate(() => ouvrirModal('reglages-modal'));
  await page.waitForTimeout(400);
  const theme = await bulle('segment-theme');
  assert.equal(theme.posee && theme.cale, true, JSON.stringify(theme));
  assert.equal(theme.fond, 'rgba(0, 0, 0, 0)');
}));

test("app iPhone : clavier ouvert, une fenêtre courte grandit vers le haut, posée en bas, tout son contenu au-dessus du clavier ; elle reprend sa taille quand il se ferme", () => avecAppli({ natif: true }, async ({ page }) => {
  const clavier = h => page.evaluate(h => window.dispatchEvent(Object.assign(new Event(h ? 'keyboardWillShow' : 'keyboardWillHide'), { keyboardHeight: h })), h);
  const mesure = sel => page.evaluate(sel => { const c = document.querySelector(sel), r = c.getBoundingClientRect(), d = [...c.children].pop().getBoundingClientRect();
    return { bas: Math.round(window.innerHeight - r.bottom), haut: Math.round(r.top), dernier: Math.round(window.innerHeight - d.bottom) }; }, sel);
  for (const [ouvrir, sel] of [["ouvrirModal('compte-modal')", '#compte-modal .modal-content'], ["ouvrirSaisieRapide('poids')", '#feuille-saisie-rapide .feuille-contenu']]) {
    await page.evaluate(f => { fermerFeuilles(); document.querySelectorAll('.modal.show').forEach(m => m.classList.remove('show')); (0, eval)(f); }, ouvrir);
    await page.waitForTimeout(700);
    const avant = await mesure(sel);
    assert.ok(avant.bas <= 10, sel + ' posée en bas');
    await clavier(336);
    await page.waitForTimeout(600);
    const e = await mesure(sel);
    assert.ok(e.bas <= 10, sel + ' reste posée en bas (elle ne remonte pas) : ' + JSON.stringify(e));
    assert.ok(e.dernier >= 336 - 2 && e.haut >= 0, sel + ' son contenu passe au-dessus du clavier : ' + JSON.stringify(e));
    await clavier(0);
    await page.waitForTimeout(600);
    const apres = await mesure(sel);
    assert.ok(Math.abs(apres.haut - avant.haut) <= 2, sel + ' reprend sa taille : ' + JSON.stringify(apres));
  }
}));

test("app iPhone : une feuille se ferme en tirant sa poignée ; un aliment glissé vers la gauche est supprimé (la croix reste pour VoiceOver)", () => avecAppli({ natif: true }, async ({ page }) => {
  // Feuille d'ajout : tirée de 40 px, elle remonte ; tirée de 160 px, elle se ferme.
  await page.evaluate(() => { allerA('repas'); ouvrirFeuilleRepas('lunch'); });
  await page.waitForTimeout(600);
  const poignee = await page.evaluate(() => { const r = document.querySelector('#feuille-repas .feuille-poignee').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  const tirer = async dy => { await page.mouse.move(poignee.x, poignee.y); await page.mouse.down(); for (let i = 1; i <= 8; i++) await page.mouse.move(poignee.x, poignee.y + dy * i / 8); await page.mouse.up(); await page.waitForTimeout(500); };
  await tirer(40);
  assert.equal(await page.evaluate(() => document.getElementById('feuille-repas').classList.contains('show')), true);
  await tirer(160);
  assert.equal(await page.evaluate(() => document.getElementById('feuille-repas').classList.contains('show')), false);
  // Un aliment : un petit glissement le laisse, un grand le supprime.
  await page.evaluate(() => {
    const j = getDay(todayStr()); j.meals.lunch = [{ name: 'Riz', grams: 200, kcal: 260, p: 5, c: 56, f: 1 }, { name: 'Poulet', grams: 150, kcal: 248, p: 46, c: 0, f: 5 }];
    saveData(todayStr()); renderApp();
  });
  const ligne = async () => page.evaluate(() => {
    const el = document.querySelector('#meals-container .meal-card[data-repas="lunch"] .food-item-ligne');
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect(); return { x: r.x + r.width * .8, y: r.y + r.height / 2, l: r.width };
  });
  const glisser = async dx => { const l = await ligne(); await page.mouse.move(l.x, l.y); await page.mouse.down(); for (let i = 1; i <= 10; i++) await page.mouse.move(l.x + dx * i / 10, l.y); await page.mouse.up(); await page.waitForTimeout(500); };
  const noms = () => page.evaluate(() => getDay(todayStr()).meals.lunch.map(a => a.name));
  await glisser(-40);
  assert.deepEqual(await noms(), ['Riz', 'Poulet']);
  await glisser(-220);
  assert.deepEqual(await noms(), ['Poulet']);
  // La croix est toujours là (VoiceOver), mais plus visible.
  assert.deepEqual(await page.evaluate(() => { const b = document.querySelector('#meals-container .btn-delete'); const r = b.getBoundingClientRect(); return [!!b, r.width <= 1]; }), [true, true]);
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
  await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // règle hors bêta : sans les vidéos SmartWorkout, avec les mouvements 3D
  const requetes = [];
  page.on('request', r => requetes.push(r.url()));
  const r = await page.evaluate(async () => {
    // La fiche montre d'abord le mouvement en 3D ; ici on regarde ce qu'elle montre sans lui (appareil sans WebGL 2,
    // ou « Voir la photo ») : c'est là que se jouent les droits des images.
    window.WebGL2RenderingContext = undefined;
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
  // La vignette n'est plus la silhouette du groupe : la miniature de l'atlas, rendue par nous (ni vidéo, ni image tierce).
  assert.match(r.vignette, /^<img class="vignette-3d" src="assets\/atlas\/vignettes\/sw-crunch-avec-ramene-de-genoux\.webp"/);
  assert.doesNotMatch(r.vignette, /miniatures|smartworkout|<video/);
  assert.doesNotMatch(r.agrandi, /video|smartworkout/i);
  assert.match(r.agrandi, /schema-repli/);
  assert.equal(r.lienSW, null);
  assert.deepEqual(r.autreVideo, { video: 'https://exemple.fr/demo.mp4', poster: null, page: 'https://exemple.fr/demo.mp4' });
  assert.equal(r.listeSW, false);
  assert.deepEqual(requetes.filter(u => /smartworkout|exercisedb|wger|miniatures/i.test(u)), []);
}));

test("site : comme l'app, ni vidéo SmartWorkout ni GIF ExerciseDB (schéma des muscles à la place) ; chaque image d'exercice cite sa source", () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // règle hors bêta : sans les vidéos SmartWorkout, avec les mouvements 3D
  const r = await page.evaluate(() => {
    window.WebGL2RenderingContext = undefined;   // la fiche sans le mouvement en 3D : la photo, ou le corps dessiné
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
  assert.match(r.vignette, /^<img class="vignette-3d" src="assets\/atlas\/vignettes\/sw-crunch-avec-ramene-de-genoux\.webp"/);
  assert.doesNotMatch(r.vignette, /miniatures|smartworkout/);
}));

test("miniatures 3D : chaque exercice de la bibliothèque a la sienne, rendue sur son mouvement actuel, et rien d'autre", () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // mouvements 3D rallumés pour ce test (coupés dans l'appli pour l'instant)
  const r = await page.evaluate(() => {
    const visibles = EXERCICES_BASE.map(e => e.id).filter(id => mouvementExercice(id) === id);
    const cibles = [...EXERCICES_BASE, ...EXERCICES_RETIRES].map(e => mouvementExercice(e.id)).filter(Boolean);
    // Les exercices repris après la 3D (EXERCICES_SANS_3D) n'ont pas de mouvement : ils ne comptent pas ici.
    return { visibles, cibles: [...new Set(cibles)], base: EXERCICES_BASE.filter(e => !EXERCICES_SANS_3D.has(e.id)).length, sans3d: EXERCICES_BASE.filter(e => EXERCICES_SANS_3D.has(e.id) && mouvementExercice(e.id)).map(e => e.id),
      perso: vignette3DExercice({ id: 'maison', perso: true, groupe: 'biceps' }), sansMouvement: vignette3DExercice({ id: 'inconnu' }) };
  });
  const dossier = path.join(RACINE, 'assets', 'atlas', 'vignettes');
  const releve = JSON.parse(fs.readFileSync(path.join(RACINE, 'outils', 'atlas', 'mouvements', 'vignettes.json'), 'utf8'));
  const table = Object.fromEntries(fs.readFileSync(path.join(RACINE, 'outils', 'atlas', 'mouvements', 'table.txt'), 'utf8').split('\n')
    .filter(l => l.trim() && !l.startsWith('#')).map(l => l.split('|').map(x => x.trim())).map(([id, spec]) => [id, spec]));
  assert.equal(r.visibles.length, r.base, 'tous les exercices de la bibliothèque ont leur mouvement');
  assert.deepEqual(r.sans3d, [], 'un exercice repris après la 3D n\'annonce pas de mouvement');
  const total = { image: 0, boucles: 0 };
  for (const id of r.visibles) {
    // L'image fixe (WebP) et la boucle de chaque thème (MP4).
    const f = path.join(dossier, id + '.webp');
    assert.ok(fs.existsSync(f), 'miniature manquante : ' + id + ' (lancer node outils/atlas/outils/vignettes.cjs)');
    const b = fs.readFileSync(f);
    assert.ok(b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP', 'image WebP : ' + id);
    assert.ok(b.length > 1500 && b.length < 20000, `poids de ${id} : ${b.length} octets`);
    total.image += b.length;
    for (const th of ['clair', 'sombre']) {
      const v = path.join(dossier, `${id}.${th}.mp4`);
      assert.ok(fs.existsSync(v), `boucle ${th} manquante : ${id} (lancer node outils/atlas/outils/vignettes.cjs)`);
      const m = fs.readFileSync(v);
      assert.equal(m.toString('latin1', 4, 8), 'ftyp', 'vidéo MP4 : ' + v);
      assert.ok(m.length > 1500 && m.length < 40000, `poids de ${id}.${th}.mp4 : ${m.length} octets`);
      total.boucles += m.length;
    }
    // Une miniature rendue sur un autre mouvement que celui de la table n'est plus à jour : la relancer.
    const x = releve.exercices[id];
    assert.equal(x && x.mouvement, table[id], 'miniature de ' + id + ' rendue sur un autre mouvement (lancer node outils/atlas/outils/vignettes.cjs)');
    // Une répétition entière : 16 à 48 images (15 par seconde, 10 pour un geste continu).
    assert.ok(x.images >= 16 && x.images <= 48 && x.periode > 0, 'une répétition entière : ' + id);
  }
  assert.deepEqual([releve.version, releve.cote], [2, 176]);
  // Le fond peint dans les vidéos est celui que la feuille de style donne à la case, dans chaque thème : la boucle
  // se pose sur l'image sans que le fond change.
  const css = fs.readFileSync(path.join(RACINE, 'assets', 'styles.css'), 'utf8');
  assert.ok(css.includes(`img.vignette-3d { background: ${releve.fonds.sombre}; }`), 'fond sombre de la case = fond des boucles sombres');
  assert.ok(css.includes(`:root[data-theme="light"] img.vignette-3d { background: ${releve.fonds.clair}; }`), 'fond clair de la case = fond des boucles claires');
  // Rien d'autre dans le dossier ; un exercice fusionné ou sorti de la bibliothèque, qui joue le mouvement d'un autre,
  // pointe sur une miniature qui existe ; un exercice créé par l'utilisateur n'en a pas (il garde sa photo ou la silhouette).
  assert.deepEqual(fs.readdirSync(dossier).filter(f => !r.visibles.includes(f.replace(/\.(webp|clair\.mp4|sombre\.mp4)$/, ''))), []);
  for (const id of r.cibles) assert.ok(r.visibles.includes(id), 'mouvement joué sans miniature : ' + id);
  assert.deepEqual([r.perso, r.sansMouvement], [null, null]);
  // L'app les embarque toutes : moins de 8 Mo d'images, moins de 16 Mo de boucles.
  assert.ok(total.image < 8e6, `images : ${(total.image / 1e6).toFixed(1)} Mo`);
  assert.ok(total.boucles < 16e6, `boucles : ${(total.boucles / 1e6).toFixed(1)} Mo`);
}));

test("miniatures 3D animées : la boucle du thème affiché se pose sur l'image quand la case reste à l'écran (quatre au plus), suit le thème, et rien en mouvement réduit", () => avecAppli({ natif: true, animations: true }, async ({ page }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // mouvements 3D rallumés pour ce test (coupés dans l'appli pour l'instant)
  const r = await page.evaluate(async () => {
    const res = {};
    appliquerTheme('light');
    ouvrirBibliotheque();
    await new Promise(ok => setTimeout(ok, 1200));
    const imgs = [...document.querySelectorAll('#picker-liste-exercices .exo-ligne-vignette img.vignette-3d')];
    res.differees = imgs.filter(i => i.classList.contains('vignette-differee') && i.dataset.anim3d).length;
    res.images = imgs.length;
    const videos = () => [...document.querySelectorAll('#picker-liste-exercices .exo-ligne-vignette video.vignette-video')];
    res.clair = videos().map(v => [v.previousElementSibling.dataset.anim3d, v.getAttribute('src'), v.muted, v.loop, v.hasAttribute('playsinline')]);
    // Les boucles jouent vraiment (sans geste de l'utilisateur), et se révèlent alors en fondu sur leur image.
    for (let k = 0; k < 40 && !videos().some(v => v.classList.contains('prete')); k++) await new Promise(ok => setTimeout(ok, 100));
    res.jouent = videos().filter(v => v.classList.contains('prete') && !v.paused).length;
    res.duree = videos().map(v => v.duration).filter(d => d > 0).length;
    appliquerTheme('dark');
    res.sombre = videos().map(v => v.getAttribute('src'));
    fermerModal('picker-exercices-modal');
    return res;
  });
  assert.equal(r.differees, r.images, 'chaque miniature a sa boucle');
  assert.ok(r.clair.length > 0 && r.clair.length <= 4, `boucles posées : ${r.clair.length}`);
  for (const [id, src, muet, boucle, enLigne] of r.clair) assert.deepEqual([src, muet, boucle, enLigne], [`assets/atlas/vignettes/${id}.clair.mp4`, true, true, true]);
  assert.deepEqual(r.sombre, r.clair.map(([id]) => `assets/atlas/vignettes/${id}.sombre.mp4`));
  assert.ok(r.jouent >= 1, 'au moins une boucle joue');
  assert.ok(r.duree >= 1, 'boucles lues (durée connue)');
}));

test("listes : la miniature 3D de chaque exercice sur le fond de la fiche (clair ou sombre) ; en séance, la toucher ouvre le mouvement en 3D", () => avecAppli({ natif: true }, async ({ page }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // règle hors bêta : sans les vidéos SmartWorkout, avec les mouvements 3D
  const r = await page.evaluate(async () => {
    const res = {};
    ouvrirBibliotheque();
    await new Promise(ok => setTimeout(ok, 600));
    // Les exercices repris après la 3D (EXERCICES_SANS_3D) n'ont pas de miniature 3D : hors de ce compte.
    const idLigne = l => (l.getAttribute('onclick') || '').match(/choisirExercicePicker\("([^"]+)"\)/)?.[1] || null;
    const lignes = [...document.querySelectorAll('#picker-liste-exercices .exo-ligne')].filter(l => !EXERCICES_SANS_3D.has(idLigne(l)));
    const imgs = lignes.map(l => l.querySelector('.exo-ligne-vignette img.vignette-3d'));
    res.lignes = lignes.length; res.sansMiniature = imgs.filter(i => !i).length; res.silhouettes = lignes.filter(l => l.querySelector('.exo-ligne-vignette svg')).length;
    res.paresseuses = imgs.filter(i => i && i.getAttribute('loading') === 'lazy').length;
    res.boucles = imgs.filter(i => i && (i.dataset.anim3d || i.classList.contains('vignette-differee'))).length;
    // Les premières, à l'écran : chargées, à la taille rendue.
    const premieres = imgs.slice(0, 4);
    await Promise.all(premieres.map(i => i.decode().catch(() => null)));
    res.tailles = premieres.map(i => i.naturalWidth);
    res.sources = premieres.map(i => i.getAttribute('src'));
    res.premiersIds = lignes.slice(0, 4).map(l => (l.getAttribute('onclick') || '').match(/choisirExercicePicker\("([^"]+)"\)/)?.[1] || null);
    const fond = () => getComputedStyle(premieres[0]).backgroundImage;
    appliquerTheme('light'); res.fondClair = fond();
    appliquerTheme('dark'); res.fondSombre = fond();
    fermerModal('picker-exercices-modal');
    // Une miniature introuvable laisse la place à la silhouette du groupe, pas à une image cassée.
    const essai = document.createElement('span'); essai.className = 'exo-ligne-vignette';
    essai.innerHTML = '<img class="vignette-3d" src="assets/atlas/vignettes/absente.webp" alt="" data-repli="biceps">';
    document.body.appendChild(essai);
    await new Promise(ok => setTimeout(ok, 400));
    res.repli = essai.firstElementChild && essai.firstElementChild.tagName.toLowerCase();
    essai.remove();
    // Un exercice créé par l'utilisateur garde la silhouette (pas de mouvement, donc pas de miniature).
    res.perso = medaillonExercice({ id: 'maison', nom: 'Maison', groupe: 'biceps', materiel: 'haltere', perso: true }).slice(0, 4);
    // En séance : la vignette de l'exercice est sa miniature ; la toucher ouvre l'atlas sur son mouvement.
    const exo = trouverExercice('e265');
    musculationProgrammes.push({ id: 'pm', nom: 'Miniatures', exercices: [{ exerciceId: exo.id, series: [{ poids: 40, reps: 8 }] }], maj: Date.now() });
    allerA('seance'); demarrerSeance('pm');
    const bouton = document.querySelector('.session-exo-vignette-btn');
    res.seance = bouton && bouton.querySelector('img.vignette-3d') && bouton.querySelector('img.vignette-3d').getAttribute('src');
    const vrai = window.ouvrirAtlas; let appel = null;
    window.ouvrirAtlas = (mode, options) => { appel = [mode, options]; };
    bouton.click();
    res.appel = appel;
    res.zoom = !document.getElementById('video-zoom').classList.contains('hidden');
    window.ouvrirAtlas = vrai;
    return res;
  });
  assert.ok(r.lignes >= 10, 'la bibliothèque affiche des exercices');
  assert.deepEqual([r.sansMiniature, r.silhouettes], [0, 0], 'chaque ligne a sa miniature, plus de silhouette');
  assert.equal(r.paresseuses, r.lignes, 'chargées près de l\'écran seulement');
  assert.equal(r.boucles, 0, 'mouvement réduit : l\'image seule, pas de boucle');
  assert.deepEqual(r.tailles, [176, 176, 176, 176]);
  r.sources.forEach((s, k) => assert.equal(s, 'assets/atlas/vignettes/' + r.premiersIds[k] + '.webp'));
  assert.match(r.fondClair, /radial-gradient.*rgb\(255, 255, 255\)/);
  assert.match(r.fondSombre, /radial-gradient.*rgb\(27, 30, 39\)/);
  assert.equal(r.repli, 'svg');
  assert.equal(r.perso, '<svg');
  assert.equal(r.seance, 'assets/atlas/vignettes/e265.webp');
  assert.deepEqual(r.appel, ['exercice', { exercice: 'e265' }]);
  assert.equal(r.zoom, false, 'pas de photo agrandie : le mouvement en 3D à la place');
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
  // Le bouton de l'atlas n'existe qu'avec la 3D (coupée par défaut) : on la rallume pour le mesurer.
  await page.evaluate(() => { ATLAS_3D = true; });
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
  z.dos = await mesurer('.hx--pivot > .cp-bouton:not(.cp-bouton--atlas)');
  z.atlas = await mesurer('.hx--pivot > .cp-bouton--atlas');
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
      lignes: [...document.querySelectorAll('#detected-ingredients-list .detected-row')].map(l => [l.querySelector('span').textContent, l.querySelector('input').value]),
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
    res.ligneSeule = document.querySelector('#detected-ingredients-list .detected-row span').textContent;
    return res;
  });
  assert.deepEqual(r.envoi, { type: 'photo', n: 3, mesure: true });
  // Riz : 200, 160, 240 g → médiane 200 g, marge médiane 25 % → 250 g. Pomme : 170, 180, 190 → 180 g ; marges 2, 10, 2 → 2, remontée à 5 %.
  // Huile : 9,2 g, 11 g (densité impossible), 12,9 g → 11 g, marge 20 % par défaut. Le persil, vu une seule fois, ne reste pas.
  assert.deepEqual(r.retenus, [['Riz cuit', 200, 25, 250, 3], ['Pomme', 180, 5, 189, 3], ['Huile d\'olive', 11, 20, 13, 3]]);
  assert.deepEqual(r.lignes[0], ['Riz cuit≈ 250 ml × 0,8 g/ml → 200 g · +25 % · médiane de 3', '250']);
  assert.deepEqual(r.lignes[1], ['Pomme1 × 180 g → 180 g · +5 % · médiane de 3', '189']);
  assert.match(r.astuce, /^Prends la photo un peu de biais/);
  assert.deepEqual(r.repas, [['Riz cuit', 250, 325], ['Pomme', 189, 98], ['Huile d\'olive', 13, 117]]);
  assert.deepEqual(r.seule, [['Riz cuit', 200, 1], ['Pomme', 170, 1], ['Huile d\'olive', 9, 1]]);
  assert.equal(r.ligneSeule, 'Riz cuit≈ 250 ml × 0,8 g/ml → 200 g · +25 %');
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
/* Les mouvements de l'atlas (assets/atlas/atlas-mouvements.js), chargés hors navigateur : la table et les familles. */
function mouvementsAtlas() {
  const vm = require('vm'), ctx = { console, Math, Float32Array, Uint8Array, JSON, isNaN, isFinite, Object, Array, String, Number, Error };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas-mouvements.js'), 'utf8'), ctx);
  return ctx.AnqaMouvements;
}
/* L'en-tête du modèle (assets/atlas/atlas.bin) : le registre des structures et le squelette de mouvement. */
function enteteAtlas() {
  const b = fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas.bin'));
  assert.equal(b.toString('latin1', 0, 4), 'ANQA');
  return JSON.parse(b.subarray(12, 12 + b.readUInt32LE(8)).toString('utf8'));
}
/* La peau (assets/atlas/atlas-peau.bin, version 2) : l'en-tête, puis deux blocs dont il donne les adresses — le reste
   (tête, mains, pieds… : sommets de 20 octets, rangés comme ceux du modèle) et le corps (le film posé sur les muscles :
   28 octets, les mêmes 20 puis les attaches du muscle recouvert). Chaque bloc : ses sommets, puis ses triangles. */
function peauAtlas() {
  const b = fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas-peau.bin'));
  assert.equal(b.toString('latin1', 0, 4), 'ANQP');
  assert.equal(b.readUInt32LE(4), 2, 'peau de la version 2');
  const lg = b.readUInt32LE(8), H = JSON.parse(b.subarray(12, 12 + lg).toString('utf8')), d = 12 + lg, R = H.reste, C = H.corps;
  const bloc = (x, triangles) => ({ n: x.sommets, pas: x.octetsParSommet, sommets: b.subarray(d + x.debut, d + x.debut + x.sommets * x.octetsParSommet), indices: b.subarray(d + x.indices, d + x.indices + triangles * 6), triangles });
  const place = (bl, v) => [0, 1, 2].map(k => H.boite.min[k] + bl.sommets.readUInt16LE(v * bl.pas + k * 2) / 65535 * H.boite.etendue[k]);
  return { H, octets: b.length, reste: bloc(R, R.trianglesPairs + R.trianglesImpairs), corps: bloc(C, C.triangles), place };
}
/* Le modèle tel que le moteur le prépare (carrure, ombres de contact, poids repris, attaches), par ses propres
   fonctions : { A (AnqaAtlas), E (en-tête, squelette complété des attaches), sommets, pas }. */
function modelePrepare() {
  const vm = require('vm'), dossier = path.join(RACINE, 'assets', 'atlas');
  const ctx = { window: {}, Math, Float32Array, Uint8Array, Uint16Array, Uint32Array, Int32Array, DataView, JSON, Object, Array, Infinity, console, Map, WeakMap };
  vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(dossier, 'atlas3d.js'), 'utf8'), ctx);
  const A = ctx.window.AnqaAtlas, brut = fs.readFileSync(path.join(dossier, 'atlas.bin')), lg = brut.readUInt32LE(8), E = JSON.parse(brut.subarray(12, 12 + lg).toString('utf8'));
  delete E.preparation;
  const pas = E.octetsParSommet, debut = 12 + lg, octI = E.triangles * 6;
  let b = new Uint8Array(brut.subarray(debut, debut + E.sommets * pas));
  const ind = new Uint16Array(brut.buffer.slice(brut.byteOffset + debut + E.sommets * pas, brut.byteOffset + debut + E.sommets * pas + octI));
  const os = (v, o) => b[o + 10] === E.os.pair || b[o + 10] === E.os.impair;
  const r = A.etoffer(b, pas, E.boite, E.squelette, 1, os); b = r.sommets; E.boite = r.boite;
  A.eclaircirContacts(b, pas, E, os); A.reponderer(b, pas, E, ind, os);
  return { A, E, sommets: b, pas };
}
/* Quatre semaines et plus de séances d'essai : pectoraux le jour même, dos il y a 2 jours, jambes il y a 4 jours,
   avec des charges qui montent un peu de semaine en semaine. */
const HISTORIQUE_ATLAS = `(() => {
  const jour = n => decalerJours(todayStr(), -n), serie = (poids, reps, n) => Array.from({ length: n }, () => ({ fait: true, poids, reps }));
  const seance = (n, exos) => ({ id: 'h' + n, date: jour(n), exercices: exos.map(([exerciceId, p, r, k]) => ({ exerciceId, series: serie(p, r, k) })) });
  musculationSessionActive = null; musculationHistorique = [];
  for (let sem = 0; sem < 8; sem++) {
    const m = 1 - sem * 0.02;
    musculationHistorique.push(seance(sem * 7, [['e1', Math.round(80 * m), 8, 4], ['e42', Math.round(10 * m), 12, 3]]));
    musculationHistorique.push(seance(sem * 7 + 2, [['e20', 0, 8, 4], ['e24', Math.round(60 * m), 10, 4]]));
    musculationHistorique.push(seance(sem * 7 + 4, [['e265', Math.round(100 * m), 6, 5], ['e29', Math.round(120 * m), 5, 3]]));
  }
})()`;

test('atlas 3D : le registre du modèle parle la langue de l\'appli (groupes, faisceaux, muscles attendus)', () => avecAppli({}, async ({ page }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // mouvements 3D rallumés pour ce test (coupés dans l'appli pour l'instant)
  const E = enteteAtlas(), S = E.structures;
  assert.equal(E.format, 'anqa-atlas');
  assert.equal(new Set(S.map(s => s.id)).size, S.length, 'identifiants uniques');
  assert.ok(S.length <= 250, 'le numéro de structure tient sur un octet');
  // Chaque structure : un nom français, un nom latin, une région connue, une couche, un maillage à elle.
  for (const s of S) {
    assert.ok(s.nom && s.latin && E.regions[s.region] && s.couche >= 1 && s.couche <= E.couches, 'fiche complète : ' + s.id);
    assert.ok(s.nbSommets > 3 && s.nbIndices >= 3, 'maillage propre : ' + s.id);
  }
  // Les muscles demandés pour l'entraînement, chacun à part.
  const ids = new Set(S.map(s => s.id));
  for (const id of ['pectoral_claviculaire', 'pectoral_sternal', 'pectoral_abdominal', 'deltoide_anterieur', 'deltoide_lateral', 'deltoide_posterieur', 'trapeze_superieur', 'trapeze_moyen', 'trapeze_inferieur',
    'grand_dorsal', 'grand_rond', 'petit_rond', 'grand_rhomboide', 'petit_rhomboide', 'dentele_anterieur', 'biceps_long', 'biceps_court', 'brachial', 'brachio_radial', 'triceps_long', 'triceps_lateral', 'triceps_medial',
    'grand_droit_abdomen', 'oblique_externe', 'oblique_interne', 'transverse_abdomen', 'grand_fessier', 'moyen_fessier', 'petit_fessier', 'droit_femoral', 'vaste_lateral', 'vaste_medial', 'vaste_intermediaire',
    'biceps_femoral_long', 'semi_tendineux', 'semi_membraneux', 'gastrocnemien_medial', 'gastrocnemien_lateral', 'soleaire', 'tibial_anterieur']) assert.ok(ids.has(id), 'muscle présent : ' + id);
  // Le grand droit se voit en surface (gaine ouverte) ; le transverse est un muscle profond.
  assert.equal(S.find(s => s.id === 'grand_droit_abdomen').couche, 1);
  assert.ok(S.find(s => s.id === 'transverse_abdomen').couche >= 3);
  // Liens avec l'appli : groupes suivis, faisceaux du bon groupe, rôles connus ; chaque faisceau de l'appli a son muscle.
  const appli = await page.evaluate(() => ({ groupes: Object.keys(ZONES_VOLUME), faisceaux: Object.fromEntries(Object.entries(FAISCEAUX).map(([g, l]) => [g, l.map(x => x[0])])), roles: Object.keys(POIDS_ROLE_ATLAS) }));
  const vus = new Set();
  for (const s of S) for (const a of s.app) {
    assert.ok(appli.groupes.includes(a.groupe), `${s.id} : groupe ${a.groupe}`);
    assert.ok(appli.roles.includes(a.role), `${s.id} : rôle ${a.role}`);
    if (a.faisceau) { assert.ok((appli.faisceaux[a.groupe] || []).includes(a.faisceau), `${s.id} : faisceau ${a.faisceau} du groupe ${a.groupe}`); vus.add(a.faisceau); }
  }
  for (const g in appli.faisceaux) for (const f of appli.faisceaux[g]) assert.ok(vus.has(f), 'un muscle pour le faisceau ' + f);
  for (const g of appli.groupes) assert.ok(S.some(s => s.app.some(a => a.groupe === g && a.role === 'principal')), 'un muscle moteur pour le groupe ' + g);
  // Le squelette de mouvement : parents avant enfants, jumeaux gauche-droite réciproques.
  E.squelette.forEach((a, i) => { assert.ok(a.parent < i); assert.equal(E.squelette[a.jumeau].jumeau, i); });
  // Chaque exercice de la bibliothèque a son mouvement, et la table des mouvements ne nomme que des exercices connus.
  const M = mouvementsAtlas();
  // La bibliothèque livrée (avant les fusions de doublons, qui en retirent quelques-uns de la liste visible).
  const bibli = await page.evaluate(() => {
    const ids = [...IDS_EXERCICES_LIVRES];
    REDIRECTIONS_EXERCICES['exercice-commun'] = 'e1';
    const fusionne = mouvementExercice('exercice-commun');
    delete REDIRECTIONS_EXERCICES['exercice-commun'];
    return { ids, visibles: EXERCICES_BASE.map(e => e.id).filter(id => !EXERCICES_SANS_3D.has(id)), doublons: EXERCICES_RETIRES.filter(e => e.estFusionBibliotheque).map(e => e.id), anime: ids.every(id => mouvementExercice(id) === cibleFusion(id) && IDS_EXERCICES_LIVRES.has(cibleFusion(id))),
      perso: mouvementExercice('exercice-maison'), fusionne, ancien: mouvementExercice(EXERCICES_RETIRES.find(e => !e.estFusionBibliotheque && !REDIRECTIONS_EXERCICES[e.id]).id) };
  });
  assert.ok(bibli.ids.length > 800 && bibli.visibles.length > 750 && bibli.doublons.length > 20, 'la bibliothèque');
  assert.deepEqual(bibli.visibles.concat(bibli.doublons).filter(id => !bibli.ids.includes(id)), [], 'tout exercice de la bibliothèque, visible ou fusionné comme doublon, fait partie de la liste livrée');
  assert.deepEqual(bibli.ids.filter(id => !M.specDe(id)), [], 'exercices de la bibliothèque sans mouvement');
  assert.deepEqual([bibli.anime, bibli.fusionne], [true, 'e1'], "l'appli annonce un mouvement pour toute la bibliothèque ; un exercice fusionné dans un autre joue celui de sa cible");
  assert.deepEqual([bibli.perso, bibli.ancien], [null, null], "pas de mouvement annoncé pour un exercice maison, ni pour un ancien exercice sorti de la bibliothèque (gardé pour l'historique)");
  const connus = new Set(bibli.ids);
  for (const spec in M.EXERCICES) {
    assert.ok(M.FAM[M.lireSpec(spec).f], 'famille du mouvement « ' + spec + ' »');
    for (const id of M.EXERCICES[spec]) assert.ok(connus.has(id), 'la table nomme un exercice inconnu : ' + id);
  }
}));

/* Chaque mouvement de la table, posé sur le squelette du modèle à plusieurs instants (sans navigateur) : il se définit
   sans erreur, ne donne que des valeurs finies, ne passe pas sous le sol, et ses mains et ses pieds atteignent leurs
   appuis. Le contrôle est celui de la chaîne de fabrication (outils/atlas/mouvements/controle.mjs). */
test('atlas 3D : les mouvements des 826 exercices se posent sans défaut', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { controlerSpec } = await import(pathToFileURL(path.join(dossier, 'controle.mjs')).href);
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  assert.equal(path.resolve(FICHIER_MOUVEMENTS), path.join(RACINE, 'assets', 'atlas', 'atlas-mouvements.js'), "c'est bien le fichier servi par l'appli qui est contrôlé");
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS);
  const corps = new M.Corps(atlas.E.squelette, atlas.peau), specs = Object.keys(M.EXERCICES);
  assert.ok(specs.length > 700, 'la table des mouvements');
  assert.equal(specs.reduce((n, s) => n + M.EXERCICES[s].length, 0), 826, 'un mouvement par exercice');
  const defauts = [];
  for (const spec of specs) { const pb = controlerSpec(M, corps, M.TEINTES.clair, spec); if (pb.length) defauts.push(spec + ' : ' + pb.join(' ; ')); }
  assert.deepEqual(defauts, [], 'mouvements à revoir');
});

/* Debout, un geste tient sur ses pieds. Le contrôle (outils/atlas/mouvements/equilibre.mjs) place le centre de gravité du
   corps d'après les masses de ses segments et le compare à l'appui des pieds, à neuf instants de chaque mouvement où les
   deux pieds sont à plat et où rien d'autre ne porte le corps ; il relève aussi les jambes verrouillées qui basculent en
   arrière (le défaut des soulevés de terre du build 53 : jambes tendues penchées de 24° pendant que le buste restait couché). */
test('atlas 3D : debout, les gestes tiennent en équilibre sur leurs pieds', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { jugerSpec, APPUYES } = await import(pathToFileURL(path.join(dossier, 'equilibre.mjs')).href);
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), corps = new M.Corps(atlas.E.squelette, atlas.peau);
  const defauts = []; let juges = 0;
  for (const spec of Object.keys(M.EXERCICES)) {
    if (APPUYES.some(r => r.test(spec))) continue;
    const r = jugerSpec(M, corps, M.TEINTES.clair, spec);
    if (r.juge) juges++;
    if (r.notes.length) defauts.push(spec + ' : ' + r.notes[0]);
  }
  assert.ok(juges > 240, 'les mouvements debout sont bien jugés : ' + juges);
  assert.deepEqual(defauts, [], 'gestes debout hors d\'équilibre');
  // Le contrôle voit bien un geste mal posé : le même soulevé, le bassin assis 30 cm en arrière à mi-course.
  const faux = Object.assign({}, M, { definir: (spec, c, C) => { const d = M.definir(spec, c, C), cles = d.cles.map(([u, p]) => [u, Object.assign({}, p, { bassin: { pos: p.bassin.pos.clone().add(new M.V3(0, -0.05 * (1 - u) * u * 4, -0.3 * (1 - u) * u * 4)), rot: p.bassin.rot } })]); return Object.assign({}, d, { cles }); } });
  const releve = jugerSpec(faux, corps, M.TEINTES.clair, 'souleve').notes;
  assert.ok(releve.length > 0 && /derrière les talons/.test(releve.join(' ')), 'un soulevé au bassin assis 30 cm en arrière est relevé : ' + releve.length + ' instant(s)');
});

/* Une main refermée tient quelque chose. Le contrôle (outils/atlas/mouvements/mains-vides.mjs) mesure, à cinq instants de
   chaque mouvement qui a du matériel, la distance du creux de chaque main fermée à la forme de matériel la plus proche :
   au-delà de 6 cm, la main serre le vide. C'est ce qui a montré un développé landmine décrit comme un développé couché
   (les mains écartées, la barre au milieu), un haltère tenu d'une main et l'autre poing fermé à côté, des mains qui
   quittaient une barre fixe en cours de geste, des machines sans poignées. */
test('atlas 3D : une main refermée tient toujours quelque chose', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { mainsVides, ADMIS } = await import(pathToFileURL(path.join(dossier, 'mains-vides.mjs')).href);
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), corps = new M.Corps(atlas.E.squelette, atlas.peau);
  const defauts = []; let juges = 0;
  for (const spec of Object.keys(M.EXERCICES)) {
    const r = mainsVides(M, corps, M.TEINTES.clair, spec);
    assert.ok(!r.erreur, spec + ' : ' + r.erreur);
    if (!r.materiel || ADMIS.test(spec)) continue;
    juges++;
    if (r.fautes.length) { const f = r.fautes.reduce((a, b) => b.d > a.d ? b : a); defauts.push(spec + ' : main ' + f.k + ' à ' + (f.d * 100).toFixed(0) + ' cm de tout (u=' + f.u + ')'); }
  }
  assert.ok(juges > 600, 'les mouvements avec matériel sont bien jugés : ' + juges);
  assert.deepEqual(defauts, [], 'mains fermées sur rien');
  // Le contrôle voit bien une main vide : la même barre de curl, dessinée 30 cm plus haut que les mains.
  const faux = Object.assign({}, M, { materielDe: (...a) => M.materielDe(...a).map(f => Object.assign({}, f, { p: [f.p[0], f.p[1] + 0.3, f.p[2]] })) });
  const releve = mainsVides(faux, corps, M.TEINTES.clair, 'curl barre').fautes;
  assert.ok(releve.length === 10 && releve.every(f => f.d > 0.2), 'une barre dessinée 30 cm au-dessus des mains est relevée aux cinq instants, des deux mains : ' + releve.length);
});

/* Les poignets restent dans leurs limites. Le solveur du bras place le coude pour que le poignet ne se torde pas, ne
   s'incline pas et ne se casse pas au-delà de l'équerre ; le contrôle (outils/atlas/mouvements/poignets.mjs) mesure,
   à neuf instants de chaque mouvement, la flexion, l'extension, l'inclinaison et la torsion de chaque poignet. Avant
   lui, 134 mouvements tenaient leur prise le poignet plié de plus de 30°. Les gestes qui dépassent pour de bon ces
   limites (pompes mains sous le corps, mains derrière la tête…) sont nommés, avec ce qu'on leur accorde. */
test('atlas 3D : les poignets restent dans leurs limites (le coude se place pour eux)', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { poignets, depassements, ADMIS, LIMITES } = await import(pathToFileURL(path.join(dossier, 'poignets.mjs')).href);
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), corps = new M.Corps(atlas.E.squelette, atlas.peau), C = M.TEINTES.clair;
  const specs = Object.keys(M.EXERCICES), defauts = []; let admis = 0;
  for (const spec of specs) {
    const r = poignets(M, corps, C, spec);
    assert.ok(!r.erreur, spec + ' : ' + r.erreur);
    const hors = depassements(spec, r.pire);
    if (hors.length) defauts.push(spec + ' : ' + hors.map(([c, v, l]) => `${c} ${v.toFixed(0)}° (limite ${l}°)`).join(', '));
    else if (Object.keys(LIMITES).some(c => r.pire[c] > LIMITES[c])) admis++;
  }
  assert.deepEqual(defauts, [], 'poignets hors limites');
  assert.ok(admis > 0 && admis <= 25, 'peu de gestes sont admis au-delà des limites : ' + admis);
  for (const [motif] of ADMIS) assert.ok(specs.some(sp => motif.test(sp)), 'chaque exception sert encore : ' + motif);
  // Le contrôle voit bien un poignet cassé : une élévation latérale, le poignet gauche fléchi de 100°.
  const casse = Object.assign({}, M, { poseA: (...a) => { const p = M.poseA(...a); return Object.assign({}, p, { bras: Object.assign({}, p.bras, { G: Object.assign({}, p.bras.G, { poignet: 100 }) }) }); } });
  const r = poignets(casse, corps, C, 'elevation lat hal');
  assert.ok(Math.abs(r.pire.flex - 100) < 1 && /main G/.test(r.ou.flex), 'la flexion imposée est mesurée : ' + r.pire.flex.toFixed(1) + '°');
  assert.deepEqual(depassements('elevation lat hal', r.pire).map(h => h[0]), ['flex'], 'et relevée comme un dépassement');
  assert.deepEqual(depassements('elevation lat hal', poignets(M, corps, C, 'elevation lat hal').pire), [], 'le geste tel quel n\'en a pas');
});

/* Rien ne saute d'une image à la suivante. Les contrôles à quelques instants ne voient pas ce qui se passe entre deux :
   le contrôle des à-coups (outils/atlas/mouvements/sauts.mjs) joue chaque mouvement à sa vraie cadence, trente images
   par seconde, et relève un coude ou un poignet qui se déplacent d'un coup, une main qui pivote d'un coup, un coude
   qui file plus vite qu'aucun bras. Il a montré des coudes téléportés de 40 à 50 cm (épaulé), des mains menées en
   ligne droite à travers l'épaule (burpee, étirements), des bras qui basculaient d'un côté à l'autre du poignet
   (développé Arnold, traction), des haltères qui sautaient de côté au passage du genou. */
test("atlas 3D : aucun coude, aucun poignet ne saute et aucune main ne pivote d'un coup, d'une image à la suivante", async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { sauts } = await import(pathToFileURL(path.join(dossier, 'sauts.mjs')).href);
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), corps = new M.Corps(atlas.E.squelette, atlas.peau), C = M.TEINTES.clair;
  const defauts = [], pc = t => (t * 100).toFixed(0) + ' % de la période';
  for (const spec of Object.keys(M.EXERCICES)) {
    const r = sauts(M, corps, C, spec);
    assert.ok(!r.erreur, spec + ' : ' + r.erreur);
    if (r.coude.saut) defauts.push(`${spec} : le coude ${r.coude.cote} saute de ${(r.coude.d * 100).toFixed(1)} cm à ${pc(r.coude.t)}`);
    if (r.poignet.saut) defauts.push(`${spec} : le poignet ${r.poignet.cote} saute de ${(r.poignet.d * 100).toFixed(1)} cm à ${pc(r.poignet.t)}`);
    if (r.main.saut) defauts.push(`${spec} : la main ${r.main.cote} pivote de ${r.main.a.toFixed(0)}° d'un coup à ${pc(r.main.t)}`);
    if (r.coude.vite) defauts.push(`${spec} : le coude ${r.coude.cote} file à ${r.coude.v.toFixed(1)} m/s à ${pc(r.coude.t)}`);
  }
  assert.deepEqual(defauts, [], 'à-coups');
  // Le contrôle voit bien un à-coup : la même élévation latérale, où le bras gauche change d'un coup au tiers du geste
  // (relevé de 30° ; puis seulement retourné de 60°, sans que rien d'autre ne bouge).
  const aCoup = plus => Object.assign({}, M, { poseA: (d, t, u) => { const p = M.poseA(d, t, u); if (u != null || (((t % d.periode) + d.periode) % d.periode) / d.periode < 0.3) return p; return Object.assign({}, p, { bras: Object.assign({}, p.bras, { G: Object.assign({}, p.bras.G, plus(p.bras.G)) }) }); } });
  const leve = sauts(aCoup(b => ({ elev: b.elev + 30 })), corps, C, 'elevation lat hal');
  assert.ok(leve.poignet.saut && leve.poignet.cote === 'G' && leve.poignet.d > 0.2, 'un bras relevé de 30° d\'un coup : le poignet saute de ' + (leve.poignet.d * 100).toFixed(0) + ' cm');
  assert.ok(leve.main.saut && leve.main.a > 25, 'et la main pivote de ' + leve.main.a.toFixed(0) + '°');
  const tourne = sauts(aCoup(b => ({ pron: b.pron + 60 })), corps, C, 'elevation lat hal');
  assert.ok(tourne.main.saut && tourne.main.a > 50 && !tourne.poignet.saut && !tourne.coude.saut, 'une main retournée de 60° d\'un coup est relevée, elle seule : ' + tourne.main.a.toFixed(0) + '°');
  const telle = sauts(M, corps, C, 'elevation lat hal');
  assert.ok(!telle.coude.saut && !telle.poignet.saut && !telle.main.saut && !telle.coude.vite, 'le geste tel quel n\'a pas d\'à-coup');
});

/* D'une pose clé à la suivante, tout se mélange — y compris ce qu'une seule des deux poses donne. Un haussement
   d'épaules ne donnait sa hausse que dans la pose du haut : gardée telle quelle d'un bout à l'autre, les épaules
   restaient levées et les neuf haussements d'épaules ne bougeaient pas. De même une main dont le sens n'est décrit
   que dans une pose, un bras écrit en angles entre deux poses écrites en cibles, la torsion du buste d'un relevé turc. */
test("atlas 3D : ce qu'une seule pose clé décrit se mélange aussi (les haussements d'épaules montent)", async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), corps = new M.Corps(atlas.E.squelette, atlas.peau), C = M.TEINTES.clair;
  const haussements = Object.keys(M.EXERCICES).filter(sp => /^elevation shrug\b/.test(sp));
  assert.ok(haussements.length >= 9, 'les haussements d\'épaules de la table : ' + haussements.length);
  for (const spec of haussements) {
    const d = M.definir(spec, corps, C), y = [0, 0.5, 1].map(u => corps.poser(M.poseA(d, 0, u)).epaules.G.y);
    assert.ok(y[2] - y[0] > 0.02 && y[1] > y[0] + 0.008 && y[1] < y[2] - 0.008, `${spec} : l'épaule monte peu à peu (${y.map(v => (v * 100).toFixed(1)).join(' → ')} cm)`);
  }
  // Le mélange lui-même : un réglage absent d'une pose y vaut sa valeur ordinaire ; un sens de main absent s'efface.
  const V = (x, y, z) => new M.V3(x, y, z), cible = plus => Object.assign({ prise: V(0.3, 1, 0.2), pole: V(1, 0, 0), paume: V(0, -1, 0), doigts: 'barre' }, plus);
  const a = M.mel(cible({}), cible({ hausse: 20, casse: 40 }), 0.25);
  assert.ok(Math.abs(a.hausse - 5) < 1e-9 && Math.abs(a.casse - 10) < 1e-9, 'hausse et casse partent de zéro : ' + a.hausse + ', ' + a.casse);
  const b = M.mel(cible({ dirMain: V(0, 0, 1) }), cible({}), 0.25);
  assert.ok(b.dirMain && Math.abs(b.kMain - 0.75) < 1e-9, 'le sens de la main pèse de moins en moins : ' + b.kMain);
  assert.equal(M.mel(cible({ dirMain: V(0, 0, 1) }), cible({ dirMain: V(1, 0, 0) }), 0.5).kMain, undefined, 'deux mains décrites : rien à effacer');
  const tronc = u => M.mel({ bassin: { pos: V(0, 1, 0) }, bras: {}, jambes: {} }, { bassin: { pos: V(0, 1, 0) }, torsion: 40, bras: {}, jambes: {} }, u);
  assert.ok(Math.abs(tronc(0.5).torsion - 20) < 1e-9 && tronc(0).torsion === 0, 'une torsion donnée dans une seule pose part de zéro');
});

/* Le déroulé des soulevés de terre et du squat, lu sur le squelette (sans navigateur) : angles des genoux, du buste et
   des tibias, place de la barre. Ce sont les repères d'un geste juste, vérifiés à onze instants. */
test('atlas 3D : soulevés de terre et squat se déroulent comme le geste réel', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), corps = new M.Corps(atlas.E.squelette, atlas.peau);
  const DEG = 180 / Math.PI;
  const lire = (spec, n = 10) => {
    const d = M.definir(spec, corps, M.TEINTES.clair), lu = [];
    for (let i = 0; i <= n; i++) {
      const info = corps.poser(M.poseA(d, 0, i / n)), h = info.hanches.G, g = info.genoux.G, ch = info.chevilles.G, e = info.epaules.G, pr = info.prises.G;
      const a = h.clone().sub(g), b = ch.clone().sub(g);
      lu.push({ genou: Math.acos(a.dot(b) / a.length() / b.length()) * DEG, buste: Math.atan2(e.y - h.y, Math.abs(e.z - h.z)) * DEG, tibia: Math.atan2(g.z - ch.z, g.y - ch.y) * DEG,
        hancheSurGenou: h.y - g.y, barreDevantCheville: pr.z - ch.z, epauleDevantBarre: e.z - pr.z, yBarre: pr.y });
    }
    return { d, lu };
  };
  const croissant = (l, k, marge = 0) => l.every((x, i) => !i || x[k] >= l[i - 1][k] - marge);
  const mini = (l, k) => Math.min(...l.map(x => x[k])), maxi = (l, k) => Math.max(...l.map(x => x[k]));

  // Soulevé de terre classique : du sol à la position debout.
  const { d, lu } = lire('souleve'), bas = lu[0], hautS = lu[lu.length - 1];
  assert.ok(Array.isArray(d.cles) && d.cles.length >= 9, 'les postures sont réglées une fois (poses clés), pas recalculées à chaque image');
  assert.ok(bas.genou > 95 && bas.genou < 115 && bas.buste > 20 && bas.buste < 32, `au sol : genoux pliés, dos à plat incliné (${bas.genou.toFixed(0)}°, ${bas.buste.toFixed(0)}°)`);
  assert.ok(bas.hancheSurGenou > 0.08, 'au sol, les hanches sont plus hautes que les genoux (ce n\'est pas un squat)');
  assert.ok(bas.barreDevantCheville > 0.04 && bas.barreDevantCheville < 0.10, 'la barre part du milieu du pied, contre les tibias : ' + bas.barreDevantCheville.toFixed(3));
  assert.ok(bas.epauleDevantBarre > 0.02 && bas.epauleDevantBarre < 0.09, 'au départ, les épaules sont un peu en avant de la barre, bras tendus');
  assert.ok(croissant(lu, 'genou') && croissant(lu, 'buste'), 'les genoux se tendent et le buste se redresse ensemble, sans retour en arrière');
  assert.ok(hautS.genou > 170 && hautS.buste > 85, 'debout : jambes tendues, buste droit');
  assert.ok(mini(lu, 'tibia') > -6 && maxi(lu, 'tibia') < 8, `les tibias restent presque droits (de ${mini(lu, 'tibia').toFixed(0)}° à ${maxi(lu, 'tibia').toFixed(0)}°) : les jambes ne basculent pas en arrière`);
  // À mi-course (barre au-dessus des genoux), les genoux sont encore pliés : les hanches ne sont pas montées seules.
  assert.ok(lu[5].genou < 150 && lu[5].buste > 35, `à mi-course : genoux ${lu[5].genou.toFixed(0)}°, buste ${lu[5].buste.toFixed(0)}°`);
  assert.ok(mini(lu, 'barreDevantCheville') > 0.04 && maxi(lu, 'barreDevantCheville') < 0.125, 'la barre monte droit, le long des jambes');
  // Sans à-coup : d'un instant au suivant, la barre n'avance ni ne recule de plus de 1,5 cm (elle sautait de 4 cm à la fin).
  assert.ok(lu.every((x, i) => !i || Math.abs(x.barreDevantCheville - lu[i - 1].barreDevantCheville) < 0.015), 'la barre monte sans à-coup : ' + lu.map(x => Math.round(x.barreDevantCheville * 1000)).join(', '));
  // Contre les jambes : jamais dedans, et jamais à plus de 3,5 cm devant elles (peau du modèle relue à la hauteur de la barre).
  const jours = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1].map(u => { const pose = M.poseA(d, 0, u), pr = pose.bras.G.prise; return pr.z - 0.0135 - corps.devantJambes(pose, pr.y - 0.03, pr.y + 0.03); });
  assert.ok(Math.min(...jours) > -0.001 && Math.max(...jours) < 0.035, 'la barre longe les jambes : jour de ' + jours.map(j => Math.round(j * 1000)).join(', ') + ' mm');

  // Les variantes depuis le sol plient les genoux elles aussi (elles restaient jambes tendues).
  for (const spec of ['souleve hal', 'souleve kb', 'souleve trapbar', 'souleve sumo', 'souleve deficit']) {
    const v = lire(spec).lu;
    assert.ok(v[0].genou < 125 && v[v.length - 1].genou > 170 && croissant(v, 'genou') && croissant(v, 'buste', 0.5), spec + ' : genoux pliés au départ, tendus debout, sans à-coup');
    assert.ok(mini(v, 'tibia') > -6, spec + ' : pas de jambes basculées en arrière');
  }
  // Soulevé roumain : départ debout, genoux souples, les hanches reculent, la barre descend contre les jambes.
  const roumain = lire('souleve roumain').lu, basR = roumain[roumain.length - 1];
  assert.ok(roumain[0].genou > 170 && basR.genou > 140 && basR.genou < 162, 'roumain : genoux souples en bas (' + basR.genou.toFixed(0) + '°), jamais verrouillés ni accroupis');
  assert.ok(basR.buste < 36 && basR.tibia > -13 && basR.tibia < 0, `roumain en bas : buste couché (${basR.buste.toFixed(0)}°), tibias à peine en arrière (${basR.tibia.toFixed(0)}°)`);
  assert.ok(maxi(roumain, 'barreDevantCheville') < 0.125 && croissant(roumain.slice().reverse(), 'buste'), 'roumain : la barre reste contre les jambes, le buste bascule régulièrement');
  assert.ok(roumain.every((x, i) => !i || Math.abs(x.barreDevantCheville - roumain[i - 1].barreDevantCheville) < 0.02), 'roumain : la barre descend sans à-coup : ' + roumain.map(x => Math.round(x.barreDevantCheville * 1000)).join(', '));
  // Jambes tendues : elles le restent, sans partir loin en arrière ; la barre pend sous les épaules.
  const tendues = lire('souleve tendues').lu, basT = tendues[tendues.length - 1];
  assert.ok(mini(tendues, 'genou') > 168 && mini(tendues, 'tibia') > -13 && basT.buste < 12, 'jambes tendues : genoux droits, buste à l\'horizontale en bas');
  // Squat : en bas, les genoux passent au-dessus des orteils et les cuisses arrivent à l'horizontale ; l'haltère pend à la verticale.
  const squat = lire('squat barre').lu, basQ = squat[squat.length - 1];
  assert.ok(basQ.tibia > 25 && basQ.tibia <= 37 && basQ.hancheSurGenou < 0.06 && basQ.genou < 70, `squat en bas : tibia ${basQ.tibia.toFixed(0)}°, hanche ${(100 * basQ.hancheSurGenou).toFixed(0)} cm au-dessus du genou`);
  const haltere = corps.poser(M.poseA(M.definir('squat hal', corps, M.TEINTES.clair), 0, 1));
  assert.ok(Math.abs(haltere.prises.G.z - haltere.epaules.G.z) < 0.06 && haltere.prises.G.x > haltere.genoux.G.x + 0.08, 'squat avec haltères : les bras pendent sous les épaules, en dehors des genoux');
});

test('atlas 3D : au-dessus de la tête, la charge contourne le visage, les bras se tendent, l\'épaule ne monte pas aux oreilles', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), corps = new M.Corps(atlas.E.squelette, atlas.peau);
  const DEG = 180 / Math.PI, RAYON = 0.0135;
  // Le geste lu instant par instant (aussi entre les poses clés) : la barre, la tête, le coude, l'épaule.
  const lire = (spec, n = 20, k = 'G') => {
    const d = M.definir(spec, corps, M.TEINTES.clair), lu = [];
    for (let i = 0; i <= n; i++) {
      const u = i / n, pose = M.poseA(d, 0, u), t = corps.tronc(pose), repos = t.epaules[k].clone(), info = corps.poser(pose), pr = info.prises[k], e = info.epaules[k], co = info.coudes[k], po = info.poignets[k];
      const a1 = co.clone().sub(e), a2 = po.clone().sub(co);
      // Le plus près que la tête, puis le buste (entre les mains), passent de l'axe d'une barre tenue dans cette main.
      let tete = Infinity, buste = Infinity;
      corps.peauPosee(['tete'], (x, y, z) => { tete = Math.min(tete, Math.hypot(y - pr.y, z - pr.z)); }, true);
      corps.peauPosee(['thorax', 'epaule', 'cou', 'dos'], (x, y, z) => { if (x < Math.abs(pr.x) - 0.06) buste = Math.min(buste, Math.hypot(y - pr.y, z - pr.z)); }, true);
      lu.push({ u, y: pr.y, z: pr.z, x: Math.abs(pr.x), tete: tete - RAYON, buste: buste - RAYON, plie: Math.acos(Math.max(-1, Math.min(1, a1.dot(a2) / a1.length() / a2.length()))) * DEG,
        leve: Math.acos(Math.max(-1, Math.min(1, -a1.y / a1.length()))) * DEG, sousMain: Math.hypot(co.x - po.x, co.z - po.z), avantBras: po.y - co.y, monte: e.y - repos.y, auDessus: Math.hypot(pr.x - e.x, pr.z - e.z), devantEpaule: pr.z - e.z, surEpaule: pr.y - e.y, ecart: info.prises.G.x + info.prises.D.x });
    }
    return { d, lu };
  };
  const mini = (l, k) => Math.min(...l.map(x => x[k])), maxi = (l, k) => Math.max(...l.map(x => x[k]));
  const monteSansRetour = l => l.every((x, i) => !i || x.y > l[i - 1].y);

  // Développé militaire, debout, à la barre.
  const { d, lu } = lire('developpe epaules barre'), bas = lu[0], haut = lu[lu.length - 1];
  assert.ok(Array.isArray(d.cles) && d.cles.length >= 9, 'les poses sont réglées une fois (poses clés), pas recalculées à chaque image');
  assert.ok(bas.surEpaule > 0.03 && bas.surEpaule < 0.09 && bas.devantEpaule > 0.05 && bas.devantEpaule < 0.12, `en bas, la barre est à hauteur des clavicules, devant les épaules (${(bas.surEpaule * 100).toFixed(1)} cm au-dessus, ${(bas.devantEpaule * 100).toFixed(1)} cm devant)`);
  assert.ok(bas.buste > 0.002 && bas.buste < 0.03, `elle y repose presque : à ${(bas.buste * 1000).toFixed(0)} mm du corps, sans y entrer`);
  assert.ok(bas.sousMain < 0.07 && bas.avantBras > 0.23, `avant-bras verticaux, coudes sous la barre (${(bas.sousMain * 100).toFixed(1)} cm d'écart)`);
  assert.ok(bas.plie < 150, 'coude plié à ' + bas.plie.toFixed(0) + '° : pas au-delà de ce qu\'un coude peut faire');
  assert.ok(monteSansRetour(lu), 'la barre monte sans retour en arrière');
  // Le visage : la barre passe devant, jamais dedans (en ligne droite du bas au haut, elle le traversait).
  assert.ok(mini(lu, 'tete') > 0.015, `la barre passe à ${(mini(lu, 'tete') * 100).toFixed(1)} cm de la tête au plus près`);
  assert.ok(mini(lu, 'buste') > 0.001, 'elle n\'entre jamais dans le buste');
  const droite = u => bas.z + (haut.z - bas.z) * u, devantVisage = lu.filter(x => x.u > 0.05 && x.tete < 0.035);
  assert.ok(devantVisage.length >= 3 && devantVisage.every(x => x.z > droite(x.u) + 0.015) && Math.max(...lu.map(x => x.z - droite(x.u))) > 0.03, 'devant le visage, elle s\'écarte de la ligne droite : ' + devantVisage.map(x => Math.round((x.z - droite(x.u)) * 1000)).join(', ') + ' mm');
  // Les mains ne glissent pas sur la barre.
  assert.ok(maxi(lu, 'x') - mini(lu, 'x') < 0.003 && lu.every(x => Math.abs(x.ecart) < 0.003), 'la prise garde sa largeur : ' + (mini(lu, 'x') * 100).toFixed(1) + ' à ' + (maxi(lu, 'x') * 100).toFixed(1) + ' cm');
  // En haut : bras tendus, barre à l'aplomb des épaules, épaule montée de 4 à 8,5 cm (elle montait de 11 cm, bras pliés à 75°).
  assert.ok(haut.plie < 15 && haut.leve > 158, `en haut, les bras sont tendus (coude à ${haut.plie.toFixed(0)}°, bras levé de ${haut.leve.toFixed(0)}°)`);
  assert.ok(Math.abs(haut.devantEpaule) < 0.03, 'la barre finit à l\'aplomb des épaules : ' + (haut.devantEpaule * 100).toFixed(1) + ' cm');
  assert.ok(haut.monte > 0.04 && haut.monte < 0.085 && maxi(lu, 'monte') < 0.085, `l'épaule monte de ${(haut.monte * 100).toFixed(1)} cm`);
  // Le buste accompagne : en arrière tant que la barre passe le visage, dessous à la fin.
  const busteDe = u => { const t = corps.tronc(M.poseA(d, 0, u)); return Math.atan2(t.epaules.G.z - t.hanches.G.z, t.epaules.G.y - t.hanches.G.y) * DEG; };
  assert.ok(busteDe(0.3) < busteDe(1) - 4, `le buste s'efface (${busteDe(0.3).toFixed(1)}°) puis revient sous la barre (${busteDe(1).toFixed(1)}°)`);

  // Les autres développés à la barre : assis, derrière la nuque, guidés, poussé.
  for (const spec of ['developpe epaules barre assis', 'developpe epaules barre nuque', 'developpe epaules smith assis', 'developpe epaules smith nuque assis', 'developpe epaules barre pousse']) {
    const v = lire(spec).lu, h = v[v.length - 1];
    assert.ok(mini(v, 'tete') > 0.015 && mini(v, 'buste') > 0.001, `${spec} : la barre passe à ${(mini(v, 'tete') * 100).toFixed(1)} cm de la tête, sans toucher le buste`);
    assert.ok(h.plie < 15 && maxi(v, 'monte') < 0.085, `${spec} : bras tendus en haut (${h.plie.toFixed(0)}°), épaule montée de ${(maxi(v, 'monte') * 100).toFixed(1)} cm au plus`);
    assert.ok(maxi(v, 'x') - mini(v, 'x') < 0.003, spec + ' : la prise garde sa largeur');
    if (/smith/.test(spec)) assert.ok(maxi(v, 'z') - mini(v, 'z') < 0.002, spec + ' : la barre guidée monte droit sur son rail');
    if (/nuque/.test(spec)) assert.ok(v.slice(0, 8).every(x => x.devantEpaule < -0.02), spec + ' : la barre part derrière la tête');
  }

  // Mains libres : haltères, kettlebell, machine, élastique. En bas les mains sont à hauteur d'oreille, coudes dessous
  // (elles étaient collées aux épaules, avant-bras à l'horizontale) ; en haut les bras sont tendus au-dessus des épaules.
  for (const spec of ['developpe epaules hal', 'developpe epaules hal assis', 'developpe epaules hal assis neutre', 'developpe epaules hal arnold assis', 'developpe epaules machine assis', 'developpe epaules kb uni', 'developpe epaules elas', 'developpe epaules hal alt', 'developpe epaules hal demigenou uni', 'developpe epaules hal pousse']) {
    const { d: dl, lu: v } = lire(spec, 10), b = v[0], h = v[v.length - 1];
    assert.ok(Array.isArray(dl.cles) || typeof dl.pose === 'function', spec + ' : poses clés');
    assert.ok(b.avantBras > 0.22 && b.sousMain < 0.11, `${spec} : en bas, le coude est sous la main (avant-bras relevé de ${(b.avantBras * 100).toFixed(0)} cm, ${(b.sousMain * 100).toFixed(1)} cm d'écart)`);
    assert.ok(b.surEpaule > 0.05 && b.plie < 155, `${spec} : la main part au-dessus de l'épaule (${(b.surEpaule * 100).toFixed(0)} cm), coude à ${b.plie.toFixed(0)}°`);
    assert.ok(h.plie < 15 && h.leve > 160 && h.auDessus < (/machine/.test(spec) ? 0.12 : 0.09), `${spec} : en haut, bras tendu (${h.plie.toFixed(0)}°) au-dessus de l'épaule (${(h.auDessus * 100).toFixed(1)} cm)`);
    assert.ok(maxi(v, 'monte') < 0.085, `${spec} : l'épaule monte de ${(maxi(v, 'monte') * 100).toFixed(1)} cm au plus`);
  }
});

test('atlas 3D : pendu ou bras levés, les bras sont tendus et les mains tiennent la barre', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), corps = new M.Corps(atlas.E.squelette, atlas.peau);
  const lire = (spec, u) => { const d = M.definir(spec, corps, M.TEINTES.clair), info = corps.poser(M.poseA(d, 0, u)); return { info, coudes: [info.angles.G.coude, info.angles.D.coude] }; };
  const tendus = (spec, u, maxi = 16) => { const c = lire(spec, u).coudes; assert.ok(Math.max(...c) < maxi && Math.min(...c) > 3, `${spec} (u=${u}) : coudes à ${c.map(x => x.toFixed(0)).join('° et ')}° — bras tendus, sans dépasser leur portée`); };
  // L'épaule monte avec le bras : comptée depuis l'épaule au repos, la longueur du bras laissait les coudes pliés de 60
  // à 77° pendu à une barre, en haut du tirage vertical, à la réception de l'arraché, en appui renversé.
  const H = 2.42;
  // Tractions : pendu bras tendus, et les mains restent sur la barre fixe du bas en haut (elles étaient jusqu'à 3 cm à côté).
  for (const [spec, ecart] of [['traction', 0.33], ['traction large', 0.46], ['traction sup', 0.22], ['traction serre', 0.14], ['traction pendu', 0.33], ['traction scapulaire', 0.33], ['traction leste', 0.33]]) {
    tendus(spec, 0);
    for (const u of [0, 0.25, 0.5, 0.75, 1]) {
      const { info } = lire(spec, u);
      for (const [k, s] of [['G', 1], ['D', -1]]) { const pr = info.prises[k]; assert.ok(Math.abs(pr.y - H) < 0.006 && Math.abs(pr.z - 0.02) < 0.006 && Math.abs(pr.x - s * ecart) < 0.006, `${spec} (u=${u}) : la main ${k} est sur la barre (${((pr.y - H) * 1000).toFixed(0)} mm, ${((pr.z - 0.02) * 1000).toFixed(0)} mm, ${((pr.x - s * ecart) * 1000).toFixed(0)} mm)`); }
    }
  }
  assert.ok(Math.min(...lire('traction', 1).coudes) > 120, 'en haut de la traction, les coudes sont pliés : le menton passe la barre');
  // Suspendu pour les abdominaux : bras tendus et mains sur la barre à tous les instants, même bassin basculé ou en vrille.
  for (const spec of ['suspendu', 'suspendu jambes', 'suspendu barre', 'suspendu coudes', 'suspendu oblique', 'suspendu ciseaux', 'suspendu cercles', 'suspendu moulinet']) {
    for (const u of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
      const { info, coudes } = lire(spec, u);
      assert.ok(Math.min(...coudes) > 3 && Math.min(...coudes) < 16 && Math.max(...coudes) < 28, `${spec} (u=${u}) : coudes à ${coudes.map(x => x.toFixed(0)).join('° et ')}°`);
      for (const [k, s] of [['G', 1], ['D', -1]]) { const pr = info.prises[k]; assert.ok(Math.abs(pr.y - H) < 0.006 && Math.abs(pr.z) < 0.006 && Math.abs(pr.x - s * 0.3) < 0.006, `${spec} (u=${u}) : la main ${k} est sur la barre`); }
    }
  }
  // En vrille, les épaules restent face à la barre : ce sont le bassin et les jambes qui tournent.
  { const d = M.definir('suspendu moulinet', corps, M.TEINTES.clair), t = corps.tronc(M.poseA(d, 0, 0.25)), ep = t.epaules.G.clone().sub(t.epaules.D), ha = t.hanches.G.clone().sub(t.hanches.D);
    assert.ok(Math.abs(Math.atan2(ep.z, ep.x)) < 0.14 && Math.abs(Math.atan2(ha.z, ha.x)) > 0.45, 'essuie-glace suspendu : épaules face à la barre, bassin tourné'); }
  // Les autres gestes bras tendus au-dessus de la tête, à l'instant où ils le sont.
  for (const [spec, u, maxi] of [['tirage', 0, 16], ['tirage large', 0, 16], ['tirage sup', 0, 16], ['tirage neutre', 0, 16], ['gym muscleup', 0, 16], ['gym muscleup anneaux', 0, 16],
    ['pompe equilibre', 0, 16], ['gym equilibre mur', 0, 16], ['gym equilibre mur shrug', 0, 16], ['gym equilibre mur shrug', 1, 16], ['planche rollout', 0, 18], ['planche rollout', 0.5, 18], ['planche rollout', 1, 18], ['planche rollout barre', 1, 18],
    ['halt arrache', 0.6, 14], ['squat barre avant thruster', 0.7, 14], ['cardio skierg', 0, 30]]) tendus(spec, u, maxi);
  for (const [spec, u] of [['halt hal arrache', 0.6], ['halt jete kb', 0.7]]) { const c = lire(spec, u).coudes[0]; assert.ok(c > 3 && c < 14, `${spec} : le bras qui porte est tendu (${c.toFixed(0)}°)`); }
  // Appui renversé, haussement d'épaules : en haussant les épaules on repousse le sol — le corps monte, bras tendus.
  { const d = M.definir('gym equilibre mur shrug', corps, M.TEINTES.clair); assert.ok(M.poseA(d, 0, 1).bassin.pos.y > M.poseA(d, 0, 0).bassin.pos.y + 0.03, 'épaules haussées, le corps est plus haut'); }
});

test('atlas 3D : la peau va avec le modèle (zones, attaches au squelette, articulations intermédiaires)', () => {
  const E = enteteAtlas(), { H, octets, reste, corps } = peauAtlas();
  assert.equal(H.format, 'anqa-peau');
  assert.match(H.source, /Z-Anatomy.*CC BY-SA 4\.0/, 'la peau vient de la même source que les muscles, sous la même licence');
  assert.deepEqual(H.zones, ['corps', 'tete', 'main', 'pied', 'ongle', 'poil', 'cheveux', 'oeil']);
  assert.equal(H.articulations, E.squelette.length, 'la peau est attachée au squelette de ce modèle');
  assert.equal(H.carrure, 1, 'la peau porte la carrure que montre l\'appli');
  assert.ok(octets < 1.6e6, 'la peau reste légère : ' + octets + ' octets');
  assert.deepEqual([reste.pas, corps.pas], [20, 28]);
  // Les articulations intermédiaires relient deux articulations du squelette, pour une part de leur rotation.
  for (const d of H.intermediaires) assert.ok(E.squelette[d.vers].parent >= 0 && d.de >= 0 && d.de < E.squelette.length && d.part > 0 && d.part < 1, 'articulation intermédiaire valide');
  for (const d of H.intermediaires) assert.ok(d.retrait == null || (d.retrait > 0 && d.retrait <= 1), 'retrait d\'une articulation intermédiaire entre 0 et 1');
  // Chaque sommet : une zone connue, des attaches à des articulations qui existent, des poids dont la somme fait le tout.
  // Le reste n'est jamais de la zone « corps » ; le corps (le film) n'est que d'elle.
  const NT = E.squelette.length + 2 * H.intermediaires.length, NQ = E.squelette.length + ((E.preparation && E.preparation.attaches) || []).length, parZone = new Array(H.zones.length).fill(0);
  let defauts = 0;
  const attaches = (bl, o, limite) => { let somme = 0; for (let k = 0; k < 4; k++) { const w = bl.sommets[o + 4 + k]; somme += w; if (w && bl.sommets[o + k] >= limite) defauts++; } if (somme !== 255) defauts++; };
  for (let i = 0; i < reste.n; i++) { const o = i * 20, zone = reste.sommets[o + 10]; if (zone === 0 || zone >= H.zones.length) defauts++; else parZone[zone]++; attaches(reste, o + 12, NT); }
  for (let i = 0; i < corps.n; i++) { const o = i * 28; if (corps.sommets[o + 10] !== 0) defauts++; else parZone[0]++; attaches(corps, o + 12, NT); attaches(corps, o + 20, NQ); }
  assert.equal(defauts, 0, 'sommets de la peau sans défaut');
  assert.ok(parZone.every(n => n > 0), 'chaque zone a ses sommets : ' + parZone.join(', '));
  // Les triangles ne nomment que des sommets qui existent ; l'œil est à hauteur de tête.
  let hors = 0;
  for (const bl of [reste, corps]) for (let k = 0; k < bl.triangles * 3; k++) if (bl.indices.readUInt16LE(k * 2) >= bl.n) hors++;
  assert.equal(hors, 0);
  assert.ok(H.oeil.centre[1] > 1.5 && H.oeil.rayon > 0.008 && H.oeil.rayon < 0.02);
});

// La peau du corps est un film posé sur les muscles (outils/atlas/outils/peau-fine.mjs) : il en prend exactement la
// forme et bouge avec eux. Vérifié sur le fichier, face au modèle tel que le moteur le prépare.
test('atlas 3D : la peau du corps est un film posé sur les muscles — à 1,5 mm d\'eux, avec leurs attaches, raccordé à la tête, aux mains et aux pieds', () => {
  const { H, reste, corps, place } = peauAtlas(), { A, E, sommets: M, pas } = modelePrepare(), SQ = E.squelette;
  // Le fichier a été fait pour ce modèle-ci, préparé ainsi : sinon, relancer outils/atlas/outils/peau-fine.mjs.
  const empreinte = require('crypto').createHash('sha256').update(M).update(JSON.stringify(SQ)).digest('hex').slice(0, 16);
  assert.deepEqual([H.modele.preparation, H.modele.empreinte], [A.PREPARATION_VERSION, empreinte], 'le film doit être reposé sur le modèle (node outils/atlas/outils/peau-fine.mjs)');
  assert.ok(H.corps.epaisseur > 0.0005 && H.corps.epaisseur <= 0.002, 'un film très fin : ' + H.corps.epaisseur);
  // Le film affiné : un sommet tous les 6 mm environ, plus serré que la peau d'origine.
  assert.ok(corps.n > 15000 && corps.triangles > 30000, corps.n + ' sommets, ' + corps.triangles + ' triangles');
  // 1. Le bord. Un sommet du film à distance nulle du bord est posé exactement sur un sommet de la tête, d'une main ou
  //    d'un pied, avec la même normale et les mêmes attaches de peau : rien ne s'ouvre au cou, au poignet, à la cheville.
  const cle = (bl, v) => bl.sommets.readUInt16LE(v * bl.pas) + ',' + bl.sommets.readUInt16LE(v * bl.pas + 2) + ',' + bl.sommets.readUInt16LE(v * bl.pas + 4);
  const enFace = new Map(); for (let v = 0; v < reste.n; v++) { const k = cle(reste, v); if (!enFace.has(k)) enFace.set(k, []); enFace.get(k).push(v); }
  let bord = 0, seuls = 0;
  for (let v = 0; v < corps.n; v++) {
    if (corps.sommets[v * 28 + 7] !== 0) continue;
    bord++;
    const o = v * 28, memes = (enFace.get(cle(corps, v)) || []).some(r => { const q = r * 20; for (let k = 8; k < 10; k++) if (reste.sommets[q + k] !== corps.sommets[o + k]) return false; for (let k = 12; k < 20; k++) if (reste.sommets[q + k] !== corps.sommets[o + k]) return false; return true; });
    if (!memes) seuls++;
  }
  assert.ok(bord > 60, 'le film touche la tête, les mains et les pieds : ' + bord + ' sommets au bord');
  assert.equal(seuls, 0, 'sommets du bord sans vis-à-vis identique');
  // 2. La forme. Loin du bord, le film est à EPAISSEUR de la surface des muscles : mesuré ici au sommet de muscle le
  //    plus proche (des deux côtés du corps), sur un sommet du film sur quarante. Presque tous sont à quelques
  //    millimètres ; le reste est tendu au-dessus d'un creux (l'entrejambe, l'aisselle), jamais loin.
  const vueM = new DataView(M.buffer, M.byteOffset, M.byteLength), nM = E.sommets, P = new Float32Array(nM * 3);
  for (let i = 0; i < nM; i++) for (let k = 0; k < 3; k++) P[i * 3 + k] = E.boite.min[k] + vueM.getUint16(i * pas + k * 2, true) / 65535 * E.boite.etendue[k];
  const ecarts = [];
  for (let v = 0; v < corps.n; v += 40) {
    if (corps.sommets[v * 28 + 7] < 255) continue;   // (à moins de 6 cm du bord, le film revient vers la peau d'origine)
    const [x, y, z] = place(corps, v); let m = Infinity;
    for (let i = 0; i < nM; i++) { const dy = P[i * 3 + 1] - y; if (dy > 0.03 || dy < -0.03) continue; const dz = P[i * 3 + 2] - z, dx = P[i * 3] - x, dx2 = -P[i * 3] - x, d = dy * dy + dz * dz + Math.min(dx * dx, dx2 * dx2); if (d < m) m = d; }
    ecarts.push(Math.sqrt(m));
  }
  ecarts.sort((a, b) => a - b);
  const q = p => ecarts[Math.floor(p * (ecarts.length - 1))];
  assert.ok(ecarts.length > 300, ecarts.length + ' sommets mesurés');
  assert.ok(q(0.5) < 0.004 && q(0.9) < 0.008 && q(1) < 0.06, `écart du film aux muscles : médiane ${(q(0.5) * 1000).toFixed(1)} mm, 9 sur 10 sous ${(q(0.9) * 1000).toFixed(1)} mm, au plus ${(q(1) * 1000).toFixed(1)} mm`);
  // 3. Les attaches. Le film de la cuisse gauche ne tient jamais à la jambe droite (les cuisses étoffées se touchent :
  //    il partirait avec l'autre jambe), ni celui du bras gauche au bras droit ; sur la couture du milieu, les attaches
  //    sont symétriques (sinon elle s'ouvrirait quand le corps se tord).
  const droit = SQ.map(a => /^(femur|tibia|pied|orteils|humerus|ulna|radius|main|doigt).*\.D$/.test(a.nom || ''));
  let aDroite = 0, asym = 0, couture = 0;
  const libres = new Map(); for (let t = 0; t < corps.triangles; t++) for (let k = 0; k < 3; k++) { const a = corps.indices.readUInt16LE((t * 3 + k) * 2), b = corps.indices.readUInt16LE((t * 3 + (k + 1) % 3) * 2), c = a < b ? a * 65536 + b : b * 65536 + a; libres.set(c, (libres.get(c) || 0) + 1); }
  const surCouture = new Set(); for (const [c, nb] of libres) if (nb === 1) for (const v of [Math.floor(c / 65536), c % 65536]) if (Math.abs(place(corps, v)[0]) < 1e-4) surCouture.add(v);
  for (let v = 0; v < corps.n; v++) {
    const o = v * 28 + 20, w = {}; for (let k = 0; k < 4; k++) if (corps.sommets[o + 4 + k]) w[corps.sommets[o + k]] = corps.sommets[o + 4 + k];
    if (surCouture.has(v)) { couture++; for (const j in w) if (Math.abs((w[SQ[j].jumeau] || 0) - w[j]) > 1) { asym++; break; } }
    else for (const j in w) if (droit[j] && w[j] > 12) { aDroite++; break; }
  }
  assert.ok(couture > 200, 'la couture du milieu : ' + couture + ' sommets');
  assert.deepEqual([aDroite, asym], [0, 0], 'sommets du film gauche tenus par un membre droit, sommets de la couture aux attaches dissymétriques');
  // 4. Fermé : hors de la couture et du bord, chaque arête du film a ses deux triangles (l'entrejambe de la peau
  //    d'origine, ouvert, est refermé par une pièce lisse).
  let ouvertes = 0; for (const [c, nb] of libres) { if (nb === 2) continue; const a = Math.floor(c / 65536), b = c % 65536; if (nb > 2 || !((surCouture.has(a) && surCouture.has(b)) || (corps.sommets[a * 28 + 7] === 0 && corps.sommets[b * 28 + 7] === 0))) ouvertes++; }
  assert.equal(ouvertes, 0, 'arêtes ouvertes dans le film');
  // 5. L'aisselle. Bras le long du corps, le bras étoffé chevauche le flanc : loin de l'épaule (à plus de 14 cm de son
  //    centre), la peau du tronc ne tient pas au bras — sinon, bras avancé ou levé, la peau du dos part avec le triceps,
  //    tendue en toile jusqu'au bras — ni celle du bras au tronc. Tronc ou bras : la part de bras de la peau d'origine.
  const NJ = H.articulations, X = H.intermediaires, brasG = j => j < NJ && /^(humerus|ulna|radius|main|doigt)/.test(SQ[j].nom) && SQ[j].nom.endsWith('.G');
  const partBras = j => { if (j < NJ) return brasG(j) ? 1 : 0; const k = j - NJ; if (k >= X.length) return 0; const x = X[k]; return (brasG(x.de) ? 1 - x.part : 0) + (brasG(x.vers) ? x.part : 0); };
  const cH = SQ.find(a => a.nom === 'humerus.G').centre;
  let troncAuBras = 0, brasAuTronc = 0;
  for (let v = 0; v < corps.n; v++) {
    const [x, y, z] = place(corps, v); if (Math.hypot(x - cH[0], y - cH[1], z - cH[2]) < 0.14) continue;
    const o = v * 28; let peau = 0, film = 0;
    for (let k = 0; k < 4; k++) { peau += partBras(corps.sommets[o + 12 + k]) * corps.sommets[o + 16 + k] / 255; if (brasG(corps.sommets[o + 20 + k])) film += corps.sommets[o + 24 + k] / 255; }
    if (peau < 0.1 && film > 0.5) troncAuBras++;
    if (peau > 0.9 && film < 0.5) brasAuTronc++;
  }
  assert.deepEqual([troncAuBras, brasAuTronc], [0, 0], 'loin de l\'épaule, sommets du film de la peau du tronc tenus au bras, de la peau du bras tenus au tronc');
});

test('atlas 3D : aucun triangle à cheval sur deux structures ni sur deux zones de peau (le moteur compte dessus)', () => {
  // Pour ses valeurs « flat », le moteur demande la convention du premier sommet là où elle existe (sans elle, le rendu
  // est très lent sur les puces Apple). L'image n'en dépend pas tant que les trois sommets d'un triangle portent la
  // même structure, et la même zone pour la peau : c'est ce qui est vérifié ici.
  const b = fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas.bin')), lg = b.readUInt32LE(8), E = JSON.parse(b.subarray(12, 12 + lg).toString('utf8'));
  const debut = 12 + lg, pas = E.octetsParSommet, ind = debut + E.sommets * pas, structure = v => b[debut + v * pas + 10];
  let k = 0, mixtes = 0;
  for (let i = 0; i < E.pieces.length; i += 2) {
    const v0 = E.pieces[i], n = E.pieces[i + 1];
    for (let j = 0; j < n; j += 3, k += 3) { const s = structure(v0 + b.readUInt16LE(ind + k * 2)); if (structure(v0 + b.readUInt16LE(ind + k * 2 + 2)) !== s || structure(v0 + b.readUInt16LE(ind + k * 2 + 4)) !== s) mixtes++; }
  }
  assert.equal(k, E.triangles * 3, 'tous les triangles du modèle sont parcourus');
  assert.equal(mixtes, 0, 'triangles du modèle à cheval sur deux structures');
  const { reste, corps } = peauAtlas();
  let mixtesPeau = 0;
  for (const bl of [reste, corps]) {
    const zone = v => bl.sommets[v * bl.pas + 10], lire = q => bl.indices.readUInt16LE(q * 2);
    for (let t = 0; t < bl.triangles; t++) { const z = zone(lire(t * 3)); if (zone(lire(t * 3 + 1)) !== z || zone(lire(t * 3 + 2)) !== z) mixtesPeau++; }
  }
  assert.equal(mixtesPeau, 0, 'triangles de la peau à cheval sur deux zones');
});

test('atlas 3D : les cartes viennent de l\'historique réel, et restent neutres sans donnée', () => avecAppli({}, async ({ page }) => {
  const S = enteteAtlas().structures;
  // Un mardi : la semaine (du lundi) ne compte que la séance du jour ; le dos (il y a 2 jours) et les jambes (il y a 4 jours) sont de la semaine d'avant.
  await page.clock.setFixedTime(new Date('2026-11-10T10:00:00'));
  const r = await page.evaluate(([S, historique]) => {
    const res = {};
    // Sans aucune séance : rien n'est coloré, et chaque carte le dit.
    musculationSessionActive = null; musculationHistorique = [];
    atlasDonnees = donneesAtlas();
    res.vide = ['semaine', 'seance', 'frequence', 'progression', 'equilibre'].map(m => { const c = carteAtlas(m, S); return [Object.keys(c.couleurs).length, c.note]; });
    (0, eval)(historique);
    atlasDonnees = donneesAtlas();
    const D = atlasDonnees, de = id => S.find(s => s.id === id);
    res.semaine = D.semaine; res.seance = D.seance;
    res.jours = Object.fromEntries(Object.entries(D.jours).map(([g, s]) => [g, s.size]));
    res.progression = Object.fromEntries(Object.entries(D.progression).map(([g, p]) => [g, [p.exercices.length, p.evolution > 0]]));
    res.retards = Object.keys(D.retards).sort();
    const sem = carteAtlas('semaine', S), zone = g => ZONES_INFO[cleZoneVolume(g, D.semaine[g])].couleur, N = neutresAtlas();
    // Le faisceau sternal porte l'essentiel du développé couché : pleine couleur de la zone des pectoraux.
    res.pecSternal = [sem.couleurs.pectoral_sternal, melangerCouleurs(N.muscle, zone('pectoraux'), 1)];
    res.pecHautPlusPale = sem.couleurs.pectoral_claviculaire !== sem.couleurs.pectoral_sternal;
    res.nonTravailles = ['grand_dorsal', 'droit_femoral', 'sartorius'].map(id => sem.couleurs[id] || null);
    res.legendeSemaine = sem.legende.map(l => l.t);
    const se = carteAtlas('seance', S);
    res.seanceCouleurs = [se.couleurs.pectoral_sternal === couleurCssAtlas('--corps-cible', '#f472b6'), !!se.couleurs.triceps_long, se.couleurs.grand_dorsal || null, se.note];
    res.progressionCouleurs = [carteAtlas('progression', S).couleurs.grand_dorsal === couleurCssAtlas('--ok', '#32d74b')];
    res.equilibre = [carteAtlas('equilibre', S).couleurs.pectoral_claviculaire === couleurCssAtlas('--attention', '#ff9f0a')];
    res.anatomie = Object.keys(carteAtlas('anatomie', S).couleurs || {}).length;
    // Fiches : la zone de la semaine, la progression chiffrée, un muscle sans suivi.
    res.ficheSemaine = ficheAtlas(de('pectoral_sternal'), 'semaine').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    res.ficheProgression = ficheAtlas(de('grand_dorsal'), 'progression').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    res.ficheSansSuivi = ficheAtlas(de('sartorius'), 'semaine').replace(/<[^>]+>/g, ' ').trim();
    // Un exercice : ses muscles, pondérés (principal, secondaire, faisceaux de sa fiche).
    atlasExercice = { exo: trouverExercice('e1'), mouvement: mouvementExercice('e1') };
    const ex = carteAtlas('exercice', S);
    res.exercice = [ex.couleurs.pectoral_sternal === couleurCssAtlas('--corps-cible', '#f472b6'), !!ex.couleurs.triceps_lateral && ex.couleurs.triceps_lateral !== ex.couleurs.pectoral_sternal, ex.couleurs.grand_dorsal || null, ex.legende.map(l => l.t)];
    // Les alertes de faisceaux : mêmes phrases qu'avant, avec le faisceau en retard en plus.
    const f = { delt_ant: 10, delt_lat: 1, delt_post: 2 };
    res.avis = [avisFaisceaux('epaules', f, 13).map(a => a.faisceau), alertesFaisceaux('epaules', f, 13).length, avisFaisceaux('epaules', f, 13)[0].texte === alertesFaisceaux('epaules', f, 13)[0]];
    atlasExercice = null; atlasDonnees = null;
    return res;
  }, [S, HISTORIQUE_ATLAS]);
  for (const [n, note] of r.vide) { assert.equal(n, 0); assert.match(note, /^(Aucune|Pas encore)/); }
  // Aujourd'hui : développé couché (4 séries) et élévations latérales (3 séries) ; les secondaires comptent pour moitié.
  assert.equal(r.semaine.pectoraux, 4);
  assert.ok(r.semaine.epaules >= 3 && r.semaine.triceps > 0);
  assert.deepEqual(r.seance.directs, { pectoraux: 4, epaules: 3 });
  assert.ok(r.seance.indirects.triceps > 0 && !r.seance.directs.dos);
  assert.equal(r.jours.pectoraux, 4, 'une séance de pectoraux par semaine sur 28 jours');
  // Le dos : quatre jours de tractions et de rowing, et quatre jours de soulevé de terre (3 séries où il est secondaire : 1,5 série).
  assert.equal(r.jours.dos, 8);
  // Les tractions au poids du corps comptent aussi (stables : mêmes répétitions), à côté du rowing dont la charge monte.
  assert.deepEqual(r.progression.dos, [2, true], 'tractions et rowing : mêmes exercices sur les deux périodes, rowing en hausse');
  assert.deepEqual(r.progression.pectoraux, [1, true]);
  assert.ok(r.retards.includes('pec_haut'), 'haut des pectoraux en retard (que du développé couché à plat)');
  assert.equal(r.pecSternal[0], r.pecSternal[1]);
  assert.ok(r.pecHautPlusPale, 'un faisceau moins sollicité est plus pâle');
  assert.deepEqual(r.nonTravailles, [null, null, null], 'ce qui n\'a pas travaillé cette semaine reste neutre');
  assert.deepEqual(r.legendeSemaine, ['Trop peu', 'Entretien', 'Progression', 'Zone idéale', 'Trop']);
  assert.deepEqual(r.seanceCouleurs.slice(0, 3), [true, true, null]);
  assert.equal(r.seanceCouleurs[3], "Séance d'aujourd'hui");
  assert.deepEqual(r.progressionCouleurs, [true]);
  assert.deepEqual(r.equilibre, [true]);
  assert.equal(r.anatomie, 0, 'en mode anatomie, les couleurs naturelles');
  assert.match(r.ficheSemaine, /^Pectoraux muscle moteur · Milieu Pectoraux .* 4 séries/);
  assert.match(r.ficheProgression, /^Dos muscle moteur · .*Force estimée : \+\d+(,\d)? % en 28 jours \(2 exercices comparés\)/);
  // Au poids du corps, la série se dit en répétitions ; avec une charge, en kilos estimés.
  assert.ok(r.ficheProgression.includes('Traction 8 reps → 8 reps') && /Rowing barre buste penché \d+ → \d+ kg/.test(r.ficheProgression), r.ficheProgression);
  assert.match(r.ficheSansSuivi, /n'a pas de suivi dédié/);
  assert.deepEqual(r.exercice.slice(0, 3), [true, true, null]);
  assert.deepEqual(r.exercice[3], ['Muscle principal', 'Travaille aussi']);
  assert.deepEqual(r.avis, [['delt_post', 'delt_lat'], 2, true]);
}));

/* Ouvrir un exercice montre son mouvement, sans rien toucher de plus : le corps de l'atlas l'exécute dans la fiche.
   De là, l'atlas s'ouvre en grand DEVANT la fiche (au build 53 il s'ouvrait derrière : on ne voyait rien). */
test('atlas 3D : la fiche d\'un exercice montre son mouvement dès l\'ouverture, et l\'atlas s\'ouvre devant elle', async () => {
  // Sans WebGL 2 : la fiche garde la photo ou le corps dessiné, et rien ne se charge.
  await avecAppli({}, async ({ page }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // règle hors bêta : sans les vidéos SmartWorkout, avec les mouvements 3D
    const r = await page.evaluate(() => {
      const sauve = window.WebGL2RenderingContext; window.WebGL2RenderingContext = undefined;
      afficherFicheExerciceBiblio('e265');
      const res = { cadre3d: !!document.getElementById('fiche-exo-3d'), statique: !!document.querySelector('#fiche-exo-media .fiche-exo-image'), monte: ficheMouvement };
      fermerModal('fiche-exercice-modal'); window.WebGL2RenderingContext = sauve;
      return res;
    });
    assert.deepEqual(r, { cadre3d: false, statique: true, monte: null });
  });
  const nav = await lancerNavigateur(['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']);
  try {
    const { page, erreurs, ctx } = await ouvrirAppli(nav, { https: true });
    await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // règle hors bêta : sans les vidéos SmartWorkout, avec les mouvements 3D
    const webgl = await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'));
    if (!webgl) { await ctx.close(); return; }   // pas de rendu 3D dans ce navigateur de test : rien à vérifier de plus
    const monte = () => page.waitForFunction(() => ficheMouvement && document.querySelector('#fiche-exo-3d canvas'), null, { timeout: 120000 });
    await page.evaluate(() => afficherFicheExerciceBiblio('e265'));
    await monte();
    const f = await page.evaluate(() => ({
      onglet: !document.querySelector('#fiche-exercice-container .fiche-onglet[data-onglet="technique"]').classList.contains('hidden'),
      anime: ficheMouvement.apercu.anime, peau: ficheMouvement.apercu.atlas.niveauPeau(), toiles: document.querySelectorAll('#fiche-exo-3d canvas').length,
      boutons: [...document.querySelectorAll('#fiche-exo-3d .fiche-3d-btn')].map(b => b.getAttribute('aria-label')),
      spec: ficheMouvement.apercu.atlas && AnqaMouvements.specDe('e265'), colores: Object.keys(carteExerciceAtlas(trouverExercice('e265'), ficheMouvement.apercu.atlas.structures).couleurs).length,
      scripts: [...document.scripts].map(s => s.getAttribute('src')).filter(s => s && s.startsWith('assets/atlas/')).sort(),
      materiel: ficheMouvement.apercu.atlas.mesures().appelsDeDessin
    }));
    assert.ok(f.onglet, "la fiche s'ouvre sur l'onglet où se trouve le mouvement");
    assert.deepEqual([f.anime, f.peau, f.toiles, f.spec], [true, 1, 1, 'squat barre']);
    assert.equal(f.boutons.length, 2);
    assert.match(f.boutons[1], /Ouvrir l'atlas en grand/);
    assert.ok(f.colores > 10, 'les muscles de l\'exercice sont colorés');
    assert.deepEqual(f.scripts, ['assets/atlas/atlas-mouvements.js', 'assets/atlas/atlas3d.js']);
    // La peau gardée (tête, mains, pieds) a la teinte du corps, pas celle de la chair.
    assert.deepEqual(await page.evaluate(() => { const ap = ficheMouvement.apercu.atlas.apparence(), n = neutresExerciceAtlas(); return [ap.chair, ap.teint === n.peau, ap.muscle === n.muscle]; }), [0, true, true]);
    // Lecture et pause.
    const lecture = await page.evaluate(() => { const r = [ficheMouvement.voulu]; basculerLectureFiche(); r.push(ficheMouvement.voulu, ficheMouvement.apercu.lecture()); if (!ficheMouvement.voulu) basculerLectureFiche(); r.push(ficheMouvement.voulu); return r; });
    assert.equal(lecture[1], !lecture[0]);
    assert.equal(lecture[2], lecture[1], 'le bouton commande bien le mouvement');
    assert.equal(lecture[3], true);
    // Un autre onglet de la fiche : le mouvement se met en pause ; au retour, il reprend.
    await page.evaluate(() => choisirOngletFiche('resume'));
    await page.waitForFunction(() => !ficheMouvement.apercu.lecture(), null, { timeout: 20000 });
    await page.evaluate(() => choisirOngletFiche('technique'));
    await page.waitForFunction(() => ficheMouvement.apercu.lecture(), null, { timeout: 20000 });
    // Une pause qui ne vient pas du bouton ne dure pas : tant que le mouvement est voulu et que son cadre se voit, il
    // repart de lui-même. (Dans le moteur web d'iOS, un verdict de visibilité rendu pendant que la fiche glissait en
    // place le laissait figé : le simulateur iPhone l'a montré.)
    assert.deepEqual(await page.evaluate(() => { ficheMouvement.apercu.lecture(false); return [ficheMouvement.voulu, ficheMouvement.apercu.lecture()]; }), [true, false]);
    await page.waitForFunction(() => ficheMouvement.apercu.lecture(), null, { timeout: 20000 });
    // Hors de l'écran (la fiche défilée loin), il se met en pause ; revenu, il reprend.
    await page.evaluate(() => { document.getElementById('fiche-exo-3d').style.transform = 'translateY(3000px)'; });
    await page.waitForFunction(() => !ficheMouvement.apercu.lecture(), null, { timeout: 20000 });
    await page.evaluate(() => { document.getElementById('fiche-exo-3d').style.transform = ''; });
    await page.waitForFunction(() => ficheMouvement.apercu.lecture(), null, { timeout: 20000 });
    // Tourner du doigt : un glissement horizontal change l'angle de vue.
    const boite = await page.evaluate(() => { const r = document.querySelector('#fiche-exo-3d canvas').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, az: ficheMouvement.apercu.atlas.camera().az }; });
    await page.mouse.move(boite.x, boite.y); await page.mouse.down(); await page.mouse.move(boite.x + 80, boite.y + 4, { steps: 6 }); await page.mouse.up();
    const az = await page.evaluate(() => ficheMouvement.apercu.atlas.camera().az);
    assert.ok(Math.abs(az - boite.az) > 20, 'la vue a tourné : ' + boite.az + ' → ' + az);
    // Agrandir : l'atlas s'ouvre devant la fiche, sur le même exercice ; le cadre de la fiche est défait entre-temps.
    await page.evaluate(() => agrandirMouvementFiche());
    await page.waitForFunction(() => atlasMonte && atlasMonte.atlas.mesures().images > 1, null, { timeout: 120000 });
    // La préparation du corps (carrure, poids, ombres) faite pour la fiche est reprise telle quelle par l'atlas.
    assert.deepEqual(await page.evaluate(() => [atlasMonte.atlas.mesures().preparationReprise, atlasMonte.atlas.mesures().preparationMs < 200]), [true, true], 'le corps préparé pour la fiche sert à l\'atlas');
    const g = await page.evaluate(() => {
      const dessus = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      return { devant: !!dessus.closest('#atlas-modal'), fiche: ficheMouvement, titre: document.getElementById('titre-atlas').textContent, mode: atlasMonte.etat().mode, anim: !!atlasMonte.animation() };
    });
    assert.deepEqual(g, { devant: true, fiche: null, titre: 'Squat avec barre', mode: 'exercice', anim: true });
    // Le bouton de la fiche (« Explorer les muscles en 3D ») mène au même endroit, lui aussi devant la fiche.
    await page.evaluate(() => fermerAtlas());
    await monte();
    assert.equal(await page.evaluate(() => atlasMonte), null);
    await page.click('#fiche-exercice-container .btn-atlas');
    await page.waitForFunction(() => atlasMonte && atlasMonte.atlas.mesures().images > 1, null, { timeout: 120000 });
    assert.ok(await page.evaluate(() => !!document.elementFromPoint(innerWidth / 2, innerHeight / 2).closest('#atlas-modal')), "l'atlas ouvert depuis la fiche est au premier plan");
    // Là aussi, un seul corps en mémoire graphique : le cadre de la fiche est défait, et revient à la fermeture.
    assert.deepEqual(await page.evaluate(() => [ficheMouvement, document.querySelectorAll('#fiche-exo-3d canvas').length]), [null, 0]);
    await page.evaluate(() => fermerAtlas());
    await monte();
    // La touche Échap referme l'atlas comme sa croix : scène défaite, et la fiche restée dessous reprend son mouvement.
    await page.evaluate(() => agrandirMouvementFiche());
    await page.waitForFunction(() => atlasMonte && atlasMonte.atlas.mesures().images > 1, null, { timeout: 120000 });
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.evaluate(() => [atlasMonte, document.getElementById('atlas-modal').classList.contains('show'), document.getElementById('fiche-exercice-modal').classList.contains('show')]), [null, false, true]);
    await monte();
    // Un exercice qui a une photo : elle reste à portée, et l'on revient au mouvement.
    const avecPhoto = await page.evaluate(() => { const e = EXERCICES_BASE.find(x => mouvementExercice(x.id) && (mediaExercice(x) || {}).img && mediaExercice(x).img.length); return e ? e.id : null; });
    if (avecPhoto) {
      await page.evaluate(id => afficherFicheExerciceBiblio(id), avecPhoto);
      await monte();
      await page.click('#fiche-exo-media .lien-texte');
      assert.deepEqual(await page.evaluate(() => [ficheMouvement, !!document.querySelector('#fiche-exo-media .fiche-exo-image img'), document.querySelectorAll('#fiche-exo-3d canvas').length]), [null, true, 0]);
      const photo = await page.evaluate(() => { const z = document.getElementById('fiche-exo-media'); return { src: z.querySelector('.fiche-exo-image img').src, notes: [...z.querySelectorAll('.fiche-exo-note-source')].map(p => p.textContent.trim()), interdit: /smartworkout|exercisedb|wger/i.test(z.innerHTML), videos: z.querySelectorAll('video').length }; });
      assert.deepEqual([photo.interdit, photo.videos], [false, 0], 'la photo de la fiche : ni vidéo ni média interdit');
      assert.ok(photo.notes.some(t => /^(Image|Photo|Illustration) : /.test(t)) || !/RepDB|free-exercise-db|workout-guide/.test(photo.src), 'la photo cite sa source : ' + photo.notes.join(' | '));
      assert.ok(photo.notes.some(t => /Voir le mouvement en 3D/.test(t)), 'on peut revenir au mouvement');
      await page.click('#fiche-exo-media .lien-texte');
      await monte();
    }
    // Fermer la fiche défait tout : plus de toile, plus de contexte graphique.
    await page.evaluate(() => fermerModal('fiche-exercice-modal'));
    assert.deepEqual(await page.evaluate(() => [ficheMouvement, document.querySelectorAll('#fiche-exo-3d canvas').length]), [null, 0]);
    // Un exercice créé par l'utilisateur n'a pas de mouvement : sa fiche garde le corps dessiné.
    await page.evaluate(() => { musculationExosPerso.push({ id: 'exercice-maison', nom: 'Exercice maison', groupe: 'biceps', secondaires: [], materiel: 'haltere' }); afficherFicheExerciceBiblio('exercice-maison'); });
    assert.deepEqual(await page.evaluate(() => [!!document.getElementById('fiche-exo-3d'), !!document.querySelector('#fiche-exo-media .fiche-exo-image')]), [false, true]);
    await page.evaluate(() => fermerModal('fiche-exercice-modal'));
    assert.deepEqual(erreurs, [], 'erreurs JavaScript dans la page');
    await ctx.close();
  } finally { await nav.close(); }
});

/* La carrure : les chairs sont étoffées autour des os au chargement — le squelette, la tête, les mains et les pieds ne
   bougent pas ; la peau reçoit la même transformation. Le mélange des articulations (quaternions duaux) redonne la
   pose rigide là où un seul os commande. Le matériel : formes connues du moteur, pile de poids qui suit le câble. */
test('atlas 3D : carrure (os et extrémités intacts), mélange des articulations, matériel des machines', async () => {
  const vm = require('vm');
  const ctxMoteur = { window: {}, Math, Float32Array, Uint8Array, Uint16Array, Uint32Array, DataView, JSON, Object, Array, Infinity, console };
  vm.createContext(ctxMoteur);
  vm.runInContext(fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas3d.js'), 'utf8'), ctxMoteur);
  const etoffer = ctxMoteur.window.AnqaAtlas.etoffer;
  assert.equal(typeof etoffer, 'function');
  const b = fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas.bin')), lg = b.readUInt32LE(8), E = JSON.parse(b.subarray(12, 12 + lg).toString('utf8'));
  const debut = 12 + Math.ceil(lg / 4) * 4, pas = E.octetsParSommet, brut = new Uint8Array(b.buffer, b.byteOffset + debut, E.sommets * pas);
  const r = etoffer(brut, pas, E.boite, E.squelette, 1, (v, o) => brut[o + 10] === E.os.pair || brut[o + 10] === E.os.impair);
  const lire = (tab, boite, v) => [0, 1, 2].map(k => boite.min[k] + (tab[v * pas + k * 2] | (tab[v * pas + k * 2 + 1] << 8)) / 65535 * boite.etendue[k]);
  let osBouge = 0, extremites = 0, nbExt = 0;
  const parRegion = {};
  for (const st of E.structures) for (let v = st.sommets; v < st.sommets + st.nbSommets; v += 3) {
    const p0 = lire(brut, E.boite, v), p1 = lire(r.sommets, r.boite, v), d = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
    if (['tete', 'main', 'pied'].includes(st.region)) { nbExt++; extremites = Math.max(extremites, d); }
    (parRegion[st.region] = parRegion[st.region] || []).push(d);
  }
  for (let v = 0; v < E.sommets; v += 7) if (brut[v * pas + 10] === E.os.pair || brut[v * pas + 10] === E.os.impair) { const p0 = lire(brut, E.boite, v), p1 = lire(r.sommets, r.boite, v); osBouge = Math.max(osBouge, Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2])); }
  const moy = t => t.reduce((a, x) => a + x, 0) / t.length;
  assert.ok(osBouge < 0.0005, 'le squelette ne bouge pas : ' + osBouge);
  assert.ok(nbExt > 1000 && extremites < 0.004, 'la tête, les mains et les pieds gardent leur forme : ' + extremites);
  assert.ok(moy(parRegion.bras) > 0.004 && moy(parRegion.cuisse) > 0.004 && moy(parRegion.thorax) > 0.006, 'bras, cuisses et thorax sont étoffés : ' + [moy(parRegion.bras), moy(parRegion.cuisse), moy(parRegion.thorax)].map(x => x.toFixed(4)));
  assert.ok(Math.max(...parRegion.bras, ...parRegion.cuisse, ...parRegion.thorax, ...parRegion.dos) < 0.05, 'sans excès');
  // Sans carrure (force nulle), le modèle revient tel quel.
  const nul = etoffer(brut, pas, E.boite, E.squelette, 0, null);
  let ecart = 0; for (let v = 0; v < E.sommets; v += 11) { const p0 = lire(brut, E.boite, v), p1 = lire(nul.sommets, nul.boite, v); ecart = Math.max(ecart, Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2])); }
  assert.ok(ecart < 0.0002, 'force nulle : rien ne change (' + ecart + ')');

  // Le mélange des articulations, tel que le solveur le mesure (et que le moteur le dessine).
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), C = M.TEINTES.sombre;
  const corps = new M.Corps(atlas.E.squelette, atlas.peau);
  const d = M.definir('developpe epaules barre', corps, C);
  corps.poser(M.poseA(d, 0, 1));
  const pe = corps.peau(null), m = corps.matrices(), S = corps.S;
  let k = 0, pireSeul = 0, nSeul = 0;
  const ep = corps.monde('humerus.G'), ep0 = corps.tete[corps.i['humerus.G']], rapports = [];
  corps.peauPosee(null, (x, y, z) => {
    const cote = k >= pe.n ? 1 : 0, v = k % pe.n; k++;
    const X = cote ? -pe.P[v * 3] : pe.P[v * 3], Y = pe.P[v * 3 + 1], Z = pe.P[v * 3 + 2];
    let seul = -1; for (let q = 0; q < 4; q++) if (pe.W[v * 4 + q] > 0.999) seul = cote ? S[pe.J[v * 4 + q]].jumeau : pe.J[v * 4 + q];
    if (seul >= 0) { const o = seul * 12; nSeul++; pireSeul = Math.max(pireSeul, Math.hypot(x - (m[o] * X + m[o + 1] * Y + m[o + 2] * Z + m[o + 3]), y - (m[o + 4] * X + m[o + 5] * Y + m[o + 6] * Z + m[o + 7]), z - (m[o + 8] * X + m[o + 9] * Y + m[o + 10] * Z + m[o + 11]))); }
    // Autour de l'épaule gauche (à 4–7 cm de l'articulation au repos) : bras levé, de combien la chair s'en est rapprochée.
    if (!cote) { const r0 = Math.hypot(X - ep0.x, Y - ep0.y, Z - ep0.z); if (r0 > 0.04 && r0 < 0.07) rapports.push(Math.hypot(x - ep.x, y - ep.y, z - ep.z) / r0); }
  });
  assert.ok(nSeul > 5000 && pireSeul < 1e-4, 'un sommet tenu par un seul os suit cet os exactement : ' + pireSeul);
  // L'épaule garde son volume : quelques attaches (grand dorsal, grand pectoral) viennent se serrer contre l'articulation,
  // le reste ne s'écrase pas.
  rapports.sort((a, b) => a - b);
  const cinq = rapports[Math.floor(0.05 * (rapports.length - 1))], ecrases = rapports.filter(r => r < 0.5).length / rapports.length;
  assert.ok(rapports.length > 300 && cinq > 0.6 && ecrases < 0.04, `bras levé, l'épaule garde son volume (5 % des points sous ${cinq.toFixed(2)}, ${(ecrases * 100).toFixed(1)} % écrasés)`);

  // À l'épaule, les muscles tendus entre le tronc et le bras vont pour partie « par la corde » : bras levé, plus de poche
  // à côté du bras. Mesure : jusqu'où la chair de l'épaule, du dos, du thorax et du bras déborde de l'axe du bras, côté
  // dehors — avec le mélange du moteur, et sans (quaternions duaux seuls : ce qui se dessinait avant).
  const moteurCorde = ctxMoteur.window.AnqaAtlas.corde;
  assert.equal(typeof moteurCorde, 'function', 'le moteur donne la part de corde de chaque sommet');
  const sq = atlas.E.squelette, iH = corps.i['humerus.G'], iC = corps.i['clavicule.G'], iU = corps.i['ulna.G'], part = moteurCorde(sq);
  assert.ok(part([iH, iC, 0, 0], [0.5, 0.5, 0, 0], 0) > 0.7 && part([iH, 6, 0, 0], [0.4, 0.6, 0, 0], 0) > 0.7, 'un sommet partagé entre le bras et le tronc va par la corde');
  assert.equal(part([iH, iU, 0, 0], [0.5, 0.5, 0, 0], 0), 0, 'pas au coude');
  assert.equal(part([iC, 6, 0, 0], [0.5, 0.5, 0, 0], 0), 0, 'ni entre la clavicule et le thorax');
  assert.equal(part([iH, 0, 0, 0], [1, 0, 0, 0], 0), 0, 'ni pour un sommet tenu par un seul os');
  assert.ok(part([iH, iC, 0, 0], [0.97, 0.03, 0, 0], 0) < 0.2, 'la part monte en douceur avec le partage (pas de marche dans le maillage)');
  assert.equal(moteurCorde(sq, 0)([iH, iC, 0, 0], [0.5, 0.5, 0, 0], 0), 0, 'force nulle : le mélange d\'avant');
  const sourceMoteur = fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas3d.js'), 'utf8');
  assert.ok(/in float a_corde;/.test(sourceMoteur) && /float corde = u_corde \* a_corde;/.test(sourceMoteur) && /p = mix\(p, pc \/ wTout, corde\);/.test(sourceMoteur) && /marquerCorde\(/.test(sourceMoteur), 'le programme des sommets applique la même part (écrite au chargement dans chaque sommet)');
  const sansCorde = new M.Corps(sq, regions => { const r = atlas.peau(regions); return r && Object.assign({}, r, { C: null }); });
  const debord = (c, spec, u) => {
    const def = M.definir(spec, corps, C), info = c.poser(M.poseA(def, 0, u)), e = c.monde('humerus.G'), e0 = c.tete[c.i['humerus.G']], regions = ['epaule', 'dos', 'thorax', 'bras'], src = c.peau(regions);
    const axe = info.coudes.G.clone().sub(e), L = axe.length(); axe.multiplyScalar(1 / L);
    const dehors = new M.V3(axe.y, -axe.x, 0); if (dehors.x < 0) dehors.multiplyScalar(-1); dehors.normalize();
    let n = 0, pire = 0;
    c.peauPosee(regions, (x, y, z) => {
      const v = n++; if (v >= src.n) return;
      if (Math.hypot(src.P[v * 3] - e0.x, src.P[v * 3 + 1] - e0.y, src.P[v * 3 + 2] - e0.z) > 0.25) return;
      const dx = x - e.x, dy = y - e.y, dz = z - e.z, t = dx * axe.x + dy * axe.y + dz * axe.z;
      if (t > 0.03 && t < L - 0.02) pire = Math.max(pire, dx * dehors.x + dy * dehors.y + dz * dehors.z);
    });
    return pire;
  };
  // (Depuis que les poids de l'épaule sont repris au chargement — voir reponderer : le grand dorsal suit son attache —,
  // la poche est déjà moindre sans la corde ; bras au-dessus de la tête, la corde en retire encore plusieurs centimètres,
  // et elle n'en ajoute jamais.)
  for (const [spec, u, maxi, gain] of [['developpe epaules barre', 1, 0.11, 0.015], ['traction', 0, 0.14, 0.03], ['developpe epaules barre', 0.6, 0.14, 0]]) {
    const avec = debord(corps, spec, u), sans = debord(sansCorde, spec, u);
    assert.ok(avec < maxi && sans >= avec + gain - 0.002, `${spec} (u=${u}) : la chair déborde du bras de ${(avec * 100).toFixed(1)} cm (${(sans * 100).toFixed(1)} cm sans la corde)`);
  }
  // Bras le long du corps ou à l'horizontale, rien ne change (ou presque) : l'épaule reste ronde.
  for (const [spec, u] of [['developpe epaules barre', 0], ['elevation lat hal', 1], ['curl hal', 0]]) {
    const avec = debord(corps, spec, u), sans = debord(sansCorde, spec, u);
    assert.ok(Math.abs(avec - sans) < 0.006, `${spec} (u=${u}) : ${(avec * 100).toFixed(1)} cm avec, ${(sans * 100).toFixed(1)} cm sans`);
  }

  // Le matériel : un développé couché a ses supports de barre ; au tirage vertical, la pile de poids suit le câble.
  const formesDe = (spec, u) => { const def = M.definir(spec, corps, C); return { def, formes: M.materielDe(def, corps.poser(M.poseA(def, 0, u)), u, C, {}) }; };
  const connues = new Set(['cylindre', 'boite', 'sphere', 'tore', 'arc', 'hexa']);
  const couche = formesDe('developpe barre', 0);
  assert.ok(couche.formes.every(x => connues.has(x.forme)), 'des formes que le moteur sait dessiner');
  assert.ok(couche.formes.some(x => x.forme === 'hexa') === false && formesDe('curl hal', 0).formes.some(x => x.forme === 'hexa'), 'les haltères ont des têtes à pans');
  assert.ok(couche.formes.filter(x => x.forme === 'boite' && x.p[1] > 0.9 && Math.abs(Math.abs(x.p[0]) - 0.53) < 0.01).length >= 4, 'deux montants et leurs crochets derrière la tête');
  const haut = formesDe('tirage', 0), basT = formesDe('tirage', 1);
  const levees = t => t.formes.filter(x => x.leve).map(x => x.p[1]);
  assert.ok(levees(haut).length >= 5 && haut.def.cable0 > 0, 'la pile a des plaques mobiles');
  const dy = levees(basT).map((y, i) => y - levees(haut)[i]);
  assert.ok(dy.every(x => Math.abs(x - dy[0]) < 1e-6) && dy[0] > 0.25, 'barre tirée, la pile est montée de ' + dy[0].toFixed(2) + ' m');
  // Une machine à leviers reçoit son bâti et sa pile.
  assert.ok(formesDe('developpe machine assis', 0.5).formes.some(x => x.leve), 'la machine à développer a sa pile de poids');
});

/* Bras levés : le grand dorsal suit une attache ajoutée au squelette (il glisse autour du flanc vers son insertion au
   lieu de tourner avec l'humérus), la ceinture scapulaire monte et s'avance sans basculer dans les côtes, les ombres
   de contact du repos s'éclaircissent quand la surface se découvre. Mesuré hors navigateur, avec le moteur lui-même :
   l'étirement des triangles du dos et du flanc (au-delà de 2 fois, la surface se déchire), comparé aux poids du
   fichier (ce que dessinait le build 63). */
test('atlas 3D : bras levés, le dos et le flanc ne se déchirent plus (grand dorsal, dentelé, trapèze)', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const M = chargerMouvements(FICHIER_MOUVEMENTS), C = M.TEINTES.clair;
  const avant = process.env.POIDS; process.env.POIDS = '0';
  const fichier = chargerAtlas(FICHIER_ATLAS);
  if (avant == null) delete process.env.POIDS; else process.env.POIDS = avant;
  const atlas = chargerAtlas(FICHIER_ATLAS), E = atlas.E, SQ = E.squelette, n0 = fichier.E.squelette.length;
  // Les attaches : une de chaque côté, après les articulations du fichier, de l'os du thorax vers l'humérus ; et le bout
  // du tendon, la sienne (avec le thorax bras bas, collé à l'humérus bras levé).
  const att = SQ.filter(a => a.virtuel), num = nom => SQ.findIndex(a => a.nom === nom);
  assert.deepEqual(att.map(a => a.nom), ['attache.dorsal.G', 'attache.dorsal.D', 'tendon.dorsal.G', 'tendon.dorsal.D']);
  assert.equal(E.articulationsFichier, n0, 'les articulations du fichier restent les premières');
  assert.equal(SQ.length, n0 + 4);
  assert.ok(att[2].virtuel.tendon && att[2].virtuel.de === num('thorax') && att[2].virtuel.vers === num('humerus.G') && SQ[att[2].jumeau] === att[3], 'le bout du tendon, en miroir à droite');
  assert.ok(att[0].virtuel.de === num('thorax') && att[0].virtuel.vers === num('humerus.G') && att[1].virtuel.vers === num('humerus.D'));
  assert.ok(att[0].virtuel.axe.length === 2 && att[0].virtuel.evase > 0 && att[0].virtuel.evase < 0.36 && att[1].virtuel.axe[0] === -att[0].virtuel.axe[0], 'un axe de glissement mesuré sur le muscle, en miroir à droite');
  assert.equal(SQ[att[0].jumeau], att[1]);
  // Au repos, rien ne bouge : chaque point est à sa place.
  const corps = new M.Corps(SQ, atlas.peau), tout = atlas.points(1); corps.peaux.tout = tout;
  { let i = 0, pire = 0; corps.peauPosee(['tout'], (x, y, z) => { if (i < tout.n) pire = Math.max(pire, Math.hypot(x - tout.P[i * 3], y - tout.P[i * 3 + 1], z - tout.P[i * 3 + 2])); i++; }); assert.ok(pire < 1e-5, 'au repos, la peau des muscles ne bouge pas : ' + pire); }
  // L'étirement le plus fort des triangles de quelques muscles, pour une pose.
  const b = fs.readFileSync(FICHIER_ATLAS), lg = b.readUInt32LE(8), o0 = b.byteOffset + 12 + Math.ceil(lg / 4) * 4 + E.sommets * E.octetsParSommet;
  const I = new Uint16Array(b.buffer.slice(o0, o0 + E.triangles * 6)), NOMS = ['grand_dorsal', 'dentele_anterieur', 'trapeze_inferieur'];
  const etirement = (a, spec, u) => {
    const c = new M.Corps(a.E.squelette, a.peau), t = a.points(1); c.peaux.tout = t;
    const d = M.definir(spec, c, C); c.poser(M.poseA(d, 0, u)); c.appuis = null;
    const P = new Float32Array(t.n * 3); let i = 0;
    c.peauPosee(['tout'], (x, y, z) => { if (i < t.n) { P[i * 3] = x; P[i * 3 + 1] = y; P[i * 3 + 2] = z; } i++; });
    const lon = (A, p, q) => Math.hypot(A[p * 3] - A[q * 3], A[p * 3 + 1] - A[q * 3 + 1], A[p * 3 + 2] - A[q * 3 + 2]), r = {};
    for (const st of a.E.structures) if (NOMS.includes(st.id)) {
      let m = 0;
      for (let k = 0; k < st.nbIndices; k += 3) {
        const v0 = st.sommets + I[st.indices + k], v1 = st.sommets + I[st.indices + k + 1], v2 = st.sommets + I[st.indices + k + 2];
        for (const [p, q] of [[v0, v1], [v1, v2], [v2, v0]]) { const l0 = lon(t.P, p, q); if (l0 > 1e-5) m = Math.max(m, lon(P, p, q) / l0); }
      }
      r[st.id] = m;
    }
    return r;
  };
  for (const [spec, u] of [['developpe epaules barre', 1], ['traction', 0], ['elevation front hal', 1]]) {
    const nv = etirement(atlas, spec, u), an = etirement(fichier, spec, u), dire = r => NOMS.map(k => k + ' ×' + r[k].toFixed(1)).join(', ');
    assert.ok(nv.dentele_anterieur < 6 && nv.trapeze_inferieur < 6 && nv.grand_dorsal < 14 && nv.grand_dorsal < 0.6 * an.grand_dorsal, `${spec} (u=${u}) : ${dire(nv)} (poids du fichier : ${dire(an)})`);
  }
  // La ceinture scapulaire : elle monte et s'avance avec le bras, sans tourner autour de l'axe gauche-droite du thorax
  // (ce roulis faisait rentrer l'omoplate et ses muscles dans les côtes) ; l'épaule reste là où le geste la met.
  for (const [spec, u] of [['tirage serre', 0], ['traction', 0], ['developpe epaules barre', 1], ['elevation front hal', 1], ['elevation shrug barre', 1]]) {
    const d = M.definir(spec, corps, C), info = corps.poser(M.poseA(d, 0, u));
    for (const x of ['.G', '.D']) {
      const r = corps.qw[corps.i.thorax].clone().invert().multiply(corps.qw[corps.i['clavicule' + x]]);
      const roulis = 2 * Math.atan2(Math.abs(r.x), Math.abs(r.w)) * 180 / Math.PI;
      assert.ok(roulis < 5, `${spec} (u=${u}) : la ceinture ${x} roule de ${roulis.toFixed(1)}°`);
    }
    for (const k of ['G', 'D']) { const b0 = d.a && d.a.bras ? null : null; void b0; assert.ok(info.epaules[k] && Number.isFinite(info.epaules[k].y)); }
  }
  // Les ombres de contact du repos : là où le bras couvrait le flanc, la surface s'éclaircit ; rien ne fonce, les os ne changent pas.
  const vm = require('vm'), ctx = { window: {}, Math, Float32Array, Uint8Array, Uint16Array, Uint32Array, Int32Array, DataView, JSON, Object, Array, Infinity, console, Map };
  vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas3d.js'), 'utf8'), ctx);
  const A = ctx.window.AnqaAtlas;
  assert.equal(typeof A.reponderer, 'function'); assert.equal(typeof A.eclaircirContacts, 'function');
  const E2 = JSON.parse(b.subarray(12, 12 + lg).toString('utf8')), pas = E2.octetsParSommet, deb = 12 + Math.ceil(lg / 4) * 4;
  const u8 = new Uint8Array(b.subarray(deb, deb + E2.sommets * pas)), avantO = new Uint8Array(E2.sommets);
  for (let v = 0; v < E2.sommets; v++) avantO[v] = u8[v * pas + 6];
  const os = (v, o) => u8[o + 10] === E2.os.pair || u8[o + 10] === E2.os.impair;
  A.eclaircirContacts(u8, pas, E2, os);
  let fonce = 0, osTouche = 0, flanc = 0, flanc0 = 0, nf = 0;
  const dentele = E2.structures.find(st => st.id === 'dentele_anterieur');
  for (let v = 0; v < E2.sommets; v++) { const o = v * pas; if (u8[o + 6] < avantO[v]) fonce++; if (os(v, o) && u8[o + 6] !== avantO[v]) osTouche++; }
  for (let v = dentele.sommets; v < dentele.sommets + dentele.nbSommets; v++) { flanc += u8[v * pas + 6]; flanc0 += avantO[v]; nf++; }
  assert.ok(fonce === 0 && osTouche === 0, `rien ne fonce (${fonce}), les os ne changent pas (${osTouche})`);
  assert.ok(flanc / nf > flanc0 / nf + 8, `le flanc sous le bras s'éclaircit : ${(flanc0 / nf).toFixed(0)} → ${(flanc / nf).toFixed(0)}`);
});

test('atlas 3D : bras écartés, le bas du grand dorsal reste contre les côtes (plus d\'ailes sous les bras)', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const M = chargerMouvements(FICHIER_MOUVEMENTS), C = M.TEINTES.clair, atlas = chargerAtlas(FICHIER_ATLAS), E = atlas.E, SQ = E.squelette;
  const t = atlas.points(1), A = SQ.find(a => a.nom === 'attache.dorsal.G'), jTh = SQ.findIndex(a => a.nom === 'thorax'), ax = A.virtuel.axe, yI = A.centre[1];
  // Le grand dorsal du côté gauche, à 14 cm ou plus sous son insertion : l'arrière et le côté (pas le bord avant, posé
  // sur le dentelé antérieur qui pivote avec l'omoplate).
  const bas = [];
  for (const st of E.structures) if (st.id === 'grand_dorsal') for (let v = st.sommets; v < st.sommets + st.nbSommets; v++) {
    if (t.P[v * 3] > 0.005 && yI - t.P[v * 3 + 1] >= 0.14 && t.P[v * 3 + 2] <= ax[1]) bas.push(v);
  }
  assert.ok(bas.length > 500, 'le bas du grand dorsal : ' + bas.length + ' sommets');
  // De combien il s'éloigne de l'axe de son glissement, dans le repère du thorax. Monter le long d'un tronc qui s'élargit
  // vers l'aisselle l'en écarte un peu (l'évasement) ; suivre l'insertion, qui s'écarte avec le bras, l'en décollait de
  // 3,6 à 5 cm : le dos gonflait en ailes sous les bras.
  for (const [spec, u] of [['tirage', 0.3], ['tirage', 0.6], ['traction', 0.5], ['elevation laterale hal', 1]]) {
    const c = new M.Corps(SQ, atlas.peau); c.peaux.tout = t;
    const d = M.definir(spec, c, C); c.poser(M.poseA(d, 0, u)); c.appuis = null;
    const P = new Float32Array(t.n * 3); let i = 0;
    c.peauPosee(['tout'], (x, y, z) => { if (i < t.n) { P[i * 3] = x; P[i * 3 + 1] = y; P[i * 3 + 2] = z; } i++; }, true);
    const qi = c.qw[jTh].clone().invert(); let pire = 0;
    for (const v of bas) {
      const p = c.pw[jTh].clone().set(P[v * 3], P[v * 3 + 1], P[v * 3 + 2]).sub(c.pw[jTh]).applyQuaternion(qi).add(c.tete[jTh]);
      pire = Math.max(pire, Math.hypot(p.x - ax[0], p.z - ax[1]) - Math.hypot(t.P[v * 3] - ax[0], t.P[v * 3 + 2] - ax[1]));
    }
    assert.ok(pire < 0.026, `${spec} (u=${u}) : le bas du grand dorsal s'écarte des côtes de ${(pire * 100).toFixed(1)} cm`);
  }
});

/* Bras bas — barre tenue devant (abduction de la hanche à la poulie), soulevé de terre, curl — le haut du grand dorsal
   restait accroché au bras : il partait avec l'insertion et passait du dos au bras en pont, la peau avec lui (vu dans
   l'appli). L'attache ne suit plus l'insertion qu'à mesure que le bras se lève : bras bas, le haut du muscle bouge avec
   le thorax ; bras levé (tractions, tirage vertical), il suit toujours son attache. */
test('atlas 3D : bras bas, le grand dorsal reste sur le dos (plus de pont jusqu\'au bras) ; bras levé, il suit son attache', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const M = chargerMouvements(FICHIER_MOUVEMENTS), C = M.TEINTES.clair, atlas = chargerAtlas(FICHIER_ATLAS), E = atlas.E, SQ = E.squelette;
  const t = atlas.points(1), I = SQ.find(a => a.nom === 'attache.dorsal.G').centre, jTh = SQ.findIndex(a => a.nom === 'thorax');
  // Le haut du grand dorsal gauche : à moins de 14 cm de son insertion.
  const haut = [];
  for (const st of E.structures) if (st.id === 'grand_dorsal') for (let v = st.sommets; v < st.sommets + st.nbSommets; v++) {
    if (t.P[v * 3] > 0.005 && Math.hypot(t.P[v * 3] - I[0], t.P[v * 3 + 1] - I[1], t.P[v * 3 + 2] - I[2]) < 0.14) haut.push(v);
  }
  assert.ok(haut.length > 500, 'le haut du grand dorsal : ' + haut.length + ' sommets');
  // De combien il quitte le thorax : sa place posée, comparée à celle que le thorax seul lui donnerait (9 sur 10).
  const quitte = (spec, u) => {
    const c = new M.Corps(SQ, atlas.peau); c.peaux.tout = t;
    const d = M.definir(spec, c, C); c.poser(M.poseA(d, 0, u)); c.appuis = null;
    const P = new Float32Array(t.n * 3); let i = 0;
    c.peauPosee(['tout'], (x, y, z) => { if (i < t.n) { P[i * 3] = x; P[i * 3 + 1] = y; P[i * 3 + 2] = z; } i++; }, true);
    const l = haut.map(v => { const r = c.pw[jTh].clone().set(t.P[v * 3], t.P[v * 3 + 1], t.P[v * 3 + 2]).sub(c.tete[jTh]).applyQuaternion(c.qw[jTh]).add(c.pw[jTh]); return Math.hypot(P[v * 3] - r.x, P[v * 3 + 1] - r.y, P[v * 3 + 2] - r.z); }).sort((a, b) => a - b);
    return l[Math.floor(0.9 * (l.length - 1))];
  };
  // (Avant : 8,8 cm à l'abduction de la hanche, 6,6 cm au soulevé de terre, 1,5 cm au curl.)
  for (const [spec, u] of [['hanche poulie', 0.5], ['souleve de terre', 0.5], ['curl hal', 0.5]]) {
    const q = quitte(spec, u);
    assert.ok(q < 0.01, `${spec} (u=${u}) : le haut du grand dorsal quitte le thorax de ${(q * 100).toFixed(1)} cm (bras bas, il reste sur le dos)`);
  }
  for (const [spec, u] of [['traction', 0], ['tirage', 0]]) {
    const q = quitte(spec, u);
    assert.ok(q > 0.15, `${spec} (u=${u}) : le haut du grand dorsal ne suit le bras que de ${(q * 100).toFixed(1)} cm (bras levé, il suit son attache)`);
  }
});

/* Bras écarté, la peau fine se tend du bras au flanc par-dessus le creux de l'aisselle : très étirée, loin des muscles,
   elle restait opaque et cachait le haut du grand dorsal sous une membrane grise. Elle laisse maintenant voir les
   muscles derrière elle. Vérifié sur l'image de la fiche du tirage vertical, à mi-tirage, sous l'aisselle gauche. */
test('atlas 3D : bras écartés, la peau tendue sous l\'aisselle laisse voir le grand dorsal (plus de voile gris)', async () => {
  const nav = await lancerNavigateur(['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']);
  try {
    const { page, erreurs, ctx } = await ouvrirAppli(nav, { https: true });
    await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // règle hors bêta : sans les vidéos SmartWorkout, avec les mouvements 3D
    if (!await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'))) { await ctx.close(); return; }   // pas de rendu 3D ici
    await page.evaluate(() => afficherFicheExerciceBiblio('sw-tirage-vertical-a-la-poulie'));
    await page.waitForFunction(() => ficheMouvement && document.querySelector('#fiche-exo-3d canvas'), null, { timeout: 120000 });
    // Le corps à mi-tirage, vu comme dans la fiche (de derrière, à gauche) ; le point regardé est sous l'aisselle
    // gauche, là où la peau se tend du bras au flanc. Le grand dorsal y est rose (muscle principal), le voile gris.
    const px = await page.evaluate(() => new Promise(fin => {
      if (ficheMouvement.voulu) basculerLectureFiche();
      const at = ficheMouvement.apercu.atlas, anim = AnqaMouvements.creerAnimation(at, { spec: AnqaMouvements.specDe('sw-tirage-vertical-a-la-poulie') }, {});
      const e = anim.rendre(0, 0.5).epaules.G, avant = at.surImage;
      at.placer({ az: 150, el: 8, cible: [e.x, e.y - 0.1, e.z], dist: 0.75 });
      at.surImage = cam => {
        if (avant) avant(cam);
        const toile = at.toile, c = document.createElement('canvas'); c.width = toile.width; c.height = toile.height;
        const x = c.getContext('2d'); x.drawImage(toile, 0, 0);
        const k = toile.width / toile.clientWidth, p = at.projeter([e.x + 0.06, e.y - 0.13, e.z]);
        const d = x.getImageData(Math.round(p.x * k) - 4, Math.round(p.y * k) - 4, 9, 9).data, m = [0, 0, 0, 0];
        for (let i = 0; i < d.length; i += 4) for (let q = 0; q < 4; q++) m[q] += d[i + q] / 81;
        at.surImage = avant; anim.quitter();
        fin(m.map(Math.round));
      };
      at.redessiner();
    }));
    const vif = Math.max(px[0], px[1], px[2]) - Math.min(px[0], px[1], px[2]);
    assert.equal(px[3], 255, 'le point est sur le corps');
    assert.ok(vif > 80, `sous l'aisselle, le grand dorsal se voit sous la peau (vivacité ${vif} : ${px})`);
    assert.deepEqual(erreurs, []);
  } finally { await nav.close(); }
});

/* La préparation écrite d'avance dans atlas.bin (outils/atlas/preparer-modele.mjs) est exactement ce que le moteur
   calculerait au chargement : sinon, elle est à refaire (après une retouche de eclaircirContacts, reponderer ou
   etoffer). Le moteur l'applique pour la carrure prévue ; pour une autre, il calcule. */
test('atlas 3D : la préparation écrite dans le modèle est celle que le moteur calculerait', () => {
  const vm = require('vm'), ctx = { window: {}, Math, Float32Array, Uint8Array, Uint16Array, Uint32Array, Int32Array, DataView, JSON, Object, Array, Infinity, console, Map, WeakMap };
  vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas3d.js'), 'utf8'), ctx);
  const A = ctx.window.AnqaAtlas, b = fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas.bin')), lg = b.readUInt32LE(8);
  const tampon = b.buffer.slice(b.byteOffset, b.byteOffset + b.length), entete = () => JSON.parse(b.subarray(12, 12 + lg).toString('utf8'));
  const E0 = entete(), P = E0.preparation, pas = E0.octetsParSommet, debut = 12 + lg;
  assert.ok(P && P.version === A.PREPARATION_VERSION && P.carrure === 1, 'le modèle porte sa préparation, à la version du moteur');
  assert.equal(P.debut % 4, 0); assert.equal(P.debut + P.octets, b.length, 'le bloc est à la fin du fichier');
  assert.ok(P.debut >= debut + E0.sommets * pas + E0.triangles * 6, 'après les triangles');
  // Les deux chemins, sur le corps étoffé : appliquer le bloc, ou calculer.
  const prepare = appliquer => {
    const E = entete(); let s = new Uint8Array(b.subarray(debut, debut + E.sommets * pas));
    const os = (v, o) => s[o + 10] === E.os.pair || s[o + 10] === E.os.impair;
    const r = A.etoffer(s, pas, E.boite, E.squelette, 1, os); s = r.sommets; E.boite = r.boite;
    if (appliquer) assert.equal(A.appliquerPreparation(s, pas, E, tampon), true);
    else { A.eclaircirContacts(s, pas, E, os); A.reponderer(s, pas, E, new Uint16Array(tampon, debut + E.sommets * pas, E.triangles * 3), os); }
    return { s, E };
  };
  const x = prepare(true), y = prepare(false);
  let diff = 0; for (let i = 0; i < x.s.length; i++) if (x.s[i] !== y.s[i]) diff++;
  assert.equal(diff, 0, 'le bloc redonne octet pour octet le calcul du moteur (sinon : node outils/atlas/preparer-modele.mjs)');
  assert.deepEqual(JSON.parse(JSON.stringify(x.E.squelette)), JSON.parse(JSON.stringify(y.E.squelette)), 'les mêmes attaches');
  assert.equal(x.E.articulationsFichier, y.E.articulationsFichier);
  // Une seconde application est refusée (les attaches sont déjà là) ; les sommets et triangles du fichier sont ceux d'origine.
  assert.equal(A.appliquerPreparation(x.s, pas, x.E, tampon), false);
  assert.ok(b.length - P.octets < 3700000 && P.octets < 400000, 'le bloc reste petit : ' + P.octets + ' octets');
});

/* Le pupitre (curl, extension des triceps à la machine) : le coussin sous le haut des bras, sans entrer dans la
   poitrine ; le bras de la machine tourne autour du coude, son palier en dehors du bras, son bâti sur les côtés. Le
   crible des traversées n'y trouve rien. */
test('atlas 3D : pupitre et machines à bras — ni coussin dans la poitrine, ni bâti dans les bras', async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const { preparerCrible, releverSpec, bilanSpec } = await import(pathToFileURL(path.join(dossier, 'traversees.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), C = M.TEINTES.clair;
  const corps = new M.Corps(atlas.E.squelette, atlas.peau), K = preparerCrible(atlas, corps);
  for (const spec of ['curl barre pupitre', 'curl hal pupitre uni', 'curl machine pupitre', 'triceps machine']) {
    const r = releverSpec(M, corps, C, K, spec);
    assert.ok(!r.erreur, spec + ' : ' + r.erreur);
    const fautes = bilanSpec(r.releve);
    assert.equal(fautes.length, 0, spec + ' : ' + fautes.map(f => f.e.forme + ' ' + f.e.classe + ' ' + (f.j.exces * 100).toFixed(1) + ' cm').join(' ; '));
    // Le bras de la machine tourne autour du coude : l'axe de son palier passe par le coude, du début à la fin du
    // mouvement, et le palier est en dehors du bras.
    if (/machine/.test(spec)) {
      const d = M.definir(spec, corps, C), cotes = Object.keys(d.paliers || {});
      assert.ok(cotes.length >= 1, spec + ' : la machine a ses bras');
      for (const u of [0, 0.5, 1]) {
        const info = corps.poser(M.poseA(d, 0, u));
        for (const k of cotes) {
          const { pivot, axe } = d.paliers[k], co = info.coudes[k], v = co.clone().sub(pivot), t = v.dot(axe), hors = Math.sqrt(Math.max(0, v.lengthSq() - t * t));
          assert.ok(hors < 0.01, `${spec} (u=${u}) : le coude ${k} est à ${(hors * 100).toFixed(1)} cm de l'axe du bras de la machine`);
          assert.ok(Math.abs(pivot.x) > Math.abs(co.x) + 0.08, `${spec} : le palier ${k} est en dehors du coude`);
        }
      }
    }
  }
});

/* Au fond d'un squat, l'arrière de la cuisse pendait de 5 à 6,5 cm sous la cuisse, juste au-dessus du genou (vu sur
   iPhone, build 69) : les poids du fichier laissaient au bassin un quart à un tiers du milieu des ischio-jambiers, du
   gracile et du grand adducteur, et la règle de la hanche (par la corde) tirait cette chair vers sa place au repos.
   Le moteur ne laisse plus le bassin tenir la cuisse qu'à moins de ~20 cm de la hanche (reponderer). */
// Squat, presse à cuisses, fente, rameur : avant la règle, la cuisse gonflait de 4,7 à 5,8 cm ; après, 2,4 au plus.
const SPECS_CUISSE_PLIEE = ['squat barre', 'jambes presse', 'fente avant hal', 'cardio rameur'];
test("atlas 3D : au fond du squat, l'arrière de la cuisse ne pend plus sous la cuisse (le bassin ne tient la cuisse que près de la hanche)", async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const { preparer, releverSpec } = await import(pathToFileURL(path.join(dossier, 'deformations.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), C = M.TEINTES.clair;
  const corps = new M.Corps(atlas.E.squelette, atlas.peau), K = preparer(atlas, corps);
  for (const spec of SPECS_CUISSE_PLIEE) {
    const r = releverSpec(M, corps, C, K, spec);
    assert.ok(!r.erreur, spec + ' : ' + r.erreur);
    for (const cote of ['G', 'D']) {
      const c = r.bilan['cuisse ' + cote] || {}, b = r.bilan['bassin ' + cote] || {};
      // La chair de la cuisse et du bassin ne s'écarte plus de l'os de plus de 3,5 cm (avant : jusqu'à 5,8 cm).
      assert.ok(!(c.gonfle >= 0.035), `${spec} : la cuisse ${cote} gonfle de ${(c.gonfle * 100).toFixed(1)} cm (${c.gonfleMuscle}, u=${c.gonfleU})`);
      assert.ok(!(b.gonfle >= 0.035), `${spec} : le bassin ${cote} gonfle de ${(b.gonfle * 100).toFixed(1)} cm (${b.gonfleMuscle}, u=${b.gonfleU})`);
    }
  }
  // Les poids eux-mêmes : au milieu de la cuisse, plus rien du bassin ; tout près de la hanche, il en garde.
  const E = atlas.E, jBa = E.squelette.findIndex(a => a.nom === 'bassin'), jFe = E.squelette.findIndex(a => a.nom === 'femur.G'), jTi = E.squelette.findIndex(a => a.nom === 'tibia.G');
  const h = E.squelette[jFe].centre, g = E.squelette[jTi].centre, ax = [g[0] - h[0], g[1] - h[1], g[2] - h[2]], l2 = ax[0] * ax[0] + ax[1] * ax[1] + ax[2] * ax[2];
  const pts = atlas.points(1);
  let milieu = 0, haut = 0;
  for (let v = 0; v < pts.n; v++) {
    const st = E.structures[pts.structure[v]]; if (!st || st.region !== 'cuisse') continue;
    const t = ((pts.P[v * 3] - h[0]) * ax[0] + (pts.P[v * 3 + 1] - h[1]) * ax[1] + (pts.P[v * 3 + 2] - h[2]) * ax[2]) / l2;
    let wb = 0; for (let k = 0; k < 4; k++) if (pts.J[v * 4 + k] === jBa) wb += pts.W[v * 4 + k];
    if (t > 0.5 && wb > 0.01) milieu++;
    if (t < 0.15 && wb > 0.2) haut++;
  }
  assert.equal(milieu, 0, 'au-delà de la moitié du fémur, la cuisse ne suit plus le bassin');
  assert.ok(haut > 100, 'près de la hanche, le bassin tient encore la cuisse (' + haut + ' points)');
});

// La main sur la barre : le calcul de la prise (Corps.prise) mesuré sur la vraie peau des mains (atlas-peau.bin), posée
// comme le moteur la pose (quatre os par sommet), avant que le moteur ne l'écrase à la surface de la barre (tenus).
const SPECS_PRISE = ['developpe barre', 'souleve de terre barre', 'curl barre', 'traction'];
test("atlas 3D : la main se referme sur la barre — chaque phalange et le pouce posés contre elle, rien ne la traverse ; à plat, les doigts posés au sol", async () => {
  const { pathToFileURL } = require('url'), dossier = path.join(RACINE, 'outils', 'atlas', 'mouvements');
  const { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } = await import(pathToFileURL(path.join(dossier, 'silhouettes.mjs')).href);
  const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS), C = M.TEINTES.clair, V = M.V3;
  const corps = new M.Corps(atlas.E.squelette, atlas.peau), SQ = atlas.E.squelette, nb = SQ.length;
  const brut = fs.readFileSync(path.join(RACINE, 'assets', 'atlas', 'atlas-peau.bin')), lg = brut.readUInt32LE(8), EP = JSON.parse(brut.slice(12, 12 + lg).toString());
  const zones = [EP.zones.indexOf('main'), EP.zones.indexOf('ongle')], jReel = j => (j < nb ? j : EP.intermediaires[j - nb].de);
  const peau = [];
  for (let v = 0; v < EP.reste.sommets; v++) {
    const o = 12 + lg + EP.reste.debut + v * EP.reste.octetsParSommet; if (!zones.includes(brut[o + 10])) continue;
    const js = [0, 1, 2, 3].map(k => jReel(brut[o + 12 + k])), ws = [0, 1, 2, 3].map(k => brut[o + 16 + k] / 255), s = ws.reduce((a, b) => a + b, 0) || 1;
    let km = 0; for (let k = 1; k < 4; k++) if (ws[k] > ws[km]) km = k;
    peau.push({ p: [0, 1, 2].map(k => EP.boite.min[k] + brut.readUInt16LE(o + k * 2) / 65535 * EP.boite.etendue[k]), js, ws: ws.map(w => w / s), os: SQ[js[km]].nom });
  }
  for (const spec of SPECS_PRISE) for (const u of [0, 1]) {
    const info = corps.poser(M.poseA(M.definir(spec, corps, C), 0, u));
    assert.equal(info.tenus.length, 2, spec + ' : les deux mains serrent la barre');
    for (const cote of ['G', 'D']) {
      const t = info.tenus.find(x => x.c.distanceTo(info.prises[cote]) < 1e-9), ecart = {}, droite = cote === 'D';
      // L'écart de chaque os de la main à la surface de la barre (m ; négatif : la peau entre dans la barre). Le fichier
      // ne garde que la main gauche : la droite en est le miroir, posée par les os jumeaux (comme dans le moteur).
      for (const s of peau) {
        if (!s.os.endsWith('.G')) continue;
        const q = new V(), p = new V(droite ? -s.p[0] : s.p[0], s.p[1], s.p[2]);
        for (let k = 0; k < 4; k++) if (s.ws[k]) { const j = droite && SQ[s.js[k]].jumeau >= 0 ? SQ[s.js[k]].jumeau : s.js[k]; q.add(p.clone().sub(corps.tete[j]).applyQuaternion(corps.qw[j]).add(corps.pw[j]).multiplyScalar(s.ws[k])); }
        const w = q.sub(t.c), e = w.sub(t.a.clone().multiplyScalar(w.dot(t.a))).length() - t.r, n = s.os.slice(0, -2);
        if (!(ecart[n] <= e)) ecart[n] = e;
      }
      const mm = x => (x * 1000).toFixed(1) + ' mm', ou = `${spec} (u=${u}), main ${cote}`;
      // Les quatre doigts s'enroulent : chaque phalange touche la barre, la pulpe serrée dessus de 6,5 mm au plus.
      for (let f = 2; f <= 5; f++) for (let j = 1; j <= 3; j++) {
        const e = ecart[`doigt${f}-${j}`];
        assert.ok(e > -0.0065 && e < 0.003, `${ou} : phalange ${j} du doigt ${f} à ${mm(e)} de la barre`);
      }
      // Le pouce en fait le tour par l'autre côté : sa dernière phalange est contre la barre.
      assert.ok(ecart['doigt1-3'] > -0.0065 && ecart['doigt1-3'] < 0.004, `${ou} : le bout du pouce est à ${mm(ecart['doigt1-3'])} de la barre`);
      // Rien n'y entre de plus d'un centimètre (au plus profond : la peau entre le pouce et l'index, à moitié portée
      // par le pouce) ; le moteur la pose ensuite à la surface de la barre. Avant : la barre passait 11 mm dans la paume
      // et 6 à 13 mm dans les premières phalanges.
      const pire = Math.min(...Object.values(ecart));
      assert.ok(pire > -0.011, `${ou} : la peau de la main entre de ${mm(-pire)} dans la barre`);
    }
  }
  // Main à plat au sol (pompes) : les doigts sont posés à la hauteur de la paume (avant : 16 à 25 mm sous le sol).
  for (const u of [0, 1]) {
    corps.poser(M.poseA(M.definir('pompe', corps, C), 0, u));
    const bas = {};
    for (const s of peau) {
      if (!s.os.endsWith('.G')) continue;
      const q = new V();
      for (let k = 0; k < 4; k++) if (s.ws[k]) { const j = s.js[k]; q.add(new V(...s.p).sub(corps.tete[j]).applyQuaternion(corps.qw[j]).add(corps.pw[j]).multiplyScalar(s.ws[k])); }
      const g = s.os.replace(/-\d\.G$/, '').replace('.G', '');
      if (!(bas[g] <= q.y)) bas[g] = q.y;
    }
    for (let f = 1; f <= 5; f++) assert.ok(bas['doigt' + f] > bas.main - 0.008, `pompe (u=${u}) : le doigt ${f} descend ${((bas.main - bas['doigt' + f]) * 1000).toFixed(0)} mm sous la paume`);
  }
  // L'animation passe au moteur ce que serrent les mains, à chaque image ; plus rien en quittant l'exercice.
  const appels = [];
  const moteur = { squelette: atlas.E.squelette, peau: atlas.peau, poser() {}, objets() {}, ombre() {}, appuis() {}, animer() {}, cadrerBoite() {}, tenus(l) { appels.push(l); } };
  const anim = M.creerAnimation(moteur, { spec: 'developpe barre' }), info = anim.rendre(0, 0.5), dernier = appels[appels.length - 1];
  assert.equal(dernier.length, 2);
  for (const k of ['G', 'D']) assert.ok(dernier.some(x => x.c.distanceTo(info.prises[k]) < 1e-9 && Math.abs(x.r - 0.0145) < 1e-9 && Math.abs(x.a.dot(info.axes[k])) > 0.999), 'la main ' + k + ' serre la barre');
  anim.quitter();
  assert.equal(appels[appels.length - 1], null);
});

test('atlas 3D : sans WebGL 2, aucun accès ; avec, la fenêtre s\'ouvre, anime un exercice et libère tout à la fermeture', async () => {
  // Sans WebGL 2 : pas de bouton, et l'ouverture forcée prévient sans rien casser.
  await avecAppli({}, async ({ page, dialogues }) => {
  await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // mouvements 3D rallumés pour ce test (coupés dans l'appli pour l'instant)
    const r = await page.evaluate(async () => {
      const sauve = window.WebGL2RenderingContext; window.WebGL2RenderingContext = undefined;
      const bouton = boutonAtlasHTML('semaine', null, '3D');
      await ouvrirAtlas('semaine');
      const ouverte = document.getElementById('atlas-modal').classList.contains('show');
      window.WebGL2RenderingContext = sauve;
      return { bouton, ouverte, avec: /ouvrirAtlas\(&quot;exercice&quot;, \{ exercice: &quot;e1&quot; \}\)/.test(boutonAtlasHTML('exercice', 'e1', 'Voir')) };
    });
    assert.equal(r.bouton, '');
    assert.equal(r.ouverte, false);
    assert.ok(r.avec);
    assert.ok(dialogues.some(d => /atlas en 3D demande un appareil plus récent/.test(d)));
  });
  // Avec WebGL 2 (rendu logiciel) : l'appli servie comme sur le site, l'atlas chargé à la demande.
  const nav = await lancerNavigateur(['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']);
  try {
    const { page, erreurs, ctx } = await ouvrirAppli(nav, { https: true });
    await page.evaluate(() => { VIDEOS_SW_BETA = false; MOUVEMENTS_3D = true; ATLAS_3D = true; });   // mouvements 3D rallumés pour ce test (coupés dans l'appli pour l'instant)
    const webgl = await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'));
    if (!webgl) { await ctx.close(); return; }   // pas de rendu 3D dans ce navigateur de test : rien à vérifier de plus
    await page.evaluate(HISTORIQUE_ATLAS);
    // La cuisse doit être au repos cette semaine, quel que soit le jour : la semaine commence le lundi, et du vendredi au
    // dimanche la séance de jambes d'il y a 4 jours y tombait (la carte colorait alors la cuisse). Elle en est retirée.
    await page.evaluate(() => { const lundi = lundiDeLaSemaine(todayStr()); musculationHistorique = musculationHistorique.filter(h => !(h.date >= lundi && h.exercices.some(e => e.exerciceId === 'e265' || e.exerciceId === 'e29'))); });
    const pret = () => page.waitForFunction(() => atlasMonte && atlasMonte.atlas.mesures().images > 1, null, { timeout: 120000 });
    await page.evaluate(() => { ouvrirAtlas('semaine'); });
    await pret();
    const a = await page.evaluate(() => ({ scripts: [...document.scripts].map(s => s.getAttribute('src')).filter(s => s && s.startsWith('assets/atlas/')), modes: [...document.querySelectorAll('.atlas-modes button')].map(b => b.textContent),
      actif: document.querySelector('.atlas-modes button[aria-pressed="true"]').textContent, structures: atlasMonte.atlas.structures.length, appels: atlasMonte.atlas.mesures().appelsDeDessin, peau: [atlasMonte.atlas.aPeau, atlasMonte.etat().peau],
      legende: document.querySelectorAll('.atlas-legende span').length, lecture: document.querySelector('.atlas-barre .atlas-rond[aria-label*="mouvement"]').hidden }));
    assert.deepEqual(a.scripts, ['assets/atlas/atlas3d.js'], 'les mouvements ne se chargent que pour un exercice');
    assert.deepEqual(a.modes, ['Semaine', 'Dernière séance', 'Fréquence', 'Progression', 'Équilibre', 'Anatomie']);
    assert.equal(a.actif, 'Semaine');
    // Tout le corps en 5 appels de dessin (sol, muscles et voiles des deux côtés), 5 de plus pour la peau (de chaque
    // côté la tête, la main et le pied, puis le film du corps ; et les cheveux).
    assert.ok(a.structures > 170 && a.appels <= 10 && a.legende === 5 && a.lecture, JSON.stringify([a.structures, a.appels, a.legende, a.lecture]));
    // Chaque image ne soumet à la carte graphique que ce qui se voit : le modèle une fois par côté, les seuls triangles
    // du voile (et non tout le modèle une seconde fois), et la peau une seule fois. Le décompte attendu est refait ici
    // d'après les fichiers.
    const soumis = await page.evaluate(() => { const m = atlasMonte.atlas.mesures(); return [m.trianglesSoumis, m.triangles]; });
    const modele = enteteAtlas(), ep = peauAtlas().H;
    const voiles = modele.structures.filter(x => x.type === 'aponevrose').reduce((t, x) => t + x.nbIndices / 3, 0);
    assert.ok(voiles > 0 && ep.corps.triangles > 30000 && ep.reste.trianglesPairs > 5000, [voiles, ep.corps.triangles, ep.reste.trianglesPairs].join(', '));
    assert.deepEqual(soumis, [2 * modele.triangles + 2 * voiles + 2 * (ep.reste.trianglesPairs + ep.corps.triangles) + ep.reste.trianglesImpairs, modele.triangles]);
    assert.deepEqual(a.peau, [true, 1], 'sur une carte, le corps est sous sa peau');
    // Cette peau a la teinte du corps (un gris entre celui des muscles au repos et celui des tendons, sans rien de la
    // chair) ; en mode « Anatomie », aux couleurs naturelles, elle garde sa teinte naturelle. Vérifié sur les réglages
    // du moteur, puis sur l'image elle-même : la couleur du nez, vu de près.
    const nez = () => page.evaluate(() => new Promise(fin => {
      const at = atlasMonte.atlas, toile = at.toile, avant = at.surImage;
      at.placer({ az: 0, el: 0, cible: at.structures.find(s => s.id === 'nasal').centre, dist: 0.9 });
      at.surImage = cam => {
        if (avant) avant(cam);
        const c = document.createElement('canvas'); c.width = toile.width; c.height = toile.height;
        const x = c.getContext('2d'); x.drawImage(toile, 0, 0);
        const d = x.getImageData(Math.round(toile.width / 2) - 4, Math.round(toile.height / 2) - 4, 9, 9).data, m = [0, 0, 0];
        for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) m[k] += d[i + k] / 81;
        at.surImage = avant;
        fin({ px: m.map(Math.round), apparence: at.apparence(), neutres: neutresAtlas() });
      };
      at.redessiner();
    }));
    const surCarte = await nez();
    assert.deepEqual([surCarte.apparence.chair, surCarte.apparence.teint], [0, surCarte.neutres.peau], 'sur une carte, la peau prend la teinte du corps');
    assert.ok(/^#[0-9a-f]{6}$/.test(surCarte.neutres.peau) && surCarte.neutres.peau !== surCarte.neutres.muscle, 'une teinte de peau entre les muscles et les tendons : ' + surCarte.neutres.peau);
    assert.ok(Math.max(...surCarte.px) - Math.min(...surCarte.px) < 26 && Math.min(...surCarte.px) > 40, 'le visage est gris comme le corps : ' + surCarte.px);
    await page.evaluate(() => atlasMonte.choisirMode('anatomie'));
    const naturelle = await nez();
    assert.equal(naturelle.apparence.chair, 1, 'en mode Anatomie, la peau est vivante');
    assert.ok(naturelle.px[0] - naturelle.px[2] > 35, 'en mode Anatomie, le visage a une teinte de chair : ' + naturelle.px);
    await page.evaluate(() => { atlasMonte.choisirMode('semaine'); atlasMonte.atlas.reinitialiser(0); });
    assert.equal(await page.evaluate(() => atlasMonte.atlas.apparence().chair), 0);
    // La peau du corps est un film fin : le muscle se voit au travers. Sur l'image, au milieu du grand pectoral
    // (travaillé aujourd'hui : la carte le colore) puis de la cuisse (au repos cette semaine : gris), avec la peau puis
    // sans elle. Le point est toujours plein (la silhouette est celle de la peau, jamais un fond vu au travers).
    const point = (id, peau) => page.evaluate(([id, peau]) => new Promise(fin => {
      const at = atlasMonte.atlas, toile = at.toile, avant = at.surImage;
      at.niveauPeau(peau); at.placer({ az: 0, el: 0, cible: at.structures.find(s => s.id === id).centre, dist: 0.9 });
      at.surImage = cam => {
        if (avant) avant(cam);
        const c = document.createElement('canvas'); c.width = toile.width; c.height = toile.height;
        const x = c.getContext('2d'); x.drawImage(toile, 0, 0);
        const d = x.getImageData(Math.round(toile.width / 2) - 4, Math.round(toile.height / 2) - 4, 9, 9).data, m = [0, 0, 0, 0];
        for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 4; k++) m[k] += d[i + k] / 81;
        at.surImage = avant;
        fin(m.map(Math.round));
      };
      at.redessiner();
    }), [id, peau]);
    const vif = px => Math.max(px[0], px[1], px[2]) - Math.min(px[0], px[1], px[2]);
    const pecNu = await point('pectoral_sternal', 0), pecPeau = await point('pectoral_sternal', 1), cuisseNue = await point('vaste_lateral', 0), cuissePeau = await point('vaste_lateral', 1);
    assert.deepEqual([pecNu[3], pecPeau[3], cuisseNue[3], cuissePeau[3]], [255, 255, 255, 255], 'le corps est plein, avec ou sans peau');
    assert.ok(vif(pecNu) > 40, 'sans peau, le pectoral porte la couleur de la carte : ' + pecNu);
    assert.ok(vif(pecPeau) > 0.55 * vif(pecNu) && vif(pecPeau) < 0.97 * vif(pecNu), `sous la peau, la couleur du pectoral se voit, un peu adoucie : ${pecPeau} (sans peau : ${pecNu})`);
    assert.ok(vif(cuissePeau) < 26 && vif(cuisseNue) < 26, 'la cuisse, au repos, reste grise : ' + cuissePeau);
    assert.ok(Math.abs(cuissePeau[0] - cuisseNue[0]) + Math.abs(cuissePeau[1] - cuisseNue[1]) + Math.abs(cuissePeau[2] - cuisseNue[2]) > 6, `la peau change bien l'image du muscle au repos : ${cuissePeau} (sans peau : ${cuisseNue})`);
    await page.evaluate(() => { atlasMonte.atlas.niveauPeau(1); atlasMonte.atlas.reinitialiser(0); });
    // Le thème d'une carte, côté moteur : sans indication, une peau naturelle ; avec une teinte, les poils la suivent.
    assert.deepEqual(await page.evaluate(() => { const n = AnqaAtlas.themeDeCarte({}), g = AnqaAtlas.themeDeCarte({ peau: '#808080' }); return [n.chair, n.teint, g.chair, g.teint, g.poil]; }), [1, '#c89b80', 0, '#808080', [64, 64, 64]]);
    // Toucher un muscle pour de vrai (un clic au cœur de sa tache à l'écran) : sa fiche dit la zone de la semaine.
    await page.waitForFunction(() => !atlasMonte.atlas.mesures().enCours, null, { timeout: 60000 });
    const pt = await page.evaluate(() => { const c = atlasMonte.atlas.carteReperage(3)['pectoral_sternal|gauche'], r = atlasMonte.atlas.toile.getBoundingClientRect(); return { x: r.left + c.x, y: r.top + c.y, marge: c.marge }; });
    assert.ok(pt.marge > 6, 'le grand pectoral offre une vraie surface à toucher');
    await page.mouse.click(pt.x, pt.y);
    await page.waitForFunction(() => document.querySelector('.atlas-fiche[data-ouverte]'), null, { timeout: 60000 });
    assert.equal(await page.evaluate(() => atlasMonte.etat().choisi), 'pectoral_sternal');
    const fiche = await page.evaluate(() => document.querySelector('.atlas-fiche[data-ouverte]').textContent.replace(/\s+/g, ' '));
    assert.match(fiche, /Grand pectoral · faisceau sternal.*Pars sternocostalis.*Thorax.*Superficiel.*Pectoraux.*4 séries/);
    // Fermer libère le moteur 3D (plus de toile, plus de contexte graphique).
    await page.click('#atlas-modal .close-modal');
    assert.deepEqual(await page.evaluate(() => [atlasMonte, document.querySelectorAll('#atlas-scene canvas').length, document.getElementById('atlas-modal').classList.contains('show')]), [null, 0, false]);
    // Depuis un exercice animé : le corps exécute le mouvement, ses muscles en couleur.
    await page.evaluate(() => { ouvrirAtlas('exercice', { exercice: 'e265' }); });
    await pret();
    const e = await page.evaluate(() => ({ titre: document.getElementById('titre-atlas').textContent, mode: atlasMonte.etat().mode, anim: !!atlasMonte.animation(), scripts: [...document.scripts].map(s => s.getAttribute('src')).filter(s => s && s.startsWith('assets/atlas/')).length,
      pose: atlasMonte.animation().corps.monde('bassin').y < 0.93, colores: Object.keys(carteAtlas('exercice', atlasMonte.atlas.structures).couleurs).length }));
    assert.deepEqual([e.titre, e.mode, e.anim, e.scripts], ['Squat avec barre', 'exercice', true, 2]);
    // Une seule apparence, pendant un exercice comme sur une carte : le corps sous sa peau fine, qui laisse voir les
    // muscles. Plus de bouton « Peau », plus de réglage retenu ; en profondeur, la peau s'efface.
    const peau = await page.evaluate(() => {
      const r = [atlasMonte.etat().peau, document.querySelectorAll('.atlas-peau').length, localStorage.getItem('anqa-atlas-peau')];
      atlasMonte.couche(2); r.push(atlasMonte.etat().peau); atlasMonte.couche(1); r.push(atlasMonte.etat().peau);
      return r;
    });
    assert.deepEqual(peau, [1, 0, null, 0, 1]);
    // Trois couches : la peau, les muscles superficiels (sans la peau), les muscles profonds (les superficiels retirés) ;
    // le squelette seul à part. Chaque bouton dit la sienne.
    const couches = await page.evaluate(async () => {
      const pile = [...document.querySelectorAll('#atlas-scene .atlas-pile button')], r = { boutons: pile.map(b => b.textContent), etats: [] };
      for (const b of [...pile, document.querySelector('#atlas-scene .atlas-couches .atlas-rond:not(.atlas-fantomes)')]) {
        b.click(); await new Promise(f => requestAnimationFrame(f));
        const s = atlasMonte.etat(); r.etats.push([s.niveau, s.couche, s.peau, pile.filter(x => x.getAttribute('aria-pressed') === 'true').map(x => x.textContent).join()]);
      }
      atlasMonte.niveau('peau'); r.retour = [atlasMonte.etat().niveau, atlasMonte.etat().peau];
      return r;
    });
    assert.deepEqual(couches.boutons, ['Peau', 'Superficiels', 'Profonds']);
    assert.deepEqual(couches.etats, [['peau', 1, 1, 'Peau'], ['superficiels', 1, 0, 'Superficiels'], ['profonds', 2, 0, 'Profonds'], ['squelette', 5, 0, '']]);
    assert.deepEqual(couches.retour, ['peau', 1]);
    assert.ok(e.pose, 'le bassin est descendu : le corps est en plein squat');
    assert.ok(e.colores > 10);
    // Un autre exercice de la bibliothèque, d'une autre famille de mouvements : animé lui aussi, rien à signaler.
    await page.evaluate(() => { fermerAtlas(); ouvrirAtlas('exercice', { exercice: 'e39' }); });
    await pret();
    const autre = await page.evaluate(() => ({ spec: atlasMonte.animation() && atlasMonte.animation().definition.spec, note: document.querySelector('.atlas-note').textContent }));
    assert.ok(autre.spec && !/^squat/.test(autre.spec), 'un mouvement, et pas celui du squat : ' + autre.spec);
    assert.equal(autre.note, '');
    // Un exercice créé par l'utilisateur n'a pas de mouvement : ses muscles, corps au repos, et c'est dit.
    await page.evaluate(() => { fermerAtlas(); musculationExosPerso.push({ id: 'exercice-maison', nom: 'Exercice maison', groupe: 'biceps', secondaires: [], materiel: 'haltere' }); ouvrirAtlas('exercice', { exercice: 'exercice-maison' }); });
    await pret();
    assert.deepEqual(await page.evaluate(() => [!!atlasMonte.animation(), document.querySelector('.atlas-note').textContent]), [false, 'Pas de mouvement animé pour cet exercice : ses muscles, corps au repos.']);
    await page.evaluate(() => fermerAtlas());
    assert.deepEqual(erreurs, [], 'erreurs JavaScript dans la page');
    await ctx.close();
  } finally { await nav.close(); }
});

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

test("app iPhone : la fenêtre d'analyse IA ne remonte plus de toute la hauteur du clavier quand on touche la description", () => avecAppli({ animations: true }, async ({ page }) => {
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
  assert.ok(r.depart - Math.min(...r.hauts) < 100, `elle bouge peu (avant : de toute la hauteur du clavier, 336 px) (${Math.round(r.depart)} → ${Math.round(Math.min(...r.hauts))})`);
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
    const appels = [];
    window.AppNatif = undefined;
    const attendre = ms => new Promise(ok => setTimeout(ok, ms));
    document.documentElement.classList.add('app-ios');
    allerA('seance'); choisirModeSeance('cardio'); renderApp();
    document.body.style.minHeight = '4000px';
    window.scrollTo(0, 300); await attendre(50);
    ouvrirModal('modal-cardio', true); await attendre(50);
    // L'iPhone fait défiler la page pour montrer le champ touché :
    window.scrollTo(0, 700); await attendre(80);
    const pendant = window.scrollY;
    fermerModal('modal-cardio'); await attendre(50);
    window.scrollTo(0, 900); await attendre(80);
    return { pendant, apres: window.scrollY };
  });
  assert.equal(r.pendant, 300, 'la page reste où elle était tant que la fenêtre est ouverte');
  assert.equal(r.apres, 900, 'fenêtre fermée, la page défile de nouveau');
}));

test("app iPhone : le clavier ne rétrécit ni ne déplace la fenêtre cardio ; le champ « Durée » vient juste au-dessus de lui et du bouton Enregistrer", () => avecAppli({ animations: true }, async ({ page }) => {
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
    return { bas: a.bottom, haut: a.top, bouton: bouton.top, clavier: innerHeight - 336, bouge: Math.abs(apres.top - avant.top), taille: Math.abs(apres.height - avant.height) };
  });
  assert.ok(r.bas <= r.bouton, `le champ (bas ${Math.round(r.bas)}) passe au-dessus du bouton (${Math.round(r.bouton)})`);
  assert.ok(r.bas <= r.clavier && r.haut >= 0, `le champ est au-dessus du clavier (${Math.round(r.haut)}–${Math.round(r.bas)}, clavier à ${r.clavier})`);
  assert.ok(r.bouge < 2 && r.taille < 2, `la fenêtre ne bouge ni ne rétrécit (déplacement ${Math.round(r.bouge)}, taille ${Math.round(r.taille)})`);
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
  assert.deepEqual(r.curseur, { valeur: '170', recales: ['macros-popup-poids'] }, 'le curseur est recalé une fois le pavé sorti, la valeur gardée');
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

test("app iPhone : essai « Comparer » — la même photo part à Gemini et aux deux modèles Apple Intelligence, résultats côte à côte (aliments, grammes, kcal, temps)", () => avecAppli({ natif: true }, async ({ page }) => {
  const r = await page.evaluate(async () => {
    const json = (nom, g, k) => JSON.stringify({ type: 'aliment', aliments: [{ name: nom, grams: g, marge: 10, kcal100: k, p100: 1, c100: 1, f100: 1 }] });
    window.__reponsesNatives['IAApple.etat'] = { appareil: true, serveur: true, vision: true };
    const recu = [];
    window.__reponsesNatives['IAApple.analyser'] = async a => { recu.push([a.modele, a.image.length > 100, /JSON/.test(a.prompt)]); return { texte: a.modele === 'appareil' ? json('Riz', 200, 130) : json('Riz basmati', 180, 120) }; };
    geminiGenerate = async () => json('Riz blanc', 210, 130);
    iaDisponible = () => true;
    ouvrirPhoto('lunch');
    await new Promise(ok => setTimeout(ok, 50));
    const visible = !document.getElementById('ai-comparer').classList.contains('hidden');
    const c = document.createElement('canvas'); c.width = 64; c.height = 64; c.getContext('2d').fillRect(0, 0, 30, 30);
    const blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg'));
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'r.jpg', { type: 'image/jpeg' }));
    document.getElementById('ai-file-input').files = dt.files;
    await comparerIA();
    const cols = [...document.querySelectorAll('#ai-comparaison .ia-comp-col')].map(e => e.textContent.replace(/\s+/g, ' ').trim());
    return { visible, recu, cols };
  });
  assert.ok(r.visible, 'le bouton « Comparer » apparaît quand Apple Intelligence est là');
  assert.deepEqual(r.recu.map(x => x[0]).sort(), ['appareil', 'serveur']);
  assert.ok(r.recu.every(x => x[1] && x[2]), 'photo et consigne envoyées aux modèles Apple');
  assert.equal(r.cols.length, 3);
  assert.match(r.cols[0], /Gemini.*273 kcal.*Riz blanc/);
  assert.match(r.cols[1], /Apple · iPhone.*260 kcal/);
  assert.match(r.cols[2], /Apple · serveur.*216 kcal/);
}));
