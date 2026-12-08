#!/bin/sh
# Run once on the server:  sudo sh /opt/durob/app/scripts/setup-cashier-pull.sh
#
# Every 2 minutes the server pulls what was pushed to GitHub, so the cashier program's updates
# (public/cashier-updates, pushed by `npm run release:cashier` in durob-cashier) reach it on their own. They are plain
# files the API serves as they are: nothing is built and nothing restarts. Changes to the API itself still need the
# usual build and restart (DEPLOY.md).
set -e
APP_DIR=/opt/durob/app

cat > /usr/local/sbin/durob-cashier-pull <<SCRIPT
#!/bin/sh
cd $APP_DIR || exit 0
owner=\$(stat -c %U .)
runuser -u "\$owner" -- git pull --ff-only --quiet
SCRIPT
chmod +x /usr/local/sbin/durob-cashier-pull

cat > /etc/systemd/system/durob-cashier-pull.service <<'UNIT'
[Unit]
Description=Durob: pull the cashier program updates from GitHub

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/durob-cashier-pull
UNIT

cat > /etc/systemd/system/durob-cashier-pull.timer <<'UNIT'
[Unit]
Description=Durob: pull the cashier program updates every 2 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=2min

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now durob-cashier-pull.timer
# A first pull now: it must pass without asking for a password, or the timer cannot pull on its own.
/usr/local/sbin/durob-cashier-pull
echo "تم: السيرفر يسحب تحديثات برنامج الكاشير من GitHub كل دقيقتين."
