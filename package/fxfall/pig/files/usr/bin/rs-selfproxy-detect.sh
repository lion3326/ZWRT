#!/bin/sh
# rs-selfproxy-detect.sh — 旁路由上自动识别"自跑代理"的内网设备，并按 Prism RS 的 ACL 黑名单自动豁免（整机不代理）
# 用法: rs-selfproxy-detect.sh loop | once | probe <IP> | exempt <IP> | release <IP>
# 配置: /etc/rs-selfproxy-detect.conf（不建则用下面默认值）
#
# 判定依据（启发式）：某内网终端对外网的"活动连接"里，>=TOP_SHARE% 且 >=MIN_TOP_FLOWS 条集中在同一个外网IP:端口，
# 且该 IP:端口属于常见代理端口、活动连接总数 >= MIN_FLOWS、连续 HIT_STREAK 个采样周期都成立 → 判定自跑代理。
# monitor 模式只记日志不动配置；apply 模式自动写 ACL 黑名单并 fw-reload。

CONF=/etc/rs-selfproxy-detect.conf
[ -f "$CONF" ] && . "$CONF"

MODE="${MODE:-monitor}"                 # monitor=只记录不动作; apply=命中自动写 ACL
INTERVAL="${INTERVAL:-30}"              # 采样间隔(秒)
MIN_FLOWS="${MIN_FLOWS:-6}"             # 活动连接数下限
MIN_TOP_FLOWS="${MIN_TOP_FLOWS:-12}"    # 单一 目标IP:端口 连接数下限
TOP_SHARE="${TOP_SHARE:-55}"            # 单一 目标IP:端口 占比阈值(%)
HIT_STREAK="${HIT_STREAK:-3}"           # 连续命中几次才判定
MISS_STREAK="${MISS_STREAK:-10}"        # 连续未命中几次才撤销(自代理关掉/设备离线)
UNREACH_STREAK="${UNREACH_STREAK:-0}"   # 豁免设备连续多少次无有效外网连接后撤销；0=检测到一次就立即解除
LAN_CIDR="${LAN_CIDR:-}"  # 内网网段(仅支持 /24)，留空自动探测 LAN 口网段
INFRA_IPS="${INFRA_IPS:-}"  # 内网基础设施主机末段，不参与检测
PROXY_PORTS="${PROXY_PORTS:-443 8443 2053 2083 2087 2096 8080 8880 10000 10443 80}" # 常见的代理端口
STATE_DIR="${STATE_DIR:-/tmp/rs-selfproxy-detect}"
LOG="${LOG:-$STATE_DIR/detect.log}"

# UCI overrides: /etc/config/rs_selfproxy_detect (LuCI page writes here). Legacy conf is still sourced above.
uci_take() {
	v="$(uci -q get "rs_selfproxy_detect.settings.$1" 2>/dev/null)"
	[ -n "$v" ] && printf '%s' "$v"
}
if command -v uci >/dev/null 2>&1; then
	v="$(uci_take enabled)"; [ -n "$v" ] && ENABLED="$v"
	v="$(uci_take mode)"; [ -n "$v" ] && MODE="$v"
	v="$(uci_take interval)"; [ -n "$v" ] && INTERVAL="$v"
	v="$(uci_take min_flows)"; [ -n "$v" ] && MIN_FLOWS="$v"
	v="$(uci_take min_top_flows)"; [ -n "$v" ] && MIN_TOP_FLOWS="$v"
	v="$(uci_take top_share)"; [ -n "$v" ] && TOP_SHARE="$v"
	v="$(uci_take hit_streak)"; [ -n "$v" ] && HIT_STREAK="$v"
	v="$(uci_take miss_streak)"; [ -n "$v" ] && MISS_STREAK="$v"
	v="$(uci_take unreachable_streak)"; [ -n "$v" ] && UNREACH_STREAK="$v"
	v="$(uci_take lan_cidr)"; [ -n "$v" ] && LAN_CIDR="$v"
	v="$(uci_take infra_ips)"; [ -n "$v" ] && INFRA_IPS="$v"
	v="$(uci_take proxy_ports)"; [ -n "$v" ] && PROXY_PORTS="$v"
	v="$(uci_take state_dir)"; [ -n "$v" ] && STATE_DIR="$v"
	v="$(uci_take debug)"; [ -n "$v" ] && DEBUG="$v"
