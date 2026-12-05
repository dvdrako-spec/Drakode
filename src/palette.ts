// 1.6: búsqueda global (Ctrl+K): pestañas abiertas y árbol de conexiones.
export async function openPalette() {
  (await import("./quickopen")).quickOpen(true);
}
