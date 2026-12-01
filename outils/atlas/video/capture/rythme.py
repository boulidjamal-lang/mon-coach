# Rythme d'une répétition captée : progression u (0 = départ, 1 = fin du mouvement) image par image, lue sur la
# hauteur d'un point (le poignet sous l'épaule pour un curl), lissée et ramenée entre 0 et 1.
#   python rythme.py <capture.npz> <sortie.json> [point,repère : 16,12 = poignet droit sous l'épaule droite]
import sys, json, numpy as np
d = np.load(sys.argv[1]); E = d['ecran']
pt, rep = [int(x) for x in (sys.argv[3] if len(sys.argv) > 3 else '16,12').split(',')]
h = E[:, pt, 1] - E[:, rep, 1]
k = np.exp(-0.5 * (np.arange(-6, 7) / 2.0) ** 2); k /= k.sum()
h = np.convolve(np.pad(h, 6, mode='edge'), k, 'valid')
bas, haut = np.percentile(h, 97), np.percentile(h, 3)
u = np.clip((bas - h) / (bas - haut), 0, 1)
json.dump([round(float(x), 4) for x in u], open(sys.argv[2], 'w'))
print(len(u), 'images ; u max', round(float(u.max()), 2), '; images en haut', int((u > 0.9).sum()))
