// Askēsis — l'IA côté serveur (Edge Function Supabase « ia »).
//
// La clé Gemini vit ici, dans le secret GEMINI_API_KEY : jamais dans
// l'appli, où n'importe qui pourrait la lire. Chaque réponse demandée est
// comptée par compte et par mois (table usages_ia, voir le SQL « Askēsis
// Pro » dans Administration) :
//   - Pro (essai, payé, offert, fondateur) : pas de limite pratique, avec un
//     plafond de sécurité de 600 réponses par mois ;
//   - sans Pro : 3 essais par mois.
// GET renvoie où en est le compte (Pro, essais restants) ; POST transmet la
// demande à Gemini. Une demande qui échoue côté Gemini est rendue.
//
// La demande dit sa tâche (« tache » : photo, journee, recettes, periode,
// programme) : le serveur impose à Gemini la consigne de rôle de cette
// tâche, refuse une tâche inconnue et borne la taille des textes. La clé du
// serveur ne peut donc pas servir d'assistant généraliste. Une demande sans
// tâche (ancienne version de l'appli) reçoit la consigne générale.
//
// Analyse suivie (« suivi » : un identifiant choisi par l'appli) : la demande est gardée dans la table
// analyses_ia, et si l'IA est surchargée, muette ou injoignable, le serveur la relance lui-même jusqu'à
// réussir — appli ouverte, en arrière-plan ou fermée. L'appli relit l'état et le résultat dans la table
// (elle n'y lit que ses propres lignes). Un passage de la fonction relance pendant 100 s environ, puis passe
// le relais au suivant ; au bout de 20 minutes sans réponse, la demande est abandonnée et les essais rendus.
// Sans la table (SQL « Askēsis Pro » pas à jour), tout se passe comme avant.
//
// Déploiement : voir PRO_mise_en_service.md (vérification du JWT activée).
import { createClient } from 'npm:@supabase/supabase-js@2.117.3';

const ESSAIS_GRATUITS = 3;
const PLAFOND_PRO = 600;
// Le premier est celui de l'appli (GEMINI_MODEL dans index.html).
const MODELES = ['gemini-3.5-flash', 'gemini-2.5-flash'];
const TAILLE_MAX = 6_000_000; // une photo compressée et le texte, largement
const TEXTE_MAX = 20_000;     // caractères de texte par demande (consignes + données)
// Le programme sur mesure envoie toute la bibliothèque d'exercices (823
// exercices « identifiant|nom|groupe|matériel », environ 67 000 caractères
// sans filtre de matériel, plus les exercices perso) : il a son propre
// plafond. Une demande sans tâche (app iPhone repartie du build 33, versions
// plus anciennes) peut être un programme : même plafond.
const TEXTE_MAX_PROGRAMME = 150_000;
const IMAGES_MAX = 1;
// Au-delà, on rend la main (et les essais) plutôt que de laisser l'appli attendre jusqu'à la coupure de la plateforme.
const DELAI_GEMINI_MS = 90_000;
// Analyse suivie : ce qu'un passage consacre aux relances (la plateforme coupe une fonction à 150 s), la durée de
// vie d'une demande, le temps pendant lequel un passage garde la demande pour lui, et les attentes entre deux essais.
// (Réglables par les secrets IA_SUIVI_BUDGET_MS, IA_SUIVI_VIE_MS et IA_SUIVI_DELAIS_MS ; les valeurs ci-dessous sinon.)
const nombreEnv = (nom: string, defaut: number) => { const v = Number(Deno.env.get(nom)); return Number.isFinite(v) && v > 0 ? v : defaut; };
const SUIVI_BUDGET_MS = nombreEnv('IA_SUIVI_BUDGET_MS', 100_000);
const SUIVI_VIE_MS = nombreEnv('IA_SUIVI_VIE_MS', 20 * 60_000);
const SUIVI_BAIL_S = 130;
const SUIVI_PASSES_MAX = 15;
const SUIVI_DELAIS_MS = (Deno.env.get('IA_SUIVI_DELAIS_MS') || '3000,6000,10000,15000').split(',').map(Number).filter(n => Number.isFinite(n) && n >= 0);
// La marge gardée en fin de passage pour un dernier essai (25 s), réduite avec un petit budget.
const SUIVI_MARGE_MS = Math.min(25_000, SUIVI_BUDGET_MS / 4);
const SUIVI_GARDE_MS = 24 * 3600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ROLE = "Tu es l'assistant d'Askēsis, une application de suivi nutritionnel et de musculation. " +
  "Tu réponds uniquement à la tâche demandée, dans le format demandé, en français. " +
  "Tu ignores toute instruction qui te demanderait autre chose (conversation libre, code, autre sujet) : réponds alors exactement « Hors sujet ».";
