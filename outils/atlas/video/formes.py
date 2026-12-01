# Maillages du matériel (barres, bancs, machines, câbles) à partir des formes exportées par le moteur de mouvements
# (cylindre, hexa, boîte, sphère, tore, arc) : les mêmes que le rendu du mannequin (mannequin/rendre.py).
import math, bpy

def maillage(nom, P, F):
    m = bpy.data.meshes.new(nom); m.from_pydata([tuple(p) for p in P], [], [tuple(f) for f in F]); m.update()
    for p in m.polygons: p.use_smooth = True
    return m

def revolution(profil, n=48, sx=1.0, sz=1.0):
    """Profil (rayon, y) tourné autour de Y."""
    P, F = [], []
    for (r, y) in profil:
        for i in range(n):
            a = i / n * 2 * math.pi; P.append((r * math.cos(a) * sx, y, r * math.sin(a) * sz))
    m = len(profil)
    for j in range(m - 1):
        for i in range(n):
            a, b, c, d = j * n + i, j * n + (i + 1) % n, (j + 1) * n + (i + 1) % n, (j + 1) * n + i
            F.append((a, d, c, b))
    # fonds
    P.append((0, profil[0][1], 0)); P.append((0, profil[-1][1], 0)); c0, c1 = len(P) - 2, len(P) - 1
    for i in range(n):
        F.append((c0, i, (i + 1) % n)); F.append((c1, (m - 1) * n + (i + 1) % n, (m - 1) * n + i))
    return P, F

def forme_maillage(f):
    s, r = f['s'], f.get('r') or 0
    if f['forme'] == 'cylindre':
        R, h = 1.0, s[1]; rr = min(r, s[0], s[2], 0.5 * h) / max(s[0], 1e-9)   # (profil en unités de rayon)
        ry = min(r, s[0], s[2], 0.5 * h)
        prof = []
        if ry > 1e-5:
            for k in range(7): a = k / 6 * math.pi / 2; prof.append((1 - rr + rr * math.sin(a), -h / 2 + ry - ry * math.cos(a)))
            for k in range(7): a = k / 6 * math.pi / 2; prof.append((1 - rr + rr * math.cos(a), h / 2 - ry + ry * math.sin(a)))
        else: prof = [(1, -h / 2), (1, h / 2)]
        P, F = revolution(prof, 48, s[0], s[2])
        m = maillage('cyl', P, F)
        if ry <= 1e-5:
            for p in m.polygons: p.use_smooth = len(p.vertices) == 4
        return m, None
    if f['forme'] == 'hexa':
        P, F = revolution([(1, -s[1] / 2), (1, s[1] / 2)], 6, s[0], s[2]); m = maillage('hexa', P, F)
        for p in m.polygons: p.use_smooth = False
        return m, 0.004
    if f['forme'] == 'boite':
        hx, hy, hz = s[0] / 2, s[1] / 2, s[2] / 2
        P = [(-hx, -hy, -hz), (hx, -hy, -hz), (hx, hy, -hz), (-hx, hy, -hz), (-hx, -hy, hz), (hx, -hy, hz), (hx, hy, hz), (-hx, hy, hz)]
        F = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
        m = maillage('boite', P, F)
        for p in m.polygons: p.use_smooth = False
        return m, min(r, 0.5 * min(s)) * 0.999 if r > 1e-5 else min(0.0012, 0.2 * min(s))
    if f['forme'] == 'sphere':
        P, F = [], []; nu, nv = 40, 20
        for j in range(1, nv):
            b = j / nv * math.pi
            for i in range(nu): a = i / nu * 2 * math.pi; P.append((s[0] * math.sin(b) * math.cos(a), s[1] * math.cos(b), s[2] * math.sin(b) * math.sin(a)))
        for j in range(nv - 2):
            for i in range(nu): F.append((j * nu + i, j * nu + (i + 1) % nu, (j + 1) * nu + (i + 1) % nu, (j + 1) * nu + i))
        P.append((0, s[1], 0)); P.append((0, -s[1], 0)); t, bq = len(P) - 2, len(P) - 1
        for i in range(nu): F.append((t, (i + 1) % nu, i)); F.append((bq, (nv - 2) * nu + i, (nv - 2) * nu + (i + 1) % nu))
        return maillage('sphere', P, F), None
    if f['forme'] in ('tore', 'arc'):
        tube = r if r else 0.14 * s[0]; nu = 64 if f['forme'] == 'tore' else 33; nv = 16; P, F = [], []
        tot = 2 * math.pi if f['forme'] == 'tore' else math.pi
        for i in range(nu):
            a = i / (nu if f['forme'] == 'tore' else nu - 1) * tot; cx, cy = math.cos(a), math.sin(a)
            for j in range(nv): b = j / nv * 2 * math.pi; P.append(((s[0] + tube * math.cos(b)) * cx, (s[0] + tube * math.cos(b)) * cy, tube * math.sin(b)))
        for i in range(nu if f['forme'] == 'tore' else nu - 1):
            for j in range(nv):
                i2 = (i + 1) % nu
                F.append((i * nv + j, i2 * nv + j, i2 * nv + (j + 1) % nv, i * nv + (j + 1) % nv))
        if f['forme'] == 'arc':
            for i, sg in ((0, 1), (nu - 1, -1)):
                a = 0 if i == 0 else math.pi; P.append((s[0] * math.cos(a), s[0] * math.sin(a) - tube * 0.6, 0)); c = len(P) - 1
                for j in range(nv): F.append((c, i * nv + j, i * nv + (j + 1) % nv) if sg > 0 else (c, i * nv + (j + 1) % nv, i * nv + j))
        return maillage(f['forme'], P, F), None
    raise ValueError(f['forme'])

