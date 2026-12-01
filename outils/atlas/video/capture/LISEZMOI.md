# Vidéos d'exercice par capture de mouvement

1. `extraire_pose.py` : lit une vidéo de référence et en sort, image par image, les positions 3D des articulations
   (MediaPipe Pose, Apache 2.0). Seules des coordonnées sortent : aucune image de la référence n'est gardée.
   Modèle : `pose_landmarker_heavy.task` (storage.googleapis.com/mediapipe-models/pose_landmarker/…), à poser à côté du script.
   `python extraire_pose.py <video.mp4> <capture.npz> <x0,x1 recadrage> <agrandissement>`
2. `scene_mh.py` : corps MakeHuman (CC0) et son squelette, posé image par image sur le mouvement capté, rendu dans
   Blender (module `bpy`, Cycles), fond transparent avec ombre au sol.
   `python scene_mh.py -- <base MakeHuman> <outils (mh.py)> <capture.npz> <sortie> <0-146>`
   Réglages : `FIXE=bras` (segments immobiles dans l'exercice, direction médiane), `SYM=auto` (bras le mieux vu, en
   miroir, pour un exercice des deux bras ensemble), `CHARNIERE=1` (coude en charnière), `FLEXION_POIGNET=1` (flexion
   lue sur la hauteur du poignet), `VUE=face|trois-quarts|profil`, `FORMAT=720,960`, `ECH=24`.

Essai du 1er décembre 2026 : curl aux haltères, 147 images en 25 minutes sur 4 cœurs.

## Avec le corps anatomique (atlas)

`rythme.py <capture.npz> <rythme.json> [--point auto] [--max 1]` tire de la capture la progression de chaque image (0 = départ, 1 = fin du
geste) ; `RYTHME=<rythme.json> SOURCES=… node ../exporter.mjs "curl hal" 147 <sortie.bin>` pose le corps anatomique
avec les positions du moteur de l'appli et ce rythme capté, puis `../scene.py` fait le rendu comme avant.
