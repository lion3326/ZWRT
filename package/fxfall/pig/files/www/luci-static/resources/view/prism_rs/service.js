'use strict';
'require view';
'require dom';
'require poll';
'require uci';
'require form';
'require ui';
'require rpc';
'require prism_rs.api as api';

var callBanTraffic = rpc.declare({
	object: 'luci.prism_rs',
	method: 'ban_traffic',
	expect: { '': {} }
});

/* 网关角色的网卡名由 profiles/lab-tun.yaml 的 tun.device 决定，uci 只是缺省值。
 * 这里在页面加载时把 profile 里的真实值读出来，渲染成只读提示，避免用户以为
 * 「改了输入框就改了网卡」。路径在读 ACL 里已放行（/etc/prism-rs/profiles/*）。 */
var TUN_PROFILE = '/etc/prism-rs/profiles/lab-tun.yaml';
var tunProfState = { loaded: false, is_gw: false, dev: '' };

/* 防 BAN 守护累计探测流量（/etc/prism-rs/ban_traffic.tsv 汇总） */
var banTraffic = { total: 0, count: 0, rules: [] };
var banLoaded = false;

/* 主路由 lite 探针的状态：它把测速结果 ssh 推到 /etc/prism-rs/speedtest/，
 * 这里只看结果文件的新鲜度判断它还在不在线，不额外要求 lite 暴露接口。 */
var liteCache = {};
var liteLoaded = false;

function escHtml(s) {
	return String(s).replace(/[&<>"']/g, function(ch) {
		return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
	});
}

/* 内存上限异常计数：核心日志里 [OOM] 触发记录（armed / triggered），
 * 大于 0 说明 --memory-limit 可能设置过低。 */
function memOomCountInner(st) {
	var mode = uci.get('prism_rs', 'config', 'memory_limit_mode') || 'custom';
	if (mode === 'off')
		return '<span style="color:#666">' + _('限制已关闭，不统计') + '</span>';
	var n = Number((st && st.memory_oom_count) || 0);
	if (isNaN(n) || n < 0)
		n = 0;
	if (n > 0)
		return '<strong style="color:#b3261e">' + _('已触发 ') + n + _(' 次') + '</strong> ' +
			'<span style="color:#b3261e">' + _('当前内存限制可能过低，建议加大内存上限') + '</span>';
	return '<span style="color:#1b7f3b">' + _('0 次（正常）') + '</span>';
}

function modeLabel(mode) {
	if (mode === 'global')
		return _('全局转发 (Global)');
	if (mode === 'direct')
		return _('全局直连 (Direct)');
	return _('规则路由 (Rule)');
}

function aclSummaryBadge(st) {
	var mode = (st && st.acl_mode) || uci.get('prism_rs', 'config', 'acl_mode') || 'disabled';
	var lanCnt = Number((st && st.acl_lan_count) || 0);
	var wanCnt = Number((st && st.acl_wan_count) || 0);
	var total = lanCnt + wanCnt;
	if (mode === 'blacklist')
		return api.badge(total > 0 ? 'warning' : 'neutral', _('黑名单模式 (') + total + _(' 条)'));
	if (mode === 'whitelist')
		return api.badge(total > 0 ? 'notice' : 'warning', _('白名单模式 (') + total + _(' 条)'));
	return api.badge('neutral', _('访问控制：默认'));
}

