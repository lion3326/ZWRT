// banguard.uc —— 防 BAN 守护的单次检测（由 prism-rs-banguard 循环调用）
//
// 1. 解析本次要检测/切换的策略组：手动 ban_guard_group，或自动跟随检测域名的分流规则
// 2. 把专用探测选择组「🎯防BAN检测」指向目标策略组，探测请求经它走目标组
// 3. 命中就拿目标组里的节点逐个试，换到第一个全部规则都能过的节点
// 4. URLTest/Fallback 组用 fixed 锁定安全节点，并写 pin 文件供 watcher / node-health 协同
// 5. 结果写 /var/run/prism-rs-banguard.status（ts/result/node/detail/group/group_mode/fixed）
let fs = require("fs");

let CTRL = "9090", PORT = "7890", MAIN_GROUP = "🚀节点选择";
let PROBE_GROUP = "🎯防BAN检测";
let PIN = "/var/run/prism-rs-banguard.pin";
let UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
let MAXTRY = 8;
let TMO = 6;
let RES_GROUP = "", RES_MODE = "", RES_FIXED = "";

function sh(c) { system(c); return true; }
function rd(p) { let s = null; try { s = fs.readfile(p); } catch (e) { return ""; } return s == null ? "" : trim(s); }
function wf(p, s) { try { fs.writefile(p, s); return true; } catch (e) { return false; } }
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
function uci(k) { sh("uci -q get '" + k + "' > /tmp/bg.v 2>/dev/null"); return rd("/tmp/bg.v"); }
function is_group_type(t) {
	return t == "Selector" || t == "URLTest" || t == "Fallback" || t == "LoadBalance" || t == "Relay";
}

