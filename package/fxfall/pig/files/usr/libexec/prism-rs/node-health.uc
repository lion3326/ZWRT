// node-health.uc — Prism RS 节点健康守护
//
// 做三件事：
//  1) 真实拨号失败反馈：监听 mihomo 日志里的 503/504、TLS EOF、reset、timeout 等，
//     按当前出站链定位叶子节点，连续失败达到阈值后隔离 10 分钟并触发重选。
//  2) 可用性优先评分：隔离节点；对候选节点结合实时延迟、近期失败次数、
//     lite 测速结果里的丢包/抖动/高丢包标注，选出综合分最优节点；
//     通过控制器 PUT 策略组的 fixed 节点生效。
//  3) fallback 兜底：优选组没有可用候选时，自动切到 🇺🇸美国节点 / 🇭🇰香港节点 /
//     ♻️自动选择 等备用组；优选有健康候选后再自动切回。
//
// 状态文件：/var/run/prism-rs/node-health.json
// 手动在面板选了其它组/节点时不干预（只接管优选组、备用组以及本脚本上次接管的选择）。

let fs = require("fs");

let MAIN_GROUP = "🚀节点选择";
let PREFERRED_GROUP = "⚡测速优选-url-test";
let BANGUARD_PIN = "/var/run/prism-rs-banguard.pin";
let BACKUP_GROUPS = ["🇺🇸美国节点", "🇭🇰香港节点", "♻️自动选择"];
let CFG = "/etc/config/prism_rs";
let STATE = "/var/run/prism-rs/node-health.json";
let SEEN = "/var/run/prism-rs/node-health.seen";
let TMP_PX = "/tmp/nh.px";
let TMP_LOG = "/tmp/nh.log";
let TMP_DELAY = "/tmp/nh.delay";
let TMP_TSV = "/tmp/nh.tsv";
let TMP_PUT = "/tmp/nh.put";
let TMP_CODE = "/tmp/nh.code";
let POLL_MS = 2000;
let SAVE_EVERY = 15;

let cfg = {
	ctrl: "9090",
	ban_action: "exclude",
	health_enabled: "1",
	fail_threshold: 3,
	error_window: 90,
	cooldown: 600,
	eval_interval: 60,
	probe_url: "http://google.com/generate_204",
	probe_timeout: 4000,
	error_penalty: 5000,
	loss_penalty: 50,
	primary_group: "",
	backup_groups: ""
};

