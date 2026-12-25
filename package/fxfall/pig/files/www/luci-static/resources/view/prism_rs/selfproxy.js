'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require form';
'require rpc';

var callStatus = rpc.declare({
	object: 'luci.rs_selfproxy',
	method: 'status',
	expect: { '': {} }
});

var callRunOnce = rpc.declare({
	object: 'luci.rs_selfproxy',
	method: 'run_once',
	expect: { '': {} }
});

var callProbe = rpc.declare({
	object: 'luci.rs_selfproxy',
	method: 'probe',
	params: [ 'ip' ],
	expect: { '': {} }
});

var callExempt = rpc.declare({
	object: 'luci.rs_selfproxy',
	method: 'exempt',
	params: [ 'ip' ],
	expect: { '': {} }
});

var callRelease = rpc.declare({
	object: 'luci.rs_selfproxy',
	method: 'release',
	params: [ 'ip' ],
	expect: { '': {} }
});

var callClearLog = rpc.declare({
	object: 'luci.rs_selfproxy',
	method: 'clear_log',
	expect: { '': {} }
});

function boolOf(v) {
	return v === true || v === 1 || v === '1' || v === 'true';
}

function modeBadge(mode) {
	return mode === 'apply'
		? E('span', { 'class': 'label label-warning' }, '自动豁免 (apply)')
		: E('span', { 'class': 'label label-info' }, '仅监视 (monitor)');
}

function fetchClientIp() {
	return window.fetch('/cgi-bin/rs-selfproxy-clientip', {
		credentials: 'same-origin',
		cache: 'no-store'
	}).then(function(res) {
		if (!res.ok) throw new Error('HTTP ' + res.status);
		return res.json();
	}).then(function(obj) {
		return obj && obj.ip ? String(obj.ip) : '';
	}).catch(function() {
		return '';
	});
}

function formatProbeResult(ip, res) {
	if (!res || !res.ok)
		return '检测失败：' + ((res && res.message) || '未知错误');
	var detail = String(res.detail || '');
	var parts = detail.split(/\s+/);
	var obj = {};
	parts.forEach(function(p) {
		var i = p.indexOf('=');
		if (i > 0) obj[p.substring(0, i)] = p.substring(i + 1);
	});
	var msg = ip + '：外网连接 ' + (obj.flows || '0') + ' 条，最高单目标 ' +
		(obj.topcnt || '0') + '/' + (obj.flows || '0') + '（' + (obj.share || '0') + '%）';
	if (obj.center) msg += '，目标 ' + obj.center;
	msg += '；' + (res.eligible ? '已达到自代理阈值' : '未达到阈值（' + (obj.reason || 'unknown') + '）');
	return msg;
}

function renderList(title, rows, isExempt, refresh) {
	var box = E('div', { 'style': 'display:flex;flex-direction:column;gap:4px;min-width:220px;' });
	box.appendChild(E('div', { 'style': 'font-weight:600;' }, title + '（' + rows.length + '）'));
	if (!rows.length) {
		box.appendChild(E('div', { 'style': 'color:#777;font-size:12px;' }, isExempt ? '当前没有自动豁免的设备' : '当前没有候选设备'));
		return box;
	}
	var tb = E('table', { 'class': 'table', 'style': 'width:auto;min-width:260px;max-width:100%;margin:0;' });
	tb.appendChild(E('tr', { 'class': 'tr table-titles' }, [
		E('th', { 'class': 'th', 'style': 'width:auto;' }, '设备 IP'),
		E('th', { 'class': 'th', 'style': 'width:70px;text-align:right;' }, '命中'),
		E('th', { 'class': 'th', 'style': 'width:70px;text-align:right;' }, '未命中'),
		isExempt ? E('th', { 'class': 'th', 'style': 'width:55px;text-align:right;' }, '不通') : '',
		isExempt ? E('th', { 'class': 'th', 'style': 'width:90px;' }, '操作') : ''
	]));
	rows.forEach(function(r) {
		var td = [
			E('td', { 'class': 'td' }, r.ip || '—'),
			E('td', { 'class': 'td', 'style': 'text-align:right;' }, String(r.hits || 0)),
			E('td', { 'class': 'td', 'style': 'text-align:right;' }, String(r.miss || 0))
		];
		if (isExempt) {
			td.push(E('td', { 'class': 'td', 'style': 'text-align:right;' }, String(r.down || 0)));
			td.push(E('td', { 'class': 'td' }, E('button', {
				'class': 'btn cbi-button cbi-button-reset',
				'style': 'padding:2px 8px;font-size:12px;',
				'click': function(ev) {
					ev.preventDefault();
					if (!window.confirm('手动解除 ' + r.ip + ' 的自代理豁免并删除对应 ACL 规则？'))
						return;
					this.disabled = true;
					return callRelease(r.ip).then(function(res) {
						ui.addNotification(null, E('p', {}, (res && res.message) || '已处理'), 'info');
						return refresh();
					}).catch(function(err) {
						ui.addNotification(null, E('p', {}, String(err && err.message || err)), 'error');
					}).then(function() {
						this.disabled = false;
					}.bind(this));
				}
			}, '解除')));
		}
		tb.appendChild(E('tr', { 'class': 'tr' }, td));
	});
	box.appendChild(tb);
	return box;
}

