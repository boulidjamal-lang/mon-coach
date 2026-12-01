# Vidéo d'exercice : corps MakeHuman (CC0) animé par un mouvement capté (extraire_pose.py), rendu dans Blender.
#   python scene_mh.py -- <dossier base MakeHuman> <outils (mh.py)> <capture.npz> <sortie> <images "0-146" ou "40">
# Réglages (variables d'environnement) : FORMAT=540,720  ECH=16  POING=1.0 (fermeture des doigts)
#   SUPI=1 (paumes tournées vers l'avant), VUE=face|trois-quarts|profil
import sys, os, json, math
import numpy as np, bpy
from mathutils import Vector, Matrix, Quaternion

MH, OUTILS, CAPTURE, SORTIE, IMAGES = sys.argv[-5:]
sys.path.insert(0, OUTILS)
from mh import Base
RL, RH = [int(x) for x in os.environ.get('FORMAT', '540,720').split(',')]
ECH = int(os.environ.get('ECH', '16'))
os.makedirs(SORTIE, exist_ok=True)

# ---------- Le corps ----------
B = Base(MH)
RECETTE = {'caucasian-male-young': 1.0, 'universal-male-young-maxmuscle-averageweight': 1.5, 'hip-scale-horiz-decr': 1.0,
           'torso-vshape-incr': 0.5, 'measure-neck-circ-incr': 1.0, 'torso-muscle-pectoral-incr': 1.0, 'torso-muscle-dorsi-incr': 0.6,
           'stomach-tone-incr': 1.0, 'pelvis-tone-incr': 0.6, 'l-upperarm-shoulder-muscle-incr': 0.8, 'r-upperarm-shoulder-muscle-incr': 0.8,
           'l-upperarm-muscle-incr': 0.8, 'r-upperarm-muscle-incr': 0.8, 'l-lowerarm-muscle-incr': 0.6, 'r-lowerarm-muscle-incr': 0.6,
           'l-upperleg-muscle-incr': 0.6, 'r-upperleg-muscle-incr': 0.6, 'l-lowerleg-muscle-incr': 0.6, 'r-lowerleg-muscle-incr': 0.6}
RECETTE = {k: v for k, v in RECETTE.items() if os.path.exists(os.path.join(MH, k + '.target'))}
V = B.forme(RECETTE)
VB = np.stack([V[:, 0], -V[:, 2], V[:, 1]], 1) * 0.1           # décimètres, y en haut -> mètres, z en haut, face vers -y
VB[:, 2] -= VB[[i for f, g in zip(B.F, B.G) if g == 'body' for i in f]][:, 2].min()
faces = [f for f, g in zip(B.F, B.G) if g == 'body']
yeux = [f for f, g in zip(B.F, B.G) if g in ('helper-l-eye', 'helper-r-eye')]
util = np.array(sorted(set(i for f in faces + yeux for i in f)))
rang = -np.ones(len(VB), np.int64); rang[util] = np.arange(len(util))

bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
me = bpy.data.meshes.new('corps')
me.from_pydata(VB[util].tolist(), [], [[int(rang[i]) for i in f] for f in faces + yeux])
me.update()
for p in me.polygons: p.use_smooth = True
corps = bpy.data.objects.new('corps', me); sc.collection.objects.link(corps)
nb_corps = len(faces)
for k, p in enumerate(me.polygons): p.material_index = 0 if k < nb_corps else 1

def J(nom): return Vector(B.joint(VB, nom))

# ---------- Le squelette MakeHuman et ses poids ----------
arm = bpy.data.armatures.new('os'); rig = bpy.data.objects.new('rig', arm); sc.collection.objects.link(rig)
bpy.context.view_layer.objects.active = rig
bpy.ops.object.mode_set(mode='EDIT')
for nom, b in B.os.items():
    e = arm.edit_bones.new(nom); e.head = J(b['head']); e.tail = J(b['tail'])
    if (e.tail - e.head).length < 1e-4: e.tail = e.head + Vector((0, 0, 0.01))
for nom, b in B.os.items():
    if b.get('parent'): arm.edit_bones[nom].parent = arm.edit_bones[b['parent']]
bpy.ops.object.mode_set(mode='OBJECT')
for nom, liste in B.poids.items():
    g = corps.vertex_groups.new(name=nom)
    for i, w in liste:
        if rang[i] >= 0: g.add([int(rang[i])], float(w), 'REPLACE')
