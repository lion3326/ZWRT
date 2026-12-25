'use strict';
'require view';
'require dom';
'require poll';
'require uci';
'require prism_rs.api as api';

/*
 * Prism Rs: SEC hardware crypto + NPU direct-TUN telemetry.
 * Adapted from the Prism SB page: renders the full algorithm set exposed by
 * the Concord core's /zxsec endpoint (AES-GCM/CCM/CTR/CBC/ECB, SM4, HMAC)
 * plus QUIC hardware telemetry, and keeps the RS-only kernel debugfs counters.
 */

var ALG_LABELS = [
	[ 'aes_gcm', 'AES-GCM' ],
	[ 'aes_ccm', 'AES-CCM' ],
	[ 'aes_ctr', 'AES-CTR' ],
	[ 'aes_cbc', 'AES-CBC' ],
	[ 'aes_ecb', 'AES-ECB' ],
	[ 'sm4', 'SM4' ],
	[ 'hmac', 'HMAC' ]
];

function num(v) {
	var n = Number(v || 0);
	return isFinite(n) ? n : 0;
}

function fmtInt(v) {
	return String(num(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function kvTable(rows) {
	return E('table', { 'class': 'table' }, rows.map(function(r) {
		return E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'width': '30%' }, E('strong', {}, r[0])),
			E('td', { 'class': 'td left' }, r[1])
		]);
	}));
}

function section(title, nodes) {
	return E('div', { 'class': 'cbi-section' }, [ E('h3', {}, title) ].concat(nodes || []));
}

function dirFallbacks(d) {
	d = d || {};
	return num(d.sw_fallback_short) + num(d.sw_fallback_oversize) + num(d.sw_fallback_slot_busy) +
		num(d.sw_fallback_closed) + num(d.sw_fallback_ioctl_err);
}

function renderDataplane(dp) {
	dp = dp || {};
	var head = E('tr', { 'class': 'tr table-titles' }, [
		E('th', { 'class': 'th' }, _('算法')),
		E('th', { 'class': 'th' }, _('方向')),
		E('th', { 'class': 'th' }, _('硬件 ops')),
		E('th', { 'class': 'th' }, _('硬件字节')),
		E('th', { 'class': 'th' }, _('软件 ops')),
		E('th', { 'class': 'th' }, _('软件字节')),
		E('th', { 'class': 'th' }, _('回落次数'))
	]);
	var rows = [ head ];
	var any = false;
	ALG_LABELS.forEach(function(pair) {
		var a = dp[pair[0]] || {};
		[ 'tx', 'rx' ].forEach(function(dir) {
			var d = a[dir] || {};
			var total = num(d.hw_ops) + num(d.sw_ops) + dirFallbacks(d);
			if (!total)
				return;
			any = true;
			rows.push(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td' }, pair[1]),
				E('td', { 'class': 'td' }, dir.toUpperCase()),
				E('td', { 'class': 'td' }, fmtInt(d.hw_ops)),
				E('td', { 'class': 'td' }, api.formatBytes(d.hw_bytes)),
				E('td', { 'class': 'td' }, fmtInt(d.sw_ops)),
				E('td', { 'class': 'td' }, api.formatBytes(d.sw_bytes)),
				E('td', { 'class': 'td' }, fmtInt(dirFallbacks(d)))
			]));
		});
	});
	if (!any)
		rows.push(E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td', 'colspan': '7' }, _('暂无加解密计数（尚无经过 SEC 路径的连接，或硬件未启用）。'))
		]));
	var b = dp.batch || {};
	return E('div', {}, [
		E('table', { 'class': 'table' }, rows),
		E('p', { 'style': 'margin-top:6px;' }, [
			api.badge('info', _('批量提交 ') + fmtInt(b.submits)),
			api.badge('info', _('总 ops ') + fmtInt(b.total_ops)),
			api.badge('info', _('合并批次 ') + fmtInt(b.coalesced_batches)),
			api.badge('info', _('合并 ops ') + fmtInt(b.coalesced_ops)),
			api.badge('info', _('最大批量 ') + fmtInt(b.max_batch_size))
		])
	]);
}

