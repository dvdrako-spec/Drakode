// Lenguajes y resaltado de sintaxis.
import { Extension } from "@codemirror/state";
import { HighlightStyle, Language, LanguageSupport, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { python } from "@codemirror/lang-python";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { javascript } from "@codemirror/lang-javascript";
import { php } from "@codemirror/lang-php";
import { html } from "@codemirror/lang-html";
import { json } from "@codemirror/lang-json";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { rust } from "@codemirror/legacy-modes/mode/rust";
import { c, cpp, csharp, dart, java, kotlin, objectiveC, scala } from "@codemirror/legacy-modes/mode/clike";
import { msSQL, mySQL, pgSQL, plSQL, sqlite, standardSQL } from "@codemirror/legacy-modes/mode/sql";
import { css, less, sCSS } from "@codemirror/legacy-modes/mode/css";
import { sass } from "@codemirror/legacy-modes/mode/sass";
import { stylus } from "@codemirror/legacy-modes/mode/stylus";
import { vb } from "@codemirror/legacy-modes/mode/vb";
import { vbScript } from "@codemirror/legacy-modes/mode/vbscript";
import { perl } from "@codemirror/legacy-modes/mode/perl";
import { lua } from "@codemirror/legacy-modes/mode/lua";
import { go } from "@codemirror/legacy-modes/mode/go";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { r } from "@codemirror/legacy-modes/mode/r";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { http } from "@codemirror/legacy-modes/mode/http";
import { cmake } from "@codemirror/legacy-modes/mode/cmake";
import { erlang } from "@codemirror/legacy-modes/mode/erlang";
import { haskell } from "@codemirror/legacy-modes/mode/haskell";
import { groovy } from "@codemirror/legacy-modes/mode/groovy";
import { julia } from "@codemirror/legacy-modes/mode/julia";
import { nsis } from "@codemirror/legacy-modes/mode/nsis";
import { protobuf } from "@codemirror/legacy-modes/mode/protobuf";
import { puppet } from "@codemirror/legacy-modes/mode/puppet";
import { tcl } from "@codemirror/legacy-modes/mode/tcl";
import { verilog } from "@codemirror/legacy-modes/mode/verilog";
import { vhdl } from "@codemirror/legacy-modes/mode/vhdl";
import { fortran } from "@codemirror/legacy-modes/mode/fortran";
import { pascal } from "@codemirror/legacy-modes/mode/pascal";
import { cobol } from "@codemirror/legacy-modes/mode/cobol";
import { smalltalk } from "@codemirror/legacy-modes/mode/smalltalk";
import { d } from "@codemirror/legacy-modes/mode/d";
import { crystal } from "@codemirror/legacy-modes/mode/crystal";
import { elm } from "@codemirror/legacy-modes/mode/elm";
import { clojure } from "@codemirror/legacy-modes/mode/clojure";
import { commonLisp } from "@codemirror/legacy-modes/mode/commonlisp";
import { scheme } from "@codemirror/legacy-modes/mode/scheme";
import { octave } from "@codemirror/legacy-modes/mode/octave";
import { mathematica } from "@codemirror/legacy-modes/mode/mathematica";
import { pug } from "@codemirror/legacy-modes/mode/pug";
import { jinja2 } from "@codemirror/legacy-modes/mode/jinja2";
import { asterisk } from "@codemirror/legacy-modes/mode/asterisk";
import { textile } from "@codemirror/legacy-modes/mode/textile";
import { troff } from "@codemirror/legacy-modes/mode/troff";
import { gas } from "@codemirror/legacy-modes/mode/gas";
import { z80 } from "@codemirror/legacy-modes/mode/z80";
import { xQuery } from "@codemirror/legacy-modes/mode/xquery";
import { sparql } from "@codemirror/legacy-modes/mode/sparql";
import { turtle } from "@codemirror/legacy-modes/mode/turtle";
import { idl } from "@codemirror/legacy-modes/mode/idl";
import { sieve } from "@codemirror/legacy-modes/mode/sieve";
import { coffeeScript } from "@codemirror/legacy-modes/mode/coffeescript";
import { fSharp, oCaml } from "@codemirror/legacy-modes/mode/mllike";
import { haxe } from "@codemirror/legacy-modes/mode/haxe";
import { gherkin } from "@codemirror/legacy-modes/mode/gherkin";
import { rpmSpec } from "@codemirror/legacy-modes/mode/rpm";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { velocity } from "@codemirror/legacy-modes/mode/velocity";
import { forth } from "@codemirror/legacy-modes/mode/forth";
import { cypher } from "@codemirror/legacy-modes/mode/cypher";
import { ebnf } from "@codemirror/legacy-modes/mode/ebnf";
import { EditorState } from "@codemirror/state";
import { basename, extname } from "./util";

// 1.5.3: en texto plano Ctrl+/ comenta con «#» (lo normal en archivos de configuración).
const plainComments = EditorState.languageData.of(() => [{ commentTokens: { line: "#" } }]);

export interface Lang {
  id: string;
  label: string;
  color: string;
  load: () => Extension;
}

// Modo propio para ssh config: palabra clave al inicio, "Host"/"Match" destacados.
const sshConfigMode = StreamLanguage.define<{ start: boolean }>({
  name: "sshconfig",
  // 1.5.3: Ctrl+/ comenta con «#».
  languageData: { commentTokens: { line: "#" } },
  startState: () => ({ start: true }),
  token(stream, state) {
    if (stream.sol()) state.start = true;
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }
    if (state.start) {
      state.start = false;
      const w = stream.match(/^[A-Za-z][A-Za-z0-9]*/) as RegExpMatchArray | null;
      if (w) return /^(host|match)$/i.test(w[0]) ? "heading" : "keyword";
    }
    if (stream.match(/^"[^"]*"?/)) return "string";
    if (stream.match(/^[~\/\\][^\s]*/) || stream.match(/^[A-Za-z]:\\[^\s]*/)) return "string";
    if (stream.match(/^\d+(\.\d+)*(:\d+)?\b/)) return "number";
    if (stream.match(/^(yes|no|ask|auto|any)\b/i)) return "atom";
    stream.next();
    return null;
  },
});

// 2.1: Batch de Windows: comentarios REM/::, etiquetas :x, variables %x% y !x!, palabras clave.
const batchMode = StreamLanguage.define<{ start: boolean }>({
  name: "batch",
  languageData: { commentTokens: { line: "REM" } },
  startState: () => ({ start: true }),
  token(stream, state) {
    if (stream.sol()) state.start = true;
    if (stream.eatSpace()) return null;
    if (state.start && (stream.match(/^(rem\b|::)/i))) {
      stream.skipToEnd();
      return "comment";
    }
    if (state.start && stream.match(/^:[\w.-]+/)) {
      state.start = false;
      return "heading";
    }
    state.start = false;
    if (stream.match(/^@?echo\b/i)) return "keyword";
    if (stream.match(/^"[^"]*"?/)) return "string";
    if (stream.match(/^%~?[\w]*%?|^![\w]+!/)) return "variableName";
    if (stream.match(/^(if|else|for|in|do|goto|call|set|setlocal|endlocal|exit|not|exist|defined|errorlevel|equ|neq|lss|leq|gtr|geq|shift|pushd|popd|start|title|cls|pause)\b/i)) return "keyword";
    if (stream.match(/^\d+\b/)) return "number";
    stream.next();
    return null;
  },
});

const L: Lang[] = [
  { id: "python", label: "Python", color: "#3572a5", load: () => python() },
  { id: "markdown", label: "Markdown", color: "#0a5fcc", load: () => markdown({ base: markdownLanguage, codeLanguages: fenceLanguage }) },
  { id: "text", label: "Texto", color: "#9a9aa0", load: () => plainComments },
  { id: "powershell", label: "PowerShell", color: "#2f6fc2", load: () => StreamLanguage.define(powerShell) },
  { id: "javascript", label: "JavaScript", color: "#d4a017", load: () => javascript() },
  // 1.7: PHP con colores (antes salía como texto).
  { id: "php", label: "PHP", color: "#777bb4", load: () => php() },
  { id: "typescript", label: "TypeScript", color: "#3178c6", load: () => javascript({ typescript: true }) },
  { id: "html", label: "HTML", color: "#e34c26", load: () => html() },
  { id: "json", label: "JSON", color: "#c2410c", load: () => json() },
  { id: "jsonc", label: "JSON con comentarios", color: "#c2410c", load: () => json() },
  { id: "ndjson", label: "JSON por líneas", color: "#c2410c", load: () => json() },
  { id: "xml", label: "XML", color: "#0e7c86", load: () => xml() },
  { id: "yaml", label: "YAML", color: "#8a4fd6", load: () => yaml() },
  { id: "sshconfig", label: "SSH config", color: "#2f6870", load: () => new LanguageSupport(sshConfigMode) },
  { id: "ini", label: "Config", color: "#6e6e73", load: () => StreamLanguage.define(properties) },
  { id: "shell", label: "Shell", color: "#3a8a3a", load: () => StreamLanguage.define(shell) },
  { id: "toml", label: "TOML", color: "#9c4221", load: () => StreamLanguage.define(toml) },
  { id: "rust", label: "Rust", color: "#b7410e", load: () => StreamLanguage.define(rust) },
  { id: "nginx", label: "Nginx", color: "#009639", load: () => StreamLanguage.define(nginx) },
  { id: "log", label: "Registro", color: "#6e6e73", load: () => [] },
  // 2.1: Batch de Windows (.bat/.cmd), modo propio.
  { id: "batch", label: "Batch (.bat / .cmd)", color: "#c1f12e", load: () => new LanguageSupport(batchMode) },
  // 2.1: unos 80 lenguajes más, como Notepad++ (modos de @codemirror/legacy-modes).
  { id: "c", label: "C", color: "#555555", load: () => StreamLanguage.define(c) },
  { id: "cpp", label: "C++", color: "#f34b7d", load: () => StreamLanguage.define(cpp) },
  { id: "csharp", label: "C#", color: "#178600", load: () => StreamLanguage.define(csharp) },
  { id: "java", label: "Java", color: "#b07219", load: () => StreamLanguage.define(java) },
  { id: "kotlin", label: "Kotlin", color: "#a97bff", load: () => StreamLanguage.define(kotlin) },
  { id: "scala", label: "Scala", color: "#c22d40", load: () => StreamLanguage.define(scala) },
  { id: "dart", label: "Dart", color: "#00b4ab", load: () => StreamLanguage.define(dart) },
  { id: "objc", label: "Objective-C", color: "#438eff", load: () => StreamLanguage.define(objectiveC) },
  { id: "sql", label: "SQL", color: "#e38c00", load: () => StreamLanguage.define(standardSQL) },
  { id: "mysql", label: "MySQL", color: "#e38c00", load: () => StreamLanguage.define(mySQL) },
  { id: "pgsql", label: "PostgreSQL", color: "#336791", load: () => StreamLanguage.define(pgSQL) },
  { id: "mssql", label: "SQL Server", color: "#cc2927", load: () => StreamLanguage.define(msSQL) },
  { id: "plsql", label: "PL/SQL", color: "#dad8d8", load: () => StreamLanguage.define(plSQL) },
  { id: "sqlite", label: "SQLite", color: "#003b57", load: () => StreamLanguage.define(sqlite) },
  { id: "css", label: "CSS", color: "#563d7c", load: () => StreamLanguage.define(css) },
  { id: "scss", label: "SCSS", color: "#c6538c", load: () => StreamLanguage.define(sCSS) },
  { id: "less", label: "Less", color: "#1d365d", load: () => StreamLanguage.define(less) },
  { id: "sass", label: "Sass", color: "#a53b70", load: () => StreamLanguage.define(sass) },
  { id: "stylus", label: "Stylus", color: "#ff6347", load: () => StreamLanguage.define(stylus) },
  { id: "vb", label: "Visual Basic", color: "#945db7", load: () => StreamLanguage.define(vb) },
  { id: "vbscript", label: "VBScript", color: "#15dcdc", load: () => StreamLanguage.define(vbScript) },
  { id: "perl", label: "Perl", color: "#0298c3", load: () => StreamLanguage.define(perl) },
  { id: "lua", label: "Lua", color: "#000080", load: () => StreamLanguage.define(lua) },
  { id: "go", label: "Go", color: "#00add8", load: () => StreamLanguage.define(go) },
  { id: "ruby", label: "Ruby", color: "#701516", load: () => StreamLanguage.define(ruby) },
  { id: "r", label: "R", color: "#198ce7", load: () => StreamLanguage.define(r) },
  { id: "swift", label: "Swift", color: "#f05138", load: () => StreamLanguage.define(swift) },
  { id: "dockerfile", label: "Dockerfile", color: "#384d54", load: () => StreamLanguage.define(dockerFile) },
  { id: "diff", label: "Diff / parche", color: "#88dddd", load: () => StreamLanguage.define(diff) },
  { id: "http", label: "HTTP", color: "#005c9c", load: () => StreamLanguage.define(http) },
  { id: "cmake", label: "CMake", color: "#da3434", load: () => StreamLanguage.define(cmake) },
  { id: "erlang", label: "Erlang", color: "#b83998", load: () => StreamLanguage.define(erlang) },
  { id: "haskell", label: "Haskell", color: "#5e5086", load: () => StreamLanguage.define(haskell) },
  { id: "groovy", label: "Groovy", color: "#4298b8", load: () => StreamLanguage.define(groovy) },
  { id: "julia", label: "Julia", color: "#a270ba", load: () => StreamLanguage.define(julia) },
  { id: "nsis", label: "NSIS", color: "#5a5a5a", load: () => StreamLanguage.define(nsis) },
  { id: "protobuf", label: "Protocol Buffers", color: "#6e6e73", load: () => StreamLanguage.define(protobuf) },
  { id: "puppet", label: "Puppet", color: "#302b6d", load: () => StreamLanguage.define(puppet) },
  { id: "tcl", label: "Tcl", color: "#e4cc98", load: () => StreamLanguage.define(tcl) },
  { id: "verilog", label: "Verilog", color: "#b2b7f8", load: () => StreamLanguage.define(verilog) },
  { id: "vhdl", label: "VHDL", color: "#adb2cb", load: () => StreamLanguage.define(vhdl) },
  { id: "fortran", label: "Fortran", color: "#4d41b1", load: () => StreamLanguage.define(fortran) },
  { id: "pascal", label: "Pascal / Delphi", color: "#e3f171", load: () => StreamLanguage.define(pascal) },
  { id: "cobol", label: "COBOL", color: "#6e6e73", load: () => StreamLanguage.define(cobol) },
  { id: "smalltalk", label: "Smalltalk", color: "#596706", load: () => StreamLanguage.define(smalltalk) },
  { id: "d", label: "D", color: "#ba595e", load: () => StreamLanguage.define(d) },
  { id: "crystal", label: "Crystal", color: "#000100", load: () => StreamLanguage.define(crystal) },
  { id: "elm", label: "Elm", color: "#60b5cc", load: () => StreamLanguage.define(elm) },
  { id: "clojure", label: "Clojure", color: "#db5855", load: () => StreamLanguage.define(clojure) },
  { id: "lisp", label: "Common Lisp", color: "#3fb68b", load: () => StreamLanguage.define(commonLisp) },
  { id: "scheme", label: "Scheme", color: "#1e4aec", load: () => StreamLanguage.define(scheme) },
  { id: "octave", label: "Octave / MATLAB", color: "#e16737", load: () => StreamLanguage.define(octave) },
  { id: "mathematica", label: "Mathematica", color: "#dd1100", load: () => StreamLanguage.define(mathematica) },
  { id: "pug", label: "Pug", color: "#a86454", load: () => StreamLanguage.define(pug) },
  { id: "jinja2", label: "Jinja2", color: "#a52a22", load: () => StreamLanguage.define(jinja2) },
  { id: "asterisk", label: "Asterisk", color: "#f68f1e", load: () => StreamLanguage.define(asterisk) },
  { id: "textile", label: "Textile", color: "#ffe7ac", load: () => StreamLanguage.define(textile) },
  { id: "troff", label: "Troff / man", color: "#6e6e73", load: () => StreamLanguage.define(troff) },
  { id: "asm", label: "Ensamblador", color: "#6e4c13", load: () => StreamLanguage.define(gas) },
  { id: "z80", label: "Z80", color: "#6e4c13", load: () => StreamLanguage.define(z80) },
  { id: "xquery", label: "XQuery", color: "#5232e7", load: () => StreamLanguage.define(xQuery) },
  { id: "sparql", label: "SPARQL", color: "#0c4597", load: () => StreamLanguage.define(sparql) },
  { id: "turtle", label: "Turtle", color: "#6e6e73", load: () => StreamLanguage.define(turtle) },
  { id: "idl", label: "IDL", color: "#a3522f", load: () => StreamLanguage.define(idl) },
  { id: "sieve", label: "Sieve", color: "#6e6e73", load: () => StreamLanguage.define(sieve) },
  { id: "coffeescript", label: "CoffeeScript", color: "#244776", load: () => StreamLanguage.define(coffeeScript) },
  { id: "fsharp", label: "F#", color: "#b845fc", load: () => StreamLanguage.define(fSharp) },
  { id: "ocaml", label: "OCaml", color: "#3be133", load: () => StreamLanguage.define(oCaml) },
  { id: "haxe", label: "Haxe", color: "#df7900", load: () => StreamLanguage.define(haxe) },
  { id: "gherkin", label: "Gherkin", color: "#5b2063", load: () => StreamLanguage.define(gherkin) },
  { id: "rpmspec", label: "RPM spec", color: "#6e6e73", load: () => StreamLanguage.define(rpmSpec) },
  { id: "latex", label: "LaTeX", color: "#3d6117", load: () => StreamLanguage.define(stex) },
  { id: "velocity", label: "Velocity", color: "#507cff", load: () => StreamLanguage.define(velocity) },
  { id: "forth", label: "Forth", color: "#341708", load: () => StreamLanguage.define(forth) },
  { id: "cypher", label: "Cypher", color: "#34c0eb", load: () => StreamLanguage.define(cypher) },
  { id: "ebnf", label: "EBNF", color: "#6e6e73", load: () => StreamLanguage.define(ebnf) },
];

export const LANGS = L;

const BY_EXT: Record<string, string> = {
  py: "python", pyw: "python",
  rs: "rust",
  md: "markdown", markdown: "markdown",
  txt: "text",
  ps1: "powershell", psm1: "powershell", psd1: "powershell",
  php: "php", phtml: "php", php3: "php", php4: "php", php5: "php", php7: "php", php8: "php", phps: "php", inc: "php",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", tsx: "typescript",
  html: "html", htm: "html",
  json: "json", jsonc: "jsonc", json5: "jsonc", ndjson: "ndjson", jsonl: "ndjson",
  xml: "xml", xsd: "xml", xsl: "xml", svg: "xml", config: "xml", csproj: "xml",
  yml: "yaml", yaml: "yaml",
  conf: "ini", cfg: "ini", ini: "ini", properties: "ini", env: "ini",
  sh: "shell", bash: "shell", zsh: "shell",
  toml: "toml",
  log: "log",
  bat: "batch", cmd: "batch",
};

// 2.1: extensiones de los lenguajes añadidos (sin pisar las de arriba).
for (const [k, v] of Object.entries({
  "c": "c",
  "h": "c",
  "cpp": "cpp",
  "cc": "cpp",
  "cxx": "cpp",
  "hpp": "cpp",
  "hh": "cpp",
  "hxx": "cpp",
  "ino": "cpp",
  "cs": "csharp",
  "csx": "csharp",
  "java": "java",
  "kt": "kotlin",
  "kts": "kotlin",
  "scala": "scala",
  "sc": "scala",
  "dart": "dart",
  "m": "objc",
  "mm": "objc",
  "sql": "sql",
  "ddl": "sql",
  "dml": "sql",
  "mysql": "mysql",
  "pgsql": "pgsql",
  "psql": "pgsql",
  "tsql": "mssql",
  "pls": "plsql",
  "plb": "plsql",
  "pck": "plsql",
  "pkb": "plsql",
  "pks": "plsql",
  "sqlite": "sqlite",
  "css": "css",
  "scss": "scss",
  "less": "less",
  "sass": "sass",
  "styl": "stylus",
  "vb": "vb",
  "bas": "vb",
  "cls": "vb",
  "frm": "vb",
  "vbs": "vbscript",
  "pl": "perl",
  "pm": "perl",
  "t": "perl",
  "cgi": "perl",
  "lua": "lua",
  "go": "go",
  "rb": "ruby",
  "rake": "ruby",
  "gemspec": "ruby",
  "r": "r",
  "rmd": "r",
  "swift": "swift",
  "dockerfile": "dockerfile",
  "diff": "diff",
  "patch": "diff",
  "http": "http",
  "cmake": "cmake",
  "erl": "erlang",
  "hrl": "erlang",
  "hs": "haskell",
  "lhs": "haskell",
  "groovy": "groovy",
  "gradle": "groovy",
  "gvy": "groovy",
  "jl": "julia",
  "nsi": "nsis",
  "nsh": "nsis",
  "proto": "protobuf",
  "pp": "puppet",
  "tcl": "tcl",
  "tk": "tcl",
  "v": "verilog",
  "sv": "verilog",
  "svh": "verilog",
  "vhd": "vhdl",
  "vhdl": "vhdl",
  "f": "fortran",
  "f90": "fortran",
  "f95": "fortran",
  "for": "fortran",
  "pas": "pascal",
  "dpr": "pascal",
  "cob": "cobol",
  "cbl": "cobol",
  "cpy": "cobol",
  "st": "smalltalk",
  "d": "d",
  "cr": "crystal",
  "elm": "elm",
  "clj": "clojure",
  "cljs": "clojure",
  "cljc": "clojure",
  "edn": "clojure",
  "lisp": "lisp",
  "lsp": "lisp",
  "cl": "lisp",
  "scm": "scheme",
  "ss": "scheme",
  "rkt": "scheme",
  "matlab": "octave",
  "oct": "octave",
  "nb": "mathematica",
  "wl": "mathematica",
  "pug": "pug",
  "jade": "pug",
  "j2": "jinja2",
  "jinja": "jinja2",
  "jinja2": "jinja2",
  "asterisk": "asterisk",
  "textile": "textile",
  "man": "troff",
  "1": "troff",
  "2": "troff",
  "3": "troff",
  "4": "troff",
  "5": "troff",
  "6": "troff",
  "7": "troff",
  "8": "troff",
  "9": "troff",
  "s": "asm",
  "asm": "asm",
  "z80": "z80",
  "xq": "xquery",
  "xquery": "xquery",
  "xqy": "xquery",
  "rq": "sparql",
  "sparql": "sparql",
  "ttl": "turtle",
  "pro": "idl",
  "sieve": "sieve",
  "siv": "sieve",
  "coffee": "coffeescript",
  "fs": "fsharp",
  "fsi": "fsharp",
  "fsx": "fsharp",
  "ml": "ocaml",
  "mli": "ocaml",
  "hx": "haxe",
  "feature": "gherkin",
  "spec": "rpmspec",
  "tex": "latex",
  "sty": "latex",
  "ltx": "latex",
  "vm": "velocity",
  "vtl": "velocity",
  "fth": "forth",
  "4th": "forth",
  "cyp": "cypher",
  "cypher": "cypher",
  "ebnf": "ebnf"
})) if (!(k in BY_EXT)) BY_EXT[k] = v;

export function langFor(path: string): Lang {
  const name = basename(path).toLowerCase();
  if (name === "config" && /[\\/]\.ssh[\\/]/i.test(path)) return byId("sshconfig");
  if (name === "ssh_config" || name === "sshd_config") return byId("sshconfig");
  if (name === "nginx.conf" || /[\\/]nginx[\\/]/i.test(path)) return byId("nginx");
  if (name === ".bashrc" || name === ".profile") return byId("shell");
  if (name === ".gitignore" || name === "requirements.txt") return byId("text");
  if (name === "dockerfile" || name.startsWith("dockerfile.") || name === "containerfile") return byId("dockerfile");
  if (name === "cmakelists.txt") return byId("cmake");
  if (/^(extensions|sip|pjsip|voicemail|manager|queues|iax|features)\.conf$/.test(name) || /[\\/]asterisk[\\/]/i.test(path)) return byId("asterisk");
  const id = BY_EXT[extname(path)];
  return byId(id || "text");
}

export function byId(id: string): Lang {
  return L.find((l) => l.id === id) || L[2];
}

const FENCE: Record<string, string> = { bash: "shell", console: "shell", "shell-session": "shell", zsh: "shell", ksh: "shell", pwsh: "powershell", conf: "ini", cfg: "ini", ssh: "sshconfig", docker: "dockerfile", "c++": "cpp", "c#": "csharp" };
const fences = new Map<string, Language | null>();

/** Lenguaje de un bloque de Markdown por el nombre que lleva tras las comillas («```bash»). */
export function fenceLanguage(info: string): Language | null {
  const name = /^[^\s{,]*/.exec(info.trim().toLowerCase())![0];
  const id = L.some((l) => l.id === name) ? name : FENCE[name] || BY_EXT[name] || "";
  if (!id || id === "markdown") return null;
  if (!fences.has(id)) {
    const e = byId(id).load();
    fences.set(id, e instanceof LanguageSupport ? e.language : e instanceof Language ? e : null);
  }
  return fences.get(id)!;
}

/** Colores de las maquetas (claro: estilo Xcode; oscuro: tonos suaves). */
export const highlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword], color: "var(--syn-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--syn-number)" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: "var(--syn-func)" },
  { tag: [t.typeName, t.className, t.namespace, t.tagName, t.heading], color: "var(--syn-type)", fontWeight: "600" },
  { tag: [t.variableName, t.special(t.variableName), t.self], color: "inherit" },
  { tag: [t.propertyName, t.attributeName], color: "var(--syn-func)" },
  { tag: [t.definition(t.variableName)], color: "var(--syn-var)" },
  { tag: [t.heading1, t.heading2, t.heading3, t.heading4], color: "var(--syn-heading)", fontWeight: "700" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.link, color: "var(--accent)", textDecoration: "underline" },
  { tag: [t.url], color: "var(--accent)" },
  { tag: [t.processingInstruction, t.meta, t.annotation], color: "var(--syn-comment)" },
  { tag: t.invalid, color: "var(--danger)" },
]);
export const highlight = syntaxHighlighting(highlightStyle);
