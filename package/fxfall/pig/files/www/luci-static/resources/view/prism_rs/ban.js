'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require form';
'require rpc';
'require prism_rs.api as api';

var callGuardStatus = rpc.declare({
	object: 'luci.prism_rs',
	method: 'guard_status',
	expect: { '': {} }
});

var callGuardGroups = rpc.declare({
	object: 'luci.prism_rs',
	method: 'guard_groups',
	expect: { '': {} }
});

var callGuardTick = rpc.declare({
	object: 'luci.prism_rs',
	method: 'guard_tick',
	expect: { '': {} }
});

var callBanTraffic = rpc.declare({
	object: 'luci.prism_rs',
	method: 'ban_traffic',
	expect: { '': {} }
});

var callBanTrafficReset = rpc.declare({
	object: 'luci.prism_rs',
	method: 'ban_traffic_reset',
	expect: { '': {} }
});

var guardGroups = [];

function groupTypeLabel(t) {
	return {
		'Selector': '选择组',
		'URLTest': '自动测速',
		'Fallback': '故障转移',
		'LoadBalance': '负载均衡',
		'Relay': '链式代理'
	}[t] || t || '';
}

var RESULT_TEXT = {
	'ok':       { text: '全部通过', cls: 'label label-success' },
	'switched': { text: '命中，已自动换节点', cls: 'label label-success' },
	'hit':      { text: '命中，但没换节点', cls: 'label label-warning' },
	'nofix':    { text: '命中，没找到可用节点', cls: 'label label-danger' },
	'idle':     { text: '没有检测规则', cls: 'label' }
};

