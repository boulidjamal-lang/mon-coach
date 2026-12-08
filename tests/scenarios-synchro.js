/* Scénarios de synchronisation à deux appareils (téléphone et tablette d'un même compte) sur le faux serveur :
   des gestes (noter, retirer, eau, profil, programmes, séances, suppressions), des synchros, des pannes du serveur
   (une demande qui échoue) et des gestes faits PENDANT une demande. Les scénarios sont tirés au hasard d'une graine :
   la même graine rejoue le même scénario.

   Deux usages :
   - ici (tests/synchro-hasard.test.js) : quoi qu'il arrive en route, les deux appareils et le serveur finissent
     d'accord, rien n'est doublé, rien de ce qui n'a pas été retiré n'est perdu ;
   - dans le dépôt de l'app iPhone (ios-natif/Coeur/Tests/generer-scenarios.js) : chaque synchro jouée ici est
     rejouée par le cœur Swift, qui doit laisser l'appareil et le serveur exactement dans le même état. */
const { ouvrirAppli } = require('./outils');
const { creerServeur, brancherServeur } = require('./serveur');

// Minuit et demi : une journée entière devant soi. Aucun appareil du banc ne change de jour en cours de scénario
// (l'appli crée la journée du jour en l'affichant : ce serait un geste de plus, que le scénario ne dit pas).
const T0 = Date.UTC(2026, 11, 8, 0, 30, 0);
const UTILISATEUR = 'u1';
const REPAS = ['breakfast', 'lunch', 'snack', 'dinner'];
const TABLES = ['programmes_musculation', 'seances_musculation', 'exercices_perso_musculation'];

function hasard(graine) {
  // La graine est brassée d'abord : sans cela, deux graines voisines (1, 2, 3…) donnaient presque le même premier
  // tirage — et tous les scénarios commençaient pareil (aucune horloge décalée, par exemple).
  let g = Math.imul((graine ^ 0x9e3779b9) >>> 0, 0x85ebca6b) >>> 0;
  g = (g ^ (g >>> 13)) >>> 0;
  const alea = () => { g = (Math.imul(g, 1664525) + 1013904223) >>> 0; return g / 4294967296; };
  alea(); alea(); alea();
  alea.entier = (a, b) => a + Math.floor(alea() * (b - a + 1));
  alea.choix = l => l[alea.entier(0, l.length - 1)];
  alea.chance = p => alea() < p;
  return alea;
}
/* Le jour d'il y a k jours, compté depuis le jour de départ (calendrier UTC : les appareils du banc sont en UTC). */
const jourMoins = k => new Date(T0 - k * 86400000).toISOString().slice(0, 10);

