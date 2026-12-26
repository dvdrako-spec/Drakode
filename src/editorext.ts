// Extensiones de CodeMirror comunes a todos los editores.
import { Compartment, EditorState, Extension } from "@codemirror/state";
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection,
  dropCursor, rectangularSelection, crosshairCursor, highlightSpecialChars, ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { indentOnInput, bracketMatching, indentUnit, foldKeymap } from "@codemirror/language";
import { highlightSelectionMatches, search } from "@codemirror/search";
import { findHighlight } from "./find";
import { lintFor } from "./lint";
import { highlight, Lang } from "./languages";
import { settings } from "./settings";
import { foldExt } from "./ide";
import { editKeys, whitespaceExt, zoomWheel } from "./editmenu";
import { nppKeys } from "./npp";

// ---------- extensiones del editor ----------

export const langC = new Compartment();
export const wrapC = new Compartment();
export const roC = new Compartment();
export const tabC = new Compartment();
export const wsC = new Compartment();

export function baseExtensions(onUpdate: (u: ViewUpdate) => void): Extension[] {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    bracketMatching(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    foldExt(),
    search({ top: true }),
    findHighlight,
    highlight,
    wsC.of(whitespaceExt()),
    editKeys(),
    nppKeys(),
    zoomWheel(),
    keymap.of([indentWithTab, ...defaultKeymap.filter((k) => k.key !== "Mod-d" && k.key !== "Mod-Shift-l" && k.key !== "Mod-Alt-\\"), ...historyKeymap, ...foldKeymap]),
    EditorView.updateListener.of(onUpdate),
    EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
  ];
}

export function langExt(l: Lang): Extension {
  return [l.load(), lintFor(l.id)];
}

/** ¿Se parten las líneas largas? Los .md tienen su propio ajuste. */
export function wrapOn(t: { lang: Lang }): boolean {
  return t.lang.id === "markdown" ? settings.mdWrap : settings.wrap;
}

export function tabExt(): Extension {
  const unit = settings.insertSpaces ? " ".repeat(settings.tabSize) : "\t";
  return [EditorState.tabSize.of(settings.tabSize), indentUnit.of(unit)];
}