mod = corps.modifiers.new('os', 'ARMATURE'); mod.object = rig; mod.use_deform_preserve_volume = True
corps.parent = rig

# ---------- Matières : peau, short, biceps (muscle travaillé) en rouge ----------
Vk = VB[util]
coul = me.color_attributes.new('teinte', 'FLOAT_COLOR', 'POINT')
hanche = (J('upperleg01.L____head').z + J('upperleg01.R____head').z) / 2
poids_bras = np.zeros(len(Vk))
for nom in [n for n in B.poids if n.startswith(('upperarm', 'lowerarm', 'wrist', 'finger', 'metacarpal', 'shoulder'))]:
    for i, w in B.poids.get(nom, []):
        if rang[i] >= 0: poids_bras[rang[i]] += w
# Biceps : face avant du bras, entre le tiers haut et le pli du coude (géométrie du repos).
biceps = np.zeros(len(Vk))
for c in ('L', 'R'):
    ep, co = np.array(J('upperarm01.' + c + '____head')), np.array(J('lowerarm01.' + c + '____head'))
    ax = co - ep; Lb = np.linalg.norm(ax); ax /= Lb
    u = (Vk - ep) @ ax / Lb; Pp = ep + np.clip(u, 0, 1)[:, None] * Lb * ax; r = Vk - Pp; dist = np.linalg.norm(r, axis=1)
    avant = -(r[:, 1]) / (dist + 1e-9)
    t = np.clip((u - 0.25) / 0.15, 0, 1) * np.clip((0.97 - u) / 0.12, 0, 1) * np.clip((avant - 0.15) / 0.45, 0, 1) * (dist < 0.075)
    biceps = np.maximum(biceps, t)
PEAU, SHORT, ROUGE = np.array([0.66, 0.45, 0.34]), np.array([0.06, 0.07, 0.09]), np.array([0.78, 0.12, 0.10])
for k, v in enumerate(Vk):
    c = PEAU
    if hanche - 0.24 < v[2] < hanche + 0.07 and poids_bras[k] < 0.05: c = SHORT
    elif biceps[k] > 0: c = PEAU * (1 - biceps[k]) + ROUGE * biceps[k]
    coul.data[k].color = (*c, 1)
def matiere(nom, couleur=None, rugosite=0.55, attribut=None, sss=0.0):
    m = bpy.data.materials.new(nom); m.use_nodes = True
    bsdf = m.node_tree.nodes['Principled BSDF']; bsdf.inputs['Roughness'].default_value = rugosite
    if attribut:
        a = m.node_tree.nodes.new('ShaderNodeAttribute'); a.attribute_name = attribut
        m.node_tree.links.new(a.outputs['Color'], bsdf.inputs['Base Color'])
    else: bsdf.inputs['Base Color'].default_value = (*couleur, 1)
    if sss: bsdf.inputs['Subsurface Weight'].default_value = sss; bsdf.inputs['Subsurface Radius'].default_value = (0.02, 0.008, 0.005)
    return m
me.materials.append(matiere('peau', attribut='teinte', rugosite=0.5, sss=0.15))
me.materials.append(matiere('yeux', (0.04, 0.03, 0.03), 0.2))
sub = corps.modifiers.new('lisse', 'SUBSURF'); sub.levels = 1; sub.render_levels = 1

# ---------- Haltères (dans les mains) ----------
def haltere(nom):
    fer = matiere('fonte-' + nom, (0.05, 0.05, 0.055), 0.35); chrome = matiere('acier-' + nom, (0.6, 0.6, 0.62), 0.25)
    bpy.ops.mesh.primitive_cylinder_add(vertices=24, radius=0.016, depth=0.15, rotation=(0, math.pi / 2, 0))
    barre = bpy.context.object; barre.data.materials.append(chrome)
    morceaux = [barre]
    for s in (-1, 1):
        bpy.ops.mesh.primitive_cylinder_add(vertices=6, radius=0.075, depth=0.06, location=(s * 0.105, 0, 0), rotation=(0, math.pi / 2, 0))
        o = bpy.context.object; o.data.materials.append(fer); morceaux.append(o)
    bpy.ops.object.select_all(action='DESELECT')
    for o in morceaux: o.select_set(True)
    bpy.context.view_layer.objects.active = barre; bpy.ops.object.join()
    h = bpy.context.object; h.name = nom
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    for p in h.data.polygons: p.use_smooth = True
    return h

