# Compare un mouvement du moteur à sa référence (la vidéo SmartWorkout captée par extraire_pose.py) : à chaque phase du
# geste (départ, mi-chemin, fin), les angles des articulations et l'inclinaison du buste, côté référence et côté moteur.
#   python comparer.py <capture.npz> <export.bin> [--point …] (mêmes options que rythme.py pour lire la progression)
# Angles (degrés) : genou (180 = tendu), hanche (cuisse/buste, 180 = debout), coude (180 = tendu), épaule (bras/buste,
# 0 = bras le long du corps), buste (0 = vertical, 90 = à l'horizontale), mains : hauteur des poignets entre
# chevilles (0) et épaules (1). La capture d'une vidéo est moins sûre sur le côté caché : chaque angle est la moyenne
# des deux côtés, et les écarts de moins de ~10° ne disent rien.
import sys, json, struct, numpy as np

args = sys.argv[1:]
cap = np.load(args[0]); W = cap['monde'].copy()      # (images, 33, 3), y vers le bas
raw = open(args[1], 'rb').read(); n = struct.unpack_from('<I', raw, 0)[0]; H = json.loads(raw[4:4 + n]); B0 = 4 + n
S = H['squelette']; NB = len(S); idx = {a['nom']: i for i, a in enumerate(S)}
DQ = np.frombuffer(raw, np.float32, H['images'] * NB * 8, B0 + H['DQ']).reshape(H['images'], NB, 8).astype(float)
U = np.array(H['U'])

# Combler les images sans pose
for i in range(W.shape[1]):
    for k in range(3):
        x = W[:, i, k]; ok = np.isfinite(x)
        if ok.any() and not ok.all(): W[:, i, k] = np.interp(np.arange(len(x)), np.flatnonzero(ok), x[ok])

def ang(a, b, c):
    u, v = a - b, c - b
    return np.degrees(np.arccos(np.clip((u * v).sum(-1) / (np.linalg.norm(u, axis=-1) * np.linalg.norm(v, axis=-1) + 1e-9), -1, 1)))

def mesures(J, haut):
    """J : dict de points (…, 3) ; haut : vecteur vertical (vers le haut)."""
    out = {}
    for c in 'GD':
        out.setdefault('genou', []).append(ang(J['hanche' + c], J['genou' + c], J['cheville' + c]))
        out.setdefault('hanche', []).append(ang(J['epaule' + c], J['hanche' + c], J['genou' + c]))
        out.setdefault('coude', []).append(ang(J['epaule' + c], J['coude' + c], J['poignet' + c]))
        out.setdefault('epaule', []).append(ang(J['coude' + c], J['epaule' + c], J['hanche' + c]))
    out = {k: np.mean(v, 0) for k, v in out.items()}
    bassin = (J['hancheG'] + J['hancheD']) / 2; cou = (J['epauleG'] + J['epauleD']) / 2
    b = cou - bassin; out['buste'] = np.degrees(np.arccos(np.clip((b @ haut) / np.linalg.norm(b, axis=-1), -1, 1)))
    ch = ((J['chevilleG'] + J['chevilleD']) / 2) @ haut; ep = cou @ haut; po = ((J['poignetG'] + J['poignetD']) / 2) @ haut
    out['mains'] = (po - ch) / np.maximum(ep - ch, 1e-6)
    return out

# Référence : points MediaPipe (monde, y vers le bas)
MP = {'epaule': (11, 12), 'coude': (13, 14), 'poignet': (15, 16), 'hanche': (23, 24), 'genou': (25, 26), 'cheville': (27, 28)}
Jr = {}
for k, (g, d) in MP.items(): Jr[k + 'G'] = W[:, g]; Jr[k + 'D'] = W[:, d]
Mr = mesures(Jr, np.array([0, -1.0, 0]))

# Moteur : centres des os posés
def tr(f, i, P):
    r, d = DQ[f, i, :4], DQ[f, i, 4:]; v, w = r[:3], r[3]
    return P + 2 * np.cross(v, np.cross(v, P) + w * P) + 2 * (w * d[:3] - d[3] * v + np.cross(v, d[:3]))
OS = {'epaule': 'humerus', 'coude': 'ulna', 'poignet': 'main', 'hanche': 'femur', 'genou': 'tibia', 'cheville': 'pied'}
Je = {}
for k, o in OS.items():
    for c in 'GD':
        i = idx[f'{o}.{c}']; Je[k + c] = np.array([tr(f, i, np.array(S[i]['centre'])) for f in range(H['images'])])
Me = mesures(Je, np.array([0, 1.0, 0]))

# Progression de la référence : celle que rythme.py lit (même point suivi)
sys.argv = ['rythme.py', args[0], '/dev/null'] + args[2:]
import io, contextlib, runpy
with contextlib.redirect_stdout(io.StringIO()):
    g = runpy.run_path(__file__.rsplit('/', 1)[0] + '/rythme.py')
ur = g['h']; bas, haut_ = np.percentile(ur, 97), np.percentile(ur, 3); ur = np.clip((bas - ur) / (bas - haut_), 0, 1)
if np.median(ur[:4]) > 0.5: ur = 1 - ur
umax = U.max()
print(H['spec'], '— référence', len(ur), 'images, moteur', H['images'], 'images')
print(f"{'':8}" + ''.join(f'{p:>22}' for p in ('départ', 'mi-chemin', 'fin du geste')))
print(f"{'':8}" + ''.join(f'{"SW  moteur  écart":>22}' for _ in range(3)))
for k in ('genou', 'hanche', 'buste', 'coude', 'epaule', 'mains'):
    lig = f'{k:8}'
    for cible in (0.0, 0.5, 1.0):
        sr = np.abs(ur - cible) < 0.08; se = np.abs(U / umax - cible) < 0.08
        if not sr.any(): sr = np.argsort(np.abs(ur - cible))[:3]
        if not se.any(): se = np.argsort(np.abs(U / umax - cible))[:3]
        a, b = np.median(Mr[k][sr]), np.median(Me[k][se])
        fmt = (lambda x: f'{x:5.2f}') if k == 'mains' else (lambda x: f'{x:5.0f}')
        lig += f'{fmt(a):>10}{fmt(b):>7}{fmt(b - a):>6}'
    print(lig)