function renderQuic(z) {
	var q = z.quic || {};
	var borrow = (z.dataplane || {}).borrow;
	var rows = [];
	if (borrow) {
		rows.push([ _('SEC 接收借用：获取 / 释放 / 活动'), fmtInt(borrow.acquired) + ' / ' + fmtInt(borrow.released) + ' / ' + fmtInt(borrow.active) ]);
		rows.push([ _('SEC 接收借用字节'), api.formatBytes(borrow.bytes) ]);
	}
	rows.push([ _('QUIC 活动 / 累计分配 / 释放硬件 AEAD'), fmtInt(q.active_hw_aeads) + ' / ' + fmtInt(q.allocated_hw_aeads) + ' / ' + fmtInt(q.released_hw_aeads) ]);
	rows.push([ _('QUIC AES-128 / AES-256 / ChaCha 套件方向'), fmtInt(q.aes128_key_directions) + ' / ' + fmtInt(q.aes256_key_directions) + ' / ' + fmtInt(q.chacha_key_directions) ]);
	rows.push([ _('QUIC 普通 SEC AEAD 解密 / 加密包'), fmtInt(q.sec_aead_open_packets) + ' / ' + fmtInt(q.sec_aead_seal_packets) ]);
	rows.push([ _('QUIC 普通 SEC AEAD 解密 / 加密字节'), api.formatBytes(q.sec_aead_open_bytes) + ' / ' + api.formatBytes(q.sec_aead_seal_bytes) ]);
	rows.push([ _('QUIC 密钥更新'), fmtInt(q.key_updates) ]);
	if (q.sec_batch_prepared_packets != null)
		rows.push([ _('QUIC 批量预处理 / 消费包'), fmtInt(q.sec_batch_prepared_packets) + ' / ' + fmtInt(q.sec_batch_consumed_packets) ]);
	if (q.stream_borrow_readers != null)
		rows.push([ _('Hysteria 2 流借用读取器'), fmtInt(q.stream_borrow_readers) ]);
	if (q.sec_tx_arena) {
		var a = q.sec_tx_arena;
		rows.push([ _('TX arena 获取 / 释放 / 活动'), fmtInt(a.acquired) + ' / ' + fmtInt(a.released) + ' / ' + fmtInt(a.active) ]);
		rows.push([ _('TX arena 加密包 / 批次 / 失败'), fmtInt(a.packets) + ' / ' + fmtInt(a.batches) + ' / ' + fmtInt(a.failed) ]);
	}
	return section(_('QUIC SEC 与借用内存'), [
		kvTable(rows),
		E('p', { 'style': 'opacity:.8;' }, _('套件方向数不代表硬件执行次数；ChaCha 不属于 SEC AES 卸载。计数为 0 不等于功能不受支持，请结合流量与环境参数判断。'))
	]);
}