/* ---------- Dans la page : un geste de la personne ---------- */
function gesteDansLaPage(e) {
  const collection = { programmes_musculation: () => musculationProgrammes, seances_musculation: () => musculationHistorique, exercices_perso_musculation: () => musculationExosPerso };
  switch (e.t) {
    case 'noter': getDay(e.jour).meals[e.repas].push(e.aliment); saveData(e.jour); return null;
    case 'retirer': {
      const l = getDay(e.jour).meals[e.repas];
      if (!l.length) return null;
      const [x] = l.splice(e.i % l.length, 1);
      saveData(e.jour);
      return x.name;
    }
    case 'eau': { const d = getDay(e.jour); d.eauMl = (Number(d.eauMl) || 0) + e.ml; saveData(e.jour); return null; }
    case 'champ': getDay(e.jour)[e.cle] = e.valeur; saveData(e.jour); return null;
    case 'profil': userProfile[e.cle] = e.valeur; saveData(); return null;
    case 'profilDico':
      if (!estObjetSimple(userProfile[e.cle])) userProfile[e.cle] = {};
      if (e.valeur === null) delete userProfile[e.cle][e.sous]; else userProfile[e.cle][e.sous] = e.valeur;
      saveData();
      return null;
    case 'programme': {
      const p = { id: e.id, nom: e.nom, exercices: [], maj: Date.now() };
      const i = musculationProgrammes.findIndex(x => x.id === e.id);
      if (i === -1) musculationProgrammes.push(p); else musculationProgrammes[i] = p;
      sauvegarderProgrammes();
      return null;
    }
    case 'seance':
      musculationHistorique.unshift({ id: e.id, date: e.jour, debut: e.fin - 1800000, fin: e.fin, dureeMin: 30, exercices: [], maj: Date.now() });
      sauvegarderHistorique();
      return null;
    case 'exo':
      musculationExosPerso.push({ id: e.id, nom: e.nom, groupe: 'bras', materiel: 'halteres', perso: true, maj: Date.now() });
      sauvegarderExosPerso();
      return null;
    case 'rouvrir': syncCompleteFaite = false; return null;   // l'appli fermée puis rouverte : sa première synchro est complète
    case 'supprimer': {
      if (!collection[e.table]().some(x => x.id === e.id)) return 'absent';
      if (e.table === 'programmes_musculation') { musculationProgrammes = musculationProgrammes.filter(x => x.id !== e.id); sauvegarderProgrammes(); }
      else if (e.table === 'seances_musculation') { musculationHistorique = musculationHistorique.filter(x => x.id !== e.id); sauvegarderHistorique(); }
      else { musculationExosPerso = musculationExosPerso.filter(x => x.id !== e.id); sauvegarderExosPerso(); }
      ajouterSuppressionMuscu(e.table, e.id);
      return null;
    }
  }
  throw new Error('geste inconnu : ' + e.t);
}
/* ---------- Dans la page : tout ce que l'appareil garde du compte ---------- */
function etatDansLaPage(id) {
  return JSON.parse(JSON.stringify({ journees: appData, profil: userProfile, marques: joursModifies(), etat: etatSync(id), bases: basesSync(id),
    programmes: musculationProgrammes, seances: musculationHistorique, exercicesPerso: musculationExosPerso, tombes: tombesMuscu(),
    dernierReset: Number(localStorage.getItem('mc_dernier_reset_' + id)) || 0 }));
}

/* Les lignes du compte sur le serveur, triées. */
function etatServeur(serveur) {
  const lignes = (table, cle) => [...(serveur.tables.get(table) || new Map()).values()].filter(l => l.utilisateur === UTILISATEUR)
    .map(l => ({ cle: l[cle], donnees: l.donnees, maj: l.maj })).sort((a, b) => (a.cle < b.cle ? -1 : a.cle > b.cle ? 1 : 0));
  const profil = [...(serveur.tables.get('profil') || new Map()).values()].find(l => l.utilisateur === UTILISATEUR);
  const etat = { profil: profil ? { donnees: profil.donnees, maj: profil.maj } : null, journees: lignes('journees', 'jour') };
  TABLES.forEach(t => { etat[t] = lignes(t, 'id'); });
  return JSON.parse(JSON.stringify(etat));
}

/* Deux appareils neufs sur un serveur neuf. `decalage` : l'avance (ou le retard) de l'horloge de la tablette, en ms. */
async function ouvrirBanc(navigateur, decalage = 0) {
  const serveur = creerServeur();
  const appareils = {};
  for (const nom of ['tel', 'tab']) {
    const horloge = T0 + (nom === 'tab' ? decalage : 0);
    const a = await ouvrirAppli(navigateur, { horloge });
    const dev = { nom, page: a.page, ctx: a.ctx, erreurs: a.erreurs, horloge, pannes: [], pendant: [] };
    // Les demandes de cet appareil passent par ses pannes et ses gestes « pendant », puis par le serveur commun.
    const guichet = { traiter: async req => {
      for (const p of dev.pendant) if (!p.fait && p.table === req.table && p.op === req.op && --p.rang === 0) { p.fait = true; p.retour = await dev.page.evaluate(gesteDansLaPage, p.geste); }
      for (const p of dev.pannes) if (!p.fait && p.table === req.table && p.op === req.op && --p.rang === 0) { p.fait = true; return { data: null, error: { message: 'réseau coupé' } }; }
      return serveur.traiter(req);
    } };
    await brancherServeur(dev.page, guichet, UTILISATEUR);
    appareils[nom] = dev;
  }
  const fermer = async () => { for (const d of Object.values(appareils)) await d.ctx.close(); };
  return { serveur, appareils, fermer };
}

