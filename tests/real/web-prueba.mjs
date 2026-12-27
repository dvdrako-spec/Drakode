// Webs de prueba: http con formulario (8088), lo mismo con certificado
// autofirmado (8443, si se le pasan clave y certificado) y una que nunca contesta (8089).
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { readFileSync } from "node:fs";
const page = (t, b) => `<!doctype html><meta charset=utf-8><title>${t}</title><h1>${t}</h1>${b}`;
const app = (req, res) => {
  const ok = /sesion=ok/.test(req.headers.cookie || "");
  const send = (b, h = {}) => { res.writeHead(200, { "content-type": "text/html", ...h }); res.end(b); };
  if (req.url === "/entrar") {
    let d = "";
    req.on("data", (x) => (d += x)).on("end", () => {
      const f = new URLSearchParams(d);
      if (f.get("u") === "admin" && f.get("p") === "prueba") { res.writeHead(302, { "set-cookie": "sesion=ok", location: "/panel" }); res.end(); } else send(page("Error", "<p id=mal>Usuario incorrecto"));
    });
  } else if (req.url === "/panel") send(page(ok ? "Panel" : "Sin sesión", ok ? "<p id=dentro>Dentro" : ""));
  else if (req.url === "/bajar") { res.writeHead(200, { "content-disposition": "attachment; filename=informe.txt" }); res.end("informe"); }
  else send(page("Entrada", "<form method=post action=/entrar><input name=u autocomplete=username><input name=p type=password><button>Entrar</button></form><a href=/bajar>Bajar</a> <a target=_blank href=/panel>Otra</a>"));
};
http.createServer(app).listen(8088, "127.0.0.1");
net.createServer(() => {}).listen(8089, "127.0.0.1");
const [key, cert] = process.argv.slice(2);
if (key) https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, app).listen(8443, "127.0.0.1");
