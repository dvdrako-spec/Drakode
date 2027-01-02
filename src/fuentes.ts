// La letra de la terminal, la misma que --letra-mono en tokens.css. Se piden los
// dos pesos al arrancar: si la primera terminal se abre sin ella, mide mal las columnas.
export const MONO = '"Cascadia Mono", Consolas, monospace';
for (const w of [400, 600]) document.fonts?.load(`${w} 15px ${MONO}`).catch(() => {});