/* Joue un scénario : la liste de ses étapes. Rend, pour chaque synchro, l'état de l'appareil et du serveur après elle
   (`suivre` les reçoit au fil de l'eau), et un bilan pour les vérifications. */
async function jouerScenario(navigateur, scenario, suivre) {
  const banc = await ouvrirBanc(navigateur, scenario.decalage || 0);
  const { serveur, appareils } = banc;
  const lire = dev => dev.page.evaluate(etatDansLaPage, UTILISATEUR);
  const retires = [], supprimesAbsents = [];
  try {
    const depart = { tel: await lire(appareils.tel), tab: await lire(appareils.tab), aujourdHui: await appareils.tel.page.evaluate(() => todayStr()) };
    if (suivre) await suivre({ depart });
    let rang = 0;
    for (const e of scenario.etapes) {
      rang++;
      // Le temps passe entre deux gestes (les versions se suivent), de la même durée sur les deux appareils.
      for (const d of Object.values(appareils)) { d.horloge += e.t === 'attendre' ? e.ms : 1000; await d.page.clock.setFixedTime(d.horloge); }
      if (e.t === 'attendre') continue;
      const dev = appareils[e.dev];
      // L'horloge de l'appareil est réglée (remise à l'heure, ou déréglée) : elle saute de e.ms.
      if (e.t === 'reglerHorloge') { dev.horloge += e.ms; await dev.page.clock.setFixedTime(dev.horloge); continue; }
      if (e.t === 'synchro') {
        dev.pannes = e.panne ? [Object.assign({ rang: 1 }, e.panne)] : [];
        dev.pendant = e.pendant ? [Object.assign({ rang: 1 }, e.pendant)] : [];
        const note = await dev.page.evaluate(async r => { await synchroniser(r); return document.getElementById('note-sync').textContent; }, e.raison || 'auto');
        const fait = { rang, dev: e.dev, maintenant: dev.horloge, erreur: /^Synchronisation impossible/.test(note), panne: dev.pannes.some(p => p.fait), pendant: dev.pendant.some(p => p.fait),
          local: await lire(dev), serveur: etatServeur(serveur) };
        dev.pendant.forEach(p => { if (p.fait && p.geste.t === 'retirer' && p.retour) retires.push(p.retour); if (p.geste.t === 'supprimer' && (!p.fait || p.retour === 'absent')) supprimesAbsents.push(p.geste.id); });
        // Le geste « pendant » n'a lieu que si la demande attendue est partie : c'est noté sur l'étape.
        if (e.pendant) e.pendant.fait = fait.pendant;
        dev.pannes = []; dev.pendant = [];
        if (suivre) await suivre({ synchro: fait, etape: e });
      } else {
        const retour = await dev.page.evaluate(gesteDansLaPage, e);
        if (e.t === 'retirer' && retour) retires.push(retour);
        if (e.t === 'supprimer' && retour === 'absent') supprimesAbsents.push(e.id);
      }
    }
    const fin = { tel: await lire(appareils.tel), tab: await lire(appareils.tab), serveur: etatServeur(serveur), retires, supprimesAbsents,
      erreurs: appareils.tel.erreurs.concat(appareils.tab.erreurs) };
    return fin;
  } finally { await banc.fermer(); }
}