fi
if [ -z "$LAN_CIDR" ]; then
	_lan_ip="$(uci -q get network.lan.ipaddr 2>/dev/null | awk '{print $1}' | sed 's#/.*##')"
	case "$_lan_ip" in
		[0-9]*.[0-9]*.[0-9]*.[0-9]*) ;;
		*) _lan_ip="$(ip -4 addr show dev br-lan 2>/dev/null | sed -n 's/.*inet \([0-9.]*\)\/.*/\1/p' | head -n 1)" ;;
	esac
	case "$_lan_ip" in
		[0-9]*.[0-9]*.[0-9]*.[0-9]*) LAN_CIDR="$(printf '%s' "$_lan_ip" | awk -F. '{print $1"."$2"."$3".0/24"}')" ;;
		*) LAN_CIDR="192.168.1.0/24" ;;
	esac
fi
LOG="$STATE_DIR/detect.log"
CTL="/usr/libexec/prism-rs/prism-rs-ctl"
MARK="auto-selfproxy"
MARK_MANUAL="manual-selfproxy"
CONNTRACK="${CONNTRACK:-/proc/net/nf_conntrack}"

mkdir -p "$STATE_DIR/s"
chmod 700 "$STATE_DIR" 2>/dev/null

log() {
	msg="[$(date '+%F %T')] $*"
	echo "$msg" >> "$LOG"
	/usr/bin/logger -t rs-autodetect "$*" 2>/dev/null
	# 日志最多留 300 行
	[ -f "$LOG" ] && n=$(wc -l < "$LOG") && [ "$n" -gt 300 ] && sed -i "1,$((n-300))d" "$LOG"
}

# 组装 awk 用参数
V4PFX=$(printf '%s' "$LAN_CIDR" | awk -F'[./]' '{printf "%s.%s.%s.", $1, $2, $3}')
EXCL=""
for t in $INFRA_IPS; do EXCL="${EXCL:+$EXCL }${V4PFX}${t}"; done
ROUTER6=$(ip -6 addr show scope global 2>/dev/null | awk '{print $2}' | cut -d/ -f1 | tr '\n' ' ')
V6LAN=$(ip -6 route show table main dev br-lan 2>/dev/null | awk '$1 ~ /^[23]/ {print $1}' | tr '\n' ' ')

# 采样并输出: src total topdst topcnt topport ndistinct
sample() {
	awk -v v4pfx="$V4PFX" -v v6lan="$V6LAN" -v ex="$EXCL" -v r6="$ROUTER6" '
	function norm4(a,   g, n, i, o) {   # 取 v6 地址前 4 组并去前导零
		n = split(a, g, ":");
		if (n < 4) return "";
		o = "";
		for (i = 1; i <= 4; i++) {
			sub(/^0+/, "", g[i]); if (g[i] == "") g[i] = "0";
			o = o (i > 1 ? ":" : "") g[i];
		}
		return o;
	}
	function normf(a,   g, n, i, o) {   # v6 全 8 组归一化
		n = split(a, g, ":");
		o = "";
		for (i = 1; i <= n; i++) {
			sub(/^0+/, "", g[i]); if (g[i] == "") g[i] = "0";
			o = o (i > 1 ? ":" : "") g[i];
		}
		return o;
	}
	BEGIN {
		n = split(ex, e, " "); for (i = 1; i <= n; i++) EX[e[i]] = 1
		n = split(r6, r, " "); for (i = 1; i <= n; i++) if (r[i] != "") R6[normf(r[i])] = 1
		n = split(v6lan, p, " ");
		for (i = 1; i <= n; i++) {
			if (p[i] == "") continue;
			sub(/\/.*/, "", p[i]);
			if (index(p[i], "::") > 0) p[i] = substr(p[i], 1, index(p[i], "::") - 1) "::";
			P6[norm4(p[i])] = 1;
		}
	}
	{
		fam = $1;
		if (fam != "ipv4" && fam != "ipv6") next;
		src = ""; dst = ""; dp = "";
		for (i = 1; i <= NF; i++) {
			f = $i;
			if (src == "" && f ~ /^src=/) src = substr(f, 5);
			else if (dst == "" && f ~ /^dst=/) dst = substr(f, 5);
			else if (dp == "" && f ~ /^dport=/) dp = substr(f, 7);
		}
		if (src == "" || dst == "" || dp == "") next;
		if (fam == "ipv4") {
			if (index(src, v4pfx) != 1) next;
			if (src in EX) next;
			if (dst ~ /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|22[4-9]\.|23[0-9]\.|24[0-9]\.|25[0-5]\.)/) next;
		} else {
			if (!(norm4(src) in P6)) next;      # 源必须是本 LAN 前缀内的终端
			if (normf(src) in R6) next;        # 排除旁路由自身
			if (dst ~ /^(fe80|ff|fd|fc|::)/) next;
			if (norm4(dst) in P6) next;        # 目标是 LAN 内主机
		}
		if (dp == "53" || dp == "123") next;
		tot[src]++;
		nd[src SUBSEP dst] = 1;
		pd[src SUBSEP dst SUBSEP dp]++;
		if ($0 !~ /\[UNREPLIED\]/) live[src]++;
	}
	END {
		for (s in tot) {
			topd = ""; topc = 0; tops = ""; ndist = 0;
			for (k in pd) {
				if (index(k, s SUBSEP) != 1) continue;
				split(k, a, SUBSEP);
				if (pd[k] > topc) { topc = pd[k]; topd = a[2]; tops = a[3]; }
			}
			for (k in nd) {
				if (index(k, s SUBSEP) != 1) continue;
				ndist++;
			}
			printf "%s %d %s %d %s %d %d\n", s, tot[s], topd, topc, tops, ndist, live[s]+0;
		}
	}' "$CONNTRACK" 2>/dev/null
}