# ---------- Le mouvement capté, ramené dans le repère du corps ----------
d = np.load(CAPTURE); W, E = d['monde'], d['ecran']
def lisse(x, s=2.0):
    k = np.exp(-0.5 * (np.arange(-6, 7) / s) ** 2); k /= k.sum(); xp = np.pad(x, ((6, 6),) + ((0, 0),) * (x.ndim - 1), mode='edge')
    return np.apply_along_axis(lambda c: np.convolve(c, k, 'valid'), 0, xp)
CADRE = [float(x) for x in os.environ.get('CADRE', '960,1218').split(',')]
W, P = lisse(W), lisse(E[..., :2] * np.array(CADRE))
# Repère du corps capté (moyen sur la vidéo) : gauche de la personne, dos, haut.
lat = (W[:, 11] - W[:, 12]).mean(0); lat /= np.linalg.norm(lat)
haut = ((W[:, 11] + W[:, 12]) / 2 - (W[:, 23] + W[:, 24]) / 2).mean(0); haut -= (haut @ lat) * lat; haut /= np.linalg.norm(haut)
dos = np.cross(haut, lat)
if os.environ.get('INVERSE_PROF') == '1': dos = -dos
def direction(a, b):
    # Hauteur : par l'image (la caméra est droite, la hauteur s'y lit sans erreur de profondeur), sur la longueur du segment ;
    # cap horizontal : par la pose 3D.
    dy = P[:, b, 1] - P[:, a, 1]
    L = np.percentile(np.linalg.norm(P[:, b] - P[:, a], axis=1), 97)
    c = np.clip(dy / L, -1, 1)                                          # cosinus de l'angle avec la verticale descendante
    v = W[:, b] - W[:, a]
    hz = np.stack([v @ lat, v @ dos], 1); hz /= np.linalg.norm(hz, axis=1, keepdims=True) + 1e-9
    s = np.sqrt(1 - c ** 2)
    return np.stack([hz[:, 0] * s, hz[:, 1] * s, -c], 1)              # repère Blender : x gauche, y dos, z haut
DIRS = {'bras.L': direction(11, 13), 'avbras.L': direction(13, 15), 'bras.R': direction(12, 14), 'avbras.R': direction(14, 16)}
# Exercice symétrique (les deux bras ensemble) : le bras le mieux vu par la caméra de la référence sert aux deux,
# en miroir (la profondeur du bras caché est peu sûre). SYM=L, SYM=R, ou SYM= (vide) pour garder chaque bras.
SYM = os.environ.get('SYM', 'auto')
if SYM == 'auto': SYM = 'R' if d['vis'][:, [12, 14, 16]].mean() >= d['vis'][:, [11, 13, 15]].mean() else 'L'
if SYM in ('L', 'R'):
    autre = 'R' if SYM == 'L' else 'L'
    for seg in ('bras', 'avbras'): DIRS[seg + '.' + autre] = DIRS[seg + '.' + SYM] * np.array([-1, 1, 1])
NB = len(W)
# Segments tenus immobiles par l'exercice (curl : le bras reste le long du corps) : leur direction médiane sur la
# vidéo, au lieu du point capté image par image (le coude capté saute quand l'avant-bras passe devant lui).
for seg in filter(None, os.environ.get('FIXE', 'bras').split(',')):
    for c in ('L', 'R'):
        m = np.median(DIRS[seg + '.' + c], 0); DIRS[seg + '.' + c] = np.tile(m / np.linalg.norm(m), (NB, 1))
# Flexion du coude par la hauteur du poignet sous l'épaule (deux points sûrs), bras fixe : le poignet descend de
# Lb·cos(bras) + La·cos(avant-bras) sous l'épaule ; la hauteur la plus grande sur la vidéo est le bras tendu.
FLEXION = {}
if os.environ.get('FLEXION_POIGNET', '1') == '1':
    Lb = (J('lowerarm01.L____head') - J('upperarm01.L____head')).length; La = (J('wrist.L____head') - J('lowerarm01.L____head')).length
    for c, (ep, po) in (('L', (11, 15)), ('R', (12, 16))):
        h = P[:, po, 1] - P[:, ep, 1]; h = h / np.percentile(h, 98)
        cb = -DIRS['bras.' + c][0][2]
        FLEXION[c] = np.arccos(np.clip((h * (Lb * cb + La) - Lb * cb) / La, -1, 1))
    if SYM in ('L', 'R'): FLEXION['R' if SYM == 'L' else 'L'] = FLEXION[SYM]