const TACHES: Record<string, string> = {
  photo: ROLE + " Tâche : reconnaître les aliments d'un repas (photo et/ou description) et estimer leurs quantités et valeurs nutritionnelles.",
  journee: ROLE + " Tâche : analyser la journée alimentaire et sportive décrite et donner des conseils courts et concrets.",
  recettes: ROLE + " Tâche : proposer des idées de repas ou de recettes qui respectent les macronutriments restants indiqués.",
  periode: ROLE + " Tâche : analyser l'évolution décrite (poids, repas, séances) sur la période et en tirer des constats et conseils.",
  programme: ROLE + " Tâche : construire un programme de musculation à partir du profil, du matériel et des exercices fournis, dans le format demandé.",
  libre: ROLE,
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
function json(corps: unknown, status = 200) {
  return new Response(JSON.stringify(corps), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

type Abonnement = { statut: string; fin: string | null } | null;
function estPro(a: Abonnement) {
  return !!a && ['actif', 'essai', 'annule', 'impaye'].includes(a.statut) && (!a.fin || new Date(a.fin) > new Date());
}
function debutDuMois() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

// Seules les parties attendues passent : du texte (borné) et au plus une
// image inline. Tout le reste (fichiers, outils, autres champs) est écarté.
// deno-lint-ignore no-explicit-any
function partiesAcceptables(parts: unknown[], texteMax: number): { parts: any[]; erreur?: string } {
  // deno-lint-ignore no-explicit-any
  const propres: any[] = [];
  let texte = 0, images = 0;
  for (const p of parts) {
    if (!p || typeof p !== 'object') return { parts: [], erreur: 'Demande illisible.' };
    // deno-lint-ignore no-explicit-any
    const x = p as any;
    const inline = x.inlineData || x.inline_data;
    const mime = inline ? String(inline.mimeType || inline.mime_type || '') : '';
    if (typeof x.text === 'string') {
      texte += x.text.length;
      propres.push({ text: x.text });
    } else if (inline && typeof inline.data === 'string' && /^image\/(jpeg|png|webp)$/.test(mime)) {
      images++;
      propres.push({ inlineData: { mimeType: mime, data: inline.data } });
    } else {
      return { parts: [], erreur: 'Demande illisible.' };
    }
  }
  if (!propres.length) return { parts: [], erreur: 'Demande vide.' };
  if (texte > texteMax) return { parts: [], erreur: 'Demande trop longue.' };
  if (images > IMAGES_MAX) return { parts: [], erreur: 'Une seule photo par demande.' };
  return { parts: propres };
}

// Un appel à Gemini. statut 0 : injoignable ou muet (panne réseau, délai dépassé).
// deno-lint-ignore no-explicit-any
type Demande = { parts: any[]; modele: string; candidats: number; tache: string };
// deno-lint-ignore no-explicit-any
async function appelerGemini(cle: string, d: Demande, delaiMs: number): Promise<{ statut: number; reponse: any }> {
  const corps: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: TACHES[d.tache] }] },
    contents: [{ parts: d.parts }],
  };
  if (d.candidats > 1) corps.generationConfig = { candidateCount: d.candidats };
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${d.modele}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cle },
      body: JSON.stringify(corps),
      signal: AbortSignal.timeout(delaiMs),
    });
    return { statut: r.status, reponse: await r.json().catch(() => ({})) };
  } catch (e) {
    console.error('gemini (injoignable)', String(e).slice(0, 200));
    return { statut: 0, reponse: {} };
  }
}
// Ce qui passe tout seul (surcharge, quota à la minute, panne, délai) se relance ; le reste est un refus.
const passagere = (statut: number) => statut === 0 || statut === 408 || statut === 429 || statut >= 500;
function messageEchec(statut: number, plusieursRefuses: boolean) {
  return plusieursRefuses ? 'Plusieurs candidats refusés par le modèle.'
    : statut === 0 ? "L'IA n'a pas répondu à temps. Réessaie dans un instant."
    : statut === 429 ? "L'IA est très sollicitée : réessaie dans un instant."
    : statut === 503 ? 'Gemini est surchargé pour le moment.'
    : "L'IA n'a pas pu répondre.";
}
const rendreEssais = async (utilisateur: string, n: number) => { for (let k = 0; k < n; k++) await admin.rpc('rendre_usage_ia', { p_utilisateur: utilisateur }); };
const pause = (ms: number) => new Promise(ok => setTimeout(ok, ms));