function renderCoreSchedPanel() {
	var built = false;
	var cpuCount = 0;
	var cpuBoxes = [];
	var enabledBox = null;
	var coreRunning = false;
	var speedTimer = null;
	var live = E('p', { 'style': 'margin:8px 0 0;' }, '');
	var root = E('div', {}, [
		E('p', { 'class': 'spinning' }, _('正在检测 CPU 核心数量…'))
	]);

	function splitCpus(raw) {
		if (Array.isArray(raw))
			raw = raw.join(',');
		return String(raw || '').split(/[,\s]+/).filter(function(x) { return /^\d+$/.test(x); });
	}
	function setChecked(el, on) {
		el.checked = !!on;
		if (on && el.setAttribute)
			el.setAttribute('checked', 'checked');
		else if (!on && el.removeAttribute)
			el.removeAttribute('checked');
	}
	function updateLive(info) {
		if (!live)
			return;
		var nodes = [];
		if (info && info.affinity)
			nodes.push(api.badge('info', _('当前核心亲和性: ') + info.affinity));
		else if (coreRunning)
			nodes.push(api.badge('neutral', _('当前核心：默认调度')));
		else
			nodes.push(api.badge('warning', _('核心未运行')));
		dom.content(live, nodes);
	}
	function saveUciAndRestart(enabled, cpus, okMsg) {
		uci.set('prism_rs', 'config', 'core_sched_enabled', enabled ? '1' : '0');
		uci.set('prism_rs', 'config', 'core_sched_cpus', cpus.join(','));
		api.showBusyModal(_('保存核心调度'), _('正在写入 UCI…'));
		uci.save()
			.then(function() { return uci.apply(); })
			.then(function() {
				if (!coreRunning)
					return { skipped: true };
				return api.action('restart', '', '').catch(function() { return { ok: false }; });
			})
			.then(function(r) {
				if (r && r.skipped) {
					api.showResultModal(_('已保存'), true, _('核心调度已写入 UCI。当前核心未运行，下次启动时生效。'));
					return;
				}
				var ok = !!(r && r.ok !== false);
				api.showResultModal(ok ? _('已应用') : _('已保存，重启失败'), ok,
					ok ? (okMsg || _('核心调度已写入 UCI，核心已重启。'))
					   : _('UCI 已保存，但服务重启失败。执行 /etc/init.d/prism-rs restart 后生效。'));
			})
			.catch(function(err) {
				api.showResultModal(_('请求异常'), false, String(err && err.message || err));
			});
	}
	function pollSpeedtest() {
		speedTimer = null;
		api.coreSchedSpeedtestStatus().then(function(res) {
			if (!res) {
				api.showResultModal(_('请求异常'), false, _('无法读取测速状态'));
				return;
			}
			if (res.running) {
				var detail = _('进度 ') + (res.done || 0) + '/' + (res.total || 0);
				if (res.current_label)
					detail += _('；正在测：') + res.current_label;
				var doneList = (res.results || []).map(function(x) {
					return x.label + ' ' + (x.ok ? (x.mbps + ' Mbps') : _('失败'));
				}).join('，');
				if (doneList)
					detail += _('；已完成：') + doneList;
				api.showBusyModal(_('自动测速并绑核'), detail);
				speedTimer = setTimeout(pollSpeedtest, 1000);
				return;
			}
			if (res.state === 'done' && res.winner_label) {
				var winEnabled = String(res.winner_enabled) === '1';
				var winCpus = String(res.winner_cpus || '').split(/[,\s]+/).filter(function(x) { return /^\d+$/.test(x); });
				setChecked(enabledBox, winEnabled);
				cpuBoxes.forEach(function(cb) { setChecked(cb, winEnabled && winCpus.indexOf(cb.value) >= 0); });
				var lines = (res.results || []).map(function(x) {
					return x.label + '：' + (x.ok ? (x.mbps + ' Mbps') : _('失败'));
				}).join('；');
				api.showResultModal(_('自动测速完成'), true,
					_('已绑定：') + res.winner_label + '（' + res.winner_mbps + ' Mbps）。' +
					(lines ? _(' 结果：') + lines : '') + _(' 核心已重启，约 5 秒后状态自动刷新。'));
				api.cpuInfo().then(function(info) {
					coreRunning = !!(info && (info.pid || info.affinity));
					updateLive(info);
				}).catch(function() {});
			} else {
				api.showResultModal(_('自动测速失败'), false,
					res.error || _('测速未得到有效结果，已恢复原配置。'));
			}
		}).catch(function(err) {
			api.showResultModal(_('请求异常'), false, String(err && err.message || err));
		});
	}
	function resumeSpeedtest() {
		if (speedTimer)
			return;
		api.coreSchedSpeedtestStatus().then(function(res) {
			if (res && res.running && !speedTimer) {
				api.showBusyModal(_('自动测速并绑核'), _('正在测速，请稍候…'));
				speedTimer = setTimeout(pollSpeedtest, 800);
			}
		}).catch(function() {});
	}
	function startSpeedtest() {
		api.showConfirmModal(_('自动测速并绑核'),
			_('将依次测试“默认调度（不绑核）”和每个 CPU 核心；每项都会重启核心并固定同一节点，通过代理下载约 12MB 进行测速，期间网络会中断约 1–2 分钟。完成后自动绑定速度最快的方案。'),
			_('开始测速'), function() {
				api.coreSchedSpeedtestStart().then(function(res) {
					if (!res || res.ok === false) {
						api.showResultModal(_('无法开始测速'), false,
							(res && res.error) || _('启动失败'));
						return;
					}
					api.showBusyModal(_('自动测速并绑核'), _('正在启动测速…'));
					speedTimer = setTimeout(pollSpeedtest, 800);
				}).catch(function(err) {
					api.showResultModal(_('请求异常'), false, String(err && err.message || err));
				});
			});
	}
	function build(info) {
		coreRunning = !!(info && (info.pid || info.affinity));
		cpuCount = Number((info && info.count) || 0) || 1;
		var cpus = (info && info.cpus && info.cpus.length) ? info.cpus.map(String) : [];
		if (!cpus.length) {
			for (var i = 0; i < cpuCount; i++)
				cpus.push(String(i));
		}
		var rawEnabled = uci.get('prism_rs', 'config', 'core_sched_enabled');
		var unset = (rawEnabled === undefined || rawEnabled === null || rawEnabled === '');
		var enabledDefault = unset ? (cpuCount === 2) : String(rawEnabled) === '1';
		var selected = splitCpus(uci.get('prism_rs', 'config', 'core_sched_cpus'));
		if (!selected.length && enabledDefault)
			selected = ['0'];

		enabledBox = E('input', { 'type': 'checkbox', 'style': 'margin:0 6px 0 0;vertical-align:middle;' });
		setChecked(enabledBox, enabledDefault);
		cpuBoxes = cpus.map(function(c) {
			var cb = E('input', { 'type': 'checkbox', 'value': c, 'style': 'margin:0 4px 0 0;vertical-align:middle;' });
			setChecked(cb, selected.indexOf(c) >= 0);
			return cb;
		});
		if (enabledBox.addEventListener) {
			enabledBox.addEventListener('change', function() {
				if (enabledBox.checked && !cpuBoxes.some(function(cb) { return cb.checked; }))
					setChecked(cpuBoxes[0], true);
			});
		}
		var listNode = E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:10px;' }, cpuBoxes.map(function(cb) {
			return E('label', { 'style': 'white-space:nowrap;cursor:pointer;' }, [ cb, E('span', {}, 'CPU' + cb.value) ]);
		}));
		var saveBtn = E('button', {
			'class': 'btn cbi-button cbi-button-apply',
			'click': function(ev) {
				ev.preventDefault();
				var sel = cpuBoxes.filter(function(cb) { return cb.checked; }).map(function(cb) { return cb.value; });
				if (enabledBox.checked && !sel.length) {
					api.showResultModal(_('参数错误'), false, _('启用核心调度时，至少选择一个 CPU 核心。'));
					return;
				}
				api.showConfirmModal(_('应用核心调度'),
					_('保存后会重启核心，正在使用的连接会短暂中断。'),
					_('保存并重启'), function() {
						saveUciAndRestart(enabledBox.checked, sel);
					});
			}
		}, _('保存核心调度'));
		var autoBtn = E('button', {
			'class': 'btn cbi-button cbi-button-neutral',
			'click': function(ev) {
				ev.preventDefault();
				api.showBusyModal(_('自动检测核心调度'), _('正在采样 1 秒各核心中断负载…'));
				api.coreSchedAutoDetect().then(function(res) {
					if (!res || res.ok === false) {
						api.showResultModal(_('自动检测失败'), false,
							(res && res.error) || _('无法读取核心中断统计。'));
						return;
					}
					var best = String(res.best_cpu != null ? res.best_cpu : '0');
					setChecked(enabledBox, true);
					cpuBoxes.forEach(function(cb) { setChecked(cb, cb.value === best); });
					saveUciAndRestart(true, [best],
						_('检测完成：CPU') + best + _(' 中断负载最低，已绑定并重启核心。'));
				}).catch(function(err) {
					api.showResultModal(_('请求异常'), false, String(err && err.message || err));
				});
			}
		}, _('自动检测并绑核'));
		var speedBtn = E('button', {
			'class': 'btn cbi-button cbi-button-positive',
			'click': function(ev) {
				ev.preventDefault();
				startSpeedtest();
			}
		}, _('自动测速并绑核'));
		var table = E('table', { 'class': 'table' }, [
			E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '30%' }, [
					E('label', {}, [ enabledBox, E('strong', {}, _('启用核心调度')) ]),
					E('div', { 'style': 'opacity:.7;font-size:12px;margin-top:2px;' },
						_('关闭后使用系统默认调度。未配置时：双核默认绑定 CPU0，四核及以上默认不绑核。'))
				]),
				E('td', { 'class': 'td left' },
					_('自动检测到 ') + cpuCount + _(' 个 CPU 核心；启用后可勾选一个或多个要绑定的核心。'))
			]),
			E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, [
					E('strong', {}, _('绑定核心')),
					E('div', { 'style': 'opacity:.7;font-size:12px;margin-top:2px;' },
						_('对应 taskset -c 列表，仅在启用时生效；“自动检测”按中断负载选核，“自动测速”按实际下载速度选核。'))
				]),
				E('td', { 'class': 'td left' }, listNode)
			])
		]);
		dom.content(root, E('div', {}, [
			table,
			E('p', { 'style': 'margin:8px 0 0;display:flex;flex-wrap:wrap;gap:6px;' }, [ saveBtn, autoBtn, speedBtn ]),
			live
		]));
		built = true;
		updateLive(info);
		resumeSpeedtest();
	}
	api.cpuInfo().then(function(info) {
		if (info && info.count)
			build(info);
		else
			dom.content(root, E('p', { 'style': 'color:#b3261e;' }, _('无法检测 CPU 核心数量。')));
	}).catch(function(err) {
		dom.content(root, E('p', { 'style': 'color:#b3261e;' },
			_('检测 CPU 核心失败：') + String(err && err.message || err)));
	});
	return root;
}

