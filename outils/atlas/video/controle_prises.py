# Contrôle des vidéos d'exercice : la barre (ou la poignée) est-elle dans les mains, et contre le corps sans le
# traverser ? Image par image, sur l'export de exporter.mjs (même pose que scene.py, sans Blender).
#   python controle_prises.py <export.bin> [pas d'images, défaut 4]
# Mains : écart entre la surface de la barre et la chair des doigts / de la paume, par main (doit être ~0 : la main
#         serre la barre ; > 1,5 cm = la main lâche ; < -1,5 cm = la barre traverse la main).
# Corps : la barre la plus proche du reste du corps (hors mains) ; < -0,5 cm = elle entre dans le corps ;
#         la pièce touchée est donnée, pour savoir où (trapèzes au squat, cuisses au soulevé…).
import sys, json, struct, numpy as np

SRC = sys.argv[1]; PAS = int(sys.argv[2]) if len(sys.argv) > 2 else 4
raw = open(SRC, 'rb').read(); n = struct.unpack_from('<I', raw, 0)[0]; H = json.loads(raw[4:4 + n]); B0 = 4 + n
tab = lambda off, dt, c: np.frombuffer(raw, dtype=dt, count=c, offset=B0 + off)
S = H['squelette']; NB = len(S)
JUMEAU = np.array([a['jumeau'] for a in S]); NOMS = [a['nom'] for a in S]
DQ = tab(H['DQ'], np.float32, H['images'] * NB * 8).reshape(H['images'], NB, 8).astype(float)
MAIN = np.array([a['nom'].split('.')[0] == 'main' or a['nom'].startswith('doigt') for a in S])
COTE = np.array([1 if a['nom'].endswith('.G') else -1 if a['nom'].endswith('.D') else 0 for a in S])

P, J, W, C, NOM = [], [], [], [], []
for p in H['pieces']:
    if p['type'] in ('os', 'aponevrose'): continue
    Pp = tab(p['P'], np.float32, p['nv'] * 3).reshape(-1, 3).astype(float)
    Jp = tab(p['J'], np.uint8, p['nv'] * 4).reshape(-1, 4).astype(int)
    Wp = tab(p['W'], np.float32, p['nv'] * 4).reshape(-1, 4).astype(float)
    Cp = tab(p['C'], np.float32, p['nv']).astype(float)
    for cote in ([0, 1] if p['pair'] else [0]):
        Q = Pp.copy(); Jc = Jp
        if cote: Q[:, 0] *= -1; Jc = JUMEAU[Jp]
        sl = slice(None, None, 3)   # un sommet sur trois suffit
        P.append(Q[sl]); J.append(Jc[sl]); W.append(Wp[sl]); C.append(Cp[sl]); NOM += [p['nom'] + ('.D' if cote else '')] * len(Q[sl])
P, J, W, C = map(np.concatenate, (P, J, W, C)); NOM = np.array(NOM)
wm = (W * MAIN[J]).sum(1)
main_v = wm > 0.5
cote_v = np.sign((W * COTE[J][:, :] ).sum(1))   # +1 gauche, -1 droite

def poser(dq):
    R = dq[J, 0:4]; D = dq[J, 4:8]
    qr = (W[..., None] * R).sum(1); qd = (W[..., None] * D).sum(1)
    l = 1 / np.maximum(np.linalg.norm(qr, axis=1), 1e-9); qr *= l[:, None]; qd *= l[:, None]
    v, w = qr[:, :3], qr[:, 3:4]
    return P + 2 * np.cross(v, np.cross(v, P) + w * P) + 2 * (w * qd[:, :3] - qd[:, 3:4] * v + np.cross(v, qd[:, :3]))

def axe(m):
    x, y, z, w = m['q']
    R = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)], [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)], [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]])
    return np.array(m['p']), R[:, 1], m['s'][1] / 2, m['s'][0]

def ecart(X, m):
    c, d, demi, r = axe(m)
    t = np.clip((X - c) @ d, -demi, demi)
    return np.linalg.norm(X - (c + t[:, None] * d), axis=1) - r

print(H['spec'], '-', H['images'], 'images')
pire = {'mainG': [], 'mainD': [], 'corps': []}
for f in range(0, H['images'], PAS):
    X = poser(DQ[f]); mats = [m for m in H['materiel'][f] if m['forme'] == 'cylindre' and m['s'][1] > 6 * m['s'][0] and not m.get('hors')]
    if not mats: continue
    lig = f'{f:4d}'
    for nom, sg in (('G', 1), ('D', -1)):
        sel = main_v & (cote_v == sg)
        e = min((ecart(X[sel], m).min(), i) for i, m in enumerate(mats))
        pire['main' + nom].append(e[0]); lig += f'  main {nom} {e[0] * 100:+5.1f} cm'
    corps = ~main_v
    longues = [m for m in mats if m['s'][1] > 0.5]
    if longues:
        es = [ecart(X[corps], m) for m in longues]; k = int(np.argmin([e.min() for e in es])); e = es[k]
        i = int(np.argmin(e)); pire['corps'].append(e[i]); lig += f'  corps {e[i] * 100:+5.1f} cm ({NOM[corps][i]})'
    print(lig)
print('mains : écart max', {k: round(max(v) * 100, 1) for k, v in pire.items() if v and k.startswith('main')}, 'cm ; min',
      {k: round(min(v) * 100, 1) for k, v in pire.items() if v and k.startswith('main')}, 'cm')
if pire['corps']: print('corps : entrée max', round(min(pire['corps']) * 100, 1), 'cm')
