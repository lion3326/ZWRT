'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require form';
'require prism_rs.api as api';
'require rpc';

var callSpeedtestRun = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_run', params: [ 'sub' ] });
var callSpeedtestResults = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_results', params: [ 'sub' ] });
var callSpeedtestClear = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_clear', params: [ 'sub' ] });
var callSpeedtestPause = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_pause', params: [ 'sub', 'paused' ] });
var callSpeedtestCron = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_cron' });
var callSpeedtestGroup = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_group', params: [ 'sub', 'name', 'type', 'n', 'k', 'nodes', 'types', 'prefer' ] });
var callTplList = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_tpl_list' });
var callTplSave = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_tpl_save', params: [ 'name', 'data' ] });

var TPL_CACHE = [];

/*
 * uci.save() 只把改动写进 /tmp/.uci 的暂存区，不会落到 /etc/config；
 * 必须再 apply（ubus uci apply，内部 commit）才算真正生效。
 * 之前的“保存并应用”只调了 save，所以刷新页面/重启后一律回到旧值。
 */
var commitUci = function() {
	return uci.save().then(function() { return uci.apply(); });
};

return view.extend({
	load: function() {
		// r103: 只并行取 UCI 与档案清单（约 0.13s）；运行状态、模板、测速结果不再阻塞首屏，
		// 当前配置正文改为渲染后异步载入编辑器。
		return Promise.all([
			uci.load('prism_rs'),
			api.listProfiles().catch(function() { return { profiles: [] }; })
		]).then(function(res) {
			var profInfo = res[1] || {};
			var activePath = uci.get('prism_rs', 'config', 'active_profile') ||
				profInfo.active_profile ||
				'/etc/prism-rs/profiles/default.yaml';
			return {
				profInfo: profInfo,
				activePath: activePath,
				initialText: null
			};
		});
	},

	render: function(ctx) {
		ctx = ctx || {};
		var profInfo = ctx.profInfo || {};
		var profiles = Array.isArray(profInfo.profiles) ? profInfo.profiles : [];
		var curPath = ctx.activePath || '/etc/prism-rs/profiles/default.yaml';
		var editorArea = null;
		var pathBadgeWrap = E('span', {});
		var fileInput = E('input', {
			'type': 'file',
			'accept': '.yaml,.yml,.conf,.txt',
			'style': 'display:none;'
		});

		var getSelectedProfilePath = function() {
			var inputEl = document.getElementById('widget.cbid.prism_rs.config.active_profile');
			if (inputEl && inputEl.value && inputEl.value.trim())
				return inputEl.value.trim();
			return uci.get('prism_rs', 'config', 'active_profile') || curPath;
		};

		var updateEditorMeta = function(pathStr, contentStr) {
			curPath = pathStr || curPath;
			var byteLen = new Blob([ contentStr || '' ]).size;
			dom.content(pathBadgeWrap, [
				api.badge('notice', curPath),
				api.badge(byteLen > 0 ? 'success' : 'warning',
					byteLen > 0 ? (_('大小：') + api.formatBytes(byteLen)) : _('空文件 / 尚未写入'))
			]);
		};

		var reloadEditorFromDisk = function(targetPath, showDoneModal) {
			var p = targetPath || getSelectedProfilePath();
			if (showDoneModal)
				api.showBusyModal(_('读取配置文件'), _('正在加载 ') + p + ' …');
			return api.loadProfileText(p).then(function(res) {
				var txt = (res && res.content) || '';
				if (editorArea)
					editorArea.value = txt;
				updateEditorMeta(p, txt);
				if (showDoneModal) {
					api.showResultModal(_('配置文件已载入'), true,
						_('已从 ') + p + _(' 读取 ') + api.formatBytes(new Blob([ txt ]).size) + _(' 内容。'));
				}
			}).catch(function(err) {
				if (showDoneModal)
					api.showResultModal(_('读取失败'), false, String(err && err.message || err));
			});
		};

		var m = new form.Map('prism_rs', _('Prism Rs · 配置文件管理'),
			_('管理本地 YAML 配置文件与远程配置源同步。远程拉取、本地导入与在线编辑操作均通过居中弹窗即时反馈。'));

		var s = m.section(form.NamedSection, 'config', 'main', _('配置源与激活文件'));
		s.addremove = false;
		s.anonymous = true;

		var o;

		o = s.option(form.Value, 'active_profile', _('当前启用配置文件'),
			_('可从已有配置文件中选择，或输入 /etc/prism-rs/profiles/ 下的新文件名 (.yaml)。'));
		o.default = '/etc/prism-rs/profiles/default.yaml';
		o.rmempty = false;
		var seenPaths = {};
		profiles.forEach(function(item) {
			if (item && item.path && !seenPaths[item.path]) {
				seenPaths[item.path] = true;
				o.value(item.path, item.name + ' (' + api.formatBytes(item.bytes || 0) + ')');
			}
		});
		if (!seenPaths['/etc/prism-rs/profiles/default.yaml'])
			o.value('/etc/prism-rs/profiles/default.yaml', 'default.yaml');
		o.validate = function(section_id, value) {
			var v = String(value || '').trim();
			if (!/^\/etc\/prism-rs\/profiles\/[A-Za-z0-9._-]+\.(yaml|yml)$/.test(v))
				return _('路径须位于 /etc/prism-rs/profiles/ 目录下并以 .yaml 或 .yml 结尾');
			return true;
		};

		o = s.option(form.Value, 'sub_url', _('远程配置源地址 (URL)'),
			_('填写标准 YAML 格式的远程配置地址；留空则仅使用本地文件管理。'));
		o.optional = true;
		o.placeholder = _('填写标准 HTTP 或 HTTPS 远程配置链接');
		o.validate = api.validateHttpUrlOpt;

		o = s.option(form.Value, 'sub_ua', _('同步请求标识 (User-Agent)'),
			_('拉取远程配置时发送的客户端标识，建议使用 clash.meta 以获取完整协议参数。'));
		o.default = 'clash.meta';
		o.value('clash.meta', 'clash.meta (推荐)');
		o.value('mihomo/1.19', 'mihomo/1.19');
		o.value('Prism/2.0', 'Prism/2.0');

		o = s.option(form.Flag, 'sub_auto_update', _('每日自动同步远程配置'),
			_('开启后在指定整点自动拉取远程配置并平滑重载运行服务。'));
		o.default = '0';

		o = s.option(form.Value, 'sub_update_hour', _('定时同步整点 (0-23 时)'));
		o.datatype = 'range(0,23)';
		o.default = '4';
		o.depends('sub_auto_update', '1');

		o = s.option(form.DummyValue, '_profile_actions', _('快捷同步与导入'));
		o.rawhtml = true;
		o.cfgvalue = function() {
			return E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;' }, [
				fileInput,
				E('button', {
					'class': 'btn cbi-button cbi-button-action',
					'click': function(ev) {
						ev.preventDefault();
						api.showBusyModal(_('正在同步远程配置'), _('正在保存当前地址参数并从远程配置源下载校验，请稍候…'));
						api.savePendingFormToUci(m).then(function() {
							var proxy = uci.get('prism_rs', 'config', 'github_proxy') || '';
							return api.action('update_sub', '', proxy);
						}).then(function(res) {
							if (!res || res.ok === false) {
								api.showResultModal(_('远程配置同步失败'), false,
									(res && res.error) || _('请检查远程配置源地址、网络连接或证书状态。'));
								return;
							}
							var target = res.path || res.profile || getSelectedProfilePath();
							return reloadEditorFromDisk(target, false).then(function() {
								api.showResultModal(_('远程配置同步成功'), true,
									_('已更新配置文件：') + target +
									(res.bytes ? (_('（') + api.formatBytes(res.bytes) + _('）')) : '') +
									(res.reloaded ? _('，运行中服务已自动热重载。') : _('。')));
							});
						}).catch(function(err) {
							api.showResultModal(_('同步异常'), false, String(err && err.message || err));
						});
					}
				}, _('立即拉取远程配置')),
				E('button', {
					'class': 'btn cbi-button cbi-button-neutral',
					'click': function(ev) {
						ev.preventDefault();
						fileInput.value = '';
						fileInput.click();
					}
				}, _('导入本地 YAML 文件')),
				E('button', {
					'class': 'btn cbi-button cbi-button-neutral',
					'click': function(ev) {
						ev.preventDefault();
						reloadEditorFromDisk(getSelectedProfilePath(), true);
					}
				}, _('读取选中文件到编辑器')),
				E('button', {
					'class': 'btn cbi-button cbi-button-negative',
					'click': function(ev) {
						ev.preventDefault();
						var target = getSelectedProfilePath();
						api.showConfirmModal(
							_('删除配置文件'),
							_('确认永久删除配置文件 ') + target + _(' 吗？若删除当前激活文件，系统将自动回退至 default.yaml。'),
							_('确认删除'),
							function() {
								api.showBusyModal(_('正在删除'), _('正在移除配置文件…'));
								api.deleteProfile(target).then(function(res) {
									if (!res || res.ok === false) {
										api.showResultModal(_('删除失败'), false, (res && res.error) || _('无法删除指定配置文件。'));
										return;
									}
									/* r51 修复：后端只允许删除非激活配置，且不返回 active_profile。
									   原代码在 res.active_profile 缺失时把 active_profile 改写成 default.yaml，
									   又不提交，等于在 /tmp/.uci 里埋了一个"删任意配置就把激活项改掉"的脏改动。 */
									var curActive = uci.get('prism_rs', 'config', 'active_profile') || '/etc/prism-rs/profiles/default.yaml';
									var nextActive = res.active_profile || curActive;
									if (res.active_profile) {
										uci.set('prism_rs', 'config', 'active_profile', res.active_profile);
										commitUci();
									}
									var inputEl = document.getElementById('widget.cbid.prism_rs.config.active_profile');
									if (inputEl)
										inputEl.value = nextActive;
									return reloadEditorFromDisk(nextActive, false).then(function() {
										api.showResultModal(_('已删除配置文件'), true,
											_('文件已移除，当前激活路径为：') + nextActive);
									});
								}).catch(function(err) {
									api.showResultModal(_('删除异常'), false, String(err && err.message || err));
								});
							}
						);
					}
				}, _('删除选中文件'))
			]);
		};

		fileInput.addEventListener('change', function(ev) {
			var file = ev.target.files && ev.target.files[0];
			if (!file)
				return;
			var reader = new FileReader();
			reader.onload = function(loadEv) {
				var content = String((loadEv.target && loadEv.target.result) || '');
				var target = getSelectedProfilePath();
				api.showBusyModal(_('正在导入配置文件'), _('正在上传并写入 ') + target + ' …');
				api.stageAndSaveProfileText(target, content, false).then(function(res) {
					if (!res || res.ok === false) {
						api.showResultModal(_('导入失败'), false, (res && res.error) || _('文件校验或写入未通过。'));
						return;
					}
					if (editorArea)
						editorArea.value = content;
					updateEditorMeta(target, content);
					api.showResultModal(_('本地配置导入成功'), true,
						_('已导入 ') + file.name + _(' 至 ') + target + _('（') + api.formatBytes(new Blob([ content ]).size) + _('）。'));
				}).catch(function(err) {
					api.showResultModal(_('导入异常'), false, String(err && err.message || err));
				});
			};
			reader.readAsText(file);
		});

		editorArea = E('textarea', {
			'class': 'cbi-input-textarea',
			'style': 'width:100%;font-family:monospace;font-size:12px;line-height:1.45;min-height:360px;',
			'rows': '20',
			'spellcheck': 'false',
			'placeholder': _('在此粘贴或编辑标准 YAML 配置内容（包含出站端点、策略组与路由规则段落）…')
		}, ctx.initialText || '');

		editorArea.addEventListener('input', function() {
			updateEditorMeta(getSelectedProfilePath(), editorArea.value);
		});

		if (ctx.initialText != null)
			updateEditorMeta(curPath, ctx.initialText || '');
		else
			dom.content(pathBadgeWrap, [
				api.badge('notice', curPath),
				api.badge('neutral', _('正在读取配置文件…'))
			]);

		var saveEditorAction = function(reloadAfter) {
			var target = getSelectedProfilePath();
			var content = editorArea ? editorArea.value : '';
			if (!content || !content.trim()) {
				api.showResultModal(_('内容为空'), false, _('编辑器内容为空，请先填写或导入有效的 YAML 配置。'));
				return;
			}
			api.showBusyModal(
				reloadAfter ? _('保存并重载服务') : _('保存配置文件'),
				_('正在写入 ') + target + (reloadAfter ? _(' 并热重载运行配置…') : ' …')
			);
			api.savePendingFormToUci(m).then(function() {
				return api.stageAndSaveProfileText(target, content, reloadAfter);
			}).then(function(res) {
				if (!res || res.ok === false) {
					api.showResultModal(_('保存失败'), false, (res && res.error) || _('写入配置文件失败。'));
					return;
				}
				updateEditorMeta(target, content);
				api.showResultModal(
					reloadAfter ? _('已保存并生效') : _('配置文件已保存'),
					true,
					_('已成功写入 ') + target + _('（') + api.formatBytes(new Blob([ content ]).size) + _('）') +
					(reloadAfter ? _('，核心配置已完成同步。') : _('。'))
				);
			}).catch(function(err) {
				api.showResultModal(_('保存异常'), false, String(err && err.message || err));
			});
		};

		var editorSection = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('在线 YAML 配置编辑器')),
			E('div', {
				'style': 'display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px;'
			}, [
				pathBadgeWrap,
				E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:6px;' }, [
					E('button', {
						'class': 'btn cbi-button cbi-button-save',
						'click': function(ev) {
							ev.preventDefault();
							saveEditorAction(false);
						}
					}, _('仅保存文件')),
					E('button', {
						'class': 'btn cbi-button cbi-button-apply',
						'click': function(ev) {
							ev.preventDefault();
							saveEditorAction(true);
						}
					}, _('保存并热重载服务')),
					E('button', {
						'class': 'btn cbi-button cbi-button-neutral',
						'click': function(ev) {
							ev.preventDefault();
							var target = getSelectedProfilePath();
							var content = editorArea ? editorArea.value : '';
							api.showBusyModal(_('正在执行语法校验'), _('正在暂存并调用核心 -t 校验合成配置…'));
							Promise.resolve(content && content.trim()
								? api.stageAndSaveProfileText(target, content, false)
								: null
							).then(function() {
								return api.validateProfile(target);
							}).then(function(res) {
								var ok = !!(res && res.ok);
								var detail = (res && (res.message || res.output || res.error)) || (ok ? _('配置文件语法与覆写合成校验通过。') : _('校验未通过，请检查节点参数或规则格式。'));
								api.showResultModal(
									ok ? _('配置校验通过') : _('配置校验未通过'),
									ok,
									E('pre', {
										'style': 'max-height:240px;overflow:auto;font-size:12px;white-space:pre-wrap;margin:6px 0 0 0;'
									}, detail)
								);
							}).catch(function(err) {
								api.showResultModal(_('校验异常'), false, String(err && err.message || err));
							});
						}
					}, _('校验配置语法 (-t)'))
				])
			]),
			editorArea
		]);

		/* ---- 订阅转换与筛选（sub-web 五项，跟着拉订阅走） ---- */
		var convDefs = [
			{ key: 'prefer_backend',  label: _('后端地址'), ph: 'https://sub.example.com/',  hint: _('订阅转换服务地址；填了才会拼出下面的转换链接。') },
			{ key: 'prefer_remote',   label: _('远程配置'), ph: 'https://example.com/sub/clash', hint: _('要转换/筛选的原始订阅或配置链接，作为 url 参数传给后端。') },
			{ key: 'prefer_include',  label: _('Include 包含'), ph: '香港, 日本, IPLC', hint: _('只保留名字里含这些关键字的节点，逗号分隔；留空表示不限制。') },
			{ key: 'prefer_exclude',  label: _('Exclude 排除'), ph: '剩余流量, 套餐到期, 官网', hint: _('剔除名字里含这些关键字的节点或信息节点，逗号分隔。') },
			{ key: 'prefer_filename', label: _('FileName 文件名'), ph: 'prism', hint: _('后端返回的订阅文件名（下载时显示的配置名）。') }
		];
		var convInputs = {};
		var convGrid = E('div', { 'style': 'display:grid;grid-template-columns:150px 1fr;gap:8px 12px;align-items:center;' });

		convDefs.forEach(function(def) {
			var inp = E('input', {
				'class': 'cbi-input-text',
				'style': 'width:100%;',
				'placeholder': def.ph,
				'value': uci.get('prism_rs', 'config', def.key) || '',
				'keyup': function() { refreshConvPreview(); },
				'change': function() { refreshConvPreview(); }
			});
			convInputs[def.key] = inp;
			convGrid.appendChild(E('label', { 'style': 'font-weight:600;', 'title': def.hint }, def.label));
			convGrid.appendChild(E('div', {}, [ inp, E('div', {
				'style': 'color:#777;font-size:12px;margin-top:2px;'
			}, def.hint) ]));
		});

		var convPreview = E('textarea', {
			'class': 'cbi-input-textarea',
			'style': 'width:100%;font-family:monospace;font-size:12px;min-height:58px;',
			'rows': '2',
			'readonly': 'readonly',
			'placeholder': _('填写后端地址后，这里生成带筛选参数的订阅链接')
		}, '');

		var refreshConvPreview = function() {
			var backend = (convInputs.prefer_backend.value || '').trim().replace(/\/+$/, '');
			var remote = (convInputs.prefer_remote.value || '').trim();
			if (!backend) { convPreview.value = ''; return; }
			var qs = [];
			if (remote) qs.push('url=' + encodeURIComponent(remote));
			qs.push('target=clash');
			var inc = (convInputs.prefer_include.value || '').trim();
			if (inc) qs.push('include=' + encodeURIComponent(inc));
			var exc = (convInputs.prefer_exclude.value || '').trim();
			if (exc) qs.push('exclude=' + encodeURIComponent(exc));
			var fn = (convInputs.prefer_filename.value || '').trim();
			if (fn) qs.push('filename=' + encodeURIComponent(fn));
			convPreview.value = backend + '/sub?' + qs.join('&');
		};
		refreshConvPreview();

		var saveConv = function() {
			convDefs.forEach(function(def) {
				uci.set('prism_rs', 'config', def.key, (convInputs[def.key].value || '').trim());
			});
			commitUci();
			refreshConvPreview();
			api.showResultModal(_('订阅转换参数已保存'), true,
				_('已写入 /etc/config/prism_rs；生成的链接可以直接贴回「远程配置源地址」里拉取。'));
		};

		var convertSection = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('订阅转换与筛选')),
			E('div', { 'class': 'cbi-section-descr' },
				_('对应 sub-web 的五项：后端地址、远程配置、Include 包含、Exclude 排除、FileName 文件名。用于拉订阅时先转换、再只保留想要的节点。')),
			convGrid,
			E('div', { 'style': 'margin-top:10px;' }, [
				E('div', { 'style': 'font-weight:600;margin-bottom:4px;' }, _('生成的转换链接')),
				convPreview
			]),
			E('div', { 'style': 'margin-top:8px;display:flex;gap:8px;flex-wrap:wrap;' }, [
				E('button', {
					'class': 'btn cbi-button cbi-button-save',
					'click': function(ev) { ev.preventDefault(); saveConv(); }
				}, _('保存转换参数')),
				E('button', {
					'class': 'btn cbi-button cbi-button-neutral',
					'click': function(ev) {
						ev.preventDefault();
						if (!convPreview.value) { api.showResultModal(_('还没有链接'), false, _('先填写后端地址。')); return; }
						var done = function() { api.showResultModal(_('已复制'), true, convPreview.value); };
						if (navigator.clipboard && navigator.clipboard.writeText)
							navigator.clipboard.writeText(convPreview.value).then(done);
						else { convPreview.select(); document.execCommand('copy'); done(); }
					}
				}, _('复制链接'))
			])
		]);


		if (ctx.initialText == null) {
			var initialEditorValue = editorArea.value;
			api.loadProfileText(curPath).then(function(loaded) {
				var txt = (loaded && loaded.content) || '';
				if (editorArea.value === initialEditorValue) {
					editorArea.value = txt;
					updateEditorMeta(curPath, txt);
				}
			}).catch(function(err) {
				dom.content(pathBadgeWrap, [
					api.badge('notice', curPath),
					api.badge('danger', _('读取配置文件失败'))
				]);
			});
		}

		return m.render().then(function(formEl) {
			return E('div', {}, [ formEl, convertSection, editorSection ]);
		});
	}
});
