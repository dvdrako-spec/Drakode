// 2.4: elegir con qué cuenta de Bitwarden trabaja Drakode, viendo cuál está abierta.
import type { BwAccount } from "./api";
import { accountText } from "./bwkey";
import { settings } from "./settings";
import { modal } from "./ui";
import { h } from "./util";

const CLOUD = "https://vault.bitwarden.com";
const EU = "https://vault.bitwarden.eu";

/** 2.5: la cuenta de la bóveda de la empresa (árbol «Equipo»). */
export function chooseTeam(): Promise<{ server: string; email: string } | null> {
  return new Promise((resolve) => {
    let over = false;
    const fin = (v: { server: string; email: string } | null) => {
      if (over) return;
      over = true;
      close();
      resolve(v);
    };
    const now = settings.bitwardenTeam;
    // Si la cuenta de ahora es de un servidor propio, lo normal es que sea este.
    const mine = settings.bitwarden;
    const own = mine && mine.server !== CLOUD && mine.server !== EU ? mine : null;
    const server = h("input.input", { value: now?.server || own?.server || "", placeholder: "https://vw.tuempresa.com", spellcheck: false }) as HTMLInputElement;
    const email = h("input.input", { type: "email", value: now?.email || own?.email || "", placeholder: "correo de la cuenta", spellcheck: false }) as HTMLInputElement;
    const err = h("p.br-say.err", { role: "alert" });
    const d = h("form.dialog.bw-team", { "aria-label": "Bóveda de la empresa", onsubmit: (e: Event) => {
      e.preventDefault();
      const s = server.value.trim().replace(/\/+$/, "");
      if (!/^https:\/\/[^\s/]+/i.test(s)) {
        err.textContent = "La dirección del servidor tiene que empezar por https://";
        server.focus();
      } else if (!/^\S+@\S+$/.test(email.value.trim())) {
        err.textContent = "Escribe el correo de la cuenta.";
        email.focus();
      } else fin({ server: s, email: email.value.trim() });
    } },
      h("h2", null, "Bóveda de la empresa"),
      h("p", null, "Sus conexiones salen en «Equipo», aparte de las tuyas. Drakode solo la lee, nunca la cambia. Tu cuenta personal sigue abierta."),
      h("label.field", null, h("span", null, "Servidor"), server),
      h("label.field", null, h("span", null, "Correo"), email),
      err,
      h("div.buttons", null, h("span.grow"), h("button.btn", { type: "button", onclick: () => fin(null) }, "Cancelar"), h("button.btn.primary", { type: "submit" }, "Seguir")));
    const close = modal(d, () => fin(null));
    setTimeout(() => (server.value ? email : server).focus(), 0);
  });
}

export function chooseAccount(now: BwAccount): Promise<{ server: string; email: string } | null> {
  return new Promise((resolve) => {
    let over = false;
    const fin = (v: { server: string; email: string } | null) => {
      if (over) return;
      over = true;
      close();
      resolve(v);
    };
    const cfg = settings.bitwarden?.server || CLOUD;
    let kind = cfg === CLOUD || cfg === EU ? cfg : "own";
    const own = h("input.input", { value: kind === "own" ? cfg : "", placeholder: "https://vw.tuempresa.com", spellcheck: false, "aria-label": "Dirección del servidor de la empresa" }) as HTMLInputElement;
    const email = h("input.input", { type: "email", value: "", placeholder: "correo de la cuenta", spellcheck: false, "aria-label": "Correo de la cuenta" }) as HTMLInputElement;
    const err = h("p.br-say.err", { role: "alert" });
    const opt = (v: string, label: string, sub: string) => h("label.pick-one", null,
      h("input", { type: "radio", name: "bwserver", value: v, checked: kind === v, onchange: () => { kind = v; own.hidden = v !== "own"; } }),
      h("span", null, h("b", null, label), h("small", null, sub)));
    own.hidden = kind !== "own";
    const d = h("form.dialog", { "aria-label": "Cambiar de cuenta de Bitwarden", onsubmit: (e: Event) => {
      e.preventDefault();
      const server = (kind === "own" ? own.value.trim() : kind).replace(/\/+$/, "");
      if (!/^https:\/\/[^\s/]+/i.test(server)) {
        err.textContent = "La dirección del servidor tiene que empezar por https://";
        own.focus();
      } else if (!/^\S+@\S+$/.test(email.value.trim())) {
        err.textContent = "Escribe el correo de la cuenta.";
        email.focus();
      } else fin({ server, email: email.value.trim() });
    } },
      h("h2", null, "Cambiar de cuenta de Bitwarden"),
      h("p", null, now.email ? `Ahora está abierta ${accountText(now)}. Se cerrará en Drakode; tus contraseñas siguen en Bitwarden.` : "No hay ninguna cuenta abierta en Drakode."),
      opt(CLOUD, "Personal", "bitwarden.com. Drakode puede guardar en ella."),
      opt(EU, "Personal, en Europa", "bitwarden.eu. Drakode puede guardar en ella."),
      opt("own", "De la empresa", "Servidor propio. Drakode solo lee, nunca la cambia."),
      own, email, err,
      h("div.buttons", null, h("span.grow"), h("button.btn", { type: "button", onclick: () => fin(null) }, "Cancelar"), h("button.btn.primary", { type: "submit" }, "Seguir")));
    const close = modal(d, () => fin(null));
    setTimeout(() => email.focus(), 0);
  });
}
