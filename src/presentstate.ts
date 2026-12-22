// 2.3: estado del modo Presentar que miran otras piezas (avisos, letra, webs).
// Aparte y sin dependencias para que presentar.ts se cargue solo al usarlo.
export const P = {
  on: false,
  /** Los avisos se guardan en la campana sin enseñarlos. */
  quiet: false,
  /** Avisos que se han callado. */
  muted: 0,
  /** Aumento de la letra (1 = el de cada día). */
  zoom: 1,
  /** Foco, lupa, lápiz o telón encima: las webs (navegador nativo) se apartan. */
  cover: false,
};
