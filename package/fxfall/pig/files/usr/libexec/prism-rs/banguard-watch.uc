// banguard-watch.uc —— 客户端访问触发防 BAN 检测（on_access 模式）+ 闲置放宽
//
// 由 prism-rs-banguard 在 on_access 模式下常驻运行，每 2 秒一轮：
//  1) 读 /connections：局域网客户端连接命中 ban_urls 里的域名 →
//     始终记录 last_seen（不受 30 秒冷却限制）；冷却外拉起 banguard.uc 做逐条探测 / 换节点
//  2) 启用「闲置放宽」(ban_guard_relax=1) 且超过阈值没有访问检测网站 →
//     把主选择组（🚀节点选择）切到测速结果里最快、平时因防 BAN 被剔除（ban_flag=1）的节点
//  3) 放宽期间一旦再次发现检测域名的连接（或开关被关闭）→ 立刻切回原安全节点；
//     检测域名在分流里已由 SRC-IP 限定的规则强制走 ⚡测速优选-url-test 安全组，
//     所以放宽期间打开检测网站不会经由被禁节点，也不需要断开正在加载的连接
let fs = require("fs");

let CFG = "/etc/config/prism_rs";
let STATE = "/var/run/prism-rs-banguard.watch";
let LASTSEEN = "/var/run/prism-rs-banguard.lastseen";
let RELAX = "/var/run/prism-rs-banguard.relax";
let TMP = "/tmp/bg.watch.conns";
let TMP2 = "/tmp/bg.watch.px";
let PIN = "/var/run/prism-rs-banguard.pin";
// 测速结果 tsv：运行时动态取 /etc/prism-rs/speedtest/ 下最新的一份（不写死订阅名）
let TSV = "";
let COOLDOWN = 30;
let POLL_MS = 2000;
let DEFAULT_GROUP = "🚀节点选择";
let MAIN_GROUP = DEFAULT_GROUP;

