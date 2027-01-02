# Guía de pruebas: cómo añadir las tuyas

Cada archivo `.json` de esta carpeta es un apartado de la pestaña «Guía de pruebas». Para añadir uno basta con crear el archivo: se carga solo, sin tocar nada más, así que dos ramas no chocan. El orden sale del número del nombre (`40-avisos.json`).

```json
{
  "titulo": "Avisos",
  "intro": "Opcional: qué hace falta para probarlo.",
  "pruebas": [
    {
      "titulo": "Qué se prueba, en una frase",
      "pasos": ["Qué hacer, en imperativo, y qué tiene que pasar."],
      "sifalla": "Opcional: qué apuntar."
    }
  ]
}
```

- El título identifica la prueba: si lo cambias, se pierde lo que se hubiera marcado en ella.
- El repo es público: nada de clientes, IP ni usuarios reales.
- Lo comprueba `tests/unit/guia.test.mjs`.
