/* La synchronisation mise à l'épreuve : deux appareils d'un même compte (téléphone et tablette) font des gestes au
   hasard — noter, retirer, eau, profil, programmes, séances, suppressions — et synchronisent, avec des pannes du
   serveur (une demande qui échoue) et des gestes faits PENDANT une demande. Quoi qu'il arrive en route, à la fin :
   les deux appareils et le serveur sont d'accord, plus rien n'attend d'être envoyé, aucun aliment n'est doublé,
   aucun aliment qui n'a pas été retiré n'est perdu, l'eau n'est pas comptée deux fois, rien de supprimé ne revient.

   Les scénarios sortent d'une graine (tests/scenarios-synchro.js) : la même graine rejoue le même scénario, et un
   écart dit sa graine. Les scénarios choisis reprennent chacun un défaut que la synchronisation a eu.
   Pour en jouer davantage :  GRAINES=1000 node --test tests/synchro-hasard.test.js
   Lancer : npm test (ou npm run test:synchro). */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { lancerNavigateur } = require('./outils');
const { scenarioAuHasard, scenariosChoisis, jouerScenario, verifier } = require('./scenarios-synchro');

let navigateur;
before(async () => { navigateur = await lancerNavigateur(); });
after(async () => { if (navigateur) await navigateur.close(); });

for (const sc of scenariosChoisis()) {
  test('synchro, scénario choisi : ' + sc.nom, async () => {
    assert.deepEqual(verifier(sc, await jouerScenario(navigateur, sc)), []);
  });
}

const GRAINES = Number(process.env.GRAINES || 30), PREMIERE = Number(process.env.PREMIERE || 1);
test(`synchro au hasard : ${GRAINES} scénarios (graines ${PREMIERE} à ${PREMIERE + GRAINES - 1}) finissent d'accord, sans doublon ni perte`, async () => {
  const mauvais = [];
  for (let graine = PREMIERE; graine < PREMIERE + GRAINES; graine++) {
    const sc = scenarioAuHasard(graine);
    const ecarts = verifier(sc, await jouerScenario(navigateur, sc));
    if (ecarts.length) mauvais.push(`graine ${graine} (décalage d'horloge ${sc.decalage / 3600e3} h) : ${ecarts.slice(0, 4).join(' ; ')}`);
  }
  assert.deepEqual(mauvais, []);
});
