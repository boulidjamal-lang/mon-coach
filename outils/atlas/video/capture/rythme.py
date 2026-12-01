# Rythme d'une répétition captée : progression u (0 = départ, 1 = fin du geste du moteur) image par image, lue sur la
# hauteur d'un point (le poignet sous l'épaule pour un curl).
#   python rythme.py <capture.npz> <sortie.json> [--point 16,12] [--max 0.8] [--pause 8]
#   --point : point suivi et son repère (16,12 = poignet droit sous l'épaule droite)
#   --max   : jusqu'où va le geste du moteur en haut (1 = tout son geste ; 0.8 = s'arrêter avant)
#   --pause : images gardées immobiles en bas, au début et à la fin (8 à 25 images/s = un tiers de seconde)
# La capture tremble quand l'avant-bras passe devant le corps : la montée est rendue croissante et la descente
# décroissante (plus d'arrêt ni de retour en arrière), puis lissée.
import sys, json, numpy as np
args = sys.argv[1:]
def opt(nom, defaut):
    return args[args.index(nom) + 1] if nom in args else defaut
d = np.load(args[0]); E = d['ecran']
pt, rep = [int(x) for x in opt('--point', '16,12').split(',')]
UMAX, PAUSE = float(opt('--max', '0.8')), int(opt('--pause', '8'))

def lisse(x, s):
    r = int(3 * s) + 1; k = np.exp(-0.5 * (np.arange(-r, r + 1) / s) ** 2); k /= k.sum()
    return np.convolve(np.pad(x, r, mode='edge'), k, 'valid')
h = lisse(E[:, pt, 1] - E[:, rep, 1], 2.0)
bas, haut = np.percentile(h, 97), np.percentile(h, 3)
u = np.clip((bas - h) / (bas - haut), 0, 1)

# Les durées de la répétition captée (montée, temps en haut, descente) ; la courbe elle-même est refaite douce : la
# capture tremble quand l'avant-bras passe devant le corps (arrêts, retours en arrière qui se verraient).
def passe(u, seuil, depuis=0, sens=1):
    i = depuis
    while 0 <= i < len(u) and (u[i] < seuil if sens > 0 else u[i] >= seuil): i += 1
    return i
p = int(np.argmax(u))
m0 = next(i for i in range(p, -1, -1) if u[i] < 0.1); m1 = next(i for i in range(0, p + 1) if u[i] >= 0.9)
d0 = next(i for i in range(len(u) - 1, p - 1, -1) if u[i] >= 0.9); d1 = next(i for i in range(p, len(u)) if u[i] < 0.1)
montee, haut_, descente = (m1 - m0) / 0.8, d0 - m1, (d1 - d0) / 0.8   # 10 % -> 90 % : un peu plus que les 4/5 du geste
doux = lambda n: (1 - np.cos(np.linspace(0, np.pi, max(2, int(round(n)))))) / 2
u = np.concatenate([np.zeros(PAUSE), doux(montee), np.ones(max(0, haut_)), doux(descente)[::-1], np.zeros(PAUSE)])
print('capté : montée', m1 - m0, 'images (10→90 %), haut', haut_, ', descente', d1 - d0)
u = u * UMAX
json.dump([round(float(x), 4) for x in u], open(args[1], 'w'))
print(len(u), 'images ; haut', round(float(u.max()), 2))