function renderZxsec(res, st) {
	st = st || {};
	if (!res || res.ok === false || !res.zxsec) {
		return section(_('核心 /zxsec 遥测'), [
			E('p', {}, [
				api.badge('warning', _('不可用')),
				E('span', {}, (res && res.error) || _('Concord 核心未运行或 clash_api 未就绪。'))
			])
		]);
	}

	var z = res.zxsec;
	var dev = z.device || null;
	var ses = z.sessions || {};
	var tls = z.tls || {};

	var stateBadges = [
		z.enabled ? api.badge('success', _('硬件卸载已启用')) : api.badge('neutral', _('硬件卸载未启用')),
		z.disabled_by_env ? api.badge('warning', _('已被环境变量关闭 (SEC 开关为关)')) : '',
		z.ktls_available ? api.badge('info', _('内核 kTLS 可用')) : '',
		z.aes_priority_preferred ? api.badge('info', _('TLS 套件优先 AES')) : ''
	];

	var devRows = dev ? [
		[ _('设备'), (dev.path || '-') + '  (ABI v' + (dev.abi_version != null ? dev.abi_version : '?') + ')' ],
		[ _('队列'), (dev.queue_mode || ('Q' + (dev.queue_id || 0))) ],
		[ _('会话槽'), fmtInt(dev.slots) + _(' 个 × ') + fmtInt(dev.slot_kib) + ' KiB' + _('（arena ') + fmtInt(dev.arena_kib) + ' KiB）' ],
		[ _('最大会话'), fmtInt(dev.max_sessions) ],
		[ _('硬件最小报文'), fmtInt(dev.min_hw_bytes) + ' B' ],
		[ _('支持算法'), (dev.algorithms || []).join(', ') + '  (' + (dev.alg_mask || '-') + ')' ]
	] : [
		[ _('设备'), _('未探测到 SEC 设备 (/dev/zx279133-sec)') ]
	];

	var sesRows = [
		[ _('活动硬件会话'), fmtInt(ses.active_sessions) ],
		[ _('累计分配 / 释放'), fmtInt(ses.total_allocated) + ' / ' + fmtInt(ses.total_released) ],
		[ _('槽位不足回落 (ENOSPC)'), fmtInt(ses.enospc_fallbacks) ],
		[ _('分配明细'), 'GCM ' + fmtInt(ses.alloc_aes_gcm) + ' · CCM ' + fmtInt(ses.alloc_aes_ccm) +
			' · CTR ' + fmtInt(ses.alloc_aes_ctr) + ' · CBC ' + fmtInt(ses.alloc_aes_cbc) + ' · HMAC ' + fmtInt(ses.alloc_hmac) ]
	];

	var tlsRows = [
		[ _('TLS 升级尝试'), fmtInt(tls.upgrade_attempts) ],
		[ _('升级成功'), 'GCM ' + fmtInt(tls.upgrade_ok_gcm) + ' · CBC ' + fmtInt(tls.upgrade_ok_cbc) ],
		[ _('跳过原因'), _('非硬件套件 ') + fmtInt(tls.skip_non_hw_suite) + ' · ' + _('不支持类型 ') + fmtInt(tls.skip_unsupported_type) +
			' · ' + _('密钥提取失败 ') + fmtInt(tls.skip_key_extract) + ' · ENOSPC ' + fmtInt(tls.skip_enospc) +
			' · ' + _('已禁用 ') + fmtInt(tls.skip_disabled) ],
		[ _('KeyUpdate 重新升级 / 失败'), fmtInt(tls.key_update_reupgrades) + ' / ' + fmtInt(tls.key_update_failures) ],
		[ _('Vision 直连释放 TX / RX'), fmtInt(tls.vision_direct_tx_releases) + ' / ' + fmtInt(tls.vision_direct_rx_releases) ]
	];

	return E('div', {}, [
		section(_('核心 /zxsec 遥测 (Concord)'), [ E('p', {}, stateBadges), kvTable(devRows) ]),
		section(_('会话与 TLS 升级'), [ kvTable(sesRows.concat(tlsRows)) ]),
		section(_('数据面计数（按算法）'), [ renderDataplane(z.dataplane) ]),
		renderQuic(z)
	]);
}