# 该 IP 是否已在 ACL 里（任意规则 或 旧版 bypass_lan_ips）
have_any_rule() {
	ip="$1"
	for i in $(uci show prism_rs 2>/dev/null | sed -n 's/^prism_rs\.@acl_rule\[\([0-9]*\)\]=acl_rule$/\1/p'); do
		[ "$(uci -q get prism_rs.@acl_rule[$i].cidr)" = "$ip" ] && return 0
	done
	for tok in $(uci -q get prism_rs.config.bypass_lan_ips 2>/dev/null); do
		[ "$tok" = "$ip" ] && return 0
		[ "$tok" = "$ip/32" ] && return 0
	done
	return 1
}

add_bypass() {
	ip="$1"; remark="${2:-$MARK}"
	[ "$(uci -q get prism_rs.config.acl_mode 2>/dev/null)" = "blacklist" ] || return 1
	uci add prism_rs acl_rule >/dev/null 2>&1 || return 1
	uci set "prism_rs.@acl_rule[-1].enabled=1"
	uci set "prism_rs.@acl_rule[-1].scope=lan"
	uci set "prism_rs.@acl_rule[-1].cidr=$ip"
	uci set "prism_rs.@acl_rule[-1].remark=$remark"
	uci commit prism_rs || return 1
	"$CTL" fw-reload >/dev/null 2>&1
	return 0
}

del_bypass() {
	ip="$1"
	def=0
	for i in $(uci show prism_rs 2>/dev/null | sed -n 's/^prism_rs\.@acl_rule\[\([0-9]*\)\]=acl_rule$/\1/p' | sort -rn); do
		[ "$(uci -q get prism_rs.@acl_rule[$i].cidr)" = "$ip" ] || continue
		rmk="$(uci -q get prism_rs.@acl_rule[$i].remark)"
		[ "$rmk" = "$MARK" ] || [ "$rmk" = "$MARK_MANUAL" ] || continue
		uci delete "prism_rs.@acl_rule[$i]" >/dev/null 2>&1 && def=1
	done
	[ "$def" = "1" ] || return 1
	uci commit prism_rs
	"$CTL" fw-reload >/dev/null 2>&1
	return 0
}

manual_exempt() {
	ip="$1"
	[ -n "$ip" ] || return 1
	if have_any_rule "$ip"; then
		echo "0 0 1 1 0" > "$STATE_DIR/s/$ip"
		log "手动豁免 $ip（已存在 ACL 规则，标记为手动锁定）"
		echo "exempted $ip"
		return 0
	fi
	if add_bypass "$ip" "$MARK_MANUAL"; then
		echo "0 0 1 1 0" > "$STATE_DIR/s/$ip"
		log "手动豁免 $ip → ACL 黑名单，RS 不再代理该设备"
		echo "exempted $ip"
		return 0
	fi
	echo "failed $ip（acl_mode 不是 blacklist 或写入失败）"
	return 1
}