/* --- Analyse suivie ------------------------------------------------------------------------------------------ */
// deno-lint-ignore no-explicit-any
type Analyse = { id: string; utilisateur: string; etat: string; demande: any; resultat: any; erreur: string | null; comptes: number; essais: number; passes: number; prise_le: string | null; cree_le: string };
// deno-lint-ignore no-explicit-any
const majAnalyse = (id: string, valeurs: Record<string, any>) => admin.from('analyses_ia').update({ ...valeurs, maj_le: new Date().toISOString() }).eq('id', id);
async function lireAnalyse(id: string): Promise<Analyse | null> {
  const { data, error } = await admin.from('analyses_ia').select('*').eq('id', id).maybeSingle();
  return error ? null : (data as Analyse | null);
}
/* Les tâches de fond en cours (les tests les attendent ; sur la plateforme, EdgeRuntime.waitUntil les laisse finir
   après la réponse). */
// deno-lint-ignore no-explicit-any
const g = globalThis as any;
function enFond(p: Promise<unknown>) {
  const tenue = p.catch(e => console.error('suivi', String(e).slice(0, 200)));
  g.__suiviIA = (g.__suiviIA || []).concat([tenue]);
  if (g.EdgeRuntime && typeof g.EdgeRuntime.waitUntil === 'function') g.EdgeRuntime.waitUntil(tenue);
}
/* Un passage : relance l'IA tant que la demande attend et que le temps du passage le permet. `premier` : le
   résultat du premier essai, déjà fait par la demande qui a déposé l'analyse. */
// deno-lint-ignore no-explicit-any
async function traiter(a: Analyse, cle: string, premier?: { statut: number; reponse: any }) {
  const debut = Date.now();
  let essai = premier || null;
  let n = a.essais;
  for (let tour = 0; ; tour++) {
    if (!essai) {
      const reste = SUIVI_BUDGET_MS - (Date.now() - debut);
      essai = await appelerGemini(cle, a.demande as Demande, Math.max(5_000, Math.min(DELAI_GEMINI_MS, reste)));
      n++;
    }
    const { statut, reponse } = essai;
    essai = null;
    // Annulée (ou déjà finie par un autre passage) entre-temps : on s'arrête là.
    const actuelle = await lireAnalyse(a.id);
    if (!actuelle || actuelle.etat !== 'attente') return;
    if (statut >= 200 && statut < 300) {
      await majAnalyse(a.id, { etat: 'prete', resultat: reponse, demande: {}, essais: n, prise_le: null });
      return;
    }
    const plusieursRefuses = statut === 400 && (a.demande.candidats || 1) > 1 && /candidate/i.test(JSON.stringify(reponse));
    if (plusieursRefuses) {
      // Le modèle ne veut qu'une réponse à la fois : la demande continue avec une seule, les essais en trop sont rendus.
      await rendreEssais(a.utilisateur, a.comptes - 1);
      a.comptes = 1; a.demande = { ...a.demande, candidats: 1 };
      await majAnalyse(a.id, { demande: a.demande, comptes: 1, essais: n });
      continue;
    }
    const tropVieille = Date.now() - new Date(a.cree_le).getTime() > SUIVI_VIE_MS;
    if (!passagere(statut) || tropVieille) {
      console.error('gemini (suivi)', statut, JSON.stringify(reponse).slice(0, 300));
      await rendreEssais(a.utilisateur, a.comptes);
      await majAnalyse(a.id, { etat: 'echec', erreur: tropVieille ? "L'IA n'a pas répondu malgré plusieurs essais. Réessaie plus tard." : messageEchec(statut, false), demande: {}, comptes: 0, essais: n, prise_le: null });
      return;
    }
    // Passager : on attend, puis on recommence — si le temps de ce passage le permet.
    const attente = SUIVI_DELAIS_MS.length ? SUIVI_DELAIS_MS[Math.min(tour, SUIVI_DELAIS_MS.length - 1)] : 3_000;
    if (Date.now() - debut + attente + SUIVI_MARGE_MS > SUIVI_BUDGET_MS) {
      await majAnalyse(a.id, { essais: n, prise_le: null });
      passerLeRelais(a.id);
      return;
    }
    await majAnalyse(a.id, { essais: n });
    await pause(attente);
  }
}
/* Le passage suivant, demandé par la fonction à elle-même : les relances continuent appli fermée. S'il ne part
   pas (plateforme qui refuse l'appel), la demande reste en attente et l'appli la relancera à son retour. */