function renderSecState(st, zs) {
	st = st || {};
	zs = zs || {};
	var sec = (st.hw || {}).sec || {};
	var env = zs.core_env_zxsec || '';
	var logs = zs.core_logs || '';
	var enabled = !!st.hw_sec;
	var ready = /hardware AES-GCM session ready/i.test(logs);
	var badges = [
		enabled ? api.badge('success', _('SEC 开关已启用')) : api.badge('warning', _('SEC 开关已关闭')),
		env === 'CONCORD_ZXSEC=0' ? api.badge('warning', _('环境变量已关闭 SEC')) : '',
		ready ? api.badge('info', _('硬件会话已就绪')) : api.badge('neutral', _('未见硬件会话就绪'))
	];
	return section(_('SEC 硬件加密状态 (RS)'), [
		E('p', {}, badges),
		kvTable([
			[ _('设备'), sec.dev || _('未探测到') ],
			[ _('Arena / 槽位'), api.formatBytes(sec.arena_size) + ' / ' + api.formatBytes(sec.slot_size) ],
			[ _('最大会话'), fmtInt(sec.max_sessions) ],
			[ _('算法掩码'), sec.alg_mask || '-' ],
			[ _('核心 PID / 环境变量'), (zs.core_pid || '-') + ' / ' + (env || _('未设置')) ]
		])
	]);
}

function renderKernelStats(zs) {
	if (!zs || zs.ok === false) {
		return section(_('内核 SEC 统计'), [
			E('p', {}, [ api.badge('warning', _('不可用')), E('span', {}, (zs && zs.error) || _('无法读取 SEC debugfs 统计。')) ])
		]);
	}
	var rows = [
		[ _('时钟'), zs.clocks || '-' ],
		[ _('SEC 时钟'), zs.sec_clocks || '-' ],
		[ _('Ring'), zs.ring || '-' ],
		[ _('自检'), zs.kat || '-' ],
		[ _('AES-GCM'), zs.aes_gcm || '-' ],
		[ _('SM4 opcodes'), zs.sm4_opcodes || '-' ],
		[ _('合批'), zs.coalescing || '-' ],
		[ _('PD0 槽位'), zs.pd0_slots || '-' ],
		[ _('SEC 设备'), zs.pd1_sec || '-' ],
		[ _('PD1 FIFO'), zs.pd1_fifo || '-' ],
		[ _('CRYPTO 设备'), zs.cdev_crypto || '-' ],
		[ _('TRNG 输出字节'), fmtInt(zs.trng_bytes) ]
	];
	var algRows = [ E('tr', { 'class': 'tr table-titles' }, [
		E('th', { 'class': 'th' }, _('算法')),
		E('th', { 'class': 'th' }, _('入队')),
		E('th', { 'class': 'th' }, _('完成')),
		E('th', { 'class': 'th' }, _('字节')),
		E('th', { 'class': 'th' }, _('错误')),
		E('th', { 'class': 'th' }, _('回落'))
	]) ];
	(zs.algorithms || []).forEach(function(a) {
		algRows.push(E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td' }, a.name),
			E('td', { 'class': 'td' }, fmtInt(a.enqueued)),
			E('td', { 'class': 'td' }, fmtInt(a.completed)),
			E('td', { 'class': 'td' }, api.formatBytes(a.bytes)),
			E('td', { 'class': 'td' }, fmtInt(a.errors)),
			E('td', { 'class': 'td' }, fmtInt(a.fallbacks))
		]));
	});
	return E('div', {}, [
		section(_('内核 SEC 统计 (/sys/kernel/debug/zx279133-ipsec/stats)'), [ kvTable(rows) ]),
		section(_('内核算法计数'), [ E('table', { 'class': 'table' }, algRows) ])
	]);
}

