#!/usr/bin/env bash
# Instala (o actualiza) en el servidor la tarea que lleva al panel los correos de clientes. Se ejecuta en el VPS, como
# root, desde una carpeta con este fichero y correos-clientes.py.
set -euo pipefail
cd "$(dirname "$0")"

install -m 700 correos-clientes.py /usr/local/sbin/escapes-correos-clientes.py

cat > /etc/systemd/system/escapes-correos-clientes.service <<'EOF'
[Unit]
Description=Correos de clientes al panel de la tienda
After=docker.service

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I /usr/local/sbin/escapes-correos-clientes.py
Nice=10
TimeoutStartSec=300
EOF

cat > /etc/systemd/system/escapes-correos-clientes.timer <<'EOF'
[Unit]
Description=Cada 2 minutos: correos de clientes al panel

[Timer]
OnBootSec=3min
OnUnitActiveSec=2min
AccuracySec=15s

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now escapes-correos-clientes.timer
systemctl start escapes-correos-clientes.service
journalctl -u escapes-correos-clientes.service -n 15 --no-pager
