/** Parte una ruta en sus carpetas: lo que se enseña y la ruta entera de cada una. */
export function migas(path: string): [label: string, path: string][] {
  if (!path) return [];
  // Unidad de Windows, equipo de red o raíz de un servidor.
  const root = /^[A-Za-z]:[\\/]?|^\\\\[^\\/]+[\\/][^\\/]+[\\/]?|^\//.exec(path)?.[0] ?? "";
  const win = /^[A-Za-z]:|^\\\\/.test(root);
  const sep = win ? "\\" : "/";
  const out: [string, string][] = [];
  let acc = "";
  if (root) {
    const bare = root.length > 1 ? root.replace(/[\\/]$/, "") : root;
    acc = bare === "/" ? "/" : bare + sep;
    out.push([bare, acc]);
  }
  for (const part of path.slice(root.length).split(win ? /[\\/]/ : "/").filter(Boolean)) {
    acc += (acc && !acc.endsWith(sep) ? sep : "") + part;
    out.push([part, acc]);
  }
  return out;
}

const STAMP = /^(\[?(?:\d{4}[-/]\d{2}[-/]\d{2}[T ]|[A-Z][a-z]{2} [ \d]\d ))(\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\]?)(?=\s|$)/;
/** Dónde acaban el día y la hora al empezar una línea de un registro (0 si no hay). */
export function stampOf(line: string): [day: number, time: number] {
  const m = STAMP.exec(line.slice(0, 60));
  return m ? [m[1].length, m[0].length] : [0, 0];
}
