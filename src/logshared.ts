// Estado y utilidades del visor de registros que comparten sus piezas:
// perfiles (Buscar fallos), marcadores y el número que se sigue en todos los logs.
import { api, Profile } from "./api";

// ----- número o extensión que se sigue en todos los logs abiertos -----

let followTerm = "";
let followRe: RegExp | null = null;

export function follow(): { term: string; re: RegExp | null } {
  return { term: followTerm, re: followRe };
}

export function setFollowState(term: string) {
  followTerm = term;
  followRe = term ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g") : null;
}

// ----- marcadores (se guardan por archivo) -----

export interface Bookmark { n: number; note: string; text: string }
let bookmarksStore: Record<string, Bookmark[]> | null = null;
export async function loadBookmarks(): Promise<Record<string, Bookmark[]>> {
  if (!bookmarksStore) bookmarksStore = (await api.loadStore<Record<string, Bookmark[]>>("bookmarks").catch(() => null)) || {};
  return bookmarksStore;
}
export function storeBookmarks(key: string, list: Bookmark[]) {
  if (!bookmarksStore) return;
  if (list.length) bookmarksStore[key] = list;
  else delete bookmarksStore[key];
  api.saveStore("bookmarks", bookmarksStore).catch(() => {});
}

// ----- perfiles -----

let profilesCache: Profile[] | null = null;
export async function loadProfiles(force = false): Promise<Profile[]> {
  if (!profilesCache || force) profilesCache = await api.profilesLoad();
  return profilesCache;
}
export function invalidateProfiles() {
  profilesCache = null;
}

export function globToRe(glob: string): RegExp {
  const g = glob.replace(/\\/g, "/");
  const body = g.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  const anchored = g.startsWith("/") || g.startsWith("*") || /^[a-z]:/i.test(g) ? `^${body}$` : `(^|/)${body}$`;
  return new RegExp(anchored, "i");
}

export function detectProfile(profiles: Profile[], path: string, connKind?: string): { profile: Profile | null; reason: string } {
  const p = path.replace(/\\/g, "/");
  const byPath = (pr: Profile) => pr.rules.paths.some((g) => globToRe(g).test(p));
  const byKind = (pr: Profile) => !!connKind && pr.rules.connKinds.includes(connKind);
  // 1) ruta y tipo de equipo; 2) ruta en perfiles sin tipo; 3) tipo de equipo; 4) genérico
  let m = profiles.find((pr) => byPath(pr) && byKind(pr));
  if (m) return { profile: m, reason: "detectado por la ruta y el tipo de equipo" };
  m = profiles.find((pr) => byPath(pr) && pr.rules.connKinds.length === 0 && pr.id !== "generic");
  if (m) return { profile: m, reason: "detectado por la ruta" };
  m = profiles.find((pr) => byPath(pr) && pr.rules.connKinds.length > 0 && (!connKind || connKind === "generic"));
  if (m) return { profile: m, reason: "detectado por la ruta (confírmalo)" };
  m = profiles.find((pr) => byKind(pr) && pr.groups.length > 0);
  if (m) return { profile: m, reason: "por el tipo de equipo" };
  m = profiles.find((pr) => pr.id === "generic") || profiles[0] || null;
  return { profile: m, reason: "perfil por defecto" };
}

export function levelOf(text: string): "err" | "warn" | "" {
  if (/\b(error|err|crit|critical|fatal|alert|emerg)\b/i.test(text)) return "err";
  if (/\b(warn|warning)\b/i.test(text)) return "warn";
  return "";
}
