/* Empreintes des fichiers de l'appli (assets/styles.css, donnees.js, recettes.js)
   reportées dans index.html : « assets/styles.css?v=1a2b3c4d5e ».
   Le site est servi tel quel par GitHub Pages, et le service worker sert ces
   fichiers depuis son cache : sans empreinte, la page d'une nouvelle version
   tournait une fois avec la feuille de style et les données de l'ancienne.
   Avec elle, une page nouvelle demande une adresse nouvelle : le bon fichier,
   toujours. À lancer après toute modification de ces fichiers :
     npm run versions          écrit les empreintes dans index.html
     npm run versions -- --verifier   échoue si elles ne sont pas à jour
   (les tests le vérifient aussi). */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const RACINE = join(dirname(fileURLToPath(import.meta.url)), '..');
export const FICHIERS = ['assets/styles.css', 'assets/donnees.js', 'assets/recettes.js'];
export function empreinte(fichier) {
  return createHash('sha256').update(readFileSync(join(RACINE, fichier))).digest('hex').slice(0, 10);
}
/* Remplace, pour chaque fichier, toute référence « fichier » ou « fichier?v=… » placée entre guillemets ou
   apostrophes par « fichier?v=<empreinte> ». Les mentions dans les commentaires (sans guillemets) ne bougent pas. */
export function estampiller(html) {
  let sortie = html;
  for (const f of FICHIERS) {
    const motif = new RegExp('(["\'])' + f.replace(/[.]/g, '\\.') + '(?:\\?v=[0-9a-f]+)?\\1', 'g');
    sortie = sortie.replace(motif, (m, g) => g + f + '?v=' + empreinte(f) + g);
  }
  return sortie;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cible = join(RACINE, 'index.html');
  const avant = readFileSync(cible, 'utf8'), apres = estampiller(avant);
  if (process.argv.includes('--verifier')) {
    if (avant !== apres) { console.error('Empreintes des fichiers à mettre à jour dans index.html : lance « npm run versions ».'); process.exit(1); }
    console.log('Empreintes à jour.');
  } else if (avant !== apres) { writeFileSync(cible, apres); console.log('Empreintes mises à jour : ' + FICHIERS.map(f => f + '?v=' + empreinte(f)).join(', ')); }
  else console.log('Empreintes déjà à jour.');
}
