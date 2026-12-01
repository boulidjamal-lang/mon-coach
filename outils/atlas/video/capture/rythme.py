# Rythme d'une répétition captée : progression u (0 = départ, 1 = fin du geste du moteur) image par image, lue sur la
# hauteur d'un point de la capture.
#   python rythme.py <capture.npz> <sortie.json> [--point 16,12 | --point 24 | --point auto] [--max 1] [--pause 8]
#   --point : point suivi et son repère (16,12 = poignet droit sous l'épaule droite, pour le curl) ; « auto » (défaut) :
#             le point qui bouge le plus à l'écran (hanches au squat, poignets au développé…), le long de sa
#             direction de mouvement ; « 24 » : ce point-là (hanche droite), de la même façon
#   --max   : jusqu'où va le geste du moteur en haut (1 = tout son geste ; 0.8 = s'arrêter avant, pour le curl)
#   --pause : images gardées immobiles en bas, au début et à la fin (8 à 25 images/s = un tiers de seconde)
# Le sens se règle seul : la position de la capture à sa première image est le départ (u = 0).
# La capture tremble (membre qui passe devant le corps) : seules les durées de la répétition sont gardées (montée,
# temps à la fin du geste, retour), et la courbe est refaite douce.
import sys, json, numpy as np
args = sys.argv[1:]
def opt(nom, defaut):
    return args[args.index(nom) + 1] if nom in args else defaut
d = np.load(args[0]); E = d['ecran']
UMAX, PAUSE = float(opt('--max', '1')), int(opt('--pause', '8'))

def lisse(x, s):
    r = int(3 * s) + 1; k = np.exp(-0.5 * (np.arange(-r, r + 1) / s) ** 2); k /= k.sum()
    return np.convolve(np.pad(x, r, mode='edge'), k, 'valid')
POINTS = {0: 'nez', 11: 'épaule g', 12: 'épaule d', 13: 'coude g', 14: 'coude d', 15: 'poignet g', 16: 'poignet d',
          23: 'hanche g', 24: 'hanche d', 25: 'genou g', 26: 'genou d', 27: 'cheville g', 28: 'cheville d'}
# Images où la pose n'a pas été trouvée : comblées entre leurs voisines.
E = E.copy()
for i in range(E.shape[1]):
    for k in range(E.shape[2]):
        x = E[:, i, k]; ok = np.isfinite(x)
        if ok.any() and not ok.all(): E[:, i, k] = np.interp(np.arange(len(x)), np.flatnonzero(ok), x[ok])
choix = opt('--point', 'auto')
if choix == 'auto' or ',' not in choix:
    # chaque point suivi le long de sa direction de mouvement à l'écran (verticale au squat, en biais à la presse)
    sig, amp = {}, {}
    for i in (POINTS if choix == 'auto' else [int(choix)]):
        xy = np.stack([lisse(E[:, i, 0], 2.0), lisse(E[:, i, 1], 2.0)], 1); xy -= xy.mean(0)
        d = np.linalg.svd(xy, full_matrices=False)[2][0]; d = d if d[1] >= 0 else -d
        sig[i] = xy @ d; amp[i] = np.percentile(sig[i], 97) - np.percentile(sig[i], 3)
    pt = max(amp, key=amp.get); h = sig[pt]
    print('point suivi :', POINTS[pt], '(écart', round(float(amp[pt]), 3), 'de l\'image)')
else:
    pt, rep = [int(x) for x in choix.split(',')]
    h = lisse(E[:, pt, 1] - E[:, rep, 1], 2.0)
bas, haut = np.percentile(h, 97), np.percentile(h, 3)
u = np.clip((bas - h) / (bas - haut), 0, 1)
if np.median(u[:4]) > 0.5: u = 1 - u   # la capture commence à l'autre bout : c'est lui le départ

# Les durées de la répétition captée (montée, temps en haut, descente) ; la courbe elle-même est refaite douce : la
# capture tremble quand l'avant-bras passe devant le corps (arrêts, retours en arrière qui se verraient).
def passe(u, seuil, depuis=0, sens=1):
    i = depuis
    while 0 <= i < len(u) and (u[i] < seuil if sens > 0 else u[i] >= seuil): i += 1
    return i
p = int(np.argmax(u))
# la répétition autour du point le plus loin : ses passages à 10 % et 90 % (à défaut, le bord de la capture)
m0 = next((i for i in range(p, -1, -1) if u[i] < 0.1), 0); m1 = next(i for i in range(m0, p + 1) if u[i] >= 0.9)
d1 = next((i for i in range(p, len(u)) if u[i] < 0.1), len(u) - 1); d0 = next(i for i in range(d1, p - 1, -1) if u[i] >= 0.9)
# Sur une courbe douce (cosinus), le passage de 10 % à 90 % prend 59 % du geste ; ce qui est au-delà de 90 % est encore
# du mouvement (20 % du geste de chaque côté), pas un arrêt. (Le curl fait avant ce calcul comptait 80 % : --ancien.)
k = 0.8 if '--ancien' in args else 0.59
montee, descente = (m1 - m0) / k, (d1 - d0) / k
haut_ = d0 - m1 if '--ancien' in args else max(0, int(round(d0 - m1 - (1 - k) / 2 * (montee + descente))))
doux = lambda n: (1 - np.cos(np.linspace(0, np.pi, max(2, int(round(n)))))) / 2
u = np.concatenate([np.zeros(PAUSE), doux(montee), np.ones(max(0, haut_)), doux(descente)[::-1], np.zeros(PAUSE)])
print('capté : montée', m1 - m0, 'images (10→90 %), haut', haut_, ', descente', d1 - d0)
u = u * UMAX
json.dump([round(float(x), 4) for x in u], open(args[1], 'w'))
print(len(u), 'images ; haut', round(float(u.max()), 2))