probe_ip() {
	ip="$1"
	line="$(sample | awk -v target="$ip" '$1 == target')"
	[ -n "$line" ] || { echo "ip=$ip flows=0 eligible=0 reason=no_active_flows"; return 0; }
	# fields: src total topdst topcnt topport ndistinct
	set -- $line
	tot="$2"; topd="$3"; topc="$4"; topport="$5"; ndist="$6"; live="${7:-0}"
	share=0
	[ "$tot" -gt 0 ] && share=$((topc * 100 / tot))
	ok=0; reason=""
	if [ "$tot" -lt "$MIN_FLOWS" ]; then
		reason="flows_lt_min"
	elif [ "$topc" -lt "$MIN_TOP_FLOWS" ]; then
		reason="topcnt_lt_min"
	elif [ "$share" -lt "$TOP_SHARE" ]; then
		reason="share_lt_threshold"
	else
		case " $PROXY_PORTS " in
			*" $topport "*) ok=1; reason="ok" ;;
			*) reason="port_not_proxy" ;;
		esac
	fi
	echo "ip=$ip flows=$tot topcnt=$topc share=$share center=$topd:$topport dsts=$ndist live=$live eligible=$ok reason=$reason"
}

process() {
	ip="$1"; ok="$2"; detail="$3"; live="${4:-0}"
	f="$STATE_DIR/s/$ip"
	hits=0; miss=0; exempt=0; manual=0; down=0
	[ -f "$f" ] && read hits miss exempt manual down < "$f" 2>/dev/null
	case "$hits" in ''|*[!0-9]*) hits=0 ;; esac
	case "$miss" in ''|*[!0-9]*) miss=0 ;; esac
	[ "$exempt" = "1" ] || exempt=0
	[ "$manual" = "1" ] || manual=0
	case "$down" in ''|*[!0-9]*) down=0 ;; esac
	case "$live" in ''|*[!0-9]*) live=0 ;; esac

	if [ "$manual" = "1" ]; then
		# 手动豁免：锁定，不因未命中而自动撤销；仅手动解除时删除 ACL 规则
		hits=0; miss=0; exempt=1
	elif [ "$ok" = "1" ]; then
		hits=$((hits + 1)); miss=0
	elif [ "$ok" = "idle" ]; then
		# 完全没流量(待机/休眠/关机)：不算"自代理停了"，豁免保持不衰减；未豁免的命中计数清零
		[ "$exempt" = "1" ] || hits=0
	else
		hits=0; miss=$((miss + 1))
	fi

	if [ "$manual" = "0" ] && [ "$exempt" = "0" ] && [ "$hits" -ge "$HIT_STREAK" ]; then
		if have_any_rule "$ip"; then
			exempt=1
			log "$ip 命中自代理特征($detail)，已存在同 IP 的 ACL 规则，直接接管状态(exempt)"
		elif [ "$MODE" = "apply" ]; then
			if add_bypass "$ip"; then
				exempt=1
				log "自动豁免 $ip ($detail) → ACL 黑名单，RS 不再代理该设备"
			else
				log "自动豁免 $ip 失败（acl_mode 不是 blacklist？）($detail)"
			fi
		elif [ "$hits" -eq "$HIT_STREAK" ]; then
			log "[monitor] 候选自代理设备 $ip ($detail)"
		fi
	fi

	if [ "$manual" = "0" ] && [ "$exempt" = "1" ] && [ "$miss" -ge "$MISS_STREAK" ]; then
		if del_bypass "$ip"; then
			log "撤销豁免 $ip（连续 $miss 个周期无自代理特征）"
		fi
		hits=0; miss=0; exempt=0; down=0
	fi

	# 豁免设备外网连通性兜底：连续无有效外网连接（无活动/仅未回复）达到阈值即撤销豁免
	if [ "$exempt" = "1" ]; then
		if [ "$ok" != "idle" ] && [ "$live" -ge 1 ]; then
			down=0
		else
			down=$((down + 1))
			limit="$UNREACH_STREAK"
			case "$limit" in ''|*[!0-9]*) limit=0 ;; esac
			[ "$limit" -le 0 ] && limit=1
			if [ "$down" -ge "$limit" ]; then
				if del_bypass "$ip"; then
					log "撤销豁免 $ip（外网不通：连续 $down 个周期无有效外网连接，阈值 $UNREACH_STREAK）"
				else
					log "撤销豁免 $ip 状态（外网不通，但未找到可删除的 ACL 规则）"
				fi
				hits=0; miss=0; exempt=0; manual=0; down=0
			fi
		fi
	else
		down=0
	fi

	echo "$hits $miss $exempt $manual $down" > "$f"
}

