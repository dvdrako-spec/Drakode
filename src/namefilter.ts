// Filtro por nombre del panel de archivos.

export const hasWildcards = (q: string) => /[*?]/.test(q);

/** Sin comodines, parte del nombre. Con `*` (lo que sea) o `?` (un carácter), el nombre entero. No distingue mayúsculas. */
export function nameFilter(q: string): (name: string) => boolean {
  const low = q.toLowerCase();
  if (!hasWildcards(low)) return (name) => name.toLowerCase().includes(low);
  const body = low.replace(/[\\^$.+()[\]{}|/]/g, "\\$&").replace(/\*+/g, ".*").replace(/\?/g, ".");
  const re = new RegExp(`^${body}$`, "su");
  return (name) => re.test(name.toLowerCase());
}
