// Programas que copian por su cuenta (Claude Code, tmux, vim): por SSH no llegan
// al portapapeles de Windows y mandan el texto al terminal con la orden OSC 52:
//   ESC ] 52 ; destino ; texto en base64   y acaba en BEL o en ESC \
// Aquí se saca de la salida antes de pintarla, aunque llegue partida en trozos.
// Solo se copia: preguntar por el portapapeles («?») nunca se contesta.

const START = "\x1b]52;";
/** Base64 de un mega de texto, más o menos. Lo que pase de ahí no se copia. */
export const MAX_COPY = 1_400_000;

export class ClipReader {
  /** Orden a medias, o un final de trozo que puede ser su principio. */
  private held = "";
  /** La orden de ahora es demasiado larga: se tira hasta su final. */
  private skipping = false;

  /** Quita de la salida las órdenes de copiar y devuelve también sus textos. */
  feed(chunk: string): { text: string; copies: string[] } {
    let rest = this.held + chunk;
    this.held = "";
    let text = "";
    const copies: string[] = [];
    for (;;) {
      if (!this.skipping) {
        const at = rest.indexOf(START);
        if (at < 0) {
          const keep = startLength(rest);
          this.held = rest.slice(rest.length - keep);
          return { text: text + rest.slice(0, rest.length - keep), copies };
        }
        text += rest.slice(0, at);
        rest = rest.slice(at);
      }
      const from = this.skipping ? 0 : START.length;
      // Acaba en el primer carácter de control, sea el suyo o no: una orden sin
      // cerrar no puede tragarse el resto de la sesión.
      const len = rest.slice(from).search(/[\x00-\x1f\x7f]/);
      const end = len < 0 ? -1 : from + len;
      if (end < 0 || (rest[end] === "\x1b" && end === rest.length - 1)) {
        if (this.skipping || rest.length > MAX_COPY) {
          this.skipping = true;
          this.held = end < 0 ? "" : "\x1b";
        } else this.held = rest;
        return { text, copies };
      }
      const closed = rest[end] === "\x07" ? 1 : rest.startsWith("\x1b\\", end) ? 2 : 0;
      if (closed && !this.skipping && end <= MAX_COPY) {
        const copy = decode(rest.slice(from, end));
        if (copy) copies.push(copy);
      }
      this.skipping = false;
      rest = rest.slice(end + closed);
    }
  }

  /** La sesión se ha cortado: lo que quedara a medias ya no llega. */
  reset() {
    this.held = "";
    this.skipping = false;
  }
}

/** Cuánto del final puede ser el principio de una orden. */
function startLength(s: string): number {
  for (let n = Math.min(START.length - 1, s.length); n > 0; n--) if (START.startsWith(s.slice(-n))) return n;
  return 0;
}

function decode(body: string): string {
  const m = /^[a-z0-7]*;([A-Za-z0-9+/]+={0,2})$/.exec(body);
  if (!m) return "";
  try {
    const bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\0/g, "");
  } catch {
    return "";
  }
}
