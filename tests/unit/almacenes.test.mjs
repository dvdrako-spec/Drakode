// Lo que guarda la interfaz tiene que estar en la lista de store.rs: si falta,
// no se guarda y casi siempre en silencio. El simulador no lo nota.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

test("todos los almacenes que usa la interfaz están permitidos en Rust", () => {
  const rust = readFileSync("src-tauri/src/store.rs", "utf8").match(/const ALLOWED: &\[&str\] = &\[([^\]]*)\]/)[1];
  const allowed = [...rust.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const used = new Set();
  for (const f of readdirSync("src").filter((x) => x.endsWith(".ts") && x !== "api.ts")) {
    const src = readFileSync(`src/${f}`, "utf8");
    for (const [, arg] of src.matchAll(/\b(?:load|save)Store\b(?:<.*?>+)?\(\s*([^,)\s]+)/g)) {
      const name = /^["'`]/.test(arg) ? arg.slice(1, -1) : src.match(new RegExp(`const ${arg}\\s*=\\s*"([^"]+)"`))?.[1];
      assert.ok(name, `${f}: no se sabe qué almacén es ${arg}`);
      used.add(name);
    }
  }
  assert.ok(used.size >= 12, `solo se han visto ${used.size}`);
  assert.deepEqual([...used].filter((n) => !allowed.includes(n)), []);
});