return view.extend({
	load: function() {
		liteCache = {};
		liteLoaded = false;
		banTraffic = { total: 0, count: 0, rules: [] };
		banLoaded = false;
		/* r102: 首屏只等 uci（网关+TUN 角色额外等一次很轻的 profile 文本读取）；
		 * status / lite 探针 / 防 BAN 流量 / IP 信息全部在 render 后并行异步加载并
		 * 回填，任何一项探测慢都不阻塞页面出现。 */
		return uci.load('prism_rs').then(function() {
			var role = uci.get('prism_rs', 'config', 'role') || 'router';
			var mode = uci.get('prism_rs', 'config', 'dataplane_mode') || 'hybrid';
			tunProfState.is_gw = (role === 'gateway');
			if (!tunProfState.is_gw || mode !== 'tun')
				return { _status_loading: true };
			/* 走 ubus 的 get_profile（ACL 已放行），不要用 fs.read —— 后者依赖
			 * 另一个 file-exec 权限，在只授予 file read 的 ACL 下会被拒。 */
			return api.loadProfileText(TUN_PROFILE).then(function(loaded) {
				var txt = (loaded && loaded.content) || '';
				var m = /^[ \t]*device:[ \t]*["']?([A-Za-z0-9._-]+)/m.exec(txt);
				tunProfState.dev = m ? m[1] : '';
				tunProfState.loaded = true;
				return { _status_loading: true };
			}).catch(function() {
				tunProfState.loaded = true;
				return { _status_loading: true };
			});
		});
	},

	render: function(latestSt) {
		latestSt = latestSt || {};
		var pollInFlight = false;
		var statusTableWrap = E('div', {});
		var coreSchedPanel = renderCoreSchedPanel();
		var ipInfoState = { data: null, timer: null, busy: false };

		var fetchIpInfo = function(force, tries) {
			if (ipInfoState.busy)
				return;
			if (ipInfoState.timer) {
				clearTimeout(ipInfoState.timer);
				ipInfoState.timer = null;
			}
			ipInfoState.busy = true;
			var req = force ? api.ipinfoRefresh() : api.ipinfo();
			return req.then(function(d) {
				ipInfoState.busy = false;
				if (!d)
					return;
				ipInfoState.data = d;
				if (latestSt)
					dom.content(statusTableWrap, renderStatusSection(latestSt));
				var refreshing = (d.refreshing === true || String(d.refreshing) === '1');
				var n = (typeof tries === 'number') ? tries : 0;
				if (refreshing && n < 20) {
					ipInfoState.timer = setTimeout(function() {
						ipInfoState.timer = null;
						fetchIpInfo(false, n + 1);
					}, 1500);
				}
			}).catch(function() {
				ipInfoState.busy = false;
			});
		};

		var syncEnabledDom = function(valStr) {
			var cb = document.getElementById('widget.cbid.prism_rs.config.enabled');
			if (cb && cb.type === 'checkbox')
				cb.checked = (valStr === '1');
			uci.set('prism_rs', 'config', 'enabled', valStr);
		};

		var runServiceAction = function(act, busyText, doneTitle, doneMsg) {
			api.showBusyModal(_('服务控制'), busyText);
			return api.action(act, '', '').then(function(res) {
				return api.status().catch(function() { return latestSt; }).then(function(nextSt) {
					if (nextSt) {
						latestSt = nextSt;
						dom.content(statusTableWrap, renderStatusSection(nextSt));
						var oomEl0 = document.getElementById('prism-mem-oom-count');
						if (oomEl0) oomEl0.innerHTML = memOomCountInner(nextSt);
					}
					if (res && res.ok === false) {
						api.showResultModal(_('服务操作失败'), false, res.error || _('请前往“运行诊断”查看详细日志。'));
						return;
					}
					if (act === 'start' || act === 'restart')
						syncEnabledDom('1');
					else if (act === 'stop')
						syncEnabledDom('0');
					api.showResultModal(doneTitle, true, doneMsg + (nextSt && nextSt.last_error ? (_('\n提示：') + nextSt.last_error) : ''));
				});
			}).catch(function(err) {
				api.showResultModal(_('请求异常'), false, String(err && err.message || err));
			});
		};

		/* 一键自检：把「跑没跑 / 布没布防 / 加密走没走硬件」拆成逐项结论，
		 * 全部取自 status 的现有字段，不额外要求 ctl 支持新接口；ctl diag 的原始文本
		 * 作为附注折叠在弹窗底部，方便贴日志。 */
		var selfCheckItems = function(st) {
			st = st || {};
			var items = [];
			var push = function(level, name, detail) {
				items.push({ level: level, name: name, detail: detail });
			};
			var npu = api.parseKvLine(st.npu_tun || '');
			var hw = st.hw || {};
			var sec = hw.sec || {};

			push(st.running ? 'ok' : 'fail', _('服务进程'),
				st.running ? (_('运行中，PID ') + (st.pid || '-')) : _('未运行，先点“启动服务”'));

			push(st.nft_active ? 'ok' : 'warn', _('FW4 规则'),
				st.nft_active ? _('已挂载到 nftables') : _('未激活，策略路由不生效'));

			var dnsMode = st.dns_mode || (uci.get('prism_rs', 'config', 'dns_hijack') === '1' ? 'core' : 'adh');
			var dnsCfg = String(uci.get('prism_rs', 'config', 'off_dns_upstream') || '').trim();
			var dnsUp = st.dns_upstream || dnsCfg || '';
			var dnsOk = st.dns_ok === true || String(st.dns_ok) === '1';
			var dnsPort = st.dns_port || uci.get('prism_rs', 'config', 'dns_port') || '1053';
			var dnsName = st.dns_name || uci.get('prism_rs', 'config', 'local_dns_name') || _('本地 DNS');
			var dnsState, dnsLocal;

			if (dnsMode === 'core') {
				dnsState = dnsOk ? (_('核心接管中 (:') + dnsPort + _(')，DNS 与规则生效'))
				                 : (_('核心 DNS 未应答 (:') + dnsPort + _(')'));
				dnsLocal = _('dnsmasq → 127.0.0.1#') + dnsPort + _('（核心内置）');
			}
			else if (!dnsCfg) {
				dnsState = _('未配置本地 DNS（到「路由与地理库 → DNS」填地址）');
				dnsLocal = _('dnsmasq → 上游 DNS');
			}
			else {
				dnsState = dnsOk ? (dnsName + _(' 应答正常（') + dnsUp + _('）'))
				                 : (dnsName + _(' 无应答：') + dnsUp);
				dnsLocal = _('dnsmasq → ') + dnsUp;
			}
			if (st.dns_resolv && st.dns_resolv !== '127.0.0.1' && st.dns_resolv !== '::1')
				dnsLocal += _('，resolv.conf: ') + st.dns_resolv;

			push(dnsMode === 'core' ? (dnsOk ? 'ok' : 'fail') : (!dnsCfg ? 'warn' : (dnsOk ? 'ok' : 'fail')),
				_('本地 DNS 运行状态'), dnsState);
			push('ok', _('本机 DNS'), dnsLocal);

			var mode = st.dataplane_mode || uci.get('prism_rs', 'config', 'dataplane_mode') || 'tun';
			push('ok', _('数据面模式'),
				mode === 'hybrid' ? _('混合零拷贝 (TPROXY + TUN)') : _('TUN 内核直通'));

			var tunDev = st.tun_device || uci.get('prism_rs', 'config', 'tun_device') || 'prism0';
			var tunUp = st.tun_up === true || String(st.tun_up) === '1';
			push(tunUp ? 'ok' : (mode === 'tun' ? 'fail' : 'warn'), _('TUN 网卡 ') + tunDev,
				tunUp ? _('已建立') :
				(mode === 'tun' ? _('未建立，看“运行诊断”里的核心启动日志') : _('混合模式不建 TUN，正常')));

			var npuOn = String(st.npu_offload) === '1' || st.npu_offload === true ||
				     uci.get('prism_rs', 'config', 'npu_offload') === '1';
			if (!npuOn) {
				push('warn', _('NPU 直通'), _('已关闭，全靠 CPU 转发'));
			} else if (npu.enabled === '1') {
				var xmit = parseInt(npu.rx_xmit_packets, 10) || 0;
				push(xmit > 0 ? 'ok' : 'warn', _('NPU 布防'),
					xmit > 0 ? (_('已布防，直灌 ') + xmit + _(' 包')) :
						   _('已布防但没有直灌包（bound=') + (npu.bound_dev || 'none') + _(')'));
			} else {
				push('warn', _('NPU 布防'),
					tunUp ? _('TUN 已就绪但未布防：gateway 角色不跑 ctl 数据面（布防只在 router 的 prepare/fw-reload 执行）') :
						_('未布防，TUN 也没建立'));
			}

			var secOn = String(st.hw_sec) === '1' || st.hw_sec === true ||
				    uci.get('prism_rs', 'config', 'hw_sec') === '1';
			if (!secOn) {
				push('warn', _('SEC 硬件加密'), _('已关闭，AES-GCM 回落到软件'));
			} else if (sec.available || sec.enabled) {
				push('ok', _('SEC 硬件加密'), _('设备可用并已启用'));
			} else {
				push('fail', _('SEC 硬件加密'), _('已开启但设备不可用（查 /dev/zx279133-sec 与驱动）'));
			}

			var ktlsOn = uci.get('prism_rs', 'config', 'ktls') === '1';
			var spliceOn = uci.get('prism_rs', 'config', 'ktls_splice') === '1';
			push(ktlsOn ? 'ok' : 'warn', _('kTLS 硬件记录卸载'),
				ktlsOn ? _('已开启（内核 TLS ULP → gcm-aes-zx279133）') : _('已关闭，TLS 记录走用户态 SEC/软件路径'));
			push('ok', _('kTLS 零拷贝拼接'),
				spliceOn ? _('已开启') : _('已关闭（HTTP 代理路径用不上，保持关闭即可）'));

			var mwActive = st.mwan3_compat_active === true || String(st.mwan3_compat_active) === '1';
			var mwConflict = st.mwan3_conflict === true || String(st.mwan3_conflict) === '1';
			if (mwActive)
				push('ok', _('mwan3 兼容'), _('钩子已排到 mwan3 之后 (') + (st.prerouting_prio || 'mangle + 2') + ')');
			else if (mwConflict)
				push('fail', _('mwan3 兼容'), _('mwan3 正在清除类型标记，分流会从 WAN 直连泄漏'));
			else
				push('ok', _('mwan3 兼容'), _('系统里没有 mwan3，无需避开'));

			var coreTmpfsWant = String(st.core_tmpfs) === '1' || st.core_tmpfs === true ||
					    uci.get('prism_rs', 'config', 'core_tmpfs') === '1';
			var coreTmpfsOn = st.core_on_tmpfs === true || String(st.core_on_tmpfs) === '1';
			if (coreTmpfsWant)
				push(coreTmpfsOn ? 'ok' : 'warn', _('核心存放'),
					coreTmpfsOn ? (_('核心在内存盘 (') + (st.core_tmpfs_size || '64m') + _(')，闪存只留压缩包')) :
						     _('已选内存盘但核心仍在闪存：重启服务后才会移入内存盘'));
			else
				push('ok', _('核心存放'), _('核心在闪存，需保证约 32MB 空闲'));

			push(st.core_version ? 'ok' : 'fail', _('核心组件'),
				st.core_version || _('未安装核心，去“运行诊断”上传'));
			push('ok', _('面板版本'), 'RS ' + (st.panel_version || '2.0.0-r23'));
			push('ok', _('当前配置'), (uci.get('prism_rs', 'config', 'active_profile') || '-').replace(/^.*\//, ''));

			return items;
		};

		var runSelfCheck = function() {
			api.showBusyModal(_('一键自检'), _('正在采集服务、数据面、硬件加密与核心状态…'));
			return api.status().catch(function() { return latestSt || {}; }).then(function(st) {
				latestSt = st || latestSt;
				var items = selfCheckItems(st);
				var okCnt = 0, warnCnt = 0, failCnt = 0;
				items.forEach(function(it) {
					if (it.level === 'ok')
						okCnt++;
					else if (it.level === 'fail')
						failCnt++;
					else
						warnCnt++;
				});
				var tone = function(lv) {
					if (lv === 'ok')
						return api.badge('success', _('通过'));
					if (lv === 'fail')
						return api.badge('danger', _('异常'));
					return api.badge('warning', _('注意'));
				};
				var rows = items.map(function(it) {
					return E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left', 'style': 'white-space:nowrap;' }, it.name),
						E('td', { 'class': 'td left', 'style': 'white-space:nowrap;' }, tone(it.level)),
						E('td', { 'class': 'td left' }, it.detail)
					]);
				});
				var head = E('p', { 'style': 'margin:6px 0 10px;' }, [
					api.badge(failCnt ? 'danger' : (warnCnt ? 'warning' : 'success'),
						_('通过 ') + okCnt + _(' 项 / 注意 ') + warnCnt + _(' 项 / 异常 ') + failCnt + _(' 项'))
				]);
				var tbl = E('table', { 'class': 'table', 'style': 'font-size:13px;' }, [
					E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, _('检查项')),
						E('th', { 'class': 'th' }, _('结论')),
						E('th', { 'class': 'th' }, _('说明'))
					])
				].concat(rows));
				var wrap = E('div', {}, [head, tbl]);
				/* diag 原始文本只做附注，拿不到也不影响结论 */
				return api.diag().then(function(res) {
					var txt = (res && (res.diag || res.output || res.text)) || '';
					if (txt) {
						wrap.appendChild(E('details', { 'style': 'margin-top:12px;' }, [
							E('summary', {}, _('ctl diag 原始输出（可展开复制）')),
							E('pre', { 'style': 'max-height:220px;overflow:auto;font-size:12px;white-space:pre-wrap;' },
								String(txt).slice(0, 4000))
						]));
					}
					return wrap;
				}).catch(function() { return wrap; }).then(function(node) {
					api.showResultModal(_('一键自检结果'), failCnt === 0, node);
				});
			}).catch(function(err) {
				api.showResultModal(_('一键自检失败'), false, String(err && err.message || err));
			});
		};

		var renderStatusSection = function(st) {
			st = st || {};
			if (st._status_loading) {
				return E('div', { 'class': 'cbi-section' }, [
					E('h3', {}, _('服务概览')),
					E('p', { 'style': 'color:#777;' }, _('正在读取运行状态…'))
				]);
			}
			var npu = api.parseKvLine(st.npu_tun || '');
			var hw = st.hw || {};
			var sec = hw.sec || {};
			var ctrlPort = st.ctrl_port || uci.get('prism_rs', 'config', 'ctrl_port') || '9090';
			var ctrlSecret = uci.get('prism_rs', 'config', 'ctrl_secret') || '';
			var activeProf = uci.get('prism_rs', 'config', 'active_profile') || '/etc/prism-rs/profiles/default.yaml';
			var profShort = activeProf.replace(/^.*\//, '');

			var dpBadge = (st.dataplane_mode === 'hybrid')
				? api.badge('notice', _('混合零拷贝 (TPROXY + TUN)'))
				: api.badge('notice', _('TUN 内核栈 (') + (st.tun_device || 'prism0') + ')');

			/* mwan3 兼容（r15）：mwan3 在 prerouting(mangle+1) 会把 mark & 0xffffc0ff，
			 * RS 的 0x162/0x163 会被削成 0x62/0x63，策略路由匹配不到 -> 流量从 WAN 直连泄漏。
			 * active=1 表示钩子已排到 mwan3 之后；conflict=1 但 active=0 才是真的危险状态。 */
			var mwActive = st.mwan3_compat_active === true || String(st.mwan3_compat_active) === '1';
			var mwConflict = st.mwan3_conflict === true || String(st.mwan3_conflict) === '1';
			var mwBadge;
			if (mwActive)
				mwBadge = api.badge('success', _('mwan3 兼容：已避开 (钩子 ') + (st.prerouting_prio || 'mangle + 2') + ')');
			else if (mwConflict)
				mwBadge = api.badge('danger', _('mwan3 正在清除标记，分流会从 WAN 直连泄漏'));
			else
				mwBadge = api.badge('neutral', _('mwan3 兼容：无需处理'));

			/* 核心存放位置（r17）：tmpfs 模式闪存只放 core.gz（约一半大小），运行时解压到内存。
			 * uci=1 但实际还在闪存，说明改了没重启服务——必须提示，否则用户会以为已经省下闪存了。 */
			var coreWantTmpfs = String(st.core_tmpfs) === '1' || st.core_tmpfs === true;
			var coreOnTmpfs = st.core_on_tmpfs === true || String(st.core_on_tmpfs) === '1';
			var gzMB = st.core_gz_bytes ? (Math.round(st.core_gz_bytes / 1048576) + ' MB') : _('无');
			var freeMB = st.flash_free_bytes ? Math.round(st.flash_free_bytes / 1048576) + ' MB' : '-';
			var coreBadge;
			if (coreOnTmpfs)
				coreBadge = api.badge('success', _('核心在内存盘 (') + (st.core_tmpfs_size || '64m') + _(')，闪存仅存 ') + gzMB + _('，剩余 ') + freeMB);
			else if (coreWantTmpfs)
				coreBadge = api.badge('warning', _('核心仍在闪存：重启服务后才会移入内存盘'));
			else
				coreBadge = api.badge('neutral', _('核心在闪存 (') + gzMB + _(' 压缩包备用)，剩余 ') + freeMB);

			var npuOn = String(st.npu_offload) === '1' || st.npu_offload === true;
			var tunUp = st.tun_up === true || String(st.tun_up) === '1';
			var tunDev = st.tun_device || 'prism0';
			var secOn = String(st.hw_sec) === '1' || st.hw_sec === true;
			/* 四态之外再拆一层：网卡在不在（tun_up）与布防做没做（npu.enabled）是两件事。
			 * gateway 角色只跑 start-gateway.sh，布防代码在 ctl 的 apply_dataplane 里，
			 * 只有 router 的 prepare / fw-reload 会触发 —— 所以「TUN 未建立」常常是错怪。 */
			var npuBadge;
			if (!npuOn)
				npuBadge = api.badge('neutral', _('NPU 直通已关闭'));
			else if (npu.enabled === '1' && (parseInt(npu.rx_xmit_packets, 10) || 0) > 0)
				npuBadge = api.badge('success', _('NPU 直通已就绪 (直灌 ') + npu.rx_xmit_packets + _(' 包)'));
			else if (npu.enabled === '1')
				npuBadge = api.badge('warning', _('NPU 已布防但无直灌 (xmit ') + (parseInt(npu.rx_xmit_packets, 10) || 0) + _(' 包, bypass ') + (parseInt(npu.rx_bypass_hits, 10) || 0) + _(' 包, bound=') + (npu.bound_dev || 'none') + _(')'));
			else if (tunUp)
				npuBadge = api.badge('warning', _('NPU 未布防：TUN ') + tunDev + _(' 已就绪，但 gateway 角色不跑 ctl 数据面（布防只在 router 的 prepare/fw-reload 执行）'));
			else
				npuBadge = api.badge('warning', _('NPU 直通已开启但未就绪 (TUN ') + tunDev + _(' 未建立)'));

			var secBadge;
			if (!secOn)
				secBadge = api.badge('neutral', _('SEC 硬件加密已关闭'));
			else if (sec.available || sec.enabled)
				secBadge = api.badge('success', _('SEC 硬件加密已启用'));
			else
				secBadge = api.badge('warning', _('SEC 已开启但设备不可用'));

			/* 概览表里的「本地 DNS / 本机 DNS」两行：与「一键自检」共用同一套判断，
			 * 但这里直接渲染成表格行，不用点弹窗就能看见。 */
			var dnsMode = st.dns_mode || (uci.get('prism_rs', 'config', 'dns_hijack') === '1' ? 'core' : 'adh');
			var dnsCfg = String(uci.get('prism_rs', 'config', 'off_dns_upstream') || '').trim();
			var dnsUp = st.dns_upstream || dnsCfg || '';
			var dnsOk = st.dns_ok === true || String(st.dns_ok) === '1';
			var dnsPort = st.dns_port || uci.get('prism_rs', 'config', 'dns_port') || '1053';
			var dnsName = st.dns_name || uci.get('prism_rs', 'config', 'local_dns_name') || _('本地 DNS');
			var dnsBadge, dnsNote, dnsLocal;
			if (dnsMode === 'core') {
				dnsBadge = api.badge(dnsOk ? 'success' : 'danger', _('核心接管 (:') + dnsPort + _(')'));
				dnsNote = dnsOk ? _('DNS 与规则生效') : _('核心 DNS 未应答，看“运行诊断”');
				dnsLocal = _('dnsmasq → 127.0.0.1#') + dnsPort + _('（核心内置）');
			}
			else if (!dnsCfg) {
				dnsBadge = api.badge('neutral', _('未配置'));
				dnsNote = _('到「路由与地理库 → DNS」填本地 DNS 地址，探活与 dnsmasq 上游才有依据');
				dnsLocal = _('dnsmasq → 上游 DNS');
			}
			else {
				dnsBadge = api.badge(dnsOk ? 'success' : 'danger', dnsName + (dnsOk ? _(' 应答正常') : _(' 无应答')));
				dnsNote = _('（') + dnsUp + _('）');
				dnsLocal = _('dnsmasq → ') + dnsUp;
			}
			if (st.dns_resolv && st.dns_resolv !== '127.0.0.1' && st.dns_resolv !== '::1')
				dnsLocal += _('，resolv.conf: ') + st.dns_resolv;

			/* 防 BAN 守护：概览里显示开关和检测周期（都在「防 BAN」页配置） */
			var bgOn = (String(uci.get('prism_rs', 'config', 'ban_guard_enabled') || '0') === '1');
			var bgMode = String(uci.get('prism_rs', 'config', 'ban_guard_mode') || 'schedule');
			var bgInt = String(uci.get('prism_rs', 'config', 'ban_guard_interval') || '1');
			var bgUnitKey = String(uci.get('prism_rs', 'config', 'ban_guard_unit') || 'h');
			var bgUnit = (bgUnitKey === 's') ? _(' 秒') : (bgUnitKey === 'h') ? _(' 小时') : _(' 分钟');
			var bgTot = parseInt(banTraffic.total, 10) || 0;
			var bgCnt = parseInt(banTraffic.count, 10) || 0;

			/* lite 探针：结果由 lite ssh 推过来；地址可选，填了才额外探活 */
			var liteBadges = function() {
				var lt = liteCache || {};
				var nodes = [];
				if (!liteLoaded) {
					nodes.push(api.badge('neutral', _('状态读取中…')));
					return nodes;
				}
				var fl = uci.get('prism_rs', 'speedtest', 'follow_lite');
				var followOn = (fl === undefined) || fl === null || String(fl) === '1';
				nodes.push(followOn ? api.badge('notice', _('自动跟进 lite 已开')) : api.badge('neutral', _('自动跟进 lite 已关')));
				var lh = String(lt.host || uci.get('prism_rs', 'speedtest', 'lite_host') || '').trim();
				if (lh) {
					var pr = String(lt.probe);
					nodes.push(pr === '1' ? api.badge('success', _('地址 ') + lh + _(' 可达'))
						: (pr === '0' ? api.badge('warning', _('地址 ') + lh + _(' 探不到')) : E('span', { 'style': 'color:#777;' }, _('地址 ') + lh)));
				}
				if (!lt.last_ts) {
					nodes.push(api.badge('neutral', _('未收到 lite 结果')));
					nodes.push(E('span', { 'style': 'color:#777;' },
						_('装 Prism RS Lite 的设备点「测速」，结果推到 /etc/prism-rs/speedtest/ 后这里会亮')));
					return nodes;
				}
				var mins = Math.floor((Number(lt.age) || 0) / 60);
				var fresh = (lt.online === true || String(lt.online) === '1');
				var wh = Number(lt.window_h) || Math.round((Number(lt.window) || 7200) / 3600);
				var fmtPushAge = function(m) {
					m = Math.max(0, Math.floor(Number(m) || 0));
					if (m <= 1)
						return _('刚刚推送');
					if (m < 60)
						return m + _(' 分钟前推送');
					var d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
					if (d > 0)
						return d + _(' 天') + (h > 0 ? ' ' + h + _(' 小时') : '') + _('前推送');
					return h + _(' 小时') + (mm > 0 ? ' ' + mm + _(' 分钟') : '') + _('前推送');
				};
				nodes.push(fresh
					? api.badge('success', _('在线 · ') + fmtPushAge(mins))
					: api.badge('warning', _('离线 · 超过 ') + wh + _(' 小时没推送')));
				nodes.push(E('span', {},
					_('最近 ') + (lt.last || '-') + _('：') + (lt.last_rows || 0) + '/' + (lt.last_total || 0) + _(' 节点')));
				if ((Number(lt.count) || 0) > 1)
					nodes.push(E('span', { 'style': 'margin-left:8px;color:#777;' }, _('共 ') + lt.count + _(' 个订阅')));
				return nodes;
			};

			var dashLink = E('a', {
				'class': 'btn cbi-button cbi-button-action',
				'href': api.buildDashboardUrl(ctrlPort, ctrlSecret),
				'target': '_blank',
				'rel': 'noreferrer'
			}, _('打开控制面板 (:') + ctrlPort + ')');

			var ipData = ipInfoState.data || {};
			var ipLoaded = Number(ipData.ip_updated || 0) > 0;
			var ipRefreshing = (ipData.refreshing === true || String(ipData.refreshing) === '1');
			var ipCell = function(label, val) {
				var txt = String(val || '').trim();
				return E('span', { 'style': 'display:inline-flex;align-items:center;margin-right:18px;white-space:nowrap;' }, [
					E('span', { 'style': 'color:#777;margin-right:4px;' }, label + _('：')),
					txt ? E('span', { 'style': 'font-family:monospace;' }, txt)
					    : E('span', { 'style': 'color:#b45309;' }, (ipLoaded && !ipRefreshing) ? _('未获取') : _('获取中…'))
				]);
			};
			var ipNodes = [
				ipCell(_('国内 IPv4'), ipData.ip_cn_v4),
				ipCell(_('国内 IPv6'), ipData.ip_cn_v6),
				ipCell(_('国外 IPv4'), ipData.ip_ov_v4),
				ipCell(_('国外 IPv6'), ipData.ip_ov_v6),
				E('button', {
					'class': 'btn cbi-button cbi-button-action',
					'style': 'padding:2px 8px;margin-left:8px;',
					'click': function(ev) {
						ev.preventDefault();
						fetchIpInfo(true, 0);
					}
				}, _('刷新 IP'))
			];
			if (ipRefreshing)
				ipNodes.push(E('span', { 'style': 'color:#777;font-size:12px;margin-left:8px;' }, ipLoaded ? _('后台刷新中…') : _('获取中…')));

			var rows = [
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left', 'width': '22%' }, E('strong', {}, _('IP 地址'))),
					E('td', { 'class': 'td left', 'style': 'line-height:1.9;' }, ipNodes)
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left', 'width': '22%' }, E('strong', {}, _('运行状态'))),
					E('td', { 'class': 'td left' }, [
						st.running
							? api.badge('success', _('运行中 (PID ') + (st.pid || '-') + ')')
							: api.badge('danger', _('未运行')),
						st.nft_active
							? api.badge('success', _('FW4 规则已挂载'))
							: api.badge('neutral', _('FW4 未激活')),
						api.badge('info', 'RS ' + (st.panel_version || _('版本未知'))),
						E('span', {}, _('核心：') + (st.core_version || _('未安装')) + _(' ｜ 配置：') + profShort)
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('核心存放'))),
					E('td', { 'class': 'td left' }, [ coreBadge ])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('转发与硬件卸载'))),
					E('td', { 'class': 'td left' }, [
						api.badge('info', modeLabel(st.mode || uci.get('prism_rs', 'config', 'mode'))),
						dpBadge,
						mwBadge,
						npuBadge,
						secBadge,
						aclSummaryBadge(st)
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('Lite 测速探针'))),
					E('td', { 'class': 'td left' }, liteBadges())
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('防 BAN 守护'))),
					E('td', { 'class': 'td left' }, [
						bgOn ? api.badge('success', _('开启')) : api.badge('neutral', _('关闭')),
						bgOn ? E('span', {}, bgMode === 'on_access' ? _('客户端访问检测网址时触发检测') : (_('每 ') + bgInt + bgUnit + _(' 检测一次'))) : E('span', {}, _('未检测')),
						(banLoaded
							? E('span', { 'style': 'margin-left:10px;color:#777;', 'title': _('守护每轮探测的正文 + 响应头字节累计，可在「防 BAN」页清除') },
								_('累计消耗 ') + api.formatBytes(bgTot) + (bgCnt ? _('（') + bgCnt + _(' 次探测）') : ''))
							: E('span', { 'style': 'margin-left:10px;color:#777;' }, _('读取中…')))
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('本地 DNS'))),
					E('td', { 'class': 'td left' }, [ dnsBadge, E('span', {}, dnsNote) ])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('本机 DNS'))),
					E('td', { 'class': 'td left' }, [ E('span', {}, dnsLocal) ])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('快捷控制'))),
					E('td', { 'class': 'td left' }, E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;' }, [
						E('button', {
							'class': 'btn cbi-button cbi-button-apply',
							'click': function(ev) {
								ev.preventDefault();
								runServiceAction('restart', _('正在启动或重启服务并同步防火墙规则…'), _('服务已启动'), _('Prism Rs 核心与数据面规则已完成同步。'));
							}
						}, st.running ? _('重启服务') : _('启动服务')),
						E('button', {
							'class': 'btn cbi-button cbi-button-reload',
							'click': function(ev) {
								ev.preventDefault();
								runServiceAction('fw_reload', _('正在重新挂载防火墙与硬件加速规则…'), _('规则已重载'), _('FW4 规则集与 NPU 接口状态已重新同步。'));
							}
						}, _('重载防火墙')),
E('button', {
							'class': 'btn cbi-button cbi-button-action',
							'click': function(ev) {
								ev.preventDefault();
								runSelfCheck();
							}
						}, _('一键自检')),
						E('button', {
							'class': 'btn cbi-button cbi-button-reset',
							'click': function(ev) {
								ev.preventDefault();
								runServiceAction('stop', _('正在停止服务并清理策略路由表…'), _('服务已停止'), _('Prism Rs 服务已停止，所有流量恢复默认物理口转发。'));
							}
						}, _('停止服务')),
						dashLink
					]))
				])
			];

			if (st.last_error) {
				rows.push(E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('最近提示'))),
					E('td', { 'class': 'td left' }, [
						api.badge('danger', _('异常')),
						E('span', {}, st.last_error)
					])
				]));
			}

			return E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('服务概览')),
				E('table', { 'class': 'table' }, rows)
			]);
		};

		var fetchStatus = function() {
			return api.status().catch(function() {
				return { last_error: _('读取服务状态失败') };
			}).then(function(nextSt) {
				if (nextSt && !nextSt._status_loading) {
					latestSt = nextSt;
					dom.content(statusTableWrap, renderStatusSection(nextSt));
					var oomEl = document.getElementById('prism-mem-oom-count');
					if (oomEl) oomEl.innerHTML = memOomCountInner(nextSt);
				}
			});
		};

		dom.content(statusTableWrap, renderStatusSection(latestSt));
		/* r102: status、IP 地址、lite 探针和防 BAN 流量全部在首屏后并行异步加载/回填，
		 * 不让任何 RPC 或同步探测阻塞页面渲染。 */
		setTimeout(function() {
			fetchStatus();
			fetchIpInfo(false, 0);
			api.liteStatus().catch(function() { return {}; }).then(function(ls) {
				liteCache = ls || {};
				liteLoaded = true;
				if (latestSt && !latestSt._status_loading)
					dom.content(statusTableWrap, renderStatusSection(latestSt));
			});
			callBanTraffic().catch(function() { return { total: 0, count: 0, rules: [] }; }).then(function(t) {
				banTraffic = t || { total: 0, count: 0, rules: [] };
				banLoaded = true;
				if (latestSt && !latestSt._status_loading)
					dom.content(statusTableWrap, renderStatusSection(latestSt));
			});
		}, 0);

		poll.add(function() {
			if (pollInFlight)
				return;
			pollInFlight = true;
			return fetchStatus().catch(function() {}).finally(function() {
				pollInFlight = false;
			});
		}, 10);

		var m = new form.Map('prism_rs', _('Prism Rs'),
			_('Prism Rs — 基于 nftables 与硬件快转协同的轻量级路由转发服务（Rust 核心版）。NPU 直通与 SEC 硬件加密已拆为独立开关。常规选项修改后点击页面底部“保存并应用”即可生效。'));

		var s = m.section(form.NamedSection, 'config', 'main', _('核心参数'));
		s.addremove = false;
		s.anonymous = true;

		s.tab('general', _('常规设置'));
		s.tab('advanced', _('接口与高级参数'));

		var o;

		o = s.taboption('general', form.Flag, 'enabled', _('启用服务'),
			_('开启后由系统进程守护托管运行，并按路由策略接管指定网络流量。'));
		o.rmempty = false;

		o = s.taboption('general', form.ListValue, 'mode', _('路由运行模式'));
		o.value('rule', _('规则路由 (Rule — 按策略与区域规则判定)'));
		o.value('global', _('全局转发 (Global — 全部受管流量走默认出站组)'));
		o.value('direct', _('全局直连 (Direct — 仅提供基础解析，不做出站转发)'));
		o.default = 'rule';
		o = s.taboption('general', form.ListValue, 'dns_enhanced_mode', _('DNS 解析模式'),
			_('fake-ip：由核心分配虚拟 IP，按域名规则分流最稳定；redir-host：返回真实 IP，由协议嗅探识别域名。虚拟地址池与豁免域名仅在 fake-ip 模式生效（需启用“启用配置参数覆写”）。'));
		o.value('fake-ip', _('fake-ip（虚拟映射，默认）'));
		o.value('redir-host', _('redir-host（真实 IP）'));
		o.default = 'fake-ip';

		o = s.taboption('general', form.Flag, 'ipv6', _('启用 IPv6 流量支持'),
			_('同时处理 IPv6 路由规则与区域 IPv6 地址直连集合。'));
		o.default = '1';

		o = s.taboption('general', form.ListValue, 'dataplane_mode', _('数据面转发模式'),
			_('混合零拷贝模式将 TCP 交由内核 TPROXY 零拷贝处理，UDP 继续走虚拟接口硬件直通，大带宽流媒体场景下 CPU 占用更低。网关(gateway)角色下只有选 TUN 才会建虚拟网卡，hybrid 使用不含 tun 段的 lab.yaml。'));
		o.value('tun', _('TUN 内核直通模式 (默认)'));
		o.value('hybrid', _('混合零拷贝模式 (TCP TPROXY + UDP TUN)'));
		o.default = 'tun';

		o = s.taboption('general', form.Value, 'tun_mtu', _('接口 MTU（自定义，影响 NPU 直通）'),
			_('默认 1420，范围 1280–9000，修改后保存并重启 Prism RS 生效。IP 总长 ≤ 本值的 UDP/QUIC Fake-IP 包走 NPU direct-TUN 硬件加速，超过则回退内核转发。'));
		o.datatype = 'range(1280,9000)';
		o.default = '1420';
		o.placeholder = '1420';
		o.rmempty = false;

		o = s.taboption('general', form.DummyValue, '_tun_mtu_hint', _('硬件加速建议'));
		o.rawhtml = true;
		o.cfgvalue = function() {
			return '<div style="line-height:1.75;font-size:13px">' +
				'<div style="color:#166534;font-weight:600">硬件加速推荐设为 1500：标准 1500 字节 IP 包（UDP 载荷 ≤1472）可走 NPU direct-TUN 直通加速。</div>' +
				'<div style="color:#374151;margin-top:3px">· <b>1500</b>：局域网与上游均为标准 MTU 时推荐，可吃满标准以太网包。</div>' +
				'<div style="color:#374151">· <b>1420（默认）</b>：PPPoE 环境建议（1492 减隧道开销），仅加速 IP 总长 ≤1420 的包。</div>' +
				'<div style="color:#b91c1c">· <b>9000 不能给普通客户端加速</b>：普通 1500 MTU 客户端发不出巨型包，且巨型包受 NPU 单 RX 页缓冲限制会回退内核，不建议。</div>' +
				'<div style="color:#6b7280;margin-top:3px">有效范围 1280–9000；保存并重启 Prism RS 后生效（当前运行值见「服务概览」）。</div>' +
				'</div>';
		};

		o = s.taboption('general', form.ListValue, 'mwan3_compat', _('mwan3 兼容'),
			_('mwan3 会在 prerouting(mangle+1) 执行 meta mark & 0xffffc0ff，把 RS 的类型标记 0x162/0x163 削成 0x62/0x63，策略路由就匹配不到，本该进隧道的流量会从 WAN 直连出去。选“自动”后，检测到 mwan3 在跑时 RS 把自己的钩子排到 mwan3 之后(mangle+2)，由 RS 最后写标记，不需要任何补丁规则。'));
		o.value('auto', _('自动 (检测到 mwan3 冲突时避开) — 推荐'));
		o.value('on', _('总是避开 (即使检测不到 mwan3)'));
		o.value('off', _('关闭 (不处理；存在 mwan3 时会漏流量)'));
		o.default = 'auto';

		o = s.taboption('general', form.ListValue, 'core_tmpfs', _('核心存放位置'),
			_('小闪存设备专用。选“内存盘”时，闪存只保存 gzip 压缩的核心副本 core.gz（约一半大小），服务启动时把核心目录挂成内存盘再解压运行：31MB 的核心不再占用闪存，代价是多用约 31MB 内存、每次启动多 5-8 秒解压。选“闪存”则保持原样——但不要在小于 64MB 的 overlay 上这么做：实测 40MB 闪存写满后，整个文件系统的写入会卡在不可中断(D)状态，连保存配置都做不到。'));
		o.value('1', _('内存盘 (推荐，闪存只放 core.gz)'));
		o.value('0', _('闪存 (原样，需约 32MB 空闲闪存)'));
		o.default = '1';

		o = s.taboption('general', form.DummyValue, '_core_sched', _('核心调度（CPU 绑核）'));
		o.rawhtml = true;
		o.cfgvalue = function() {
			return '<div id="prism-core-sched-mount" style="min-height:24px"><span class="spinning">' +
				_('正在检测 CPU 核心数量…') + '</span></div>';
		};

		o = s.taboption('general', form.Value, 'core_tmpfs_size', _('内存盘上限'),
			_('仅“内存盘”模式有效。核心约 31MB，留一倍余量即可；写太大会与 /tmp 抢内存。'));
		o.datatype = 'string';
		o.placeholder = '64m';
		o.default = '64m';
		o.depends('core_tmpfs', '1');

		o = s.taboption('general', form.ListValue, 'memory_limit_mode', _('核心内存限制 (--memory-limit)'),
			_('限制核心进程可用的最大内存。选“关闭”时不向核心传 --memory-limit；选“自动”由核心按系统可用内存自动计算；选“自定义”则按下方填写的 MB 数限制（默认 100 MB）。设置过低会让核心频繁触发内存保护、释放缓存甚至断开连接。'));
		o.value('off', _('关闭 (不限制)'));
		o.value('auto', _('自动 (按系统可用内存自动计算)'));
		o.value('custom', _('自定义 (按填写的 MB 限制)'));
		o.default = 'custom';
		o.rmempty = false;

		o = s.taboption('general', form.Value, 'memory_limit_mb', _('自定义内存上限 (MB)'),
			_('仅“自定义”模式有效，单位 MB，范围 16–4096，默认 100。面板会换算成字节传给核心。'));
		o.datatype = 'range(16,4096)';
		o.placeholder = '100';
		o.default = '100';
		o.depends('memory_limit_mode', 'custom');

		o = s.taboption('general', form.DummyValue, '_memory_oom_count', _('内存限制异常计数'));
		o.rawhtml = true;
		o.cfgvalue = function() {
			return '<div style="line-height:1.6">' +
				'<div style="color:#6b7280;font-size:12px;margin-bottom:4px">' +
				_('核心因达到内存上限而触发内存保护的次数（来自核心日志中的 [OOM] 告警）。大于 0 表示当前限制可能过低，建议调大内存上限。') +
				'</div><span id="prism-mem-oom-count">' + memOomCountInner(latestSt) + '</span></div>';
		};

		o = s.taboption('general', form.Flag, 'npu_offload', _('启用 NPU 硬件直通'),
			_('只控制虚拟接口 TUN 的零拷贝收发直通（NPU 流表快转）。与下方的 SEC 硬件加密相互独立，可单独开关。'));
		o.default = '1';

		o = s.taboption('general', form.Flag, 'hw_sec', _('启用 SEC 硬件加密加速'),
			_('只控制 ZX279133 BTTL SEC 硬件 AES-GCM/SM4 加解密（通过 CONCORD_ZXSEC 开关）。关闭后加密回落到软件，但仍保留 NPU 直通。需定制核心支持。'));
		o.default = '1';



		var ktlsOn = s.taboption('general', form.Flag, 'ktls', _('kTLS 硬件记录卸载'),
			_('设置 CONCORD_KTLS=1：把 TLS 记录加解密交给内核 TLS ULP（gcm-aes-zx279133），用户态不再逐条拷贝记录。实测客户端每 GB 的 CPU 时间约为用户态 SEC 路径的一半。需要内核带 TLS 支持与 zx279133 SEC 驱动。'));
		ktlsOn.default = '1';
		ktlsOn.depends('hw_sec', '1');

		var ktlsSplice = s.taboption('general', form.Flag, 'ktls_splice', _('kTLS 零拷贝拼接 (ktls_splice)'),
			_('设置 CONCORD_KTLS_SPLICE=1：内核记录直接拼接到出口 socket。仅对走 splice 的数据面有效，HTTP 代理路径实测无效，默认关闭。'));
		ktlsSplice.default = '0';
		ktlsSplice.depends('ktls', '1');

		o = s.taboption('general', form.Value, 'ctrl_port', _('外部控制端口'));
		o.datatype = 'port';
		o.default = '9090';

		o = s.taboption('general', form.Value, 'ctrl_secret', _('控制接口访问密钥'));
		o.password = true;
		o.optional = true;

		o = s.taboption('general', form.Flag, 'alive_autoswitch', _('存活守护：故障时自动切到最快节点 (AUTOSWITCH)'),
			_('探活守护（每分钟 cron）发现“经 7890 访问失败、但测速优选组里还有活节点”(DEGRADED) 时，按组延迟诊断结果把 ⚡测速优选-url-test 的当前节点强制切到最快的那个（PUT /proxies），不必等 150 秒的自动测速周期。默认开启；关闭后只在下一轮 url-test 测速时才换节点。'));
		o.default = '1';
		o.rmempty = false;

		o = s.taboption('general', form.Flag, 'ios_quic_compat', _('iOS QUIC/UDP 兼容开关'),
			_('启用后在路由规则最顶部加入 AND,((NETWORK,UDP),(DST-PORT,443)),REJECT：拒绝所有发往 443/UDP 的 QUIC 流量，促使 iPhone/Safari 等客户端回退到 TCP TLS，规避部分线路下 Google 等网站只发不收、打不开的问题。默认关闭，保存后重载或重启 Prism RS 生效。'));
		o.default = '0';
		o.rmempty = false;

		/* Tab 2: Advanced */
		var quicRxBatch = s.taboption('advanced', form.Flag, 'quic_rx_batch', _('QUIC SEC 接收批处理'),
			_('设置 ZXSEC_QUIC_RX_BATCH=1，合并并发 QUIC 解密提交，降低 CPU 占用。实验选项默认关闭，需匹配的定制核心；NPU 直通关闭时自动忽略。'));
		quicRxBatch.default = '0';
		quicRxBatch.depends('hw_sec', '1');

		var quicStreamBorrow = s.taboption('advanced', form.Flag, 'quic_stream_borrow', _('下载：STREAM 缓冲借用＋批量交付'),
			_('设置 ZXSEC_QUIC_STREAM_BORROW=1，Hysteria 2 STREAM 接收直接借用缓冲并批量交付，减少内存拷贝。需匹配的定制核心，默认关闭。'));
		quicStreamBorrow.default = '0';
		quicStreamBorrow.depends('hw_sec', '1');

		var quicTxArena = s.taboption('advanced', form.Flag, 'quic_tx_arena', _('上传：SEC arena 组包＋批量加密'),
			_('设置 ZXSEC_QUIC_TX_ARENA=1，在 SEC arena 中组包并批量加密，减少上传复制与提交开销。需匹配的定制核心与驱动，默认关闭。'));
		quicTxArena.default = '0';
		quicTxArena.depends('hw_sec', '1');

		o = s.taboption('advanced', form.Value, 'tproxy_port', _('TPROXY 监听端口'));
		o.datatype = 'port';
		o.default = '7893';
		o.depends('dataplane_mode', 'hybrid');

		o = s.taboption('advanced', form.Value, 'mixed_port', _('本地混合入站端口 (HTTP / SOCKS5)'));
		o.datatype = 'port';
		o.default = '7890';

		o = s.taboption('advanced', form.Value, 'tun_device', _('虚拟网络接口名称'));
		o.datatype = 'network';
		o.default = 'prism0';
		o.description = _('网关(gateway)角色下，该名称仅在 profiles/lab-tun.yaml 没有 device 行时写入；已有该行时以文件为准，改完重启 RS 生效。下方「当前生效的网卡名」显示的就是文件里的真实值。');

		o = s.taboption('advanced', form.DummyValue, '_tun_dev_state', _('当前生效的网卡名'));
		o.rawhtml = true;
		o.depends('dataplane_mode', 'tun');
		o.cfgvalue = function() {
			if (!tunProfState.is_gw)
				return '<em>' + _('仅网关(gateway)角色适用；router 角色下网卡名由渲染出的 config.yaml 决定。') + '</em>';
			if (!tunProfState.loaded)
				return '<em>' + _('读取 profiles/lab-tun.yaml 失败（权限或文件缺失）') + '</em>';
			var uciDev = uci.get('prism_rs', 'config', 'tun_device') || 'prism0';
			if (tunProfState.dev === '')
				return '<span style="color:#a15c00">' + _('profile 里没有 device 行：以本页填写的“') + escHtml(uciDev) + _('”为准，重启 RS 时写入。') + '</span>';
			if (tunProfState.dev === uciDev)
				return '<span style="color:#1b7f3b">' + _('profile 中为 “') + escHtml(tunProfState.dev) + _('”，与本页一致。') + '</span>';
			return '<span style="color:#b3261e">' + _('profile 中为 “') + escHtml(tunProfState.dev) + _('”，本页填的 “') + escHtml(uciDev) + _('” 不会改名卡；要改名请编辑 profile 的 device 行，或删掉该行让本页生效。') + '</span>';
		};

		o = s.taboption('advanced', form.ListValue, 'tun_stack', _('协议栈实现'));
		o.value('system', _('System 内核原生栈 (推荐)'));
		o.value('mixed', _('Mixed 混合协议栈'));
		o.value('gvisor', _('gVisor 用户态协议栈'));
		o.default = 'system';

		o = s.taboption('advanced', form.Flag, 'use_reserved_mem', _('预留物理内存状态持久化'),
			_('使用设备保留内存自动缓存地址映射与配置快照，降低闪存写入磨损并加速重启恢复。'));
		o.default = '1';

		o = s.taboption('advanced', form.DynamicList, 'lan_ifaces', _('额外受管局域网接口'),
			_('留空默认自动识别主局域网桥接接口 (br-lan)。'));
		o.placeholder = 'br-lan';

		o = s.taboption('advanced', form.ListValue, 'log_level', _('核心日志级别'));
		o.value('silent', _('静默 (Silent)'));
		o.value('error', _('仅错误 (Error)'));
		o.value('warning', _('告警 (Warning — 默认)'));
		o.value('info', _('常规信息 (Info)'));
		o.value('debug', _('调试 (Debug)'));
		o.default = 'warning';

		return m.render().then(function(formEl) {
			var mount = formEl && formEl.querySelector ? formEl.querySelector('#prism-core-sched-mount') : null;
			if (mount)
				dom.content(mount, coreSchedPanel);
			return E('div', {}, [ statusTableWrap, formEl ]);
		});
	}
});
