// Lo que se teclea llega en el orden en que se tecleó. Rust atiende cada llamada
// en un hilo cualquiera, así que dos seguidas pueden adelantarse: escribiendo
// rápido, «largo» llegaba como «lagro». Cada sesión manda de una en una, y lo
// que se escribe mientras tanto va junto en el siguiente envío.

interface Waiting<T> { data: T; done: ((e?: unknown) => void)[] }

/** `send` con una fila por sesión. `join` junta lo que está esperando. */
export function inOrder<T>(send: (id: number, data: T) => Promise<void>, join: (a: T, b: T) => T): (id: number, data: T) => Promise<void> {
  const rows = new Map<number, { waiting: Waiting<T> | null }>();
  const run = async (id: number, row: { waiting: Waiting<T> | null }) => {
    for (let w = row.waiting; w; w = row.waiting) {
      row.waiting = null;
      // Si uno falla, el error es de quien lo mandó y los siguientes salen igual.
      const err = await send(id, w.data).then(() => null, (e) => ({ e }));
      for (const f of w.done) f(err);
    }
    rows.delete(id);
  };
  return (id, data) => new Promise<void>((ok, bad) => {
    const done = (err?: unknown) => (err ? bad((err as { e: unknown }).e) : ok());
    const row = rows.get(id);
    if (row?.waiting) {
      row.waiting.data = join(row.waiting.data, data);
      row.waiting.done.push(done);
    } else if (row) row.waiting = { data, done: [done] };
    else {
      const first = { waiting: { data, done: [done] } };
      rows.set(id, first);
      void run(id, first);
    }
  });
}