function sh(c) { system(c); return true; }
function now() { let t = time(); return t == null ? 0 : +t; }
function rd(p) {
	let s = null;
	try { s = fs.readfile(p); } catch (e) { return ""; }
	return s == null ? "" : "" + s;
}
function trimr(s) { return replace("" + s, /[\r\n]+$/, ""); }
function jesc(s) { return replace("" + s, /[\\"]/g, function(c) { return "\\" + c; }); }
function log(msg) {
	let m = replace("" + msg, /['\\]/g, "");
	sh(sprintf("logger -t prism-health '%s'", m));
}
function enc(s) {
	let out = "";
	for (let i = 0; i < length(s); i++) {
		let c = substr(s, i, 1), n = ord(c);
		if ((n >= 48 && n <= 57) || (n >= 65 && n <= 90) || (n >= 97 && n <= 122) ||
		    n == 45 || n == 46 || n == 95 || n == 126) out += c;
		else out += sprintf("%%%02X", n);
	}
	return out;
}
function iv(v, def, lo, hi) {
	if (v == null || v == "") return def;
	let n = +v;
	if (n != n) return def;
	n = n - (n % 1);
	if (n < lo) n = lo;
	if (n > hi) n = hi;
	return n;
}
function nval(v) {
	if (v == null || v == "") return -1;
	let n = +v;
	if (n != n) return -1;
	return n;
}

// ---------------- config ----------------
function load_cfg() {
	let raw = rd(CFG);
	let o = {
		ctrl: "9090",
		ban_action: "exclude",
		health_enabled: "1",
		fail_threshold: 3,
		error_window: 90,
		cooldown: 600,
		eval_interval: 60,
		probe_url: "http://google.com/generate_204",
		probe_timeout: 4000,
		error_penalty: 5000,
		loss_penalty: 50,
		primary_group: "",
		backup_groups: ""
	};
	let sec = "";
	for (let ln in split(raw, "\n")) {
		ln = trim(ln);
		if (length(ln) == 0 || substr(ln, 0, 1) == "#") continue;
		if (substr(ln, 0, 7) == "config ") {
			let p = split(ln, " ");
			sec = p[1] == null ? "" : p[1];
			if (sec == "main") sec = "config";
			continue;
		}
		if (substr(ln, 0, 7) != "option ") continue;
		let q = split(ln, "'");
		if (length(q) < 2) continue;
		let k = trim(substr(q[0], 7));
		let v = q[1];
		if (sec == "config") {
			if (k == "ctrl_port") o.ctrl = v;
			else if (k == "mixed_port") o.mixed = v;
		} else if (sec == "speedtest") {
			if (k == "ban_action") o.ban_action = v;
			else if (k == "health_enabled") o.health_enabled = v;
			else if (k == "health_fail_threshold") o.fail_threshold = iv(v, 3, 2, 10);
			else if (k == "health_error_window") o.error_window = iv(v, 90, 10, 3600);
			else if (k == "health_cooldown") o.cooldown = iv(v, 600, 30, 86400);
			else if (k == "health_eval_interval") o.eval_interval = iv(v, 60, 10, 3600);
			else if (k == "health_probe_url") o.probe_url = v;
			else if (k == "health_probe_timeout") o.probe_timeout = iv(v, 4000, 1000, 15000);
			else if (k == "health_error_penalty") o.error_penalty = iv(v, 5000, 0, 60000);
			else if (k == "health_loss_penalty") o.loss_penalty = iv(v, 50, 0, 1000);
			else if (k == "health_primary_group") o.primary_group = v;
			else if (k == "health_backup_groups") o.backup_groups = v;
		}
	}
	if (o.health_enabled != "0") o.health_enabled = "1";
	if (o.ban_action != "mark") o.ban_action = "exclude";
	return o;
}

// ---------------- state ----------------
function load_state() {
	let raw = rd(STATE);
	let o = null;
	if (length(raw) > 0) {
		try { o = json(raw); } catch (e) { o = null; }
	}
	if (o == null || type(o) != "object") o = {};
	if (o.nodes == null || type(o.nodes) != "object") o.nodes = {};
	if (o.managed_choice == null) o.managed_choice = "";
	if (o.backup_active == null) o.backup_active = 0;
	if (o.last_eval == null) o.last_eval = 0;
	if (o.reselect == null) o.reselect = 0;
	if (o.primary_pick == null) o.primary_pick = "";
	if (o.backup_pick == null) o.backup_pick = "";
	if (o.last_switch_ts == null) o.last_switch_ts = 0;
	return o;
}
function save_state(s) {
	s.updated = now();
	let tmp = STATE + ".tmp";
	try {
		fs.writefile(tmp, sprintf("%J\n", s));
		fs.rename(tmp, STATE);
	} catch (e) {
		sh("cp -f " + tmp + " " + STATE + " 2>/dev/null");
	}
	return true;
}

// ---------------- controller ----------------
function fetch_proxies() {
	sh(sprintf("curl -s --max-time 4 'http://127.0.0.1:%s/proxies' -o %s 2>/dev/null", cfg.ctrl, TMP_PX));
	let raw = rd(TMP_PX);
	if (length(raw) == 0) return null;
	let o = null;
	try { o = json(raw); } catch (e) { o = null; }
	if (o == null || o.proxies == null || type(o.proxies) != "object") return null;
	return o.proxies;
}
function is_group_type(t) {
	return t == "Selector" || t == "URLTest" || t == "Fallback" || t == "LoadBalance" || t == "Relay";
}
function resolve_leaf(name, px) {
	if (name == null) return "";
	let n = "" + name;
	let i = 0;
	while (px[n] != null && i < 10) {
		let p = px[n];
		if (p.type == null || !is_group_type("" + p.type)) break;
		if (p.now == null || "" + p.now == "") return "";
		n = "" + p.now;
		i++;
	}
	if (px[n] == null) return "";
	let t = px[n].type == null ? "" : "" + px[n].type;
	if (t == "Direct" || t == "Reject" || t == "Compatible" || t == "Pass" || t == "Selector" || t == "URLTest" || t == "Fallback" || t == "LoadBalance" || t == "Relay") return "";
	return n;
}
function put_proxy(group, name) {
	try { fs.writefile(TMP_PUT, sprintf('{"name":"%s"}', jesc(name))); } catch (e) { return "ERR"; }
	sh(sprintf("curl -s --max-time 5 -o /dev/null -w '%%{http_code}' -X PUT -H 'Content-Type: application/json' --data-binary @%s 'http://127.0.0.1:%s/proxies/%s' > %s 2>/dev/null",
		TMP_PUT, cfg.ctrl, enc(group), TMP_CODE));
	let code = trim(rd(TMP_CODE));
	if (length(code) == 0) code = "ERR";
	return code;
}

// ---------------- logs ----------------
function line_group(line) {
	let a = index(line, "dial ");
	if (a < 0) return "";
	let rest = substr(line, a + 5);
	let b = index(rest, " (match");
	if (b > 0) return trim(substr(rest, 0, b));
	let sp = split(rest, " ");
	return sp[0] == null ? "" : sp[0];
}
function is_fail_line(line) {
	if (index(line, "mihomo[") < 0) return false;
	if (index(line, "[WARNING]") < 0 && index(line, "[ERROR]") < 0) return false;
	if (index(line, "dial ") < 0 || index(line, "error:") < 0) return false;
	let keys = [
		"unexpected status: 502", "unexpected status: 503", "unexpected status: 504",
		"unexpected eof", "TLS handshake", "connection reset",
		"i/o timeout", "context deadline exceeded", "no route to host",
		"network is unreachable", "broken pipe", "timeout"
	];
	for (let k in keys) {
		if (index(line, k) >= 0) return true;
	}
	return false;
}
function fail_weight(line) {
	if (index(line, "unexpected status: 503") >= 0 || index(line, "unexpected status: 504") >= 0 || index(line, "unexpected status: 502") >= 0) return 2;
	return 1;
}
function record_failure(state, leaf, nowt, line) {
	let n = state.nodes[leaf];
	if (n == null || type(n) != "object") n = {};
	if (n.quarantine_until == null) n.quarantine_until = 0;
	if (n.strikes == null) n.strikes = 0;
	if (n.last_error_ts == null) n.last_error_ts = 0;
	if (n.errors == null) n.errors = 0;
	if (n.total_errors == null) n.total_errors = 0;
	if (n.last_error_ts > 0 && nowt - n.last_error_ts > 21600) n.strikes = 0;
	if (nowt - n.last_error_ts > cfg.error_window) n.errors = 0;
	let w = fail_weight(line);
	n.errors = (n.errors == null ? 0 : n.errors) + w;
	n.total_errors = (n.total_errors == null ? 0 : n.total_errors) + 1;
	n.last_error_ts = nowt;
	let a = index(line, "--> ");
	if (a >= 0) {
		let rest = substr(line, a + 4);
		let b = index(rest, " error:");
		n.last_target = b > 0 ? substr(rest, 0, b) : substr(rest, 0, 80);
	}
	state.nodes[leaf] = n;
	if (n.errors >= cfg.fail_threshold && n.quarantine_until <= nowt) {
		n.strikes = (n.strikes == null ? 0 : n.strikes) + 1;
		let cd = cfg.cooldown;
		let i = 1;
		while (i < n.strikes && cd < cfg.cooldown * 24) {
			cd = cd * 2;
			i++;
		}
		if (cd > cfg.cooldown * 24) cd = cfg.cooldown * 24;
		n.quarantine_until = nowt + cd;
		state.nodes[leaf] = n;
		state.reselect = 1;
		log(sprintf("quarantine node=%s errors=%d strike=%d cooldown=%ds last=%s", leaf, n.errors, n.strikes, cd, n.last_target == null ? "" : n.last_target));
	}
	return n;
}
function process_logs(state) {
	sh(sprintf("logread -e mihomo 2>/dev/null | tail -n 200 > %s", TMP_LOG));
	let raw = rd(TMP_LOG);
	let lines = [];
	for (let ln in split(raw, "\n")) {
		ln = trimr(ln);
		if (length(ln) > 0) push(lines, ln);
	}
	let seen_raw = null;
	let have_seen = false;
	try { seen_raw = fs.readfile(SEEN); } catch (e) { seen_raw = null; }
	if (seen_raw != null && length("" + seen_raw) > 0) have_seen = true;
	if (!have_seen) {
		try { fs.writefile(SEEN, length(raw) > 0 ? raw : "\n"); } catch (e) {}
		return 0;
	}
	// 读已见行
	let smap = {};
	for (let ln in split(seen_raw == null ? "" : "" + seen_raw, "\n")) {
		ln = trimr(ln);
		if (length(ln) > 0) smap[ln] = 1;
	}
	let fresh = [];
	for (let ln in lines) {
		if (smap[ln] == null) {
			smap[ln] = 1;
			push(fresh, ln);
		}
	}
	// 更新 seen 文件为当前最后 200 行（仅在确有新行或为空时写，避免无意义写盘）
	if (length(fresh) > 0 || length(seen_raw) == 0) {
		let start = length(lines) - 200;
		if (start < 0) start = 0;
		let out = "";
		for (let i = start; i < length(lines); i++) out += lines[i] + "\n";
		try { fs.writefile(SEEN, out); } catch (e) {}
	}
	let fresh_fail = [];
	for (let ln in fresh) {
		if (is_fail_line(ln)) push(fresh_fail, ln);
	}
	if (length(fresh_fail) == 0) return 0;
	let px = fetch_proxies();
	if (px == null) return 0;
	let failed = 0;
	for (let ln in fresh_fail) {
		let grp = line_group(ln);
		let leaf = "";
		if (length(grp) > 0 && px[grp] != null) leaf = resolve_leaf(grp, px);
		if (leaf == "") leaf = resolve_leaf(MAIN_GROUP, px);
		if (leaf == "") continue;
		let nowt = now();
		record_failure(state, leaf, nowt, ln);
		failed++;
	}
	return failed;
}

// 全局当前 state 引用，供 pick_from_group 读取节点错误/隔离
let state_cur = null;

// ---------------- scoring ----------------
function load_tsv() {
	sh(sprintf("cat /etc/prism-rs/speedtest/*.tsv > %s 2>/dev/null", TMP_TSV));
	let raw = rd(TMP_TSV);
	let map = {};
	for (let ln in split(raw, "\n")) {
		ln = trimr(ln);
		if (length(ln) == 0) continue;
		let a = split(ln, "\t");
		if (length(a) < 2) continue;
		let nm = a[0];
		if (length(nm) == 0) continue;
		map[nm] = {
			lat: nval(a[1]),
			dl: nval(a[2]),
			ul: nval(a[3]),
			loss: nval(a[4]),
			jitter: nval(a[5]),
			ban: nval(a[6]) == 1 ? 1 : 0,
			note: a[7] == null ? "" : "" + a[7]
		};
	}
	return map;
}
function get_group_delays(group, px) {
	let g = px[group];
	if (g == null || g.all == null) return null;
	let t = g.type == null ? "" : "" + g.type;
	if (!is_group_type(t)) return null;
	let path = "/group/" + enc(group) + "/delay?url=" + enc(cfg.probe_url) + "&timeout=" + cfg.probe_timeout;
	let maxsec = 10 + ((cfg.probe_timeout - (cfg.probe_timeout % 1000)) / 1000);
	sh(sprintf("curl -s --max-time %d 'http://127.0.0.1:%s%s' -o %s 2>/dev/null",
		maxsec, cfg.ctrl, path, TMP_DELAY));
	let raw = rd(TMP_DELAY);
	if (length(raw) == 0) return null;
	let o = null;
	try { o = json(raw); } catch (e) { o = null; }
	if (o == null || type(o) != "object") return null;
	return o;
}
function pick_from_group(group, px, nowt, tsv) {
	let g = px[group];
	if (g == null || g.all == null) return null;
	let t = g.type == null ? "" : "" + g.type;
	if (!is_group_type(t)) return null;
	let delays = get_group_delays(group, px);
	if (delays == null) return null;
	let best = null;
	let banExclude = cfg.ban_action != "mark";
	for (let i = 0; i < length(g.all); i++) {
		let nm = g.all[i];
		if (nm == null) continue;
		nm = "" + nm;
		let p = px[nm];
		if (p == null) continue;
		let pt = p.type == null ? "" : "" + p.type;
		if (is_group_type(pt)) continue;
		if (match(nm, /剩余|到期|官网|套餐|重置|流量|订阅/)) continue;
		let ts = tsv[nm];
		if (ts != null) {
			if (index(ts.note, "高丢包") >= 0 || index(ts.note, "低速跳过") >= 0) continue;
			if (ts.ban == 1 && banExclude) continue;
		}
		let nd = state_cur.nodes[nm];
		if (nd != null && nd.quarantine_until != null && nd.quarantine_until > nowt) continue;
		let dl = delays[nm];
		if (dl == null) continue;
		dl = +dl;
		if (!(dl > 0)) continue;
		let errs = 0;
		if (nd != null && nd.last_error_ts != null && (nowt - nd.last_error_ts) <= cfg.error_window) errs = nd.errors == null ? 0 : +nd.errors;
		let score = dl + errs * cfg.error_penalty;
		let detail = sprintf("lat=%dms", dl);
		if (ts != null) {
			if (ts.loss >= 0) { score += ts.loss * cfg.loss_penalty; detail += sprintf(" loss=%d%%", ts.loss); }
			if (ts.jitter > 0) { score += ts.jitter / 2; detail += sprintf(" jit=%dms", ts.jitter); }
		}
		if (errs > 0) detail += sprintf(" recent_err=%d", errs);
		let rec = { name: nm, score: score, delay: dl, errs: errs, detail: detail };
		if (best == null || rec.score < best.score || (rec.score == best.score && rec.errs < best.errs)) best = rec;
	}
	if (best != null) best.delays = delays;
	return best;
}

// 全局当前 state 引用，供 pick_from_group 读取节点错误/隔离
let state_cur = null;

function refresh_px_after_put(host) {
	let px = fetch_proxies();
	return px;
}
function read_banguard_pin() {
	let raw = "";
	try { raw = fs.readfile(BANGUARD_PIN); } catch (e) { return null; }
	if (raw == null || length("" + raw) == 0) return null;
	let r = { group: "", node: "", type: "" };
	for (let ln in split("" + raw, "\n")) {
		ln = trimr(ln);
		if (substr(ln, 0, 6) == "group=") r.group = substr(ln, 6);
		else if (substr(ln, 0, 5) == "node=") r.node = substr(ln, 5);
		else if (substr(ln, 0, 5) == "type=") r.type = substr(ln, 5);
	}
	if (r.group == "" || r.node == "") return null;
	return r;
}

function evaluate(nowt, px, state) {
	state_cur = state;
	let main = px[MAIN_GROUP];
	if (main == null) return false;
	let mainNow = main.now == null ? "" : "" + main.now;
	let backup = cfg.backup_groups == "" ? BACKUP_GROUPS : [];
	if (cfg.backup_groups != "") {
		let arr = split(cfg.backup_groups, ",");
		for (let i = 0; i < length(arr); i++) {
			let b = trim(arr[i]);
			if (length(b) > 0) push(backup, b);
		}
	}
	if (length(backup) == 0) backup = BACKUP_GROUPS;

	// 只接管优选组，或本脚本上次接管/切到的组；其余视为用户手动选择，不干预。
	let managed = false;
	if (mainNow == PREFERRED_GROUP) managed = true;
	if (state.managed_choice != "" && mainNow == state.managed_choice) managed = true;
	if (!managed) {
		state.backup_active = 0;
		return false;
	}

	let tsv = load_tsv();
	let prefGroup = cfg.primary_group == "" ? PREFERRED_GROUP : cfg.primary_group;
	if (state.managed_choice == "" && mainNow == prefGroup) state.managed_choice = prefGroup;
	// 防 BAN 守护已用 fixed 锁定安全节点时，健康守护尊重该节点，不抢组
	let bpin = read_banguard_pin();
	if (bpin != null && bpin.group == prefGroup) {
		let gPin = px[prefGroup];
		let pinInGroup = false;
		if (gPin != null && gPin.all != null) {
			for (let i = 0; i < length(gPin.all); i++) if (gPin.all[i] == bpin.node) { pinInGroup = true; break; }
		}
		let pnode = px[bpin.node];
		let ndPin = state.nodes[bpin.node];
		let pinQuar = ndPin != null && ndPin.quarantine_until != null && ndPin.quarantine_until > nowt;
		if (pinInGroup && pnode != null && pnode.alive != false && !pinQuar) {
			let changedPin = false;
			if (mainNow != prefGroup) {
				let code = put_proxy(MAIN_GROUP, prefGroup);
				log(sprintf("backup-recover-pin %s -> %s http=%s", mainNow, prefGroup, code));
				state.managed_choice = prefGroup;
				state.backup_active = 0;
				state.last_switch_ts = nowt;
				changedPin = true;
				px = fetch_proxies();
				if (px == null) return false;
				state_cur = state;
			}
			let g2 = px[prefGroup];
			let cur2 = g2 != null && g2.now != null ? "" + g2.now : "";
			let fixed2 = g2 != null && g2.fixed != null ? "" + g2.fixed : "";
			if (cur2 != bpin.node || fixed2 != bpin.node) {
				let code2 = put_proxy(prefGroup, bpin.node);
				log(sprintf("select primary=%s from=%s fixed=%s http=%s (banguard-pin)", bpin.node, cur2, fixed2, code2));
				state.primary_pick = bpin.node;
				state.last_switch_ts = nowt;
				changedPin = true;
			}
			state.backup_active = 0;
			return changedPin;
		}
	}
	let pick = pick_from_group(prefGroup, px, nowt, tsv);
	if (pick != null) {
		// 优选有健康候选：如果当前在备用组，先切回优选
		let changed = false;
		if (mainNow != prefGroup) {
			let code = put_proxy(MAIN_GROUP, prefGroup);
			log(sprintf("backup-recover %s -> %s http=%s pick=%s", mainNow, prefGroup, code, pick.name));
			state.managed_choice = prefGroup;
			state.backup_active = 0;
			state.last_switch_ts = nowt;
			mainNow = prefGroup;
			changed = true;
			px = fetch_proxies();
			if (px == null) px = fetch_proxies();
			if (px != null) state_cur = state;
		}
		let g = px[prefGroup];
		let cur = g != null && g.now != null ? "" + g.now : "";
		let curFixed = g != null && g.fixed != null ? "" + g.fixed : "";
		let curNd = state.nodes[cur];
		let curQuar = curNd != null && curNd.quarantine_until != null && curNd.quarantine_until > nowt;
		let curDelay = pick.delays != null && pick.delays[cur] != null ? +pick.delays[cur] : 0;
		let should = false;
		// 可用性优先：当前节点没被隔离且延迟探测有效就保持不动，不为单次偶发错误
		// 或小幅延迟差频繁切换；只有当前被隔离/不可用，或当前延迟很高而新候选明显更快时才切。
		if (cur == "" || curQuar) should = true;
		else if (cur != pick.name) {
			if (!(curDelay > 0)) should = true;
			else if (curDelay >= 800 && pick.score < curDelay * 0.5) should = true;
		}
		let target = pick.name;
		if (!should && !changed && cur != "" && !curQuar && curDelay > 0) target = cur;
		// 始终用 fixed 锁住选定节点，避免 URLTest 自动漂到已隔离/未验证的成员
		if (changed || should || curFixed != target || cur != target) {
			let code2 = put_proxy(prefGroup, target);
			log(sprintf("select primary=%s from=%s fixed=%s score=%d http=%s (%s)", target, cur, curFixed, pick.score, code2, pick.detail));
			state.primary_pick = target;
			state.last_switch_ts = nowt;
			changed = true;
		}
		state.backup_active = 0;
		return changed;
	}

	// 优选全部不可用：按顺序尝试备用组
	for (let i = 0; i < length(backup); i++) {
		let bg = backup[i];
		let bgPick = null;
		// 若防 BAN 守护把 fixed 固定在备用组上，同样尊重它，避免互相覆盖
		if (bpin != null && bpin.group == bg) {
			let gBG = px[bg];
			let pinInBG = false;
			if (gBG != null && gBG.all != null) {
				for (let j = 0; j < length(gBG.all); j++) if (gBG.all[j] == bpin.node) { pinInBG = true; break; }
			}
			let pBG = px[bpin.node];
			let ndBG = state.nodes[bpin.node];
			let pinBGQuar = ndBG != null && ndBG.quarantine_until != null && ndBG.quarantine_until > nowt;
			if (pinInBG && pBG != null && pBG.alive != false && !pinBGQuar)
				bgPick = { name: bpin.node, score: 0, detail: "banguard-pin", delays: null };
		}
		if (bgPick == null) bgPick = pick_from_group(bg, px, nowt, tsv);
		if (bgPick == null) continue;
		let bgState = px[bg];
		let bgCur = bgState != null && bgState.now != null ? "" + bgState.now : "";
		let bgFixed = bgState != null && bgState.fixed != null ? "" + bgState.fixed : "";
		if (mainNow != bg || bgCur != bgPick.name || bgFixed != bgPick.name) {
			let codeF = put_proxy(bg, bgPick.name);
			log(sprintf("fallback-fix %s=%s from=%s fixed=%s http=%s (%s)", bg, bgPick.name, bgCur, bgFixed, codeF, bgPick.detail));
		}
		if (mainNow != bg) {
			let code = put_proxy(MAIN_GROUP, bg);
			log(sprintf("fallback %s -> %s http=%s pick=%s (%s)", mainNow, bg, code, bgPick.name, bgPick.detail));
			state.managed_choice = bg;
			state.backup_pick = bgPick.name;
			state.last_switch_ts = nowt;
		}
		state.backup_active = 1;
		return true;
	}
	return false;
}

// ---------------- main ----------------
let state = load_state();
let last_cfg = 0;
let last_save = 0;
let last_summary = 0;

while (true) {
	let nowt = now();
	if (nowt - last_cfg >= 30 || last_cfg == 0) {
		cfg = load_cfg();
		last_cfg = nowt;
	}
	if (cfg.health_enabled != "1") { sleep(5000); continue; }

	let failed = process_logs(state);
	let need = state.reselect == 1 || (nowt - (state.last_eval == null ? 0 : state.last_eval) >= cfg.eval_interval) || state.last_eval == 0;
	if (need) {
		let px = fetch_proxies();
		if (px != null) {
			let changed = evaluate(nowt, px, state);
			state.last_eval = nowt;
			state.reselect = 0;
			if (changed) failed++;
		}
	}
	// 定期刷新状态文件（也便于 UI/排障读取）
	if (nowt - last_save >= SAVE_EVERY || failed > 0 || state.reselect == 1) {
		save_state(state);
		last_save = nowt;
	}
	if (nowt - last_summary >= 300) {
		let n = 0;
		for (let k in state.nodes) if (state.nodes[k].quarantine_until != null && state.nodes[k].quarantine_until > nowt) n++;
		log(sprintf("summary managed=%s backup=%s quarantined=%d", state.managed_choice == "" ? "-" : state.managed_choice, state.backup_active == 1 ? "1" : "0", n));
		last_summary = nowt;
	}
	sleep(POLL_MS);
}