function renderQuicSettings(st) {
	var names = [
		[ 'quic_rx_batch', 'ZXSEC_QUIC_RX_BATCH' ],
		[ 'quic_stream_borrow', 'ZXSEC_QUIC_STREAM_BORROW' ],
		[ 'quic_tx_arena', 'ZXSEC_QUIC_TX_ARENA' ]
	];
	var configured = st.quic_config || {};
	var active = st.quic_runtime || {};
	var rows = names.map(function(pair) {
		var cfg = configured[pair[0]] ? _('开') : _('关');
		var runtime;
		if (!st.running)
			runtime = _('未运行');
		else if (!active.readable)
			runtime = _('无法读取进程环境');
		else
			runtime = active[pair[0]] ? _('已传入') : _('未传入（核心可能不支持）');
		return [ pair[1], cfg + ' / ' + runtime ];
	});
	var qsup = (st.quic_supported === true || st.quic_supported === 1);
	return section(_('QUIC 硬件加速环境变量（配置 / 运行进程）'), [
		E('p', {}, [ qsup ? api.badge('success', _('当前核心支持 ZXSEC_QUIC')) : api.badge('neutral', _('当前核心不支持 ZXSEC_QUIC')) ]),
		kvTable(rows),
		E('p', { 'style': 'opacity:.8;' },
			qsup ? _('这三个开关位于“基本设置 → 高级参数”，打开后会作为环境变量传给核心，改完需要重启服务才生效。')
			     : _('这三个开关位于“基本设置 → 高级参数”。已检测到当前核心二进制里没有 ZXSEC_QUIC_* 处理逻辑，开关打开也只写进配置、不传给进程、不会加速 QUIC；建议保持关闭，等换上带 QUIC SEC 加速的定制核心再开。'))
	]);
}

function renderNpu(st) {
	st = st || {};
	var npu = api.parseKvLine(st.npu_tun || '');
	if (!st.npu_tun) {
		return section(_('NPU 直通 TUN'), [
			E('p', {}, [ api.badge('neutral', _('NPU 直通接口不可用（非 ZX279133 或未加载 kmod-npu-tun）')) ])
		]);
	}
	return section(_('NPU 直通 TUN (') + (st.tun_device || 'prism0') + ')', [
		E('p', {}, [
			npu.enabled === '1' ? api.badge('success', _('已启用')) : api.badge('neutral', _('未启用')),
			npu.active === '1' ? api.badge('success', _('活动')) : api.badge('neutral', _('空闲')),
			npu.route === '1' ? api.badge('info', _('FIB 路由直通')) : '',
			npu.ppu_armed === '1' ? api.badge('info', _('PPU 已布防')) : ''
		]),
		kvTable([
			[ _('直灌报文 / 字节'), fmtInt(npu.rx_xmit_packets) + ' / ' + api.formatBytes(npu.rx_xmit_bytes) ],
			[ _('路由命中 / 旁路命中'), fmtInt(npu.rx_route_hits) + ' / ' + fmtInt(npu.rx_bypass_hits) ],
			[ _('校验和有效'), fmtInt(npu.rx_csum_valid) ],
			[ _('环形队列丢弃 / 软件回落'), fmtInt(npu.rx_ring_drops) + ' / ' + fmtInt(npu.rx_fallbacks) ]
		])
	]);
}

function renderLogsPanel() {
	var preStyle = 'max-height:200px;overflow:auto;white-space:pre-wrap;word-break:break-all;margin:0;font-size:12px;line-height:1.45;';
	var corePre = E('pre', { 'style': preStyle }, '');
	var kernPre = E('pre', { 'style': preStyle }, '');
	var node = section(_('SEC / NPU 日志'), [
		E('h4', { 'style': 'margin:6px 0 4px;font-size:13px;' }, _('核心日志（Concord · [zxsec] / SEC 告警）')),
		corePre,
		E('h4', { 'style': 'margin:10px 0 4px;font-size:13px;' }, _('内核日志（zx279133-ipsec / BTTL SEC / NPU）')),
		kernPre,
		E('p', { 'style': 'opacity:.75;margin:6px 0 0;' },
			_('取自 logread（/var/log/messages）：核心最近 30 行、内核最近 40 行，每 5 秒随页面刷新（只替换文本，不改变滚动位置）。内核环形缓冲区轮转后，开机时的 BTTL SEC/TRNG 与 NPU probe 行会自然消失；SEC 是否真正在工作，以上面的硬件 ops 计数为准。'))
	]);
	return {
		node: node,
		update: function(zs) {
			zs = zs || {};
			var core = String(zs.core_logs || '').replace(/\s+$/, '');
			var kern = String(zs.kern_logs || '').replace(/\s+$/, '');
			corePre.textContent = core || _('暂无 SEC 相关核心日志。');
			kernPre.textContent = kern || _('暂无内核 SEC/NPU 日志（或内核日志已轮转）。');
		}
	};
}