function sh(c) { system(c); return true; }
function rd(p) { let s = null; try { s = fs.readfile(p); } catch (e) { return ""; } return s == null ? "" : trim(s); }
function now() { let t = time(); return t == null ? 0 : +t; }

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
function jesc(s) { return replace(s, /[\\"]/g, function(c) { return "\\" + c; }); }

function parse_cfg(raw) {
	let opt = { en: "0", mode: "schedule", ctrl: "9090", mixed: "7890",
		relax: "0", relax_after: "30", relax_unit: "m", group: DEFAULT_GROUP };
	let urls = [];
	let sec = "";
	let ls = split(raw == null ? "" : raw, "\n");
	for (let i = 0; i < length(ls); i++) {
		let ln = trim(ls[i]);
		if (length(ln) == 0) continue;
		if (substr(ln, 0, 7) == "config ") {
			let rest = substr(ln, 7);
			if (substr(rest, 0, 4) == "main" && (length(rest) == 4 || substr(rest, 4, 1) == " ")) sec = "main";
			else if (substr(rest, 0, 9) == "speedtest" && (length(rest) == 9 || substr(rest, 9, 1) == " ")) sec = "speedtest";
			else sec = "";
			continue;
		}
		if (sec != "main" && sec != "speedtest") continue;
		let q = split(ln, "'");
		if (length(q) < 2) continue;
		let left = trim(q[0]);
		let val = q[1];
		if (substr(left, 0, 7) == "option ") {
			let k = trim(substr(left, 7));
			if (sec == "main") {
				if (k == "ban_guard_enabled") opt.en = val;
				else if (k == "ban_guard_mode") opt.mode = val;
				else if (k == "ban_guard_relax") opt.relax = val;
				else if (k == "ban_guard_relax_after") opt.relax_after = val;
				else if (k == "ban_guard_relax_unit") opt.relax_unit = val;
				else if (k == "ban_guard_group") opt.group = val;
				else if (k == "ctrl_port") opt.ctrl = val;
				else if (k == "mixed_port") opt.mixed = val;
			} else if (sec == "speedtest" && k == "ban_urls") push(urls, val);
		} else if (substr(left, 0, 5) == "list " && sec == "speedtest" && trim(substr(left, 5)) == "ban_urls") {
			push(urls, val);
		}
	}
	opt.urls = urls;
	let n = +opt.relax_after;
	if (!(n > 0)) n = 30;
	if (opt.relax_unit == "h") opt.relax_sec = n * 3600;
	else if (opt.relax_unit == "s") opt.relax_sec = n;
	else opt.relax_sec = n * 60;
	if (opt.relax_sec < 5) opt.relax_sec = 5;
	return opt;
}

function host_of(url) {
	let h = replace(url, /^https?:\/\//, "");
	h = replace(h, /[\/?#].*$/, "");
	h = replace(h, /:[0-9]+$/, "");
	h = replace(h, /^www\./, "");
	return h;
}

function is_ban_host(h, hosts) {
	h = replace(h, /\.$/, "");
	for (let i = 0; i < length(hosts); i++) {
		let bh = hosts[i];
		if (h == bh) return true;
		let suf = "." + bh;
		if (length(h) > length(suf) && substr(h, length(h) - length(suf)) == suf) return true;
	}
	return false;
}

function put_selector(g, name, ctrl) {
	sh(sprintf("curl -s --max-time 3 -o /dev/null -X PUT 'http://127.0.0.1:%s/proxies/%s' -H 'Content-Type: application/json' -d '{\"name\":\"%s\"}'",
		ctrl, enc(g), jesc(name)));
}

function sel_info(g, ctrl) {
	if (system(sprintf("curl -s --max-time 2 'http://127.0.0.1:%s/proxies/%s' -o %s 2>/dev/null", ctrl, enc(g), TMP2)) != 0)
		return null;
	let pj = null;
	try { pj = json(rd(TMP2)); } catch (e) { pj = null; }
	sh("rm -f " + TMP2);
	if (!pj || pj.name == null) return null;
	let all = [];
	if (pj.all != null) for (let i = 0; i < length(pj.all); i++) push(all, pj.all[i]);
	return {
		now: (pj.now == null ? "" : "" + pj.now),
		fixed: (pj.fixed == null ? "" : "" + pj.fixed),
		type: (pj.type == null ? "" : "" + pj.type),
		all: all
	};
}

function read_pin() {
	let raw = rd(PIN);
	if (raw == "") return null;
	let r = { group: "", node: "", type: "" };
	for (let ln in split(raw, "\n")) {
		ln = trim(ln);
		if (substr(ln, 0, 6) == "group=") r.group = substr(ln, 6);
		else if (substr(ln, 0, 5) == "node=") r.node = substr(ln, 5);
		else if (substr(ln, 0, 5) == "type=") r.type = substr(ln, 5);
	}
	if (r.group == "" || r.node == "") return null;
	return r;
}

/* 防 BAN 守护用 fixed 固定了安全节点后，周期校验，避免 URLTest 自动测速把它冲掉 */
function enforce_pin(cfg) {
	let p = read_pin();
	if (p == null) return;
	if (system("pgrep -f '/usr/libexec/prism-rs/banguard[.]uc' >/dev/null 2>&1") == 0) return;
	let si = sel_info(p.group, cfg.ctrl);
	if (si == null) { sh("rm -f " + PIN); return; }
	if (si.type != "URLTest" && si.type != "Fallback") { sh("rm -f " + PIN); return; }
	if (si.now != p.node || si.fixed != p.node) {
		put_selector(p.group, p.node, cfg.ctrl);
		sh(sprintf("logger -t prism-rs-guard '防BAN固定：重新锁定 %s → %s'", p.group, p.node));
	}
}

function clear_pin(cfg) {
	let p = read_pin();
	if (p == null) return;
	if (p.group != "" && (p.type == "URLTest" || p.type == "Fallback")) {
		sh(sprintf("curl -s --max-time 3 -o /dev/null -X DELETE 'http://127.0.0.1:%s/proxies/%s' 2>/dev/null", cfg.ctrl, enc(p.group)));
	}
	sh("rm -f " + PIN);
}

function node_alive(nm, ctrl) {
	if (system(sprintf("curl -s --max-time 2 'http://127.0.0.1:%s/proxies/%s' -o %s 2>/dev/null", ctrl, enc(nm), TMP2)) != 0)
		return false;
	let pj = null;
	try { pj = json(rd(TMP2)); } catch (e) { pj = null; }
	sh("rm -f " + TMP2);
	if (pj == null) return false;
	if (pj.alive == false) return false;
	return true;
}

/* 本机所有 IPv4 地址（lo/lan 等）：本机自身发起的连接（核心自检、测速等）不算客户端访问 */
function local_ips() {
	let m = {};
	sh("ip -4 -o addr show 2>/dev/null | awk '{print $4}' | cut -d/ -f1 > /tmp/bg.locals");
	let raw = rd("/tmp/bg.locals");
	sh("rm -f /tmp/bg.locals");
	let ls = split(raw, "\n");
	for (let i = 0; i < length(ls); i++) {
		let x = trim(ls[i]);
		if (length(x)) m[x] = 1;
	}
	return m;
}
/* 取最近一次测速生成的 tsv（任意订阅名），没有则返回空 */
function pick_tsv() {
	sh("ls -t /etc/prism-rs/speedtest/*.tsv 2>/dev/null | head -n1 > /tmp/bg.watch.tsv");
	let p = rd("/tmp/bg.watch.tsv");
	sh("rm -f /tmp/bg.watch.tsv");
	return p;
}
/* 从测速结果 tsv 里挑：ban_flag=1（被防BAN命中）、下载速度>0、非低速跳过/高丢包/预筛、
 * 在当前选择组 all 列表里、且当前 alive —— 取下载速度最大的那个 */
function pick_relax(sel, ctrl) {
	let tsv = pick_tsv();
	if (tsv == "") return "";
	let raw = rd(tsv);
	if (raw == "") return "";
	let inlist = {};
	let si = sel.all;
	for (let i = 0; i < length(si); i++) inlist[si[i]] = 1;
	let cn = [], cd = [];
	let lines = split(raw, "\n");
	for (let i = 0; i < length(lines); i++) {
		let ln = trim(lines[i]);
		if (length(ln) == 0) continue;
		let f = split(ln, "\t");
		if (length(f) < 8) continue;
		if ((+f[6]) != 1) continue;
		let dl = +f[2];
		if (!(dl > 0)) continue;
		if (match(f[7], /低速跳过|高丢包|预筛/)) continue;
		if (!(f[0] in inlist)) continue;
		if (f[0] == sel.now) continue;
		push(cn, f[0]); push(cd, dl);
	}
	let n = length(cn);
	for (let i = 0; i < n; i++)
		for (let j = i + 1; j < n; j++) {
			if (cd[j] > cd[i]) {
				let t = cd[i]; cd[i] = cd[j]; cd[j] = t;
				t = cn[i]; cn[i] = cn[j]; cn[j] = t;
			}
		}
	for (let i = 0; i < n; i++) {
		if (node_alive(cn[i], ctrl)) return cn[i];
	}
	return "";
}

function read_relax() {
	let raw = rd(RELAX);
	if (raw == "") return null;
	let r = { ts: 0, node: "", safe: "" };
	let ls = split(raw, "\n");
	for (let i = 0; i < length(ls); i++) {
		let ln = trim(ls[i]);
		if (substr(ln, 0, 3) == "ts=") r.ts = +substr(ln, 3);
		else if (substr(ln, 0, 5) == "node=") r.node = substr(ln, 5);
		else if (substr(ln, 0, 5) == "safe=") r.safe = substr(ln, 5);
	}
	if (r.node == "") return null;
	return r;
}

function write_relax(node, safe) {
	let t = now();
	sh(sprintf("printf 'ts=%d\\nnode=%s\\nsafe=%s\\n' '%d' '%s' '%s' > %s", t, node, safe, t, node, safe, RELAX));
}

function lastseen_ts() {
	let v = 0;
	let s = rd(LASTSEEN);
	let ls = split(s, "\n");
	for (let i = 0; i < length(ls); i++) {
		let ln = trim(ls[i]);
		if (substr(ln, 0, 3) == "ts=") { let x = +substr(ln, 3); if (x > v) v = x; }
	}
	return v;
}

/* ---- 启动：上次进程残留的放宽状态先回切 ---- */
let last_raw = null, cfg = null, tick = 0;
let raw0 = null;
try { raw0 = fs.readfile(CFG); } catch (e) { raw0 = ""; }
if (raw0 == null) raw0 = "";
last_raw = raw0;
cfg = parse_cfg(raw0);
let locals = local_ips();
let start_ts = now();
let rl0 = read_relax();
if (rl0 != null) {
	if (rl0.safe != "") put_selector(MAIN_GROUP, rl0.safe, cfg.ctrl);
	sh("rm -f " + RELAX);
	sh(sprintf("logger -t prism-rs-guard '防BAN放宽：守护重启，已从放宽节点 %s 回切到 %s'", rl0.node, rl0.safe));
}

while (true) {
	let raw = null;
	try { raw = fs.readfile(CFG); } catch (e) { raw = ""; }
	if (raw == null) raw = "";
	if (raw != last_raw) {
		last_raw = raw;
		cfg = parse_cfg(raw);
	}

	if (cfg.en != "1" || cfg.mode != "on_access") {
		let rl = read_relax();
		if (rl != null) {
			if (rl.safe != "") put_selector(MAIN_GROUP, rl.safe, cfg.ctrl);
			sh("rm -f " + RELAX);
			sh(sprintf("logger -t prism-rs-guard '防BAN放宽：守护关闭或切换模式，已回切安全节点 %s'", rl.safe));
		}
		if (cfg.en != "1") clear_pin(cfg);
		exit(0);
	}

	let hosts = [];
	for (let i = 0; i < length(cfg.urls); i++) {
		let u = split(cfg.urls[i], "|")[0];
		let h = host_of(u);
		if (length(h) > 0) push(hosts, h);
	}
	if (!length(hosts)) { sleep(POLL_MS); tick++; continue; }

	let t = now();

	/* --- 每轮都扫连接（冷却不再跳过扫描，只限制拉起 banguard.uc 的间隔） --- */
	let cj = null;
	if (system("curl -s --max-time 2 http://127.0.0.1:" + cfg.ctrl + "/connections -o " + TMP + " 2>/dev/null") == 0) {
		try { cj = json(rd(TMP)); } catch (e) { cj = null; }
	}
	sh("rm -f " + TMP);
	let hit_host = "", hit_src = "";
	if (cj && cj.connections) {
		for (let conn in cj.connections) {
			let md = conn.metadata;
			if (!md) continue;
			let src = md.sourceIP == null ? "" : "" + md.sourceIP;
			if (src == "" || src == "127.0.0.1" || src == "::1") continue;
			if (substr(src, 0, 8) != "192.168." && substr(src, 0, 4) != "10.") continue;
			if (src in locals) continue;
			let sn = md.sniffHost == null ? "" : "" + md.sniffHost;
			let h = sn != "" ? sn : (md.host != null ? "" + md.host : "");
			if (h == "" || h == "0.0.0.0") continue;
			if (is_ban_host(h, hosts)) { hit_host = h; hit_src = src; break; }
		}
	}

	if (hit_host != "")
		sh(sprintf("printf 'ts=%d\\nhost=%s\\nsrc=%s\\n' '%d' '%s' '%s' > %s", t, hit_host, hit_src, t, hit_host, hit_src, LASTSEEN));

	/* --- 防BAN固定节点维护（URLTest 自动测速冲掉 fixed 时拉回来） --- */
	if ((tick % 5) == 0) enforce_pin(cfg);

	/* --- 放宽态维护 --- */
	let rl = read_relax();
	if (rl != null) {
		if (cfg.relax != "1") {
			if (rl.safe != "") put_selector(MAIN_GROUP, rl.safe, cfg.ctrl);
			sh("rm -f " + RELAX);
			sh(sprintf("logger -t prism-rs-guard '防BAN放宽：开关已关闭，已从 %s 回切到 %s'", rl.node, rl.safe));
			rl = null;
		} else if (hit_host != "") {
			if (rl.safe != "") put_selector(MAIN_GROUP, rl.safe, cfg.ctrl);
			sh("rm -f " + RELAX);
			sh(sprintf("logger -t prism-rs-guard '检测到访问 %s（%s），退出放宽：%s → 回切 %s'", hit_host, hit_src, rl.node, rl.safe));
			rl = null;
		} else if ((tick % 5) == 0) {
			let si = sel_info(MAIN_GROUP, cfg.ctrl);
			if (si != null && si.now != rl.node) {
				sh("rm -f " + RELAX);
				sh(sprintf("logger -t prism-rs-guard '防BAN放宽：选择组已被切到 %s，放宽状态失效'", si.now));
				rl = null;
			}
		}
	}

	if (hit_host != "") {
		/* 现有逻辑：冷却外触发一轮逐条探测（命中会换到能过的节点并清理旧连接） */
		let last_ts = 0;
		let st = rd(STATE);
		let sl = split(st, "\n");
		for (let i = 0; i < length(sl); i++) {
			let ln = trim(sl[i]);
			if (match(ln, /^ts=/)) last_ts = +substr(ln, 3);
		}
		let cooling = (last_ts > 0 && t > 0 && t - last_ts < COOLDOWN);
		if (!cooling) {
			if (system("pgrep -f '/usr/libexec/prism-rs/banguard[.]uc' >/dev/null 2>&1") != 0) {
				sh(sprintf("printf 'ts=%d\\nhost=%s\\nsrc=%s\\n' '%d' '%s' '%s' > %s", t, hit_host, hit_src, t, hit_host, hit_src, STATE));
				sh(sprintf("printf '%%s' '%s' > /tmp/bg.drop", hit_host));
				sh(sprintf("logger -t prism-rs-guard '访问触发防BAN检测：%s（来自 %s）'", hit_host, hit_src));
				if (system("setsid /usr/bin/ucode /usr/libexec/prism-rs/banguard.uc </dev/null >/dev/null 2>&1 &") != 0)
					system("/usr/bin/ucode /usr/libexec/prism-rs/banguard.uc </dev/null >/dev/null 2>&1 &");
			}
		}
	} else if (cfg.relax == "1" && rl == null) {
		/* --- 闲置放宽：从「上次访问检测网站」或「守护启动」起计时 --- */
		let lts = lastseen_ts();
		let base = lts > start_ts ? lts : start_ts;
		if (t - base >= cfg.relax_sec) {
			let si = sel_info(MAIN_GROUP, cfg.ctrl);
			if (si != null) {
				let cand = pick_relax(si, cfg.ctrl);
				if (cand != "") {
					put_selector(MAIN_GROUP, cand, cfg.ctrl);
					write_relax(cand, si.now);
					sh(sprintf("logger -t prism-rs-guard '防BAN闲置放宽：已 %d 秒未访问检测网站，主选择组 %s → 被禁高速节点 %s'", t - base, si.now, cand));
				}
			}
		}
	}

	tick++;
	sleep(POLL_MS);
}