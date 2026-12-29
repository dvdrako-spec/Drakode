// 2.9: la letra de la terminal, la misma que --font-mono en styles.css. Se pide
// al arrancar: si la primera terminal se abre sin ella, mide mal las columnas.
export const MONO = '"Atkinson Hyperlegible Mono Variable", "Cascadia Mono", Consolas, monospace';
document.fonts?.load(`15px ${MONO}`).catch(() => {});
