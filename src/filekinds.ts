// Qué hace Drakode con cada tipo de archivo de este equipo (1.5.4).

const ext = (path: string) => {
  const m = /\.([^.\\/]+)$/.exec(path);
  return m ? m[1].toLowerCase() : "";
};

/** Documentos que se abren con su programa de Windows (Word, Excel, imágenes…). */
const SYSTEM = new Set([
  "doc", "docx", "docm", "dot", "dotx", "rtf", "odt",
  "xls", "xlsx", "xlsm", "xlsb", "ods",
  "ppt", "pptx", "pps", "ppsx", "odp",
  "vsd", "vsdx", "msg", "eml", "one", "pub", "mpp",
  "png", "jpg", "jpeg", "gif", "bmp", "webp", "tif", "tiff", "ico", "heic",
  "mp3", "wav", "ogg", "m4a", "mp4", "mkv", "avi", "mov", "wmv",
  "zip", "7z", "rar", "tar", "gz", "tgz", "iso",
  "rdp", "lnk", "url",
]);

/** Tipos que ejecutan algo al abrirlos con Windows: se pide confirmación. */
const RUNNABLE = new Set(["exe", "msi", "bat", "cmd", "com", "ps1", "vbs", "vbe", "js", "jse", "wsf", "hta", "scr", "reg", "lnk", "url", "jar", "appref-ms"]);

/** Captura de red (también comprimida): se abre en la pestaña «Trazas». */
export function isTrace(path: string) {
  return /\.(pcap|pcapng|cap)(\.gz)?$/i.test(path);
}

export function isPdf(path: string) {
  return ext(path) === "pdf";
}

/** ¿Se abre directamente con su programa de Windows al hacer doble clic? */
export function opensWithSystem(path: string) {
  return SYSTEM.has(ext(path)) && !isTrace(path);
}

export function isRunnable(path: string) {
  return RUNNABLE.has(ext(path));
}
