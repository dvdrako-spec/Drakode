// «Delante»: de qué cliente y de qué equipo es lo que se está viendo. La
// cabecera, el árbol, la barra de estado y los paneles lo preguntan aquí; nadie
// lo calcula por su cuenta.
import { app } from "./app";
import { type Delante, deQuien, ESTE_PC, type Mirada, SIN_CLIENTE } from "./dequien";
import { displayName } from "./names";
import type { Tab } from "./tabs";
import { baseId } from "./util";

export type { Delante } from "./dequien";

export const delanteDe = (t: Tab | null): Delante => deQuien(t as unknown as Mirada | null, (id) => app.remote?.conns.find((c) => c.id === baseId(id)) || null);
export const delante = (): Delante => delanteDe(app.ws.active);
/** La tira de la cabecera en la que va una pestaña. */
export const tiraDe = (t: Tab): string => delanteDe(t).tira;

export const nombreTira = (tira: string) => (tira === ESTE_PC ? "Este PC" : tira === SIN_CLIENTE ? "Sin cliente" : displayName(tira));
export const esCliente = (tira: string) => !!tira && tira !== ESTE_PC && tira !== SIN_CLIENTE;
