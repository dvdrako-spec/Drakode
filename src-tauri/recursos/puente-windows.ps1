# Drakode: prepara este Windows como puente. Se pega en PowerShell como administrador.
# - Instala el servidor SSH de Microsoft y lo deja arrancando solo.
# - Crea el usuario local "drakode", sin permisos de administrador. Por SSH solo
#   entra el, y solo para pasar conexiones: no abre consola ni copia archivos.
# - El cortafuegos lo limita a la red local de este equipo.
# Para quitarlo todo: Prepare-Bridge -Remove
function Prepare-Bridge {
  param([System.Security.SecureString]$Password, [switch]$Remove)
  $ErrorActionPreference = 'Stop'
  $user = 'drakode'
  $rule = 'Drakode puente SSH'
  $dir = Join-Path $env:ProgramData 'ssh'
  $conf = Join-Path $dir 'sshd_config'
  $keep = Join-Path $dir 'sshd_config.antes-de-drakode'
  # Reglas que dejan entrar al servidor SSH desde cualquier sitio: la de Windows y la
  # del instalador de Microsoft (winget), que tiene por nombre un GUID.
  function Get-OpenRules {
    Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue
    Get-NetFirewallRule -DisplayName 'OpenSSH SSH Server*' -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'OpenSSH-Server-In-TCP' }
  }
  $me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host 'Abre PowerShell como administrador (clic derecho, Ejecutar como administrador) y pegalo otra vez.' -ForegroundColor Yellow
    return
  }
  if ($Remove) {
    Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    Get-OpenRules | Enable-NetFirewallRule
    if (Get-Service sshd -ErrorAction SilentlyContinue) { Stop-Service sshd; Set-Service sshd -StartupType Manual }
    if (Test-Path $keep) { Move-Item $keep $conf -Force }
    if (Get-LocalUser $user -ErrorAction SilentlyContinue) { Remove-LocalUser $user }
    Write-Host 'Quitado: el puente ya no esta activo.' -ForegroundColor Green
    return
  }

  # Si ya hay un servidor SSH con usuarios permitidos a mano, no se toca. La linea
  # AllowGroups con "openssh users" la trae Windows de serie (11 24H2 y Server 2025).
  if ((Test-Path $conf) -and -not (Test-Path $keep)) {
    $own = Select-String -Path $conf -Pattern '^\s*(AllowUsers|AllowGroups)\s' | Where-Object { $_.Line -notmatch '^\s*AllowGroups\s+administrators\s+"openssh users"\s*$' }
    if ($own) {
      Write-Host "Este equipo ya tiene un servidor SSH configurado a mano ($conf). No he cambiado nada." -ForegroundColor Yellow
      return
    }
  }

  Write-Host '1 de 4  Servidor SSH (la primera vez puede tardar unos minutos)...'
  if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
    # Primero el instalador de Microsoft, que no depende de Windows Update.
    if (Get-Command winget -ErrorAction SilentlyContinue) {
      Write-Host '        Con winget...'
      try {
        $ErrorActionPreference = 'Continue'
        winget install --id Microsoft.OpenSSH.Preview -e --source winget --silent --accept-package-agreements --accept-source-agreements --disable-interactivity | Out-Null
      } catch { Write-Host "        winget: $_" } finally { $ErrorActionPreference = 'Stop' }
    }
  }
  if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
    Write-Host '        Con Windows Update (como mucho 10 minutos)...'
    $job = Start-Job { Get-WindowsCapability -Online -Name 'OpenSSH.Server*' | Select-Object -First 1 | ForEach-Object { Add-WindowsCapability -Online -Name $_.Name } }
    $null = Wait-Job $job -Timeout 600
    Remove-Job $job -Force
  }
  if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) {
    throw 'No se ha podido instalar el servidor SSH. Comprueba que hay internet y que la VPN esta desconectada. A mano: winget install --id Microsoft.OpenSSH.Preview -e , y pega otra vez este texto.'
  }

  Write-Host '2 de 4  Usuario drakode...'
  while (-not $Password -or $Password.Length -eq 0) { $Password = Read-Host 'Inventa una contrasena para el puente (la pondras en Drakode)' -AsSecureString }
  if (Get-LocalUser $user -ErrorAction SilentlyContinue) {
    Set-LocalUser $user -Password $Password
  } else {
    New-LocalUser $user -Password $Password -PasswordNeverExpires -Description 'Puente SSH de Drakode' | Out-Null
  }
  $users = Get-LocalGroup -SID 'S-1-5-32-545'
  if (-not (Get-LocalGroupMember $users -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "*\$user" })) { Add-LocalGroupMember $users -Member $user }

  Write-Host '3 de 4  Configuracion...'
  # Al arrancar la primera vez crea sus claves y su configuracion.
  Start-Service sshd
  if ((Test-Path $conf) -and -not (Test-Path $keep)) { Copy-Item $conf $keep }
  $lines = @(
    '# Escrito por Drakode. La configuracion anterior esta en sshd_config.antes-de-drakode',
    "AllowUsers $user",
    'PasswordAuthentication yes',
    'PermitEmptyPasswords no',
    'MaxAuthTries 4',
    'AllowTcpForwarding local',
    'AllowAgentForwarding no',
    'GatewayPorts no',
    'PermitTTY no',
    'ForceCommand cmd.exe /c exit 0',
    'ClientAliveInterval 30',
    'ClientAliveCountMax 4'
  )
  [IO.File]::WriteAllLines($conf, $lines, (New-Object Text.UTF8Encoding($false)))
  $sshd = (Get-CimInstance Win32_Service -Filter "Name='sshd'").PathName.Trim('"')
  & $sshd -t
  if ($LASTEXITCODE -ne 0) { throw 'La configuracion del servidor SSH no es valida.' }
  Set-Service sshd -StartupType Automatic
  Restart-Service sshd

  Write-Host '4 de 4  Cortafuegos...'
  # Las que vienen con el servidor dejan entrar desde cualquier sitio (tambien desde la VPN): se cambian por una de la red local.
  Get-OpenRules | Disable-NetFirewallRule
  Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -DisplayName $rule -Direction Inbound -Action Allow -Protocol TCP -LocalPort 22 -RemoteAddress LocalSubnet -Profile Any | Out-Null

  $ips = Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' }
  Write-Host ''
  Write-Host 'Listo. En Drakode pon esta direccion y la contrasena que has inventado:' -ForegroundColor Green
  foreach ($i in $ips) { Write-Host ('  ' + $i.IPAddress + '   (' + $i.InterfaceAlias + ')') }
  Write-Host ('  o el nombre del equipo: ' + $env:COMPUTERNAME)
}
if (-not $DrakodeOnlyLoad) { Prepare-Bridge }
