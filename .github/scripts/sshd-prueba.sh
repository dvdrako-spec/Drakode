#!/usr/bin/env bash
# Servidor SSH de prueba para la CI (Linux): usuario «drakode» con contraseña
# y con una clave ed25519 protegida con frase de paso, en el puerto 2222.
# Deja en $GITHUB_ENV (o imprime) las variables DRAKODE_TEST_* que usa la
# prueba sftp_real de src-tauri/src/sftp.rs.
set -euo pipefail
PORT="${PORT:-2222}"
PASS="prueba-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
KEYPASS="frase-$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
DIR="${RUNNER_TEMP:-/tmp}/drakode-sshd"
rm -rf "$DIR" && mkdir -p "$DIR"

if ! command -v sshd >/dev/null && [ ! -x /usr/sbin/sshd ]; then
  sudo apt-get install -y -q openssh-server >/dev/null
fi
id drakode >/dev/null 2>&1 || sudo useradd -m -s /bin/bash drakode
echo "drakode:$PASS" | sudo chpasswd

# 2.5: archivos como administrador. «drakode» usa sudo con su contraseña y
# «drakode-libre» sin ella; «drakode-no» no puede.
for u in drakode-libre drakode-no; do
  id "$u" >/dev/null 2>&1 || sudo useradd -m -s /bin/bash "$u"
  echo "$u:$PASS" | sudo chpasswd
done
printf 'drakode ALL=(ALL) ALL\ndrakode-libre ALL=(ALL) NOPASSWD: ALL\n' | sudo tee /etc/sudoers.d/drakode-prueba >/dev/null
sudo chmod 440 /etc/sudoers.d/drakode-prueba
sudo install -d -m 700 /root/drakode-prueba
echo 'solo root' | sudo tee /root/drakode-prueba/secreto.conf >/dev/null
sudo chmod 600 /root/drakode-prueba/secreto.conf

ssh-keygen -q -t ed25519 -N "$KEYPASS" -C drakode-ci -f "$DIR/id_ed25519"
sudo install -d -m 700 -o drakode -g drakode /home/drakode/.ssh
sudo install -m 600 -o drakode -g drakode "$DIR/id_ed25519.pub" /home/drakode/.ssh/authorized_keys

ssh-keygen -q -t ed25519 -N "" -f "$DIR/host_ed25519"
SFTP=$(ls /usr/lib/openssh/sftp-server /usr/libexec/openssh/sftp-server 2>/dev/null | head -1 || true)
cat > "$DIR/sshd_config" <<CFG
Port $PORT
ListenAddress 127.0.0.1
HostKey $DIR/host_ed25519
PasswordAuthentication yes
KbdInteractiveAuthentication no
PubkeyAuthentication yes
UsePAM yes
PidFile $DIR/sshd.pid
Subsystem sftp $SFTP
CFG
sudo mkdir -p /run/sshd
sudo /usr/sbin/sshd -f "$DIR/sshd_config"
# Otro que solo admite teclado interactivo, como algunos equipos de red.
KIPORT=$((PORT + 1))
sed -e "s/^Port .*/Port $KIPORT/" -e "s/^PasswordAuthentication .*/PasswordAuthentication no/" \
  -e "s/^KbdInteractiveAuthentication .*/KbdInteractiveAuthentication yes/" -e "s/sshd.pid/sshd-ki.pid/" "$DIR/sshd_config" > "$DIR/sshd_config_ki"
sudo /usr/sbin/sshd -f "$DIR/sshd_config_ki"

# Un salto que solo deja pasar conexiones, sin terminal ni órdenes.
BPORT=$((PORT + 2))
cat > "$DIR/sshd_config_salto" <<CFG
Port $BPORT
ListenAddress 127.0.0.1
HostKey $DIR/host_ed25519
PidFile $DIR/sshd-salto.pid
AllowUsers drakode
PasswordAuthentication yes
PermitEmptyPasswords no
MaxAuthTries 4
UsePAM yes
AllowTcpForwarding local
AllowAgentForwarding no
GatewayPorts no
PermitTTY no
ForceCommand /bin/true
CFG
sudo /usr/sbin/sshd -f "$DIR/sshd_config_salto"

for i in $(seq 1 20); do
  (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null && break
  sleep 0.5
done

VARS="DRAKODE_TEST_HOST=127.0.0.1
DRAKODE_TEST_PORT=$PORT
DRAKODE_TEST_PORT_KI=$KIPORT
DRAKODE_TEST_USER=drakode
DRAKODE_TEST_HOP_PORT=$BPORT
DRAKODE_TEST_HOP_PASS=$PASS
DRAKODE_TEST_PASS=$PASS
DRAKODE_TEST_KEY=$DIR/id_ed25519
DRAKODE_TEST_KEYPASS=$KEYPASS"
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "::add-mask::$PASS"
  echo "::add-mask::$KEYPASS"
  echo "$VARS" >> "$GITHUB_ENV"
else
  echo "$VARS"
fi