/*
 * TLS 1.3 硬件加速策略：三个 UCI 开关直接落在本页，改完即写 UCI 并重启核心。
 *   tls13_hello        自研 TLS1.3 hello（能自己排套件；BoringSSL 改不了 TLS1.3 套件表）
 *   tls13_ciphers      套件顺序 / 白名单（auto、auto,aes256、1301,1302,1303）
 *   tls13_cipher_mode  prefer（优先 AES，可回落）或 force（只准 AES-GCM）
 */
function renderTls13Form() {
	function uciBool(k) {
		return String(uci.get('prism_rs', 'config', k) || '') === '1';
	}

	var hello = E('input', {
		'type': 'checkbox',
		'style': 'margin:0 6px 0 0;vertical-align:middle;'
	});
	// 两种写法都落一遍：E() 在部分 LuCI 版本里只写属性、不写 property
	if (uciBool('tls13_hello')) {
		hello.checked = true;
		if (hello.setAttribute)
			hello.setAttribute('checked', 'checked');
	}

	var ciphers = E('input', {
		'type': 'text',
		'class': 'cbi-input-text',
		'style': 'width:100%;max-width:340px;',
		'placeholder': 'auto,aes256  或  1301,1302,1303',
		'value': uci.get('prism_rs', 'config', 'tls13_ciphers') || ''
	});

	var mode = E('select', { 'class': 'cbi-input-select' }, [
		E('option', { 'value': 'prefer', },
			_('prefer — 优先 AES-GCM，服务端不选则回落')),
		E('option', { 'value': 'force', },
			_('force — 只准 AES-GCM（服务端不选即握手失败）'))
	]);

	/* 布尔 selected 属性不可靠（false 也会被渲染成已选中），显式设值 */
	mode.value = (uci.get('prism_rs', 'config', 'tls13_cipher_mode') === 'force') ? 'force' : 'prefer';

	var live = E('p', { 'style': 'margin:8px 0 0;' }, '');
	// 运行状态由 update() 每次刷新写入；保存时用它决定要不要重启核心
	var coreRunning = false;

	var saveBtn = E('button', {
		'class': 'btn cbi-button cbi-button-apply',
		'click': function(ev) {
			ev.preventDefault();
			var want = {
				hello: hello.checked ? '1' : '0',
				ciphers: String(ciphers.value || '').trim(),
				mode: mode.value === 'force' ? 'force' : 'prefer'
			};
			var warn = (want.mode === 'force')
				? _('已选择 force：握手只会带 AES-GCM 套件，服务端（或 CDN）不支持时该节点直接连不上。')
				: _('保存后会重启核心，正在使用的连接会短暂中断。');
			api.showConfirmModal(_('应用 TLS 1.3 策略'), warn, _('保存并重启'), function() {
				uci.set('prism_rs', 'config', 'tls13_hello', want.hello);
				uci.set('prism_rs', 'config', 'tls13_ciphers', want.ciphers);
				uci.set('prism_rs', 'config', 'tls13_cipher_mode', want.mode);
				api.showBusyModal(_('保存配置'), _('正在写入 UCI…'));
				/* r51 修复：uci.save() 只写 /tmp/.uci 暂存区，必须 apply 才会 commit 到 /etc/config；
				   原代码只 save，导致"保存并重启"重启后读到的仍是旧策略（假保存）。 */
				uci.save()
					.then(function() { return uci.apply(); })
					.then(function() {
						// 核心没在跑就不碰服务：有些机器上这套 init 会建 TUN/TPROXY 规则，
						// 不该为了保存一个开关把数据面点着。
						if (!coreRunning)
							return { skipped: true };
						return api.action('restart', '', '').catch(function() { return { ok: false }; });
					})
					.then(function(r) {
						if (r && r.skipped) {
							api.showResultModal(_('已保存'), true,
								_('策略已写入 UCI。当前核心未运行，下次启动时生效。'));
							return;
						}
						var ok = !!(r && r.ok !== false);
						api.showResultModal(ok ? _('已应用') : _('已保存，重启失败'), ok,
							ok
								? _('策略已写入 UCI，核心已重启；下方“当前生效”徽章即实际状态。')
								: _('UCI 已保存，但服务重启失败。执行 /etc/init.d/prism-rs restart 后生效。'));
					})
					.catch(function(err) {
						api.showResultModal(_('请求异常'), false, String(err && err.message || err));
					});
			});
		}
	}, _('保存并应用'));

	var table = E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'width': '30%' }, [
				E('label', {}, [ hello, E('strong', {}, _('自研 TLS1.3 hello')) ]),
				E('div', { 'style': 'opacity:.7;font-size:12px;margin-top:2px;' },
					_('绕过 BoringSSL，自己发 hello，才能指定 TLS1.3 套件顺序。'))
			]),
			E('td', { 'class': 'td left' }, _('关闭时一切照旧（uTLS 指纹 + 浏览器预设套件）。'))
		]),
		E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left' }, [
				E('strong', {}, _('套件顺序 / 白名单')),
				E('div', { 'style': 'opacity:.7;font-size:12px;margin-top:2px;' },
					_('留空 = 预设；auto = 按硬件自动；auto,aes256 = 自动但优先 AES-256。'))
			]),
			E('td', { 'class': 'td left' }, ciphers)
		]),
		E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left' }, [
				E('strong', {}, _('套件策略')),
				E('div', { 'style': 'opacity:.7;font-size:12px;margin-top:2px;' },
					_('force 需要打开上面的 hello 开关。'))
			]),
			E('td', { 'class': 'td left' }, mode)
		])
	]);

	var node = E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('TLS 1.3 硬件加速策略')),
		table,
		E('p', { 'style': 'margin:8px 0 0;' }, saveBtn),
		live,
		E('p', { 'style': 'opacity:.75;margin:8px 0 0;' },
			_('后两项只在 hello 打开时生效。AES-GCM 上 SEC 的路径是“自研 hello → AES 套件 → kTLS → 内核 crypto API → gcm-aes-zx279133”；如果服务端坚持 ChaCha20，就只能留在用户态。'))
	]);

	return {
		node: node,
		update: function(st, zx) {
			coreRunning = !!(st && st.running);
			var t = ((zx && zx.zxsec) || {}).tls || {};
			var cap = ((zx && zx.zxsec) || {}).capability || {};
			var nodes = [
				st && st.running ? api.badge('success', _('核心运行中')) : api.badge('warning', _('核心未运行'))
			];
			if (t.own_hello != null)
				nodes.push(t.own_hello ? api.badge('notice', _('当前生效：自研 hello')) : api.badge('neutral', _('当前生效：BoringSSL hello')));
			else
				nodes.push(api.badge('neutral', _('核心未上报 hello 模式（需 r9 及以上核心）')));
			if (t.aes_only)
				nodes.push(api.badge('success', _('强制 AES-GCM 已生效')));
			if (t.cipher_order)
				nodes.push(api.badge('info', _('套件 ') + (Array.isArray(t.cipher_order) ? t.cipher_order.join(' > ') : String(t.cipher_order))));
			if (t.cipher_source)
				nodes.push(api.badge('info', _('来源 ') + t.cipher_source));
			if (cap.cpu_aes != null)
				nodes.push(api.badge(cap.cpu_aes ? 'success' : 'warning', _('CPU AES ') + (cap.cpu_aes ? _('有') : _('无'))));
			if (cap.hw_aes_gcm != null)
				nodes.push(api.badge(cap.hw_aes_gcm ? 'success' : 'neutral', _('内核 gcm(aes) ') + (cap.hw_aes_gcm ? _('硬件') : _('软件'))));
			dom.content(live, nodes);
		}
	};
}


