// Écart entre la barre tenue et le corps (hors mains), sur le modèle de l'appli, à plusieurs instants du geste.
// Positif : la barre est à distance du corps ; négatif : elle y entre. Pour régler les contacts voulus (barre sur les
// trapèzes au squat, contre les cuisses au soulevé de terre, sur les hanches au hip thrust…).
// Usage : node ecarts-barre.mjs "<spec>" …
import { chargerAtlas, chargerMouvements, FICHIER_ATLAS, FICHIER_MOUVEMENTS } from './silhouettes.mjs';
import { preparerCrible } from './traversees.mjs';
const atlas = chargerAtlas(FICHIER_ATLAS), M = chargerMouvements(FICHIER_MOUVEMENTS);
const corps = new M.Corps(atlas.E.squelette, atlas.peau), C = M.TEINTES.clair, K = preparerCrible(atlas, corps);
const { n, X } = K;
function ecart(f, x, y, z) {
  const [qx, qy, qz, qw] = [-f.q[0], -f.q[1], -f.q[2], f.q[3]];
  const vx = x - f.p[0], vy = y - f.p[1], vz = z - f.p[2];
  const tx = qy * vz - qz * vy + qw * vx, ty = qz * vx - qx * vz + qw * vy, tz = qx * vy - qy * vx + qw * vz;
  const lx = vx + 2 * (qy * tz - qz * ty), ly = vy + 2 * (qz * tx - qx * tz), lz = vz + 2 * (qx * ty - qy * tx);
  const dr = Math.hypot(lx, lz) - f.s[0], dy = Math.abs(ly) - f.s[1] / 2;
  return Math.hypot(Math.max(dr, 0), Math.max(dy, 0)) + Math.min(Math.max(dr, dy), 0);
}
for (const spec of process.argv.slice(2)) {
  const d = M.definir(spec, corps, C), lig = [];
  for (const u of (process.env.US ? process.env.US.split(",").map(Number) : [0, 0.25, 0.5, 0.75, 1])) {
    const info = corps.poser(M.poseA(d, 0, u)), formes = M.materielDe(d, info, u, C, {});
    const barres = formes.filter(f => f.forme === 'cylindre' && f.s[1] > 0.5 && f.s[1] > 6 * f.s[0] && !f.hors);
    let i = 0; corps.peauPosee(['crible'], (x, y, z) => { X[i++] = x; X[i++] = y; X[i++] = z; });
    let best = 1e9, ou = '';
    for (const f of barres) for (let j = 0, o = 0; j < 2 * n; j++, o += 3) {
      const v = j < n ? j : j - n, part = K.parties[K.part[v]]; if (part === 'main' || part === 'avant-bras') continue;
      const e = ecart(f, X[o], X[o + 1], X[o + 2]); if (e < best) { best = e; ou = part; }
    }
    lig.push(`u=${u}: ${barres.length ? (best * 100).toFixed(1) + ' cm (' + ou + ')' : '—'}`);
  }
  console.log(spec.padEnd(26), lig.join('  '));
}