# ---------- Pose image par image ----------
pb = rig.pose.bones
def viser(nom_os, debut, fin, cible):
    """Tourne l'os pour que le segment debut->fin (articulations du repos) suive la direction voulue."""
    bpy.context.view_layer.update()
    b = pb[nom_os]
    Mc = rig.matrix_world.inverted() @ b.matrix                         # repère actuel de l'os (armature)
    tete_d, tete_f = pb[debut].head, pb[fin].head
    actuel = (tete_f - tete_d).normalized()
    q = actuel.rotation_difference(Vector(cible).normalized())
    R = (q.to_matrix() @ Mc.to_3x3()).to_4x4(); R.translation = Mc.translation
    b.matrix = R
def tourner_autour(nom_os, angle):
    b = pb[nom_os]; b.rotation_mode = 'QUATERNION'
    b.rotation_quaternion = b.rotation_quaternion @ Quaternion((0, 1, 0), angle)
def poser(t):
    for b in pb: b.matrix_basis = Matrix.Identity(4)
    for c, sg in (('L', 1), ('R', -1)):
        dv = Vector(DIRS['bras.' + c][t]); dv.x += sg * float(os.environ.get('ECART', '0.12')); dv.normalize()
        viser('upperarm01.' + c, 'upperarm01.' + c, 'lowerarm01.' + c, dv)
        fa = Vector(DIRS['avbras.' + c][t])
        if os.environ.get('CHARNIERE', '1') == '1':
            # Le coude est une charnière : l'avant-bras reste dans le plan du bras perpendiculaire à l'axe gauche-droite
            # (bras en rotation neutre) ; l'angle de flexion capté est gardé.
            u = dv.normalized(); axe = Vector((1, 0, 0)); axe = (axe - axe.dot(u) * u).normalized()
            plie = float(FLEXION[c][t]) if c in FLEXION else math.acos(max(-1, min(1, u.dot(fa.normalized()))))
            vers_avant = axe.cross(u).normalized()
            if vers_avant.y > 0: vers_avant = -vers_avant
            fa = u * math.cos(plie) + vers_avant * math.sin(plie)
        viser('lowerarm01.' + c, 'lowerarm01.' + c, 'wrist.' + c, fa)
        if os.environ.get('SUPI', '1') == '1':
            # Supination : le pouce tourné vers l'extérieur (paume vers l'avant bras tendu, vers soi en haut du curl).
            bpy.context.view_layer.update()
            axe = (pb['wrist.' + c].head - pb['lowerarm01.' + c].head).normalized()
            largeur = (pb['finger2-1.' + c].head - pb['finger5-1.' + c].head)
            largeur = (largeur - largeur.dot(axe) * axe).normalized()
            dehors = Vector((sg, 0, 0)); dehors = (dehors - dehors.dot(axe) * axe).normalized()
            ang = largeur.angle(dehors); signe = 1 if axe.dot(largeur.cross(dehors)) > 0 else -1
            b = pb['lowerarm02.' + c]; Mc = rig.matrix_world.inverted() @ b.matrix
            R = (Quaternion(axe, signe * ang).to_matrix() @ Mc.to_3x3()).to_4x4(); R.translation = Mc.translation; b.matrix = R
        # Les doigts fermés sur la poignée.
        k = float(os.environ.get('POING', '1.0'))
        for f in range(2, 6):
            for s, a in ((1, 1.25), (2, 1.35), (3, 0.9)):
                o = pb.get(f'finger{f}-{s}.{c}')
                if o: o.rotation_mode = 'XYZ'; o.rotation_euler = (a * k * (float(os.environ.get('SENS_POING_' + c, '-1'))), 0, 0)
        for s, a in ((2, 0.5), (3, 0.6)):
            o = pb.get(f'finger1-{s}.{c}')
            if o: o.rotation_mode = 'XYZ'; o.rotation_euler = (a * k * (float(os.environ.get('SENS_POING_' + c, '-1'))), 0, 0)
    bpy.context.view_layer.update()

