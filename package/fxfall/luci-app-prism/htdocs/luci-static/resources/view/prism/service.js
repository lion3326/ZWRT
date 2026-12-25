'use strict';
'require view';
'require dom';
'require poll';
'require uci';
'require ui';
'require form';
'require prism.api as api';

function modeLabel(mode) {
	if (mode === 'global')
		return _('全局转发 (Global)');
	if (mode === 'direct')
		return _('全局直连 (Direct)');
	return _('规则路由 (Rule)');
}

function aclSummaryBadge(st) {
	var mode = (st && st.acl_mode) || uci.get('prism', 'config', 'acl_mode') || 'disabled';
	var lanCnt = Number((st && st.acl_lan_count) || 0);
	var wanCnt = Number((st && st.acl_wan_count) || 0);
	var total = lanCnt + wanCnt;
	if (mode === 'blacklist')
		return api.badge(total > 0 ? 'warning' : 'neutral', _('黑名单模式 (') + total + _(' 条)'));
	if (mode === 'whitelist')
		return api.badge(total > 0 ? 'notice' : 'warning', _('白名单模式 (') + total + _(' 条)'));
	return api.badge('neutral', _('访问控制：默认'));
}

return view.extend({
	load: function() {
		return uci.load('prism').then(function() {
			return api.status().catch(function() { return {}; });
		});
	},

	render: function(latestSt) {
		latestSt = latestSt || {};
		var pollInFlight = false;
		var statusTableWrap = E('div', {});
		var m = null;

		var syncEnabledDom = function(valStr) {
			var cb = document.getElementById('widget.cbid.prism.config.enabled');
			if (cb && cb.type === 'checkbox')
				cb.checked = (valStr === '1');
			uci.set('prism', 'config', 'enabled', valStr);
		};

		var runServiceAction = function(act, busyText, doneTitle, doneMsg) {
			api.showBusyModal(_('服务控制'), busyText);
			var preSave = (act === 'start' || act === 'restart' || act === 'fw_reload')
				? api.savePendingFormToUci(m)
				: Promise.resolve();
			return preSave.then(function() {
				return api.action(act, '', '');
			}).then(function(res) {
				return api.status().catch(function() { return latestSt; }).then(function(nextSt) {
					if (nextSt) {
						latestSt = nextSt;
						dom.content(statusTableWrap, renderStatusSection(nextSt));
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

		var openHwAccelModal = function(st) {
			st = st || latestSt || {};
			var hw = st.hw || {};
			var sec = hw.sec || {};
			var tv2 = hw.tun_v2 || {};
			var hwData = {
				hw: {
					npu_offload: uci.get('prism', 'config', 'npu_offload') || '1',
					ppu_dport: uci.get('prism', 'config', 'ppu_dport') || '1',
					dl_direct: uci.get('prism', 'config', 'dl_direct') || '1',
					sqm_tunnel_qos: uci.get('prism', 'config', 'sqm_tunnel_qos') || '1',
					ktls_tx: uci.get('prism', 'config', 'ktls_tx') || '1',
					xfrmi_dev: uci.get('prism', 'config', 'xfrmi_dev') || '',
					xfrmi_if_id: uci.get('prism', 'config', 'xfrmi_if_id') || ''
				}
			};
			var errEl = E('div', { 'class': 'alert-message warning', 'style': 'display:none' });
			var flushBtn = E('button', {
				'type': 'button',
				'class': 'btn cbi-button cbi-button-neutral',
				'style': 'margin-left:8px;',
				'click': function(ev) {
					ev.preventDefault();
					flushBtn.disabled = true;
					flushBtn.classList.add('spinning');
					api.action('direct_flush', '', '').then(function(r) {
						flushBtn.classList.remove('spinning');
						flushBtn.disabled = false;
						if (r && r.ok === false) {
							errEl.textContent = r.error || _('清空动态直连缓存失败。');
							errEl.style.display = '';
							return;
						}
						flushBtn.textContent = _('✓ 已清空');
						window.setTimeout(function() {
							flushBtn.textContent = _('清空动态直连表');
						}, 1400);
					}).catch(function(e) {
						flushBtn.classList.remove('spinning');
						flushBtn.disabled = false;
						errEl.textContent = String(e && e.message || e);
						errEl.style.display = '';
					});
				}
			}, _('清空动态直连表'));

			var teleTable = E('table', { 'class': 'table', 'style': 'margin-bottom:12px;' }, [
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left', 'width': '26%' }, E('strong', {}, _('SoC 与 PPU 微码槽位'))),
					E('td', { 'class': 'td left' }, [
						api.badge(tv2.available ? 'info' : 'neutral', tv2.soc || 'ZX279133 / ZX279132'),
						tv2.ppu_tun_armed ? api.badge('success', 'ZFP_TUN Armed') : api.badge('neutral', 'ZFP_TUN Idle'),
						tv2.ppu_dport_armed ? api.badge('success', 'ZFP_TUN_DPORT (SDT 0x4e 16KiB)') : api.badge('neutral', 'DPORT Bypass Idle'),
						tv2.dl_direct_ready ? api.badge('success', _('286 下行快路已挂载')) : api.badge('neutral', _('286 标准栈'))
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('IDM 上下行硬件计数'))),
					E('td', { 'class': 'td left' }, [
						E('span', {}, _('Fake-IP: ') + (tv2.rx_fakeip_hits || 0) +
							_(' ｜ Real-IP 路由: ') + (tv2.rx_route_hits || 0) +
							_(' ｜ 端口绕行: ') + (tv2.rx_dport_bypasses || 0) +
							_(' ｜ CN/ACL 绕行: ') + (tv2.rx_cn_acl_bypasses || 0) +
							_(' ｜ DL 直转/SQM 退避: ') + (tv2.tx_dl_direct_pkts || 0) + ' / ' + (tv2.tx_dl_sqm_punts || 0))
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('动态直连缓存 & BTTL SEC'))),
					E('td', { 'class': 'td left' }, [
						E('span', {}, _('Direct-HT 条目: ') + (tv2.direct_ht_entries || 0) +
							_(' (命中 ') + (tv2.rx_direct_ht_hits || 0) + _(') ｜ ')),
						sec.available
							? api.badge('success', 'BTTL SEC Q' + (sec.queue_id != null ? sec.queue_id : 0) + ' (' + (sec.max_sessions || 0) + ' sess)')
							: api.badge('neutral', _('软件密码栈')),
						flushBtn
					])
				])
			]);

			var hwMap = new form.JSONMap(hwData, null);
			var hs = hwMap.section(form.NamedSection, 'hw', 'hw');
			var ho;

			ho = hs.option(form.Flag, 'npu_offload', _('启用 NPU 与 BTTL SEC 硬件加速总开关'));
			ho.rmempty = false;
			ho.default = '1';

			ho = hs.option(form.Flag, 'ppu_dport', _('启用 PPU SDT 0x4e 双协议端口位图预筛 (16 KiB ERAM)'));
			ho.rmempty = false;
			ho.default = '1';

			ho = hs.option(form.Flag, 'dl_direct', _('启用 286 下行零 Netfilter 桥直转 (自动协同 SQM 限速门控)'));
			ho.rmempty = false;
			ho.default = '1';

			ho = hs.option(form.Flag, 'sqm_tunnel_qos', _('启用外层加密隧道 IP_TOS / IPV6_TCLASS ECN 无损 QoS 染色'));
			ho.rmempty = false;
			ho.default = '1';

			ho = hs.option(form.Flag, 'ktls_tx', _('启用裸 TCP TLS 1.3 内核 kTLS TX (PD0 + splice) 混合卸载'));
			ho.rmempty = false;
			ho.default = '1';

			ho = hs.option(form.Value, 'xfrmi_dev', _('285 硬件 IPsec XFRMI 接口名称 (可选)'));
			ho.placeholder = 'xfrm0';
			ho.optional = true;
			ho.validate = function(section_id, value) {
				if (!value || String(value).trim() === '')
					return true;
				return /^[A-Za-z0-9._-]{1,15}$/.test(String(value).trim())
					? true
					: _('请输入有效的 Linux 网络接口名（1-15 个字母、数字或 ._-）');
			};

			ho = hs.option(form.Value, 'xfrmi_if_id', _('XFRMI 接口 if_id (可选，供自动创建接口)'));
			ho.placeholder = '42';
			ho.datatype = 'uinteger';
			ho.optional = true;

			return hwMap.render().then(function(mapEl) {
				var cancelBtn = E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-neutral',
					'click': ui.hideModal
				}, _('取消'));
				var saveBtn = E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-positive',
					'click': function() {
						errEl.style.display = 'none';
						cancelBtn.disabled = true;
						saveBtn.disabled = true;
						saveBtn.classList.add('spinning');
						hwMap.save(null, true).then(function() {
							var d = hwData.hw;
							uci.set('prism', 'config', 'npu_offload', d.npu_offload ? '1' : '0');
							uci.set('prism', 'config', 'ppu_dport', d.ppu_dport ? '1' : '0');
							uci.set('prism', 'config', 'dl_direct', d.dl_direct ? '1' : '0');
							uci.set('prism', 'config', 'sqm_tunnel_qos', d.sqm_tunnel_qos ? '1' : '0');
							uci.set('prism', 'config', 'ktls_tx', d.ktls_tx ? '1' : '0');
							if (d.xfrmi_dev && String(d.xfrmi_dev).trim() !== '')
								uci.set('prism', 'config', 'xfrmi_dev', String(d.xfrmi_dev).trim());
							else
								uci.unset('prism', 'config', 'xfrmi_dev');
							if (d.xfrmi_if_id && String(d.xfrmi_if_id).trim() !== '')
								uci.set('prism', 'config', 'xfrmi_if_id', String(d.xfrmi_if_id).trim());
							else
								uci.unset('prism', 'config', 'xfrmi_if_id');
							return uci.save();
						}).then(function() {
							return L.resolveDefault(uci.apply(), null);
						}).then(function() {
							if (ui.changes && typeof ui.changes.setIndicator === 'function')
								ui.changes.setIndicator(0);
							return api.action(st.running ? 'restart' : 'fw_reload', '', '');
						}).then(function() {
							return api.status().catch(function() { return latestSt; });
						}).then(function(nextSt) {
							if (nextSt) {
								latestSt = nextSt;
								dom.content(statusTableWrap, renderStatusSection(nextSt));
							}
							ui.hideModal();
							ui.addTimeLimitedNotification(null, E('p', _('ZFP4 硬件加速配置已保存并应用。')), 3000, 'notice');
						}).catch(function(err) {
							saveBtn.classList.remove('spinning');
							cancelBtn.disabled = false;
							saveBtn.disabled = false;
							errEl.textContent = (err && err.message) ? err.message : _('请检查输入参数格式。');
							errEl.style.display = '';
						});
					}
				}, _('保存并同步硬件'));

				ui.showModal(_('ZFP4 硬件加速调优与实时遥测'), [
					errEl,
					teleTable,
					mapEl,
					E('div', { 'class': 'button-row' }, [ cancelBtn, ' ', saveBtn ])
				], 'cbi-modal');
			});
		};

		var renderStatusSection = function(st) {
			st = st || {};
			var npu = api.parseKvLine(st.npu_tun || '');
			var hw = st.hw || {};
			var sec = hw.sec || {};
			var tv2 = hw.tun_v2 || {};
			var coreType = st.core_type || uci.get('prism', 'config', 'core_type') || 'mihomo';
			var coreLabel = (coreType === 'singbox') ? 'sing-box' : 'Mihomo';
			var ctrlPort = st.ctrl_port || uci.get('prism', 'config', 'ctrl_port') || '9090';
			var ctrlSecret = uci.get('prism', 'config', 'ctrl_secret') || '';
			var activeProf = st.active_profile || ((coreType === 'singbox')
				? (uci.get('prism', 'config', 'active_profile_singbox') || '/etc/prism/profiles/default.json')
				: (uci.get('prism', 'config', 'active_profile') || '/etc/prism/profiles/default.yaml'));
			var profShort = activeProf.replace(/^.*\//, '');

			var dpBadge = (st.dataplane_mode === 'hybrid')
				? api.badge('notice', _('混合零拷贝 (TPROXY + TUN)'))
				: api.badge('notice', _('TUN 内核栈 (') + (st.tun_device || 'prism0') + ')');

			var npuBadge = tv2.active
				? api.badge('success', _('ZFP4 NPU v2 (') + (tv2.soc || 'ZX279133') +
					_(' · 直灌 ') + ((Number(tv2.rx_fakeip_hits || 0) + Number(tv2.rx_route_hits || 0))) +
					_(' / DL ') + (tv2.tx_dl_direct_pkts || 0) + ')')
				: ((npu.enabled === '1')
					? api.badge('success', _('NPU 直通已就绪 (直灌 ') + (npu.rx_xmit_packets || '0') + _(' 包)'))
					: api.badge('neutral', _('软件标准转发')));

			var secBadge = sec.available
				? api.badge('success', _('SEC 硬件队列 Q') + (sec.queue_id != null ? sec.queue_id : '0'))
				: api.badge('neutral', _('软件密码栈'));

			var dashLink = E('a', {
				'class': 'btn cbi-button cbi-button-action',
				'href': api.buildDashboardUrl(ctrlPort, ctrlSecret),
				'target': '_blank',
				'rel': 'noreferrer',
				'click': function(ev) {
					if (!st.running || st.ctrl_listening === false) {
						ev.preventDefault();
						api.showResultModal(
							_('控制面板尚未就绪'),
							false,
							!st.running
								? _('Prism 核心服务当前未运行，请先启动服务后再打开控制面板。')
								: (_('外部控制端口 :') + ctrlPort + _(' 当前未监听，请检查日志或前往“运行诊断”部署静态面板资源。'))
						);
					}
				}
			}, _('打开控制面板 (:') + ctrlPort + ')');

			var rows = [
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left', 'width': '22%' }, E('strong', {}, _('运行状态'))),
					E('td', { 'class': 'td left' }, [
						st.running
							? api.badge('success', _('运行中 (PID ') + (st.pid || '-') + ')')
							: api.badge('danger', _('未运行')),
						api.badge('info', coreLabel),
						st.nft_active
							? api.badge('success', _('FW4 规则已挂载'))
							: api.badge('neutral', _('FW4 未激活')),
						E('span', {}, _('版本：') + (st.core_version || _('未安装')) + _(' ｜ 配置：') + profShort)
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('转发与硬件卸载'))),
					E('td', { 'class': 'td left' }, [
						api.badge('info', modeLabel(st.mode || uci.get('prism', 'config', 'mode'))),
						dpBadge,
						npuBadge,
						secBadge,
						aclSummaryBadge(st)
					])
				]),
				E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left' }, E('strong', {}, _('快捷控制'))),
					E('td', { 'class': 'td left' }, E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;' }, [
						E('button', {
							'type': 'button',
							'class': 'btn cbi-button cbi-button-apply',
							'click': function(ev) {
								ev.preventDefault();
								runServiceAction('restart', _('正在启动或重启服务并同步防火墙规则…'), _('服务已启动'), _('Prism 核心与数据面规则已完成同步。'));
							}
						}, st.running ? _('重启服务') : _('启动服务')),
						E('button', {
							'type': 'button',
							'class': 'btn cbi-button cbi-button-reload',
							'click': function(ev) {
								ev.preventDefault();
								runServiceAction('fw_reload', _('正在重新挂载防火墙与硬件加速规则…'), _('规则已重载'), _('FW4 规则集与 NPU 接口状态已重新同步。'));
							}
						}, _('重载防火墙')),
						E('button', {
							'type': 'button',
							'class': 'btn cbi-button cbi-button-reset',
							'click': function(ev) {
								ev.preventDefault();
								runServiceAction('stop', _('正在停止服务并清理策略路由表…'), _('服务已停止'), _('Prism 服务已停止，所有流量恢复默认物理口转发。'));
							}
						}, _('停止服务')),
						E('button', {
							'type': 'button',
							'class': 'btn cbi-button cbi-button-neutral',
							'click': function(ev) {
								ev.preventDefault();
								openHwAccelModal(latestSt);
							}
						}, _('硬件加速与遥测')),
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

		dom.content(statusTableWrap, renderStatusSection(latestSt));

		poll.add(function() {
			if (pollInFlight)
				return;
			pollInFlight = true;
			return api.status().then(function(nextSt) {
				if (nextSt) {
					latestSt = nextSt;
					dom.content(statusTableWrap, renderStatusSection(nextSt));
				}
			}).catch(function() {}).finally(function() {
				pollInFlight = false;
			});
		}, 10);

		m = new form.Map('prism', _('Prism'),
			_('基于 nftables 与硬件快转协同的轻量级路由转发服务。常规选项修改后点击页面底部“保存并应用”或上方“启动/重启服务”即可生效。'));

		var s = m.section(form.NamedSection, 'config', 'main', _('核心参数'));
		s.addremove = false;
		s.anonymous = true;

		s.tab('general', _('常规设置'));
		s.tab('advanced', _('接口与高级参数'));

		var o;

		o = s.taboption('general', form.Flag, 'enabled', _('启用服务'),
			_('开启后由系统进程守护托管运行，并按路由策略接管指定网络流量。'));
		o.rmempty = false;

		o = s.taboption('general', form.ListValue, 'core_type', _('转发引擎内核'),
			_('支持在 Mihomo 与轻量化定制 sing-box 引擎间无缝热切换，共享同一套 nftables 防火墙、黑白名单 ACL 与 NPU / SEC 硬件加速链路。'));
		o.value('mihomo', _('Mihomo 内核（YAML 配置，完整策略组生态）'));
		o.value('singbox', _('sing-box 内核（JSON 配置，超低内存精简引擎）'));
		o.default = 'mihomo';

		o = s.taboption('general', form.ListValue, 'mode', _('路由运行模式'));
		o.value('rule', _('规则路由 (Rule — 按策略与区域规则判定)'));
		o.value('global', _('全局转发 (Global — 全部受管流量走默认出站组)'));
		o.value('direct', _('全局直连 (Direct — 仅提供基础解析，不做出站转发)'));
		o.default = 'rule';

		o = s.taboption('general', form.Flag, 'ipv6', _('启用 IPv6 流量支持'),
			_('同时处理 IPv6 路由规则与区域 IPv6 地址直连集合。'));
		o.default = '1';

		o = s.taboption('general', form.ListValue, 'dataplane_mode', _('数据面转发模式'),
			_('混合零拷贝模式将 TCP 交由内核 TPROXY 零拷贝处理，UDP 继续走虚拟接口硬件直通，大带宽流媒体场景下 CPU 占用更低。'));
		o.value('tun', _('TUN 内核直通模式 (默认)'));
		o.value('hybrid', _('混合零拷贝模式 (TCP TPROXY + UDP TUN)'));
		o.default = 'tun';

		o = s.taboption('general', form.Flag, 'npu_offload', _('启用 NPU 与硬件密码加速'),
			_('开启虚拟接口零拷贝收发直通及硬件加密队列协同。'));
		o.default = '1';

		o = s.taboption('general', form.Value, 'ctrl_port', _('外部控制端口'));
		o.datatype = 'port';
		o.default = '9090';

		o = s.taboption('general', form.Value, 'ctrl_secret', _('控制接口访问密钥'));
		o.password = true;
		o.optional = true;

		/* Tab 2: Advanced */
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

		o = s.taboption('advanced', form.ListValue, 'tun_stack', _('协议栈实现'),
			_('使用无 gVisor 裁剪版 sing-box 二进制时，系统将自动采用零额外内存开销的 System 内核原生栈。'));
		o.value('system', _('System 内核原生栈 (推荐)'));
		o.value('mixed', _('Mixed 混合协议栈'));
		o.value('gvisor', _('gVisor 用户态协议栈'));
		o.default = 'system';

		o = s.taboption('advanced', form.Value, 'tun_mtu', _('接口 MTU'));
		o.datatype = 'range(1280,9000)';
		o.default = '1500';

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
			return E('div', {}, [ statusTableWrap, formEl ]);
		});
	}
});
