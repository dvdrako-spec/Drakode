// 2.5: cambiar la contraseña de un servidor desde su terminal (también si ha
// caducado y la pide al entrar): se genera otra, se contesta a las preguntas de
// `passwd` y, cuando el servidor dice que sí, se guarda en Bitwarden personal.
import { api } from "./api";
import { readClip, writeClip } from "./clip";
import { modal, prompt, toast } from "./ui";
import { errMsg, h } from "./util";
import type { TerminalTab } from "./terminal";

export const EXPIRED_RE = /password (has )?expired|(must|required to|need to) change your (unix )?password|change your password (now|immediately)|contrase[ñn]a ha (caducado|expirado)|(debe|tiene que|necesita) cambiar (su|la) contrase/i;
const AGAIN = /(re-?type|re-?enter|again|confirm|repit|repet|vuelva a|otra vez|verif)/i;
const NEW = /(new|nueva)/i;
const PASS = /(password|contrase|\bunix\b)/i;
const OK = /(updated successfully|successfully (changed|updated)|password changed|password .*has been (changed|updated)|(actualizad[ao]|cambiad[ao]) (correctamente|satisfactoriamente|con [ée]xito)|se ha cambiado la contrase)/i;
const BAD = /(BAD PASSWORD[^\r\n]*|authentication (token manipulation error|failure)|password (unchanged|not changed)|passwords? (do not|don't) match|have exhausted|must (choose|wait)[^\r\n]*|contrase[ñn]a incorrecta[^\r\n]*|no coinciden|error de manipulaci[óo]n[^\r\n]*|too (short|simple|similar)[^\r\n]*|is (too )?(short|weak)[^\r\n]*|already used[^\r\n]*)/i;

/** Qué contraseña pide la línea del cursor. */
export function asks(line: string): "old" | "new" | "again" | "" {
  if (!/[:>]\s*$/.test(line) || !PASS.test(line)) return "";
  if (AGAIN.test(line)) return "again";
  if (NEW.test(line)) return "new";
  return "old";
}
export const succeeded = (text: string) => OK.test(text);
export const refused = (text: string) => BAD.exec(text)?.[0].trim() || "";

const SETS = ["abcdefghjkmnpqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789", "-_.+="];
/** 18 caracteres con de todo y sin los que se confunden (l, 1, O, 0). */
export function newPassword(len = 18): string {
  const pick = (n: number) => {
    // Sin sesgo: se descartan los que no caben un número entero de veces.
    const max = 256 - (256 % n);
    const b = new Uint8Array(1);
    do crypto.getRandomValues(b);
    while (b[0] >= max);
    return b[0] % n;
  };
  const all = SETS.join("");
  for (;;) {
    const s = Array.from({ length: len }, () => all[pick(all.length)]).join("");
    // Empieza por letra: un guion delante confunde a algunos programas.
    if (/^[a-zA-Z]/.test(s) && SETS.every((x) => [...x].some((c) => s.includes(c)))) return s;
  }
}

/** `expired`: el servidor ya la está pidiendo; si no, se lanza `passwd`. */
export function changePassword(tab: TerminalTab, expired: boolean) {
  const c = tab.conn;
  const pw = h("input.input.mono", { value: newPassword(), spellcheck: "false", autocomplete: "off", "aria-label": "Contraseña nueva" }) as HTMLInputElement;
  const note = h("p.muted", { role: "status" }, "Se escribe en el servidor y, si la acepta, se guarda en tu Bitwarden personal. Puedes poner otra.");
  const go = h("button.btn.primary", { onclick: () => run() }, "Cambiarla") as HTMLButtonElement;
  const copy = h("button.btn", { onclick: async () => {
    const v = pw.value;
    await writeClip(v);
    toast("Copiada. Se borra del portapapeles en 30 s");
    window.setTimeout(async () => { if ((await readClip()) === v) writeClip(""); }, 30_000);
  } }, "Copiar");
  const other = h("button.btn", { onclick: () => { pw.value = newPassword(); } }, "Otra") as HTMLButtonElement;
  const end = h("button.btn", { onclick: () => stop() }, "Cancelar") as HTMLButtonElement;
  const d = h("div.dialog.small.passchange", { role: "dialog", "aria-label": "Cambiar la contraseña" },
    h("h2", null, expired ? "La contraseña ha caducado" : "Cambiar la contraseña"),
    h("p.muted", null, `${c.user}@${c.host}`),
    h("div.pc-row", null, pw, other, copy), note,
    h("div.buttons", null, h("span.grow"), end, go));
  const close = modal(d, () => stop());
  let busy = false;
  const stop = () => {
    // A medias no se cierra: puede que el servidor ya tenga la nueva.
    if (busy && !confirmedStop) {
      confirmedStop = true;
      note.textContent = "Puede que el servidor ya haya cambiado la contraseña. Cópiala antes de cerrar; pulsa otra vez para cerrar.";
      return;
    }
    tab.onText = null;
    clearTimeout(limit);
    close();
    tab.focus();
  };
  let confirmedStop = false;
  let limit = 0;

  const fail = (why: string) => {
    tab.onText = null;
    clearTimeout(limit);
    busy = false;
    note.textContent = why;
    go.disabled = other.disabled = pw.readOnly = false;
    go.textContent = "Probar otra vez";
  };

  const run = async () => {
    const v = pw.value;
    if (v.length < 6 || /[\s\x00-\x1f]/.test(v)) { note.textContent = "Pon al menos 6 caracteres, sin espacios."; return; }
    if (tab.state !== "open") { note.textContent = "La sesión está cerrada: conecta otra vez."; return; }
    busy = go.disabled = other.disabled = pw.readOnly = true;
    note.textContent = "Cambiándola…";
    const done = new Set<string>();
    let out = "";
    let typing = false;
    const look = async () => {
      if (!busy || typing) return;
      if (succeeded(out)) return void finish(v);
      const bad = refused(out);
      if (bad) {
        // Se sale de `passwd` para que la próxima vez empiece de cero.
        if (asks(tab.beforeCursor())) tab.raw("\x03");
        return fail(`El servidor no la ha aceptado: ${bad}`);
      }
      const k = asks(tab.beforeCursor());
      if (!k) return;
      if (done.has(k)) {
        tab.raw("\x03");
        return fail(k === "old" ? "El servidor no acepta la contraseña actual." : "El servidor no ha aceptado la nueva.");
      }
      done.add(k);
      out = "";
      if (k !== "old") return void tab.raw(v + "\r");
      typing = true;
      try {
        await api.termTypeSecret(tab.termId, c.id, true);
      } catch {
        const old = await prompt("Contraseña actual", `La de ahora de ${c.user}@${c.host}`, "", { password: true });
        if (!old) { typing = false; tab.raw("\x03"); return fail("Hace falta la contraseña actual."); }
        tab.raw(old + "\r");
      }
      typing = false;
    };
    let t = 0;
    tab.onText = (s) => {
      out = (out + s).slice(-4000);
      clearTimeout(t);
      t = window.setTimeout(look, 200);
    };
    limit = window.setTimeout(() => busy && fail("El servidor no ha contestado como se esperaba. Mira la terminal y termina el cambio a mano."), 45_000);
    if (!asks(tab.beforeCursor())) {
      if (expired && !tab.atPrompt()) { /* aún está saliendo el aviso */ }
      else tab.raw("passwd\r");
    } else look();
  };

  const finish = async (v: string) => {
    tab.onText = null;
    clearTimeout(limit);
    busy = false;
    confirmedStop = true;
    d.querySelector("h2")!.textContent = "Contraseña cambiada";
    other.remove();
    go.remove();
    end.textContent = "Cerrar";
    note.textContent = "El servidor ya usa la nueva. Guardándola en Bitwarden…";
    // La de antes, que Drakode tenía en memoria, ya no vale.
    await api.connLogin(c.id, null).catch(() => {});
    const { saveToVault } = await import("./access");
    let ok = false;
    try { ok = await saveToVault(c.id, true, v); } catch (e) { toast(errMsg(e), "error"); }
    // Tras el cambio obligado, el servidor cierra la sesión: se entra con la nueva.
    if (ok && expired) setTimeout(() => tab.reconnect(), 500);
    note.textContent = ok ? "Guardada en tu Bitwarden personal." : "No se ha guardado en Bitwarden: cópiala ahora, Drakode no la guarda en ningún otro sitio.";
    if (!ok) end.before(h("button.btn", { onclick: (e: Event) => { (e.target as HTMLElement).remove(); finish(v); } }, "Guardar en Bitwarden"));
  };
}