return view.extend({
	load: function() {
		return uci.load('rs_selfproxy_detect');
	},

	render: function() {
		var m = new form.Map('rs_selfproxy_detect', _('Prism RS — 自代理检测'),
			_('自动识别局域网内自跑代理的终端：某设备对外网的活动连接达到最小总数、且较多集中在单一代理端口时判定命中；apply 模式会自动把它写入 Prism RS 的 ACL 黑名单豁免（不再代理该设备）。也可手动检测并豁免当前电脑。'));

		var s = m.section(form.NamedSection, 'settings', 'settings', _('运行状态'));
		s.anonymous = true;
		s.addremove = false;

		var o = s.option(form.DummyValue, '_status', _('检测状态'));
		o.rawhtml = true;
		o.cfgvalue = function() { return ''; };
		o.render = function() {
			var wrap = E('div', { 'style': 'display:flex;flex-direction:column;gap:9px;' });
			var head = E('div', { 'style': 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' });
			var lists = E('div', { 'style': 'display:flex;gap:18px;flex-wrap:wrap;' });
			var logBox = E('div', { 'style': 'display:flex;flex-direction:column;gap:4px;' });
			var logPre = E('pre', {
				'style': 'margin:0;padding:8px;max-height:260px;overflow:auto;background:rgba(127,127,127,0.08);border:1px solid rgba(127,127,127,0.25);border-radius:4px;font-size:12px;line-height:1.45;white-space:pre-wrap;word-break:break-all;'
			}, '—');
			var btnRow = E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;' });
			var clientRow = E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;' });
			var clientIpEl = E('span', { 'style': 'color:#777;font-size:12px;' }, '本机 IP：识别中…');
			var probeResEl = E('span', { 'style': 'color:#555;font-size:12px;' }, '');
			var clientIp = '';
			var loadClientIp = function() {
				return fetchClientIp().then(function(ip) {
					clientIp = ip || '';
					clientIpEl.textContent = clientIp ? ('本机 IP：' + clientIp) : '本机 IP：未识别（可刷新页面重试）';
					return clientIp;
				});
			};
			wrap.appendChild(head);
			wrap.appendChild(lists);
			wrap.appendChild(btnRow);
			wrap.appendChild(clientRow);
			wrap.appendChild(probeResEl);
			logBox.appendChild(E('div', { 'style': 'font-weight:600;' }, '最近检测日志'));
			logBox.appendChild(logPre);
			wrap.appendChild(logBox);

			var refresh = function() {
				return callStatus().then(function(st) {
					st = st || {};
					var cfg = st.config || {};
					var svc = st.service || {};
					var cands = Array.isArray(st.candidates) ? st.candidates : [];
					var exempt = Array.isArray(st.exempt) ? st.exempt : [];

					dom.content(head, null);
					head.appendChild(E('span', {
						'class': 'label ' + (boolOf(svc.running) ? 'label-success' : 'label')
					}, boolOf(svc.running) ? '守护运行中' : '守护未运行'));
					head.appendChild(E('span', {
						'class': 'label ' + (String(cfg.enabled) === '1' ? 'label-success' : 'label')
					}, String(cfg.enabled) === '1' ? '已启用' : '已停用'));
					head.appendChild(modeBadge(cfg.mode || 'monitor'));
					head.appendChild(E('span', { 'style': 'color:#777;font-size:12px;' },
						'采样 ' + (cfg.interval || '30') + 's · 阈值 ' + (cfg.top_share || '55') + '% / 顶目标≥' +
						(cfg.min_top_flows || '12') + ' · 不通撤销 ' + (cfg.unreachable_streak || '0') + '次 · 候选 ' + cands.length + ' · 已豁免 ' + exempt.length));

					dom.content(lists, null);
					lists.appendChild(renderList('候选设备', cands, false, refresh));
					lists.appendChild(renderList('已自动豁免', exempt, true, refresh));

					logPre.textContent = st.log ? String(st.log) : '（暂无日志）';
					logPre.scrollTop = logPre.scrollHeight;
				}).catch(function(err) {
					dom.content(head, null);
					head.appendChild(E('span', { 'class': 'label label-danger' }, '状态读取失败'));
					logPre.textContent = String(err && err.message || err);
				});
			};

			var tickBtn = E('button', {
				'class': 'btn cbi-button cbi-button-apply',
				'click': function(ev) {
					ev.preventDefault();
					var self = this;
					self.disabled = true;
					return callRunOnce().then(function() {
						ui.addNotification(null, E('p', {}, '已执行一次检测'), 'info');
						return refresh();
					}).catch(function(err) {
						ui.addNotification(null, E('p', {}, String(err && err.message || err)), 'error');
					}).then(function() {
						self.disabled = false;
					});
				}
			}, _('立即检测一次'));
			var refreshBtn = E('button', {
				'class': 'btn cbi-button',
				'click': function(ev) { ev.preventDefault(); return refresh(); }
			}, _('刷新状态'));
			var clearBtn = E('button', {
				'class': 'btn cbi-button cbi-button-reset',
				'click': function(ev) {
					ev.preventDefault();
					if (!window.confirm('清空检测日志？'))
						return;
					return callClearLog().then(function() {
						ui.addNotification(null, E('p', {}, '日志已清空'), 'info');
						return refresh();
					}).catch(function(err) {
						ui.addNotification(null, E('p', {}, String(err && err.message || err)), 'error');
					});
				}
			}, _('清空日志'));
			btnRow.appendChild(tickBtn);
			btnRow.appendChild(refreshBtn);
			btnRow.appendChild(clearBtn);

			var probeBtn = E('button', {
				'class': 'btn cbi-button cbi-button-apply',
				'click': function(ev) {
					ev.preventDefault();
					var self = this;
					self.disabled = true;
					return (clientIp ? Promise.resolve(clientIp) : loadClientIp()).then(function(ip) {
						if (!ip) throw new Error('未识别到本机 IP');
						return callProbe(ip);
					}).then(function(res) {
						probeResEl.textContent = formatProbeResult(clientIp, res);
						ui.addNotification(null, E('p', {}, probeResEl.textContent), res && res.eligible ? 'info' : 'warning');
					}).catch(function(err) {
						probeResEl.textContent = '';
						ui.addNotification(null, E('p', {}, String(err && err.message || err)), 'error');
					}).then(function() {
						self.disabled = false;
					});
				}
			}, _('检测本机'));
			var exemptBtn = E('button', {
				'class': 'btn cbi-button cbi-button-reset',
				'click': function(ev) {
					ev.preventDefault();
					var self = this;
					self.disabled = true;
					return (clientIp ? Promise.resolve(clientIp) : loadClientIp()).then(function(ip) {
						if (!ip) throw new Error('未识别到本机 IP');
						if (!window.confirm('确认豁免 ' + ip + ' ？'))
							return { ok: false, message: '已取消' };
						return callExempt(ip);
					}).then(function(res) {
						if (res && res.message === '已取消') return;
						ui.addNotification(null, E('p', {}, (res && res.message) || '已处理'), (res && res.ok) ? 'info' : 'error');
						return refresh();
					}).catch(function(err) {
						ui.addNotification(null, E('p', {}, String(err && err.message || err)), 'error');
					}).then(function() {
						self.disabled = false;
					});
				}
			}, _('豁免本机'));
			clientRow.appendChild(clientIpEl);
			clientRow.appendChild(probeBtn);
			clientRow.appendChild(exemptBtn);
			loadClientIp();

			refresh();
			var timer = window.setInterval(function() {
				if (!wrap.isConnected) {
					window.clearInterval(timer);
					return;
				}
				refresh();
			}, 5000);

			return wrap;
		};

		var c = m.section(form.NamedSection, 'settings', 'settings', _('检测设置'));
		c.anonymous = true;
		c.addremove = false;

		o = c.option(form.Flag, 'enabled', _('启用自代理检测守护'),
			_('关闭时只保存配置，不启动后台轮询；打开并保存应用后 procd 会启动守护。'));
		o.rmempty = false;

		o = c.option(form.ListValue, 'mode', _('运行模式'),
			_('monitor：只记录日志和候选设备，不改 ACL；apply：命中后自动写入 Prism RS ACL 黑名单并重载防火墙，撤销豁免时自动删除该规则。'));
		o.value('monitor', _('monitor — 仅观察，不改 ACL'));
		o.value('apply', _('apply — 命中自动写 ACL 豁免'));
		o.default = 'monitor';
		o.rmempty = false;

		o = c.option(form.Value, 'interval', _('采样间隔（秒）'),
			_('守护每隔多少秒检查一次 conntrack。'));
		o.datatype = 'range(5,3600)';
		o.placeholder = '30';
		o.default = '30';
		o.rmempty = false;

		o = c.option(form.Value, 'min_flows', _('最小活动连接数'),
			_('某设备对外网的活动连接数不少于该值才参与判定。'));
		o.datatype = 'range(1,1000)';
		o.placeholder = '6';
		o.default = '6';
		o.rmempty = false;

		o = c.option(form.Value, 'min_top_flows', _('最高单目标连接数下限'),
			_('集中的那个 外网IP:端口 至少要有多少条活动连接才判定；防止小流量偶发集中误判。'));
		o.datatype = 'range(1,1000)';
		o.placeholder = '12';
		o.default = '12';
		o.rmempty = false;

		o = c.option(form.Value, 'top_share', _('单目标占比阈值（%）'),
			_('单一 目标IP:端口 占该设备全部外网活动连接的比例达到该百分比且连接数达到下限才可能命中。'));
		o.datatype = 'range(1,100)';
		o.placeholder = '55';
		o.default = '55';
		o.rmempty = false;

		o = c.option(form.Value, 'hit_streak', _('连续命中次数'),
			_('同一设备连续多少个采样周期命中后才判定为自代理。'));
		o.datatype = 'range(1,100)';
		o.placeholder = '3';
		o.default = '3';
		o.rmempty = false;

		o = c.option(form.Value, 'miss_streak', _('撤销连续未命中次数'),
			_('已豁免设备连续多少个周期不再命中后撤销豁免；豁免设备若外网不通，还会按下方「外网不通撤销豁免次数」另行兜底撤销。'));
		o.datatype = 'range(1,1000)';
		o.placeholder = '10';
		o.default = '10';
		o.rmempty = false;

		o = c.option(form.Value, 'unreachable_streak', _('外网不通撤销豁免次数'),
			_('豁免设备连续多少个采样周期检测不到有效外网连接（无活动连接或仅未回复连接）时自动撤销豁免；0 表示检测到一次就立即解除。'));
		o.datatype = 'range(0,1000)';
		o.placeholder = '0';
		o.default = '0';
		o.rmempty = false;

		o = c.option(form.Value, 'lan_cidr', _('内网网段'),
			_('要检测的内网网段，目前按 /24 处理；留空自动使用 LAN 口网段。'));
		o.placeholder = '192.168.1.0/24';
		o.rmempty = true;

		o = c.option(form.Value, 'infra_ips', _('排除的内网 IP 末段'),
			_('空格分隔的主机末段，不参与检测'));
		o.placeholder = '1 2 254';

		o = c.option(form.Value, 'proxy_ports', _('代理端口列表'),
			_('空格分隔；只有集中连接的目标端口在列表内才判定为自代理。'));
		o.placeholder = '443 8443 2053 2083 2087 2096 8080 8880 10000 10443 80';

		o = c.option(form.Value, 'state_dir', _('状态目录'),
			_('保存每设备命中计数、日志和锁文件的目录；放 /tmp 重启清空。'));
		o.default = '/tmp/rs-selfproxy-detect';
		o.rmempty = false;

		o = c.option(form.Flag, 'debug', _('保留最近一轮采样明细'),
			_('开启后把最近一次 tick 的采样输出保存到状态目录 last_tick，便于排查误判。'));

		return m.render();
	}
});