function fmtTs(ts) {
	var n = parseInt(ts, 10);
	if (!n || isNaN(n))
		return '—';
	var d = new Date(n * 1000);
	var p = function(v) { return (v < 10 ? '0' : '') + v; };
	return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
		p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function fmtBytes(b) {
	var n = parseFloat(b) || 0;
	if (n <= 0) return '0 B';
	var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
	while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
	return (i === 0 ? Math.round(n) : n.toFixed(n >= 100 ? 0 : 1)) + ' ' + u[i];
}

function paintStatus(box, s) {
	dom.content(box, null);
	s = s || {};
	var info = RESULT_TEXT[s.result || ''] || { text: '还没检测过', cls: 'label' };
	var daemon = (s.daemon === true || s.daemon === 1);
	var ticking = (s.ticking === true || s.ticking === 1);

	box.appendChild(E('div', { 'style': 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;row-gap:6px;' }, [
		E('span', { 'class': 'label ' + (daemon ? 'label-success' : 'label') },
			daemon ? '守护运行中' : '守护未运行'),
		ticking ? E('span', { 'class': 'label label-warning' }, '正在检测…') : '',
		s.mode === 'on_access' ? E('span', { 'class': 'label label-info' }, '访问触发') : '',
		E('span', { 'class': info.cls }, info.text),
		E('span', { 'style': 'color:#777;' }, '最近检测：' + fmtTs(s.ts))
	]));
	if (s.group)
		box.appendChild(E('div', { 'style': 'color:#555;' },
			'检测策略组：' + s.group + '（' + (s.group_mode === 'manual' ? '手动指定' : '自动跟随分流规则') + '）' +
			(s.fixed ? ' · 固定节点：' + s.fixed : '')));
	if (s.node)
		box.appendChild(E('div', { 'style': 'color:#555;' }, '当前节点：' + s.node));
	if (s.detail)
		box.appendChild(E('div', { 'style': 'color:#777;font-size:12px;word-break:break-all;' }, s.detail));
	if (String(s.relax_enabled) === '1') {
		var rtxt = '';
		if (s.relax_state === 'relaxed')
			rtxt = '闲置放宽中 → ' + (s.relax_node || '—') + '（自 ' + fmtTs(s.relax_since) + ' 起）';
		else
			rtxt = '闲置放宽待命 · 上次访问检测网站：' + (s.last_seen ? (fmtTs(s.last_seen) + (s.last_seen_host ? '（' + s.last_seen_host + '）' : '')) : '无记录') +
				' · 阈值 ' + (s.relax_after || '30') + ({ 'h': ' 小时', 'm': ' 分钟' }[s.relax_unit || 'm'] || ' 分钟');
		box.appendChild(E('div', { 'style': 'color:#555;' }, rtxt));
	}
}

return view.extend({
	load: function() {
		return Promise.all([
			uci.load('prism_rs'),
			callGuardGroups().catch(function() { return {}; })
		]).then(function(res) {
			var r = res[1] || {};
			guardGroups = Array.isArray(r.groups) ? r.groups : [];
		});
	},

	render: function() {
		var m = new form.Map('prism_rs', _('Prism RS — 防 BAN'),
			_('用节点去访问指定网址，命中封禁特征（403/429/451/503 或正文关键词）就判为被封；守护还会在命中时自动换到一个能过的节点。'));

		/* ---- 守护：常驻进程，按间隔用「当前节点」做一轮检测 ---- */
		var g = m.section(form.NamedSection, 'config', 'main', _('守护'));
		g.anonymous = true;
		g.addremove = false;

		var o;
		o = g.option(form.Flag, 'ban_guard_enabled', _('启用防 BAN 守护'),
			_('常驻守护每隔一段时间用当前正在用的节点检测一轮，命中就自动切到一个能过的节点。关闭时守护进程只休眠，不占资源。'));
		o.rmempty = false;

		o = g.option(form.ListValue, 'ban_guard_mode', _('检测触发方式'),
			_('定时检测：按下方间隔后台轮询；客户端访问时检测：不再定时探测，只在局域网客户端实际打开检测网址时触发一轮检测；命中同样自动换节点，并在换节点后断开旧连接促使浏览器刷新。'));
		o.value('schedule', _('定时检测'));
		o.value('on_access', _('客户端访问时检测'));
		o.default = 'schedule';
		o.rmempty = false;
		o.depends('ban_guard_enabled', '1');

		o = g.option(form.ListValue, 'ban_guard_group', _('检测策略组'),
			_('防 BAN 守护要检测并切换哪个策略组。选“自动（跟随分流规则）”时，会按检测网址在分流规则里实际命中的目标组自动确定；也可以手动指定某个策略组。'));
		o.value('auto', _('自动（跟随分流规则）'));
		o.default = 'auto';
		o.rmempty = false;
		o.depends('ban_guard_enabled', '1');
		(function() {
			var seen = { auto: true };
			(guardGroups || []).forEach(function(gr) {
				if (!gr || !gr.name || seen[gr.name]) return;
				seen[gr.name] = true;
				o.value(gr.name, gr.name + (gr.type ? '（' + groupTypeLabel(gr.type) + '）' : ''));
			});
		})();

		o = g.option(form.Value, 'ban_guard_interval', _('检测间隔'),
			_('仅「定时检测」模式使用，与右侧单位组合：秒 5–86400，分钟 1–1440，小时 1–168。间隔越短越费节点流量（每条规则一次 GET，走 gzip 压缩，单次几十 KB）。'));
		o.placeholder = '1';
		o.default = '1';
		o.depends('ban_guard_enabled', '1');
		o.validate = function(section_id, value) {
			/* 单位是「秒/分钟/小时」，合法区间跟着单位走，不能再固定成 5-1440 */
			var unit = null;
			var sel = document.querySelector('select[id*="prism_rs.config.ban_guard_unit"]');
			if (sel && sel.value) unit = sel.value;
			if (!unit) unit = uci.get('prism_rs', 'config', 'ban_guard_unit') || 'm';
			var lim = (unit === 's') ? [ 5, 86400 ] : (unit === 'h') ? [ 1, 168 ] : [ 1, 1440 ];
			var unitName = (unit === 's') ? _('秒') : (unit === 'h') ? _('小时') : _('分钟');
			var n = parseInt(value, 10);
			if (isNaN(n) || n < lim[0] || n > lim[1])
				return _('当前单位是') + unitName + _('，请填 ') + lim[0] + '–' + lim[1] + _(' 之间的整数');
			return true;
		};

		o = g.option(form.ListValue, 'ban_guard_unit', _('间隔单位'),
			_('秒适合调试；分钟/小时适合长期挂着。'));
		o.value('s', _('秒'));
		o.value('m', _('分钟'));
		o.value('h', _('小时'));
		o.default = 'h';
		o.depends('ban_guard_enabled', '1');

		o = g.option(form.Flag, 'ban_guard_relax', '闲置放宽：长时间不访问检测网站时切到高速被禁节点',
			'仅「客户端访问时检测」模式生效。连续一段时间没有任何局域网设备访问上面的检测网址后，把「🚀节点选择」自动切到测速结果里因防 BAN 被剔除（ban_flag=1）的最快节点；一旦再次检测到访问这些网站（或关闭本开关），立刻切回安全节点。检测域名的客户端流量已由 SRC-IP 限定的分流规则固定走「⚡测速优选-url-test」安全组，放宽期间打开检测网站也不会经由被禁节点。');
		o.rmempty = false;
		o.depends('ban_guard_enabled', '1');

		o = g.option(form.Value, 'ban_guard_relax_after', '闲置多久后放宽',
			'从最后一次检测到访问检测网站（或守护启动）起计时，超过该时长就切到高速被禁节点。单位与右侧配合：分钟 1–1440，小时 1–168。');
		o.placeholder = '30';
		o.default = '30';
		o.depends('ban_guard_relax', '1');
		o.validate = function(section_id, value) {
			var unit = null;
			var sel = document.querySelector('select[id*="prism_rs.config.ban_guard_relax_unit"]');
			if (sel && sel.value) unit = sel.value;
			if (!unit) unit = uci.get('prism_rs', 'config', 'ban_guard_relax_unit') || 'm';
			var lim = (unit === 'h') ? [ 1, 168 ] : [ 1, 1440 ];
			var unitName = (unit === 'h') ? '小时' : '分钟';
			var n = parseInt(value, 10);
			if (isNaN(n) || n < lim[0] || n > lim[1])
				return '当前单位是' + unitName + '，请填 ' + lim[0] + '–' + lim[1] + ' 之间的整数';
			return true;
		};

		o = g.option(form.ListValue, 'ban_guard_relax_unit', '放宽计时单位');
		o.value('m', '分钟');
		o.value('h', '小时');
		o.default = 'm';
		o.depends('ban_guard_relax', '1');

		/* 运行状态 + 立即检测 */
		o = g.option(form.DummyValue, '_guard_status', _('运行状态'));
		o.rawhtml = true;
		o.cfgvalue = function() { return ''; };
		o.render = function() {
			var box = E('div', { 'style': 'margin-top:2px;line-height:1.8;color:#555;' });

			var refresh = function() {
				return callGuardStatus().then(function(s) {
					paintStatus(box, s);
					return s || {};
				}).catch(function() {
					paintStatus(box, {});
					return {};
				});
			};

			var tickBtn = E('button', {
				'class': 'btn cbi-button cbi-button-action',
				'click': function(ev) {
					ev.preventDefault();
					var btn = ev.currentTarget;
					btn.disabled = true;
					return callGuardTick().then(function(r) {
						if (r && r.ok === false)
							ui.addNotification(null, E('p', {}, r.msg || '已在检测中'), 'warn');
						var n = 0;
						var poll = function() {
							n++;
							return refresh().then(function(s) {
								if ((s.ticking === true || s.ticking === 1) && n < 15)
									return new Promise(function(ok) { window.setTimeout(ok, 2000); }).then(poll);
								return s;
							});
						};
						return poll();
					}).catch(function(err) {
						ui.addNotification(null, E('p', {}, String(err && err.message || err)), 'error');
					}).then(function() {
						btn.disabled = false;
					});
				}
			}, _('立即检测'));

			var rsBtn = E('button', {
				'class': 'btn cbi-button',
				'click': function(ev) {
					ev.preventDefault();
					return api.action('banguard_restart').then(function() {
						ui.addNotification(null, E('p', {}, _('守护进程已重启')), 'info');
						return refresh();
					}).catch(function(err) {
						ui.addNotification(null, E('p', {}, String(err && err.message || err)), 'error');
					});
				}
			}, _('重启守护'));

			refresh();

			return E('div', { 'style': 'display:flex;flex-direction:column;gap:8px;' }, [
				E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap;' }, [ tickBtn, rsBtn ]),
				box
			]);
		};

		/* ---- 检测规则：写在 speedtest 段，优选测速和守护共用同一份 ---- */
		var r = m.section(form.NamedSection, 'speedtest', 'speedtest', _('检测规则'));
		r.anonymous = true;
		r.addremove = false;

		o = r.option(form.ListValue, 'ban_enabled', _('优选测速时检测'),
			_('开着的话，跑「生成组/测速优选」时会顺带检测每个节点，命中节点不进精选。守护不受这个开关影响。'));
		o.value('1', _('开启'));
		o.value('0', _('关闭'));
		o.default = '1';

		o = r.option(form.ListValue, 'ban_action', _('命中动作'),
			_('剔除 = 该节点不进“⚡测速优选”和各类策略组；仅标注 = 照常参与，只在测速结果里打红标。'));
		o.value('exclude', _('剔除该节点（推荐）'));
		o.value('mark', _('仅标注'));
		o.default = 'exclude';

		o = r.option(form.Value, 'ban_timeout', _('单站超时'),
			_('单条规则最多等多久，单位秒。超过即按“没命中”处理。'));
		o.datatype = 'range(2,30)';
		o.placeholder = '6';
		o.default = '6';

		o = r.option(form.DynamicList, 'ban_urls', _('检测网址与关键词'),
			_('每条填「网址|关键词1,关键词2」。返回 403/429/451/503 或正文命中任一关键词即判为被封。' +
			  '需要登录或纯 JS 渲染的封禁页抓不到；别把正常页也有的词（如 challenge-platform、所在國家）当关键词。'));
		o.placeholder = 'https://example.com/|关键词1,关键词2';

		/* ---- 流量统计：守护每轮探测实际消耗的流量（正文+响应头，gzip 传输后字节） ---- */
		o = r.option(form.DummyValue, '_ban_traffic', _('检测消耗流量'));
		o.rawhtml = true;
		o.cfgvalue = function() { return ''; };
		o.render = function() {
			var box = E('div', { 'style': 'display:flex;flex-direction:column;gap:8px;' });
			/* 详情单独一个容器：刷新时只清这里，下面那排按钮不能被一起清掉 */
			var detail = E('div', { 'style': 'display:flex;flex-direction:column;gap:8px;' });
			box.appendChild(detail);

			var paint = function(t) {
				dom.content(detail, null);
				t = t || {};
				var tot = parseInt(t.total, 10) || 0;
				var cnt = parseInt(t.count, 10) || 0;
				var rows = Array.isArray(t.rules) ? t.rules.slice() : [];

				/* 规则里还没跑过的也列出来，显示 0 */
				var seen = {};
				rows.forEach(function(r0) { seen[r0.url] = true; });
				var uciUrls = uci.get('prism_rs', 'speedtest', 'ban_urls') || [];
				if (typeof(uciUrls) === 'string') uciUrls = [ uciUrls ];
				uciUrls.forEach(function(v) {
					var u = String(v).split('|')[0];
					if (u && !seen[u]) { seen[u] = true; rows.push({ url: u, bytes: 0, count: 0 }); }
				});
				rows.sort(function(a, b) { return (parseInt(b.bytes, 10) || 0) - (parseInt(a.bytes, 10) || 0); });

				detail.appendChild(E('div', { 'style': 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;' }, [
					E('span', { 'style': 'font-size:15px;font-weight:600;color:#333;' }, fmtBytes(tot)),
					E('span', { 'class': 'label', 'style': 'font-weight:400;' }, '共 ' + cnt + ' 次探测'),
					E('span', { 'style': 'color:#777;font-size:12px;' }, '最近记录：' + fmtTs(t.last_ts))
				]));

				if (!rows.length) {
					detail.appendChild(E('div', { 'style': 'color:#777;' }, '还没有记录，守护跑一轮后这里会出现数据。'));
				}
				else {
					var tb = E('table', { 'class': 'table', 'style': 'width:auto;min-width:480px;max-width:100%;margin:0;' });
					tb.appendChild(E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th', 'style': 'width:auto;' }, '网址'),
						E('th', { 'class': 'th', 'style': 'width:90px;text-align:right;' }, '探测次数'),
						E('th', { 'class': 'th', 'style': 'width:110px;text-align:right;' }, '消耗流量'),
						E('th', { 'class': 'th', 'style': 'width:90px;text-align:right;' }, '占比')
					]));
					rows.forEach(function(x) {
						var b = parseInt(x.bytes, 10) || 0;
						var pct = tot > 0 ? (b * 100 / tot) : 0;
						tb.appendChild(E('tr', { 'class': 'tr' }, [
							E('td', { 'class': 'td', 'style': 'word-break:break-all;' }, x.url || '—'),
							E('td', { 'class': 'td', 'style': 'text-align:right;' }, String(parseInt(x.count, 10) || 0)),
							E('td', { 'class': 'td', 'style': 'text-align:right;white-space:nowrap;' }, fmtBytes(b)),
							E('td', { 'class': 'td', 'style': 'text-align:right;color:#777;' }, (pct >= 1 ? pct.toFixed(0) : pct.toFixed(1)) + '%')
						]));
					});
					detail.appendChild(E('div', { 'style': 'overflow-x:auto;' }, [ tb ]));
				}
				detail.appendChild(E('div', { 'style': 'color:#777;font-size:12px;' },
					'统计口径：守护每轮对每条规则发起一次 GET，已启用 gzip 压缩传输，按实际传输的压缩字节 + 响应头累加；优选测速里的防 BAN 探测不计入。'));
			};

			var btnRow = E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap;' });
			btnRow.appendChild(E('button', {
				'class': 'btn cbi-button',
				'click': function(ev) {
					ev.preventDefault();
					return callBanTraffic().then(paint).catch(function() { paint({}); });
				}
			}, _('刷新')));
			btnRow.appendChild(E('button', {
				'class': 'btn cbi-button cbi-button-reset',
				'click': function(ev) {
					ev.preventDefault();
					if (!confirm(_('把已累计的流量记录全部清零？')))
						return;
					return callBanTrafficReset().then(function() {
						ui.addNotification(null, E('p', {}, _('流量记录已清除')), 'info');
						return callBanTraffic().then(paint);
					}).catch(function(err) {
						ui.addNotification(null, E('p', {}, String(err && err.message || err)), 'error');
					});
				}
			}, _('清除流量记录')));
			box.appendChild(btnRow);

			callBanTraffic().then(paint).catch(function() { paint({}); });
			return box;
		};

		return m.render();
	}
});