# Haltères : recalés à chaque image sur la main (centre de la paume fermée, barre en travers de la main).
HALTERES = {c: haltere('haltere.' + c) for c in ('L', 'R')}
def placer_halteres():
    bpy.context.view_layer.update()
    for c, h in HALTERES.items():
        i2, i5 = pb['finger2-1.' + c].head, pb['finger5-1.' + c].head
        axe_main = (i2 - i5).normalized()
        poignet = pb['wrist.' + c].head
        vers_doigts = ((i2 + i5) / 2 - poignet).normalized()
        paume_n = axe_main.cross(vers_doigts).normalized()
        centre = (i2 + i5) / 2 + vers_doigts * float(os.environ.get('AVANCE_HALTERE', '0.025')) + paume_n * float(os.environ.get('PAUME_HALTERE', '0.0'))
        R = Vector((1, 0, 0)).rotation_difference(axe_main).to_matrix().to_4x4(); R.translation = rig.matrix_world @ centre
        h.matrix_world = R
if os.environ.get('DIAG'):
    for t in (0, 56):
        poser(t); bpy.context.view_layer.update()
        for c in ('L', 'R'):
            ax = (pb['wrist.' + c].head - pb['lowerarm01.' + c].head).normalized()
            pouce = (pb['finger2-1.' + c].head - pb['finger5-1.' + c].head).normalized()
            print('DIAG', t, c, 'avant-bras', [round(x, 2) for x in ax], 'pouce', [round(x, 2) for x in pouce])

# ---------- Décor, lumière, caméra ----------
monde = bpy.data.worlds.new('monde'); sc.world = monde; monde.use_nodes = True
fond = monde.node_tree.nodes['Background']; fond.inputs['Color'].default_value = (0.11, 0.12, 0.14, 1); fond.inputs['Strength'].default_value = 0.6
bpy.ops.mesh.primitive_plane_add(size=30); sol = bpy.context.object
sol.data.materials.append(matiere('sol', (0.11, 0.12, 0.14), 0.9)); sol.is_shadow_catcher = True
def lumiere(nom, pos, energie, taille, couleur=(1, 1, 1)):
    l = bpy.data.lights.new(nom, 'AREA'); l.energy = energie; l.size = taille; l.color = couleur
    o = bpy.data.objects.new(nom, l); sc.collection.objects.link(o); o.location = pos
    o.rotation_euler = (Vector((0, 0, 1.1)) - Vector(pos)).to_track_quat('-Z', 'Y').to_euler()
lumiere('cle', (-1.8, -2.4, 2.6), 480, 1.6, (1.0, 0.96, 0.92))
lumiere('douce', (2.4, -1.8, 1.6), 180, 2.2, (0.85, 0.9, 1.0))
lumiere('contre', (0.6, 2.6, 2.4), 420, 1.2)
VUE = os.environ.get('VUE', 'trois-quarts')
pos_cam = {'face': (0, -4.2, 1.15), 'trois-quarts': (-1.6, -3.9, 1.2), 'profil': (-4.2, 0, 1.15)}[VUE]
cd = bpy.data.cameras.new('cam'); cd.lens = 62; cam = bpy.data.objects.new('cam', cd); sc.collection.objects.link(cam)
cible_cam = (0, 0, 0.98)
if os.environ.get('CAM'):
    _c = [float(x) for x in os.environ['CAM'].split(',')]; pos_cam, cible_cam = tuple(_c[:3]), tuple(_c[3:6])
    if len(_c) > 6: cd.lens = _c[6]
cam.location = pos_cam; cam.rotation_euler = (Vector(cible_cam) - Vector(pos_cam)).to_track_quat('-Z', 'Y').to_euler()
sc.camera = cam
sc.render.engine = 'CYCLES'; sc.cycles.device = 'CPU'; sc.cycles.samples = ECH; sc.cycles.use_denoising = True
sc.render.resolution_x, sc.render.resolution_y = RL, RH; sc.render.film_transparent = True
sc.view_settings.view_transform = 'AgX'

# ---------- Rendu ----------
if '-' in IMAGES: a, b = [int(x) for x in IMAGES.split('-')]; liste = range(a, b + 1)
else: liste = [int(x) for x in IMAGES.split(',')]
for t in liste:
    poser(min(t, NB - 1)); placer_halteres()
    sc.render.filepath = os.path.join(SORTIE, f'f{t:03d}.png')
    bpy.ops.render.render(write_still=True)
    print('image', t, flush=True)