/* Un scénario tiré d'une graine : `n` étapes au hasard, puis des synchros complètes sans panne jusqu'à l'accord. */
function scenarioAuHasard(graine, n = 28) {
  const alea = hasard(graine);
  // L'horloge de la tablette : d'accord avec celle du téléphone, en avance, ou en retard — parfois de plus que la
  // marge de la lecture incrémentale (12 h).
  const decalage = alea.choix([0, 0, 0, 3 * 3600e3, 2 * 3600e3, -20 * 3600e3, 26 * 3600e3]);
  const jours = [0, 0, 0, 0, 1, 1, 2, 30, 70, 400].map(jourMoins);
  let numero = 0;
  const suivant = () => ++numero;
  const aliment = () => ({ name: 'Aliment ' + suivant(), grams: alea.choix([50, 100, 150, 220.5]), unite: 'g', kcal: alea.entier(20, 600), p: alea.entier(0, 400) / 10, c: alea.entier(0, 800) / 10, f: alea.entier(0, 300) / 10 });
  const ids = { programmes_musculation: [], seances_musculation: [], exercices_perso_musculation: [] };
  const supprimes = new Set();
  const geste = dev => {
    const x = alea();
    const jour = alea.choix(jours);
    if (x < 0.40) return { dev, t: 'noter', jour, repas: alea.choix(REPAS), aliment: aliment() };
    if (x < 0.48) return { dev, t: 'retirer', jour, repas: alea.choix(REPAS), i: alea.entier(0, 5) };
    if (x < 0.56) return { dev, t: 'eau', jour, ml: alea.choix([150, 250, 500]) };
    if (x < 0.62) return { dev, t: 'champ', jour, cle: alea.choix(['weight', 'steps', 'goal', 'note']), valeur: alea.choix([61.5, 70, 8000, 'seche', 'masse', null, 'jour ' + suivant()]) };
    if (x < 0.70) return { dev, t: 'profil', cle: alea.choix(['weight', 'age', 'height', 'pasHabituels', 'interets']), valeur: alea.choix([62, 74.5, 31, 180, 9000, ['nutrition'], ['nutrition', 'muscu'], null]) };
    if (x < 0.78) return { dev, t: 'profilDico', cle: alea.choix(['mesures', 'reglagesExos']), sous: alea.choix(['a', 'b', 'c', jourMoins(1)]), valeur: alea.choix([{ v: suivant() }, { v: suivant(), repos: 90 }, null]) };
    if (x < 0.85) {
      const refait = ids.programmes_musculation.filter(i => !supprimes.has(i));
      const id = refait.length && alea.chance(0.4) ? alea.choix(refait) : 'p' + suivant();
      if (!ids.programmes_musculation.includes(id)) ids.programmes_musculation.push(id);
      return { dev, t: 'programme', id, nom: 'Programme ' + suivant() };
    }
    if (x < 0.91) { const id = 's' + suivant(); ids.seances_musculation.push(id); return { dev, t: 'seance', id, jour, fin: T0 - alea.entier(0, 5) * 3600e3 }; }
    if (x < 0.94) { const id = 'x' + suivant(); ids.exercices_perso_musculation.push(id); return { dev, t: 'exo', id, nom: 'Exercice ' + suivant() }; }
    const table = alea.choix(TABLES), vivants = ids[table].filter(i => !supprimes.has(i));
    if (!vivants.length) return { dev, t: 'eau', jour, ml: 250 };
    const id = alea.choix(vivants);
    supprimes.add(id);
    return { dev, t: 'supprimer', table, id };
  };
  const demande = () => {
    const table = alea.choix(['journees', 'journees', 'journees', 'profil', 'profil'].concat(TABLES));
    return { table, op: alea.chance(table === 'journees' || table === 'profil' ? 0.7 : 0.5) ? 'upsert' : 'select' };
  };
  const etapes = [];
  for (let k = 0; k < n; k++) {
    const dev = alea.choix(['tel', 'tel', 'tab']);
    const x = alea();
    if (x < 0.59) etapes.push(geste(dev));
    else if (x < 0.62) etapes.push({ dev, t: 'rouvrir' });
    else if (x < 0.66) {
      // Une longue attente au plus (au-delà de la marge de 12 h), quatre d'une heure : la journée ne se termine pas.
      const longues = etapes.filter(e => e.t === 'attendre' && e.ms > 3600e3).length, heures = etapes.filter(e => e.t === 'attendre' && e.ms === 3600e3).length;
      etapes.push({ t: 'attendre', ms: alea.choix([60e3, heures < 4 ? 3600e3 : 60e3, longues ? 60e3 : 13 * 3600e3]) });
    }
    else {
      const e = { dev, t: 'synchro', raison: alea.choix(['auto', 'auto', 'auto', 'manuel', 'connexion']) };
      if (alea.chance(0.22)) e.panne = demande();
      if (alea.chance(0.22)) {
        // Un geste fait pendant une demande : jamais une suppression (la personne ne peut pas supprimer ce qu'elle n'a pas encore).
        let g = geste(dev);
        while (g.t === 'supprimer') { supprimes.delete(g.id); g = geste(dev); }
        delete g.dev;
        e.pendant = Object.assign(demande(), { geste: g });
      }
      etapes.push(e);
    }
  }
  // L'accord final : trois tours complets sans panne (un tour envoie, le suivant reçoit, le dernier ne doit plus rien changer).
  for (let k = 0; k < 3; k++) ['tel', 'tab'].forEach(dev => etapes.push({ dev, t: 'synchro', raison: 'manuel' }));
  return { graine, decalage, etapes };
}

