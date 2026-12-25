#!/bin/sh
# Independent core health watchdog: every 60s query the local status socket.
# Three consecutive failures (TUN/listener/service fault) trigger one guarded restart,
# with a 10 minute cooldown and skipped while any ctl holds the main lock or a reload
# transaction is in progress.

RUNTIME_DIR="/var/run/prism-rs"
SOCK="$RUNTIME_DIR/status.sock"
COOLDOWN_FILE="$RUNTIME_DIR/core-health.last_recover"
FAIL_FILE="$RUNTIME_DIR/core-health.fails"
LOCK_FILE="/var/lock/prism.lock"
CTL="/usr/libexec/prism-rs/prism-rs-ctl"
FAILS=0

core_running() {
	local p comm
	for p in $(pgrep -f "[-][d] ${RUNTIME_DIR} [-][f] ${RUNTIME_DIR}/[c]onfig[.]yaml" 2>/dev/null || true); do
		[ "$p" != "$$" ] || continue
		if [ -r "/proc/$p/comm" ]; then
			comm="$(cat "/proc/$p/comm" 2>/dev/null || true)"
			case "$comm" in
				sh|ash|bash|busybox|pgrep|pkill|prism-rs-ctl|luci-sysupgrade*) continue ;;
			esac
		fi
		return 0
	done
	return 1
}

lock_free() {
	( exec 9>"$LOCK_FILE"; flock -n 9 ) 2>/dev/null
}

health_ok() {
	[ -S "$SOCK" ] || return 1
	command -v curl >/dev/null 2>&1 || return 1
	local j
	j="$(curl --noproxy '*' --silent --max-time 5 --unix-socket "$SOCK" http://localhost/health 2>/dev/null)" || return 1
	[ -n "$j" ] || return 1
	printf '%s' "$j" | grep -q '"running":true' || return 1
	printf '%s' "$j" | grep -q '"serviceFault":false' || return 1
	if printf '%s' "$j" | grep -q '"tunEnabled":true'; then
		printf '%s' "$j" | grep -q '"tunReady":true' || return 1
	fi
	if [ "$ROLE" != "gateway" ]; then
		printf '%s' "$j" | grep -q '"tproxyReady":true' || return 1
	fi
	return 0
}

ROLE=$(uci -q get prism_rs.config.role 2>/dev/null)
[ -n "$ROLE" ] || ROLE=router

while true; do
	sleep 60
	[ -d /var/run/prism-rs/reload.tx ] && { FAILS=0; echo 0 > "$FAIL_FILE" 2>/dev/null; continue; }
	if ! core_running; then
		FAILS=0
		echo 0 > "$FAIL_FILE" 2>/dev/null || true
		continue
	fi
	if health_ok; then
		FAILS=0
		echo 0 > "$FAIL_FILE" 2>/dev/null || true
		continue
	fi
	# Do not fight an interactive config apply/download holding the ctl lock.
	lock_free || { continue; }
	FAILS=$((FAILS + 1))
	echo "$FAILS" > "$FAIL_FILE" 2>/dev/null || true
	logger -t prism "core-health: readiness check failed ($FAILS/3)"
	[ "$FAILS" -ge 3 ] || continue
	FAILS=0
	echo 0 > "$FAIL_FILE" 2>/dev/null || true
	now="$(date +%s 2>/dev/null || echo 0)"
	last=0
	[ -f "$COOLDOWN_FILE" ] && last="$(cat "$COOLDOWN_FILE" 2>/dev/null || echo 0)"
	case "$last" in ''|*[!0-9]*) last=0 ;; esac
	if [ "$now" -gt 0 ] && [ "$last" -gt 0 ] && [ $((now - last)) -lt 600 ]; then
		logger -t prism "core-health: restart suppressed by cooldown"
		continue
	fi
	echo "$now" > "$COOLDOWN_FILE" 2>/dev/null || true
	logger -t prism "core-health: 3 consecutive failures; restarting prism-rs"
	/etc/init.d/prism-rs restart >/dev/null 2>&1 || true
done