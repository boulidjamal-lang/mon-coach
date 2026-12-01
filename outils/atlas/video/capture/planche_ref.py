# Planche de comparaison : en haut la référence (vidéo SmartWorkout) au départ, à mi-chemin et à la fin du geste ; en
# bas les mêmes phases du moteur (images rendues par scene.py). Pour contrôler à l'œil, à côté de comparer.py.
#   python planche_ref.py <video.mp4> <capture.npz> <rythme options…> -- <image départ> <image mi-chemin> <image fin> <sortie.png>
import sys, io, contextlib, runpy, numpy as np, cv2
i = sys.argv.index('--'); a, b = sys.argv[1:i], sys.argv[i + 1:]
vid, npz, opts = a[0], a[1], a[2:]
sys.argv = ['rythme.py', npz, '/dev/null'] + opts
with contextlib.redirect_stdout(io.StringIO()):
    g = runpy.run_path(__file__.rsplit('/', 1)[0] + '/rythme.py')
h = g['h']; bas, haut = np.percentile(h, 97), np.percentile(h, 3); u = np.clip((bas - h) / (bas - haut), 0, 1)
if np.median(u[:4]) > 0.5: u = 1 - u
p = int(np.argmax(u)); m = next(k for k in range(p, -1, -1) if u[k] <= 0.5)
d = next((k for k in range(m, -1, -1) if u[k] < 0.05), 0)
cap = cv2.VideoCapture(vid); imgs = []
for k in (d, m, p):
    cap.set(cv2.CAP_PROP_POS_FRAMES, k); ok, im = cap.read(); imgs.append(im)
H = 360
haut_ = [cv2.resize(im, (int(im.shape[1] * H / im.shape[0]), H)) for im in imgs]
bas_ = []
for f in b[:3]:
    im = cv2.imread(f, cv2.IMREAD_UNCHANGED); im = cv2.resize(im, (H, H))
    fond = np.zeros((H, H, 3), np.float32); fond[:] = (0x21, 0x1a, 0x17)
    al = im[:, :, 3:4].astype(np.float32) / 255; bas_.append((im[:, :, :3] * al + fond * (1 - al)).astype(np.uint8))
L1 = np.hstack(haut_); L2 = np.hstack(bas_)
w = max(L1.shape[1], L2.shape[1])
pad = lambda x: np.hstack([x, np.zeros((x.shape[0], w - x.shape[1], 3), np.uint8)])
cv2.imwrite(b[3], np.vstack([pad(L1), pad(L2)]))
print('référence : images', d, m, p)