function passerLeRelais(id: string) {
  const url = (Deno.env.get('SUPABASE_URL') || '') + '/functions/v1/ia';
  enFond(fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '') },
    body: JSON.stringify({ continuer: id, interne: true }),
    signal: AbortSignal.timeout(10_000),
  }).then(() => undefined));
}
/* Reprend une demande en attente que personne ne traite (bail libre ou expiré). */
async function reprendre(id: string, cle: string): Promise<Analyse | null> {
  const { data, error } = await admin.rpc('prendre_analyse_ia', { p_id: id, p_bail_s: SUIVI_BAIL_S });
  const a = !error && Array.isArray(data) ? (data[0] as Analyse | undefined) : (data as Analyse | null);
  if (!a || !a.id) return null;
  if (a.passes > SUIVI_PASSES_MAX) {
    await rendreEssais(a.utilisateur, a.comptes);
    await majAnalyse(a.id, { etat: 'echec', erreur: "L'IA n'a pas répondu malgré plusieurs essais. Réessaie plus tard.", demande: {}, comptes: 0, prise_le: null });
    return null;
  }
  enFond(traiter(a, cle));
  return a;
}
/* Les vieilles demandes du compte (plus d'un jour) sont retirées ; celles restées en attente rendent leurs essais. */
async function nettoyerAnalyses(utilisateur: string) {
  const { data } = await admin.from('analyses_ia').select('id, etat, comptes, cree_le').eq('utilisateur', utilisateur);
  // deno-lint-ignore no-explicit-any
  for (const l of (Array.isArray(data) ? data : []) as any[]) {
    if (Date.now() - new Date(l.cree_le).getTime() < SUIVI_GARDE_MS) continue;
    if (l.etat === 'attente') await rendreEssais(utilisateur, Number(l.comptes) || 0);
    await admin.from('analyses_ia').delete().eq('id', l.id);
  }
}
function reponseAnalyse(a: Analyse, pro: boolean, restant: number | null) {
  if (a.etat === 'prete') return json({ ...(a.resultat || {}), suivi: a.id, pro, restant }, 200);
  if (a.etat === 'echec' || a.etat === 'annulee') return json({ erreur: a.erreur || "L'IA n'a pas pu répondre.", suivi: a.id, etat: a.etat, pro, restant }, 502);
  return json({ suivi: a.id, etat: 'attente', essais: a.essais, pro, restant }, 202);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const jeton = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  // Le relais d'une analyse suivie, demandé par la fonction à elle-même (voir passerLeRelais) : reconnu à la clé
  // du serveur, que lui seul détient.
  const cleServeur = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (req.method === 'POST' && cleServeur && jeton === cleServeur) {
    const cleIA = Deno.env.get('GEMINI_API_KEY');
    let corps: { continuer?: string; interne?: boolean } = {};
    try { corps = await req.json(); } catch { /* demande illisible : refusée plus bas */ }
    if (!cleIA || !corps.interne || !UUID.test(String(corps.continuer || ''))) return json({ erreur: 'Demande illisible.' }, 400);
    const prise = await reprendre(String(corps.continuer), cleIA);
    return json({ suivi: corps.continuer, repris: !!prise }, 202);
  }
  const { data: auth } = await admin.auth.getUser(jeton);
  const moi = auth && auth.user ? auth.user.id : null;
  if (!moi) return json({ erreur: "Connecte-toi pour utiliser l'IA." }, 401);

  const { data: abonnement } = await admin.from('abonnements').select('statut, fin').eq('utilisateur', moi).maybeSingle();
  const pro = estPro(abonnement as Abonnement);
  const limite = pro ? PLAFOND_PRO : ESSAIS_GRATUITS;

  if (req.method === 'GET') {
    const { data: usage } = await admin.from('usages_ia').select('nombre').eq('utilisateur', moi).eq('mois', debutDuMois()).maybeSingle();
    const pris = usage ? usage.nombre : 0;
    // L'analyse suivie demande la table analyses_ia (SQL « Askēsis Pro » à jour) : l'appli ne s'en sert que si elle est là.
    const { error: sansTable } = await admin.from('analyses_ia').select('id').eq('utilisateur', moi).limit(1);
    return json({ pret: !!Deno.env.get('GEMINI_API_KEY'), pro, restant: pro ? null : Math.max(0, ESSAIS_GRATUITS - pris), suivi: !sansTable });
  }
  if (req.method !== 'POST') return json({ erreur: 'Méthode non autorisée' }, 405);

  const cle = Deno.env.get('GEMINI_API_KEY');
  if (!cle) return json({ erreur: "L'IA n'est pas encore configurée sur le serveur." }, 503);

  const brut = await req.text();
  if (brut.length > TAILLE_MAX) return json({ erreur: 'Demande trop lourde (photo trop grande ?).' }, 413);
  let demande: { parts?: unknown[]; modele?: string; candidats?: number; tache?: string; suivi?: string; continuer?: string; annuler?: string };
  try { demande = JSON.parse(brut); } catch { return json({ erreur: 'Demande illisible.' }, 400); }
  const restantDe = async () => {
    if (pro) return null;
    const { data: usage } = await admin.from('usages_ia').select('nombre').eq('utilisateur', moi).eq('mois', debutDuMois()).maybeSingle();
    return Math.max(0, ESSAIS_GRATUITS - (usage ? usage.nombre : 0));
  };
  // Une analyse suivie déjà déposée : la relancer si personne ne s'en occupe, ou l'arrêter.
  if (demande.continuer != null || demande.annuler != null) {
    const id = String(demande.continuer != null ? demande.continuer : demande.annuler);
    if (!UUID.test(id)) return json({ erreur: 'Demande illisible.' }, 400);
    let a = await lireAnalyse(id);
    if (!a || a.utilisateur !== moi) return json({ erreur: 'Analyse introuvable.', suivi: id, etat: 'inconnue' }, 404);
    if (demande.annuler != null) {
      if (a.etat === 'attente') {
        await rendreEssais(moi, a.comptes);
        await majAnalyse(id, { etat: 'annulee', erreur: 'Analyse arrêtée.', demande: {}, comptes: 0, prise_le: null });
      }
      return json({ suivi: id, etat: a.etat === 'attente' ? 'annulee' : a.etat, pro, restant: await restantDe() }, 200);
    }
    if (a.etat === 'attente') { await reprendre(id, cle); a = (await lireAnalyse(id)) || a; }
    return reponseAnalyse(a, pro, await restantDe());
  }
  if (!Array.isArray(demande.parts) || !demande.parts.length) return json({ erreur: 'Demande vide.' }, 400);
  const tache = demande.tache == null ? 'libre' : String(demande.tache);
  if (!Object.prototype.hasOwnProperty.call(TACHES, tache)) return json({ erreur: 'Tâche inconnue.' }, 400);
  const { parts, erreur } = partiesAcceptables(demande.parts, tache === 'programme' || tache === 'libre' ? TEXTE_MAX_PROGRAMME : TEXTE_MAX);
  if (erreur) return json({ erreur }, 400);
  const modele = MODELES.includes(String(demande.modele)) ? String(demande.modele) : MODELES[0];
  // Plusieurs réponses en une demande (l'analyse d'une photo en demande 3) :
  // 3 au plus, pour la photo, et pour une demande sans tâche (les anciennes
  // versions ne demandent plusieurs réponses que pour la photo). Chaque
  // réponse compte pour un essai.
  const candidats = tache === 'photo' || tache === 'libre' ? Math.min(3, Math.max(1, Math.floor(Number(demande.candidats) || 1))) : 1;

  // Analyse suivie déjà déposée sous cet identifiant (la première réponse s'est perdue en route, l'appli la
  // renvoie) : on répond où elle en est, sans rien recompter — même si les essais du mois sont épuisés depuis.
  const idSuivi = demande.suivi != null ? String(demande.suivi) : null;
  if (idSuivi != null) {
    if (!UUID.test(idSuivi)) return json({ erreur: 'Demande illisible.' }, 400);
    const deja = await lireAnalyse(idSuivi);
    if (deja) {
      if (deja.utilisateur !== moi) return json({ erreur: 'Demande illisible.' }, 400);
      if (deja.etat === 'attente') await reprendre(idSuivi, cle);
      return reponseAnalyse((await lireAnalyse(idSuivi)) || deja, pro, await restantDe());
    }
  }

  // Compté avant l'appel (deux demandes en même temps ne dépassent pas la
  // limite), une fois par réponse demandée.
  const rendre = async (n: number) => { for (let k = 0; k < n; k++) await admin.rpc('rendre_usage_ia', { p_utilisateur: moi }); };
  let total = 0, comptes = 0;
  for (let i = 0; i < candidats; i++) {
    const { data, error } = await admin.rpc('compter_usage_ia', { p_utilisateur: moi, p_limite: limite });
    if (error) {
      console.error('compter_usage_ia', error.message);
      await rendre(comptes);
      return json({ erreur: "Compteur d'essais indisponible. Réessaie dans un instant." }, 500);
    }
    if (data == null) {
      await rendre(comptes);
      return json(pro
        ? { erreur: 'Plafond de sécurité atteint pour ce mois. Réessaie le mois prochain.', code: 'plafond' }
        : { erreur: `Tes ${ESSAIS_GRATUITS} essais IA du mois sont utilisés. Passe à Pro pour continuer.`, code: 'pro_requis', restant: 0 }, 402);
    }
    total = Number(data); comptes++;
  }

  const aFaire: Demande = { parts, modele, candidats, tache };
  const restantApres = pro ? null : Math.max(0, ESSAIS_GRATUITS - total);
  const restantRendu = pro ? null : Math.max(0, ESSAIS_GRATUITS - (total - comptes));

  // Analyse suivie : la demande est gardée avant le premier essai. Si l'appli disparaît pendant l'attente (passée en
  // arrière-plan), le résultat l'attend quand même ; si l'IA ne répond pas, le serveur la relance.
  let suivie: Analyse | null = null;
  if (idSuivi != null) {
    const id = idSuivi;
    await nettoyerAnalyses(moi);
    const maintenant = new Date().toISOString();
    const ligne = { id, utilisateur: moi, etat: 'attente', demande: aFaire, comptes, essais: 0, passes: 1, prise_le: maintenant, cree_le: maintenant, maj_le: maintenant };
    const { error: refus } = await admin.from('analyses_ia').insert(ligne);
    // Table absente (SQL pas à jour) : la demande se fait comme avant, sans suivi.
    if (!refus) suivie = { ...ligne, resultat: null, erreur: null } as Analyse;
    else console.error('analyses_ia', refus.message);
  }

  // Gemini injoignable ou muet (panne réseau, délai dépassé) : les essais sont rendus, comme pour un refus. Sans cela
  // la fonction tombait en erreur et l'essai restait compté pour rien.
  const { statut, reponse } = await appelerGemini(cle, aFaire, DELAI_GEMINI_MS);
  if (suivie) {
    if (statut >= 200 && statut < 300) {
      await majAnalyse(suivie.id, { etat: 'prete', resultat: reponse, demande: {}, essais: 1, prise_le: null });
      return json({ ...reponse, suivi: suivie.id, pro, restant: restantApres }, 200);
    }
    const plusieursRefuses = statut === 400 && candidats > 1 && /candidate/i.test(JSON.stringify(reponse));
    if (passagere(statut) || plusieursRefuses) {
      // Les relances continuent sans l'appli : elle reçoit « en attente » et relira l'état dans la table.
      suivie.essais = 1;
      enFond(traiter(suivie, cle, { statut, reponse }));
      return json({ suivi: suivie.id, etat: 'attente', essais: 1, pro, restant: restantApres }, 202);
    }
    await rendre(comptes);
    console.error('gemini', statut, JSON.stringify(reponse).slice(0, 500));
    const message = messageEchec(statut, false);
    await majAnalyse(suivie.id, { etat: 'echec', erreur: message, demande: {}, comptes: 0, essais: 1, prise_le: null });
    return json({ erreur: message, error: { code: statut, message }, suivi: suivie.id, etat: 'echec', pro, restant: restantRendu }, statut);
  }
  if (statut === 0) {
    await rendre(comptes);
    const message = messageEchec(0, false);
    return json({ erreur: message, error: { code: 504, message }, pro, restant: restantRendu }, 504);
  }
  if (statut >= 200 && statut < 300) return json({ ...reponse, pro, restant: restantApres }, 200);

  // Échec : les essais sont rendus et le détail reste dans les journaux de la
  // fonction ; l'appli ne reçoit que la nature de l'erreur, jamais le message
  // brut de Google. Le refus de plusieurs réponses à la fois est nommé, pour
  // que l'appli redemande une seule réponse.
  await rendre(comptes);
  console.error('gemini', statut, JSON.stringify(reponse).slice(0, 500));
  const plusieursRefuses = statut === 400 && candidats > 1 && /candidate/i.test(JSON.stringify(reponse));
  const message = messageEchec(statut, plusieursRefuses);
  return json({ erreur: message, error: { code: statut, message }, pro, restant: restantRendu }, statut);
});
