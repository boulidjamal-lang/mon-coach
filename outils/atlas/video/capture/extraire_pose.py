# Capte le mouvement d'une vidéo de référence : positions 3D des articulations (MediaPipe Pose, Apache 2.0),
# image par image. Seules les coordonnées sortent d'ici : aucune image de la vidéo n'est gardée.
#   python extraire_pose.py <video.mp4> <sortie.npz> [x0,x1 recadrage] [agrandissement]
import sys, numpy as np, cv2
import mediapipe as mp
from mediapipe.tasks.python import vision, BaseOptions

VID, SORTIE = sys.argv[1], sys.argv[2]
X0, X1 = [int(v) for v in (sys.argv[3] if len(sys.argv) > 3 else '0,99999').split(',')]
K = float(sys.argv[4]) if len(sys.argv) > 4 else 3.0
MODELE = __file__.rsplit('/', 1)[0] + '/pose_landmarker_heavy.task'

opts = vision.PoseLandmarkerOptions(base_options=BaseOptions(model_asset_path=MODELE), running_mode=vision.RunningMode.VIDEO,
                                    num_poses=1, min_pose_detection_confidence=0.3, min_tracking_confidence=0.3)
det = vision.PoseLandmarker.create_from_options(opts)
cap = cv2.VideoCapture(VID)
fps = cap.get(cv2.CAP_PROP_FPS) or 25
monde, ecran, vis, i = [], [], [], 0
apercu = []
while True:
    ok, img = cap.read()
    if not ok: break
    img = img[:, X0:min(X1, img.shape[1])]
    img = cv2.resize(img, None, fx=K, fy=K, interpolation=cv2.INTER_CUBIC)
    rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    r = det.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), int(i * 1000 / fps))
    if r.pose_world_landmarks:
        monde.append([[p.x, p.y, p.z] for p in r.pose_world_landmarks[0]])
        ecran.append([[p.x, p.y, p.z] for p in r.pose_landmarks[0]])
        vis.append([p.visibility for p in r.pose_landmarks[0]])
    else:
        monde.append([[np.nan] * 3] * 33); ecran.append([[np.nan] * 3] * 33); vis.append([0] * 33)
    if i % 12 == 0:   # contrôle : le squelette capté dessiné seul, sur fond noir (pas d'image de la référence)
        h, w = img.shape[:2]; c = np.zeros_like(img)
        if r.pose_landmarks:
            P = [(int(p.x * w), int(p.y * h)) for p in r.pose_landmarks[0]]
            for a, b in [(11, 13), (13, 15), (12, 14), (14, 16), (11, 12), (11, 23), (12, 24), (23, 24), (23, 25), (25, 27), (24, 26), (26, 28), (0, 11), (0, 12)]:
                cv2.line(c, P[a], P[b], (80, 220, 255), 4)
        apercu.append(cv2.resize(c, (w // 3, h // 3)))
    i += 1
np.savez(SORTIE, monde=np.array(monde), ecran=np.array(ecran), vis=np.array(vis), fps=fps)
cv2.imwrite(SORTIE.replace('.npz', '-squelette.png'), np.hstack(apercu[:12]))
print(i, 'images,', int(np.isfinite(np.array(monde)[:, 0, 0]).sum()), 'avec une pose')
