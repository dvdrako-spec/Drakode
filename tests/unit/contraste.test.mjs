// Contraste de tokens.css en los dos temas, y los colores de la terminal y de los clientes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CLIENT_COLORS, clientTone, contrast, inkOn, modernTone, toneFor } from "../../src/clientcolor.ts";
import { palette } from "../../src/termcolor.ts";

const css = (await readFile(new URL("../../src/tokens.css", import.meta.url), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
const vars = (sel) => Object.fromEntries(css.split("}").filter((b) => b.split("{")[0].trim() === sel).flatMap((b) => [...b.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()])));
const base = vars(":root");
const themes = { oscuro: { ...base, ...vars(":root.dark") }, claro: { ...base, ...vars(":root:not(.dark)") } };
const CLI = ["petroleo", "ocre", "ciruela", "teja", "oliva", "acero", "violeta", "pizarra"];
const TERM = ["texto", "orden", "apagado", "rojo", "verde", "amarillo", "azul", "cian", "violeta", "naranja"];
const mix = (ink, bg, k) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(ink.slice(i, i + 2), 16) * k + parseInt(bg.slice(i, i + 2), 16) * (1 - k)).toString(16).padStart(2, "0")).join("");

for (const [name, v] of Object.entries(themes)) {
  const need = (ink, bg, min, what) => {
    const r = contrast(ink, bg);
    assert.ok(r >= min, `${name}: ${what} ${ink} sobre ${bg} da ${r.toFixed(2)}, hace falta ${min}`);
  };
  test(`textos y estados (${name})`, () => {
    for (const bg of ["marco", "plano", "sesion", "flota", "campo"]) for (const ink of ["texto", "texto-2", "texto-3", "bien", "mal", "aviso", "enlace"]) need(v[ink], v[bg], ink === "bien" && bg === "marco" ? 3 : 4.5, `${ink}/${bg}`); // en el marco, «bien» es solo el punto
    for (const bg of ["encima", "elegido", "elegido-quieto", "pestana"]) for (const ink of ["texto", "texto-2"]) need(v[ink], v[bg], 4.5, `${ink}/${bg}`);
    need(v["sobre-accion"], v.accion, 4.5, "botón principal");
    need(v["sobre-accion"], v["accion-encima"], 4.5, "botón principal encima");
    need(v.aviso, v["aviso-fondo"], 4.5, "aviso");
    need(v.foco, v.sesion, 3, "foco");
    for (const bg of ["cab-fondo", "cab-encima", "cab-activo", "cab-campo"]) for (const ink of ["cab-texto", "cab-texto-2"]) need(v[ink], v[bg], 4.5, `${ink}/${bg}`);
  });
  test(`terminal (${name})`, () => {
    for (const t of TERM) need(v[`term-${t}`], v.sesion, 4.5, t);
    need(v["sobre-hallado"], v["term-hallado-actual"], 4.5, "búsqueda");
    const p = palette(name === "oscuro");
    const hex = (rgb) => "#" + rgb.split(";").map((n) => Number(n).toString(16).padStart(2, "0")).join("");
    const used = { title: "azul", label: "azul", ip: "cian", opt: "cian", num: "cian", path: "violeta", str: "naranja", vars: "naranja", error: "rojo", sudo: "rojo", command: "amarillo", op: "amarillo", cmd: "orden", value: "orden", prompt: "apagado", dots: "apagado", ok: "verde", warn: "amarillo" };
    for (const [k, t] of Object.entries(used)) assert.equal(hex(p[k]), v[`term-${t}`], `${name}: ${k}`);
  });
  test(`fichas de cliente (${name})`, () => {
    for (const c of CLI) for (const bg of ["marco", "plano", "sesion", "flota"]) need(v[`cli-${c}`], mix(v[`cli-${c}`], v[bg], 0.14), 4.5, `${c}/${bg}`);
  });
}

test("colores de cliente: los antiguos pasan a su equivalente y los propios se respetan", () => {
  assert.equal(modernTone("#4FB98A"), "#74bdb3");
  assert.equal(modernTone("#123456"), "#123456");
  assert.equal(clientTone("#4fb98a"), "var(--cli-petroleo)");
  assert.equal(CLIENT_COLORS.length, 9);
  assert.ok(CLIENT_COLORS.some(([c]) => c === toneFor("Cliente Ejemplo")));
  for (const own of ["#ffff00", "#0a0a80", "#777777", "#ffffff", "#000000"]) {
    const [, light, dark] = clientTone(own).match(/light-dark\((#\w+), (#\w+)\)/);
    assert.ok(contrast(light, mix(light, "#e2e3e5", 0.14)) >= 4.5, own);
    assert.ok(contrast(dark, mix(dark, "#191b1e", 0.14)) >= 4.5, own);
    assert.ok(contrast(own, inkOn(own)) >= 4.4, own);
  }
});