/* Des scénarios choisis : un par défaut que la synchronisation a eu (chacun a aussi son test dans appli.test.js).
   Ils servent de vecteurs au cœur Swift : chaque règle corrigée ici doit l'être là-bas. */
function scenariosChoisis() {
  const J = jourMoins(0);
  const noter = (dev, nom, repas = 'breakfast', jour = J) => ({ dev, t: 'noter', jour, repas, aliment: { name: nom, grams: 100, unite: 'g', kcal: 100, p: 5, c: 15, f: 2 } });
  const sync = (dev, plus) => Object.assign({ dev, t: 'synchro', raison: 'auto' }, plus);
  const sans = g => { const c = Object.assign({}, g); delete c.dev; return c; };
  const accord = () => [0, 1, 2].flatMap(() => [sync('tel', { raison: 'manuel' }), sync('tab', { raison: 'manuel' })]);
  const envoiCoupe = { panne: { table: 'journees', op: 'upsert' } };
  const liste = [
    { nom: "un envoi qui échoue juste après une fusion ne double rien à la reprise", etapes: [
      noter('tel', 'Flocons'), sync('tel'), sync('tab'), noter('tel', 'Banane'), noter('tab', 'Pain'), { dev: 'tab', t: 'eau', jour: J, ml: 250 }, sync('tab'),
      sync('tel', envoiCoupe), sync('tel'), sync('tab'),
      noter('tel', 'Riz', 'lunch'), noter('tab', 'Poulet', 'lunch'), { dev: 'tab', t: 'eau', jour: J, ml: 250 }, sync('tab'), sync('tel', envoiCoupe), noter('tab', 'Salade', 'lunch'), sync('tab'), sync('tel'), sync('tab')] },
    { nom: "un aliment noté pendant l'envoi de la journée survit à une modification venue d'un autre appareil", etapes: [
      noter('tel', 'Flocons'), sync('tel'), sync('tab'), noter('tel', 'Banane'),
      sync('tel', { pendant: { table: 'journees', op: 'upsert', geste: sans(noter('tel', 'Pomme')) } }), sync('tab'), noter('tab', 'Pain'), sync('tab'), sync('tel'), sync('tab')] },
    { nom: "un réglage du profil changé pendant l'envoi du profil n'est pas défait", etapes: [
      sync('tel'), { dev: 'tel', t: 'profil', cle: 'weight', valeur: 71 },
      sync('tel', { pendant: { table: 'profil', op: 'upsert', geste: { t: 'profil', cle: 'age', valeur: 41 } } }), sync('tel'), sync('tab'),
      { dev: 'tel', t: 'profilDico', cle: 'reglagesExos', sous: 'e1', valeur: { repos: 60 } },
      sync('tel', { pendant: { table: 'profil', op: 'upsert', geste: { t: 'profilDico', cle: 'reglagesExos', sous: 'e2', valeur: { repos: 90 } } } }), sync('tel'), sync('tab')],
      // Les deux appareils sont d'accord même quand le réglage est défait : ce qu'il doit valoir se vérifie à part.
      attendu: fin => ['tel', 'tab'].flatMap(d => {
        const p = fin[d].profil, r = p.reglagesExos || {}, vu = JSON.stringify({ poids: p.weight, age: p.age, e1: r.e1, e2: r.e2, reglages: Object.keys(r).length });
        return vu === JSON.stringify({ poids: 71, age: 41, e1: { repos: 60 }, e2: { repos: 90 }, reglages: 2 }) ? [] : [`${d} : profil ${vu}`];
      }) },
    { nom: "une séance supprimée pendant un envoi ne revient pas ; une séance reçue pendant une suppression arrive quand même", etapes: [
      { dev: 'tel', t: 'programme', id: 'p1', nom: 'Push' }, { dev: 'tel', t: 'seance', id: 's1', jour: J, fin: T0 - 3600e3 }, { dev: 'tel', t: 'seance', id: 's0', jour: J, fin: T0 - 7200e3 },
      sync('tel'), sync('tab'), { dev: 'tel', t: 'programme', id: 'p1', nom: 'Push A' },
      sync('tel', { pendant: { table: 'programmes_musculation', op: 'upsert', geste: { t: 'supprimer', table: 'seances_musculation', id: 's1' } } }), sync('tel'), sync('tel', { raison: 'manuel' }),
      sync('tab'), { dev: 'tab', t: 'seance', id: 's2', jour: J, fin: T0 }, sync('tab'),
      sync('tel', { pendant: { table: 'seances_musculation', op: 'select', geste: { t: 'supprimer', table: 'seances_musculation', id: 's0' } } }), sync('tel'), sync('tab'),
      // Et dans la même collection : une séance part, une autre est supprimée pendant cet envoi.
      { dev: 'tel', t: 'seance', id: 's3', jour: J, fin: T0 + 600e3 },
      sync('tel', { pendant: { table: 'seances_musculation', op: 'upsert', geste: { t: 'supprimer', table: 'seances_musculation', id: 's2' } } }), sync('tel'), sync('tel', { raison: 'manuel' }), sync('tab')] },
    { nom: "une journée tout juste reçue, modifiée avant la fin de la synchro, garde ce qu'on y a noté", etapes: [
      sync('tel'), noter('tab', 'Flocons'), sync('tab'), { dev: 'tel', t: 'profil', cle: 'weight', valeur: 72 },
      sync('tel', { pendant: { table: 'profil', op: 'upsert', geste: sans(noter('tel', 'Pomme')) } }), noter('tab', 'Pain'), sync('tab'), sync('tel'), sync('tab')] },
    { nom: "l'appli rouverte refait une synchro complète ; une journée du serveur changée par un appareil très en retard est reprise", decalage: -20 * 3600e3, etapes: [
      noter('tel', 'Flocons'), sync('tel'), sync('tab'), sync('tel'), noter('tab', 'Pain'), sync('tab'), sync('tel'), { dev: 'tel', t: 'rouvrir' }, sync('tel'), sync('tab')] }
  ];
  // Les horloges déréglées. La lecture « seulement ce qui a changé » se fie aux versions, qui viennent de l'heure des
  // appareils : il ne faut pas pour autant écraser ce qu'on n'a pas vu.
  const H = jourMoins(1);
  liste.push({ nom: "tablette en retard de 20 h : ce qu'elle a noté n'est pas écrasé par l'envoi du téléphone", decalage: -20 * 3600e3, etapes: [
    noter('tel', 'Flocons'), sync('tel'), sync('tab'), sync('tel'),
    noter('tab', 'Pain', 'breakfast', H), sync('tab'),
    { dev: 'tel', t: 'eau', jour: H, ml: 250 }, sync('tel'), sync('tab'), sync('tel')],
    attendu: fin => ['tel', 'tab'].flatMap(d => {
      const j = fin[d].journees[H] || { meals: {} }, vu = JSON.stringify({ matin: (j.meals.breakfast || []).map(a => a.name), eau: j.eauMl });
      return vu === JSON.stringify({ matin: ['Pain'], eau: 250 }) ? [] : [`${d} : journée du ${H} ${vu}`];
    }) });
  liste.push({ nom: "tablette en avance de 26 h puis remise à l'heure : ce qu'elle note ensuite n'est pas écrasé", decalage: 26 * 3600e3, etapes: [
    noter('tab', 'Riz', 'lunch'), sync('tab'), sync('tel'), noter('tel', 'Flocons'), sync('tel'), sync('tab'),
    { dev: 'tab', t: 'reglerHorloge', ms: -26 * 3600e3 },
    noter('tab', 'Pain', 'breakfast', H), sync('tab'),
    { dev: 'tel', t: 'eau', jour: H, ml: 250 }, sync('tel'), sync('tab'), sync('tel')],
    attendu: fin => ['tel', 'tab'].flatMap(d => {
      const j = fin[d].journees[H] || { meals: {} }, vu = JSON.stringify({ matin: (j.meals.breakfast || []).map(a => a.name), eau: j.eauMl });
      return vu === JSON.stringify({ matin: ['Pain'], eau: 250 }) ? [] : [`${d} : journée du ${H} ${vu}`];
    }) });
  liste.push({ nom: "une journée notée pendant la lecture part à la synchro suivante, sans rien écraser", decalage: -20 * 3600e3, etapes: [
    noter('tel', 'Flocons'), sync('tel'), sync('tab'), sync('tel'),
    noter('tab', 'Pain', 'breakfast', H), sync('tab'),
    sync('tel', { pendant: { table: 'journees', op: 'select', geste: { t: 'eau', jour: H, ml: 250 } } }), sync('tel'), sync('tab'), sync('tel')],
    attendu: fin => ['tel', 'tab'].flatMap(d => {
      const j = fin[d].journees[H] || { meals: {} }, vu = JSON.stringify({ matin: (j.meals.breakfast || []).map(a => a.name), eau: j.eauMl });
      return vu === JSON.stringify({ matin: ['Pain'], eau: 250 }) ? [] : [`${d} : journée du ${H} ${vu}`];
    }) });
  // Plus de 200 journées à envoyer d'un coup, et le second lot échoue ; une journée déjà partie est modifiée avant la reprise.
  // Les journées sont notées de la plus ancienne à la plus récente : les lots se font dans l'ordre des dates, le même
  // pour l'appli web (ordre d'arrivée des journées) et pour le cœur Swift (ordre des dates). La journée modifiée est
  // dans le premier lot, et assez récente pour avoir une base (moins de 60 jours).
  const jours = Array.from({ length: 230 }, (x, k) => jourMoins(230 - k));
  liste.push({ nom: "plus de 200 journées à envoyer et un lot qui échoue", etapes: [].concat(
    jours.map(j => noter('tel', 'Riz ' + j, 'lunch', j)), [sync('tel')], jours.map(j => noter('tel', 'Poulet ' + j, 'lunch', j)),
    [sync('tel', { panne: { table: 'journees', op: 'upsert', rang: 2 } }), noter('tel', 'Salade', 'lunch', jourMoins(40)), sync('tel'), sync('tab', { raison: 'manuel' })]) });
  return liste.map((sc, k) => ({ graine: -(k + 1), nom: sc.nom, decalage: sc.decalage || 0, etapes: sc.etapes.concat(accord()), attendu: sc.attendu }));
}