return view.extend({
	load: function() {
		// r103: 首屏只等 UCI；NPU/SEC 运行时状态由 refresh() 异步填充。
		return uci.load('prism_rs');
	},

	render: function() {
		var st = {};
		var zx = {};
		var zs = {};
		var npuWrap = E('div', {});
		var secWrap = E('div', {});
		var logs = renderLogsPanel();
		var tlsForm = renderTls13Form();
		var busy = false;

		function draw() {
			tlsForm.update(st, zx);
			dom.content(npuWrap, E('div', {}, [ renderNpu(st), renderQuicSettings(st) ]));
			dom.content(secWrap, E('div', {}, [
				renderZxsec(zx, st),
				renderSecState(st, zs),
				renderKernelStats(zs)
			]));
			logs.update(zs);
		}

		var refresh = function() {
			if (busy)
				return Promise.resolve();
			busy = true;
			return Promise.all([
				api.status().catch(function() { return st; }),
				api.zxsec().catch(function(e) { return { ok: false, error: String(e && e.message || e) }; }),
				api.zxsecStats().catch(function(e) { return { ok: false, error: String(e && e.message || e) }; })
			]).then(function(r) {
				st = r[0] || {};
				zx = r[1] || {};
				zs = r[2] || {};
				draw();
			}).finally(function() {
				busy = false;
			});
		};

		dom.content(npuWrap, E('div', { 'class': 'cbi-section' }, [
			E('p', { 'class': 'spinning' }, _('正在读取 NPU 与 QUIC 运行状态…'))
		]));
		dom.content(secWrap, E('div', { 'class': 'cbi-section' }, [
			E('p', { 'class': 'spinning' }, _('正在读取 SEC 硬件加速状态…'))
		]));
		refresh();
		poll.add(refresh, 5);

		var toolbar = E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;' }, [
			E('button', {
				'class': 'btn cbi-button cbi-button-neutral',
				'click': function(ev) {
					ev.preventDefault();
					refresh();
				}
			}, _('立即刷新')),
			E('button', {
				'class': 'btn cbi-button cbi-button-negative',
				'click': function(ev) {
					ev.preventDefault();
					api.showConfirmModal(_('重置 SEC 计数'), _('确认将 /zxsec 的累计计数清零吗？（POST /zxsec/reset，不影响活动会话）'), _('确认重置'), function() {
						api.showBusyModal(_('重置计数'), _('正在调用 /zxsec/reset …'));
						api.zxsecReset().then(function(r) {
							var ok = !!(r && r.ok !== false);
							return refresh().then(function() {
								api.showResultModal(ok ? _('计数已重置') : _('重置失败'), ok,
									ok ? _('SEC 累计计数已清零。') : ((r && r.error) || _('clash_api 不可达。')));
							});
						}).catch(function(err) {
							api.showResultModal(_('请求异常'), false, String(err && err.message || err));
						});
					});
				}
			}, _('重置 SEC 计数'))
		]);

		return E('div', {}, [
			E('h2', {}, _('SEC 硬件加密与 NPU 直通')),
			E('div', { 'class': 'cbi-map-descr' },
				_('数据来自 Concord 核心 /zxsec（与 SB 相同 JSON 结构）、NPU 直通 TUN 计数与 ZX279133 SEC 内核 debugfs 统计，每 5 秒刷新。核心 /zxsec 展示 AES-GCM/CCM/CTR/CBC/ECB、SM4、HMAC 全算法与 QUIC 硬件遥测；内核统计给出各算法的真实加解密计数，页尾另有核心与内核 SEC/NPU 日志。只有硬件 ops 持续增长，才说明连接确实在用 SEC。')),
			toolbar,
			tlsForm.node,
			npuWrap,
			secWrap,
			logs.node
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
