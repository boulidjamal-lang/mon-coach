/* =====================================================================
   ATLAS MUSCULAIRE 3D D'ANQĀ — moteur d'affichage
   Un corps écorché où chaque muscle est un maillage à part entière
   (modèle : Z-Anatomy / BodyParts3D, CC BY-SA 4.0, voir assets/atlas/LISEZMOI.md).
   Écrit directement en WebGL 2, sans bibliothèque : tout le modèle tient
   dans un seul tampon de sommets, dessiné en deux appels (le côté gauche,
   puis son miroir). L'état de chaque muscle (couleur, surbrillance,
   transparence, masquage) vit dans une petite texture lue par le numéro
   de structure de chaque sommet : changer une couleur ne coûte rien.
   L'image n'est recalculée que lorsqu'elle change (rien ne tourne au repos).
   ===================================================================== */
(function () {
  'use strict';

  /* ---------- Un peu de calcul matriciel (matrices 4×4 rangées par colonnes) ---------- */
  function perspective(fovY, aspect, pres, loin) {
    const f = 1 / Math.tan(fovY / 2), d = 1 / (pres - loin);
    return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (loin + pres) * d, -1, 0, 0, 2 * loin * pres * d, 0];
  }
  function produit(a, b) {
    const r = new Array(16);
    for (let c = 0; c < 4; c++) for (let l = 0; l < 4; l++) r[c * 4 + l] = a[l] * b[c * 4] + a[4 + l] * b[c * 4 + 1] + a[8 + l] * b[c * 4 + 2] + a[12 + l] * b[c * 4 + 3];
    return r;
  }
  const norme = v => { const n = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / n, v[1] / n, v[2] / n]; };
  const croix = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const borne = (x, a, b) => Math.min(b, Math.max(a, x));
  const lin = c => Math.pow(c, 2.2);
  function couleur(c) {   // '#rrggbb' ou [r, v, b] (0-255) -> [r, v, b] (0-255)
    if (Array.isArray(c)) return c;
    const m = /^#?([0-9a-f]{6})$/i.exec(String(c).trim());
    if (m) { const n = parseInt(m[1], 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
    const m3 = /^#?([0-9a-f]{3})$/i.exec(String(c).trim());
    if (m3) return m3[1].split('').map(x => parseInt(x + x, 16));
    return [128, 128, 128];
  }

  /* ---------- Les programmes de dessin ---------- */
  const SOMMETS = `#version 300 es
precision highp float;
layout(location=0) in vec3 a_pos;
layout(location=1) in vec2 a_ombreTendon;
layout(location=2) in vec2 a_nor;
layout(location=3) in float a_num;
layout(location=4) in uvec4 a_os;
layout(location=5) in vec4 a_poids;
layout(location=6) in float a_corde;   // la part « par la corde » du sommet, calculée au chargement (voir corde)
uniform vec3 u_min, u_etendue;
uniform mat4 u_vp;
uniform vec3 u_cam;
uniform float u_cote, u_passe, u_corde;
uniform int u_nbAppuis;
uniform int u_attaches;           // le numéro de la première attache (0 : le modèle n'en a pas)
uniform vec3 u_attache;           // l'attache au repos, côté gauche : l'axe de son glissement (x, z), la hauteur de l'insertion
uniform vec4 u_appuis[24];        // les appuis (6 au plus), quatre lignes chacun : voir appuis()
uniform sampler2D u_etats;
uniform highp sampler2D u_os;      // la pose : lignes 2 et 3, un déplacement rigide par articulation (côté gauche, côté droit) ; pour une attache, un troisième texel : le déport de son insertion (x, z) et son évasement
uniform uvec4 u_doigts;           // les os des doigts (un bit par articulation)
uniform float u_mainsCouvertes;   // 1 : la peau couvre les mains
out vec3 v_pos, v_nor;
out float v_ombre, v_tendon, v_doigt;
flat out vec4 v_teinte, v_etat;
flat out float v_num;
vec3 octa(vec2 e) {
  vec3 v = vec3(e, 1.0 - abs(e.x) - abs(e.y));
  float t = max(-v.z, 0.0);
  v.x += v.x >= 0.0 ? -t : t; v.y += v.y >= 0.0 ? -t : t;
  return normalize(v);
}
void main() {
  int num = int(a_num + 0.5), cote = int(u_cote + 0.5);
  v_teinte = texelFetch(u_etats, ivec2(num, cote), 0);
  v_etat = texelFetch(u_etats, ivec2(num, 2 + cote), 0);
  v_num = a_num;
  float presence = v_teinte.a;
  // Passe 0 : les structures pleines. Passe 1 : les fantômes et les voiles (aponévroses fines, translucides).
  // Passe 2 : le repérage au doigt, structures pleines seulement — on touche le muscle à travers un voile ou un fantôme.
  bool voile = v_etat.g > 0.25 && v_etat.g < 0.75;
  bool plein = presence >= 0.99 && !voile;
  bool voir = u_passe == 1.0 ? (presence > 0.004 && !plein) : plein;
  // Chaque sommet suit jusqu'à quatre articulations. Leurs déplacements se mélangent en quaternions duaux (une
  // rotation et un glissement), pas en matrices : entre deux os qui tournent beaucoup l'un par rapport à l'autre
  // (coude, genou, hanche), le muscle tourne alors d'une part de l'angle autour de l'articulation, à distance
  // constante, au lieu de couper par la corde et de s'écraser. Le côté droit est le miroir du gauche, posé par ses
  // propres os. (L'épaule et la hanche font exception : voir plus bas.)
  vec4 qr = vec4(0.0), qd = vec4(0.0);
  float wTout = 0.0;
  for (int k = 0; k < 4; k++) {
    float w = a_poids[k];
    if (w > 0.0) {
      int j = int(a_os[k]) * 3;
      qr += w * texelFetch(u_os, ivec2(j, 2 + cote), 0); qd += w * texelFetch(u_os, ivec2(j + 1, 2 + cote), 0);
      wTout += w;
    }
  }
  float l = 1.0 / max(length(qr), 1e-6); qr *= l; qd *= l;
  vec3 p0 = u_min + a_pos * u_etendue, n0 = octa(a_nor);
  if (cote == 1) { p0.x = -p0.x; n0.x = -n0.x; }
  vec3 p = p0 + 2.0 * cross(qr.xyz, cross(qr.xyz, p0) + qr.w * p0) + 2.0 * (qr.w * qd.xyz - qd.w * qr.xyz + cross(qr.xyz, qd.xyz));
  // À l'épaule et à la hanche, exception : un muscle tendu entre le tronc et le membre (deltoïde, grand pectoral, grand
  // dorsal ; fessiers, ischio-jambiers) ne tourne pas à distance constante autour de l'articulation — bras levé, il
  // ferait une poche à côté du bras ; assis, il pendrait sous la fesse. Il va au plus court entre ses attaches : les
  // sommets partagés entre le tronc et le membre se rapprochent de la corde, chacun pour sa part (a_corde).
  float corde = u_corde * a_corde;
  if (corde > 0.0) {
    vec3 pc = vec3(0.0);
    for (int k = 0; k < 4; k++) {
      float w = a_poids[k];
      if (w > 0.0) {
        int j = int(a_os[k]) * 3;
        vec4 r = texelFetch(u_os, ivec2(j, 2 + cote), 0), d = texelFetch(u_os, ivec2(j + 1, 2 + cote), 0);
        pc += w * (p0 + 2.0 * cross(r.xyz, cross(r.xyz, p0) + r.w * p0) + 2.0 * (r.w * d.xyz - d.w * r.xyz + cross(r.xyz, d.xyz)));
      }
    }
    p = mix(p, pc / wTout, corde);
  }
  // Les attaches (grand dorsal) : le muscle glisse autour du tronc vers son insertion. Quand elle monte avec le bras, il
  // monte sur un tronc qui s'élargit vers l'aisselle : il s'écarte donc de l'axe de son glissement, d'autant que le
  // sommet monte lui-même (sa part d'attache) — et plus du tout au bout du tendon, qui reste sur l'os.
  // Quand l'insertion s'éloigne elle-même de l'axe (bras écarté du corps : son déport, e.xy), l'attache emmène le muscle
  // d'autant. Seul son haut doit la suivre — là où il quitte les côtes pour l'aisselle et couvre l'omoplate qui pivote
  // avec le bras (le grand rond) : en entier jusqu'à 6 cm sous l'insertion, plus du tout à 14 cm. Plus bas, l'arrière
  // et le côté du muscle restent contre les côtes : ils s'en écartaient de 2 à 4 cm, et le dos gonflait en ailes sous
  // les bras. Son bord avant, posé sur le dentelé antérieur qui pivote avec l'omoplate, suit toujours (sinon le
  // dentelé passait à travers).
  if (u_attaches > 0) for (int k = 0; k < 4; k++) {
    if (a_poids[k] > 0.0 && int(a_os[k]) >= u_attaches) {
      vec4 e = texelFetch(u_os, ivec2(int(a_os[k]) * 3 + 2, 2 + cote), 0);
      if (e.z > 0.0 || e.x != 0.0 || e.y != 0.0) {
        float wa = a_poids[k] / wTout;
        vec2 rv = p0.xz - vec2(cote == 1 ? -u_attache.x : u_attache.x, u_attache.y);
        vec3 dv = vec3(rv.x, 0.0, rv.y) * (e.z * wa * min(1.0, 2.0 * (1.0 - wa)) / max(length(rv), 1e-4)) - vec3(e.x, 0.0, e.y) * (wa * smoothstep(0.06, 0.14, u_attache.z - p0.y) * (1.0 - smoothstep(0.0, 0.5, rv.y / max(length(rv), 1e-4))));
        p += dv + 2.0 * cross(qr.xyz, cross(qr.xyz, dv) + qr.w * dv);
      }
    }
  }
  // Les appuis : là où le corps repose sur un coussin (assise, dossier, banc), la chair s'écrase contre lui au lieu de le
  // traverser. Ce qui a passé la surface, au-dessus du coussin, est ramené presque à elle ; au bord du coussin et au
  // bas de la profondeur d'effet, l'écrasement s'éteint en douceur.
  for (int i = 0; i < u_nbAppuis; i++) {
    vec4 au = u_appuis[i * 4], at = u_appuis[i * 4 + 1], av = u_appuis[i * 4 + 2], ad = u_appuis[i * 4 + 3];
    float h = dot(at.xyz, p) + at.w;
    if (h < 0.0 && h > -ad.z) {
      float bord = (1.0 - smoothstep(ad.x, ad.x + 0.03, abs(dot(au.xyz, p) + au.w))) * (1.0 - smoothstep(ad.y, ad.y + 0.03, abs(dot(av.xyz, p) + av.w)));
      // Enfoncée de -h, la chair ne reste enfoncée que de ad.w · (1 - exp(h / ad.w)) : presque autant pour un
      // effleurement, jamais plus que ad.w (un centimètre) quand elle pousse fort.
      p += at.xyz * ((-h - ad.w * (1.0 - exp(h / ad.w))) * bord * smoothstep(-ad.z, -0.75 * ad.z, h));
    }
  }
  vec3 n = normalize(n0 + 2.0 * cross(qr.xyz, cross(qr.xyz, n0) + qr.w * n0));
  v_pos = p; v_nor = n;
  v_ombre = a_ombreTendon.x; v_tendon = a_ombreTendon.y;
  // La chair portée par les os des doigts (tendons des fléchisseurs et des extenseurs, petits muscles) : sous la peau des
  // mains, elle ne se voit pas ; doigts très pliés, elle la percerait — elle n'est pas dessinée (voir PIXELS).
  float wd = 0.0;
  for (int k = 0; k < 4; k++) { uint j = a_os[k]; if (a_poids[k] > 0.0 && j < 128u && ((u_doigts[int(j >> 5u)] >> (j & 31u)) & 1u) == 1u) wd += a_poids[k]; }
  v_doigt = u_mainsCouvertes * wd / max(a_poids.x + a_poids.y + a_poids.z + a_poids.w, 1e-4);
  gl_Position = voir ? u_vp * vec4(p, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
}`;

  /* La peau (atlas-peau.bin). Deux matières dans un même maillage :
     – la tête, les mains et les pieds (ongles, poils, cheveux, yeux) : la peau de Z-Anatomy, opaque, qui suit ses
       propres attaches (matrices, articulations intermédiaires) ;
     – le corps : un film d'un millimètre et demi posé sur les muscles (outils/atlas/outils/peau-fine.mjs). Chaque
       sommet porte les attaches du muscle qu'il recouvre et bouge par le même calcul que lui (quaternions duaux, corde,
       attaches du grand dorsal, écrasement contre les coussins) : le film garde exactement la forme des muscles, à
       toute pose. Il est translucide : derrière lui se voit l'image des muscles, dessinée à part (voir PIXELS_PEAU).
     Entre les deux, sur quelques centimètres (cou, poignets, chevilles), le film revient en douceur à la peau
     d'origine : place, attaches, opacité — d'après la distance au bord écrite dans chaque sommet. */
  const SOMMETS_PEAU = `#version 300 es
precision highp float;
layout(location=0) in vec3 a_pos;
layout(location=1) in vec2 a_ombreBord;   // ombrage de relief ; pour le film, distance au bord (1 = 63,75 mm)
layout(location=2) in vec2 a_nor;
layout(location=3) in float a_zone;
layout(location=4) in uvec4 a_os;         // attaches de la peau d'origine (matrices, articulations intermédiaires comprises)
layout(location=5) in vec4 a_poids;
layout(location=6) in float a_corde;      // le film : sa part « par la corde », calculée au chargement comme celle des muscles
layout(location=7) in uvec4 a_osM;        // le film : attaches du muscle recouvert (quaternions duaux) ; aucune hors du corps
layout(location=8) in vec4 a_poidsM;
uniform vec3 u_min, u_etendue;
uniform mat4 u_vp;
uniform float u_cote, u_corde;
uniform vec3 u_bande;                     // le raccord : distance au bord où le film suit pleinement les muscles, puis celles où il commence et finit de devenir translucide
uniform int u_attaches, u_nbAppuis, u_nbTenus;
uniform vec3 u_attache;
uniform vec4 u_appuis[24];
uniform highp sampler2D u_os;
uniform vec4 u_tenuC[2], u_tenuA[2];   // ce que serrent les mains : centre et rayon, axe et demi-longueur
out vec3 v_pos, v_nor, v_repos;
out float v_ombre, v_film, v_prof;
flat out float v_zone;
vec3 octa(vec2 e) {
  vec3 v = vec3(e, 1.0 - abs(e.x) - abs(e.y));
  float t = max(-v.z, 0.0);
  v.x += v.x >= 0.0 ? -t : t; v.y += v.y >= 0.0 ? -t : t;
  return normalize(v);
}
void main() {
  int cote = int(u_cote + 0.5);
  vec3 p0 = u_min + a_pos * u_etendue, n0 = octa(a_nor);
  float wM = a_poidsM.x + a_poidsM.y + a_poidsM.z + a_poidsM.w, bord = a_ombreBord.y * 0.06375;
  float suit = wM > 0.0 ? smoothstep(0.0, u_bande.x, bord) : 0.0;
  vec3 p = vec3(0.0), n = vec3(0.0);
  if (suit < 1.0) {
    // La peau d'origine : ses matrices (le côté droit a les siennes, miroir compris).
    vec4 r0 = vec4(0.0), r1 = vec4(0.0), r2 = vec4(0.0);
    for (int k = 0; k < 4; k++) {
      float w = a_poids[k];
      if (w > 0.0) { int j = int(a_os[k]) * 3; r0 += w * texelFetch(u_os, ivec2(j, cote), 0); r1 += w * texelFetch(u_os, ivec2(j + 1, cote), 0); r2 += w * texelFetch(u_os, ivec2(j + 2, cote), 0); }
    }
    vec4 p4 = vec4(p0, 1.0);
    p = vec3(dot(r0, p4), dot(r1, p4), dot(r2, p4));
    n = vec3(dot(r0.xyz, n0), dot(r1.xyz, n0), dot(r2.xyz, n0));
  }
  if (suit > 0.0) {
    // Le film : le calcul des muscles, à l'identique (voir SOMMETS).
    vec3 pm = p0, nm = n0;
    if (cote == 1) { pm.x = -pm.x; nm.x = -nm.x; }
    vec4 qr = vec4(0.0), qd = vec4(0.0);
    for (int k = 0; k < 4; k++) {
      float w = a_poidsM[k];
      if (w > 0.0) { int j = int(a_osM[k]) * 3; qr += w * texelFetch(u_os, ivec2(j, 2 + cote), 0); qd += w * texelFetch(u_os, ivec2(j + 1, 2 + cote), 0); }
    }
    float l = 1.0 / max(length(qr), 1e-6); qr *= l; qd *= l;
    vec3 q = pm + 2.0 * cross(qr.xyz, cross(qr.xyz, pm) + qr.w * pm) + 2.0 * (qr.w * qd.xyz - qd.w * qr.xyz + cross(qr.xyz, qd.xyz));
    float corde = u_corde * a_corde;
    if (corde > 0.0) {
      vec3 pc = vec3(0.0);
      for (int k = 0; k < 4; k++) {
        float w = a_poidsM[k];
        if (w > 0.0) {
          int j = int(a_osM[k]) * 3;
          vec4 r = texelFetch(u_os, ivec2(j, 2 + cote), 0), d = texelFetch(u_os, ivec2(j + 1, 2 + cote), 0);
          pc += w * (pm + 2.0 * cross(r.xyz, cross(r.xyz, pm) + r.w * pm) + 2.0 * (r.w * d.xyz - d.w * r.xyz + cross(r.xyz, d.xyz)));
        }
      }
      q = mix(q, pc / wM, corde);
    }
    if (u_attaches > 0) for (int k = 0; k < 4; k++) {
      if (a_poidsM[k] > 0.0 && int(a_osM[k]) >= u_attaches) {
        vec4 e = texelFetch(u_os, ivec2(int(a_osM[k]) * 3 + 2, 2 + cote), 0);
        if (e.z > 0.0 || e.x != 0.0 || e.y != 0.0) {
          float wa = a_poidsM[k] / wM;
          vec2 rv = pm.xz - vec2(cote == 1 ? -u_attache.x : u_attache.x, u_attache.y);
          vec3 dv = vec3(rv.x, 0.0, rv.y) * (e.z * wa * min(1.0, 2.0 * (1.0 - wa)) / max(length(rv), 1e-4)) - vec3(e.x, 0.0, e.y) * (wa * smoothstep(0.06, 0.14, u_attache.z - pm.y) * (1.0 - smoothstep(0.0, 0.5, rv.y / max(length(rv), 1e-4))));
          q += dv + 2.0 * cross(qr.xyz, cross(qr.xyz, dv) + qr.w * dv);
        }
      }
    }
    p = mix(p, q, suit); n = mix(n, nm + 2.0 * cross(qr.xyz, cross(qr.xyz, nm) + qr.w * nm), suit);
  }
  n = normalize(n);
  // Une main qui serre une barre : sa peau (paume, doigts, ongles) ne rentre pas dans la barre, elle s'écrase à sa
  // surface, comme la chair d'une vraie main ; sa normale suit en partie la surface de la barre.
  if (abs(a_zone - 2.0) < 0.5 || abs(a_zone - 4.0) < 0.5) for (int i = 0; i < 2; i++) {
    if (i >= u_nbTenus) break;
    vec3 w = p - u_tenuC[i].xyz, ax = u_tenuA[i].xyz;
    float t = dot(w, ax), r = u_tenuC[i].w;
    vec3 q = w - t * ax; float d = length(q);
    if (abs(t) < u_tenuA[i].w && d < r && d > 1e-5) { p += q * (r / d - 1.0); n = normalize(mix(n, q / d, 0.5)); }
  }
  // Les appuis : la peau s'écrase contre les coussins comme la chair qu'elle recouvre (voir SOMMETS).
  for (int i = 0; i < u_nbAppuis; i++) {
    vec4 au = u_appuis[i * 4], at = u_appuis[i * 4 + 1], av = u_appuis[i * 4 + 2], ad = u_appuis[i * 4 + 3];
    float h = dot(at.xyz, p) + at.w;
    if (h < 0.0 && h > -ad.z) {
      float b = (1.0 - smoothstep(ad.x, ad.x + 0.03, abs(dot(au.xyz, p) + au.w))) * (1.0 - smoothstep(ad.y, ad.y + 0.03, abs(dot(av.xyz, p) + av.w)));
      p += at.xyz * ((-h - ad.w * (1.0 - exp(h / ad.w))) * b * smoothstep(-ad.z, -0.75 * ad.z, h));
    }
  }
  v_pos = p; v_nor = n; v_repos = p0;
  v_ombre = a_ombreBord.x; v_zone = a_zone;
  v_film = wM > 0.0 ? smoothstep(u_bande.y, u_bande.z, bord) : 0.0;
  gl_Position = u_vp * vec4(p, 1.0);
  v_prof = gl_Position.w;
}`;

  /* La peau, point par point. Le film du corps laisse voir les muscles : leur image (u_muscles : couleur déjà
     multipliée par la part visible, et cette part) et sa profondeur (u_fond) ont été dessinées à part ; le film n'en
     garde que ce qui est juste sous lui — à quelques millimètres devant ou derrière. Un muscle plus loin appartient à
     un autre membre, qui a sa propre peau ; un muscle qui dépasserait du film n'est pas montré : la silhouette du
     corps est toujours celle de la peau. */
  const PIXELS_PEAU = `#version 300 es
precision highp float;
in vec3 v_pos, v_nor, v_repos;
in float v_ombre, v_film, v_prof;
flat in float v_zone;
uniform vec3 u_cam, u_teint, u_poil;
uniform mat3 u_lum;
uniform float u_clair;
uniform float u_chair;        // 1 : une peau vivante (sang sous la surface, plis plus rouges, ongles rosés, iris bruns) ; 0 : une matière de la couleur u_teint, sans rien de la chair
uniform vec4 u_oeil;          // centre du globe de l'œil (corps au repos) et son rayon
uniform sampler2D u_muscles;
uniform highp sampler2D u_fond;
uniform vec2 u_plans;         // plans proche et lointain de la vue (pour lire la profondeur des muscles en mètres)
uniform vec2 u_point;         // la taille d'un point de l'image (1 / largeur, 1 / hauteur)
uniform float u_ecarts;       // contrôle : 1 pour peindre l'écart entre le film et le muscle au lieu de l'image
out vec4 o;
vec3 neutre(vec3 c) {
  float x = min(c.r, min(c.g, c.b));
  float dec = x < 0.08 ? x - 6.25 * x * x : 0.04;
  c -= dec;
  float pic = max(c.r, max(c.g, c.b));
  if (pic < 0.76) return c;
  float d = 0.24, np = 1.0 - d * d / (pic + d - 0.76);
  c *= np / pic;
  float g = 1.0 - 1.0 / (0.15 * (pic - np) + 1.0);
  return mix(c, vec3(np), g);
}
float ggx(float nh, float r) { float a = r * r, a2 = a * a, d = nh * nh * (a2 - 1.0) + 1.0; return a2 / (3.14159 * d * d); }
void main() {
  int zone = int(v_zone + 0.5);
  vec3 N = normalize(v_nor), V = normalize(u_cam - v_pos);
  // L'envers de la peau (vu par une ouverture) : le triangle tourne le dos ET la surface aussi. Un triangle vu par la
  // tranche, au bord d'un pli ou de la silhouette, peut être pris pour un envers : sa normale, elle, ne trompe pas.
  float dedans = (!gl_FrontFacing && dot(N, V) < -0.2) ? 1.0 : 0.0; if (dedans > 0.5) N = -N;
  float nv = max(dot(N, V), 0.0);
  // Matière selon la zone : peau, ongle (plus clair, plus lisse), poils et cheveux.
  vec3 base = u_teint; float rug = 0.52, f0 = 0.028, chair = 1.0;
  if (zone == 4) { base = mix(u_teint, vec3(0.78, 0.52, 0.47), 0.45 * u_chair) * mix(1.07, 1.15, u_chair); rug = 0.30; f0 = 0.045; }
  else if (zone == 7) {
    // L'œil : blanc, iris et pupille d'après l'écart au regard (droit devant, un rien vers le nez).
    float c = dot(normalize(v_repos - u_oeil.xyz), normalize(vec3(-0.07, -0.02, 1.0)));
    float iris = smoothstep(0.868, 0.890, c), pupille = smoothstep(0.976, 0.986, c);
    // Peau d'une seule matière (u_chair à 0) : le blanc de l'œil reste un ton clair de la même teinte, l'iris un ton foncé.
    vec3 blanc = mix(mix(u_teint, vec3(0.80), 0.55), vec3(0.80, 0.78, 0.76), u_chair) * mix(0.62, 1.0, smoothstep(0.35, 0.86, c));
    vec3 couleurIris = mix(u_poil * mix(1.0, 2.6, smoothstep(0.89, 0.975, c)), mix(vec3(0.050, 0.026, 0.012), vec3(0.20, 0.105, 0.04), smoothstep(0.89, 0.975, c)) * 1.15, u_chair);
    base = mix(mix(blanc, couleurIris, iris), vec3(0.004), pupille);
    rug = 0.16; f0 = 0.045; chair = 0.0;
  }
  else if (zone >= 5) { base = u_poil; rug = 0.45; f0 = 0.05; chair = 0.0; }
  float creux = mix(0.22, 1.0, smoothstep(0.05, 0.95, v_ombre));
  float creuxDirect = mix(0.42, 1.0, smoothstep(0.05, 0.85, v_ombre));
  // Dans les plis, la peau est plus sombre, et plus rouge si elle est vivante.
  base *= mix(mix(vec3(0.80), vec3(0.84, 0.70, 0.68), u_chair), vec3(1.0), 1.0 - chair * (1.0 - smoothstep(0.20, 0.90, v_ombre)));
  vec3 ciel = mix(vec3(0.200, 0.205, 0.225), vec3(0.30, 0.31, 0.34), u_clair), sol = mix(vec3(0.075, 0.062, 0.058), vec3(0.17, 0.155, 0.145), u_clair);
  vec3 lumiere = mix(sol, ciel, N.y * 0.5 + 0.5) * creux;
  vec3 reflets = vec3(0.0);
  vec3 dirs[3] = vec3[3](normalize(vec3(-0.55, 0.66, 0.52)), normalize(vec3(0.80, 0.06, 0.60)), normalize(vec3(0.30, 0.50, -0.81)));
  vec3 cols[3] = vec3[3](vec3(1.00, 0.955, 0.90) * 0.98, vec3(0.78, 0.87, 1.00) * 0.26, vec3(1.00, 0.97, 0.94) * 0.62);
  for (int i = 0; i < 3; i++) {
    vec3 L = u_lum * dirs[i];
    float nl = dot(N, L);
    // La peau diffuse la lumière sous sa surface : la limite d'ombre est douce et, sur une peau vivante, tire sur le rouge.
    float env = mix(0.06, 0.24, chair);
    float d = max((nl + env) / (1.0 + env), 0.0);
    vec3 sang = mix(vec3(1.0), vec3(1.0, 0.42, 0.30), chair * u_chair * smoothstep(0.34, 0.0, d) * 0.55);
    lumiere += cols[i] * d * sang * creuxDirect;
    vec3 H = normalize(L + V);
    float nh = max(dot(N, H), 0.0), vh = max(dot(V, H), 0.0);
    float F = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
    float vis = 0.25 / (mix(max(nl, 0.0), 1.0, rug * 0.5) * mix(nv, 1.0, rug * 0.5) + 0.05);
    reflets += cols[i] * ggx(nh, rug) * F * vis * max(nl, 0.0) * creuxDirect;
  }
  float bord = pow(1.0 - nv, 3.0);
  vec3 c = base * lumiere + reflets + bord * mix(vec3(0.050, 0.046, 0.052), vec3(0.03), u_clair) * creux;
  if (dedans > 0.5) c *= 0.30;      // l'envers de la peau, vu par une ouverture (narine, bord d'une paupière)
  vec3 g = pow(neutre(c), vec3(1.0 / 2.2));
  if (v_film > 0.0 && dedans < 0.5) {
    ivec2 px = ivec2(gl_FragCoord.xy);
    // La profondeur des muscles en ce point, en mètres depuis l'œil ; l'écart est compté positif quand le muscle est
    // derrière le film.
    float z = texelFetch(u_fond, px, 0).r;
    float ecart = 2.0 * u_plans.x * u_plans.y / (u_plans.x + u_plans.y - (2.0 * z - 1.0) * (u_plans.y - u_plans.x)) - v_prof;
    // Un film très étiré est un voile tendu d'un membre à l'autre, par-dessus un creux (l'aisselle quand le bras s'écarte :
    // du bras au flanc) : une vraie peau s'y coucherait sur les muscles. Il laisse donc voir les muscles même loin derrière
    // lui (jusqu'à 12 cm), au lieu de faire une membrane grise qui cache le haut du grand dorsal. L'étirement : la surface
    // posée du film rapportée à la sienne au repos, en ce point.
    float etire = length(cross(dFdx(v_pos), dFdy(v_pos))) / max(length(cross(dFdx(v_repos), dFdy(v_repos))), 1e-14);
    float voile = smoothstep(2.0, 4.5, etire);
    float sous = v_film * smoothstep(-0.024, -0.010, ecart) * (1.0 - smoothstep(0.014 + 0.10 * voile, 0.034 + 0.10 * voile, ecart));
    // L'image des muscles, lue en quatre points autour de celui-ci : la peau diffuse un peu ce qu'elle recouvre (et
    // l'image, dessinée sans lissage des bords, n'a plus de crénelage).
    vec2 uv = gl_FragCoord.xy * u_point, e = 0.75 * u_point;
    vec4 m = 0.25 * (texture(u_muscles, uv + e) + texture(u_muscles, uv - e) + texture(u_muscles, uv + vec2(e.x, -e.y)) + texture(u_muscles, uv + vec2(-e.x, e.y)));
    g = g * (1.0 - m.a * sous) + m.rgb * sous;
    if (u_ecarts > 0.5) g = z >= 1.0 ? vec3(0.25, 0.25, 0.9) : ecart < -0.003 ? mix(vec3(1.0, 0.85, 0.0), vec3(1.0, 0.0, 0.0), smoothstep(-0.003, -0.012, ecart)) : mix(vec3(0.1, 0.75, 0.2), vec3(0.2, 0.3, 1.0), smoothstep(0.004, 0.02, ecart));
  }
  o = vec4(g, 1.0);
}`;

  const PIXELS = `#version 300 es
precision highp float;
in vec3 v_pos, v_nor;
in float v_ombre, v_tendon, v_doigt;
flat in vec4 v_teinte, v_etat;
flat in float v_num;
uniform vec3 u_cam, u_tendon, u_accent;
uniform mat3 u_lum;          // repère des projecteurs : il suit l'azimut de la caméra, pas son élévation
uniform float u_passe, u_cote, u_clair, u_estompe;
uniform vec2 u_film;          // sous la peau fine : la part du muscle qui se voit à travers elle (au repos ; coloré ou choisi) — 0 : pas de peau
uniform float u_studio;       // 1 : l'éclairage des vidéos (écorché couleur argile) — sillons adoucis, chair plus claire au fond des creux
out vec4 o;
vec3 versLin(vec3 c) { return pow(c, vec3(2.2)); }
// Courbe de rendu « neutre » (Khronos) : garde les teintes justes dans les hautes lumières.
vec3 neutre(vec3 c) {
  float x = min(c.r, min(c.g, c.b));
  float dec = x < 0.08 ? x - 6.25 * x * x : 0.04;
  c -= dec;
  float pic = max(c.r, max(c.g, c.b));
  if (pic < 0.76) return c;
  float d = 0.24, np = 1.0 - d * d / (pic + d - 0.76);
  c *= np / pic;
  float g = 1.0 - 1.0 / (0.15 * (pic - np) + 1.0);
  return mix(c, vec3(np), g);
}
float ggx(float nh, float r) { float a = r * r, a2 = a * a, d = nh * nh * (a2 - 1.0) + 1.0; return a2 / (3.14159 * d * d); }
void main() {
  if (v_doigt > 0.3) discard;
  vec3 N = normalize(v_nor); if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(u_cam - v_pos);
  float nv = max(dot(N, V), 0.0);
  float os = step(0.75, v_etat.g);                      // matière : 0 muscle, 0,5 aponévrose (voile), 1 os
  float ten = smoothstep(0.30, 0.78, v_tendon) * (1.0 - os);
  float brille = v_etat.r, estompe = v_etat.b * u_estompe;
  vec3 teinte = versLin(v_teinte.rgb);
  vec3 base = mix(teinte, u_tendon, ten * mix(1.0, 0.55, v_etat.a));   // v_etat.a : part de la couleur de carte gardée sur les tendons
  // Ombrage de relief (calculé une fois pour toutes sur le modèle) : creux entre les muscles, plis, dessous. Sous la
  // peau, les sillons s'adoucissent : elle montre des formes, pas des traits noirs.
  float ombre = u_film.x > 0.0 ? mix(v_ombre, 1.0, 0.6) : v_ombre;
  float creux = mix(mix(0.06, 0.34, u_studio), 1.0, smoothstep(0.02, 0.96, ombre));
  float creuxDirect = mix(mix(0.30, 0.55, u_studio), 1.0, smoothstep(0.05, 0.80, ombre));
  // La chair est plus sombre et plus rouge au fond des sillons, un rien plus claire sur les reliefs exposés.
  base *= mix(mix(vec3(0.72, 0.60, 0.60), vec3(0.88, 0.84, 0.82), u_studio), vec3(1.04, 1.03, 1.02), smoothstep(0.15, 0.95, ombre) * (1.0 - 0.6 * max(ten, os)) + 0.6 * max(ten, os));
  // Estompe : les muscles non choisis se retirent (moins de couleur, un peu plus sombres) sans disparaître.
  float gris = dot(base, vec3(0.2126, 0.7152, 0.0722));
  base = mix(base, vec3(gris) * 0.80 + 0.012, estompe);
  // Lumière d'ambiance : ciel doux au-dessus, sol plus chaud en dessous.
  vec3 ciel = mix(vec3(0.200, 0.205, 0.225), vec3(0.30, 0.31, 0.34), u_clair), sol = mix(vec3(0.075, 0.062, 0.058), vec3(0.17, 0.155, 0.145), u_clair);
  vec3 lumiere = mix(sol, ciel, N.y * 0.5 + 0.5) * creux;
  vec3 reflets = vec3(0.0);
  float rug = mix(mix(0.44, 0.36, ten), 0.56, os);       // satiné : ni mat ni plastique
  float f0 = mix(0.055, 0.04, os);
  // Trois projecteurs de studio : principal (chaud, en haut à gauche), débouchage (froid, à droite), contre-jour.
  vec3 dirs[3] = vec3[3](normalize(vec3(-0.55, 0.66, 0.52)), normalize(vec3(0.80, 0.06, 0.60)), normalize(vec3(0.30, 0.50, -0.81)));
  vec3 cols[3] = vec3[3](vec3(1.00, 0.955, 0.90) * 0.98, vec3(0.78, 0.87, 1.00) * 0.26, vec3(1.00, 0.97, 0.94) * 0.62);
  for (int i = 0; i < 3; i++) {
    vec3 L = u_lum * dirs[i];
    float nl = dot(N, L);
    // Lumière enveloppante : la chair diffuse un peu la lumière au-delà de la limite d'ombre, en la réchauffant.
    float env = mix(0.16, 0.06, max(ten, os));
    float d = max((nl + env) / (1.0 + env), 0.0);
    vec3 chair = mix(vec3(1.0), vec3(1.0, 0.50, 0.42), (1.0 - os) * (1.0 - ten) * smoothstep(0.30, 0.0, d) * 0.6);
    lumiere += cols[i] * d * chair * creuxDirect;
    vec3 H = normalize(L + V);
    float nh = max(dot(N, H), 0.0), vh = max(dot(V, H), 0.0);
    float F = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
    float vis = 0.25 / (mix(max(nl, 0.0), 1.0, rug * 0.5) * mix(nv, 1.0, rug * 0.5) + 0.05);
    reflets += cols[i] * ggx(nh, rug) * F * vis * max(nl, 0.0) * creuxDirect;
  }
  // Liseré de bord : un voile clair sur les contours fuyants, qui détache la silhouette du fond.
  float bord = pow(1.0 - nv, 3.0);
  vec3 c = base * lumiere + reflets * mix(1.0, 0.6, estompe) + bord * mix(vec3(0.050, 0.046, 0.052), vec3(0.03), u_clair) * creux;
  // Muscle choisi : il s'éclaire de l'intérieur, avec un halo de la couleur d'accent sur ses bords.
  c += brille * (base * 0.50 + u_accent * (0.06 + 0.60 * bord));
  if (u_passe == 1.0) {
    // Fantôme : presque rien de face, un peu plus sur les bords — on devine le volume sans cacher ce qu'il recouvre.
    if (v_teinte.a >= 0.99) {
      // Voile : une lame fibreuse fine, éclairée comme le reste, qui laisse voir le muscle qu'elle recouvre.
      float av = 0.40 + 0.45 * pow(1.0 - nv, 2.0);
      c = neutre(c);
      o = vec4(pow(c, vec3(1.0 / 2.2)) * av * (u_film.x > 0.0 ? u_film.x : 1.0), av); return;
    }
    float a = v_teinte.a * (0.10 + 0.90 * pow(1.0 - nv, 1.6));
    vec3 f = mix(vec3(0.80, 0.84, 0.92), vec3(0.34, 0.37, 0.44), u_clair);
    o = vec4(f * a, a); return;
  }
  c = neutre(c);
  // Sous la peau fine, l'image des muscles n'est pas montrée telle quelle : la peau la laisse voir en partie (voir
  // PIXELS_PEAU). Chaque point porte cette part — plus forte pour un muscle qu'une carte colore ou qu'on a choisi.
  float part = u_film.x > 0.0 ? mix(u_film.x, u_film.y, max(smoothstep(0.0, 0.4, v_etat.r), step(0.06, v_etat.g) * step(v_etat.g, 0.2))) : 1.0;
  o = vec4(pow(c, vec3(1.0 / 2.2)) * part, part);
}`;

  // Repérage : chaque structure écrit son numéro et son côté (valeurs entières exactes).
  const PIXELS_REPERAGE = `#version 300 es
precision highp float;
in vec3 v_pos, v_nor;
in float v_ombre, v_tendon, v_doigt;
flat in vec4 v_teinte, v_etat;
flat in float v_num;
uniform float u_cote;
out vec4 o;
void main() { if (v_doigt > 0.3) discard; o = vec4(v_num / 255.0, (u_cote + 1.0) / 255.0, 0.0, 1.0); }`;

  const SOL_S = `#version 300 es
precision highp float;
layout(location=0) in vec2 a_p;
uniform mat4 u_vp; uniform vec3 u_centre; uniform vec2 u_taille;
out vec2 v_p;
void main() { v_p = a_p; gl_Position = u_vp * vec4(u_centre.x + a_p.x * u_taille.x, u_centre.y, u_centre.z + a_p.y * u_taille.y, 1.0); }`;
  const SOL_P = `#version 300 es
precision highp float;
in vec2 v_p; uniform float u_clair, u_force; uniform vec2 u_pieds; out vec4 o;
void main() {
  // Ombre de contact : dense sous chaque pied, large et légère autour.
  float large = smoothstep(1.0, 0.0, length(v_p)) ;
  vec2 q = vec2(abs(v_p.x) - u_pieds.x, (v_p.y - 0.08) * 0.62);
  float pied = smoothstep(u_pieds.y, 0.0, length(q));
  float a = (large * large * 0.20 + pied * pied * 0.42 * step(0.0, u_pieds.x)) * u_force;
  vec3 c = mix(vec3(0.0), vec3(0.05, 0.07, 0.12), u_clair);
  a *= mix(0.85, 0.50, u_clair);
  o = vec4(c * a, a);
}`;

  // Le matériel (barres, haltères, bancs, machines) : des formes simples, éclairées comme le corps. Chaque forme a un
  // noyau (a_c), mis à la taille voulue, et un arrondi de rayon u_r porté le long de la normale : une boîte aux arêtes
  // douces (un coussin), un cylindre au bord arrondi (un disque, une gélule), un anneau dont on choisit l'épaisseur.
  // u_k dit de combien l'arrondi rentre dans chaque dimension ; sans arrondi, la forme est simplement mise à l'échelle.
  const OBJ_S = `#version 300 es
precision highp float;
layout(location=0) in vec3 a_c;
layout(location=1) in vec3 a_n;
uniform mat4 u_vp; uniform vec4 u_q; uniform vec3 u_t, u_s, u_k; uniform float u_r;
out vec3 v_pos, v_nor;
vec3 tourner(vec3 v, vec4 q) { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
void main() {
  vec3 w = tourner(a_c * (u_s - u_r * u_k) + a_n * u_r, u_q) + u_t;
  v_pos = w; v_nor = tourner(u_r > 0.0 ? a_n : a_n / u_s, u_q);
  gl_Position = u_vp * vec4(w, 1.0);
}`;
  const OBJ_P = `#version 300 es
precision highp float;
in vec3 v_pos, v_nor;
uniform vec3 u_cam, u_couleur; uniform mat3 u_lum; uniform float u_metal, u_clair;
out vec4 o;
float ggx(float nh, float r) { float a = r * r, a2 = a * a, d = nh * nh * (a2 - 1.0) + 1.0; return a2 / (3.14159 * d * d); }
void main() {
  vec3 N = normalize(v_nor), V = normalize(u_cam - v_pos);
  float nv = max(dot(N, V), 0.0);
  vec3 base = pow(u_couleur, vec3(2.2));
  vec3 ciel = mix(vec3(0.20, 0.205, 0.225), vec3(0.30, 0.31, 0.34), u_clair), sol = mix(vec3(0.075, 0.062, 0.058), vec3(0.17, 0.155, 0.145), u_clair);
  vec3 lumiere = mix(sol, ciel, N.y * 0.5 + 0.5), reflets = vec3(0.0);
  float rug = mix(0.6, 0.3, u_metal), f0 = mix(0.04, 0.7, u_metal);
  vec3 dirs[3] = vec3[3](normalize(vec3(-0.55, 0.66, 0.52)), normalize(vec3(0.80, 0.06, 0.60)), normalize(vec3(0.30, 0.50, -0.81)));
  vec3 cols[3] = vec3[3](vec3(1.00, 0.955, 0.90) * 0.98, vec3(0.78, 0.87, 1.00) * 0.26, vec3(1.00, 0.97, 0.94) * 0.62);
  for (int i = 0; i < 3; i++) {
    vec3 L = u_lum * dirs[i]; float nl = max(dot(N, L), 0.0);
    lumiere += cols[i] * nl;
    vec3 H = normalize(L + V); float nh = max(dot(N, H), 0.0), vh = max(dot(V, H), 0.0);
    float F = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
    reflets += cols[i] * ggx(nh, rug) * F * 0.25 / (mix(nl, 1.0, rug * 0.5) * mix(nv, 1.0, rug * 0.5) + 0.05) * nl;
  }
  vec3 c = base * mix(1.0, 0.35, u_metal) * lumiere + reflets * mix(vec3(1.0), base, u_metal) + pow(1.0 - nv, 3.0) * 0.04;
  c = c / (1.0 + max(max(c.r, c.g), c.b) * 0.25);
  o = vec4(pow(c, vec3(1.0 / 2.2)), 1.0);
}`;
  /* Formes de base : pour chaque sommet, un point du noyau puis une normale (voir OBJ_S).
       cylindre — le long de Y : s = (rayon, hauteur, rayon) ; r arrondit le bord (r = rayon : une gélule) ;
       boite    — s = ses trois côtés ; r arrondit arêtes et coins ;
       sphere   — s = ses trois rayons ;
       tore     — anneau dans le plan XY : s = rayon de l'anneau, r = rayon du tube ;
       arc      — demi-anneau (la moitié du haut, y ≥ 0), bouts arrondis : mêmes réglages que le tore ;
       hexa     — prisme à six pans le long de Y (tête d'haltère) : s = (rayon, hauteur, rayon), sans arrondi.
     K_FORMES : de combien de fois l'arrondi rentre dans chaque dimension du noyau. */
  const K_FORMES = { boite: [2, 2, 2], cylindre: [1, 2, 1] }, K_ZERO = [0, 0, 0];
  function formesDeBase() {
    // Les triangles sont remis face vers le dehors, d'après la normale (essayés sur une forme arrondie).
    const atelier = k => {
      const t = [], pos = v => [v[0] * (1 - 0.2 * k[0]) + v[3] * 0.2, v[1] * (1 - 0.2 * k[1]) + v[4] * 0.2, v[2] * (1 - 0.2 * k[2]) + v[5] * 0.2];
      const tri = (a, b, c) => {
        const A = pos(a), B = pos(b), C = pos(c), u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], v = [C[0] - A[0], C[1] - A[1], C[2] - A[2]], g = croix(u, v);
        const sens = g[0] * (a[3] + b[3] + c[3]) + g[1] * (a[4] + b[4] + c[4]) + g[2] * (a[5] + b[5] + c[5]);
        if (sens < 0) t.push(...a, ...c, ...b); else t.push(...a, ...b, ...c);
      };
      return { t, tri, quad(a, b, c, d) { tri(a, b, c); tri(a, c, d); } };
    };
    const PI2 = Math.PI / 2, S2 = [1, -1];
    // Cylindre : le flanc, deux fonds, et entre eux un bord en quart de rond.
    const C = atelier(K_FORMES.cylindre), N = 28, M = 4;
    const pc = (i, sy, j) => { const a = i / N * 2 * Math.PI, e = j / M * PI2, c = Math.cos(a), si = Math.sin(a); return [c, 0.5 * sy, si, c * Math.sin(e), sy * Math.cos(e), si * Math.sin(e)]; };
    for (let i = 0; i < N; i++) {
      C.quad(pc(i, -1, M), pc(i + 1, -1, M), pc(i + 1, 1, M), pc(i, 1, M));
      for (const sy of S2) {
        C.tri([0, 0.5 * sy, 0, 0, sy, 0], pc(i, sy, 0), pc(i + 1, sy, 0));
        for (let j = 0; j < M; j++) C.quad(pc(i, sy, j), pc(i + 1, sy, j), pc(i + 1, sy, j + 1), pc(i, sy, j + 1));
      }
    }
    // Boîte : huit coins en huitième de sphère, douze arêtes en quart de rond, six faces.
    const B = atelier(K_FORMES.boite), n = 4;
    const pb = (sx, sy, sz, i, j) => { const th = i / n * PI2, ph = j / n * PI2; return [0.5 * sx, 0.5 * sy, 0.5 * sz, sx * Math.sin(th) * Math.cos(ph), sy * Math.cos(th), sz * Math.sin(th) * Math.sin(ph)]; };
    for (const sx of S2) for (const sy of S2) for (const sz of S2) for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) B.quad(pb(sx, sy, sz, i, j), pb(sx, sy, sz, i + 1, j), pb(sx, sy, sz, i + 1, j + 1), pb(sx, sy, sz, i, j + 1));
    for (const u of S2) for (const v of S2) for (let i = 0; i < n; i++) {
      B.quad(pb(-1, u, v, i, n), pb(1, u, v, i, n), pb(1, u, v, i + 1, n), pb(-1, u, v, i + 1, n));     // arêtes le long de X
      B.quad(pb(u, v, -1, i, 0), pb(u, v, 1, i, 0), pb(u, v, 1, i + 1, 0), pb(u, v, -1, i + 1, 0));     // le long de Z
      B.quad(pb(u, -1, v, n, i), pb(u, 1, v, n, i), pb(u, 1, v, n, i + 1), pb(u, -1, v, n, i + 1));     // le long de Y
    }
    for (const u of S2) {
      B.quad(pb(-1, u, -1, 0, 0), pb(1, u, -1, 0, 0), pb(1, u, 1, 0, 0), pb(-1, u, 1, 0, 0));           // dessus, dessous
      B.quad(pb(u, -1, -1, n, 0), pb(u, 1, -1, n, 0), pb(u, 1, 1, n, 0), pb(u, -1, 1, n, 0));           // côtés
      B.quad(pb(-1, -1, u, n, n), pb(1, -1, u, n, n), pb(1, 1, u, n, n), pb(-1, 1, u, n, n));           // devant, derrière
    }
    // Sphère, anneau, demi-anneau : une grille de quadrilatères sur deux angles.
    const grille = (A, nu, nv, point) => {
      const P = [];
      for (let i = 0; i <= nu; i++) { P.push([]); for (let j = 0; j <= nv; j++) P[i].push(point(i / nu, j / nv)); }
      for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) A.quad(P[i][j], P[i + 1][j], P[i + 1][j + 1], P[i][j + 1]);
    };
    const Sp = atelier(K_ZERO);
    grille(Sp, 28, 14, (u, v) => { const a = u * 2 * Math.PI, b = v * Math.PI, x = Math.sin(b) * Math.cos(a), y = Math.cos(b), z = Math.sin(b) * Math.sin(a); return [x, y, z, x, y, z]; });
    const anneau = (a, b) => { const cx = Math.cos(a), cy = Math.sin(a); return [cx, cy, 0, Math.cos(b) * cx, Math.cos(b) * cy, Math.sin(b)]; };
    const T = atelier(K_ZERO);
    grille(T, 36, 12, (u, v) => anneau(u * 2 * Math.PI, v * 2 * Math.PI));
    const Ar = atelier(K_ZERO);
    grille(Ar, 18, 12, (u, v) => anneau(u * Math.PI, v * 2 * Math.PI));
    for (const a0 of [0, Math.PI]) grille(Ar, 3, 12, (u, v) => { const p = anneau(a0, v * 2 * Math.PI), e = u * PI2, c = Math.cos(e); return [p[0], p[1], p[2], p[3] * c, p[4] * c - Math.sin(e), p[5] * c]; });
    // Prisme à six pans : faces plates.
    const H = atelier(K_ZERO);
    for (let i = 0; i < 6; i++) {
      const a0 = i / 6 * 2 * Math.PI, a1 = (i + 1) / 6 * 2 * Math.PI, am = (a0 + a1) / 2, nx = Math.cos(am), nz = Math.sin(am);
      const p = (a, y) => [Math.cos(a), y, Math.sin(a), nx, 0, nz];
      H.quad(p(a0, -0.5), p(a1, -0.5), p(a1, 0.5), p(a0, 0.5));
      for (const sy of S2) H.tri([0, 0.5 * sy, 0, 0, sy, 0], [Math.cos(a0), 0.5 * sy, Math.sin(a0), 0, sy, 0], [Math.cos(a1), 0.5 * sy, Math.sin(a1), 0, sy, 0]);
    }
    return { cylindre: new Float32Array(C.t), boite: new Float32Array(B.t), sphere: new Float32Array(Sp.t), tore: new Float32Array(T.t), arc: new Float32Array(Ar.t), hexa: new Float32Array(H.t) };
  }

  function programme(gl, vs, fs) {
    const faire = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('atlas : ' + gl.getShaderInfoLog(s)); return s; };
    const p = gl.createProgram();
    gl.attachShader(p, faire(gl.VERTEX_SHADER, vs)); gl.attachShader(p, faire(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('atlas : ' + gl.getProgramInfoLog(p));
    const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const nom = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, ''); u[nom] = gl.getUniformLocation(p, nom); }
    return { p, u };
  }

  /* ---------- Lecture du fichier du modèle ---------- */
  /* Les modèles déjà préparés, par fichier chargé (voir creer). */
  const PREPARES = new WeakMap();
  /* La préparation écrite d'avance dans le fichier (outils/atlas/preparer-modele.mjs) : ce que eclaircirContacts et
     reponderer feraient au chargement, pour la carrure donnée — les ombres de contact et les poids des sommets qui
     changent, et les attaches à ajouter au squelette. Le bloc suit les indices, à l'adresse que donne l'en-tête :
     un bit par sommet (son ombre change), ces ombres ; un bit par sommet (ses poids changent), ces poids (4 articulations,
     4 poids). Un test vérifie qu'il est exactement ce que le moteur calculerait. Rend vrai s'il a été appliqué. */
  // 2 : la cuisse ne suit plus le bassin loin de la hanche (voir reponderer) ; un bloc de la version 1 est ignoré.
  // 3 : le bout du tendon du grand dorsal suit son attache, plus l'humérus (voir reponderer).
  const PREPARATION_VERSION = 3;
  function appliquerPreparation(sommets, pas, E, tampon) {
    const P = E.preparation;
    if (!P || P.version !== PREPARATION_VERSION || !(P.debut + P.octets <= tampon.byteLength) || !E.squelette || E.squelette.some(a => a.virtuel)) return false;
    const N = E.sommets, nb = (N + 7) >> 3, d = new Uint8Array(tampon, P.debut, P.octets);
    const bo = d.subarray(0, nb), vo = d.subarray(nb, nb + P.nOmbre), bp = d.subarray(nb + P.nOmbre, 2 * nb + P.nOmbre), vp = d.subarray(2 * nb + P.nOmbre, 2 * nb + P.nOmbre + 8 * P.nPoids);
    if (vp.length !== 8 * P.nPoids) return false;
    let ko = 0, kp = 0;
    for (let v = 0; v < N; v++) {
      const o = v * pas, m = 1 << (v & 7);
      if (bo[v >> 3] & m) sommets[o + 6] = vo[ko++];
      if (bp[v >> 3] & m) { for (let k = 0; k < 8; k++) sommets[o + 12 + k] = vp[kp * 8 + k]; kp++; }
    }
    if (E.articulationsFichier == null) E.articulationsFichier = E.squelette.length;
    for (const a of P.attaches || []) E.squelette.push(JSON.parse(JSON.stringify(a)));
    return true;
  }
  function lireModele(tampon) {
    const vue = new DataView(tampon);
    if (vue.getUint32(0, true) !== 0x41514e41) throw new Error("atlas : ce fichier n'est pas un modèle Anqā");
    const lg = vue.getUint32(8, true);
    const entete = JSON.parse(new TextDecoder().decode(new Uint8Array(tampon, 12, lg)));
    const debut = 12 + lg, octets = entete.sommets * entete.octetsParSommet;
    const sommets = new Uint8Array(tampon, debut, octets);
    // Indices locaux sur 16 bits, pièce par pièce : on les remet dans la numérotation d'ensemble au moment de les
    // confier à la carte graphique (le tableau déplié n'est pas gardé en mémoire).
    const indices = () => {
      const src = new Uint16Array(tampon, debut + octets, entete.triangles * 3), out = new Uint32Array(entete.triangles * 3);
      let k = 0;
      for (let i = 0; i < entete.pieces.length; i += 2) { const v0 = entete.pieces[i], n = entete.pieces[i + 1]; for (let j = 0; j < n; j++, k++) out[k] = v0 + src[k]; }
      return out;
    };
    return { entete, sommets, indices, indicesLocaux: () => new Uint16Array(tampon, debut + octets, entete.triangles * 3), nbIndices: entete.triangles * 3 };
  }

  /* La peau (atlas-peau.bin, version 2). Après l'en-tête, deux blocs dont il donne les adresses :
     – le reste (tête, mains, pieds, ongles, poils, cheveux, yeux) : sommets de 20 octets, rangés comme ceux du modèle,
       puis leurs triangles — ceux du côté gauche, dessinés aussi en miroir, puis ceux du milieu (les cheveux) ;
     – le corps (le film posé sur les muscles) : sommets de 28 octets — les mêmes 20, la distance au bord à la place
       de l'octet 7, puis les attaches du muscle recouvert (4 articulations, 4 poids) — et leurs triangles, tous
       dessinés des deux côtés.
     Les sommets portent déjà la carrure (entete.carrure). Rend un seul tableau de sommets de 28 octets (le reste
     d'abord, complété de zéros) et un seul tableau d'indices : côté gauche du reste, corps, puis milieu. */
  const PAS_PEAU = 28;
  function lirePeau(tampon) {
    const vue = new DataView(tampon);
    if (vue.getUint32(0, true) !== 0x50514e41) throw new Error("atlas : ce fichier n'est pas une peau Anqā");
    if (vue.getUint32(4, true) !== 2) throw new Error('atlas : cette peau est d\'une autre version');
    const lg = vue.getUint32(8, true);
    const entete = JSON.parse(new TextDecoder().decode(new Uint8Array(tampon, 12, lg)));
    const d = 12 + lg, R = entete.reste, C = entete.corps;
    if (R.octetsParSommet !== 20 || C.octetsParSommet !== PAS_PEAU || R.sommets + C.sommets > 65535) throw new Error('atlas : rangement de la peau inattendu');
    const sommets = new Uint8Array((R.sommets + C.sommets) * PAS_PEAU), sr = new Uint8Array(tampon, d + R.debut, R.sommets * 20);
    for (let v = 0; v < R.sommets; v++) sommets.set(sr.subarray(v * 20, v * 20 + 20), v * PAS_PEAU);
    sommets.set(new Uint8Array(tampon, d + C.debut, C.sommets * PAS_PEAU), R.sommets * PAS_PEAU);
    const ir = new Uint16Array(tampon, d + R.indices, (R.trianglesPairs + R.trianglesImpairs) * 3), ic = new Uint16Array(tampon, d + C.indices, C.triangles * 3);
    const indices = new Uint16Array(ir.length + ic.length);
    indices.set(ir.subarray(0, R.trianglesPairs * 3), 0);
    for (let k = 0; k < ic.length; k++) indices[R.trianglesPairs * 3 + k] = R.sommets + ic[k];
    indices.set(ir.subarray(R.trianglesPairs * 3), R.trianglesPairs * 3 + ic.length);
    return { entete, sommets, indices, pairsReste: R.trianglesPairs, corps: C.triangles, impairs: R.trianglesImpairs, premierDuCorps: R.sommets };
  }

  /* ---------- La carrure ----------
     Le corps de Z-Anatomy est celui d'un homme mince. Pour une carrure d'athlète, les chairs s'épaississent autour des
     os — le squelette ne change pas, ni la tête, les mains et les pieds. Chaque sommet s'écarte de l'axe des os qu'il
     suit : l'axe du membre (de l'épaule au coude, de la hanche au genou…) ou, pour le tronc, la verticale qui passe au
     milieu du corps. Toutes les couches s'écartent ensemble, du même pourcentage : les muscles gardent leur forme, leurs
     voisins et leurs tendons ; près d'une articulation ou d'une extrémité, le gain retombe.
     plan[j] : pour l'articulation j, soit un membre { a, u (axe unitaire), l (longueur), profil [[t, gain], …] }, soit
     un étage du tronc { z0, k }, soit rien. */
  const CARRURE = {
    humerus: [[0, 0.25], [0.5, 0.30], [1, 0.14]], avantBras: [[0, 0.14], [0.3, 0.19], [0.75, 0.07], [1, 0]],
    femur: [[0, 0.13], [0.4, 0.18], [1, 0.07]], tibia: [[0, 0.07], [0.3, 0.18], [0.8, 0.05], [1, 0]],
    tronc: { bassin: [0.09, 0.02], L5: [0.05, 0.035], L4: [0.045, 0.035], L3: [0.045, 0.035], L2: [0.045, 0.035], L1: [0.05, 0.035], thorax: [0.115, 0.05], clavicule: [0.13, -0.046], cou1: [0.07, 0.01], cou2: [0.04, 0], cou3: [0.015, 0] }
  };
  function planCarrure(SQ) {
    const parNom = Object.fromEntries(SQ.map((a, i) => [a.nom, i])), c = n => SQ[parNom[n]].centre;
    const membre = (de, vers, profil) => { const a = c(de), b = c(vers), u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], l = Math.hypot(u[0], u[1], u[2]) || 1; return { a, u: u.map(x => x / l), l, profil }; };
    return SQ.map(art => {
      const base = art.nom.replace(/\.[GD]$/, ''), cote = /\.D$/.test(art.nom) ? '.D' : '.G';
      if (base === 'humerus') return membre('humerus' + cote, 'ulna' + cote, CARRURE.humerus);
      if (base === 'ulna' || base === 'radius') return membre('ulna' + cote, 'main' + cote, CARRURE.avantBras);
      if (base === 'femur') return membre('femur' + cote, 'tibia' + cote, CARRURE.femur);
      if (base === 'tibia') return membre('tibia' + cote, 'pied' + cote, CARRURE.tibia);
      const t = CARRURE.tronc[base];
      return t ? { k: t[0], z0: art.centre[2] + t[1] } : null;
    });
  }
  const gainProfil = (profil, t) => {
    if (t <= profil[0][0]) return profil[0][1];
    for (let i = 1; i < profil.length; i++) if (t <= profil[i][0]) { const x = (t - profil[i - 1][0]) / (profil[i][0] - profil[i - 1][0]); return profil[i - 1][1] + (profil[i][1] - profil[i - 1][1]) * x; }
    return profil[profil.length - 1][1];
  };
  /* « Par la corde ». Les sommets suivent leurs articulations en quaternions duaux (voir le programme des sommets) ;
     ceux qui sont partagés entre le tronc et un membre vont en plus, pour une part, droit entre les places que chaque
     articulation leur donnerait (la corde) — c'est ce qui empêche la poche à côté du bras levé et la chair qui pend
     sous la fesse quand la cuisse se plie. CORDE : cette part, au plus, par endroit.
       epaule         — entre le tronc et le bras ;
       hancheArriere  — entre le bassin et la jambe, derrière le centre de la hanche (fesse, ischio-jambiers) ;
       hancheAvant    — devant (le pli de l'aine, qui s'écraserait s'il allait tout droit).
     corde(SQ, reglage) rend la fonction qui donne la part d'un sommet d'après ses quatre attaches et sa place au repos ;
     marquerCorde l'écrit dans l'octet libre de chaque sommet (le 11e), que le programme et les mesures lisent tel quel.
     reglage : rien (CORDE), un nombre (tout est réduit dans la proportion nombre / CORDE.epaule ; 0 : rien ne va par
     la corde) ou un objet { epaule, hancheArriere, hancheAvant }. */
  const CORDE = { epaule: 0.85, hancheArriere: 0.8, hancheAvant: 0.3 };
  function reglageCorde(r) {
    if (r == null) return CORDE;
    if (typeof r === 'number') { const k = Math.max(0, r) / CORDE.epaule, o = {}; for (const c in CORDE) o[c] = Math.min(1, CORDE[c] * k); return o; }
    return Object.assign({}, CORDE, r);
  }
  function corde(SQ, reglage) {
    const R = reglageCorde(reglage), noms = (SQ || []).map(a => a.nom || '');
    const bras = noms.map(n => /^(humerus|ulna|radius|main|doigt).*\.G$/.test(n)), jambe = noms.map(n => /^(femur|tibia|pied|orteils)\.G$/.test(n));
    const iH = noms.indexOf('femur.G'), zH = iH >= 0 ? SQ[iH].centre[2] : 0;
    const lisse = t => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
    return (J, W, o, x, y, z) => {
      let wb = 0, wj = 0, wt = 0;
      for (let i = 0; i < 4; i++) { const w = W[o + i], a = J[o + i]; wt += w; if (bras[a]) wb += w; else if (jambe[a]) wj += w; }
      if (!(wt > 0)) return 0;
      const pb = wb / wt, pj = wj / wt;
      let c = R.epaule * lisse(Math.min(pb, 1 - pb) / 0.12);
      if (pj > 0 && pj < 1) { const arriere = lisse((zH + 0.02 - z) / 0.05); c = Math.max(c, (R.hancheAvant + (R.hancheArriere - R.hancheAvant) * arriere) * lisse(Math.min(pj, 1 - pj) / 0.12)); }
      return c;
    };
  }
  /* (attaches : où commencent, dans chaque sommet, ses quatre articulations — les poids les suivent ; 12 pour le
     modèle, 20 pour le film de la peau, qui porte là les attaches du muscle qu'il recouvre.) */
  function marquerCorde(sommets, pas, boite, SQ, reglage, garder, attaches) {
    const part = corde(SQ, reglage), vue = new DataView(sommets.buffer, sommets.byteOffset, sommets.byteLength), nb = Math.floor(sommets.byteLength / pas), J = [0, 0, 0, 0], W = [0, 0, 0, 0], oa = attaches || 12;
    for (let v = 0; v < nb; v++) {
      const o = v * pas;
      if (garder && garder(v, o)) { sommets[o + 11] = 0; continue; }
      for (let k = 0; k < 4; k++) { J[k] = sommets[o + oa + k]; W[k] = sommets[o + oa + 4 + k] / 255; }
      const c = part(J, W, 0, boite.min[0] + vue.getUint16(o, true) / 65535 * boite.etendue[0], boite.min[1] + vue.getUint16(o + 2, true) / 65535 * boite.etendue[1], boite.min[2] + vue.getUint16(o + 4, true) / 65535 * boite.etendue[2]);
      sommets[o + 11] = Math.round(255 * Math.max(0, Math.min(1, c)));
    }
    return sommets;
  }
  /* Répondère les muscles autour de l'épaule et de l'avant-bras, une fois au chargement. Les poids du fichier viennent
     de la proximité des os au repos, bras le long du corps : le grand dorsal, le dentelé, le grand pectoral sont alors
     tout près de l'humérus et de l'omoplate, et en héritent des poids loin de leurs attaches. Bras levé, ces sommets
     tournaient sur de grands arcs autour de l'épaule et le muscle se déchirait en éclats sous l'aisselle. Règles :
     – avant-bras : la torsion (pronation) se répartit le long de l'avant-bras — tout suit l'ulna au coude, le radius
       au poignet — au lieu de dépendre de l'os le plus proche (deux sommets voisins tournaient de 180° l'un sans l'autre) ;
     – grand dorsal : il va du dos à l'humérus en épousant le flanc. Sa part « bras » ne tourne plus avec l'humérus
       autour de l'épaule : elle suit une attache — une articulation ajoutée au squelette (attache.dorsal.G…), qui
       emmène le muscle là où va le point d'insertion du tendon, en glissant autour du tronc : une rotation autour
       d'un axe vertical (l'insertion passe vers l'avant ou vers l'arrière), une montée (elle s'élève avec le bras),
       un écart (elle s'éloigne de l'axe), et l'évasement du flanc (en montant, le muscle s'écarte d'autant que le
       tronc s'élargit vers l'aisselle). L'axe est celui de l'arrondi du flanc que le muscle épouse, mesuré sur lui
       (le tronc est large et plat : autour de son axe central, le dos rentrerait dans les côtes en tournant vers le
       flanc). Cette part se règle d'après la longueur de chaque fibre, mesurée le long du muscle : entière au bout
       du tendon, nulle à son origine le long de la colonne ; là où le trapèze le recouvre, il ne glisse pas. Bras
       levé, le muscle s'étire vers son attache sans partir en aile ni sortir à travers le trapèze ; seul le bout du
       tendon reste collé à l'os. (Le grand pectoral garde les poids du fichier : une attache le faisait remonter
       par-dessus la clavicule, bras au-dessus de la tête.) ;
     – autres muscles du tronc (dos, thorax, abdomen) : le poids du bras est borné d'après la distance à l'épaule —
       entier à 8,5 cm, puis décroissant comme le carré ; le poids de l'omoplate ne reste entier que pour les muscles
       qui s'y attachent (trapèzes, rhomboïdes, dentelé antérieur…), réduit pour le grand dorsal qui glisse dessous
       (sauf là où le trapèze le tient), nul pour les autres ;
     – muscles du bras (long triceps, biceps) : au-delà de 5 cm de l'épaule ils suivent l'humérus, pas l'omoplate ;
     – muscles de la cuisse (ischio-jambiers, gracile, adducteurs…) : le bassin ne les tient que près de la hanche.
       Les poids du fichier lui laissaient encore un quart à un tiers du milieu de la cuisse jusqu'au-dessus du genou ;
       cuisse pliée (fond du squat), la règle de la hanche (par la corde) tirait alors cette chair vers sa place au
       repos sous la fesse : le demi-tendineux, le gracile, le grand adducteur pendaient de 5 à 6,5 cm sous la cuisse.
       Le poids du bassin reste entier jusqu'à 22 % de la longueur du fémur (≈ 9 cm sous la hanche), s'éteint à 50 %
       (≈ 20 cm) ; ce qui est retiré revient au fémur. La fesse et le haut des ischio-jambiers ne changent pas ;
     – puis les poids sont lissés de proche en proche sur le maillage de chaque muscle concerné (les sommets confondus
       restent identiques : pas de fente), pour que la transition soit progressive.
     sommets : rangement de atlas.bin ; indices : ceux du fichier (locaux, 16 bits) ; garder(v, o) : vrai pour un os. */
  function reponderer(sommets, pas, E, indices, garder) {
    const SQ = E.squelette || [], S = E.structures || [], noms = SQ.map(a => a.nom || ''), bo = E.boite;
    const num = n => noms.indexOf(n), jTh = num('thorax'), jCl = num('clavicule.G'), jHu = num('humerus.G'), jUl = num('ulna.G'), jRa = num('radius.G'), jMa = num('main.G');
    if (jTh < 0 || jCl < 0 || jHu < 0 || jUl < 0 || jRa < 0 || jMa < 0 || !indices || SQ.some(a => a.virtuel)) return sommets;
    if (E.articulationsFichier == null) E.articulationsFichier = SQ.length;
    const vue = new DataView(sommets.buffer, sommets.byteOffset, sommets.byteLength);
    const X = v => bo.min[0] + vue.getUint16(v * pas, true) / 65535 * bo.etendue[0], Y = v => bo.min[1] + vue.getUint16(v * pas + 2, true) / 65535 * bo.etendue[1], Z = v => bo.min[2] + vue.getUint16(v * pas + 4, true) / 65535 * bo.etendue[2];
    const estBras = noms.map(n => /^(humerus|ulna|radius|main|doigt).*\.G$/.test(n));
    const cH = SQ[jHu].centre, cU = SQ[jUl].centre, cR = SQ[jRa].centre, cM = SQ[jMa].centre;
    // La cuisse : du centre de la hanche (tête du fémur) au genou (tête du tibia).
    const jBa = num('bassin'), jFe = num('femur.G'), jTi = num('tibia.G'), jambe = jBa >= 0 && jFe >= 0 && jTi >= 0;
    const cFe = jambe ? SQ[jFe].centre : null, axeF = jambe ? [SQ[jTi].centre[0] - cFe[0], SQ[jTi].centre[1] - cFe[1], SQ[jTi].centre[2] - cFe[2]] : null;
    const LF2 = jambe ? axeF[0] * axeF[0] + axeF[1] * axeF[1] + axeF[2] * axeF[2] : 1;
    const coude = [(cU[0] + cR[0]) / 2, (cU[1] + cR[1]) / 2, (cU[2] + cR[2]) / 2], axe = [cM[0] - coude[0], cM[1] - coude[1], cM[2] - coude[2]], L2 = axe[0] * axe[0] + axe[1] * axe[1] + axe[2] * axe[2];
    const TRONC = { dos: 1, thorax: 1, abdomen: 1 }, OMOPLATE = /^(trapeze|grand_rhomboide|petit_rhomboide|elevateur_scapula|petit_pectoral|subclavier|pectoral_claviculaire|dentele_anterieur)/, GLISSE = /^grand_dorsal$/;
    const J = [0, 0, 0, 0], W = [0, 0, 0, 0];
    const lire = o => { for (let k = 0; k < 4; k++) { J[k] = sommets[o + 12 + k]; W[k] = sommets[o + 16 + k]; } };
    // Écrit des poids (articulation → poids) : les quatre plus forts, ramenés à une somme de 255.
    const ecrire = (o, js, ws, n) => {
      for (let k = 0; k < 4; k++) { let m = -1; for (let i = 0; i < n; i++) if (ws[i] > 1e-4 && (m < 0 || ws[i] > ws[m])) m = i; if (m < 0) { J[k] = k ? J[0] : jTh; W[k] = 0; } else { J[k] = js[m]; W[k] = ws[m]; ws[m] = 0; } }
      const t = W[0] + W[1] + W[2] + W[3]; if (!(t > 0)) { W[0] = 1; W[1] = W[2] = W[3] = 0; }
      let reste = 255; for (let k = 3; k > 0; k--) { const b = Math.round(255 * W[k] / (t || 1)); sommets[o + 16 + k] = b; reste -= b; sommets[o + 12 + k] = J[k]; }
      sommets[o + 16] = Math.max(0, reste); sommets[o + 12] = J[0];
    };
    const js = new Int32Array(8), ws = new Float32Array(8);
    // Ajoute w à l'articulation j dans la liste de travail (js, ws, n) ; rend le nouveau n.
    const plus = (j, w, n) => { for (let i = 0; i < n; i++) if (js[i] === j) { ws[i] += w; return n; } js[n] = j; ws[n] = w; return n + 1; };
    const lisse = t => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
    // Les attaches : par groupe de muscles, le point d'insertion sur l'humérus (le barycentre des sommets presque
    // entièrement au bras : le bout du tendon), et les deux articulations ajoutées (gauche, droite en miroir).
    // (portee : jusqu'où, depuis l'insertion, le muscle suit son attache quand on ne connaît pas la longueur de ses fibres.)
    const ATTACHES = [{ cle: 'dorsal', motif: /^grand_dorsal$/, de: jTh, portee: 0.26, axe: 'muscle', tenuPar: /^trapeze_(inferieur|moyen)$/ }];
    const planT = planCarrure(SQ)[jTh], zTronc = planT && planT.z0 != null ? planT.z0 : SQ[jTh].centre[2];
    // Le maillage d'un muscle, sommets confondus soudés : uid (numéro soudé de chaque sommet), et les voisins de chacun
    // — ceux du maillage (une arête partagée par deux triangles compte deux fois : sans importance pour une moyenne),
    // et tous les sommets à moins de 12 mm : un muscle est fait de faisceaux séparés, posés côte à côte ; sans ce
    // voisinage de proximité, chaque faisceau serait traité seul et bougerait sans ses voisins (c'est ce qui les
    // faisait partir en éclats).
    const PROCHE = 0.012;
    const maillage = st => {
      const nV = st.nbSommets, v0 = st.sommets, uid = new Int32Array(nV), cles = new Map();
      let nU = 0;
      for (let i = 0; i < nV; i++) { const o = (v0 + i) * pas, cle = vue.getUint16(o, true) + 65536 * (vue.getUint16(o + 2, true) + 65536 * vue.getUint16(o + 4, true)); let u = cles.get(cle); if (u === undefined) { u = nU++; cles.set(cle, u); } uid[i] = u; }
      const px = new Float32Array(nU), py = new Float32Array(nU), pz = new Float32Array(nU);
      for (let i = 0; i < nV; i++) { const u = uid[i]; px[u] = X(v0 + i); py[u] = Y(v0 + i); pz[u] = Z(v0 + i); }
      const cases = new Map(), caseDe = u => Math.floor(px[u] / PROCHE + 512) + 1024 * (Math.floor(py[u] / PROCHE) + 1024 * Math.floor(pz[u] / PROCHE + 512));
      for (let u = 0; u < nU; u++) { const c = caseDe(u); let l = cases.get(c); if (!l) cases.set(c, l = []); l.push(u); }
      const listes = new Array(nU); for (let u = 0; u < nU; u++) listes[u] = [];
      const nT = st.nbIndices / 3;
      for (let t = 0; t < nT; t++) { const a = uid[indices[st.indices + t * 3]], b = uid[indices[st.indices + t * 3 + 1]], c = uid[indices[st.indices + t * 3 + 2]]; listes[a].push(b, c); listes[b].push(a, c); listes[c].push(a, b); }
      for (let u = 0; u < nU; u++) {
        const cx = Math.floor(px[u] / PROCHE + 512), cy = Math.floor(py[u] / PROCHE), cz = Math.floor(pz[u] / PROCHE + 512);
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
          const l = cases.get(cx + a + 1024 * (cy + b + 1024 * (cz + c))); if (!l) continue;
          for (const w of l) if (w > u) { const dx = px[u] - px[w], dy = py[u] - py[w], dz = pz[u] - pz[w]; if (dx * dx + dy * dy + dz * dz < PROCHE * PROCHE) { listes[u].push(w); listes[w].push(u); } }
        }
      }
      const debut = new Int32Array(nU + 1); for (let u = 0; u < nU; u++) debut[u + 1] = debut[u] + listes[u].length;
      const vois = new Int32Array(debut[nU]); for (let u = 0; u < nU; u++) vois.set(listes[u], debut[u]);
      return { uid, nU, debut, vois, px, py, pz };
    };
    // La distance le long d'un muscle depuis des sommets de départ (graine[u] vrai), de proche en proche sur le
    // maillage. Un point du muscle peut être tout près de l'insertion à vol d'oiseau (le grand dorsal passe sous
    // l'aisselle) et loin d'elle le long des fibres.
    const distances = (m, graine) => {
      const { nU, debut, vois, px, py, pz } = m, d = new Float32Array(nU).fill(Infinity), fait = new Uint8Array(nU);
      // Au plus court d'abord (Dijkstra) : un tas des sommets à voir, rangés par distance ; un sommet peut y être
      // plusieurs fois, seule sa première sortie compte.
      let tas = new Int32Array(Math.max(16, nU)), cle = new Float32Array(tas.length), n = 0;
      const pousser = (u, l) => {
        if (n === tas.length) { const t = new Int32Array(2 * n), c = new Float32Array(2 * n); t.set(tas); c.set(cle); tas = t; cle = c; }
        let i = n++; while (i > 0) { const p = (i - 1) >> 1; if (cle[p] <= l) break; tas[i] = tas[p]; cle[i] = cle[p]; i = p; }
        tas[i] = u; cle[i] = l;
      };
      const tirer = () => {
        const u = tas[0], der = tas[--n], l = cle[n]; let i = 0;
        for (;;) { let f = 2 * i + 1; if (f >= n) break; if (f + 1 < n && cle[f + 1] < cle[f]) f++; if (cle[f] >= l) break; tas[i] = tas[f]; cle[i] = cle[f]; i = f; }
        tas[i] = der; cle[i] = l; return u;
      };
      for (let u = 0; u < nU; u++) if (graine[u]) { d[u] = 0; pousser(u, 0); }
      while (n) {
        const u = tirer(); if (fait[u]) continue; fait[u] = 1;
        const du = d[u];
        for (let k = debut[u]; k < debut[u + 1]; k++) { const w = vois[k]; if (fait[w]) continue; const l = du + Math.hypot(px[u] - px[w], py[u] - py[w], pz[u] - pz[w]); if (l < d[w]) { d[w] = l; pousser(w, l); } }
      }
      return d;
    };
    /* La part de chaque sommet (soudé) d'un muscle qui suit son attache : 1 au bout du tendon, 0 à l'origine du muscle.
       – Le bout du tendon : les sommets presque entièrement au bras d'après les poids du fichier, à moins de 3 cm du
         point d'insertion I (ces poids donnent parfois presque tout au bras bien plus loin sur le muscle).
       – L'origine : la partie tendineuse du muscle loin de l'insertion (l'aponévrose du grand dorsal le long de la
         colonne). Avec elle, chaque fibre a sa longueur — de la distance au tendon plus la distance à l'origine — et
         la part s'éteint aux 85 % de cette longueur : les fibres hautes du grand dorsal, courtes, restent ancrées
         près de la colonne (sous le trapèze) pendant que les longues s'étirent sur tout le flanc. Sans origine
         tendineuse, la part s'éteint à la portée donnée. Elle est entière jusqu'à 2 cm du bout du tendon. */
    const partsDe = (st, m, I, portee) => {
      const { uid, nU, px, py, pz } = m, v0 = st.sommets, bout = new Uint8Array(nU), origine = new Uint8Array(nU);
      let meilleur = -1, pMax = Infinity, nBout = 0, nOrigine = 0;
      for (let i = 0; i < st.nbSommets; i++) {
        const u = uid[i], o = (v0 + i) * pas;
        let wb = 0, wt = 0; for (let k = 0; k < 4; k++) { const w = sommets[o + 16 + k]; wt += w; if (estBras[sommets[o + 12 + k]]) wb += w; }
        const dI = Math.hypot(px[u] - I[0], py[u] - I[1], pz[u] - I[2]);
        if (meilleur < 0 || dI < pMax) { pMax = dI; meilleur = u; }
        if (wt > 0 && wb / wt >= 0.85 && dI < 0.03 && !bout[u]) { bout[u] = 1; nBout++; }
        if (sommets[o + 7] >= 128 && dI > 0.1 && !origine[u]) { origine[u] = 1; nOrigine++; }
      }
      if (!nBout && meilleur >= 0) bout[meilleur] = 1;
      const d1 = distances(m, bout), d2 = nOrigine >= 8 ? distances(m, origine) : null, part = new Float32Array(nU);
      for (let u = 0; u < nU; u++) {
        if (d1[u] === Infinity) continue;
        const fin = d2 ? (d2[u] === Infinity ? portee : Math.max(0.12, Math.min(0.3, 0.85 * (d1[u] + d2[u])))) : portee;
        part[u] = 1 - lisse((d1[u] - 0.02) / (fin - 0.02));
      }
      return part;
    };
    /* Le cercle (vu de dessus) qui épouse au mieux des points pondérés [x, z, poids] : moindres carrés sur
       x² + z² + a·x + b·z + c = 0. Rend [cx, cz, rayon, écart moyen], ou null. */
    const cercle = pts => {
      let Sxx = 0, Sxz = 0, Szz = 0, Sx = 0, Sz = 0, S1 = 0, Sxr = 0, Szr = 0, Sr = 0;
      for (const [x, z, w] of pts) { const r = x * x + z * z; Sxx += w * x * x; Sxz += w * x * z; Szz += w * z * z; Sx += w * x; Sz += w * z; S1 += w; Sxr += w * x * r; Szr += w * z * r; Sr += w * r; }
      const A = [[Sxx, Sxz, Sx, -Sxr], [Sxz, Szz, Sz, -Szr], [Sx, Sz, S1, -Sr]];
      for (let i = 0; i < 3; i++) {
        let p = i; for (let k = i + 1; k < 3; k++) if (Math.abs(A[k][i]) > Math.abs(A[p][i])) p = k;
        if (!(Math.abs(A[p][i]) > 1e-12)) return null;
        const t = A[i]; A[i] = A[p]; A[p] = t;
        for (let k = i + 1; k < 3; k++) { const f = A[k][i] / A[i][i]; for (let j = i; j < 4; j++) A[k][j] -= f * A[i][j]; }
      }
      const s = [0, 0, 0]; for (let i = 2; i >= 0; i--) { let v = A[i][3]; for (let j = i + 1; j < 3; j++) v -= A[i][j] * s[j]; s[i] = v / A[i][i]; }
      const cx = -s[0] / 2, cz = -s[1] / 2, r = Math.sqrt(Math.max(0, cx * cx + cz * cz - s[2]));
      let e = 0; for (const [x, z, w] of pts) e += w * Math.abs(Math.hypot(x - cx, z - cz) - r);
      return [cx, cz, r, e / S1];
    };
    const attacheDe = new Map();
    for (const at of ATTACHES) {
      const L = [], muscles = S.filter(st => at.motif.test(st.id));
      for (const st of muscles) for (let v = st.sommets; v < st.sommets + st.nbSommets; v++) {
        const o = v * pas; let wb = 0, wt = 0; for (let k = 0; k < 4; k++) { const w = sommets[o + 16 + k]; wt += w; if (estBras[sommets[o + 12 + k]]) wb += w; }
        if (wt > 0 && wb > 0) L.push([wb / wt, v]);
      }
      if (L.length < 8) continue;
      L.sort((a, b) => b[0] - a[0]);
      let n = 0; while (n < L.length && L[n][0] >= 0.85) n++;
      n = Math.max(n, Math.min(24, L.length));
      const I = [0, 0, 0]; let tot = 0; for (let i = 0; i < n; i++) { const w = L[i][0], v = L[i][1]; I[0] += w * X(v); I[1] += w * Y(v); I[2] += w * Z(v); tot += w; }
      I[0] /= tot; I[1] /= tot; I[2] /= tot;
      // L'axe (vertical) autour duquel le muscle glisse. Le tronc est large et plat : autour de son axe central, un
      // point du dos qui tourne vers le flanc rentre dans les côtes. Le grand dorsal tourne donc autour de l'arrondi
      // qu'il épouse lui-même — le cercle qui suit au mieux, vu de dessus, sa partie qui glisse (sous l'aisselle).
      let axe = [0, zTronc], evase = 0;
      const champs = muscles.map(st => { const m = maillage(st); return { st, m, part: partsDe(st, m, I, at.portee), tenu: new Float32Array(m.nU) }; });
      // Tenu par un muscle qui le recouvre (le haut du grand dorsal passe sous le trapèze) : là, il ne glisse pas —
      // il sortirait à travers lui — et suit ce qui le tient (il garde ses poids d'omoplate, les mêmes que ceux du
      // trapèze au-dessus de lui). La part s'éteint de 4 cm à 1 cm du muscle qui le tient.
      if (at.tenuPar) {
        const T = []; for (const st of S) if (at.tenuPar.test(st.id)) for (let v = st.sommets; v < st.sommets + st.nbSommets; v++) T.push(X(v), Y(v), Z(v));
        if (T.length) for (const { m, part, tenu } of champs) for (let u = 0; u < m.nU; u++) {
          const x = m.px[u], y = m.py[u], z = m.pz[u]; let d2 = Infinity;
          for (let k = 0; k < T.length; k += 3) { const dx = T[k] - x, dy = T[k + 1] - y, dz = T[k + 2] - z, q = dx * dx + dy * dy + dz * dz; if (q < d2) d2 = q; }
          const libre = lisse((Math.sqrt(d2) - 0.01) / 0.03);
          part[u] *= libre; tenu[u] = 1 - libre;
        }
      }
      if (at.axe === 'muscle') {
        const pts = [];
        // (Entre 6 et 17 cm sous l'insertion : plus haut, le muscle quitte le tronc pour le bras ; plus bas, il ne glisse plus.)
        for (const { m, part } of champs) for (let u = 0; u < m.nU; u++) { const h = I[1] - m.py[u]; if (part[u] > 0.02 && part[u] < 0.95 && h > 0.06 && h < 0.17) pts.push([m.px[u], m.pz[u], 1]); }
        const c = pts.length >= 60 ? cercle(pts) : null;
        if (c && c[2] > 0.04 && c[2] < 0.2 && c[3] < 0.2 * c[2]) {
          axe = [c[0], c[1]];
          // L'évasement : le tronc s'élargit vers l'aisselle. De combien la partie qui glisse s'écarte de l'axe par
          // mètre de hauteur (la pente de sa distance à l'axe) : un point qui monte avec le bras s'écartera d'autant,
          // au lieu de rentrer dans le dentelé et les côtes, plus larges à sa nouvelle hauteur.
          let Sw = 0, Sy = 0, Sr = 0, Syy = 0, Syr = 0;
          for (const { m, part } of champs) for (let u = 0; u < m.nU; u++) { const h = I[1] - m.py[u]; if (part[u] > 0.05 && part[u] < 0.95 && h > 0.03 && h < 0.25) { const r = Math.hypot(m.px[u] - axe[0], m.pz[u] - axe[1]); Sw++; Sy += m.py[u]; Sr += r; Syy += m.py[u] * m.py[u]; Syr += m.py[u] * r; } }
          const v = Syy - Sy * Sy / Sw; if (Sw > 30 && v > 1e-6) evase = Math.max(0, Math.min(0.35, (Syr - Sy * Sr / Sw) / v));
        }
      }
      const g = SQ.length, d = g + 1, deD = SQ[at.de].jumeau, huD = SQ[jHu].jumeau;
      SQ.push({ nom: 'attache.' + at.cle + '.G', parent: at.de, centre: I, jumeau: d, virtuel: { de: at.de, vers: jHu, axe, evase } });
      SQ.push({ nom: 'attache.' + at.cle + '.D', parent: deD, centre: [-I[0], I[1], I[2]], jumeau: g, virtuel: { de: deD, vers: huD, axe: [-axe[0], axe[1]], evase } });
      // Le bout du tendon a la sienne : avec l'origine bras bas, collé à l'humérus bras levé (voir ecrireQuaternions).
      const tg = SQ.length, td = tg + 1;
      SQ.push({ nom: 'tendon.' + at.cle + '.G', parent: at.de, centre: I, jumeau: td, virtuel: { de: at.de, vers: jHu, tendon: true } });
      SQ.push({ nom: 'tendon.' + at.cle + '.D', parent: deD, centre: [-I[0], I[1], I[2]], jumeau: tg, virtuel: { de: deD, vers: huD, tendon: true } });
      for (const ch of champs) attacheDe.set(ch.st, { j: g, jt: tg, de: at.de, m: ch.m, part: ch.part, tenu: ch.tenu });
    }
    const aLisser = [];
    for (const st of S) {
      const tronc = TRONC[st.region] === 1, avant = st.region === 'avant_bras', bras = st.region === 'bras', epaule = st.region === 'epaule', cuisse = jambe && st.region === 'cuisse';
      if (!(tronc || avant || bras || epaule || cuisse)) continue;
      const att = attacheDe.get(st) || null, jAt = att ? att.j : -1;
      const fCl = tronc ? (OMOPLATE.test(st.id) ? 1 : GLISSE.test(st.id) ? 0.3 : 0) : 1;
      let touche = false;
      for (let v = st.sommets; v < st.sommets + st.nbSommets; v++) {
        const o = v * pas; if (garder && garder(v, o)) continue;
        lire(o);
        let n = 0, change = false; for (let k = 0; k < 4; k++) if (W[k] > 0) n = plus(J[k], W[k], n);
        const x = X(v), y = Y(v), z = Z(v), rH = Math.hypot(x - cH[0], y - cH[1], z - cH[2]);
        if (avant) {
          // La part de l'avant-bras (ulna + radius) se partage d'après la place le long de l'avant-bras.
          let wu = 0, wr = 0; for (let i = 0; i < n; i++) { if (js[i] === jUl) { wu = ws[i]; ws[i] = 0; } else if (js[i] === jRa) { wr = ws[i]; ws[i] = 0; } }
          if (wu + wr > 0) { const t = Math.max(0, Math.min(1, (((x - coude[0]) * axe[0] + (y - coude[1]) * axe[1] + (z - coude[2]) * axe[2]) / L2 - 0.08) / 0.84)); n = plus(jUl, (wu + wr) * (1 - t), n); n = plus(jRa, (wu + wr) * t, n); change = true; }
        }
        if (att) {
          // Grand dorsal : la part qui suit le bras ne vient plus des poids du fichier (irréguliers d'un sommet à
          // l'autre : le muscle se plissait) mais de sa place le long de ses fibres (voir partsDe). Elle va à
          // l'attache ; le bout du tendon (part presque entière) à la sienne, qui le colle à l'humérus bras levé. Bras
          // bas, l'une et l'autre restent avec le tronc, et le muscle avec elles : il ne passe plus du dos au bras en pont
          // (voir ecrireQuaternions).
          const part = att.part[att.m.uid[v - st.sommets]], colle = part * lisse((part - 0.94) / 0.06);
          let wt = 0, wa = 0; for (let i = 0; i < n; i++) { wt += ws[i]; if (!estBras[js[i]]) wa += ws[i]; }
          for (let i = 0; i < n; i++) ws[i] = estBras[js[i]] ? 0 : (wa > 0 ? ws[i] / wa : 0) * wt * (1 - part);
          if (!(wa > 0)) n = plus(att.de, wt * (1 - part), n);
          n = plus(jAt, wt * (part - colle), n); n = plus(att.jt, wt * colle, n); change = true;
        }
        if (tronc && jAt < 0) {
          // Le bras : borné d'après la distance à l'épaule ; ce qui est retiré revient aux autres os du sommet (au thorax s'il n'y en a pas).
          let wb = 0, wa = 0; for (let i = 0; i < n; i++) if (estBras[js[i]]) wb += ws[i]; else wa += ws[i];
          const tout = wb + wa, borne = tout * Math.min(1, Math.pow(0.085 / Math.max(rH, 1e-3), 2));
          if (wb > borne + 0.5) { const k = borne / wb, rendu = wb - borne; for (let i = 0; i < n; i++) if (estBras[js[i]]) ws[i] *= k; else if (wa > 0) ws[i] += rendu * ws[i] / wa; if (!(wa > 0)) n = plus(jTh, rendu, n); change = true; }
        }
        if (tronc && fCl < 1) {
          // (Là où un muscle de l'omoplate le tient, le muscle garde son poids d'omoplate.)
          const f = att ? fCl + (1 - fCl) * att.tenu[att.m.uid[v - st.sommets]] : fCl;
          if (f < 1) for (let i = 0; i < n; i++) if (js[i] === jCl && ws[i] > 0) { const rendu = ws[i] * (1 - f); ws[i] -= rendu; n = plus(jTh, rendu, n); change = true; break; }
        }
        if (cuisse) {
          // Le bassin ne tient la chair de la cuisse que près de la hanche (t : la place le long du fémur, 0 à la
          // hanche, 1 au genou) ; ce qui est retiré revient au fémur.
          const t = ((x - cFe[0]) * axeF[0] + (y - cFe[1]) * axeF[1] + (z - cFe[2]) * axeF[2]) / LF2, garde = 1 - lisse((t - 0.22) / 0.28);
          if (garde < 1) for (let i = 0; i < n; i++) if (js[i] === jBa && ws[i] > 0) { const rendu = ws[i] * (1 - garde); if (rendu > 0.5) { ws[i] -= rendu; n = plus(jFe, rendu, n); change = true; } break; }
        }
        if (bras) {
          // Long triceps, biceps : au-delà de 5 cm de l'épaule, ils suivent l'humérus.
          for (let i = 0; i < n; i++) if (js[i] === jCl && ws[i] > 0) { const garde = ws[i] * Math.min(1, Math.pow(0.05 / Math.max(rH, 1e-3), 2)), rendu = ws[i] - garde; if (rendu > 0.5) { ws[i] = garde; n = plus(jHu, rendu, n); change = true; } break; }
        }
        for (let i = 0; i < n; i++) if (js[i] === jCl || js[i] === jHu || js[i] === jAt) touche = true;
        if (change) ecrire(o, js, ws, n);
      }
      if (touche || avant) aLisser.push(st);
    }
    // Lissage : sur chaque muscle concerné, les poids se moyennent de proche en proche (sommets confondus soudés).
    const TOURS = 6, PART = 0.6;
    for (const st of aLisser) {
      const nV = st.nbSommets, v0 = st.sommets, { uid, nU, debut, vois } = attacheDe.has(st) ? attacheDe.get(st).m : maillage(st);
      // Les poids, un tableau par articulation présente.
      const champs = new Map(), vu = new Uint8Array(nU);
      for (let i = 0; i < nV; i++) { const u = uid[i]; if (vu[u]) continue; vu[u] = 1; const o = (v0 + i) * pas; for (let k = 0; k < 4; k++) { const w = sommets[o + 16 + k]; if (!w) continue; const j = sommets[o + 12 + k]; let f = champs.get(j); if (!f) champs.set(j, f = new Float32Array(nU)); f[u] += w; } }
      const tmp = new Float32Array(nU);
      for (const f of champs.values()) for (let tour = 0; tour < TOURS; tour++) {
        for (let u = 0; u < nU; u++) { const d0 = debut[u], d1 = debut[u + 1]; if (d1 === d0) { tmp[u] = f[u]; continue; } let m = 0; for (let k = d0; k < d1; k++) m += f[vois[k]]; tmp[u] = (1 - PART) * f[u] + PART * m / (d1 - d0); }
        f.set(tmp);
      }
      const liste = [...champs.entries()];
      for (let i = 0; i < nV; i++) { const o = (v0 + i) * pas; if (garder && garder(v0 + i, o)) continue; const u = uid[i]; let n = 0; for (const [j, f] of liste) if (f[u] > 0.5 && n < 8) { js[n] = j; ws[n] = f[u]; n++; } if (n) ecrire(o, js, ws, n); }
    }
    return sommets;
  }
  /* Éclaircit les ombres de contact du repos, une fois au chargement. L'ombrage de relief du fichier (octet 6) a été
     calculé au repos, bras le long du corps et jambes serrées : le flanc sous le bras, l'intérieur du bras, la main
     contre la cuisse, l'intérieur des cuisses y sont dans l'ombre de l'autre membre. Dès que le bras se lève ou que
     les jambes s'écartent, ces surfaces restaient noires. Ce qui regarde un autre membre tout proche (à moins de
     12 cm, face à lui) est ramené vers l'éclairement d'une surface dégagée ; de même les surfaces qu'un autre muscle
     recouvre au repos (voir plus bas). Le reste — creux entre les muscles, dessous des reliefs — ne change pas.
     garder(v, o) : vrai pour un os. */
  function eclaircirContacts(sommets, pas, E, garder) {
    const S = E.structures || [], bo = E.boite, vue = new DataView(sommets.buffer, sommets.byteOffset, sommets.byteLength);
    const BRAS = { bras: 1, avant_bras: 1, main: 1 }, TRONC = { thorax: 1, dos: 1, abdomen: 1, bassin: 1, cuisse: 1 }, JAMBE = { cuisse: 1, jambe: 1, pied: 1 };
    const X = v => bo.min[0] + vue.getUint16(v * pas, true) / 65535 * bo.etendue[0], Y = v => bo.min[1] + vue.getUint16(v * pas + 2, true) / 65535 * bo.etendue[1], Z = v => bo.min[2] + vue.getUint16(v * pas + 4, true) / 65535 * bo.etendue[2];
    const lisse = t => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
    const CIBLE = 0.74, LOIN = 0.12, PRES = 0.05, MAILLE = 0.12;
    // La normale (rangée en octaèdre sur deux octets signés), comme le programme des sommets la relit.
    const nor = [0, 0, 0];
    const normale = o => { const ex = Math.max(-1, vue.getInt8(o + 8) / 127), ey = Math.max(-1, vue.getInt8(o + 9) / 127); let x = ex, y = ey; const z = 1 - Math.abs(ex) - Math.abs(ey), t = Math.max(-z, 0); x += x >= 0 ? -t : t; y += y >= 0 ? -t : t; const l = Math.hypot(x, y, z) || 1; nor[0] = x / l; nor[1] = y / l; nor[2] = z / l; };
    // Deux semis de points (un sommet sur quatre du bras, un sur huit du tronc et des cuisses), rangés par mailles.
    const semis = (groupe, tous) => {
      const m = new Map();
      for (const st of S) if (groupe[st.region]) for (let v = st.sommets; v < st.sommets + st.nbSommets; v += tous) {
        const o = v * pas; if (garder && garder(v, o)) continue;
        const x = X(v), y = Y(v), z = Z(v), cle = Math.floor(x / MAILLE) + 64 * (Math.floor(y / MAILLE) + 64 * (Math.floor(z / MAILLE) + 32));
        let l = m.get(cle); if (!l) m.set(cle, l = []); l.push(x, y, z);
      }
      return m;
    };
    const semisBras = semis(BRAS, 4), semisTronc = semis(TRONC, 8);
    // Le point du semis le plus proche de (x, y, z), s'il est à moins de LOIN : sa distance, et le sens vers lui (dans vers).
    const vers = [0, 0, 0];
    const proche = (m, x, y, z) => {
      const cx = Math.floor(x / MAILLE), cy = Math.floor(y / MAILLE), cz = Math.floor(z / MAILLE); let d2 = LOIN * LOIN, trouve = false;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
        const l = m.get(cx + a + 64 * (cy + b + 64 * (cz + c + 32))); if (!l) continue;
        for (let i = 0; i < l.length; i += 3) { const dx = l[i] - x, dy = l[i + 1] - y, dz = l[i + 2] - z, q = dx * dx + dy * dy + dz * dz; if (q < d2) { d2 = q; vers[0] = dx; vers[1] = dy; vers[2] = dz; trouve = true; } }
      }
      return trouve ? Math.sqrt(d2) : -1;
    };
    for (const st of S) {
      // (Seules les structures de surface : ce qui est dessous est dans l'ombre de ce qui le recouvre, pas du bras.)
      const bras = BRAS[st.region] === 1, tronc = TRONC[st.region] === 1 && st.couche === 1, jambe = JAMBE[st.region] === 1 && st.couche === 1;
      if (!(bras || tronc || jambe)) continue;
      for (let v = st.sommets; v < st.sommets + st.nbSommets; v++) {
        const o = v * pas; if (garder && garder(v, o)) continue;
        const ombre = sommets[o + 6] / 255; if (ombre >= CIBLE) continue;
        const x = X(v), y = Y(v), z = Z(v);
        let part = 0;
        if (bras || (tronc && x > 0.04)) {
          // Face à l'autre groupe (le bras pour le tronc et la cuisse ; le tronc et la cuisse pour le bras), tout près.
          const d = proche(bras ? semisTronc : semisBras, x, y, z);
          if (d > 0.004) { normale(o); part = (1 - lisse((d - PRES) / (LOIN - PRES))) * lisse(((nor[0] * vers[0] + nor[1] * vers[1] + nor[2] * vers[2]) / d + 0.75) / 0.6); }   // tout ce qui ne lui tourne pas le dos : l'autre membre bouche une bonne part du ciel
        }
        if (jambe && x < 0.09) {
          // L'intérieur des jambes, face à l'autre jambe (le miroir) : d'autant plus qu'on est près du milieu.
          normale(o); part = Math.max(part, (1 - lisse((x - 0.035) / 0.055)) * lisse((-nor[0] - 0.05) / 0.45));
        }
        if (part > 0.01) sommets[o + 6] = Math.round(255 * (ombre + (CIBLE - ombre) * part));
      }
    }
    // Les surfaces couvertes au repos par un autre muscle (le grand dorsal sous le trapèze, le dentelé sous le grand
    // dorsal, les muscles profonds sous ceux de surface) : elles sont dans le noir parce que rien ne les éclaire tant
    // qu'elles sont couvertes — et on ne les voit pas. Quand l'omoplate ou le bras bouge, le muscle du dessus glisse et
    // les découvre : on leur donne d'avance l'ombre d'une surface à demi dégagée (FOND). Ne sont concernées que les
    // faces tournées vers le dehors du corps avec, juste devant elles (moins de 3 cm), la surface d'un autre muscle ;
    // les flancs des sillons entre deux muscles voisins, eux, regardent de côté : leur ombre reste.
    const SQ = E.squelette || [], plan = SQ.length ? planCarrure(SQ) : [], FOND = 0.55, M2 = 0.03;
    const tronc = plan.find((x, i) => x && x.z0 != null && SQ[i].nom === 'thorax') || plan.find(x => x && x.z0 != null) || null;
    const grille = new Map();
    S.forEach((st, k) => { for (let v = st.sommets; v < st.sommets + st.nbSommets; v += 2) { const o = v * pas; if (garder && garder(v, o)) continue; const x = X(v), y = Y(v), z = Z(v), cle = Math.floor(x / M2 + 64) + 256 * (Math.floor(y / M2) + 256 * Math.floor(z / M2 + 64)); let l = grille.get(cle); if (!l) grille.set(cle, l = []); l.push(x, y, z, k); } });
    S.forEach((st, k) => {
      for (let v = st.sommets; v < st.sommets + st.nbSommets; v++) {
        const o = v * pas; if (garder && garder(v, o)) continue;
        const ombre = sommets[o + 6] / 255; if (ombre >= FOND) continue;
        const x = X(v), y = Y(v), z = Z(v);
        // Le dehors : en s'éloignant de l'os que le sommet suit le plus (ou de l'axe du tronc).
        let jm = 0; for (let i = 1; i < 4; i++) if (sommets[o + 16 + i] > sommets[o + 16 + jm]) jm = i;
        const pl = plan[sommets[o + 12 + jm]] || tronc; if (!pl) continue;
        let rx, ry, rz;
        if (pl.u) { const t = Math.max(0, Math.min(pl.l, (x - pl.a[0]) * pl.u[0] + (y - pl.a[1]) * pl.u[1] + (z - pl.a[2]) * pl.u[2])); rx = x - pl.a[0] - t * pl.u[0]; ry = y - pl.a[1] - t * pl.u[1]; rz = z - pl.a[2] - t * pl.u[2]; }
        else { rx = x; ry = 0; rz = z - pl.z0; }
        const lr = Math.hypot(rx, ry, rz); if (lr < 1e-4) continue;
        normale(o);
        if ((nor[0] * rx + nor[1] * ry + nor[2] * rz) / lr < 0.35) continue;
        const cx = Math.floor(x / M2 + 64), cy = Math.floor(y / M2), cz = Math.floor(z / M2 + 64); let devant = Infinity;
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
          const l = grille.get(cx + a + 256 * (cy + b + 256 * (cz + c))); if (!l) continue;
          for (let i = 0; i < l.length; i += 4) {
            if (l[i + 3] === k) continue;
            const dx = l[i] - x, dy = l[i + 1] - y, dz = l[i + 2] - z, al = dx * nor[0] + dy * nor[1] + dz * nor[2];
            if (al < 0.003 || al > 0.03 || al >= devant) continue;
            if (dx * dx + dy * dy + dz * dz - al * al < 0.00015 + 0.25 * al * al) devant = al;
          }
        }
        if (devant < Infinity) { const part = 1 - lisse((devant - 0.02) / 0.01); if (part > 0.01) sommets[o + 6] = Math.round(255 * (ombre + (FOND - ombre) * part)); }
      }
    });
    return sommets;
  }
  /* Étoffe un tableau de sommets (rangement de atlas.bin et de atlas-peau.bin : position sur 3 × 16 bits dans la boîte,
     articulations aux octets 12 à 15, poids aux octets 16 à 19). Renvoie une copie des sommets et leur nouvelle boîte.
     garder(v) : vrai pour un sommet qui ne bouge pas (les os) ; articulation(j) : pour la peau, ramène une articulation
     intermédiaire à celle qu'elle accompagne. */
  function etoffer(sommets, pas, boite, SQ, force, garder, articulation) {
    const plan = planCarrure(SQ), nb = Math.floor(sommets.byteLength / pas), src = new DataView(sommets.buffer, sommets.byteOffset, sommets.byteLength);
    const P = new Float32Array(nb * 3), mini = [Infinity, Infinity, Infinity], maxi = [-Infinity, -Infinity, -Infinity];
    for (let v = 0; v < nb; v++) {
      const o = v * pas;
      let x = boite.min[0] + src.getUint16(o, true) / 65535 * boite.etendue[0], y = boite.min[1] + src.getUint16(o + 2, true) / 65535 * boite.etendue[1], z = boite.min[2] + src.getUint16(o + 4, true) / 65535 * boite.etendue[2];
      if (!(garder && garder(v, o))) {
        let dx = 0, dy = 0, dz = 0;
        for (let k = 0; k < 4; k++) {
          const w = sommets[o + 16 + k] / 255; if (!w) continue;
          let j = sommets[o + 12 + k]; if (articulation) j = articulation(j);
          const pl = plan[j]; if (!pl) continue;
          if (pl.u) {
            const ax = x - pl.a[0], ay = y - pl.a[1], az = z - pl.a[2], h = ax * pl.u[0] + ay * pl.u[1] + az * pl.u[2], g = w * gainProfil(pl.profil, h / pl.l);
            dx += g * (ax - h * pl.u[0]); dy += g * (ay - h * pl.u[1]); dz += g * (az - h * pl.u[2]);
          } else { dx += w * pl.k * x; dz += w * pl.k * (z - pl.z0); }
        }
        x += force * dx; y += force * dy; z += force * dz;
      }
      P[v * 3] = x; P[v * 3 + 1] = y; P[v * 3 + 2] = z;
      if (x < mini[0]) mini[0] = x; if (y < mini[1]) mini[1] = y; if (z < mini[2]) mini[2] = z;
      if (x > maxi[0]) maxi[0] = x; if (y > maxi[1]) maxi[1] = y; if (z > maxi[2]) maxi[2] = z;
    }
    const sortie = new Uint8Array(sommets.byteLength); sortie.set(sommets);
    const dst = new DataView(sortie.buffer), etendue = [maxi[0] - mini[0] || 1, maxi[1] - mini[1] || 1, maxi[2] - mini[2] || 1];
    for (let v = 0; v < nb; v++) for (let k = 0; k < 3; k++) dst.setUint16(v * pas + k * 2, Math.round((P[v * 3 + k] - mini[k]) / etendue[k] * 65535), true);
    return { sommets: sortie, boite: { min: mini, etendue } };
  }

  /* ---------- L'atlas ---------- */
  const VUES = { face: 0, gauche: 90, dos: 180, droite: -90 };
  const DEFAUTS = {
    muscle: '#a5463f', tendon: '#cdc4b3', os: '#c3baa7', accent: '#f472b6',
    clair: false,            // fond clair ou sombre : règle le liseré, les fantômes et l'ombre au sol
    estompe: 0.7,            // retrait des muscles non choisis (0 : aucun, 1 : gris)
    ppMax: 2,                // densité de pixels maximale (au-delà, le gain ne se voit plus sur un corps entier)
    champ: 24,               // angle de champ vertical, en degrés (longue focale : peu de déformation)
    peau: null,              // le fichier de la peau (atlas-peau.bin), s'il est là
    studio: false,           // l'éclairage des vidéos d'exercice : sillons adoucis (avec un thème couleur argile et la peau de niveau 2)
    niveauPeau: 0,           // 0 : écorché ; 1 : la peau — un film fin sur le corps, qui laisse voir les muscles ; pleine sur la tête, les mains et les pieds ;
                             // 2 : la peau de la tête, des mains et des pieds seulement (le corps reste un écorché, comme dans les vidéos)
    film: [0.2, 0.8],        // ce que le film laisse voir d'un muscle : au repos, puis coloré par une carte ou choisi
    teint: '#c89b80', poil: '#1b1512',
    chair: 1,                // la peau : 1, vivante (teint de chair, sang sous la surface) ; 0, une matière de la couleur « teint », accordée au corps
    carrure: 1               // carrure d'athlète : 0, le corps mince de Z-Anatomy ; 1, les chairs étoffées autour des os
  };

  /* Le thème qu'une carte donne au corps : { muscle, tendon, os, estompe } et la peau. Sans indication, la peau est
     vivante (teint de chair). Avec carte.peau, elle devient une matière de cette couleur, accordée au reste du corps :
     carte.poil pour les cheveux et les sourcils (à défaut, la même teinte assombrie). */
  function themeDeCarte(carte) {
    const c = carte || {};
    const t = { muscle: c.muscle || DEFAUTS.muscle, tendon: c.tendon || DEFAUTS.tendon, os: c.os || DEFAUTS.os, estompe: c.estompe != null ? c.estompe : DEFAUTS.estompe,
      teint: DEFAUTS.teint, poil: DEFAUTS.poil, chair: 1 };
    if (c.peau) { t.teint = c.peau; t.poil = c.poil || couleur(c.peau).map(x => Math.round(x * 0.5)); t.chair = 0; }
    return t;
  }

  function creer(conteneur, tampon, options) {
    const opt = Object.assign({}, DEFAUTS, options || {});
    const toile = document.createElement('canvas');
    toile.className = 'atlas-toile';
    toile.setAttribute('role', 'img');
    toile.setAttribute('aria-label', 'Corps en trois dimensions : fais-le tourner du doigt, touche un muscle pour le nommer');
    conteneur.appendChild(toile);
    const gl = toile.getContext('webgl2', { antialias: true, alpha: true, stencil: false, premultipliedAlpha: true, powerPreference: 'high-performance', preserveDrawingBuffer: false });
    if (!gl) { toile.remove(); throw new Error('atlas : WebGL 2 indisponible'); }

    const M = lireModele(tampon), E = M.entete, S = E.structures;
    const NB = S.length, NUM_OS = [E.os.pair, E.os.impair];
    // La préparation du modèle (carrure, ombres de contact, poids repris, part « par la corde ») ne dépend que du
    // fichier et des options : faite à la première ouverture, elle est gardée pour les suivantes (l'appli garde les
    // fichiers en mémoire et les redonne à chaque fiche ; seule la première ouverture paie ce calcul). La peau, de même,
    // une fois par fichier de peau. Rien n'écrit plus dans ces tableaux ensuite : les vues les partagent.
    const clePrep = [opt.carrure, opt.ombres !== false, opt.poids !== false, opt.corde == null ? '' : JSON.stringify(opt.corde)].join('|');
    let prepares = PREPARES.get(tampon); if (!prepares) PREPARES.set(tampon, prepares = {});
    const deja = prepares[clePrep], t0Prep = typeof performance !== 'undefined' ? performance.now() : 0;
    if (deja) {
      M.sommets = deja.sommets; E.boite = deja.boite; E.squelette = deja.squelette;
      if (deja.articulationsFichier != null) E.articulationsFichier = deja.articulationsFichier;
    } else {
      // La carrure : les sommets du modèle (hors os) sont étoffés, une fois pour toutes (la peau du fichier la porte déjà).
      if (opt.carrure > 0 && E.squelette && E.squelette.length) {
        const r = etoffer(M.sommets, E.octetsParSommet, E.boite, E.squelette, opt.carrure, (v, o) => M.sommets[o + 10] === NUM_OS[0] || M.sommets[o + 10] === NUM_OS[1]);
        M.sommets = r.sommets; E.boite = r.boite;
      }
      // « Par la corde » : la part de chaque sommet (hors os), écrite dans son octet libre. (Sans carrure, les sommets
      // sont encore ceux du fichier, que d'autres vues peuvent partager : on en prend une copie avant d'y écrire.)
      if (E.squelette && E.squelette.length) {
        if (M.sommets.buffer === tampon) M.sommets = M.sommets.slice();
        // Préparé d'avance dans le fichier (pour cette carrure) : appliqué tel quel ; sinon, calculé ici.
        const dEjaPret = opt.ombres !== false && opt.poids !== false && E.preparation && +opt.carrure === +E.preparation.carrure && appliquerPreparation(M.sommets, E.octetsParSommet, E, tampon);
        if (!dEjaPret) {
          if (opt.ombres !== false) eclaircirContacts(M.sommets, E.octetsParSommet, E, (v, o) => M.sommets[o + 10] === NUM_OS[0] || M.sommets[o + 10] === NUM_OS[1]);
          if (opt.poids !== false) reponderer(M.sommets, E.octetsParSommet, E, M.indicesLocaux(), (v, o) => M.sommets[o + 10] === NUM_OS[0] || M.sommets[o + 10] === NUM_OS[1]);
        }
        marquerCorde(M.sommets, E.octetsParSommet, E.boite, E.squelette, opt.corde, (v, o) => M.sommets[o + 10] === NUM_OS[0] || M.sommets[o + 10] === NUM_OS[1]);
      }
      prepares[clePrep] = { sommets: M.sommets, boite: E.boite, squelette: E.squelette, articulationsFichier: E.articulationsFichier };
    }
    // La peau est facultative : sans son fichier (ou s'il est illisible, ou posé sur une autre carrure ou un autre
    // squelette), l'atlas reste l'écorché. Elle porte déjà la carrure ; il lui manque la part « par la corde » de son
    // film, qui dépend du réglage : calculée une fois par fichier et par réglage, comme la préparation du modèle.
    const njFichier = E.articulationsFichier != null ? E.articulationsFichier : (E.squelette || []).length;
    let PE = null;
    try {
      if (opt.peau && E.squelette && E.squelette.length) {
        let pp = PREPARES.get(opt.peau); if (!pp) PREPARES.set(opt.peau, pp = {});
        const lue = pp.lue || (pp.lue = lirePeau(opt.peau)), cle = 'corde ' + (opt.corde == null ? '' : JSON.stringify(opt.corde));
        if (+lue.entete.carrure === +opt.carrure && lue.entete.articulations === njFichier) {
          if (!pp[cle]) pp[cle] = marquerCorde(lue.sommets.slice(), PAS_PEAU, lue.entete.boite, E.squelette, opt.corde, v => v < lue.premierDuCorps, 20);
          PE = { entete: lue.entete, sommets: pp[cle], indices: lue.indices, pairsReste: lue.pairsReste, corps: lue.corps, impairs: lue.impairs };
        }
      }
    } catch (e) { PE = null; }
    let niveauPeau = PE ? Math.max(0, Math.min(2, opt.niveauPeau | 0)) : 0;
    const preparation = { reprise: !!deja, ms: typeof performance !== 'undefined' ? Math.round(performance.now() - t0Prep) : 0 };
    // L'ordre de dessin : de la surface vers la profondeur (couche 1, puis 2, 3, 4, et le squelette pour finir). Un
    // muscle de surface dessiné d'abord masque d'avance ceux qu'il recouvre : la carte graphique écarte leurs points
    // au lieu de les colorer pour rien (l'ordre du fichier, alphabétique, colorait souvent les muscles profonds avant
    // de les recouvrir). L'image ne change pas. debutDessin[i] : où commencent, dans cet ordre, les indices de la
    // structure i. Si le fichier ne range pas les structures d'un seul tenant avant le squelette, son ordre est gardé.
    const nbIndicesStructures = S.reduce((t, s) => t + s.nbIndices, 0);
    const triParCouche = S.every(s => s.indices + s.nbIndices <= nbIndicesStructures) && nbIndicesStructures <= M.nbIndices;
    const ordreDessin = S.map((s, i) => i);
    if (triParCouche) ordreDessin.sort((a, b) => S[a].couche - S[b].couche || a - b);
    const debutDessin = new Array(S.length);
    { let k = 0; for (const i of ordreDessin) { debutDessin[i] = triParCouche ? k : S[i].indices; k += S[i].nbIndices; } }
    const parId = new Map(S.map((s, i) => [s.id, i]));
    const hauteur = E.boite.etendue[1], centreCorps = [0, E.boite.min[1] + hauteur / 2, E.boite.min[2] + E.boite.etendue[2] / 2];

    // État de chaque structure (ce que l'appli demande), puis sa traduction en texture (ce que la carte graphique lit).
    const etat = S.map(() => ({ couleur: null, masque: false, part: 1 }));
    let couleurTendonCarte = 0;      // en mode « carte », les tendons gardent une part de la couleur du muscle
    let coucheMin = 1, fantomes = true, isoles = null, choisi = -1, squelette = true;
    const brillance = new Float32Array(NB), estompe = new Float32Array(NB);   // valeurs affichées (animées)
    let estompeCible = 0, estompeOs = 0;
    const texels = new Uint8Array(256 * 4 * 4);
    let texSale = true;
    // La pose : pour chaque articulation, une matrice 3×4 (rotation et déplacement), rangée par lignes. La seconde
    // rangée sert au côté dessiné en miroir : la matrice de l'articulation jumelle, précédée du miroir.
    // NJ : les articulations du fichier (celles dont on reçoit les matrices, et que la peau connaît) ; NQ : avec les
    // attaches ajoutées par reponderer, dont le moteur calcule lui-même le déplacement (voir ecrireQuaternions).
    const SQ = E.squelette || [], NQ = Math.max(1, SQ.length), NJ = Math.max(1, Math.min(NQ, E.articulationsFichier || NQ));
    // Les os des doigts, un bit par articulation : voir u_doigts.
    const BITS_DOIGTS = new Uint32Array(4); SQ.forEach((a, j) => { if (j < 128 && /^doigt/.test(a.nom)) BITS_DOIGTS[j >> 5] |= 1 << (j & 31); });
    // La peau ajoute des articulations intermédiaires (une fraction de la rotation entre deux os, voir peau.mjs) : elles
    // prennent place à la suite, côté gauche puis côté droit, et le moteur calcule leur pose à chaque changement.
    const INTER = PE && PE.entete.articulations === NJ && PE.entete.intermediaires ? PE.entete.intermediaires : [];
    const NX = INTER.length, NT = Math.max(NJ + 2 * NX, NQ);
    // Rangées 2 et 3 : pour les muscles et les os, le même déplacement écrit en quaternion dual (deux texels par
    // articulation : la rotation, puis le glissement), côté gauche puis côté droit (celui de l'articulation jumelle).
    const pose = new Float32Array(NT * 3 * 4 * 4), quats = new Float32Array(NQ * 8), matsQ = new Float32Array(NQ * 12), evases = new Float32Array(NQ), deports = new Float32Array(NQ * 2);
    let poseSale = true;
    const ID12 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], tmp12 = new Float32Array(12);
    function intermediaire(mats, de, vers, part, c, retrait) {
      // Entre l'articulation « de » et sa suivante « vers », qui tourne autour de son centre c : la même rotation, pour une part.
      // « retrait » (0 à 1) : la peau se rapproche du centre à mesure que l'articulation tourne, comme le creux de
      // l'aisselle quand le bras se lève (0 : elle tourne à distance constante ; 1 : elle va droit, par la corde).
      const A = mats.subarray ? mats.subarray(de * 12, de * 12 + 12) : mats.slice(de * 12, de * 12 + 12), B = mats.subarray ? mats.subarray(vers * 12, vers * 12 + 12) : mats.slice(vers * 12, vers * 12 + 12);
      // Q = rotation de « vers » vue depuis « de ».
      const q = [0, 0, 0, 0, 0, 0, 0, 0, 0];
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) q[i * 3 + j] = A[i] * B[j] + A[4 + i] * B[4 + j] + A[8 + i] * B[8 + j];
      const cs = Math.max(-1, Math.min(1, (q[0] + q[4] + q[8] - 1) / 2)), ang = Math.acos(cs);
      let ax = q[7] - q[5], ay = q[2] - q[6], az = q[3] - q[1], l = Math.hypot(ax, ay, az);
      if (l < 1e-6) {
        // Angle nul (rien à faire) ou demi-tour (l'axe se lit sur la diagonale).
        if (ang > 3) { ax = Math.sqrt(Math.max(0, (q[0] + 1) / 2)); ay = Math.sqrt(Math.max(0, (q[4] + 1) / 2)) * (q[1] + q[3] < 0 ? -1 : 1); az = Math.sqrt(Math.max(0, (q[8] + 1) / 2)) * (q[2] + q[6] < 0 ? -1 : 1); l = Math.hypot(ax, ay, az) || 1; }
        else { ax = 1; ay = 0; az = 0; l = 1; }
      }
      ax /= l; ay /= l; az /= l;
      const t = ang * part, co = Math.cos(t), si = Math.sin(t), u = 1 - co;
      const r = [co + ax * ax * u, ax * ay * u - az * si, ax * az * u + ay * si, ay * ax * u + az * si, co + ay * ay * u, ay * az * u - ax * si, az * ax * u - ay * si, az * ay * u + ax * si, co + az * az * u];
      // R = (rotation de « de ») · r ; le centre suit « de » (et « vers », qui en dit autant).
      const R = tmp12;
      const ech = retrait ? 1 - retrait * (1 - Math.sqrt(Math.max(0, (1 - part) * (1 - part) + part * part + 2 * part * (1 - part) * cs))) : 1;
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) R[i * 4 + j] = ech * (A[i * 4] * r[j] + A[i * 4 + 1] * r[3 + j] + A[i * 4 + 2] * r[6 + j]);
      for (let i = 0; i < 3; i++) {
        const pa = A[i * 4] * c[0] + A[i * 4 + 1] * c[1] + A[i * 4 + 2] * c[2] + A[i * 4 + 3], pb = B[i * 4] * c[0] + B[i * 4 + 1] * c[1] + B[i * 4 + 2] * c[2] + B[i * 4 + 3];
        R[i * 4 + 3] = pa + (pb - pa) * part - (R[i * 4] * c[0] + R[i * 4 + 1] * c[1] + R[i * 4 + 2] * c[2]);
      }
      return R;
    }
    // La rotation d'une matrice (3 × 4 par lignes, à partir de o) en quaternion [x, y, z, w], unitaire ; et l'inverse.
    function quatDeMatrice(M, o) {
      const m00 = M[o], m01 = M[o + 1], m02 = M[o + 2], m10 = M[o + 4], m11 = M[o + 5], m12 = M[o + 6], m20 = M[o + 8], m21 = M[o + 9], m22 = M[o + 10], tr = m00 + m11 + m22;
      let x, y, z, w;
      if (tr > 0) { const s = 0.5 / Math.sqrt(tr + 1); w = 0.25 / s; x = (m21 - m12) * s; y = (m02 - m20) * s; z = (m10 - m01) * s; }
      else if (m00 > m11 && m00 > m22) { const s = 2 * Math.sqrt(1 + m00 - m11 - m22); w = (m21 - m12) / s; x = 0.25 * s; y = (m01 + m10) / s; z = (m02 + m20) / s; }
      else if (m11 > m22) { const s = 2 * Math.sqrt(1 + m11 - m00 - m22); w = (m02 - m20) / s; x = (m01 + m10) / s; y = 0.25 * s; z = (m12 + m21) / s; }
      else { const s = 2 * Math.sqrt(1 + m22 - m00 - m11); w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = 0.25 * s; }
      const n = Math.hypot(x, y, z, w) || 1;
      return [x / n, y / n, z / n, w / n];
    }
    function versMatrice(q, M, o) {
      const [x, y, z, w] = q;
      M[o] = 1 - 2 * (y * y + z * z); M[o + 1] = 2 * (x * y - z * w); M[o + 2] = 2 * (x * z + y * w);
      M[o + 4] = 2 * (x * y + z * w); M[o + 5] = 1 - 2 * (x * x + z * z); M[o + 6] = 2 * (y * z - x * w);
      M[o + 8] = 2 * (x * z - y * w); M[o + 9] = 2 * (y * z + x * w); M[o + 10] = 1 - 2 * (x * x + y * y);
    }
    // Entre deux rotations, par le plus court chemin (t = 0 : la première, 1 : la seconde).
    function slerpQ(a, b, t) {
      let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3], s = 1;
      if (d < 0) { d = -d; s = -1; }
      let k0 = 1 - t, k1 = t;
      if (d < 0.9995) { const th = Math.acos(d), si = Math.sin(th); k0 = Math.sin((1 - t) * th) / si; k1 = Math.sin(t * th) / si; }
      const r = [0, 1, 2, 3].map(i => k0 * a[i] + s * k1 * b[i]), n = Math.hypot(r[0], r[1], r[2], r[3]) || 1;
      return r.map(v => v / n);
    }
    /* Les quaternions duaux des articulations. Chaque rotation est prise du même côté que celle de son parent : le
       mélange passe ainsi par le chemin que l'articulation a vraiment suivi, sans saut quand un os dépasse le demi-tour
       par rapport à un os éloigné (le bras levé, vu du thorax). */
    function ecrireQuaternions(mats) {
      const q = quats;
      evases.fill(0); deports.fill(0);
      if (mats) {
        // Les attaches : l'orientation de l'articulation d'origine, déplacée comme le point d'insertion sur l'os visé.
        const m = matsQ; for (let k = 0; k < NJ * 12; k++) m[k] = mats[k];
        for (let i = NJ; i < NQ; i++) {
          const a = SQ[i], A = a.virtuel.de * 12, B = a.virtuel.vers * 12, c = a.centre, o = i * 12;
          // Où va le point d'insertion (emmené par l'os visé), dans le monde puis dans le repère de l'articulation d'origine.
          const w = [0, 0, 0], l = [0, 0, 0];
          for (let r = 0; r < 3; r++) w[r] = m[B + r * 4] * c[0] + m[B + r * 4 + 1] * c[1] + m[B + r * 4 + 2] * c[2] + m[B + r * 4 + 3];
          for (let r = 0; r < 3; r++) l[r] = m[A + r] * (w[0] - m[A + 3]) + m[A + 4 + r] * (w[1] - m[A + 7]) + m[A + 8 + r] * (w[2] - m[A + 11]);
          // Bras bas — le long du corps, avancé ou reculé — le muscle reste sur le tronc : il ne suit son attache qu'à
          // mesure que le bras se lève (l'insertion monte de 1,5 à 6 cm dans le repère de l'origine). Sans cela, bras
          // avancé, le haut du grand dorsal partait avec l'insertion et passait du dos au bras en pont, la peau avec lui.
          const monte = l[1] - c[1], t = Math.max(0, Math.min(1, (monte - 0.015) / 0.045)), suit = t * t * (3 - 2 * t);
          // Où l'origine porterait c ; l'attache l'emmène de là jusqu'à w à mesure que le bras se lève.
          const cA = [0, 0, 0]; for (let r = 0; r < 3; r++) cA[r] = m[A + r * 4] * c[0] + m[A + r * 4 + 1] * c[1] + m[A + r * 4 + 2] * c[2] + m[A + r * 4 + 3];
          if (a.virtuel.tendon) {
            // Le bout du tendon : l'origine bras bas, l'os visé bras levé (il y est alors collé), entre les deux en douceur.
            versMatrice(slerpQ(quatDeMatrice(m, A), quatDeMatrice(m, B), suit), m, o);
            for (let r = 0; r < 3; r++) m[o + r * 4 + 3] = cA[r] + suit * (w[r] - cA[r]) - (m[o + r * 4] * c[0] + m[o + r * 4 + 1] * c[1] + m[o + r * 4 + 2] * c[2]);
            continue;
          }
          const xA = a.virtuel.axe[0], zA = a.virtuel.axe[1];
          // Autour de l'axe du glissement (vertical, par x = xA et z = zA) : de combien l'insertion a tourné.
          const da = Math.atan2(l[0] - xA, l[2] - zA) - Math.atan2(c[0] - xA, c[2] - zA), an = suit * (da > Math.PI ? da - 2 * Math.PI : da < -Math.PI ? da + 2 * Math.PI : da), co = Math.cos(an), si = Math.sin(an);
          // L'évasement : l'écart à l'axe que prend le muscle quand l'insertion monte (voir reponderer et le programme des sommets).
          evases[i] = suit * (a.virtuel.evase || 0) * Math.max(0, monte);
          // Le déport : de combien l'insertion s'est éloignée de l'axe (bras écarté du corps), dans sa direction, à l'horizontale
          // (repère de l'origine) ; seul le haut du muscle le suit (voir le programme des sommets).
          const rI = Math.hypot(l[0] - xA, l[2] - zA), kD = rI > 1e-6 ? suit * (1 - Math.hypot(c[0] - xA, c[2] - zA) / rI) : 0;
          deports[i * 2] = (l[0] - xA) * kD; deports[i * 2 + 1] = (l[2] - zA) * kD;
          // La rotation de l'attache : celle de l'origine, puis ce tour autour de l'axe vertical.
          for (let r = 0; r < 3; r++) {
            const r0 = m[A + r * 4], r1 = m[A + r * 4 + 1], r2 = m[A + r * 4 + 2];
            m[o + r * 4] = r0 * co - r2 * si; m[o + r * 4 + 1] = r1; m[o + r * 4 + 2] = r0 * si + r2 * co;
            m[o + r * 4 + 3] = cA[r] + suit * (w[r] - cA[r]) - (m[o + r * 4] * c[0] + m[o + r * 4 + 1] * c[1] + m[o + r * 4 + 2] * c[2]);
          }
        }
        mats = m;
      }
      for (let i = 0; i < NQ; i++) {
        const o = i * 12, b = i * 8;
        let x = 0, y = 0, z = 0, w = 1;
        if (mats) {
          const m00 = mats[o], m01 = mats[o + 1], m02 = mats[o + 2], m10 = mats[o + 4], m11 = mats[o + 5], m12 = mats[o + 6], m20 = mats[o + 8], m21 = mats[o + 9], m22 = mats[o + 10], tr = m00 + m11 + m22;
          if (tr > 0) { const s = 0.5 / Math.sqrt(tr + 1); w = 0.25 / s; x = (m21 - m12) * s; y = (m02 - m20) * s; z = (m10 - m01) * s; }
          else if (m00 > m11 && m00 > m22) { const s = 2 * Math.sqrt(1 + m00 - m11 - m22); w = (m21 - m12) / s; x = 0.25 * s; y = (m01 + m10) / s; z = (m02 + m20) / s; }
          else if (m11 > m22) { const s = 2 * Math.sqrt(1 + m11 - m00 - m22); w = (m02 - m20) / s; x = (m01 + m10) / s; y = 0.25 * s; z = (m12 + m21) / s; }
          else { const s = 2 * Math.sqrt(1 + m22 - m00 - m11); w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = 0.25 * s; }
          const n = Math.hypot(x, y, z, w) || 1; x /= n; y /= n; z /= n; w /= n;
          const p = SQ.length ? SQ[i].parent : -1;
          if (p >= 0 && x * q[p * 8] + y * q[p * 8 + 1] + z * q[p * 8 + 2] + w * q[p * 8 + 3] < 0) { x = -x; y = -y; z = -z; w = -w; }
        }
        const tx = mats ? mats[o + 3] : 0, ty = mats ? mats[o + 7] : 0, tz = mats ? mats[o + 11] : 0;
        q[b] = x; q[b + 1] = y; q[b + 2] = z; q[b + 3] = w;
        q[b + 4] = 0.5 * (tx * w + ty * z - tz * y); q[b + 5] = 0.5 * (ty * w + tz * x - tx * z); q[b + 6] = 0.5 * (tz * w + tx * y - ty * x); q[b + 7] = -0.5 * (tx * x + ty * y + tz * z);
      }
      const G = NT * 24, D = NT * 36;
      for (let i = 0; i < NQ; i++) {
        const j = SQ.length ? SQ[i].jumeau : i;
        for (let k = 0; k < 8; k++) { pose[G + i * 12 + k] = q[i * 8 + k]; pose[D + i * 12 + k] = q[j * 8 + k]; }
        // Troisième texel, pour une attache : le déport de son insertion (x, z) et son évasement du moment.
        if (i >= NJ) { pose[G + i * 12 + 8] = deports[i * 2]; pose[G + i * 12 + 9] = deports[i * 2 + 1]; pose[G + i * 12 + 10] = evases[i]; pose[D + i * 12 + 8] = deports[j * 2]; pose[D + i * 12 + 9] = deports[j * 2 + 1]; pose[D + i * 12 + 10] = evases[j]; }
      }
    }
    function ecrirePose(mats) {
      ecrireQuaternions(mats);
      for (let i = 0; i < NJ; i++) {
        const j = SQ.length ? SQ[i].jumeau : i;
        for (let k = 0; k < 12; k++) {
          pose[i * 12 + k] = mats ? mats[i * 12 + k] : (k % 5 === 0 ? 1 : 0);
          const v = mats ? mats[j * 12 + k] : (k % 5 === 0 ? 1 : 0);
          pose[NT * 12 + i * 12 + k] = k % 4 === 0 ? -v : v;
        }
      }
      for (let k = 0; k < NX; k++) {
        const d = INTER[k], deD = SQ[d.de].jumeau, versD = SQ[d.vers].jumeau;
        const g = mats ? Float32Array.from(intermediaire(mats, d.de, d.vers, d.part, SQ[d.vers].centre, d.retrait || 0)) : ID12;
        const dr = mats ? intermediaire(mats, deD, versD, d.part, SQ[versD].centre, d.retrait || 0) : ID12;
        const iG = NJ + k, iD = NJ + NX + k;
        for (let n = 0; n < 12; n++) {
          pose[iG * 12 + n] = g[n]; pose[iD * 12 + n] = dr[n];
          // Seconde rangée (côté dessiné en miroir) : la jumelle, précédée du miroir.
          pose[NT * 12 + iG * 12 + n] = n % 4 === 0 ? -dr[n] : dr[n]; pose[NT * 12 + iD * 12 + n] = n % 4 === 0 ? -g[n] : g[n];
        }
      }
      poseSale = true;
    }
    ecrirePose(null);

    let prog, progRep, progSol, progObj, progPeau = null, vaoPeau = null, vaoObj = {}, vao, vaoSol, tex, texOs, tamponSommets, tamponIndices, tamponSol, cadreRep = null, texRep, profRep, cadreMuscles = null, texMuscles = null, texFond = null, tailleMuscles = [0, 0];
    let premierSommet = false;
    function installer() {
      // Sur les puces Apple (WebGL par Metal), une valeur « flat » coûte très cher avec la convention par défaut, où le
      // dernier sommet du triangle fait foi : Metal ne connaît que le premier, et le navigateur doit réécrire les
      // indices à la volée. Ici les trois sommets d'un triangle portent toujours la même structure (et la même zone
      // de peau) : la convention ne change rien à l'image, on prend donc celle qui ne coûte rien, là où elle existe.
      const pv = gl.getExtension('WEBGL_provoking_vertex');
      premierSommet = false;
      if (pv) { try { pv.provokingVertexWEBGL(pv.FIRST_VERTEX_CONVENTION_WEBGL); premierSommet = true; } catch (e) { premierSommet = false; } }
      prog = programme(gl, SOMMETS, PIXELS); progRep = programme(gl, SOMMETS, PIXELS_REPERAGE); progSol = programme(gl, SOL_S, SOL_P); progObj = programme(gl, OBJ_S, OBJ_P);
      if (PE) {
        progPeau = programme(gl, SOMMETS_PEAU, PIXELS_PEAU);
        vaoPeau = gl.createVertexArray(); gl.bindVertexArray(vaoPeau);
        const ts = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, ts); gl.bufferData(gl.ARRAY_BUFFER, PE.sommets, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.UNSIGNED_SHORT, true, PAS_PEAU, 0);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.UNSIGNED_BYTE, true, PAS_PEAU, 6);
        gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.BYTE, true, PAS_PEAU, 8);
        gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.UNSIGNED_BYTE, false, PAS_PEAU, 10);
        gl.enableVertexAttribArray(4); gl.vertexAttribIPointer(4, 4, gl.UNSIGNED_BYTE, PAS_PEAU, 12);
        gl.enableVertexAttribArray(5); gl.vertexAttribPointer(5, 4, gl.UNSIGNED_BYTE, true, PAS_PEAU, 16);
        gl.enableVertexAttribArray(6); gl.vertexAttribPointer(6, 1, gl.UNSIGNED_BYTE, true, PAS_PEAU, 11);
        gl.enableVertexAttribArray(7); gl.vertexAttribIPointer(7, 4, gl.UNSIGNED_BYTE, PAS_PEAU, 20);
        gl.enableVertexAttribArray(8); gl.vertexAttribPointer(8, 4, gl.UNSIGNED_BYTE, true, PAS_PEAU, 24);
        const ti = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ti); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, PE.indices, gl.STATIC_DRAW);
        gl.bindVertexArray(null);
      }
      cadreMuscles = null;   // (l'image des muscles sous la peau se refait à la première image)
      const formes = formesDeBase(); vaoObj = {};
      for (const nom in formes) {
        const v = gl.createVertexArray(); gl.bindVertexArray(v);
        const t = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, t); gl.bufferData(gl.ARRAY_BUFFER, formes[nom], gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
        vaoObj[nom] = { vao: v, n: formes[nom].length / 6 };
      }
      vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      tamponSommets = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, tamponSommets); gl.bufferData(gl.ARRAY_BUFFER, M.sommets, gl.STATIC_DRAW);
      const pas = E.octetsParSommet;
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.UNSIGNED_SHORT, true, pas, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.UNSIGNED_BYTE, true, pas, 6);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.BYTE, true, pas, 8);
      gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.UNSIGNED_BYTE, false, pas, 10);
      gl.enableVertexAttribArray(4); gl.vertexAttribIPointer(4, 4, gl.UNSIGNED_BYTE, pas, 12);
      gl.enableVertexAttribArray(5); gl.vertexAttribPointer(5, 4, gl.UNSIGNED_BYTE, true, pas, 16);
      gl.enableVertexAttribArray(6); gl.vertexAttribPointer(6, 1, gl.UNSIGNED_BYTE, true, pas, 11);
      // Les indices, rangés dans l'ordre de dessin (voir debutDessin) ; le squelette garde sa place, à la fin.
      let indices = M.indices();
      if (triParCouche) { const tri = new Uint32Array(indices.length); tri.set(indices.subarray(nbIndicesStructures), nbIndicesStructures); for (let i = 0; i < S.length; i++) tri.set(indices.subarray(S[i].indices, S[i].indices + S[i].nbIndices), debutDessin[i]); indices = tri; }
      tamponIndices = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, tamponIndices); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
      vaoSol = gl.createVertexArray(); gl.bindVertexArray(vaoSol);
      tamponSol = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, tamponSol); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);
      tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels);
      texOs = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, texOs);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, NT * 3, 4, 0, gl.RGBA, gl.FLOAT, pose);
      poseSale = false;
      // Petite image hors écran pour repérer la structure sous le doigt.
      cadreRep = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, cadreRep);
      texRep = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, texRep); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, REP, REP, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texRep, 0);
      profRep = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, profRep); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, REP, REP);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, profRep);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      texSale = true;
    }
    const REP = 9;   // côté, en pixels, de la zone lue sous le doigt

    /* ----- Traduction de l'état en texture ----- */
    let transparents = false;
    // Les triangles des structures translucides (fantômes, voiles), en plages d'indices : la passe qui les dessine ne
    // soumet qu'elles, pas tout le modèle (à la couche 1, il n'y a qu'un voile sur 178 structures). Trop de plages
    // (beaucoup de fantômes épars) : mieux vaut tout soumettre d'un coup, la carte graphique triera.
    let plagesTranslucides = [];
    const PLAGES_MAX = 24;
    function presence(i) {
      const s = S[i], e = etat[i];
      if (e.masque) return 0;
      if (isoles && !isoles.has(i)) return fantomes ? 0.5 : 0;
      if (s.couche < coucheMin) return fantomes ? 0.5 : 0;
      return 1;
    }
    function ecrireTexture() {
      const base = couleur(opt.muscle), cTendon = couleur(opt.tendon), cOs = couleur(opt.os);
      transparents = false; plagesTranslucides = [];
      // Les plages translucides, dans l'ordre de dessin : des couches entières de fantômes ne font qu'une plage.
      for (const i of ordreDessin) {
        const p = presence(i);
        if (p > 0 && (p < 1 || S[i].type === 'aponevrose')) {
          const d = plagesTranslucides[plagesTranslucides.length - 1];
          if (d && d[0] + d[1] === debutDessin[i]) d[1] += S[i].nbIndices; else plagesTranslucides.push([debutDessin[i], S[i].nbIndices]);
        }
      }
      // Elles se dessinent du fond vers la surface : un fantôme de surface se pose sur ceux qu'il recouvre.
      plagesTranslucides.reverse();
      for (let i = 0; i < NB; i++) {
        const s = S[i], e = etat[i], p = presence(i), voile = s.type === 'aponevrose';
        if (p > 0 && (p < 1 || voile)) transparents = true;
        let c = e.couleur || (s.type !== 'muscle' ? cTendon : base);
        if (!e.couleur && s.type === 'muscle') { const v = 1 + (((i * 37) % 11) - 5) * 0.012; c = [borne(c[0] * v, 0, 255), borne(c[1] * v, 0, 255), borne(c[2] * v, 0, 255)]; }
        for (let cote = 0; cote < 2; cote++) {
          const o = (cote * 256 + i) * 4, o2 = ((2 + cote) * 256 + i) * 4;
          texels[o] = c[0]; texels[o + 1] = c[1]; texels[o + 2] = c[2]; texels[o + 3] = (cote === 1 && !s.pair) ? 0 : Math.round(p * 255);
          texels[o2] = Math.round(brillance[i] * 255); texels[o2 + 1] = voile ? 128 : e.couleur ? 32 : 0; texels[o2 + 2] = Math.round(estompe[i] * 255); texels[o2 + 3] = e.couleur ? Math.round(couleurTendonCarte * 255) : 0;
        }
      }
      // Le squelette : deux numéros (os pairs, dessinés des deux côtés ; os du milieu, dessinés une seule fois).
      NUM_OS.forEach((num, k) => {
        for (let cote = 0; cote < 2; cote++) {
          const o = (cote * 256 + num) * 4, o2 = ((2 + cote) * 256 + num) * 4;
          texels[o] = cOs[0]; texels[o + 1] = cOs[1]; texels[o + 2] = cOs[2]; texels[o + 3] = (!squelette || (k === 1 && cote === 1)) ? 0 : 255;
          texels[o2] = 0; texels[o2 + 1] = 255; texels[o2 + 2] = Math.round(estompeOs * 255); texels[o2 + 3] = 0;
        }
      });
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 4, gl.RGBA, gl.UNSIGNED_BYTE, texels);
      texSale = false;
    }

    function envoyerPose() {
      gl.bindTexture(gl.TEXTURE_2D, texOs);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, NT * 3, 4, gl.RGBA, gl.FLOAT, pose);
      poseSale = false;
    }

    /* ----- Caméra : elle tourne autour du corps ----- */
    const cam = { az: 0, el: 4, dist: 1, cible: centreCorps.slice() };
    let larg = 1, haut = 1, pp = 1;
    let entier = true;   // la caméra cadre le corps entier : elle se réajuste quand la place libre change
    const champ = opt.champ * Math.PI / 180;
    // Marges prises par l'interface, en pixels d'écran : le corps se cadre dans la zone restée libre.
    const marges = { haut: 0, bas: 0 }, margesVues = { haut: 0, bas: 0 };
    const densite = () => haut / (toile.clientHeight || haut);   // pixels de l'image par pixel d'écran
    function distancePour(h) { return (h / 2) / Math.tan(champ / 2); }
    function distanceEntiere() {
      // Le corps entier, bras compris, tient dans la zone libre quelle que soit la forme de l'écran.
      const marge = 1.08, aspect = larg / haut, l = E.boite.etendue[0] * 2 + 2 * E.boite.min[0];
      const libre = Math.max(0.3, 1 - (marges.haut + marges.bas) * densite() / haut);
      return Math.max(distancePour(hauteur * marge / libre), distancePour(Math.max(l, 0.8) * marge / aspect));
    }
    function matrices(decoupe) {
      const az = cam.az * Math.PI / 180, el = cam.el * Math.PI / 180;
      const arriere = [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
      const oeil = [cam.cible[0] + arriere[0] * cam.dist, cam.cible[1] + arriere[1] * cam.dist, cam.cible[2] + arriere[2] * cam.dist];
      const droite = norme(croix([0, 1, 0], arriere)), dessus = croix(arriere, droite);
      const vue = [droite[0], dessus[0], arriere[0], 0, droite[1], dessus[1], arriere[1], 0, droite[2], dessus[2], arriere[2], 0,
        -(droite[0] * oeil[0] + droite[1] * oeil[1] + droite[2] * oeil[2]), -(dessus[0] * oeil[0] + dessus[1] * oeil[1] + dessus[2] * oeil[2]), -(arriere[0] * oeil[0] + arriere[1] * oeil[1] + arriere[2] * oeil[2]), 1];
      const plans = [Math.max(0.02, cam.dist - 1.6), cam.dist + 1.8];
      let proj = perspective(champ, larg / haut, plans[0], plans[1]);
      // L'image est remontée (ou descendue) pour se centrer dans la zone libre de l'interface.
      const dy = (margesVues.bas - margesVues.haut) * densite() / haut;
      if (dy) proj = produit([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, dy, 0, 1], proj);
      if (decoupe) {   // ne garder qu'une petite fenêtre de l'image (repérage sous le doigt)
        const [x, y, w, h] = decoupe;
        const sx = larg / w, sy = haut / h, tx = (larg - 2 * x - w) / w, ty = (haut - 2 * y - h) / h;
        proj = produit([sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, tx, ty, 0, 1], proj);
      }
      return { vp: produit(proj, vue), oeil, droite, dessus, arriere, az, plans };
    }

    /* ----- Dessin ----- */
    function passe(m, n) {
      const pr = n === 2 ? progRep : prog;
      gl.uniform1f(pr.u.u_passe, n);
      // Passe 1 : les seules plages translucides, quand elles sont peu nombreuses.
      const plages = n === 1 && plagesTranslucides.length <= PLAGES_MAX ? plagesTranslucides : null;
      for (let cote = 0; cote < 2; cote++) {
        gl.uniform1f(pr.u.u_cote, cote);
        gl.frontFace(cote ? gl.CW : gl.CCW);
        if (plages) for (const [debut, nb] of plages) gl.drawElements(gl.TRIANGLES, nb, gl.UNSIGNED_INT, debut * 4);
        else gl.drawElements(gl.TRIANGLES, M.nbIndices, gl.UNSIGNED_INT, 0);
      }
      gl.frontFace(gl.CCW);
    }
    // Ce que chaque image soumet à la carte graphique, pour les mesures : la passe translucide (appels de dessin,
    // triangles des deux côtés) et la peau (de chaque côté le reste puis le film, plus le milieu : cinq appels).
    function passeTranslucide() {
      if (!transparents) return { appels: 0, triangles: 0 };
      if (plagesTranslucides.length > PLAGES_MAX) return { appels: 2, triangles: 2 * E.triangles };
      return { appels: 2 * plagesTranslucides.length, triangles: 2 * plagesTranslucides.reduce((t, x) => t + x[1], 0) / 3 };
    }
    const trianglesPeau = () => (PE && niveauPeau ? 2 * (PE.pairsReste + (niveauPeau === 1 ? PE.corps : 0)) + PE.impairs : 0);
    function preparer(m, reperage) {
      const pr = reperage ? progRep : prog;
      gl.useProgram(pr.p);
      gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texOs); gl.uniform1i(pr.u.u_os, 1);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(pr.u.u_etats, 0);
      gl.uniformMatrix4fv(pr.u.u_vp, false, m.vp);
      gl.uniform3fv(pr.u.u_min, E.boite.min); gl.uniform3fv(pr.u.u_etendue, E.boite.etendue);
      gl.uniform3fv(pr.u.u_cam, m.oeil);
      gl.uniform1f(pr.u.u_corde, 1);
      gl.uniform1i(pr.u.u_attaches, NQ > NJ ? NJ : 0); gl.uniform3f(pr.u.u_attache, NQ > NJ ? SQ[NJ].virtuel.axe[0] : 0, NQ > NJ ? SQ[NJ].virtuel.axe[1] : 0, NQ > NJ ? SQ[NJ].centre[1] : 0);
      gl.uniform1i(pr.u.u_nbAppuis, nbAppuis); if (nbAppuis) gl.uniform4fv(pr.u.u_appuis, appuisU);
      gl.uniform4ui(pr.u.u_doigts, BITS_DOIGTS[0], BITS_DOIGTS[1], BITS_DOIGTS[2], BITS_DOIGTS[3]); gl.uniform1f(pr.u.u_mainsCouvertes, PE && niveauPeau > 0 ? 1 : 0);
      if (reperage) return;
      const c = Math.cos(m.az), s = Math.sin(m.az);
      gl.uniformMatrix3fv(prog.u.u_lum, false, [c, 0, -s, 0, 1, 0, s, 0, c]);
      gl.uniform3fv(prog.u.u_tendon, couleur(opt.tendon).map(x => lin(x / 255)));
      gl.uniform3fv(prog.u.u_accent, couleur(opt.accent).map(x => lin(x / 255)));
      gl.uniform1f(prog.u.u_clair, opt.clair ? 1 : 0);
      gl.uniform1f(prog.u.u_estompe, opt.estompe);
      gl.uniform1f(prog.u.u_studio, opt.studio ? 1 : 0);
      // Sous la peau, l'image des muscles porte la part que le film en laisse voir (voir PIXELS).
      const sousPeau = PE && niveauPeau === 1;
      gl.uniform2f(prog.u.u_film, sousPeau ? opt.film[0] : 0, sousPeau ? opt.film[1] : 0);
    }
    /* L'image des muscles sous la peau : dessinée à part, à la taille de la toile, avec sa profondeur. Le film de la
       peau la lit point par point (voir PIXELS_PEAU). Sans lissage des bords : c'est la peau, dessinée sur la toile,
       qui fait la silhouette. */
    function cadreDesMuscles() {
      if (!cadreMuscles) { cadreMuscles = gl.createFramebuffer(); texMuscles = gl.createTexture(); texFond = gl.createTexture(); tailleMuscles = [0, 0]; }
      if (tailleMuscles[0] !== toile.width || tailleMuscles[1] !== toile.height) {
        const reglerTexture = filtre => { gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filtre); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filtre); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); };
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, texMuscles); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, toile.width, toile.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null); reglerTexture(gl.LINEAR);
        gl.bindTexture(gl.TEXTURE_2D, texFond); gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, toile.width, toile.height, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null); reglerTexture(gl.NEAREST);
        gl.bindTexture(gl.TEXTURE_2D, null); gl.activeTexture(gl.TEXTURE0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, cadreMuscles);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texMuscles, 0);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, texFond, 0);
        tailleMuscles = [toile.width, toile.height];
      }
      return cadreMuscles;
    }
    /* La peau : le reste (tête, mains, pieds) plein, le film du corps translucide sur l'image des muscles. */
    function dessinerPeau(m, resteSeul) {
      const H = PE.entete, pr = progPeau;
      gl.useProgram(pr.p); gl.bindVertexArray(vaoPeau);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, texMuscles); gl.uniform1i(pr.u.u_muscles, 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, texFond); gl.uniform1i(pr.u.u_fond, 3);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texOs); gl.uniform1i(pr.u.u_os, 1); gl.activeTexture(gl.TEXTURE0);
      gl.uniformMatrix4fv(pr.u.u_vp, false, m.vp);
      gl.uniform3fv(pr.u.u_min, H.boite.min); gl.uniform3fv(pr.u.u_etendue, H.boite.etendue);
      gl.uniform3fv(pr.u.u_cam, m.oeil); gl.uniform2f(pr.u.u_plans, m.plans[0], m.plans[1]); gl.uniform2f(pr.u.u_point, 1 / toile.width, 1 / toile.height);
      const c = Math.cos(m.az), s = Math.sin(m.az);
      gl.uniformMatrix3fv(pr.u.u_lum, false, [c, 0, -s, 0, 1, 0, s, 0, c]);
      gl.uniform1f(pr.u.u_clair, opt.clair ? 1 : 0); gl.uniform1f(pr.u.u_chair, Math.max(0, Math.min(1, +opt.chair)));
      if (H.oeil) gl.uniform4f(pr.u.u_oeil, H.oeil.centre[0], H.oeil.centre[1], H.oeil.centre[2], H.oeil.rayon);
      gl.uniform3fv(pr.u.u_teint, couleur(opt.teint).map(x => lin(x / 255))); gl.uniform3fv(pr.u.u_poil, couleur(opt.poil).map(x => lin(x / 255)));
      gl.uniform1f(pr.u.u_corde, 1); gl.uniform1i(pr.u.u_attaches, NQ > NJ ? NJ : 0); gl.uniform3f(pr.u.u_attache, NQ > NJ ? SQ[NJ].virtuel.axe[0] : 0, NQ > NJ ? SQ[NJ].virtuel.axe[1] : 0, NQ > NJ ? SQ[NJ].centre[1] : 0);
      // Le raccord (voir SOMMETS_PEAU) : le film suit pleinement les muscles à partir de la bande écrite dans le fichier ;
      // il commence à laisser voir les muscles un peu après le bord, et pleinement une bande et demie plus loin.
      gl.uniform3f(pr.u.u_bande, H.corps.bande, 0.4 * H.corps.bande, 1.5 * H.corps.bande);
      gl.uniform1i(pr.u.u_nbAppuis, nbAppuis); if (nbAppuis) gl.uniform4fv(pr.u.u_appuis, appuisU);
      gl.uniform4fv(pr.u.u_tenuC, tenusU.subarray(0, 8)); gl.uniform4fv(pr.u.u_tenuA, tenusU.subarray(8, 16)); gl.uniform1i(pr.u.u_nbTenus, nbTenus);
      gl.uniform1f(pr.u.u_ecarts, opt.ecarts ? 1 : 0);
      // Chaque côté : le reste, des deux faces (l'envers se voit par les narines, le bord des paupières), puis le film,
      // de face seulement — c'est une surface fermée, et là où un membre plié entre dans un autre (le pli du coude,
      // l'aisselle) on ne doit voir que le dehors des deux.
      gl.cullFace(gl.BACK);
      for (let cote = 0; cote < 2; cote++) {
        gl.uniform1f(pr.u.u_cote, cote); gl.frontFace(cote ? gl.CW : gl.CCW);
        gl.drawElements(gl.TRIANGLES, PE.pairsReste * 3, gl.UNSIGNED_SHORT, 0);
        if (resteSeul) continue;
        gl.enable(gl.CULL_FACE);
        gl.drawElements(gl.TRIANGLES, PE.corps * 3, gl.UNSIGNED_SHORT, PE.pairsReste * 3 * 2);
        gl.disable(gl.CULL_FACE);
      }
      gl.frontFace(gl.CCW); gl.uniform1f(pr.u.u_cote, 0);
      if (PE.impairs) gl.drawElements(gl.TRIANGLES, PE.impairs * 3, gl.UNSIGNED_SHORT, (PE.pairsReste + PE.corps) * 3 * 2);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, null); gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, null); gl.activeTexture(gl.TEXTURE0);
    }
    let nbImages = 0, dernierTemps = 0;
    let objets = [], ombreSol = null, animation = null, scene = null;
    const appuisU = new Float32Array(24 * 4); let nbAppuis = 0;   // les appuis, tels que le programme les lit
    const tenusU = new Float32Array(16); let nbTenus = 0;          // ce que serrent les mains (voir tenus)
    function dessiner() {
      if (gl.isContextLost()) return;
      const t0 = performance.now();
      if (texSale) ecrireTexture();
      if (poseSale) envoyerPose();
      const m = matrices(), sousPeau = !!PE && niveauPeau === 1;
      if (sousPeau) {
        // Sous la peau : les muscles (structures pleines, puis voiles et fantômes) sont dessinés à part ; la peau les
        // laissera voir. Les voiles se fondent dans la couleur sans toucher à la part visible du muscle qu'ils recouvrent.
        gl.bindFramebuffer(gl.FRAMEBUFFER, cadreDesMuscles());
        gl.viewport(0, 0, toile.width, toile.height);
        gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        preparer(m);
        gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
        passe(m, 0);
        if (transparents) {
          gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE); gl.depthMask(false); gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK);
          passe(m, 1);
          gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
        }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, toile.width, toile.height);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      // L'ombre au sol, d'abord (elle ne masque rien).
      gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(progSol.p); gl.bindVertexArray(vaoSol);
      gl.uniformMatrix4fv(progSol.u.u_vp, false, m.vp);
      if (ombreSol) {
        gl.uniform3f(progSol.u.u_centre, ombreSol.centre[0], 0.002, ombreSol.centre[1]);
        gl.uniform2f(progSol.u.u_taille, ombreSol.taille[0] * 1.5, ombreSol.taille[1] * 1.5);
        gl.uniform2f(progSol.u.u_pieds, -1, 0.30); gl.uniform1f(progSol.u.u_force, ombreSol.force == null ? 1 : ombreSol.force);
      } else {
        gl.uniform3f(progSol.u.u_centre, 0, E.boite.min[1] + 0.002, centreCorps[2]);
        gl.uniform2f(progSol.u.u_taille, 0.62, 0.50);
        gl.uniform2f(progSol.u.u_pieds, 0.17, 0.30); gl.uniform1f(progSol.u.u_force, 1);
      }
      gl.uniform1f(progSol.u.u_clair, opt.clair ? 1 : 0);
      if (cam.el > -2) gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
      // Sans peau : les structures pleines, sur la toile.
      if (!sousPeau) { preparer(m); passe(m, 0); }
      if (objets.length) {
        // Le matériel de l'exercice.
        gl.useProgram(progObj.p); gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK);
        gl.uniformMatrix4fv(progObj.u.u_vp, false, m.vp); gl.uniform3fv(progObj.u.u_cam, m.oeil);
        const co = Math.cos(m.az), si = Math.sin(m.az);
        gl.uniformMatrix3fv(progObj.u.u_lum, false, [co, 0, -si, 0, 1, 0, si, 0, co]); gl.uniform1f(progObj.u.u_clair, opt.clair ? 1 : 0);
        for (const f of objets) {
          const v = vaoObj[f.forme]; if (!v) continue;
          gl.bindVertexArray(v.vao);
          gl.uniform4fv(progObj.u.u_q, f.q); gl.uniform3fv(progObj.u.u_t, f.p); gl.uniform3fv(progObj.u.u_s, f.s);
          // L'arrondi ne dépasse jamais ce que la forme peut porter ; un anneau sans réglage garde son tube d'origine.
          const anneau = f.forme === 'tore' || f.forme === 'arc';
          let r = f.r != null ? f.r : anneau ? 0.14 * f.s[0] : 0;
          if (f.forme === 'boite') r = Math.min(r, 0.5 * Math.min(f.s[0], f.s[1], f.s[2])); else if (f.forme === 'cylindre') r = Math.min(r, f.s[0], f.s[2], 0.5 * f.s[1]); else if (!anneau) r = 0;
          gl.uniform3fv(progObj.u.u_k, K_FORMES[f.forme] || K_ZERO); gl.uniform1f(progObj.u.u_r, Math.max(0, r));
          gl.uniform3f(progObj.u.u_couleur, f.couleur[0] / 255, f.couleur[1] / 255, f.couleur[2] / 255); gl.uniform1f(progObj.u.u_metal, f.metal || 0);
          gl.drawArrays(gl.TRIANGLES, 0, v.n);
        }
        gl.disable(gl.CULL_FACE);
      }
      if (sousPeau) dessinerPeau(m);
      else {
        // Niveau 2 : la peau de la tête, des mains et des pieds, pleine, sur l'écorché.
        if (PE && niveauPeau === 2) dessinerPeau(m, true);
      }
      if (!sousPeau && transparents) {
        // Les fantômes et les voiles par-dessus (sans écrire la profondeur).
        preparer(m);
        gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK);
        passe(m, 1);
        gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
      }
      gl.bindVertexArray(null);
      nbImages++; dernierTemps = performance.now() - t0;
    }

    /* ----- Repérage : quelle structure sous ce point de l'écran ? ----- */
    const lus = new Uint8Array(REP * REP * 4);
    function reperer(xCss, yCss) {
      if (gl.isContextLost()) return null;
      if (texSale) ecrireTexture();
      if (poseSale) envoyerPose();
      const x = xCss / toile.clientWidth * larg, y = (1 - yCss / toile.clientHeight) * haut;   // en pixels de l'image, origine en bas
      const m = matrices([Math.round(x - REP / 2), Math.round(y - REP / 2), REP, REP]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, cadreRep);
      gl.viewport(0, 0, REP, REP);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      preparer(m, true);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
      passe(m, 2);
      gl.readPixels(0, 0, REP, REP, gl.RGBA, gl.UNSIGNED_BYTE, lus);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.bindVertexArray(null);
      // Le pixel le plus proche du centre qui porte une structure (un petit muscle se touche plus facilement).
      let mieux = null, dMin = 1e9, c = (REP - 1) / 2;
      for (let j = 0; j < REP; j++) for (let i = 0; i < REP; i++) {
        const o = (j * REP + i) * 4; if (!lus[o + 1]) continue;
        const d = (i - c) * (i - c) + (j - c) * (j - c);
        if (d < dMin) { dMin = d; mieux = { num: lus[o], cote: lus[o + 1] - 1 }; }
      }
      if (!mieux) return null;
      if (mieux.num >= NB) return { os: true };
      return { indice: mieux.num, cote: mieux.cote ? 'droit' : 'gauche', structure: S[mieux.num] };
    }

    // Toute la vue d'un coup, à échelle réduite : pour chaque point, la structure qu'on y toucherait (sert aux contrôles).
    function carteReperage(pas) {
      if (gl.isContextLost()) return null;
      if (texSale) ecrireTexture();
      if (poseSale) envoyerPose();
      pas = pas || 4;
      const l = Math.max(1, Math.round(toile.clientWidth / pas)), h = Math.max(1, Math.round(toile.clientHeight / pas));
      const cadre = gl.createFramebuffer(), t = gl.createTexture(), prof = gl.createRenderbuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, cadre);
      gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, l, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      gl.bindRenderbuffer(gl.RENDERBUFFER, prof); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, l, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, prof);
      gl.viewport(0, 0, l, h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const m = matrices(); preparer(m, true);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
      passe(m, 2);
      const px = new Uint8Array(l * h * 4); gl.readPixels(0, 0, l, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.bindVertexArray(null);
      gl.deleteFramebuffer(cadre); gl.deleteTexture(t); gl.deleteRenderbuffer(prof);
      // Résumé par structure et par côté : nombre de points, et un point sûr — le plus enfoncé dans la tache du muscle
      // (le plus loin de son bord) ; à égalité, le plus proche du barycentre. « marge » : distance de ce point au bord.
      const etiq = new Int32Array(l * h), cles = [null], rang = {}, vus = {};
      for (let j = 0; j < h; j++) for (let i = 0; i < l; i++) {
        const o = (j * l + i) * 4; if (!px[o + 1] || px[o] >= NB) continue;
        const k = S[px[o]].id + '|' + (px[o + 1] - 1 ? 'droit' : 'gauche');
        let r = rang[k]; if (!r) { r = rang[k] = cles.length; cles.push(k); vus[k] = { n: 0, sx: 0, sy: 0 }; }
        etiq[j * l + i] = r; const v = vus[k]; v.n++; v.sx += i; v.sy += j;
      }
      const bord = new Uint16Array(l * h), LOIN = 65535;   // distance au bord de la tache, en points de la carte (deux balayages)
      for (let j = 0; j < h; j++) for (let i = 0; i < l; i++) {
        const q = j * l + i, r = etiq[q]; if (!r) continue;
        bord[q] = (i === 0 || j === 0 || i === l - 1 || j === h - 1 || etiq[q - 1] !== r || etiq[q + 1] !== r || etiq[q - l] !== r || etiq[q + l] !== r) ? 1 : LOIN;
      }
      for (let j = 1; j < h - 1; j++) for (let i = 1; i < l - 1; i++) { const q = j * l + i; if (bord[q] > 1) bord[q] = Math.min(bord[q], bord[q - 1] + 1, bord[q - l] + 1); }
      for (let j = h - 2; j > 0; j--) for (let i = l - 2; i > 0; i--) { const q = j * l + i; if (bord[q] > 1) bord[q] = Math.min(bord[q], bord[q + 1] + 1, bord[q + l] + 1); }
      const choix = {};
      for (let j = 0; j < h; j++) for (let i = 0; i < l; i++) {
        const q = j * l + i, r = etiq[q]; if (!r) continue;
        const k = cles[r], v = vus[k], dx = i - v.sx / v.n, dy = j - v.sy / v.n, d = dx * dx + dy * dy, c = choix[k];
        if (!c || bord[q] > c.b || (bord[q] === c.b && d < c.d)) choix[k] = { b: bord[q], d, i, j };
      }
      const res = {};
      for (const k in choix) { const c = choix[k]; res[k] = { n: vus[k].n, x: (c.i + 0.5) * pas, y: (h - c.j - 0.5) * pas, marge: (c.b - 0.5) * pas }; }
      return res;
    }

    /* ----- Boucle d'animation : elle ne tourne que lorsqu'il y a quelque chose à animer ----- */
    let amorce = false;
    let demande = 0, vivant = true, transition = null, elan = { az: 0, el: 0 }, enMain = false;
    const reduit = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
    function demander() { if (!demande && vivant) demande = requestAnimationFrame(image); }
    function image(t) {
      demande = 0;
      if (!vivant) return;
      let encore = false;
      // Durée écoulée depuis l'image précédente, en soixantièmes de seconde : les fondus et l'élan vont à la même
      // vitesse sur un écran à 60 ou à 120 images par seconde (après une pause, on repart d'un pas normal).
      const ecart = t - tPrec, pas16 = ecart > 0 && ecart < 100 ? ecart / 16.7 : 1;
      const fondu = base => reduit ? 1 : 1 - Math.pow(1 - base, pas16);
      if (transition) {
        const k = reduit ? 1 : borne((t - transition.t0) / transition.duree, 0, 1), e = 1 - Math.pow(1 - k, 3);
        cam.az = transition.de.az + (transition.a.az - transition.de.az) * e;
        cam.el = transition.de.el + (transition.a.el - transition.de.el) * e;
        cam.dist = transition.de.dist + (transition.a.dist - transition.de.dist) * e;
        for (let i = 0; i < 3; i++) cam.cible[i] = transition.de.cible[i] + (transition.a.cible[i] - transition.de.cible[i]) * e;
        if (k >= 1) { transition = null; cam.az = ((cam.az + 180) % 360 + 360) % 360 - 180; } else encore = true;
      } else if (!enMain && (Math.abs(elan.az) > 0.02 || Math.abs(elan.el) > 0.02)) {
        cam.az += elan.az * pas16; cam.el = borne(cam.el + elan.el * pas16, -80, 80); elan.az *= Math.pow(0.92, pas16); elan.el *= Math.pow(0.88, pas16); encore = true;
      }
      // Un exercice en cours : la pose est recalculée à chaque image.
      if (animation && animation(t / 1000)) encore = true;
      // Surbrillance et estompe : fondus doux.
      const pas = fondu(0.16);
      for (let i = 0; i < NB; i++) {
        const cb = i === choisi ? 1 : 0, ce = i === choisi ? 0 : estompeCible;
        if (brillance[i] !== cb || estompe[i] !== ce) {
          brillance[i] = Math.abs(cb - brillance[i]) < 0.02 ? cb : brillance[i] + (cb - brillance[i]) * pas;
          estompe[i] = Math.abs(ce - estompe[i]) < 0.02 ? ce : estompe[i] + (ce - estompe[i]) * pas;
          texSale = true; if (brillance[i] !== cb || estompe[i] !== ce) encore = true;
        }
      }
      for (const k of ['haut', 'bas']) if (margesVues[k] !== marges[k]) {
        margesVues[k] = reduit || Math.abs(marges[k] - margesVues[k]) < 0.5 ? marges[k] : margesVues[k] + (marges[k] - margesVues[k]) * fondu(0.2);
        if (margesVues[k] !== marges[k]) encore = true;
      }
      if (estompeOs !== estompeCible) { estompeOs = Math.abs(estompeCible - estompeOs) < 0.02 ? estompeCible : estompeOs + (estompeCible - estompeOs) * pas; texSale = true; if (estompeOs !== estompeCible) encore = true; }
      const mouvement = encore || enMain;
      if (mouvement) {
        const dt = t - tPrec;
        if (dt > 0 && dt < 200) { lentes = dt > 22 ? lentes + 1 : Math.max(0, lentes - 1); if (lentes > 8 && echelleMouvement > 0.55) { echelleMouvement = Math.max(0.55, echelleMouvement - 0.15); lentes = 0; } }
        if (echelle !== echelleMouvement) { echelle = echelleMouvement; tailler(); }
        clearTimeout(minuterieNet);
        if (echelle < 1) minuterieNet = setTimeout(() => { if (vivant && echelle < 1) { echelle = 1; tailler(); } }, 170);
      } else if (echelle !== 1) { echelle = 1; tailler(); }
      tPrec = t;
      dessiner();
      if (!amorce) { amorce = true; setTimeout(() => { if (vivant) reperer(-99, -99); }, 250); }
      if (api.surImage) api.surImage(cam);
      if (encore) demander();
    }

    // Densité de l'image : pleine au repos ; pendant un mouvement, elle baisse d'elle-même si l'appareil ne suit pas
    // (moins de 45 images par seconde), puis l'image redevient nette dès que le geste s'arrête.
    let echelle = 1, echelleMouvement = 1, lentes = 0, tPrec = 0, minuterieNet = 0;
    function tailler() {
      const r = conteneur.getBoundingClientRect();
      if (!r.width || !r.height) return;
      pp = Math.min(window.devicePixelRatio || 1, opt.ppMax);
      const w = Math.max(1, Math.round(r.width * pp * echelle)), h = Math.max(1, Math.round(r.height * pp * echelle));
      const premier = larg === 1 && haut === 1;
      if (toile.width !== w || toile.height !== h) { toile.width = w; toile.height = h; }
      larg = w; haut = h;
      if (premier) { margesVues.haut = marges.haut; margesVues.bas = marges.bas; }
      if (entier && !transition) { cam.dist = distanceEntiere(); cam.cible = centreCorps.slice(); }
      demander();
    }

    /* ----- Ce que l'appli peut demander ----- */
    function allerA(a, duree) {
      // Le plus court chemin en azimut.
      let az = a.az != null ? a.az : cam.az; while (az - cam.az > 180) az -= 360; while (az - cam.az < -180) az += 360;
      const but = { az, el: a.el != null ? a.el : cam.el, dist: a.dist != null ? a.dist : cam.dist, cible: a.cible ? a.cible.slice() : cam.cible.slice() };
      elan.az = elan.el = 0;
      if (duree === 0 || reduit) { transition = null; cam.az = ((but.az + 180) % 360 + 360) % 360 - 180; cam.el = but.el; cam.dist = but.dist; cam.cible = but.cible; }
      else transition = { t0: performance.now(), duree: duree == null ? 520 : duree, de: { az: cam.az, el: cam.el, dist: cam.dist, cible: cam.cible.slice() }, a: but };
      demander();
    }
    const api = {
      toile, structures: S, entete: E, regions: E.regions,
      // La peau : 0, écorché ; 1, la peau — un film fin sur le corps, à travers lequel les muscles se voient (ceux
      // qu'une carte colore ou qu'on a choisi, davantage), pleine sur la tête, les mains et les pieds. Sans fichier de
      // peau, reste à 0.
      aPeau: !!PE,
      niveauPeau(n) { if (n != null && PE) { const v = Math.max(0, Math.min(2, n | 0)); if (v !== niveauPeau) { niveauPeau = v; demander(); } } return niveauPeau; },
      surImage: null,
      indice: id => parId.has(id) ? parId.get(id) : -1,
      vue(nom, duree) { if (nom in VUES) allerA({ az: VUES[nom], el: 4 }, duree); },
      reinitialiser(duree) { entier = true; allerA({ az: 0, el: 4, dist: distanceEntiere(), cible: centreCorps }, duree); },
      camera: () => ({ az: cam.az, el: cam.el, dist: cam.dist, cible: cam.cible.slice() }),
      placer(a) { if (a.dist != null || a.cible) entier = false; Object.assign(cam, { az: a.az != null ? a.az : cam.az, el: a.el != null ? a.el : cam.el, dist: a.dist != null ? a.dist : cam.dist }); if (a.cible) cam.cible = a.cible.slice(); transition = null; demander(); },
      // Cadre un muscle : il vient au centre, à la bonne distance. « cote » ('gauche' ou 'droit') dit lequel des deux ;
      // sans lui, celui du côté où se tient la caméra (de face ou de dos : le gauche).
      cadrer(id, duree, cote) {
        const i = api.indice(id); if (i < 0) return;
        entier = false;
        const s = S[i], signe = cote === 'droit' ? -1 : cote === 'gauche' ? 1 : (cam.az < 0 && cam.az > -180) ? -1 : 1;
        // Le muscle (sa sphère englobante) prend 62 % de la hauteur restée libre, sans dépasser 85 % de la largeur.
        const libre = Math.max(0.3, 1 - (marges.haut + marges.bas) * densite() / haut), diam = Math.max(s.rayon * 2, 0.05);
        const d = borne(Math.max(distancePour(diam / (0.62 * libre)), distancePour(diam / (0.85 * larg / haut))), 0.5, distanceEntiere());
        allerA({ dist: d, cible: [s.centre[0] * (Math.abs(s.centre[0]) < 0.04 || !s.pair ? 0 : signe), s.centre[1], s.centre[2]] }, duree);
      },
      // Pose du corps : une matrice 3×4 par articulation (12 nombres, par lignes), dans l'ordre de `squelette`.
      // Sans argument : retour à la position de repos.
      squelette: SQ,
      poser(mats) { ecrirePose(mats || null); demander(); },
      // Pose donnée par des rotations locales : { nom d'articulation: [x, y, z, w] } (quaternion, repère du parent),
      // et, au besoin, un déplacement du bassin. Sert aux essais et aux poses simples.
      poserRotations(rot, deplacement) {
        const mats = new Float32Array(NJ * 12), R = [], C = [];
        for (let i = 0; i < NJ; i++) {
          const a = SQ[i], q = (rot && rot[a.nom]) || [0, 0, 0, 1], x = q[0], y = q[1], z = q[2], w = q[3];
          const l = [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
          let r, c;
          if (a.parent < 0) { r = l; c = [a.centre[0] + (deplacement ? deplacement[0] : 0), a.centre[1] + (deplacement ? deplacement[1] : 0), a.centre[2] + (deplacement ? deplacement[2] : 0)]; }
          else {
            const rp = R[a.parent], cp = C[a.parent], d = [a.centre[0] - SQ[a.parent].centre[0], a.centre[1] - SQ[a.parent].centre[1], a.centre[2] - SQ[a.parent].centre[2]];
            r = new Array(9);
            for (let u = 0; u < 3; u++) for (let v = 0; v < 3; v++) r[u * 3 + v] = rp[u * 3] * l[v] + rp[u * 3 + 1] * l[3 + v] + rp[u * 3 + 2] * l[6 + v];
            c = [cp[0] + rp[0] * d[0] + rp[1] * d[1] + rp[2] * d[2], cp[1] + rp[3] * d[0] + rp[4] * d[1] + rp[5] * d[2], cp[2] + rp[6] * d[0] + rp[7] * d[1] + rp[8] * d[2]];
          }
          R.push(r); C.push(c);
          for (let u = 0; u < 3; u++) {
            mats[i * 12 + u * 4] = r[u * 3]; mats[i * 12 + u * 4 + 1] = r[u * 3 + 1]; mats[i * 12 + u * 4 + 2] = r[u * 3 + 2];
            mats[i * 12 + u * 4 + 3] = c[u] - (r[u * 3] * a.centre[0] + r[u * 3 + 1] * a.centre[1] + r[u * 3 + 2] * a.centre[2]);
          }
        }
        ecrirePose(mats); demander();
        return { mats, centres: C };
      },
      // Matériel : liste de formes { forme: 'cylindre' | 'boite' | 'sphere' | 'tore' | 'arc' | 'hexa', s (tailles), r (arrondi, en
      // mètres ; facultatif), q (rotation), p (position), couleur, metal } — voir formesDeBase.
      objets(liste) { objets = liste || []; demander(); },
      // Ombre au sol : par défaut sous les pieds ; pendant un exercice, sous toute la scène ({ centre, taille, force }).
      ombre(o) { ombreSol = o || null; demander(); },
      // Les appuis : les coussins contre lesquels la chair s'écrase (six au plus ; null : aucun). Chacun tient en seize
      // nombres — trois directions (deux dans le plan du coussin, U et V, et T qui en sort vers le corps), chacune avec
      // son décalage (-U·centre, -T·surface, -V·centre), puis demi-longueur selon U, demi-longueur selon V, profondeur
      // d'effet sous la surface, et enfoncement qui reste au plus (0,01 : un centimètre dans le coussin).
      appuis(liste) {
        nbAppuis = Math.min(6, liste ? liste.length : 0);
        for (let i = 0; i < nbAppuis; i++) appuisU.set(liste[i].slice(0, 16), i * 16);
        demander();
      },
      // Ce que serrent les mains (deux au plus ; null : rien) : { c (centre), a (axe, unitaire), r (rayon), h (demi-longueur) },
      // en mètres. La peau des mains qui entrerait dedans s'écrase à sa surface.
      tenus(liste) {
        nbTenus = Math.min(2, liste ? liste.length : 0);
        for (let i = 0; i < nbTenus; i++) { const t = liste[i]; tenusU.set([t.c.x, t.c.y, t.c.z, t.r], i * 4); tenusU.set([t.a.x, t.a.y, t.a.z, t.h], 8 + i * 4); }
        demander();
      },
      // Fonction appelée à chaque image (temps en secondes) tant qu'elle renvoie vrai : l'animation d'un exercice.
      animer(fn) { animation = fn || null; if (animation) demander(); },
      // Cadre une boîte de la scène (min, max) depuis une vue ({ az, el }) : tout tient dans la zone libre de l'écran.
      cadrerBoite(mini, maxi, vue, duree) {
        entier = false;
        const c = [(mini[0] + maxi[0]) / 2, (mini[1] + maxi[1]) / 2, (mini[2] + maxi[2]) / 2];
        const az = (vue && vue.az != null ? vue.az : cam.az) * Math.PI / 180, el = (vue && vue.el != null ? vue.el : cam.el) * Math.PI / 180;
        const arriere = [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)], droite = norme(croix([0, 1, 0], arriere)), dessus = croix(arriere, droite);
        const libre = Math.max(0.3, 1 - (marges.haut + marges.bas) * densite() / haut), tv = Math.tan(champ / 2) * libre * 0.96, th = Math.tan(champ / 2) * (larg / haut) * 0.96;
        let d = 0.5;
        for (let k = 0; k < 8; k++) {
          const q = [(k & 1 ? maxi[0] : mini[0]) - c[0], (k & 2 ? maxi[1] : mini[1]) - c[1], (k & 4 ? maxi[2] : mini[2]) - c[2]];
          const x = q[0] * droite[0] + q[1] * droite[1] + q[2] * droite[2], y = q[0] * dessus[0] + q[1] * dessus[1] + q[2] * dessus[2], z = q[0] * arriere[0] + q[1] * arriere[1] + q[2] * arriere[2];
          d = Math.max(d, z + Math.abs(x) / th, z + Math.abs(y) / tv);
        }
        scene = { centre: c, demi: [(maxi[0] - mini[0]) / 2, (maxi[1] - mini[1]) / 2, (maxi[2] - mini[2]) / 2], dist: d };
        allerA({ az: vue && vue.az != null ? vue.az : cam.az, el: vue && vue.el != null ? vue.el : cam.el, dist: d, cible: c }, duree);
      },
      quitterScene() { scene = null; },
      // Points de la surface du corps au repos (un sommet sur six des structures des régions demandées), avec leurs
      // articulations et leurs poids : pour mesurer le corps posé (où passe une barre devant les jambes, etc.).
      peau(regions) {
        const vue = new DataView(M.sommets.buffer, M.sommets.byteOffset, M.sommets.byteLength), pas = E.octetsParSommet, P = [], J = [], W = [], C = [];
        for (const s of S) {
          if (regions && !regions.includes(s.region)) continue;
          for (let v = s.sommets; v < s.sommets + s.nbSommets; v += 6) {
            const o = v * pas;
            for (let k = 0; k < 3; k++) P.push(E.boite.min[k] + vue.getUint16(o + k * 2, true) / 65535 * E.boite.etendue[k]);
            for (let k = 0; k < 4; k++) { J.push(vue.getUint8(o + 12 + k)); W.push(vue.getUint8(o + 16 + k) / 255); }
            C.push(vue.getUint8(o + 11) / 255);
          }
        }
        const bassin = SQ.length ? SQ[0].centre : centreCorps; let zDos = Infinity;
        for (let i = 0; i < P.length; i += 3) if (P[i + 1] > bassin[1] - 0.05 && P[i + 1] < bassin[1] + 0.45 && P[i + 2] < zDos) zDos = P[i + 2];
        return { n: P.length / 3, P: Float32Array.from(P), J: Uint8Array.from(J), W: Float32Array.from(W), C: Float32Array.from(C), dos: bassin[2] - zDos };
      },
      choisir(id) { choisi = id == null ? -1 : api.indice(id); estompeCible = choisi >= 0 ? 1 : 0; demander(); },
      choisi: () => choisi >= 0 ? S[choisi] : null,
      // Couleurs de carte : { identifiant: '#rrggbb' }. Une structure absente reprend sa couleur naturelle.
      colorer(couleurs, options) {
        for (let i = 0; i < NB; i++) { const c = couleurs && couleurs[S[i].id]; etat[i].couleur = c ? couleur(c) : null; }
        couleurTendonCarte = options && options.tendons != null ? options.tendons : 0;
        if (options && options.muscle) opt.muscle = options.muscle;
        texSale = true; demander();
      },
      couche(k) { if (k != null) { coucheMin = borne(Math.round(k), 1, E.couches + 1); texSale = true; demander(); } return coucheMin; },
      fantomes(v) { if (v != null) { fantomes = !!v; texSale = true; demander(); } return fantomes; },
      voirSquelette(v) { if (v != null) { squelette = !!v; texSale = true; demander(); } return squelette; },
      isoler(ids) { isoles = ids && ids.length ? new Set(ids.map(api.indice).filter(i => i >= 0)) : null; texSale = true; demander(); },
      isoles: () => isoles ? [...isoles].map(i => S[i].id) : null,
      masquer(id, v) { const i = api.indice(id); if (i >= 0) { etat[i].masque = v !== false; texSale = true; demander(); } },
      masques: () => S.filter((s, i) => etat[i].masque).map(s => s.id),
      toutAfficher() { etat.forEach(e => { e.masque = false; }); isoles = null; coucheMin = 1; texSale = true; demander(); },
      theme(o) { Object.assign(opt, o); texSale = true; demander(); },
      // Les couleurs en vigueur (muscles au repos, tendons, os, peau, poils) : pour les contrôles.
      apparence: () => ({ muscle: opt.muscle, tendon: opt.tendon, os: opt.os, teint: opt.teint, poil: opt.poil, chair: opt.chair }),
      // Place prise par l'interface en haut et en bas (pixels d'écran) : l'image se recentre en douceur.
      marges(m, immediat) {
        if (m.haut != null) marges.haut = m.haut; if (m.bas != null) marges.bas = m.bas;
        if (immediat) { margesVues.haut = marges.haut; margesVues.bas = marges.bas; }
        if (entier) allerA({ dist: distanceEntiere(), cible: centreCorps }, immediat ? 0 : 320);
        demander();
      },
      reperer, carteReperage,
      // Position à l'écran (pixels d'écran, origine en haut à gauche) d'un point du corps ; cote 'droit' : son miroir.
      projeter(p, cote) {
        const m = matrices().vp, x = cote === 'droit' ? -p[0] : p[0], y = p[1], z = p[2];
        const w = m[3] * x + m[7] * y + m[11] * z + m[15];
        return { x: ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w * 0.5 + 0.5) * toile.clientWidth, y: (0.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w * 0.5) * toile.clientHeight, devant: w > 0 };
      },
      redessiner: demander,
      tailler,
      mesures: () => ({ preparationReprise: preparation.reprise, preparationMs: preparation.ms, enCours: !!demande || !!transition, images: nbImages, dernierTempsMs: dernierTemps, largeur: larg, hauteur: haut, pixels: pp, echelleMouvement, triangles: E.triangles, sommets: E.sommets, appelsDeDessin: 1 + 2 + passeTranslucide().appels + 5 * niveauPeau, trianglesSoumis: 2 * E.triangles + passeTranslucide().triangles + trianglesPeau(), peau: niveauPeau, premierSommet }),
      detruire() {
        vivant = false; if (demande) cancelAnimationFrame(demande);
        clearTimeout(minuterieNet); document.removeEventListener('visibilitychange', visible);
        if (observateur) observateur.disconnect();
        toile.removeEventListener('webglcontextlost', perdu); toile.removeEventListener('webglcontextrestored', retrouve);
        const ext = gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext();
        toile.remove();
      },
      // Accès bas niveau pour les gestes (voir activerGestes).
      _: { cam, borne, distanceEntiere, distancePour, hauteur, centreCorps, demander, elan, tenir(v) { enMain = v; }, arreter() { transition = null; }, enTransition: () => !!transition, libre() { entier = false; }, entier: () => entier, champ, taille: () => [toile.clientWidth, toile.clientHeight], matrices, boite: E.boite, scene: () => scene }
    };

    function perdu(e) { e.preventDefault(); if (demande) { cancelAnimationFrame(demande); demande = 0; } }
    function visible() { if (!document.hidden) demander(); }
    document.addEventListener('visibilitychange', visible);
    function retrouve() { installer(); demander(); }
    toile.addEventListener('webglcontextlost', perdu);
    toile.addEventListener('webglcontextrestored', retrouve);
    installer();
    const observateur = window.ResizeObserver ? new ResizeObserver(tailler) : null;
    if (observateur) observateur.observe(conteneur);
    tailler();
    return api;
  }

  /* =====================================================================
     GESTES — un doigt fait tourner, deux doigts rapprochent, éloignent et
     déplacent ; une touche brève désigne un muscle ; deux touches cadrent.
     Souris : glisser pour tourner, molette pour le zoom, bouton droit (ou
     Maj) pour déplacer. Clavier : flèches, + et −, Échap.
     ===================================================================== */
  function activerGestes(a, surTouche) {
    const t = a.toile, i = a._, cam = i.cam, doigts = new Map();
    let depart = null, pince = null, bouge = false, multi = false, derniere = null, vit = { az: 0, el: 0 };
    // L'instant du geste lui-même, pas celui où la page a pu s'en occuper : une image longue à calculer entre deux
    // touches ne doit pas faire rater une double touche.
    const quand = e => (e && e.timeStamp > 0) ? e.timeStamp : performance.now();
    let dernierMvt = 0;
    const distMin = 0.30;
    const parPixel = () => 2 * cam.dist * Math.tan(i.champ / 2) / t.clientHeight;
    function bornerCible() {
      // Déplacement contrôlé : plus on est près, plus on peut s'écarter du centre ; de loin, le corps reste au milieu.
      const sc = i.scene(), dE = sc ? sc.dist : i.distanceEntiere(), k = i.borne((dE - cam.dist) / (dE * 0.45), 0, 1), b = i.boite, c = sc ? sc.centre : i.centreCorps;
      const demi = sc ? sc.demi : [b.min[0] + b.etendue[0], b.etendue[1] / 2, b.etendue[2] / 2];
      for (let n = 0; n < 3; n++) cam.cible[n] = i.borne(cam.cible[n], c[n] - demi[n] * k, c[n] + demi[n] * k);
    }
    function zoomer(facteur, x, y) {
      // Le point sous les doigts (ou le pointeur) reste en place pendant le zoom.
      const m = i.matrices(), r = t.getBoundingClientRect(), dx = x - r.left - r.width / 2, dy = r.height / 2 - (y - r.top);
      const sc = i.scene(), avant = parPixel(), dist = i.borne(cam.dist * facteur, distMin, (sc ? sc.dist : i.distanceEntiere()) * 1.12), apres = avant * dist / cam.dist;
      for (let n = 0; n < 3; n++) cam.cible[n] += (m.droite[n] * dx + m.dessus[n] * dy) * (avant - apres);
      cam.dist = dist; bornerCible(); i.libre();
    }
    function deplacer(dx, dy) {
      const m = i.matrices(), k = parPixel();
      for (let n = 0; n < 3; n++) cam.cible[n] += (-m.droite[n] * dx + m.dessus[n] * dy) * k;
      bornerCible(); i.libre();
    }
    function bas(e) {
      if (e.pointerType === 'mouse' && e.button > 2) return;
      try { t.setPointerCapture(e.pointerId); } catch (err) {}
      doigts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      i.arreter(); i.tenir(true); i.elan.az = i.elan.el = 0; vit = { az: 0, el: 0 }; dernierMvt = quand(e);
      if (doigts.size === 1) { depart = { x: e.clientX, y: e.clientY, t: quand(e), bouton: e.button, maj: e.shiftKey }; bouge = false; multi = false; }
      else { multi = true; const p = [...doigts.values()]; pince = { d: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y), x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 }; }
    }
    function glisse(e) {
      const d = doigts.get(e.pointerId); if (!d) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      d.x = e.clientX; d.y = e.clientY;
      if (doigts.size === 1 && depart) {
        if (!bouge && Math.hypot(e.clientX - depart.x, e.clientY - depart.y) < 8) return;
        bouge = true;
        if (depart.bouton === 2 || depart.maj) deplacer(dx, dy);
        else {
          // Vitesse du geste ramenée à un soixantième de seconde (lissée) : l'élan est le même quelle que soit la
          // cadence à laquelle l'appareil livre les mouvements du doigt.
          const tm = quand(e), k = i.borne(16.7 / Math.max(4, tm - dernierMvt), 0.25, 3), daz = -dx * 0.42, del = dy * 0.30;
          dernierMvt = tm;
          vit.az = vit.az * 0.4 + daz * k * 0.6; vit.el = vit.el * 0.4 + del * k * 0.6;
          cam.az += daz; cam.el = i.borne(cam.el + del, -75, 80);
        }
        i.demander();
      } else if (doigts.size >= 2 && pince) {
        const p = [...doigts.values()], dist = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y), x = (p[0].x + p[1].x) / 2, y = (p[0].y + p[1].y) / 2;
        if (pince.d > 10 && dist > 10) zoomer(pince.d / dist, x, y);
        deplacer(x - pince.x, y - pince.y);
        pince = { d: dist, x, y }; bouge = true;
        i.demander();
      }
    }
    function haut(e) {
      if (!doigts.has(e.pointerId)) return;
      doigts.delete(e.pointerId);
      try { t.releasePointerCapture(e.pointerId); } catch (err) {}
      if (doigts.size === 1) { pince = null; return; }
      if (doigts.size) return;
      i.tenir(false);
      const maintenant = quand(e);
      if (depart && !bouge && !multi && e.type !== 'pointercancel' && maintenant - depart.t < 500) {
        const r = t.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
        const double = derniere && maintenant - derniere.t < 340 && Math.hypot(x - derniere.x, y - derniere.y) < 30;
        // Seconde touche d'une double touche : c'est la structure de la première qui compte (le corps a pu se
        // recadrer entre les deux, quand la fiche s'ouvre).
        const touche = double ? derniere.touche : a.reperer(x, y);
        derniere = double ? null : { t: maintenant, x, y, touche };
        surTouche(touche, !!double, { x, y });
      } else if (bouge && !multi && depart && depart.bouton !== 2 && !depart.maj) {
        // L'élan prolonge le geste, puis retombe ; aucun élan si le doigt s'était arrêté avant de se lever.
        if (maintenant - dernierMvt < 90) { i.elan.az = vit.az; i.elan.el = vit.el; }
        i.demander();
      }
      depart = null;
    }
    function molette(e) {
      e.preventDefault();
      i.arreter();
      zoomer(Math.exp(i.borne(e.deltaY, -120, 120) * (e.ctrlKey ? 0.012 : 0.0022)), e.clientX, e.clientY);
      i.demander();
    }
    function touche(e) {
      const pas = e.shiftKey ? 30 : 10;
      if (e.key === 'ArrowLeft') cam.az -= pas; else if (e.key === 'ArrowRight') cam.az += pas;
      else if (e.key === 'ArrowUp') cam.el = i.borne(cam.el + pas, -75, 80); else if (e.key === 'ArrowDown') cam.el = i.borne(cam.el - pas, -75, 80);
      else if (e.key === '+' || e.key === '=') { const r = t.getBoundingClientRect(); zoomer(0.85, r.left + r.width / 2, r.top + r.height / 2); }
      else if (e.key === '-') { const r = t.getBoundingClientRect(); zoomer(1.18, r.left + r.width / 2, r.top + r.height / 2); }
      else if (e.key === 'Escape') surTouche(null, false, null);
      else return;
      e.preventDefault(); i.arreter(); i.demander();
    }
    const bloquer = e => e.preventDefault();
    t.style.touchAction = 'none'; t.tabIndex = 0;
    t.addEventListener('pointerdown', bas); t.addEventListener('pointermove', glisse);
    t.addEventListener('pointerup', haut); t.addEventListener('pointercancel', haut);
    t.addEventListener('wheel', molette, { passive: false });
    t.addEventListener('keydown', touche);
    t.addEventListener('contextmenu', bloquer);
    t.addEventListener('gesturestart', bloquer); t.addEventListener('gesturechange', bloquer);
  }

  /* =====================================================================
     INTERFACE — les commandes posées sur le corps : modes de carte, couches
     de profondeur, vues, fiche du muscle choisi, index des muscles.
     Les couleurs viennent des jetons de l'appli (--text, --s1, --ligne…),
     avec des valeurs de repli pour fonctionner seule.
     ===================================================================== */
  const STYLE = `
.atlas{position:relative;width:100%;height:100%;overflow:hidden;color:var(--text,#f5f5f7);-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent;
  --a-fond:var(--bg,#0a0a0b);--a-carte:var(--s1,#161618);--a-creux:var(--s2,#222225);--a-ligne:var(--ligne,rgba(255,255,255,.08));--a-muet:var(--text-muted,#9b9ba2);--a-inv:var(--inv,#f5f5f7);--a-sur-inv:var(--sur-inv,#0a0a0b);
  background:radial-gradient(ellipse 85% 60% at 50% 44%,var(--a-halo,#1d1d22) 0%,var(--a-fond) 74%)}
.atlas[data-clair]{--a-halo:#ffffff}
.atlas *{box-sizing:border-box}
.atlas [hidden]{display:none!important}
.atlas button{appearance:none;-webkit-appearance:none;margin:0;font:inherit;color:inherit;cursor:pointer;touch-action:manipulation}
.atlas-toile{position:absolute;inset:0;width:100%;height:100%;display:block;outline:none;cursor:grab}
.atlas-toile:active{cursor:grabbing}
.atlas-verre{background:var(--a-carte);background:color-mix(in srgb,var(--a-carte) 80%,transparent);-webkit-backdrop-filter:blur(16px) saturate(1.4);backdrop-filter:blur(16px) saturate(1.4);border:1px solid var(--a-ligne)}
.atlas-haut{position:absolute;top:0;left:0;right:0;padding:8px 0 0;pointer-events:none}
.atlas-modes{display:flex;gap:6px;overflow-x:auto;scrollbar-width:none;padding:2px 14px;pointer-events:auto;scroll-snap-type:x proximity}
.atlas-modes::-webkit-scrollbar{display:none}
.atlas-puce{flex:none;height:36px;padding:0 14px;border-radius:18px;color:var(--a-muet);font-size:13px;font-weight:600;letter-spacing:-.01em;white-space:nowrap;scroll-snap-align:center;transition:background .18s,color .18s}
.atlas-puce[aria-pressed="true"]{background:var(--a-inv);color:var(--a-sur-inv);border-color:transparent;-webkit-backdrop-filter:none;backdrop-filter:none}
.atlas-note{margin:8px 16px 0;font-size:12px;line-height:1.35;color:var(--a-muet);text-align:center;pointer-events:none;text-wrap:balance}
.atlas-couches{display:flex;align-items:center;gap:6px;max-width:100%}
.atlas-pile{display:flex;border-radius:22px;padding:3px;gap:1px;min-width:0}
.atlas-pile button{height:38px;padding:0 10px;border:0;border-radius:19px;background:transparent;color:var(--a-muet);font-size:13px;font-weight:600;letter-spacing:-.01em;white-space:nowrap;transition:background .18s,color .18s}
.atlas-pile button[aria-pressed="true"]{background:var(--a-inv);color:var(--a-sur-inv)}
.atlas-pile svg,.atlas-rond svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.atlas-rond{width:44px;height:44px;border-radius:22px;display:grid;place-items:center;color:var(--a-muet);flex:none}
.atlas-rond[aria-pressed="true"]{color:var(--text,#f5f5f7)}
.atlas-rond[aria-pressed="false"]{opacity:.55}
.atlas-bas{position:absolute;left:0;right:0;bottom:0;padding:0 12px max(12px,env(safe-area-inset-bottom));display:flex;flex-direction:column;gap:10px;align-items:center;pointer-events:none;transition:opacity .2s,transform .28s cubic-bezier(.2,.8,.2,1)}
.atlas-bas>*{pointer-events:auto}
.atlas-legende{display:flex;flex-wrap:wrap;justify-content:center;gap:4px 12px;font-size:11.5px;font-weight:600;color:var(--a-muet);max-width:420px}
.atlas-legende span{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
.atlas-legende i{width:9px;height:9px;border-radius:50%;flex:none}
.atlas-barre{display:flex;align-items:center;gap:6px;max-width:100%}
.atlas-vues{display:flex;border-radius:22px;padding:3px;gap:1px;min-width:0}
.atlas-vues button{height:38px;padding:0 11px;border:0;border-radius:19px;background:transparent;color:var(--a-muet);font-size:13px;font-weight:600;letter-spacing:-.01em;white-space:nowrap;transition:background .18s,color .18s}
.atlas-vues button[aria-pressed="true"]{background:var(--a-inv);color:var(--a-sur-inv)}
.atlas-retablir{height:30px;padding:0 12px;border-radius:15px;font-size:12px;font-weight:600;color:var(--text,#f5f5f7)}
.atlas-fiche{position:absolute;left:0;right:0;bottom:0;max-height:52%;display:flex;flex-direction:column;border-radius:22px 22px 0 0;background:var(--s-fen,var(--a-carte));border-top:1px solid var(--a-ligne);box-shadow:0 -18px 44px -18px rgba(0,0,0,.45);transform:translateY(105%);transition:transform .32s cubic-bezier(.2,.8,.2,1);padding:8px 18px max(14px,env(safe-area-inset-bottom));-webkit-user-select:text;user-select:text}
.atlas-fiche[data-ouverte]{transform:none}
.atlas-fiche::before{content:"";width:36px;height:4px;border-radius:2px;background:var(--a-ligne);align-self:center;margin-bottom:8px;flex:none}
.atlas-fiche-tete{display:flex;gap:12px;align-items:flex-start;flex:none}
.atlas-fiche-tete>div{flex:1;min-width:0}
.atlas-fiche h3{margin:0;font-size:19px;line-height:1.2;font-weight:700;letter-spacing:-.02em;text-wrap:balance}
.atlas-latin{margin:3px 0 0;font-size:12.5px;line-height:1.35;color:var(--a-muet)}
.atlas-latin i{font-style:italic}
.atlas-fermer{width:30px;height:30px;border-radius:15px;border:0;background:var(--a-creux);color:var(--a-muet);display:grid;place-items:center;flex:none}
.atlas-fermer svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round}
.atlas-defile{overflow-y:auto;-webkit-overflow-scrolling:touch;margin:10px -18px 0;padding:0 18px;min-height:0}
.atlas-etiquettes{display:flex;flex-wrap:wrap;gap:6px}
.atlas-etiquettes span{height:24px;padding:0 9px;border-radius:12px;background:var(--a-creux);font-size:11.5px;font-weight:600;color:var(--a-muet);display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
.atlas-etiquettes span b{color:var(--text,#f5f5f7);font-weight:600}
.atlas-donnees{margin-top:12px;font-size:13.5px;line-height:1.45}
.atlas-donnees:empty{display:none}
.atlas-actions{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}
.atlas-actions button{flex:1 1 auto;height:38px;padding:0 12px;border-radius:12px;border:1px solid var(--a-ligne);background:transparent;font-size:13px;font-weight:600;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap}
.atlas-actions button[aria-pressed="true"]{background:var(--a-inv);color:var(--a-sur-inv);border-color:transparent}
.atlas-actions svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;flex:none}
.atlas-index{position:absolute;inset:0;display:flex;flex-direction:column;background:var(--a-fond);transform:translateY(102%);transition:transform .32s cubic-bezier(.2,.8,.2,1);padding:12px 16px 0;visibility:hidden}
.atlas-index[data-ouvert]{transform:none;visibility:visible}
.atlas-index-tete{display:flex;gap:10px;align-items:center;flex:none}
.atlas-index input{flex:1;min-width:0;height:40px;border-radius:12px;border:1px solid var(--a-ligne);background:var(--a-carte);color:inherit;font:inherit;font-size:16px;padding:0 12px;outline:none;-webkit-user-select:text;user-select:text}
.atlas-index-liste{overflow-y:auto;-webkit-overflow-scrolling:touch;margin:10px -16px 0;padding:0 16px max(16px,env(safe-area-inset-bottom));flex:1}
.atlas-index h4{margin:16px 0 6px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--a-muet)}
.atlas-index-liste button{display:flex;width:100%;align-items:center;gap:10px;min-height:44px;padding:8px 0;border:0;border-bottom:1px solid var(--a-ligne);background:transparent;text-align:left;font-size:14.5px}
.atlas-index-liste button small{margin-left:auto;font-size:11.5px;color:var(--a-muet);white-space:nowrap}
.atlas-index-liste button i{width:9px;height:9px;border-radius:50%;flex:none;background:var(--a-creux)}
.atlas-vide{padding:28px 0;text-align:center;color:var(--a-muet);font-size:13.5px}
.atlas-indice{position:absolute;left:50%;top:58px;transform:translateX(-50%);padding:7px 13px;border-radius:16px;font-size:12.5px;font-weight:600;white-space:nowrap;pointer-events:none;opacity:0;transition:opacity .35s}
.atlas-indice[data-vu]{opacity:1}
.atlas[data-fiche] .atlas-bas{opacity:0;pointer-events:none;transform:translateY(12px)}
.atlas[data-fiche] .atlas-bas>*{pointer-events:none}
.atlas-credit{margin:0;font-size:10px;line-height:1.2;color:var(--a-muet);opacity:.75;text-align:center;pointer-events:none}
.atlas-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media (max-width:400px){.atlas-vues button{padding:0 9px;font-size:12.5px}.atlas-barre{gap:5px}}
@media (max-width:350px){.atlas-vues button{padding:0 7px;font-size:12px}.atlas-rond{width:40px;height:40px}}
@media (prefers-reduced-motion:reduce){.atlas-fiche,.atlas-index,.atlas-bas,.atlas-indice{transition:none}}
`;
  const IC = {
    retour: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14"/></svg>',
    lecture: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12-7.5Z"/></svg>',
    liste: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/></svg>',
    os: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 10c.7-.7 1.69 0 2.5 0a2.5 2.5 0 1 0 0-5 .5.5 0 0 1-.5-.5 2.5 2.5 0 1 0-5 0c0 .81.7 1.8 0 2.5l-7 7c-.7.7-1.69 0-2.5 0a2.5 2.5 0 0 0 0 5c.28 0 .5.22.5.5a2.5 2.5 0 1 0 5 0c0-.81-.7-1.8 0-2.5Z"/></svg>',
    voile: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 3 8l9 5 9-5-9-5Z"/><path d="m3 13 9 5 9-5" stroke-dasharray="2.5 3"/></svg>',
    croix: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    centrer: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>',
    isoler: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke-dasharray="3 3.2"/><circle cx="12" cy="12" r="3.5"/></svg>',
    masquer: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.6 10.6 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.1 3.9M6.6 6.6A16.6 16.6 0 0 0 2 12s3.5 7 10 7a10 10 0 0 0 4.3-1"/></svg>'
  };
  const echap = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sansAccent = t => String(t).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  function monter(conteneur, tampon, options) {
    const o = Object.assign({ modes: [{ id: 'anatomie', nom: 'Anatomie' }], mode: null, clair: false, carte: null, fiche: null, groupe: null }, options || {});
    if (!document.getElementById('atlas-style')) { const st = document.createElement('style'); st.id = 'atlas-style'; st.textContent = STYLE; document.head.appendChild(st); }
    const racine = document.createElement('div');
    racine.className = 'atlas'; if (o.clair) racine.setAttribute('data-clair', '');
    conteneur.appendChild(racine);
    let a;
    try { a = creer(racine, tampon, { clair: o.clair, accent: o.accent || (o.clair ? '#db2777' : '#f472b6'), peau: o.peau || null }); }
    catch (e) { racine.remove(); throw e; }
    const S = a.structures, nbCouches = a.entete.couches;
    const el = (balise, classe, html) => { const n = document.createElement(balise); if (classe) n.className = classe; if (html != null) n.innerHTML = html; return n; };

    /* ----- Haut : les modes de carte ----- */
    const haut = el('div', 'atlas-haut');
    const modes = el('div', 'atlas-modes'); modes.setAttribute('role', 'group'); modes.setAttribute('aria-label', 'Ce que montrent les couleurs');
    o.modes.forEach(m => { const b = el('button', 'atlas-puce atlas-verre', echap(m.nom)); b.type = 'button'; b.dataset.mode = m.id; modes.appendChild(b); });
    const note = el('p', 'atlas-note');
    haut.appendChild(modes); haut.appendChild(note);
    if (o.modes.length < 2) modes.hidden = true;

    /* ----- Bas : les couches ----- */
    // Trois couches, de la surface vers la profondeur : la peau (le corps sous sa peau fine), les muscles superficiels
    // (sans la peau), les muscles profonds (les superficiels retirés). Le squelette seul, à part. (Le modèle range ses
    // muscles en quatre couches : les profonds sont les trois dernières ; choisir dans l'index un muscle très profond
    // descend jusqu'à la sienne.)
    const NIVEAUX = [['peau', 'Peau', 'La peau : le corps sous sa peau fine, qui laisse voir les muscles'], ['superficiels', 'Superficiels', 'Les muscles superficiels, sans la peau'], ['profonds', 'Profonds', 'Les muscles profonds : les muscles superficiels retirés']];
    const couches = el('div', 'atlas-couches');
    couches.setAttribute('role', 'group'); couches.setAttribute('aria-label', 'Couches');
    const pile = el('div', 'atlas-pile atlas-verre');
    for (const [id, nom, aria] of NIVEAUX) { const b = el('button', '', nom); b.type = 'button'; b.dataset.niveau = id; b.setAttribute('aria-label', aria); pile.appendChild(b); }
    const bOs = el('button', 'atlas-rond atlas-verre', IC.os); bOs.type = 'button';
    bOs.setAttribute('aria-label', 'Le squelette seul');
    const bVoile = el('button', 'atlas-rond atlas-verre atlas-fantomes', IC.voile); bVoile.type = 'button';
    bVoile.setAttribute('aria-label', 'Garder en transparence les muscles retirés');
    couches.appendChild(pile); couches.appendChild(bOs); couches.appendChild(bVoile);

    /* ----- Bas : légende, vues, index ----- */
    const bas = el('div', 'atlas-bas');
    const retablir = el('button', 'atlas-retablir atlas-verre'); retablir.type = 'button'; retablir.hidden = true;
    const legende = el('div', 'atlas-legende'); legende.setAttribute('aria-label', 'Légende des couleurs');
    const barre = el('div', 'atlas-barre');
    const bIndex = el('button', 'atlas-rond atlas-verre', IC.liste); bIndex.type = 'button'; bIndex.setAttribute('aria-label', 'Index des muscles');
    const vues = el('div', 'atlas-vues atlas-verre'); vues.setAttribute('role', 'group'); vues.setAttribute('aria-label', 'Vue');
    [['face', 'Face', 'Vue de face'], ['dos', 'Dos', 'Vue de dos'], ['gauche', 'Gauche', 'Profil gauche'], ['droite', 'Droite', 'Profil droit']].forEach(([id, nom, aria]) => { const b = el('button', '', nom); b.type = 'button'; b.dataset.vue = id; b.setAttribute('aria-label', aria); vues.appendChild(b); });
    const bRetour = el('button', 'atlas-rond atlas-verre', IC.retour); bRetour.type = 'button'; bRetour.setAttribute('aria-label', 'Revenir à la vue de départ');
    const bLecture = el('button', 'atlas-rond atlas-verre', IC.pause); bLecture.type = 'button'; bLecture.hidden = true; bLecture.setAttribute('aria-label', 'Mettre le mouvement en pause');
    barre.appendChild(bIndex); barre.appendChild(vues); barre.appendChild(bLecture); barre.appendChild(bRetour);
    const credit = el('p', 'atlas-credit', echap(o.credit || 'Modèle 3D : Z-Anatomy, BodyParts3D — CC BY-SA 4.0'));
    bas.appendChild(retablir); bas.appendChild(legende); bas.appendChild(couches); bas.appendChild(barre); bas.appendChild(credit);

    /* ----- Fiche du muscle choisi ----- */
    const fiche = el('div', 'atlas-fiche'); fiche.setAttribute('role', 'region'); fiche.setAttribute('aria-label', 'Muscle choisi'); fiche.setAttribute('aria-live', 'polite');
    /* ----- Index ----- */
    const index = el('div', 'atlas-index'); index.setAttribute('role', 'dialog'); index.setAttribute('aria-label', 'Index des muscles');
    index.innerHTML = `<div class="atlas-index-tete"><input type="search" placeholder="Chercher un muscle" aria-label="Chercher un muscle" autocomplete="off" autocapitalize="off" spellcheck="false"><button type="button" class="atlas-fermer" aria-label="Fermer l'index">${IC.croix}</button></div><div class="atlas-index-liste"></div>`;
    const indice = el('div', 'atlas-indice atlas-verre', 'Touche un muscle · glisse pour tourner');
    [haut, bas, indice, fiche, index].forEach(n => racine.appendChild(n));

    let mode = null, carte = {}, choisi = null, coteChoisi = null, isoleGroupe = false;   // coteChoisi : le côté touché ('gauche' ou 'droit'), s'il y en a un
    // Un exercice à montrer ({ exercice: identifiant }, ou { mouvement } pour un mouvement nommé) : dans le mode
    // « exercice », le corps l'exécute en boucle.
    let anim = null, lecture = !(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
    function majLecture() {
      bLecture.innerHTML = lecture ? IC.pause : IC.lecture;
      bLecture.setAttribute('aria-label', lecture ? 'Mettre le mouvement en pause' : 'Lancer le mouvement');
      if (!anim) return;
      if (lecture && !choisi) anim.demarrer(); else { anim.arreter(); if (!lecture) anim.rendre(0, 0.5); }
    }
    function majExercice() {
      const ex = o.exercice, actif = !!(ex && (ex.exercice || ex.mouvement) && window.AnqaMouvements && mode === (ex.mode || 'exercice'));
      if (actif && !anim) {
        try { anim = window.AnqaMouvements.creerAnimation(a, ex.exercice ? { exercice: ex.exercice } : { mouvement: ex.mouvement }, { clair: o.clair }); } catch (e) { anim = null; }
        if (anim) { anim.rendre(0, lecture ? 0 : 0.5); anim.cadrer(0); }
      } else if (!actif && anim) { anim.quitter(); anim = null; a.quitterScene(); a.reinitialiser(0); }
      bLecture.hidden = !anim;
      majLecture();
    }
    /* La peau : une seule apparence — le corps sous sa peau fine, qui laisse voir les muscles ; pleine sur la tête,
       les mains et les pieds (o.niveauPeau: 0 pour l'écorché). La couche « Superficiels » l'enlève ; dès qu'on retire
       des muscles, qu'on en isole un ou qu'on en choisit un sous la peau pleine, elle s'efface aussi : on regarde en
       profondeur. Sans peau (fichier absent, ou écorché demandé), pas de couche « Peau ». */
    const NIVEAU_PEAU = o.niveauPeau === 0 ? 0 : 1, avecPeau = !!a.aPeau && NIVEAU_PEAU > 0;
    const SOUS_PEAU = new Set(['tete', 'main', 'pied']);   // régions dont les muscles sont cachés par la peau pleine
    let sansPeau = !avecPeau;   // la couche « Superficiels » est choisie (ou il n'y a pas de peau)
    pile.querySelector('[data-niveau="peau"]').hidden = !avecPeau;
    const niveauActuel = () => (a.couche() > nbCouches ? 'squelette' : a.couche() > 1 ? 'profonds' : sansPeau ? 'superficiels' : 'peau');
    function majPeau() {
      if (!a.aPeau) return;
      const enProfondeur = sansPeau || a.couche() > 1 || !!a.isoles() || (!!choisi && SOUS_PEAU.has(choisi.region));
      a.niveauPeau(enProfondeur ? 0 : NIVEAU_PEAU);
    }
    // 'peau', 'superficiels', 'profonds' ou 'squelette'.
    function choisirNiveau(n) {
      if (n === 'squelette') a.couche(nbCouches + 1);
      else if (n === 'profonds') a.couche(2);
      else { sansPeau = n !== 'peau' || !avecPeau; a.couche(1); }
      majCouches();
      if (choisi && choisi.couche < a.couche()) choisir(null);
    }
    const etat = () => ({ mode, choisi: choisi && choisi.id, niveau: niveauActuel(), couche: a.couche(), fantomes: a.fantomes(), isoles: a.isoles(), masques: a.masques(), peau: a.niveauPeau() });
    try { localStorage.removeItem('anqa-atlas-peau'); } catch (e) { /* l'ancien réglage du bouton « Peau » n'a plus d'objet */ }

    function majMarges(immediat) {
      const hFiche = choisi ? fiche.getBoundingClientRect().height : 0;
      a.marges({ haut: haut.getBoundingClientRect().height + 4, bas: choisi ? hFiche : bas.getBoundingClientRect().height + 4 }, immediat);
    }
    function majCouches() {
      const n = niveauActuel();
      pile.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.niveau === n)));
      bOs.setAttribute('aria-pressed', String(n === 'squelette'));
      bVoile.setAttribute('aria-pressed', String(a.fantomes()));
      const nM = a.masques().length, iso = a.isoles();
      retablir.hidden = !(nM || iso);
      retablir.textContent = iso ? 'Tout réafficher' : nM > 1 ? `Réafficher les ${nM} muscles masqués` : 'Réafficher le muscle masqué';
      majPeau();
    }
    function majVues(cam) {
      const az = ((cam.az % 360) + 540) % 360 - 180;
      vues.querySelectorAll('button').forEach(b => { let d = Math.abs(az - VUES[b.dataset.vue]); if (d > 180) d = 360 - d; b.setAttribute('aria-pressed', String(d < 12 && Math.abs(cam.el) < 25)); });
    }
    function appliquerCarte() {
      carte = (o.carte && o.carte(mode, S)) || {};
      a.colorer(carte.couleurs || null, { tendons: carte.tendons || 0 });
      a.theme(themeDeCarte(carte));
      legende.innerHTML = (carte.legende || []).map(l => `<span><i style="background:${echap(l.c)}"></i>${echap(l.t)}</span>`).join('');
      legende.hidden = !(carte.legende && carte.legende.length);
      note.textContent = carte.note || ''; note.hidden = !carte.note;
      modes.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
      if (choisi) dessinerFiche();
      requestAnimationFrame(() => majMarges());
    }
    function choisirMode(id) {
      if (!o.modes.some(m => m.id === id)) id = o.modes[0].id;
      mode = id; appliquerCarte(); majExercice(); majPeau();
      if (o.surMode) o.surMode(id);
    }
    function dessinerFiche() {
      const s = choisi; if (!s) return;
      const iso = a.isoles(), seul = !!iso && iso.length === 1 && iso[0] === s.id, groupe = o.groupe ? o.groupe(s) : null;
      const sorte = s.type === 'muscle' ? '' : `<span>${s.type === 'aponevrose' ? 'Aponévrose' : 'Tendon'}</span>`;
      fiche.innerHTML = `<div class="atlas-fiche-tete"><div><h3>${echap(s.nom)}</h3><p class="atlas-latin"><i lang="la">${echap(s.latin || '')}</i>${s.anglais ? ` · <span lang="en">${echap(s.anglais)}</span>` : ''}</p></div>
        <button type="button" class="atlas-fermer" data-action="fermer" aria-label="Fermer la fiche">${IC.croix}</button></div>
        <div class="atlas-defile"><div class="atlas-etiquettes"><span>${echap(a.regions[s.region] || s.region)}</span><span>${s.couche > 1 ? 'Profond' : 'Superficiel'}</span>${sorte}</div>
        <div class="atlas-donnees">${(o.fiche && o.fiche(s, mode)) || ''}</div>
        <div class="atlas-actions"><button type="button" data-action="centrer">${IC.centrer}Centrer</button>
        <button type="button" data-action="isoler" aria-pressed="${seul}">${IC.isoler}Isoler</button>
        ${groupe && groupe.ids.length > 1 ? `<button type="button" data-action="groupe" aria-pressed="${!!iso && !seul && isoleGroupe}">${IC.isoler}${echap(groupe.nom)}</button>` : ''}
        <button type="button" data-action="masquer">${IC.masquer}Masquer</button></div></div>`;
    }
    function choisir(id, opts) {
      const s = id == null ? null : S[a.indice(id)] || null;
      if (!s && choisi && a.isoles()) { a.isoler(null); isoleGroupe = false; }
      choisi = s; coteChoisi = (s && opts && opts.cote) || null; a.choisir(s ? s.id : null);
      if (s) { dessinerFiche(); fiche.setAttribute('data-ouverte', ''); racine.setAttribute('data-fiche', ''); }
      else { fiche.removeAttribute('data-ouverte'); racine.removeAttribute('data-fiche'); }
      indice.removeAttribute('data-vu');
      majCouches(); majLecture();
      requestAnimationFrame(() => { majMarges(); if (s && opts && opts.cadrer) a.cadrer(s.id, undefined, coteChoisi); });
      if (o.surChoix) o.surChoix(s);
    }
    // Amène une structure à l'écran, où qu'elle soit (masquée, retirée avec sa couche, ou enfouie sous d'autres).
    function montrer(s) {
      if (a.masques().includes(s.id)) a.masquer(s.id, false);
      // On se place à la couche du muscle : un muscle profond se découvre (ceux qui le recouvrent passent en fantômes),
      // un muscle de surface revient si on l'avait retiré.
      if (s.couche !== a.couche()) a.couche(s.couche);
      const iso = a.isoles(); if (iso && !iso.includes(s.id)) { a.isoler(null); isoleGroupe = false; }
      majCouches();
    }

    activerGestes(a, (touche, double) => {
      if (!touche || touche.os) { if (double) { if (anim) anim.cadrer(); else a.reinitialiser(); return; } if (choisi) choisir(null); return; }
      const s = touche.structure;
      // Double touche : le muscle est choisi (s'il ne l'était pas) puis cadré, une fois la place de la fiche connue.
      if (double) { if (!choisi || choisi.id !== s.id) choisir(s.id, { cadrer: true, cote: touche.cote }); else { coteChoisi = touche.cote; a.cadrer(s.id, undefined, coteChoisi); } return; }
      if (choisi && choisi.id === s.id) choisir(null); else choisir(s.id, { cote: touche.cote });
    });
    a.surImage = cam => { majVues(cam); if (o.surImage) o.surImage(cam); };

    modes.addEventListener('click', e => { const b = e.target.closest('button'); if (b) choisirMode(b.dataset.mode); });
    pile.addEventListener('click', e => { const b = e.target.closest('button'); if (b) choisirNiveau(b.dataset.niveau); });
    bOs.addEventListener('click', () => choisirNiveau(niveauActuel() === 'squelette' ? (sansPeau ? 'superficiels' : 'peau') : 'squelette'));
    bVoile.addEventListener('click', () => { a.fantomes(!a.fantomes()); majCouches(); });
    vues.addEventListener('click', e => { const b = e.target.closest('button'); if (b) a.vue(b.dataset.vue); });
    bRetour.addEventListener('click', () => { a.toutAfficher(); sansPeau = !avecPeau; isoleGroupe = false; majCouches(); if (anim) anim.cadrer(); else a.reinitialiser(); });
    bLecture.addEventListener('click', () => { lecture = !lecture; majLecture(); });
    retablir.addEventListener('click', () => { const k = a.couche(); a.toutAfficher(); a.couche(k); isoleGroupe = false; majCouches(); if (choisi) dessinerFiche(); });
    fiche.addEventListener('click', e => {
      const b = e.target.closest('button[data-action]'); if (!b || !choisi) return;
      const act = b.dataset.action, s = choisi;
      if (act === 'fermer') choisir(null);
      else if (act === 'centrer') a.cadrer(s.id, undefined, coteChoisi);
      else if (act === 'isoler') { const iso = a.isoles(), seul = iso && iso.length === 1 && iso[0] === s.id; a.isoler(seul ? null : [s.id]); isoleGroupe = false; if (!seul) a.cadrer(s.id, undefined, coteChoisi); majCouches(); dessinerFiche(); }
      else if (act === 'groupe') { const g = o.groupe && o.groupe(s), actif = a.isoles() && isoleGroupe; a.isoler(actif || !g ? null : g.ids); isoleGroupe = !actif && !!g; majCouches(); dessinerFiche(); }
      else if (act === 'masquer') { a.masquer(s.id); choisir(null); }
    });

    /* ----- Index des muscles ----- */
    const champ = index.querySelector('input'), liste = index.querySelector('.atlas-index-liste');
    function remplirIndex() {
      const q = sansAccent(champ.value.trim());
      const parRegion = {};
      S.forEach(s => { if (!q || sansAccent(s.nom + ' ' + (s.latin || '') + ' ' + (s.anglais || '')).includes(q)) (parRegion[s.region] = parRegion[s.region] || []).push(s); });
      const html = Object.keys(a.regions).filter(r => parRegion[r]).map(r => `<h4>${echap(a.regions[r])}</h4>` + parRegion[r].map(s => {
        const c = carte.couleurs && carte.couleurs[s.id];
        return `<button type="button" data-id="${echap(s.id)}"><i${c ? ` style="background:${echap(c)}"` : ''}></i><span>${echap(s.nom)}</span><small>couche ${s.couche}</small></button>`;
      }).join('')).join('');
      liste.innerHTML = html || '<p class="atlas-vide">Aucun muscle ne porte ce nom.</p>';
    }
    function ouvrirIndex(v) {
      if (v) { champ.value = ''; remplirIndex(); index.setAttribute('data-ouvert', ''); }
      else { index.removeAttribute('data-ouvert'); champ.blur(); }
    }
    bIndex.addEventListener('click', () => ouvrirIndex(true));
    index.querySelector('.atlas-fermer').addEventListener('click', () => ouvrirIndex(false));
    champ.addEventListener('input', remplirIndex);
    liste.addEventListener('click', e => {
      const b = e.target.closest('button[data-id]'); if (!b) return;
      const s = S[a.indice(b.dataset.id)]; ouvrirIndex(false); montrer(s); choisir(s.id, { cadrer: true });
    });

    majCouches();
    majMarges(true);
    a.reinitialiser(0);
    choisirMode(o.mode || o.modes[0].id);
    majMarges(true);
    let vu = false; try { vu = !!localStorage.getItem('anqa_atlas_indice'); } catch (e) {}
    if (!vu) { setTimeout(() => indice.setAttribute('data-vu', ''), 700); setTimeout(() => indice.removeAttribute('data-vu'), 5200); try { localStorage.setItem('anqa_atlas_indice', '1'); } catch (e) {} }
    const surTaille = () => majMarges();
    window.addEventListener('resize', surTaille);

    return {
      atlas: a, racine, etat, choisirMode, choisir, montrer, ouvrirIndex,
      couche(k) { a.couche(k); majCouches(); if (choisi && choisi.couche < a.couche()) choisir(null); },
      niveau(n) { if (n != null) choisirNiveau(n); return niveauActuel(); },
      fantomes(v) { a.fantomes(v); majCouches(); },
      niveauPeau: () => a.niveauPeau(),
      rafraichir: appliquerCarte,
      theme(clair) { o.clair = !!clair; racine.toggleAttribute('data-clair', o.clair); a.theme({ clair: o.clair, accent: o.accent || (o.clair ? '#db2777' : '#f472b6') }); appliquerCarte(); },
      animation: () => anim,
      lecture(v) { if (v != null) { lecture = !!v; majLecture(); } return lecture; },
      detruire() { window.removeEventListener('resize', surTaille); if (anim) { anim.quitter(); anim = null; } a.detruire(); racine.remove(); }
    };
  }

  /* ---------- L'aperçu d'un exercice ----------
     Le corps exécute un exercice dans un petit cadre (la fiche de l'exercice) : pas de modes, pas de fiche de muscle,
     pas de couches — la vue complète est l'atlas. On le fait tourner du doigt, de gauche à droite ; un glissement
     vertical fait défiler la page. options : { clair, accent, peau (fichier), carte ({ couleurs, muscle, tendon, os,
     peau (teinte), tendons, estompe }, ou une fonction des structures qui la rend), exercice ({ exercice: identifiant }
     ou { spec }), niveauPeau (2 : la peau de la tête, des mains et des pieds seulement), studio (l'éclairage des vidéos) } ;
     demande atlas-mouvements.js.
     Renvoie { atlas, anime, lecture(v), detruire() }. */
  function apercu(conteneur, tampon, options) {
    const o = options || {};
    const a = creer(conteneur, tampon, { clair: !!o.clair, accent: o.accent || (o.clair ? '#db2777' : '#f472b6'), peau: o.peau || null, niveauPeau: o.peau ? (o.niveauPeau != null ? o.niveauPeau : 1) : 0, studio: !!o.studio });
    const c = (typeof o.carte === 'function' ? o.carte(a.structures) : o.carte) || {};
    a.theme(themeDeCarte(c));
    a.colorer(c.couleurs || null, { tendons: c.tendons || 0 });
    a.toile.setAttribute('aria-label', 'Le mouvement en trois dimensions : glisse de gauche à droite pour tourner autour du corps');
    let anim = null, enMarche = false;
    try { if (o.exercice && window.AnqaMouvements) anim = window.AnqaMouvements.creerAnimation(a, o.exercice, { clair: !!o.clair }); } catch (e) { anim = null; }
    if (anim) { anim.rendre(0, 0); anim.cadrer(0); }
    function lecture(v) {
      if (v == null || !anim) return enMarche;
      enMarche = !!v;
      if (enMarche) anim.demarrer(); else anim.arreter();
      return enMarche;
    }
    // Tourner : un glissement surtout horizontal ; sinon le geste reste à la page (défilement).
    const toile = a.toile; toile.style.touchAction = 'pan-y'; toile.style.cursor = 'grab';
    let geste = null;
    const bas = e => { geste = { x: e.clientX, y: e.clientY, az: a.camera().az, tourne: false, id: e.pointerId }; };
    const bouge = e => {
      if (!geste || e.pointerId !== geste.id) return;
      const dx = e.clientX - geste.x, dy = e.clientY - geste.y;
      if (!geste.tourne && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) { geste.tourne = true; try { toile.setPointerCapture(e.pointerId); } catch (err) { /* capture indisponible : le geste continue tant qu'il reste sur l'image */ } }
      if (geste.tourne) a.placer({ az: geste.az - dx * 0.45 });
    };
    const fin = () => { geste = null; };
    toile.addEventListener('pointerdown', bas); toile.addEventListener('pointermove', bouge);
    toile.addEventListener('pointerup', fin); toile.addEventListener('pointercancel', fin);
    return {
      atlas: a, anime: !!anim, lecture,
      detruire() {
        toile.removeEventListener('pointerdown', bas); toile.removeEventListener('pointermove', bouge);
        toile.removeEventListener('pointerup', fin); toile.removeEventListener('pointercancel', fin);
        if (anim) { anim.quitter(); anim = null; }
        a.detruire();
      }
    };
  }

  window.AnqaAtlas = { creer, activerGestes, monter, apercu, VUES, etoffer, reponderer, eclaircirContacts, appliquerPreparation, PREPARATION_VERSION, corde, marquerCorde, themeDeCarte };
})();
