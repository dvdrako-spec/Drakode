# Code signing policy · Política de firma de código

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

> [!NOTE]
> Drakode ha solicitado la firma gratuita para proyectos de código abierto de SignPath Foundation. Hasta que se apruebe, las releases de Windows siguen sin firmar y SmartScreen puede avisar al instalarlas. Ningún archivo se presentará como firmado por SignPath antes de que lo esté.
>
> Drakode has applied to the SignPath Foundation open source program. Until it is approved, Windows release artifacts remain unsigned.

## Qué se firma · What is signed

Solo los binarios propios de Drakode, compilados desde este repositorio:

- El instalador NSIS (`*-setup.exe`) y el paquete MSI (`*.msi`).
- El ejecutable de la aplicación, también en su versión portable.

Las bibliotecas de terceros (por ejemplo, el instalador de WebView2 de Microsoft) no se firman con este certificado: conservan la firma de su autor o van sin firmar.

Only Drakode's own binaries built from this repository are signed. Third-party components keep their upstream signatures or remain unsigned.

## Cómo se compila · Build provenance

- Repositorio oficial: [github.com/dvdrako-spec/Drakode](https://github.com/dvdrako-spec/Drakode)
- Descargas oficiales: [GitHub Releases](https://github.com/dvdrako-spec/Drakode/releases)
- Cada release se compila desde el código fuente en GitHub Actions ([release.yml](.github/workflows/release.yml)), nunca en un equipo personal.
- Cada petición de firma la aprueba a mano el responsable del proyecto.
- Cada release publica `SHA256SUMS.txt` con las huellas de todos los archivos.

Every release is built from source by GitHub Actions. Every signing request is manually approved.

## Roles

Drakode lo mantiene una sola persona. / Drakode is maintained by a single maintainer.

| Rol · Role | Quién · Who |
|---|---|
| Autor (committer) | [dvdrako-spec](https://github.com/dvdrako-spec) |
| Revisor (reviewer) | [dvdrako-spec](https://github.com/dvdrako-spec) |
| Aprobador de firma (approver) | [dvdrako-spec](https://github.com/dvdrako-spec) |

Los cambios de otras personas entran solo por *pull request* y los revisa el responsable antes de fusionarlos. Los cambios en los flujos de release, en esta política o en la configuración de firma también pasan por esa revisión. Las cuentas con acceso al repositorio y a SignPath usan autenticación en dos pasos.

Contributions from others are accepted only through reviewed pull requests. All accounts with access to the repository and to SignPath use multi-factor authentication.

## Privacidad · Privacy

Drakode solo se conecta a los equipos que el usuario configura (SSH, SFTP, RDP o web) y, al arrancar, a GitHub para comprobar si hay una versión nueva. No tiene telemetría ni analítica.

- **Comprobación de actualizaciones:** descarga `latest.json` de las Releases de este repositorio en GitHub. No envía ningún dato propio del usuario; GitHub ve la petición como cualquier descarga (dirección IP y agente HTTP). Se puede desactivar en **Ajustes › Acerca de**. Las actualizaciones solo se instalan si llevan la firma del proyecto.
- **Bitwarden (opcional):** si el usuario lo configura, Drakode llama al programa `bw` instalado en su equipo; no se conecta a ningún servicio por su cuenta.
- Política de privacidad de GitHub: https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement

Drakode only connects to the hosts the user configures and, at startup, to GitHub to check for a new version (download of `latest.json` from this repository's Releases; no user data is sent; it can be turned off in Settings › About). It has no telemetry or analytics.

## Incidentes · Incident response

Si se sospecha que un archivo firmado, el flujo de release, la cuenta del responsable o una petición de firma están comprometidos, se detiene la firma y la publicación, se investiga, se avisa a SignPath Foundation y se pide revocar el certificado si hace falta. Para informar de un problema, sigue [SECURITY.md](SECURITY.md).