function host_of(url) {
	let h = replace(url, /^https?:\/\//, "");
	h = replace(h, /[\/?#].*$/, "");
	h = replace(h, /:[0-9]+$/, "");
	return replace(h, /^www\./, "");
}
function is_ban_hostname(h, hs) {
	h = replace(h, /\.$/, "");
	for (let bh in hs) {
		if (h == bh) return true;
		let suf = "." + bh;
		if (length(h) > length(suf) && substr(h, length(h) - length(suf)) == suf) return true;
	}
	return false;
}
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
function drop_client_conns() {
	let locals = local_ips();
	let hs = [];
	for (let i = 0; i < length(rules); i++) {
		let u = split(rules[i], "|")[0];
		let h = host_of(u);
		if (length(h)) push(hs, h);
	}
	sh("curl -s --max-time 2 http://127.0.0.1:" + CTRL + "/connections -o /tmp/bg.conns 2>/dev/null");
	let cj = null;
	try { cj = json(fs.readfile("/tmp/bg.conns")); } catch (e) { cj = null; }
	let n = 0;
	if (cj && cj.connections) {
		for (let conn in cj.connections) {
			let md = conn.metadata;
			if (!md) continue;
			let src = md.sourceIP == null ? "" : "" + md.sourceIP;
			if (src == "" || src == "127.0.0.1" || src == "::1") continue;
			if (src in locals) continue;
			let sh = md.sniffHost == null ? "" : "" + md.sniffHost;
			let h = sh != "" ? sh : (md.host != null ? "" + md.host : "");
			if (!is_ban_hostname(h, hs)) continue;
			let id = conn.id == null ? "" : "" + conn.id;
			if (id == "") continue;
			sh("curl -s --max-time 2 -o /dev/null -X DELETE 'http://127.0.0.1:" + CTRL + "/connections/" + enc(id) + "'");
			n++;
		}
	}
	sh("rm -f /tmp/bg.conns");
	if (n > 0) sh(sprintf("logger -t prism-rs-guard '已断开 %d 条被BAN域名的旧连接，促使客户端重新走新节点'", n));
}

let v = uci("prism_rs.config.ctrl_port"); if (v != "") CTRL = v;
v = uci("prism_rs.config.mixed_port"); if (v != "") PORT = v;
let drop_req = rd("/tmp/bg.drop");
sh("rm -f /tmp/bg.drop");
sh("date +%s > /tmp/bg.ts");

// 规则：uci show 出来的每条 ban_urls='...'
// 注意：uci show 会把多条值打在同一行（'a' 'b' 'c'），必须先按 "' '" 拆行，
// 否则只会拿到第一条规则（曾导致某些站点根本没被检测）。
sh("uci -q show prism_rs.speedtest.ban_urls 2>/dev/null | sed \"s/^[^=]*=//; s/' '/\\n/g; s/^'//; s/'$//\" > /tmp/bg.show");
let rules = [];
for (let ln in split(rd("/tmp/bg.show"), "\n")) {
	ln = trim(ln);
	if (length(ln) > 8 && match(ln, /^https?:\/\//)) push(rules, ln);
}

function status(res, node, detail) {
	let ts = rd("/tmp/bg.ts");
	let s = sprintf("ts=%s\nresult=%s\nnode=%s\ndetail=%s\ngroup=%s\ngroup_mode=%s\nfixed=%s\n",
		ts, res, node, detail, RES_GROUP, RES_MODE, RES_FIXED);
	wf("/var/run/prism-rs-banguard.status", s);
}

if (!length(rules)) {
	status("idle", "", "没有检测规则");
	sh("rm -f /tmp/bg.show /tmp/bg.v /tmp/bg.body /tmp/bg.px /tmp/bg.px.raw");
	exit(0);
}

// 流量记账：每次探测把「正文 + 响应头」字节数追加到 /etc/prism-rs/ban_traffic.tsv
let TRAF = "/etc/prism-rs/ban_traffic.tsv";
function traffic(url, nb) {
	let n = +nb;
	if (!(n > 0)) return;
	let u = replace(url, /['\t]/g, "");
	sh(sprintf("printf '%%s\\t%%d\\t%%s\\n' '%s' %d `date +%%s` >> %s", u, n, TRAF));
}

// 单条规则：echo "1|站点/原因" 或 "0|"
function probe(rule) {
	let p = split(rule, "|");
	let url = p[0], kw = length(p) > 1 ? p[1] : "";
	if (!match(url, /^https?:\/\//)) return "0|";
	sh(sprintf("curl -s --compressed -o /tmp/bg.body --max-time %d -A '%s' -x 'http://127.0.0.1:%s' -w '%%{http_code} %%{size_download} %%{size_header}' '%s' > /tmp/bg.stat 2>/dev/null", TMO, UA, PORT, url));
	let st = split(rd("/tmp/bg.stat"), " ");
	let code = st[0] == null ? "" : st[0];
	traffic(url, (st[1] == null ? 0 : +st[1]) + (st[2] == null ? 0 : +st[2]));
	let host = replace(url, /^https?:\/\//, "");
	host = replace(host, /\/.*$/, "");
	if (code == "403" || code == "429" || code == "451" || code == "503")
		return sprintf("1|%s/%s", host, code);
	if (length(kw)) {
		let re = replace(kw, /,/g, "|");
		sh(sprintf("grep -o -i -m1 -E '%s' /tmp/bg.body 2>/dev/null | head -1 > /tmp/bg.hit", replace(re, /'/g, "")));
		let hit = rd("/tmp/bg.hit");
		if (length(hit)) return sprintf("1|%s/%s", host, hit);
	}
	return "0|";
}

function check_all() {
	let note = "";
	for (let i = 0; i < length(rules); i++) {
		let out = probe(rules[i]);
		if (substr(out, 0, 1) == "1") {
			let d = substr(out, 2);
			note = note == "" ? d : note + "," + d;
		}
	}
	return note;
}

function fetch_proxies() {
	sh("curl -s --max-time 6 'http://127.0.0.1:" + CTRL + "/proxies' -o /tmp/bg.px 2>/dev/null");
	let px = null;
	try { px = json(fs.readfile("/tmp/bg.px")); } catch (e) { px = null; }
	if (px == null || px.proxies == null) return null;
	return px.proxies;
}

function put_group(g, nm) {
	try { fs.writefile("/tmp/bg.put", sprintf('{"name":"%s"}', jesc(nm))); } catch (e) { return "ERR"; }
	sh(sprintf("curl -s --max-time 5 -o /dev/null -w '%%{http_code}' -X PUT -H 'Content-Type: application/json' --data-binary @/tmp/bg.put 'http://127.0.0.1:%s/proxies/%s' > /tmp/bg.code 2>/dev/null",
		CTRL, enc(g)));
	let code = trim(rd("/tmp/bg.code"));
	return length(code) == 0 ? "ERR" : code;
}
function del_group(g) {
	sh(sprintf("curl -s --max-time 5 -o /dev/null -w '%%{http_code}' -X DELETE 'http://127.0.0.1:%s/proxies/%s' > /tmp/bg.code 2>/dev/null",
		CTRL, enc(g)));
	let code = trim(rd("/tmp/bg.code"));
	return length(code) == 0 ? "ERR" : code;
}

function set_probe_target(px, target) {
	if (px == null || px[PROBE_GROUP] == null || px[PROBE_GROUP].all == null) return false;
	let all = px[PROBE_GROUP].all, ok = false;
	for (let i = 0; i < length(all); i++) if (all[i] == target) { ok = true; break; }
	if (!ok) return false;
	let code = put_group(PROBE_GROUP, target);
	return code == "204" || code == "200";
}

function read_rules() {
	let raw = rd("/var/run/prism-rs/config.yaml");
	let out = [], inrules = false;
	let lines = split(raw, "\n");
	for (let i = 0; i < length(lines); i++) {
		let ln = lines[i];
		if (match(ln, /^rules:[ \t]*$/)) { inrules = true; continue; }
		if (!inrules) continue;
		let t = trim(ln);
		if (length(t) == 0 || substr(t, 0, 1) == "#") continue;
		if (substr(t, 0, 1) != "-") break;
		let r = trim(substr(t, 1));
		if (length(r) >= 2 &&
		    ((substr(r, 0, 1) == "'" && substr(r, length(r) - 1) == "'") ||
		     (substr(r, 0, 1) == "\"" && substr(r, length(r) - 1) == "\"")))
			r = substr(r, 1, length(r) - 2);
		if (length(r)) push(out, r);
	}
	return out;
}

function rule_matches_host(rule, host) {
	let s = replace(replace(rule, /[()]/g, ","), /[ \t]/g, "");
	let a = split(s, ",");
	for (let i = 0; i < length(a) - 1; i++) {
		if (a[i] == "DOMAIN-SUFFIX") {
			let suf = a[i + 1];
			if (host == suf) return true;
			let tail = "." + suf;
			if (length(host) > length(tail) && substr(host, length(host) - length(tail)) == tail) return true;
		} else if (a[i] == "DOMAIN") {
			if (host == a[i + 1]) return true;
		} else if (a[i] == "DOMAIN-KEYWORD") {
			if (index(host, a[i + 1]) >= 0) return true;
		}
	}
	return false;
}
function rule_target(rule) {
	let a = split(rule, ",");
	if (length(a) < 2) return "";
	return trim(a[length(a) - 1]);
}
function auto_target(px, rulespec, hosts) {
	for (let i = 0; i < length(rulespec); i++) {
		for (let j = 0; j < length(hosts); j++) {
			if (!rule_matches_host(rulespec[i], hosts[j])) continue;
			let t = rule_target(rulespec[i]);
			// 顶部注入的本机探测规则目标就是探测组本身，不能把它当成用户分流目标
			if (t == PROBE_GROUP) continue;
			if (t != "" && px[t] != null && px[t].type != null && is_group_type("" + px[t].type)) return t;
		}
	}
	return "";
}
function resolve_target(px, hosts) {
	let manual = uci("prism_rs.config.ban_guard_group");
	if (manual == "auto" || manual == PROBE_GROUP) manual = "";
	if (manual != "" && px != null && px[manual] != null && px[manual].type != null && is_group_type("" + px[manual].type))
		return { group: manual, mode: "manual" };
	let t = px == null ? "" : auto_target(px, read_rules(), hosts);
	if (t == "") t = MAIN_GROUP;
	return { group: t, mode: "auto" };
}

function write_pin(group, node, gtype) {
	if (gtype != "URLTest" && gtype != "Fallback") { sh("rm -f " + PIN); return; }
	let ts = rd("/tmp/bg.ts");
	wf(PIN, sprintf("ts=%s\ngroup=%s\nnode=%s\ntype=%s\n", ts, group, node, gtype));
}
function clear_pin() { sh("rm -f " + PIN); }

let px = fetch_proxies();
let hosts = [];
for (let i = 0; i < length(rules); i++) {
	let h = host_of(split(rules[i], "|")[0]);
	if (length(h)) push(hosts, h);
}
// 如果刚新增了检测网址，运行时配置里的探测规则还没生成，主动热重载一次（60秒内最多一次）
function probe_rules_ready() {
	let raw = rd("/var/run/prism-rs/config.yaml");
	if (raw == "") return false;
	if (index(raw, "name: '" + PROBE_GROUP + "'") < 0 &&
	    index(raw, "name: \"" + PROBE_GROUP + "\"") < 0 &&
	    index(raw, "name: " + PROBE_GROUP + ",") < 0) return false;
	for (let i = 0; i < length(hosts); i++) {
		let pat = "(SRC-IP-CIDR,127.0.0.1/32),(DOMAIN-SUFFIX," + hosts[i] + "))," + PROBE_GROUP;
		if (index(raw, pat) < 0) return false;
	}
	return true;
}
if (length(hosts) && !probe_rules_ready()) {
	let lr = rd("/tmp/bg.reload_try"), last = lr == "" ? 0 : +lr;
	let nowt = time();
	if (!(last > 0) || nowt - last > 60) {
		sh("date +%s > /tmp/bg.reload_try");
		sh("/usr/libexec/prism-rs/prism-rs-ctl reload-hot >/dev/null 2>&1");
		sleep(1500);
		px = fetch_proxies();
	}
}
let rt = resolve_target(px, hosts);
let TARGET = rt.group;
RES_GROUP = TARGET;
RES_MODE = rt.mode;

if (px == null || px[TARGET] == null || px[TARGET].type == null || !is_group_type("" + px[TARGET].type)) {
	status("hit", "", "找不到目标策略组：" + TARGET + "（可在防BAN页面重新选择）");
	sh("rm -f /tmp/bg.show /tmp/bg.px /tmp/bg.body /tmp/bg.stat /tmp/bg.hit /tmp/bg.v /tmp/bg.put /tmp/bg.code");
	exit(0);
}

let g = px[TARGET];
let gtype = "" + g.type;
let cur = g.now == null ? "" : "" + g.now;
let origFixed = g.fixed == null ? "" : "" + g.fixed;
RES_FIXED = origFixed;

if (!set_probe_target(px, TARGET)) {
	status("hit", cur, "未找到探测组「" + PROBE_GROUP + "」，请重启 Prism RS 生成新配置");
	sh("rm -f /tmp/bg.show /tmp/bg.px /tmp/bg.body /tmp/bg.stat /tmp/bg.hit /tmp/bg.v /tmp/bg.put /tmp/bg.code");
	exit(0);
}

let bad = check_all();
if (bad == "") {
	let detail = "全部规则通过";
	if (gtype == "URLTest" || gtype == "Fallback") {
		if (cur != "" && origFixed != cur) {
			put_group(TARGET, cur);
			detail += "（已固定当前节点）";
		}
		if (cur != "") RES_FIXED = cur;
		write_pin(TARGET, cur, gtype);
	} else {
		clear_pin();
	}
	status("ok", cur, detail);
	sh("rm -f /tmp/bg.show /tmp/bg.px /tmp/bg.body /tmp/bg.stat /tmp/bg.hit /tmp/bg.v /tmp/bg.put /tmp/bg.code");
	exit(0);
}

// 命中：先清掉旧 pin，避免 watcher 在候选测试期间把旧节点锁回去
clear_pin();

// 列出目标策略组里的叶子候选，逐个试
let cands = [];
let gall = g.all == null ? [] : g.all;
for (let i = 0; i < length(gall); i++) {
	let nm = gall[i];
	let t = px[nm] && px[nm].type != null ? "" + px[nm].type : "";
	if (is_group_type(t)) continue;
	if (match(nm, /剩余|到期|官网|套餐|重置|流量|订阅/)) continue;
	if (nm == cur) continue;
	push(cands, nm);
}

let tried = 0, done = "";
for (let i = 0; i < length(cands) && tried < MAXTRY; i++) {
	let nm = cands[i];
	tried++;
	put_group(TARGET, nm);
	sleep(1000);
	if (check_all() == "") { done = nm; break; }
}

if (done != "") {
	if (gtype == "URLTest" || gtype == "Fallback") {
		write_pin(TARGET, done, gtype);
		RES_FIXED = done;
	} else {
		clear_pin();
	}
	status("switched", done, bad + " → 已换到该节点");
	sh(sprintf("logger -t prism-rs-guard '防BAN守护[%s]: 命中(%s)，已切到 %s'", jesc(TARGET), jesc(bad), jesc(done)));
	if (length(drop_req)) {
		drop_client_conns();
		sh(sprintf("logger -t prism-rs-guard '访问触发：%s 命中后已换节点并清理旧连接'", jesc(drop_req)));
	}
} else {
	// 恢复原状态：Selector 恢复原节点；URLTest/Fallback 恢复原 fixed，原本自动则清除 fixed
	if (gtype == "URLTest" || gtype == "Fallback") {
		if (origFixed != "") put_group(TARGET, origFixed);
		else del_group(TARGET);
	} else if (cur != "") {
		put_group(TARGET, cur);
	}
	clear_pin();
	status("nofix", cur, bad + "（试了 " + tried + " 个都不行，已恢复原状态）");
	sh(sprintf("logger -t prism-rs-guard '防BAN守护[%s]: 命中(%s)，%d 个候选都不过'", jesc(TARGET), jesc(bad), tried));
}

sh("rm -f /tmp/bg.show /tmp/bg.px /tmp/bg.body /tmp/bg.stat /tmp/bg.hit /tmp/bg.v /tmp/bg.put /tmp/bg.code");