// 2.5: lo que se ve en cada sesión, en pequeño: para la vista general y Ctrl+Tab.
import { api } from "./api";
import type { Tab } from "./tabs";
import { h } from "./util";

/** Lo último que se vio de cada web: las que no están delante no se pueden retratar. */
const webShots = new WeakMap<Tab, string>();

/** Reduce una imagen (data:) para no guardar la original entera. */
export function shrink(src: string, width: number): Promise<string> {
  return new Promise((done) => {
    const img = new Image();
    img.onerror = () => done("");
    img.onload = () => {
      if (img.naturalWidth <= width) return done(src);
      const c = document.createElement("canvas");
      c.width = width;
      c.height = Math.round((width * img.naturalHeight) / img.naturalWidth);
      const g = c.getContext("2d");
      if (!g) return done(src);
      g.imageSmoothingQuality = "high";
      g.drawImage(img, 0, 0, c.width, c.height);
      done(c.toDataURL("image/jpeg", 0.85));
    };
    img.src = src;
  });
}

/** Retrata la web que está delante. No espera más de `ms`. */
export async function shootWeb(t: Tab | null, ms = 1200) {
  const label = (t as { label?: string } | null)?.label;
  if (!t || !label || t.connKindOf() !== "web" || !t.live()) return;
  const shot = api.sessionCapture(label, null).then(async (png) => {
    const small = png ? await shrink(`data:image/png;base64,${png}`, 960) : "";
    if (small) webShots.set(t, small);
  }).catch(() => {});
  await Promise.race([shot, new Promise((r) => setTimeout(r, ms))]);
}

/** Pinta en `box` la miniatura de la pestaña (o su nombre, si no tiene). */
export function paintShot(box: HTMLElement, t: Tab) {
  const png = webShots.get(t);
  const img = !!png || t.connKindOf() === "rdp";
  box.classList.toggle("img", img);
  box.replaceChildren((png ? h("img", { src: png, alt: "", draggable: false }) : t.preview()) || h("span.th-none", null, t.live() ? "" : "Sin imagen"));
}
