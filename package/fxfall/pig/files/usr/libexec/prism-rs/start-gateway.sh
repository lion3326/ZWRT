# start-gateway.sh —— 被 /etc/init.d/prism-rs 在 role=gateway 时 source。
#
# 主路由场景：只跑核心本体，不做透明代理劫持：
#   * 不调用 prism-rs-ctl prepare/post-up（不建 nft 链、不改策略路由、不劫持 DNS）
#   * dataplane_mode=tun 用 profiles/lab-tun.yaml（建 TUN、auto-route 关）
#     其它模式用 profiles/lab.yaml（不建 TUN）
#   * 写 $RUNTIME/no-ctl 哨兵：hotplug / fw-heal 看到它就跳过 post-up，
#     避免 prism9 一出现就把 br-lan 的 TCP 全 tproxy 到没人监听的 :7893
#   * 环境变量照读 uci：hw_sec / ktls / ktls_splice / tls13_* / quic_*

RUNTIME_DIR="${RUNTIME_DIR:-/var/run/prism-rs}"
CORE_BIN="/etc/prism-rs/core/concord"

start_gateway_service() {
	local hw_sec ktls ktls_splice tls13_hello tls13_ciphers tls13_cipher_mode
	local quic_rx_batch quic_stream_borrow quic_tx_arena core_env="" dataplane_mode profile
	local want_dev cur_dev tmp core_lib core_ui memory_limit_mode memory_limit_mb mem_args=""

	config_load prism_rs
	config_get_bool enabled config enabled 1
	if [ "$enabled" -ne 1 ]; then
		return 0
	fi

	config_get memory_limit_mode config memory_limit_mode 'custom'
	config_get memory_limit_mb config memory_limit_mb '100'
	case "$memory_limit_mode" in
		off|auto|custom) ;;
		*) memory_limit_mode='custom' ;;
	esac
	case "$memory_limit_mb" in
		''|*[!0-9]*) memory_limit_mb=100 ;;
	esac
	if [ "$memory_limit_mb" -lt 16 ]; then
		memory_limit_mb=16
	elif [ "$memory_limit_mb" -gt 4096 ]; then
		memory_limit_mb=4096
	fi
	case "$memory_limit_mode" in
		off) mem_args="" ;;
		auto) mem_args="--memory-limit auto --memory-report-only" ;;
		custom) mem_args="--memory-limit $((memory_limit_mb * 1048576)) --memory-report-only" ;;
	esac

	config_get dataplane_mode config dataplane_mode 'tun'
	profile="/etc/prism-rs/profiles/lab.yaml"
	[ "$dataplane_mode" = "tun" ] && profile="/etc/prism-rs/profiles/lab-tun.yaml"

	# 网卡名以 profile 为准：只有 profile 里完全没有 device 行时才用 uci 兜底插入，
	# 已有该行就原样保留（尊重手改），两边不一致时只告警、不动文件 —— 否则每次启动
	# 都会静默覆盖用户手改的 lab-tun.yaml。
	if [ "$dataplane_mode" = "tun" ] && [ -s "$profile" ]; then
		want_dev="$(uci -q get prism_rs.config.tun_device)"
		if echo "$want_dev" | grep -Eq '^[A-Za-z0-9._-]{1,15}$'; then
			cur_dev="$(sed -n 's/^[[:space:]]*device:[[:space:]]*\([A-Za-z0-9._-]*\).*/\1/p' "$profile" | head -n1)"
			if [ -z "$cur_dev" ]; then
				if grep -Eq '^tun:[[:space:]]*$' "$profile"; then
					[ -f "$profile.bak-name" ] || cp -f "$profile" "$profile.bak-name"
					tmp="$profile.tmp.$$"
					if awk -v d="$want_dev" '{ print } /^tun:[[:space:]]*$/ && !done { print "  device: " d; done=1 }' "$profile" > "$tmp"; then
						chmod 0644 "$tmp"
						mv -f "$tmp" "$profile"
						logger -t prism-rs "gateway: profile had no tun.device, inserted '$want_dev' (from uci)"
					else
						rm -f "$tmp"
					fi
				else
					logger -t prism-rs "gateway: profile has no tun section, cannot apply '$want_dev'"
				fi
			elif [ "$want_dev" != "$cur_dev" ]; then
				logger -t prism-rs "gateway: profile keeps tun.device '$cur_dev' (uci '$want_dev' ignored; edit the profile to rename)"
			fi
		elif [ -n "$want_dev" ]; then
			logger -t prism-rs "gateway: invalid tun_device '$want_dev', keep profile value"
		fi
	fi

	config_get_bool hw_sec config hw_sec 1
	config_get_bool ktls config ktls 1
	config_get_bool ktls_splice config ktls_splice 0
	config_get_bool tls13_hello config tls13_hello 0
	config_get tls13_ciphers config tls13_ciphers ''
	config_get tls13_cipher_mode config tls13_cipher_mode 'prefer'
	config_get_bool quic_rx_batch config quic_rx_batch 0
	config_get_bool quic_stream_borrow config quic_stream_borrow 0
	config_get_bool quic_tx_arena config quic_tx_arena 0

	[ -x "$CORE_BIN" ] || { logger -t prism-rs "gateway: core missing: $CORE_BIN"; return 1; }
	[ -s "$profile" ] || { logger -t prism-rs "gateway: profile missing: $profile"; return 1; }

	mkdir -p "$RUNTIME_DIR"
	touch "$RUNTIME_DIR/no-ctl"
	cp -f "$profile" "$RUNTIME_DIR/config.yaml" 2>/dev/null || return 1

	# r51: 库路径与面板 UI 目录自己兜一层，不再依赖调用方（init.d）先 export。
	# 单独 source 本脚本、或换 role 手动调试时会缺这两项，现象是核心报
	# "libstdc++.so.6: cannot open shared object"、9090 的 /ui 变 404。
	core_lib="/etc/prism-rs/core/lib"
	core_ui="${CONCORD_UI_DIR:-}"
	if [ -z "$core_ui" ]; then
		if [ ! -e "$RUNTIME_DIR/ui" ] && [ -d /etc/prism-rs/ui ]; then
			ln -sfn /etc/prism-rs/ui "$RUNTIME_DIR/ui" 2>/dev/null
		fi
		[ -d "$RUNTIME_DIR/ui" ] && core_ui="$RUNTIME_DIR/ui"
	fi

	[ "$hw_sec" -eq 0 ] && core_env="CONCORD_ZXSEC=0"
	[ "$quic_rx_batch" -eq 1 ] && core_env="${core_env:+$core_env }ZXSEC_QUIC_RX_BATCH=1"
	[ "$quic_stream_borrow" -eq 1 ] && core_env="${core_env:+$core_env }ZXSEC_QUIC_STREAM_BORROW=1"
	[ "$quic_tx_arena" -eq 1 ] && core_env="${core_env:+$core_env }ZXSEC_QUIC_TX_ARENA=1"
	[ "$ktls" -eq 1 ] && core_env="${core_env:+$core_env }CONCORD_KTLS=1"
	[ "$ktls" -eq 1 ] && [ "$ktls_splice" -eq 1 ] && core_env="${core_env:+$core_env }CONCORD_KTLS_SPLICE=1"
	[ "$tls13_hello" -eq 1 ] && core_env="${core_env:+$core_env }CONCORD_TLS13_HELLO=1"
	[ -n "$tls13_ciphers" ] && core_env="${core_env:+$core_env }CONCORD_TLS13_CIPHERS=$(printf '%s' "$tls13_ciphers" | tr ' ' ',')"
	[ "$tls13_cipher_mode" = "force" ] && core_env="${core_env:+$core_env }CONCORD_TLS13_CIPHER_MODE=force"

	# r51: 显式写进 procd env，避免"碰巧继承到"才算正常
	if [ -d "$core_lib" ]; then
		core_env="${core_env:+$core_env }LD_LIBRARY_PATH=$core_lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
	fi
	[ -n "$core_ui" ] && core_env="${core_env:+$core_env }CONCORD_UI_DIR=$core_ui"
	core_env="${core_env:+$core_env }CONCORD_STATUS_SOCKET=$RUNTIME_DIR/status.sock"

	logger -t prism-rs "gateway: starting core (mode=$dataplane_mode profile=$profile, no post-up): hw_sec=$hw_sec ktls=$ktls memory_limit=$memory_limit_mode/$memory_limit_mb"

	procd_open_instance "core"
	procd_set_param command "$CORE_BIN" run -d "$RUNTIME_DIR" -f "$RUNTIME_DIR/config.yaml" $mem_args
	[ -n "$core_env" ] && procd_set_param env $core_env
	procd_set_param limits nofile="65535 65535"
	procd_set_param respawn 3600 5 5
	procd_set_param stdout 1
	procd_set_param stderr 1
	procd_close_instance
	return 0
}

start_gateway_service