tick() {
	LOCK="$STATE_DIR/lock"
	mkdir "$LOCK" 2>/dev/null || return 0
	trap 'rmdir "$LOCK" 2>/dev/null' EXIT INT TERM

	seen=""
	stats=$(sample)
	# 1) 先处理本轮采样到的
	if [ -n "$stats" ]; then
		echo "$stats" | while read -r ip tot topdst topcnt topport ndist live; do
			[ -n "$ip" ] || continue
			seen="$seen $ip"
			share=0
			[ "$tot" -gt 0 ] && share=$((topcnt * 100 / tot))
			ok=0
			if [ "$tot" -ge "$MIN_FLOWS" ] && [ "$topcnt" -ge "$MIN_TOP_FLOWS" ] && [ "$share" -ge "$TOP_SHARE" ]; then
				case " $PROXY_PORTS " in
					*" $topport "*) ok=1 ;;
				esac
			fi
			detail="flows=$tot center=${topdst}:${topport} ${topcnt}/${tot}(${share}%) dsts=$ndist"
			if [ "$ok" = "1" ]; then
				printf '%s\n' "$ip $detail" >> "$STATE_DIR/cand.$$"
			fi
			echo "$ip $ok ${live:-0} $detail"
		done > "$STATE_DIR/tick.$$"
	fi

	# 2) 合并本轮结果与已有状态，统一更新
	now_list=""
	if [ -f "$STATE_DIR/tick.$$" ]; then
		while read -r ip ok live rest; do
			[ -n "$ip" ] || continue
			now_list="$now_list $ip"
			process "$ip" "$ok" "$rest" "$live"
		done < "$STATE_DIR/tick.$$"
	fi
	for d in "$STATE_DIR/s/"*; do
		[ -f "$d" ] || continue
		ip=$(basename "$d")
		case " $now_list " in
			*" $ip "*) continue ;;
		esac
		process "$ip" idle "无活动连接" 0
	done

	# 汇总一行心跳
	cands=""
	[ -f "$STATE_DIR/cand.$$" ] && cands=$(awk '{print $1}' "$STATE_DIR/cand.$$" | tr '\n' ' ')
	[ "$DEBUG" = "1" ] && [ -f "$STATE_DIR/tick.$$" ] && cp "$STATE_DIR/tick.$$" "$STATE_DIR/last_tick"
	rm -f "$STATE_DIR/tick.$$" "$STATE_DIR/cand.$$"
	log "heartbeat mode=$MODE cands=[${cands% }]"
	rmdir "$LOCK" 2>/dev/null
	trap - EXIT INT TERM
}

case "$1" in
	once) tick ;;
	probe)
		[ -n "$2" ] || { echo "usage: $0 probe <IP>"; exit 1; }
		probe_ip "$2"
		;;
	exempt)
		# 手动豁免：rs-selfproxy-detect.sh exempt <IP>
		[ -n "$2" ] || { echo "usage: $0 exempt <IP>"; exit 1; }
		manual_exempt "$2"
		;;
	release)
		# 手动立即放出：rs-selfproxy-detect.sh release <IP>
		[ -n "$2" ] || { echo "usage: $0 release <IP>"; exit 1; }
		if del_bypass "$2"; then
			log "手动释放 $2（删除 remark=$MARK/$MARK_MANUAL 的 ACL 规则并 fw-reload）"
			rm -f "$STATE_DIR/s/$2"
			echo "released $2"
		else
			echo "no auto rule for $2"
		fi
		;;
	loop)
		while :; do
			tick
			sleep "$INTERVAL"
		done
		;;
	*) echo "usage: $0 loop|once|probe <IP>|exempt <IP>|release <IP>" ;;
esac