/* Ce qui doit être vrai à la fin d'un scénario, quoi qu'il se soit passé en route. Rend la liste des écarts. */
function verifier(scenario, fin) {
  const ecarts = [];
  const sansMaj = o => { const c = Object.assign({}, o); delete c.maj; return c; };
  const canon = v => (Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v === undefined ? null : v));
  const journees = e => canon(Object.fromEntries(Object.entries(e).map(([j, d]) => [j, sansMaj(d)])));
  const parId = l => canon(Object.fromEntries(l.map(x => [x.id, sansMaj(x)])));
  // 1) Les deux appareils et le serveur sont d'accord.
  if (journees(fin.tel.journees) !== journees(fin.tab.journees)) ecarts.push('journées différentes entre le téléphone et la tablette');
  const duServeur = Object.fromEntries(fin.serveur.journees.map(l => [l.cle, l.donnees]));
  if (journees(fin.tel.journees) !== journees(duServeur)) ecarts.push('journées différentes entre le téléphone et le serveur');
  if (canon(sansMaj(fin.tel.profil)) !== canon(sansMaj(fin.tab.profil))) ecarts.push('profils différents entre le téléphone et la tablette');
  if (!fin.serveur.profil || canon(sansMaj(fin.tel.profil)) !== canon(sansMaj(fin.serveur.profil.donnees))) ecarts.push('profil différent entre le téléphone et le serveur');
  [['programmes', 'programmes_musculation'], ['seances', 'seances_musculation'], ['exercicesPerso', 'exercices_perso_musculation']].forEach(([cle, table]) => {
    if (parId(fin.tel[cle]) !== parId(fin.tab[cle])) ecarts.push(table + ' : différents entre le téléphone et la tablette');
    const vivants = fin.serveur[table].filter(l => !(l.donnees && l.donnees.supprime)).map(l => Object.assign({}, l.donnees, { id: l.cle }));
    if (parId(fin.tel[cle]) !== parId(vivants)) ecarts.push(table + ' : différents entre le téléphone et le serveur');
  });
  // 2) Plus rien en attente.
  ['tel', 'tab'].forEach(d => {
    if (Object.keys(fin[d].marques).length) ecarts.push(d + ' : des journées restent à envoyer');
    if (Object.values(fin[d].tombes).some(t => Object.keys(t || {}).length)) ecarts.push(d + ' : des suppressions restent à envoyer');
  });
  // 3) Rien de doublé, rien de perdu : chaque aliment noté (ils ont tous un nom différent) est là une fois — ou
  //    zéro s'il a été retiré quelque part. Un aliment retiré peut revenir (journée fusionnée sans version commune :
  //    c'est le prix pour ne jamais perdre un repas), jamais en double.
  const notes = [];
  scenario.etapes.forEach(e => { if (e.t === 'noter') notes.push(e.aliment.name); if (e.pendant && e.pendant.fait && e.pendant.geste.t === 'noter') notes.push(e.pendant.geste.aliment.name); });
  const compte = {};
  Object.values(fin.tel.journees).forEach(d => Object.values(d.meals || {}).forEach(l => l.forEach(a => { compte[a.name] = (compte[a.name] || 0) + 1; })));
  notes.forEach(nom => {
    const n = compte[nom] || 0;
    if (n > 1) ecarts.push(`« ${nom} » est là ${n} fois`);
    if (n === 0 && !fin.retires.includes(nom)) ecarts.push(`« ${nom} » a disparu sans avoir été retiré`);
  });
  // 4) L'eau n'est jamais comptée deux fois : au plus ce qui a été bu en tout ce jour-là.
  const bu = {};
  scenario.etapes.forEach(e => { [e, e.pendant && e.pendant.fait && e.pendant.geste].forEach(g => { if (g && g.t === 'eau') bu[g.jour] = (bu[g.jour] || 0) + g.ml; }); });
  Object.entries(fin.tel.journees).forEach(([j, d]) => { if ((Number(d.eauMl) || 0) > (bu[j] || 0)) ecarts.push(`eau du ${j} : ${d.eauMl} ml pour ${bu[j] || 0} ml bus`); });
  // 5) Un élément supprimé ne revient pas. (Programmes, séances et exercices sont départagés par l'heure de leur
  //    dernière modification : avec deux horloges qui ne sont pas d'accord, l'ordre réel n'est plus garanti.)
  if (!scenario.decalage) scenario.etapes.forEach(e0 => { const e = e0.t === 'supprimer' ? e0 : (e0.pendant && e0.pendant.geste.t === 'supprimer' ? e0.pendant.geste : e0); if (e.t === 'supprimer') { const cle = { programmes_musculation: 'programmes', seances_musculation: 'seances', exercices_perso_musculation: 'exercicesPerso' }[e.table];
    if (fin.tel[cle].some(x => x.id === e.id) && !fin.supprimesAbsents.includes(e.id)) ecarts.push(`${e.id} supprimé, et revenu`); } });
  if (fin.erreurs.length) ecarts.push('erreurs JavaScript : ' + fin.erreurs.join(' ; '));
  // 6) Ce que ce scénario-là attend en plus.
  if (scenario.attendu) ecarts.push(...scenario.attendu(fin));
  return ecarts;
}

module.exports = { T0, UTILISATEUR, REPAS, TABLES, hasard, jourMoins, gesteDansLaPage, etatDansLaPage, etatServeur, ouvrirBanc, jouerScenario, scenarioAuHasard, scenariosChoisis, verifier };
