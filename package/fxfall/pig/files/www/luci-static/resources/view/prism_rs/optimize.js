'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require prism_rs.api as api';
'require rpc';

var callSpeedtestRun = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_run', params: [ 'sub' ] });
var callSpeedtestResults = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_results', params: [ 'sub' ] });
var callSpeedtestRemark = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_remark', params: [ 'sub', 'enabled', 'val', 'unit' ] });
var callSpeedtestClear = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_clear', params: [ 'sub' ] });
var callSpeedtestPause = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_pause', params: [ 'sub', 'paused' ] });
var callSpeedtestCron = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_cron' });
var callSpeedtestGroup = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_group', params: [ 'sub', 'name', 'type', 'n', 'k', 'nodes', 'types', 'prefer' ] });
var callSpeedtestPullLite = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_pull_lite', params: [ 'sub' ] });
var callSpeedtestUpload = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_upload', params: [ 'sub', 'data' ] });
var callTplList = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_tpl_list' });
var callTplSave = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_tpl_save', params: [ 'name', 'data' ] });
var callTplDelete = rpc.declare({ object: 'luci.prism_rs', method: 'speedtest_tpl_delete', params: [ 'name' ] });

var TPL_CACHE = [];

/*
 * uci.save() 只写暂存区，必须 apply（内部 commit）才真正落盘。
 */
var commitUci = function() {
	return uci.save().then(function() { return uci.apply(); });
};

return view.extend({
	load: function() {
		return Promise.all([
			uci.load('prism_rs'),
			callTplList().catch(function() { return { templates: [] }; })
		]).then(function(res) {
			TPL_CACHE = (res[1] && Array.isArray(res[1].templates)) ? res[1].templates : [];
			return {};
		});
	},

	render: function(ctx) {
		ctx = ctx || {};
		/* ---- 优选规则：测速设置 ---- */
		var stEnabled = E('input', { 'type': 'checkbox' });
		stEnabled.checked = (uci.get('prism_rs', 'speedtest', 'speedtest_enabled') === '1');

		var mkInput = function(type, val, attrs) {
			return E('input', Object.assign({
				'class': 'cbi-input-text',
				'style': 'width:92px;',
				'type': type,
				'value': val
			}, attrs || {}));
		};

		var stInterval = mkInput('number', uci.get('prism_rs', 'speedtest', 'speedtest_interval_h') || '12', { 'min': '1', 'max': '168' });
		var stTimeout = mkInput('number', uci.get('prism_rs', 'speedtest', 'speedtest_timeout') || '8', { 'min': '3', 'max': '30' });

		/* 精选排序键文案（模板与精选共用） */
		var PICK_TXT = {
			latency: _('延迟最低'),
			speed: _('速度最快'),
			loss: _('丢包最少'),
			jitter: _('抖动最低'),
			score: _('综合速度')
		};

		/* ---- 精选模板：下拉框 + ➕ 新建浮窗 ---- */
		var tplNoteEls = {};
		var tplOf = function(slug) {
			if (!slug) return null;
			for (var i = 0; i < TPL_CACHE.length; i++)
				if (TPL_CACHE[i].slug === slug) return TPL_CACHE[i];
			return null;
		};
		var tplSel = E('select', { 'class': 'cbi-input-select', 'style': 'min-width:156px;max-width:240px;' });
		var tplHintA = E('div', {}, '');
		var tplHintB = E('div', { 'style': 'margin-top:2px;' }, '');
		var tplHint = E('div', { 'style': 'color:#777;font-size:12px;margin-top:6px;line-height:1.5;' }, [ tplHintA, tplHintB ]);

		var syncTplHint = function() {
			var t = tplOf(tplSel.value);
			tplHintA.textContent = t
				? (_('开启后按间隔跑一遍所有启用的订阅，并按模板「') + t.name + _('」把精选结果自动生成为策略组（组名「⚡测速优选-<类型>」，模板里勾了几个类型就生成几个）。'))
				: _('开启后按间隔跑一遍所有启用的订阅，按各订阅页自己的参数测速；选了精选模板则整轮按模板跑，并自动生成为策略组。');
			tplHintB.textContent = t
				? (_('模板内容：') + (t.mode === 'both' ? _('上传 + 下载') : (t.mode === 'upload' ? _('仅上传') : _('仅下载'))) +
					_(' · 精选 ') + (t.pick_n || '0') + _(' 个 · ') + (PICK_TXT[t.pick_key] || t.pick_key) +
					_(' · 下载占比 ') + (t.ratio || 70) + '%' +
					(t.group_types ? (_(' · 组 ') + String(t.group_types).split(',').join('+') +
						_(' · 优先 ') + (t.group_prefer || 'url-test')) : ''))
				: '';
			Object.keys(tplNoteEls).forEach(function(k) {
				tplNoteEls[k].textContent = t
					? (_('模板「') + t.name + _('」已接管自动测速：模式 / 预算 / 上限 / 保底 / 筛选锁成模板值（取消模板恢复你原来那份）。「精选节点数 / 排序键」不受模板限制，手动精选按你填的来；自动测速按模板「') + (t.pick_n || '0') + _(' 个 · ') + (PICK_TXT[t.pick_key] || t.pick_key) + _('」'))
					: '';
			});
			applyTplSync();
			Object.keys(labelRefreshers || {}).forEach(function(k) {
				try { labelRefreshers[k](); } catch (e) {}
			});
		};

		/* 模板与订阅参数联动：选了模板就把这些输入框锁成模板值（灰掉），
		 * 取消模板再还原成订阅自己保存的值 —— 免得界面上写的和实际跑的不是一回事。 */
		function applyTplSync() {
			if (!subRules) return;
			var t = tplOf(tplSel.value);
			Object.keys(subRules).forEach(function(key) {
				var r = subRules[key], bk = tplBase[key] || {};
				var lock = function(el, val, isCheck) {
					if (!el) return;
					el.disabled = true;
					el.style.opacity = '.45';
					if (isCheck) el.checked = !!val;
					else if (val !== undefined && val !== null && String(val) !== '') el.value = val;
				};
				var unlock = function(el) {
					if (!el) return;
					el.disabled = false;
					el.style.opacity = '';
				};
				if (t) {
					lock(r.mode, t.mode); lock(r.ratio, t.ratio);
					lock(r.budgetVal, t.budget_val); lock(r.budgetUnit, t.budget_unit);
					lock(r.capVal, t.cap_val); lock(r.capUnit, t.cap_unit);
					lock(r.min, t.min_kb);
					lock(r.auto, String(t.budget_auto) === '1', true);
					/* 精选节点数 / 排序键不锁：模板只管自动测速那一轮，手动精选按你自己填的来 */
					unlock(r.pickN); unlock(r.pickKey);
					lock(r.fInc, t.inc || ''); lock(r.fExc, t.exc || '');
					if (r.ratioGroup) r.ratioGroup.style.display = (t.mode === 'both') ? '' : 'none';
					if (r.pickHint) r.pickHint.textContent = _('（手动精选按这里；自动测速按模板「') + (t.pick_n || '0') + _(' 个 · ') + (PICK_TXT[t.pick_key] || t.pick_key) + _('」）');
				} else {
					[ r.mode, r.ratio, r.budgetVal, r.budgetUnit, r.capVal, r.capUnit, r.min, r.auto, r.pickN, r.pickKey, r.fInc, r.fExc ].forEach(unlock);
					if (bk.mode !== undefined) r.mode.value = bk.mode;
					if (bk.ratio !== undefined) r.ratio.value = bk.ratio;
					if (bk.budgetVal !== undefined) r.budgetVal.value = bk.budgetVal;
					if (bk.budgetUnit !== undefined) r.budgetUnit.value = bk.budgetUnit;
					if (bk.capVal !== undefined) r.capVal.value = bk.capVal;
					if (bk.capUnit !== undefined) r.capUnit.value = bk.capUnit;
					if (bk.min !== undefined) r.min.value = bk.min;
					if (bk.pickN !== undefined) r.pickN.value = bk.pickN;
					if (bk.pickKey !== undefined) r.pickKey.value = bk.pickKey;
					if (bk.fInc !== undefined) r.fInc.value = bk.fInc;
					if (bk.fExc !== undefined) r.fExc.value = bk.fExc;
					r.auto.checked = !!bk.auto;
					if (r.ratioGroup) r.ratioGroup.style.display = (r.mode.value === 'both') ? '' : 'none';
					if (r.pickHint) r.pickHint.textContent = '';
				}
				/* 「总预算自动」勾上时预算框本来就是灰的；模板锁定时保持灰 */
				var autoOn = !!r.auto.checked;
				var grey = !!t || autoOn;
				r.budgetVal.disabled = grey;
				r.budgetUnit.disabled = grey;
				r.budgetVal.style.opacity = grey ? '.45' : '';
				r.budgetUnit.style.opacity = grey ? '.45' : '';
			});
		}

		var fillTplSel = function(keep) {
			var cur = (typeof keep === 'string') ? keep : (uci.get('prism_rs', 'speedtest', 'speedtest_template') || '');
			dom.content(tplSel, [ E('option', { 'value': '' }, _('不使用模板')) ].concat(
				TPL_CACHE.map(function(t) { return E('option', { 'value': t.slug }, t.name); })));
			tplSel.value = cur;
			if (tplSel.value !== cur) tplSel.value = '';
			syncTplHint();
		};
		tplSel.addEventListener('change', function() { syncTplHint(); });

		var openTplModal = function(editMode) {
			var editing = (editMode === true) && !!tplOf(tplSel.value);
			var cur = editing ? tplOf(tplSel.value) : null;
			var mName = E('input', {
				'class': 'cbi-input-text',
				'style': 'width:100%;' + (editing ? 'background:#f2f2f2;color:#555;' : ''),
				'value': cur ? cur.name : '',
				'placeholder': _('例如：前 5 个最快')
			});
			if (editing) {
				mName.readOnly = true;
				mName.title = _('修改时不能改名；要另存为新模板请点 ➕');
			}
			var mMode = E('select', { 'class': 'cbi-input-select' }, [
				E('option', { 'value': 'download' }, _('仅下载')),
				E('option', { 'value': 'upload' }, _('仅上传')),
				E('option', { 'value': 'both' }, _('上传 + 下载'))
			]);
			mMode.value = (cur && cur.mode) || 'both';
			var mRatio = mkInput('number', (cur && cur.ratio) || '70', { 'min': '1', 'max': '99', 'style': 'width:64px;' });
			var mRatioHint = E('span', { 'style': 'color:#777;font-size:12px;white-space:nowrap;' }, '');
			var mBudgetVal = mkInput('number', (cur && cur.budget_val) || '20', { 'min': '0', 'style': 'width:72px;' });
			var mBudgetUnit = unitSel((cur && cur.budget_unit) || 'mb');
			var mCapVal = mkInput('number', (cur && cur.cap_val) || '8', { 'min': '0', 'style': 'width:72px;' });
			var mCapUnit = unitSel((cur && cur.cap_unit) || 'mb');
			var mMinKb = mkInput('number', (cur && cur.min_kb) || '256', { 'min': '64', 'max': '4096', 'style': 'width:70px;' });
			var mAuto = E('input', { 'type': 'checkbox' });
			mAuto.checked = !!(cur && cur.budget_auto === '1');
			var mInc = mkInput('text', (cur && cur.inc) || '', { 'style': 'width:100%;' });
			var mExc = mkInput('text', (cur && cur.exc) || uci.get('prism_rs', 'speedtest', 'speedtest_template_exc') ||
				'剩余流量,套餐,到期,过期,官网,公告,订阅,客服,重置,邀请,群组,节点异常,有效期', { 'style': 'width:100%;' });
			var mPickN = mkInput('number', (cur && cur.pick_n) || '5', { 'min': '1', 'max': '50', 'style': 'width:66px;' });
			var mPickKey = E('select', { 'class': 'cbi-input-select', 'style': 'width:118px;' }, [
				E('option', { 'value': 'speed' }, _('速度最快')),
				E('option', { 'value': 'score' }, _('综合速度')),
				E('option', { 'value': 'latency' }, _('延迟最低')),
				E('option', { 'value': 'loss' }, _('丢包最少')),
				E('option', { 'value': 'jitter' }, _('抖动最低'))
			]);
			mPickKey.value = (cur && cur.pick_key) || 'speed';

			/* 模板里的「生成策略组」：三个类型可多选，url-test 默认勾，另加优先使用下拉 */
			var mTplTypes = splitKinds(cur && cur.group_types);
			if (!mTplTypes.length) mTplTypes = [ 'url-test' ];
			var mKindCbs = {};
			var mKindCells = GROUP_KINDS.map(function(k) {
				var cb = E('input', { 'type': 'checkbox' });
				cb.checked = (mTplTypes.indexOf(k) >= 0);
				mKindCbs[k] = cb;
				return E('label', { 'style': 'display:flex;align-items:center;gap:4px;font-weight:600;white-space:nowrap;cursor:pointer;' }, [ cb, k ]);
			});
			var mPrefer = E('select', { 'class': 'cbi-input-select', 'style': 'width:118px;' }, GROUP_KINDS.map(function(k) {
				return E('option', { 'value': k }, k);
			}));
			mPrefer.value = (cur && GROUP_KINDS.indexOf(cur.group_prefer) >= 0) ? cur.group_prefer : 'url-test';

			var syncRatio = function() {
				var both = (mMode.value === 'both');
				mRatio.disabled = !both;
				mRatio.style.opacity = both ? '' : '.45';
				var d = parseInt(mRatio.value, 10);
				if (isNaN(d)) d = 70;
				mRatioHint.textContent = both ? (_('上传 ') + (100 - Math.min(99, Math.max(1, d))) + '%') : _('仅上传/仅下载时不拆比例');
			};
			mMode.addEventListener('change', syncRatio);
			mRatio.addEventListener('input', syncRatio);
			syncRatio();

			var syncAuto = function() {
				mBudgetVal.disabled = !!mAuto.checked;
				mBudgetUnit.disabled = !!mAuto.checked;
				mBudgetVal.style.opacity = mAuto.checked ? '.45' : '';
			};
			mAuto.addEventListener('change', syncAuto);
			syncAuto();

			var mRow = function(label, children, note, span) {
				return E('div', { 'style': 'display:flex;flex-direction:column;gap:4px;' + (span ? 'grid-column:1 / -1;' : '') }, [
					E('div', { 'style': 'display:flex;align-items:center;gap:6px;white-space:nowrap;flex-wrap:wrap;' }, [
						E('span', { 'style': 'font-weight:600;' }, label)
					].concat(children)),
					note ? E('span', { 'style': 'color:#777;font-size:12px;line-height:1.45;' }, note) : ''
				]);
			};

			var saveBtn = E('button', { 'class': 'btn cbi-button cbi-button-save' }, _('保存模板'));
			var cancelBtn = E('button', { 'class': 'btn cbi-button cbi-button-reset' }, _('取消'));

			var panel = E('div', { 'style': 'background:#fff;border-radius:8px;box-shadow:0 8px 30px rgba(0,0,0,.28);width:660px;max-width:100%;padding:16px 18px;text-align:left;' }, [
				E('h4', { 'style': 'margin:0 0 4px;font-size:15px;' }, editing ? _('修改精选模板') : _('新建精选模板')),
				E('div', { 'style': 'color:#777;font-size:12px;margin-bottom:12px;' },
					editing
						? (_('直接覆盖 /etc/prism-rs/picktemplates/') + cur.slug + _('.tpl；改完点保存即可，模板名不能改（要另存请点 ➕ 新建）。'))
						: _('保存后写到 /etc/prism-rs/picktemplates/<名字>.tpl，之后就能在「模板选择」里选它。')),
				E('div', { 'style': 'display:grid;grid-template-columns:1fr 1fr;gap:10px 16px;' }, [
					mRow(_('模板名'), [ mName ], editing ? _('修改模板时名字锁定，覆盖原名；要新建请用 ➕') : _('同一名字再保存就是覆盖'), true),
					mRow(_('模式'), [ mMode ], _('模板控制测速模式，覆盖各订阅自己的设置')),
					mRow(_('下载占比'), [ mRatio, E('span', {}, '%'), mRatioHint ], _('只在「上传 + 下载」模式下生效')),
					mRow(_('每轮总预算'), [ mBudgetVal, mBudgetUnit ], _('整轮测速的总流量')),
					mRow(_('单节点上限'), [ mCapVal, mCapUnit ], _('单个节点最多测多少')),
					mRow(_('单节点保底'), [ mMinKb, E('span', {}, 'KB') ], _('预算摊薄时的最小值')),
					mRow(_('总预算自动'), [ mAuto, E('span', { 'style': 'color:#777;font-size:12px;' }, _('= 节点数 × 单节点上限')) ], ''),
					mRow(_('精选节点数'), [ mPickN, E('span', {}, _('个')), E('span', { 'style': 'font-weight:600;' }, _('再按')), mPickKey ], _('先按下载速率取前 N，再按这个指标排优先顺序')),
					mRow(_('生成策略组'), mKindCells.concat([
						E('span', { 'style': 'font-weight:600;white-space:nowrap;margin-left:6px;' }, _('优先使用')), mPrefer
					]), _('勾选哪个就生成哪个组（⚡测速优选-<类型>），url-test 默认勾选；「优先使用」那个一定生成，并排在「🚀节点选择」第一位'), true),
					mRow(_('包含'), [ mInc ], _('留空 = 不限，多个关键词用空格或逗号分开'), true),
					mRow(_('排除'), [ mExc ], _('名字命中就剔除，优先于包含'), true)
				]),
				E('div', { 'style': 'display:flex;gap:8px;justify-content:flex-end;margin-top:16px;' }, [ cancelBtn, saveBtn ])
			]);

			var box = E('div', {
				'style': 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:1200;background:rgba(0,0,0,.45);display:flex;align-items:flex-start;justify-content:center;padding:44px 14px;overflow:auto;'
			}, [ panel ]);
			var closeModal = function() { if (box.parentNode) box.parentNode.removeChild(box); };
			box.addEventListener('click', function(ev) { if (ev.target === box) closeModal(); });
			cancelBtn.addEventListener('click', function(ev) { ev.preventDefault(); closeModal(); });

			saveBtn.addEventListener('click', function(ev) {
				ev.preventDefault();
				var nm = editing ? cur.slug : (mName.value || '').trim();
				if (!nm) { api.showResultModal(_('模板名不能为空'), false, _('先给模板起个名字，例如「前 5 个最快」。')); return; }
				var lines = [
					'mode=' + (mMode.value || 'both'),
					'ratio=' + (mRatio.value || '70'),
					'budget_val=' + (mBudgetVal.value || '20'),
					'budget_unit=' + (mBudgetUnit.value || 'mb'),
					'budget_auto=' + (mAuto.checked ? '1' : '0'),
					'cap_val=' + (mCapVal.value || '8'),
					'cap_unit=' + (mCapUnit.value || 'mb'),
					'min_kb=' + (mMinKb.value || '256'),
					'inc=' + (mInc.value || '').trim(),
					'exc=' + (mExc.value || '').trim(),
					'pick_n=' + (mPickN.value || '5'),
					'pick_key=' + (mPickKey.value || 'speed'),
					'group_types=' + GROUP_KINDS.filter(function(k) { return mKindCbs[k] && mKindCbs[k].checked; }).join(','),
					'group_prefer=' + (mPrefer.value || 'url-test')
				];
				saveBtn.disabled = true; saveBtn.textContent = _('保存中…');
				callTplSave(nm, lines.join('\n')).then(function(r) {
					saveBtn.disabled = false; saveBtn.textContent = _('保存模板');
					if (!r || !r.ok) {
						api.showResultModal(_('模板没存上'), false, (r && r.error) || _('未知错误'));
						return;
					}
					uci.set('prism_rs', 'speedtest', 'speedtest_template', r.slug);
					commitUci();
					closeModal();
					callTplList().then(function(rr) {
						TPL_CACHE = (rr && Array.isArray(rr.templates)) ? rr.templates : TPL_CACHE;
						fillTplSel(r.slug);
					}).catch(function() { fillTplSel(r.slug); });
					api.showResultModal(editing ? _('模板已更新') : _('模板已保存'), true,
						(editing ? _('已覆盖 /etc/prism-rs/picktemplates/') : _('已生成 /etc/prism-rs/picktemplates/')) + r.slug +
						_('.tpl 并选中它。点「保存测速设置」把选择落到 uci，之后定时任务就按这个模板测速并自动生成策略组。'));
				}).catch(function(e) {
					saveBtn.disabled = false; saveBtn.textContent = _('保存模板');
					api.showResultModal(_('模板没存上'), false, String(e));
				});
			});

			document.body.appendChild(box);
		};

		var addTplBtn = E('button', {
			'class': 'btn cbi-button cbi-button-add',
			'style': 'padding:0 9px;line-height:24px;font-weight:600;',
			'title': _('新建精选模板'),
			'click': function(ev) { ev.preventDefault(); openTplModal(false); }
		}, '＋');

		var editTplBtn = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'style': 'padding:0 9px;line-height:24px;font-weight:600;',
			'title': _('修改当前模板'),
			'click': function(ev) {
				ev.preventDefault();
				if (!tplSel.value || !tplOf(tplSel.value)) {
					api.showResultModal(_('先选一份模板'), false, _('「模板选择」里选好模板后，✎ 就能直接改它。'));
					return;
				}
				openTplModal(true);
			}
		}, '✎');

		/* 删除当前模板：删 /etc/prism-rs/picktemplates/<slug>.tpl。
		 * 删的正是当前生效的那份时，自动切回「不使用模板」并把 uci 里的选择清空，
		 * 否则 uci 会指向一个不存在的模板（页面上看着像"选了但没生效"）。 */
		var doTplDelete = function(t) {
			api.showConfirmModal(_('删除精选模板'),
				_('确定删除模板「') + t.name + _('」？文件 /etc/prism-rs/picktemplates/') + t.slug +
				_('.tpl 会被删掉，已经生成的策略组不受影响。'),
				_('删除'), function() {
					callTplDelete(t.slug).then(function(r) {
						if (!r || r.ok !== true) {
							api.showResultModal(_('模板没删掉'), false, (r && r.error) || _('未知错误'));
							return;
						}
						TPL_CACHE = TPL_CACHE.filter(function(x) { return x.slug !== t.slug; });
						var wasActive = (tplSel.value === t.slug);
						fillTplSel();
						if (wasActive) {
							tplSel.value = '';
							uci.set('prism_rs', 'speedtest', 'speedtest_template', '');
						}
						syncTplBtns();
						syncTplHint();
						applyTplSync();
						api.showResultModal(_('模板已删除'), true, wasActive
							? _('它原来是当前选中的模板，已切回「不使用模板」。点底部「保存」把这次选择落盘。')
							: _('已从「模板选择」里移除。'));
					}).catch(function(e) {
						api.showResultModal(_('模板没删掉'), false, String(e));
					});
				});
		};

		var delTplBtn = E('button', {
			'class': 'btn cbi-button cbi-button-remove',
			'style': 'padding:0 9px;line-height:24px;font-weight:600;',
			'title': _('删除当前模板'),
			'click': function(ev) {
				ev.preventDefault();
				if (!tplSel.value || !tplOf(tplSel.value)) {
					api.showResultModal(_('先选一份模板'), false, _('「模板选择」里选好模板后，🗑 才能删它。'));
					return;
				}
				doTplDelete(tplOf(tplSel.value));
			}
		}, '🗑');

		var syncTplBtns = function() {
			var has = !!(tplSel.value && tplOf(tplSel.value));
			[ editTplBtn, delTplBtn ].forEach(function(b) {
				b.disabled = !has;
				b.style.opacity = has ? '' : '.4';
				b.style.cursor = has ? 'pointer' : 'not-allowed';
			});
		};

		fillTplSel();
		syncTplBtns();
		tplSel.addEventListener('change', syncTplBtns);


		/* 多地址列表（每行一个地址，可增删） */
		var mkUrlList = function(key, fallback) {
			var wrap = E('div', {});
			var rows = [];
			var addRow = function(val) {
				var inp = E('input', {
					'class': 'cbi-input-text',
					'style': 'width:100%;',
					'placeholder': fallback,
					'value': val || ''
				});
				var row = E('div', { 'style': 'display:flex;gap:6px;align-items:center;margin-bottom:4px;' }, [
					inp,
					E('button', {
						'class': 'btn cbi-button cbi-button-remove',
						'style': 'padding:0 8px;',
						'title': _('删除这一项'),
						'click': function(ev) {
							ev.preventDefault();
							var i = rows.indexOf(row);
							if (i >= 0) rows.splice(i, 1);
							row.parentNode && row.parentNode.removeChild(row);
						}
					}, '×')
				]);
				rows.push(row);
				wrap.insertBefore(row, addBtn);
				return inp;
			};
			var addBtn = E('button', {
				'class': 'btn cbi-button cbi-button-add',
				'click': function(ev) { ev.preventDefault(); addRow(''); }
			}, _('+ 添加一个地址'));
			wrap.appendChild(addBtn);

			var raw = uci.get('prism_rs', 'speedtest', key);
			var vals = [];
			if (Array.isArray(raw)) vals = raw.slice();
			else if (typeof raw === 'string' && raw.length) vals = raw.split('\n');
			if (!vals.length) vals = [ fallback ];
			vals.forEach(function(v) { addRow(v); });

			return {
				wrap: wrap,
				values: function() {
					return rows.map(function(r) { return (r.firstChild.value || '').trim(); })
						.filter(function(v) { return v.length > 0; });
				}
			};
		};

		var dlList = mkUrlList('speedtest_url', 'https://speed.cloudflare.com/__down?bytes=');
		var ulList = mkUrlList('speedtest_upload_url', 'https://speed.cloudflare.com/__up');
		var latList = mkUrlList('speedtest_latency_url', 'http://google.com/generate_204');

		var listCell = function(lst) {
			return E('div', { 'style': 'max-width:620px;' }, [ lst.wrap ]);
		};

		/* 组健康检查地址：订阅里的 url-test / fallback 组默认用 cp.cloudflare.com，
		 * 走 CF anycast 边缘对节点几乎没有区分度，国内直连也能通，容易把半死节点判健康。
		 * 开启后只在运行时改写 /var/run/prism-rs/config.yaml，不动订阅原文。 */
		var grpCb = E('input', { 'type': 'checkbox' });
		var grpRaw = uci.get('prism_rs', 'speedtest', 'group_probe_rewrite');
		grpCb.checked = (grpRaw === undefined || grpRaw === null)
			? true : (String(grpRaw) === '1');
		var grpUrl = mkInput('text', uci.get('prism_rs', 'speedtest', 'group_probe_url') || '',
			{ 'style': 'width:100%;', 'placeholder': 'http://google.com/generate_204' });
		var grpCell = E('div', { 'style': 'max-width:620px;' }, [
			E('label', { 'style': 'display:flex;align-items:center;gap:6px;font-weight:600;cursor:pointer;margin-bottom:6px;' },
				[ grpCb, _('改写订阅自带的探测地址') ]),
			grpUrl,
			E('div', { 'style': 'color:#777;font-size:12px;line-height:1.5;margin-top:4px;' },
				_('只作用于策略组（url-test / fallback）的探测地址，不改订阅原文，订阅自动更新也不会被覆盖。留空就跟随上面的「延迟探测地址」。')) 
		]);

		/* 自动跟进 lite：主路由 lite 每小时把测速结果推到 /etc/prism-rs/speedtest/。
		 * 勾了「定时自动测试」时优先用它：只按新结果重排策略组，旁路由不自己测；
		 * 只有 lite 超过 2 小时没推送（判断为下线）才由旁路由按定时间隔自己测速。 */
		var liteCb = E('input', { 'type': 'checkbox' });
		var flDef = uci.get('prism_rs', 'speedtest', 'follow_lite');
		liteCb.checked = (flDef === undefined) || flDef === null || String(flDef) === '1';
		var liteHost = mkInput('text', uci.get('prism_rs', 'speedtest', 'lite_host') || '',
			{ 'style': 'width:150px;', 'placeholder': '如 192.168.1.1' });
		var liteWin = mkInput('number', uci.get('prism_rs', 'speedtest', 'lite_window_h') || '2',
			{ 'min': '1', 'max': '168', 'style': 'width:64px;' });
		var resultRefreshers = {};
		var litePullBtn = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'style': 'padding:1px 10px;font-size:12px;',
			'click': function(ev) {
				ev.preventDefault();
				litePullBtn.disabled = true;
				litePullBtn.textContent = _('拉取中…');
				saveSpeedtest().then(function() {
					return callSpeedtestPullLite('');
				}).then(function(r) {
					litePullBtn.disabled = false;
					litePullBtn.textContent = _('主动拉取');
					if (!(r && r.ok)) {
						api.showResultModal(_('拉取失败'), false, (r && r.error) || _('未知错误'));
						return;
					}
					Object.keys(resultRefreshers).forEach(function(k) { resultRefreshers[k](); });
					var msg = _('已从 lite 拉取 ') + (r.pulled || 0) + _(' 份测速结果');
					if (r.changed === 0) msg += _('（本机已是最新）');
					else msg += _('，更新 ') + (r.changed || 0) + _(' 份');
					if (r.reapplied) msg += _('；已按新结果重排策略组');
					else if (r.reapply_error) msg += _('；策略组重排失败：') + r.reapply_error;
					else if (String(uci.get('prism_rs', 'speedtest', 'follow_lite')) === '0' ||
						String(uci.get('prism_rs', 'speedtest', 'speedtest_enabled')) !== '1')
						msg += _('（未开启自动跟进 + 定时自动测试，本次只拉取结果，不重排策略组）');
					api.showResultModal(_('主动拉取完成'), true, msg);
				}).catch(function(err) {
					litePullBtn.disabled = false;
					litePullBtn.textContent = _('主动拉取');
					api.showResultModal(_('拉取异常'), false, String(err && err.message || err));
				});
			}
		}, _('主动拉取'));
		var liteRow = E('div', { 'style': 'display:flex;align-items:center;gap:12px;flex-wrap:wrap;row-gap:6px;margin-bottom:6px;' }, [
			E('label', { 'style': 'display:flex;align-items:center;gap:6px;font-weight:600;white-space:nowrap;cursor:pointer;' },
				[ liteCb, _('自动跟进 lite（用 lite 探针的测速结果）') ]),
			E('span', { 'style': 'font-weight:600;white-space:nowrap;' }, _('lite 地址')),
			liteHost,
			E('span', { 'style': 'font-weight:600;white-space:nowrap;' }, _('超时（小时）')),
			liteWin,
			litePullBtn
		]);
		var liteHintRow = E('div', { 'style': 'display:flex;align-items:flex-start;gap:8px;margin-bottom:10px;' }, [
			E('span', { 'style': 'color:#777;font-size:12px;line-height:1.5;max-width:900px;' },
				_('lite 装在哪台都行（主路由、别的路由器、小主机都可以），它测完会通过 HTTP 自动把结果推到本机 /etc/prism-rs/speedtest/（旁路由的 /cgi-bin/prism-lite-push 负责接收）；也可以点「主动拉取」，让旁路由立刻从 lite 的 /cgi-bin/prism-lite-results 拉取最新已完成结果。开启「自动跟进 lite」后，旁路由每小时第 5 分钟还会自动定时主动拉取一次（不依赖 lite 推送）。上面填 lite 的地址用于探活和主动拉取；「超时（小时）」是多久没推送算下线，默认 2 小时。'))
		]);
		var liteFlowRow = E('div', { 'style': 'display:flex;align-items:flex-start;gap:8px;margin-bottom:10px;' }, [
			E('span', { 'style': 'color:#777;font-size:12px;line-height:1.5;max-width:900px;' },
				_('和「定时自动测试」配合：lite 有推送就只按它推来的结果重排策略组（旁路由不测速、不耗流量）；lite 超过上面设置的小时数没推送（下线，或填了地址探不到）才轮到旁路由按下面的间隔自己测速。lite 没装或没开定时，就按普通定时自动测试跑。'))
		]);

		/* 第一行：定时自动测试 + 间隔 + 单请求超时 + 模板选择 + ➕ */
		var stRow = E('div', { 'style': 'display:flex;align-items:center;gap:14px;flex-wrap:wrap;row-gap:8px;margin-top:6px;' }, [
			E('label', { 'style': 'display:flex;align-items:center;gap:6px;font-weight:600;white-space:nowrap;cursor:pointer;' }, [ stEnabled, _('定时自动测试') ]),
			E('span', { 'style': 'font-weight:600;white-space:nowrap;' }, _('间隔（小时）')), stInterval,
			E('span', { 'style': 'font-weight:600;white-space:nowrap;' }, _('单请求超时（秒）')), stTimeout,
			E('span', { 'style': 'font-weight:600;white-space:nowrap;' }, _('模板选择')), tplSel, addTplBtn, editTplBtn, delTplBtn
		]);

		var stGrid = E('div', { 'style': 'display:grid;grid-template-columns:150px 1fr;gap:8px 12px;align-items:start;margin-top:12px;' }, [
			E('label', { 'style': 'font-weight:600;' }, _('下载测速地址')), listCell(dlList),
			E('label', { 'style': 'font-weight:600;' }, _('上传测速地址')), listCell(ulList),
			E('label', { 'style': 'font-weight:600;' }, _('延迟探测地址')), listCell(latList),
			E('label', { 'style': 'font-weight:600;padding-top:2px;' }, _('组健康检查地址')), grpCell
		]);

		var unitSel = function(cur) {
			var el = E('select', { 'class': 'cbi-input-select', 'style': 'width:58px;' }, [
				E('option', { 'value': 'kb' }, 'KB'),
				E('option', { 'value': 'mb' }, 'MB'),
				E('option', { 'value': 'gb' }, 'GB')
			]);
			el.value = cur;
			return el;
		};

		/* 延迟预筛：先并发测全部节点延迟，只给靠前的节点跑下载 */
		var preCb = E('input', { 'type': 'checkbox' });
		preCb.checked = (uci.get('prism_rs', 'speedtest', 'prescreen') === '1');
		var preMult = E('input', { 'class': 'cbi-input-text', 'type': 'number', 'min': '1', 'max': '10',
			'style': 'width:70px;', 'value': uci.get('prism_rs', 'speedtest', 'prescreen_mult') || '2' });
		var preMin = E('input', { 'class': 'cbi-input-text', 'type': 'number', 'min': '1',
			'style': 'width:70px;', 'value': uci.get('prism_rs', 'speedtest', 'prescreen_min') || '8' });

		stGrid.appendChild(E('label', { 'style': 'font-weight:600;' }, _('延迟预筛')));
		stGrid.appendChild(E('div', {}, [
			E('label', { 'style': 'display:flex;align-items:center;gap:6px;font-weight:600;white-space:nowrap;cursor:pointer;' },
				[ preCb, _('启用预筛') ]),
			E('div', { 'style': 'display:flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap;' }, [
				E('span', {}, _('只测延迟前')), preMult, E('span', {}, _('× 精选数 的节点')),
				E('span', { 'style': 'color:#888;' }, _('（节点数 ≥')),
				preMin, E('span', { 'style': 'color:#888;' }, _('才启用）'))
			]),
			E('div', { 'style': 'color:#777;font-size:12px;margin-top:4px;line-height:1.45;' },
				_('先用核心并发测一遍所有节点的延迟（204 请求，几乎不耗流量），只有延迟靠前的节点才进下载/上传阶段，其余只记延迟、不切节点不烧流量。精选数没设就没法预筛。'))
		]));

		/* 低速中断：测某个节点时实时盯速度，连续 N 秒低于阈值就记录速度并跳过该节点 */
		var skipCb = E('input', { 'type': 'checkbox' });
		skipCb.checked = (uci.get('prism_rs', 'speedtest', 'skip_enabled') === '1');
		var skipVal = E('input', {
			'class': 'cbi-input-text', 'type': 'number', 'min': '1', 'style': 'width:84px;'
		});
		skipVal.value = String(uci.get('prism_rs', 'speedtest', 'skip_val') || '100');
		var skipUnit = E('select', { 'class': 'cbi-input-select', 'style': 'width:62px;' }, [
			E('option', { 'value': 'kb' }, 'KB/s'),
			E('option', { 'value': 'mb' }, 'MB/s')
		]);
		skipUnit.value = uci.get('prism_rs', 'speedtest', 'skip_unit') || 'kb';
		var skipSec = E('input', {
			'class': 'cbi-input-text', 'type': 'number', 'min': '1', 'style': 'width:64px;'
		});
		skipSec.value = String(uci.get('prism_rs', 'speedtest', 'skip_sec') || '5');

		stGrid.appendChild(E('label', { 'style': 'font-weight:600;' }, _('低速中断（实时）')));
		stGrid.appendChild(E('div', {}, [
			E('label', { 'style': 'display:flex;align-items:center;gap:6px;font-weight:600;white-space:nowrap;cursor:pointer;' },
				[ skipCb, _('启用低速中断') ]),
			E('div', { 'style': 'display:flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap;' }, [
				E('span', {}, _('实测均速低于')), skipVal, skipUnit,
				E('span', {}, _('就记「低速跳过」；连')), skipSec, E('span', {}, _('秒卡死也中断'))
			]),
			E('div', { 'style': 'color:#777;font-size:12px;margin-top:4px;line-height:1.45;' },
				_('判定用本轮实测（不看上一轮旧数据）：每个节点下一小段测速流量（按每轮预算分摊），这段均速低于阈值就记 note「低速跳过」，上传不再测，直接下一个；同时 curl 带 --speed-limit/--speed-time，彻底卡死 N 秒也中断。')),
			E('div', { 'style': 'color:#777;font-size:12px;margin-top:2px;line-height:1.45;' },
				_('改阈值或开关后点「刷新结果」，会按当前设置重标已有测速结果；秒数只影响下次测速时的实时中断。'))
		]));

		/* 组速度门槛：测速结果出来后，按实测下载速度给订阅自带的策略组重排 + 过滤。
		 * url-test/fallback 只看延迟，几百 KB/s 的慢节点延迟低就能长期被选中；
		 * 这里把成员按实测速度降序排，低于门槛的剔除（整组剔空时保底留最快的），
		 * 指定组顺便转成 fallback —— 取顺序里第一个可用的，等于「最快的可用」。 */
		var spdCb = E('input', { 'type': 'checkbox' });
		var spdRaw = uci.get('prism_rs', 'speedtest', 'group_speed_filter');
		spdCb.checked = (spdRaw === undefined || spdRaw === null) ? true : (String(spdRaw) === '1');
		var spdMin = E('input', {
			'class': 'cbi-input-text', 'type': 'number', 'min': '0', 'style': 'width:84px;'
		});
		spdMin.value = String(uci.get('prism_rs', 'speedtest', 'group_speed_min') || '512');
		var spdFb = mkInput('text', uci.get('prism_rs', 'speedtest', 'group_speed_fallback') || '',
			{ 'style': 'width:100%;', 'placeholder': '🇺🇸美国节点,✨电信推荐节点' });

		stGrid.appendChild(E('label', { 'style': 'font-weight:600;' }, _('组速度门槛')));
		stGrid.appendChild(E('div', {}, [
			E('label', { 'style': 'display:flex;align-items:center;gap:6px;font-weight:600;white-space:nowrap;cursor:pointer;' },
				[ spdCb, _('按实测速度重排策略组') ]),
			E('div', { 'style': 'display:flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap;' }, [
				E('span', {}, _('低于')), spdMin, E('span', {}, _('KB/s 的节点不进候选（整组剔空时保底留最快的）'))
			]),
			E('div', { 'style': 'display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap;' }, [
				E('span', { 'style': 'font-weight:600;white-space:nowrap;' }, _('转 fallback 的组')),
				E('div', { 'style': 'flex:1;min-width:260px;' }, [ spdFb ])
			]),
			E('div', { 'style': 'color:#777;font-size:12px;margin-top:4px;line-height:1.45;' },
				_('用 /etc/prism-rs/speedtest/ 里最新一轮测速结果重排订阅自带的 url-test / fallback 组，只在运行时改，不动订阅原文。没测速数据的节点（预筛掉/未测）排在后面并保持原顺序，所以不会把还没测过的节点全删掉。上面列出的组会从 url-test 改成 fallback：按顺序取第一个可用，等价于最快的可用，且不会因为延迟抖动在慢节点之间乱跳。用逗号分隔组名，留空就只重排不转类型。'))
		]));

		var readBudget = function(s) {
			var val = uci.get('prism_rs', s, 'budget_val');
			var unit = uci.get('prism_rs', s, 'budget_unit');
			if (!val) { val = uci.get('prism_rs', s, 'budget_mb') || '20'; unit = 'mb'; }
			[val, unit] = [ String(val || '20'), unit || 'mb' ];
			return { val: val, unit: unit };
		};

		var readCap = function(s) {
			var val = uci.get('prism_rs', s, 'node_cap_val');
			var unit = uci.get('prism_rs', s, 'node_cap_unit');
			if (!val) { val = uci.get('prism_rs', s, 'node_cap_mb') || '8'; unit = 'mb'; }
			[val, unit] = [ String(val || '8'), unit || 'mb' ];
			return { val: val, unit: unit };
		};

		var fmtKB = function(kb) {
			if (kb >= 1048576) return (Math.round(kb / 1048576 * 10) / 10) + ' GB';
			if (kb >= 1024) return (Math.round(kb / 1024 * 10) / 10) + ' MB';
			return Math.round(kb) + ' KB';
		};

		var statsLine = function(rows) {
			var dl = rows.filter(function(r) { return r.download > 0; }).map(function(r) { return r.download; });
			var up = rows.filter(function(r) { return r.upload > 0; }).map(function(r) { return r.upload; });
			var lat = rows.filter(function(r) { return r.latency > 0; }).map(function(r) { return r.latency; });
			var los = rows.filter(function(r) { return r.loss >= 0; }).map(function(r) { return r.loss; });
			var jit = rows.filter(function(r) { return r.jitter >= 0; }).map(function(r) { return r.jitter; });
			var avg = function(a) { return a.length ? Math.round(a.reduce(function(x, y) { return x + y; }, 0) / a.length) : 0; };
			var mx = function(a) { return a.length ? Math.max.apply(null, a) : 0; };
			var mn = function(a) { return a.length ? Math.min.apply(null, a) : 0; };
			var parts = [];
			parts.push(_('下载：最大 ') + (dl.length ? fmtKB(mx(dl)) : '—') + _('，平均 ') + (dl.length ? fmtKB(avg(dl)) : '—'));
			parts.push(_('上传：最大 ') + (up.length ? fmtKB(mx(up)) : '—') + _('，平均 ') + (up.length ? fmtKB(avg(up)) : '—'));
			parts.push(_('延迟：最小 ') + (lat.length ? mn(lat) + ' ms' : '—') + _('，平均 ') + (lat.length ? avg(lat) + ' ms' : '—'));
			parts.push(_('丢包：平均 ') + (los.length ? Math.round(los.reduce(function(x, y) { return x + y; }, 0) / los.length) + '%' : '—'));
			parts.push(_('抖动：平均 ') + (jit.length ? Math.round(jit.reduce(function(x, y) { return x + y; }, 0) / jit.length) + ' ms' : '—'));
			return E('div', { 'style': 'font-size:12px;color:#444;margin-top:6px;line-height:1.5;' }, parts.join('  ·  '));
		};

		/* 生成类型：url-test 默认勾选，勾了哪个就生成哪个组；优先使用项永远生成并排第一 */
		var GROUP_KINDS = [ 'url-test', 'fallback', 'load-balance' ];
		var groupCbs = {};
		var groupPreferSel = null;
		var splitKinds = function(s) {
			return String(s || '').split(',').map(function(x) { return x.trim(); })
				.filter(function(x) { return GROUP_KINDS.indexOf(x) >= 0; });
		};
		var pageGroupTypes = function() {
			return GROUP_KINDS.filter(function(k) { return groupCbs[k] && groupCbs[k].checked; });
		};
		var groupPolicyOf = function() {
			var t = (tplSel.value ? tplOf(tplSel.value) : null);
			var types = t ? splitKinds(t.group_types) : [];
			var prefer = (t && GROUP_KINDS.indexOf(t.group_prefer) >= 0) ? t.group_prefer : '';
			if (!types.length)
				types = GROUP_KINDS.filter(function(k) { return groupCbs[k] && groupCbs[k].checked; });
			if (!prefer)
				prefer = (groupPreferSel && groupPreferSel.value) ||
					uci.get('prism_rs', 'speedtest', 'speedtest_group_prefer') ||
					uci.get('prism_rs', 'speedtest', 'speedtest_group_type') || 'url-test';
			if (GROUP_KINDS.indexOf(prefer) < 0) prefer = 'url-test';
			if (types.indexOf(prefer) < 0) types = types.concat([ prefer ]);
			return { types: types, prefer: prefer, from: t ? t.name : '' };
		};

		// 与 prism-rs-speedtest / prism-rs-group 同一套算法：先按下行取前 N，再在这 N 个里按二级指标排
		var pickRows = function(rows, n, k, ratio) {
			var w = Math.min(99, Math.max(1, parseInt(ratio, 10) || 70)) / 100;
			var mdl = 0, mul = 0;
			rows.forEach(function(r) {
				if ((r.download || 0) > mdl) mdl = r.download;
				if ((r.upload || 0) > mul) mul = r.upload;
			});
			var sc = function(r) {
				var d = Math.max(0, r.download || 0), u = Math.max(0, r.upload || 0);
				return (mdl > 0 ? w * d / mdl : 0) + (mul > 0 ? (1 - w) * u / mul : 0);
			};

			var bex = (uci.get('prism_rs', 'speedtest', 'ban_action') !== 'mark');
			/* 被封（ban_action=exclude）、测速侧判「低速跳过」、以及下载上传都没测出数的节点，
			 * 不管排序多靠前都不进策略组（和 prism-rs-group 的 derive_names 同一套规则） */
			var usable = function(r) {
				if (bex && r.banned) return false;
				if (/低速跳过/.test(r.ban || '')) return false;
				if ((r.download || 0) <= 0 && (r.upload || 0) <= 0) return false;
				return true;
			};
			var arr = rows.filter(usable).slice().sort(function(a, b) {
				if (k === 'score') return sc(b) - sc(a);
				return (b.download || 0) - (a.download || 0);
			});
			var top = arr.slice(0, n);
			if (k !== 'score') top.sort(function(a, b) {
				if (k === 'speed') return (b.download || 0) - (a.download || 0);
				if (k === 'loss') return (a.loss || 0) - (b.loss || 0);
				if (k === 'jitter') return (a.jitter || 0) - (b.jitter || 0);
				return (a.latency || 0) - (b.latency || 0);
			});
			return top.map(function(r) { return r.name; });
		};
		var groupBox = function(key) {
			var rule = subRules[key] || {};
			var pickNOf = function() {
				/* 这里显示的是「点这个按钮手动精选」用的值，跟上面能改的输入框一致；
				 * 自动测速按模板跑，跟这行无关（模板值在模板提示里写着） */
				var v = rule.pickN ? String(rule.pickN.value || '').trim() : '';
				if (!v) v = uci.get('prism_rs', key, 'pick_n') || '0';
				return v;
			};
			var pickKeyOf = function() {
				return (rule.pickKey && rule.pickKey.value) || uci.get('prism_rs', key, 'pick_key') || 'latency';
			};
			var labelText = function() {
				return _('按当前优选规则「精选 ') + pickNOf() + _(' 个 · ') + (PICK_TXT[pickKeyOf()] || pickKeyOf()) +
					_('」直接归成一个策略组：');
			};
			var lab = E('span', { 'style': 'font-size:12px;color:#444;' }, labelText());
			var refreshLab = function() { lab.textContent = labelText(); };
			labelRefreshers[key] = refreshLab;
			if (rule.pickN) {
				rule.pickN.addEventListener('input', refreshLab);
				rule.pickN.addEventListener('change', refreshLab);
			}
			if (rule.pickKey) rule.pickKey.addEventListener('change', refreshLab);
			var dropPick = function() {
				if (ctx.picked && ctx.picked[key]) {
					delete ctx.picked[key];
					if (ctx.rerender && ctx.rerender[key]) ctx.rerender[key]();
				}
			};
			if (rule.pickN) rule.pickN.addEventListener('change', dropPick);
			if (rule.pickKey) rule.pickKey.addEventListener('change', dropPick);
			var btn = E('button', { 'class': 'btn cbi-button cbi-button-apply' }, _('生成为策略组'));
			btn.addEventListener('click', function(ev) {
				ev.preventDefault();
				var pn = pickNOf(), pk = pickKeyOf(), pol = groupPolicyOf();
				btn.disabled = true; btn.textContent = _('写入中…');
				var pd = (ctx.picked || {})[key];
			var names = (pd && String(pd.n) === String(pn) && pd.k === pk && pd.names.length) ? pd.names.join('\u001f') : '';
			return callSpeedtestGroup(key, '⚡测速优选-' + pol.prefer, pol.prefer, pn, pk, names, pol.types.join(','), pol.prefer).then(function(r) {
					btn.disabled = false; btn.textContent = _('生成为策略组');
					var ok = !!(r && r.ok);
					var gl = (r && Array.isArray(r.groups)) ? r.groups : [];
					api.showResultModal(ok ? _('策略组已生成') : _('生成失败'), ok, ok
						? (_('已把 ') + (r.count || 0) + _(' 个节点（') + (r.pick || (_('精选 ') + pn + _(' · ') + (PICK_TXT[pk] || pk))) +
						   _('）写进 ') + (gl.length ? gl.length : 1) + _(' 个策略组：') + (gl.join('、') || r.group || '') +
						   _('；优先使用「') + (r.prefer || pol.prefer) + _('」，已挂在「🚀节点选择」第一位；核心已重载，约 5~10 秒后生效。'))
						: ((r && r.error) || _('未知错误')));
					if (ok && ctx.refreshStatus) ctx.refreshStatus();
				}).catch(function(e) {
					btn.disabled = false; btn.textContent = _('生成为策略组');
					api.showResultModal(_('生成失败'), false, String(e));
				});
			});
			return E('div', { 'style': 'margin:0 0 10px;padding-bottom:8px;border-bottom:1px dashed #ccc;display:flex;flex-wrap:wrap;align-items:center;gap:6px;' }, [
				lab, btn
			]);
		};

		var fmtTs = function(t) {
			t = parseInt(t, 10) || 0;
			if (t < 1700000000) return '—';
			var d = new Date(t * 1000);
			var p2 = function(n) { return (n < 10 ? '0' : '') + n; };
			return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' +
				p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
		};
		var fmtDur = function(sec) {
			sec = Math.round(parseInt(sec, 10) || 0);
			if (sec <= 0) return '';
			if (sec < 60) return sec + _(' 秒');
			return Math.floor(sec / 60) + _(' 分 ') + (sec % 60) + _(' 秒');
		};

		var buildResultTable = function(key) {
			var res = (ctx.results && ctx.results[key]) || {};
			var rows = Array.isArray(res.rows) ? res.rows.slice() : [];
			var total = parseInt(res.total, 10) || 0;
			var done = parseInt(res.done, 10) || 0;
			var running = !!res.running;
			var paused = !!res.paused && running;
			var finished = !!res.finished;
			var ts = parseInt(res.ts, 10) || parseInt(res.mtime, 10) || 0;
			var started = parseInt(res.start, 10) || 0;
			var dur = (started > 0 && ts > started) ? (ts - started) : 0;
			var pct = (total > 0) ? Math.min(100, Math.round(done * 100 / total)) : 0;
			var timeLine = E('div', { 'style': 'color:#555;font-size:12px;margin-bottom:4px;line-height:1.6;' }, [
				_('测速时间：') + fmtTs(ts),
				dur > 0 ? ('　·　' + _('用时 ') + fmtDur(dur)) : '',
				(started > 0 && dur > 0) ? ('　·　' + _('开始 ') + fmtTs(started)) : ''
			]);
			var progressBox = function(text, p, color) {
				return E('div', { 'style': 'margin:4px 0 6px;max-width:460px;' }, [
					E('div', { 'style': 'display:flex;justify-content:space-between;font-size:12px;color:#555;margin-bottom:3px;' }, [
						E('span', {}, text),
						E('span', {}, p + '%')
					]),
					E('div', { 'style': 'height:6px;border-radius:3px;background:#e8e8e8;overflow:hidden;' }, [
						E('div', { 'style': 'height:100%;width:' + p + '%;background:' + (color || '#2f8f2f') + ';transition:width .4s ease;' })
					])
				]);
			};

			if (!rows.length) {
				if (res.error)
					return E('div', {}, [
						timeLine,
						E('div', { 'style': 'color:#b3261e;font-size:12px;line-height:1.6;' }, _('测速失败：') + res.error)
					]);
				if (running || (total > 0 && !finished))
					return E('div', {}, [
						progressBox(paused ? (_('已暂停，已测 ') + done + ' / ' + total) : (_('测速中，已测 ') + done + ' / ' + total), pct, paused ? '#b26a00' : '#2f8f2f'),
						E('div', { 'style': 'color:#777;font-size:12px;' },
							paused ? _('已暂停，点「继续测速」接着跑；当前节点测完才停。')
								: _('节点逐个测，结果会自动刷新，不用手动点「刷新结果」。'))
					]);
				return E('div', { 'style': 'color:#777;font-size:12px;' },
					_('还没有结果。点「立即测速」跑一轮，进度和结果会在这里自动刷新。'));
			}
			rows.sort(function(a, b) { return (b.download || 0) - (a.download || 0); });
			var lim = (ctx.limit && ctx.limit[key]) || 0;
			var psel = (ctx.picked || {})[key];
			var pset = {};
			if (psel && psel.names) psel.names.forEach(function(n) { pset[n] = 1; });
			var body = (lim > 0 ? rows.slice(0, lim) : rows).map(function(r) {
				var on = !!pset[r.name];
				return E('tr', { 'style': on ? 'background:#f2fbf2;' : '' }, [
					E('td', { 'style': 'padding:3px 8px 3px 2px;white-space:normal;word-break:break-word;line-height:1.35;' }, [
						r.name,
						(r.banned ? E('span', {
							'title': r.ban || '',
							'style': 'margin-left:6px;padding:0 5px;border-radius:3px;background:#fdecea;color:#b3261e;font-size:11px;font-weight:600;white-space:nowrap;'
						}, _('被封')) : ''),
						(/低速跳过/.test(r.ban || '') ? E('span', {
							'title': r.ban || '',
							'style': 'margin-left:6px;padding:0 5px;border-radius:3px;background:#fff4e5;color:#b26a00;font-size:11px;font-weight:600;white-space:nowrap;'
						}, _('低速跳过')) : '')
					]),
					E('td', { 'style': 'padding:3px 6px;text-align:right;white-space:nowrap;' }, String(r.latency) + ' ms'),
					E('td', { 'style': 'padding:3px 6px;text-align:right;white-space:nowrap;' }, (r.download > 0 ? fmtKB(r.download) + '/s' : '—')),
					E('td', { 'style': 'padding:3px 6px;text-align:right;white-space:nowrap;' }, (r.upload > 0 ? fmtKB(r.upload) + '/s' : '—')),
					E('td', { 'style': 'padding:3px 6px;text-align:right;white-space:nowrap;' }, (r.loss >= 0 ? r.loss + '%' : '—')),
					E('td', { 'style': 'padding:3px 6px;text-align:right;white-space:nowrap;' }, (r.jitter >= 0 ? r.jitter + ' ms' : '—')),
					E('td', { 'style': 'padding:3px 6px;text-align:center;white-space:nowrap;color:#1a7f37;font-weight:600;' }, on ? '✓' : '')
				]);
			});
			return E('div', {}, [
				groupBox(key),
				timeLine,
				(running && !finished) ? progressBox(paused ? (_('已暂停，已测 ') + done + ' / ' + total) : (_('测速中，已测 ') + done + ' / ' + total), pct, paused ? '#b26a00' : '#2f8f2f') : '',
				statsLine(rows),
				E('div', { 'style': 'color:#777;font-size:12px;line-height:1.6;' }, _('共 ') + rows.length + _(' 个节点') + (total > 0 ? _('，已测 ') + done + ' / ' + total : '') + ((running && !finished) ? (paused ? _(' · 已暂停') : _(' · 测速中，自动刷新')) : (finished ? _(' · 已完成') : '')) + _('，按下载速率排序')),
				E('table', { 'class': 'table', 'style': 'width:712px;max-width:100%;table-layout:fixed;border-collapse:collapse;margin-top:6px;font-size:12px;' }, [
					E('colgroup', {}, [
						E('col', { 'style': 'width:auto;' }),
						E('col', { 'style': 'width:88px;' }),
						E('col', { 'style': 'width:88px;' }),
						E('col', { 'style': 'width:88px;' }), E('col', { 'style': 'width:70px;' }), E('col', { 'style': 'width:74px;' }), E('col', { 'style': 'width:52px;' })
					]),
					E('thead', {}, [E('tr', {}, [
						E('th', { 'style': 'text-align:left;padding:3px 8px 3px 2px;white-space:nowrap;' }, _('节点')),
						E('th', { 'style': 'text-align:right;padding:3px 6px;white-space:nowrap;' }, _('延迟')),
						E('th', { 'style': 'text-align:right;padding:3px 6px;white-space:nowrap;' }, _('下载')),
						E('th', { 'style': 'text-align:right;padding:3px 6px;white-space:nowrap;' }, _('上传')), E('th', { 'style': 'text-align:right;padding:3px 6px;white-space:nowrap;' }, _('丢包')), E('th', { 'style': 'text-align:right;padding:3px 6px;white-space:nowrap;' }, _('抖动')), E('th', { 'style': 'text-align:center;padding:3px 6px;white-space:nowrap;' }, _('启用'))
					])]),
					E('tbody', {}, body)
				])
			]);
		};

		var subRules = {};
		var subPanes = [];
		/* 每个订阅自己那份参数的基线：选中模板时这些字段被模板接管（锁住只读），
		 * 取消模板要原样还原，保存时也不能把模板值写回订阅配置 */
		var tplBase = {};
		/* 每个订阅「按当前优选规则…」那行标签的刷新函数，模板切换后要跟着改 */
		var labelRefreshers = {};
		var stSections = uci.sections('prism_rs', 'speedtest_sub') || [];

		stSections.forEach(function(s) {
			var key = s['.name'];
			var name = uci.get('prism_rs', key, 'name') || key;
			var modeSel = E('select', { 'class': 'cbi-input-select', 'style': 'min-width:96px;' }, [
				E('option', { 'value': 'download' }, _('仅下载')),
				E('option', { 'value': 'upload' }, _('仅上传')),
				E('option', { 'value': 'both' }, _('上传 + 下载'))
			]);
			modeSel.value = uci.get('prism_rs', key, 'mode') || 'download';

			var enBox = E('input', { 'type': 'checkbox' });
			enBox.checked = (uci.get('prism_rs', key, 'enabled') === '1');

			var b = readBudget(key), c = readCap(key);
			var budgetVal = mkInput('number', b.val, { 'min': '0', 'style': 'width:72px;' });
			var budgetUnit = unitSel(b.unit);
			var capVal = mkInput('number', c.val, { 'min': '0', 'style': 'width:72px;' });
			var capUnit = unitSel(c.unit);
			var minKb = mkInput('number', uci.get('prism_rs', key, 'node_min_kb') || '256', { 'min': '64', 'max': '4096', 'style': 'width:66px;' });
			var ratioVal = mkInput('number', uci.get('prism_rs', key, 'budget_ratio') || '70', { 'min': '1', 'max': '99', 'style': 'width:64px;' });
			var autoBox = E('input', { 'type': 'checkbox' });
			autoBox.checked = (uci.get('prism_rs', key, 'budget_auto') === '1');
			var pickN = mkInput('number', uci.get('prism_rs', key, 'pick_n') || '0', { 'min': '0', 'max': '50', 'style': 'width:66px;' });
			var pickKeySel = E('select', { 'class': 'cbi-input-select', 'style': 'width:104px;' }, [
				E('option', { 'value': 'latency' }, _('延迟最低')),
				E('option', { 'value': 'speed' }, _('速度最快')),
				E('option', { 'value': 'score' }, _('综合速度')),
				E('option', { 'value': 'loss' }, _('丢包最少')),
				E('option', { 'value': 'jitter' }, _('抖动最低'))
			]);
			pickKeySel.value = uci.get('prism_rs', key, 'pick_key') || 'latency';
			/* 手动精选用的提示：自动测速按下模板，手动精选按这里填的 */
			var pickHint = E('span', { 'style': 'color:#777;font-size:12px;white-space:normal;' }, '');
			var filterInc = mkInput('text', uci.get('prism_rs', key, 'filter_include') || '', { 'style': 'width:210px;' });
			var filterExc = mkInput('text', uci.get('prism_rs', key, 'filter_exclude') || '', { 'style': 'width:250px;' });

			var fieldLabel = function(t) {
				return E('span', { 'style': 'white-space:nowrap;flex:0 0 auto;font-weight:600;' }, t);
			};
			var fieldGroup = function(children) {
				return E('div', { 'style': 'display:flex;align-items:center;gap:6px;flex:0 0 auto;white-space:nowrap;' }, children);
			};
			var fCol = function(label, input, note, w) {
				return E('div', { 'style': 'display:flex;flex-direction:column;gap:4px;flex:0 0 ' + (w || 300) + 'px;max-width:100%;' }, [
					E('div', { 'style': 'display:flex;align-items:center;gap:6px;' }, [ fieldLabel(label), input ]),
					E('span', { 'style': 'color:#777;font-size:12px;line-height:1.45;' }, note)
				]);
			};

			var ratioHint = E('span', { 'style': 'white-space:nowrap;color:#777;font-size:12px;margin-left:4px;' }, '');
			var ratioGroup = fieldGroup([
				fieldLabel(_('下载占比')), ratioVal, E('span', { 'style': 'white-space:nowrap;' }, '%'), ratioHint
			]);

			var syncRatio = function() {
				var both = (modeSel.value === 'both');
				ratioGroup.style.display = both ? '' : 'none';
				if (!both) { ratioHint.textContent = ''; return; }
				var d = parseInt(ratioVal.value, 10);
				if (isNaN(d)) d = 70;
				if (d < 1) d = 1;
				if (d > 99) d = 99;
				ratioHint.textContent = _('上传 ') + (100 - d) + '%';
			};
			modeSel.addEventListener('change', syncRatio);
			ratioVal.addEventListener('input', syncRatio);
			syncRatio();

			var syncAuto = function() {
				var on = !!autoBox.checked;
				budgetVal.disabled = on; budgetUnit.disabled = on;
				budgetVal.style.opacity = on ? '.45' : ''; budgetUnit.style.opacity = on ? '.45' : '';
			};
			autoBox.addEventListener('change', syncAuto);
			syncAuto();

			subRules[key] = { enabled: enBox, mode: modeSel, budgetVal: budgetVal, budgetUnit: budgetUnit, capVal: capVal, capUnit: capUnit, min: minKb, ratio: ratioVal, ratioGroup: ratioGroup, auto: autoBox, pickN: pickN, pickKey: pickKeySel, pickHint: pickHint, fInc: filterInc, fExc: filterExc };
			tplBase[key] = {
				mode: modeSel.value, ratio: ratioVal.value,
				budgetVal: budgetVal.value, budgetUnit: budgetUnit.value,
				capVal: capVal.value, capUnit: capUnit.value,
				min: minKb.value, auto: autoBox.checked,
				pickN: pickN.value, pickKey: pickKeySel.value,
				fInc: filterInc.value, fExc: filterExc.value
			};

			/* 订阅级预算/上限/模式改动也直接落盘，避免底部「应用」报无变更 */
			[ enBox, modeSel, budgetVal, budgetUnit, capVal, capUnit, minKb, ratioVal, autoBox, pickN, pickKeySel ].forEach(function(el) {
				if (!el) return;
				el.addEventListener('change', function() { autoApply(_('订阅测速参数')); });
			});

			var resultWrap = E('div', { 'style': 'display:inline-block;box-sizing:border-box;width:auto;max-width:100%;border:1px solid #d9d9d9;border-radius:8px;padding:8px 10px;margin-top:10px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.04);' }, [ buildResultTable(key) ]);
			ctx.rerender = ctx.rerender || {};
			ctx.rerender[key] = function() { dom.content(resultWrap, [ buildResultTable(key) ]); };
			var refreshWithSkip = function() {
				return callSpeedtestRemark(key,
					skipCb.checked ? '1' : '0',
					String(skipVal.value || '0').trim() || '0',
					skipUnit.value || 'kb');
			};
			resultRefreshers[key] = function() {
				return refreshWithSkip().then(function(r) {
					ctx.results = ctx.results || {};
					ctx.results[key] = r || {};
					dom.content(resultWrap, [ buildResultTable(key) ]);
					return r;
				}).catch(function() {});
			};

			// 进度轮询：跑的过程中每 1.5s 拉一次 meta，done/total 直接画成进度条
			var pollTimer = null;
			var pausedState = false;
			var pauseBtn = null;
			var syncPauseBtn = function(rr) {
				if (!pauseBtn) return;
				var run = !!(rr && rr.running);
				pausedState = run && !!rr.paused;
				pauseBtn.disabled = !run;
				pauseBtn.textContent = pausedState ? _('继续测速') : _('暂停测速');
			};
			var stopPoll = function() {
				if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
				if (runBtn) { runBtn.disabled = false; runBtn.textContent = _('立即测速'); }
				syncPauseBtn({ running: false });
			};
			var startPoll = function() {
				if (runBtn) { runBtn.disabled = true; runBtn.textContent = _('测速中…'); }
				if (pollTimer) return;
				var tick = function() {
					callSpeedtestResults(key).then(function(r) {
						ctx.results = ctx.results || {};
						ctx.results[key] = r || {};
						dom.content(resultWrap, [ buildResultTable(key) ]);
						var rr = r || {};
						syncPauseBtn(rr);
						if (!rr.running && (rr.finished || rr.error))
							stopPoll();
					}).catch(function() {});
				};
				pollTimer = setInterval(tick, 1500);
				tick();
			};

			var limSel = E('select', { 'class': 'cbi-input-select', 'style': 'width:110px;' }, [
				E('option', { 'value': '0' }, _('显示全部')),
				E('option', { 'value': '20' }, _('显示前 20')),
				E('option', { 'value': '10' }, _('显示前 10'))
			]);
			limSel.value = String((ctx.limit && ctx.limit[key]) || 0);
			limSel.addEventListener('change', function() {
				ctx.limit = ctx.limit || {};
				ctx.limit[key] = parseInt(limSel.value, 10) || 0;
				dom.content(resultWrap, [ buildResultTable(key) ]);
			});

			var runBtn = E('button', {
				'class': 'btn cbi-button cbi-button-action',
				'click': function(ev) {
					ev.preventDefault();
					runBtn.disabled = true;
					runBtn.textContent = _('测速中…');
					/* 先把当前面板值落盘，再起后台任务，避免跑的是上一次的设置 */
					saveSpeedtest().then(function() {
						return callSpeedtestRun(key);
					}).then(function(r) {
						if (!(r && r.ok)) {
							runBtn.disabled = false;
							runBtn.textContent = _('立即测速');
							api.showResultModal(_('启动失败'), false,
								(r && r.error) || (_('后台没起来，看 /tmp/prism-speedtest-') + key + _('.log')));
							return;
						}
						// 立刻拉一次 meta，进度条马上出现，不再弹「跑完点刷新」那种空提示
						startPoll();
					}).catch(function(err) {
						runBtn.disabled = false;
						runBtn.textContent = _('立即测速');
						api.showResultModal(_('启动异常'), false, String(err && err.message || err));
					});
				}
			}, _('立即测速'));

			// 暂停 / 继续：只写一个标志文件，引擎在当前节点测完后停在节点之间等
			pauseBtn = E('button', {
				'class': 'btn cbi-button cbi-button-neutral',
				'disabled': true,
				'click': function(ev) {
					ev.preventDefault();
					var want = !pausedState;
					pauseBtn.disabled = true;
					callSpeedtestPause(key, want ? '1' : '0').then(function(r) {
						if (!(r && r.ok)) {
							pauseBtn.disabled = false;
							api.showResultModal(_('操作失败'), false, (r && r.error) || _('未知错误'));
							return;
						}
						pausedState = !!r.paused;
						pauseBtn.disabled = false;
						pauseBtn.textContent = pausedState ? _('继续测速') : _('暂停测速');
						callSpeedtestResults(key).then(function(rr) {
							ctx.results = ctx.results || {};
							ctx.results[key] = rr || {};
							dom.content(resultWrap, [ buildResultTable(key) ]);
							syncPauseBtn(rr);
						}).catch(function() {});
					}).catch(function(e) {
						pauseBtn.disabled = false;
						api.showResultModal(_('操作失败'), false, String(e && e.message || e));
					});
				}
			}, _('暂停测速'));

			var pickBtn = E('button', {
				'class': 'btn cbi-button cbi-button-action',
				'click': function(ev) {
					ev.preventDefault();
					var r = subRules[key] || {};
					/* 手动精选永远按页面上填的「精选节点数 / 排序键 / 下载占比」来，不受模板约束 */
					var pn = parseInt((r.pickN && r.pickN.value) || uci.get('prism_rs', key, 'pick_n') || '0', 10) || 0;
					var pr = parseInt((r.ratio && r.ratio.value) || uci.get('prism_rs', key, 'budget_ratio') || '70', 10) || 70;
					var pk2 = (r.pickKey && r.pickKey.value) || uci.get('prism_rs', key, 'pick_key') || 'latency';
					if (pn <= 0) {
						api.showResultModal(_('无法精选'), false, _('要先把「精选节点数」设成大于 0，再点「立即精选」。'));
						return;
					}
					var take = function(rows) {
						if (!Array.isArray(rows) || !rows.length) {
							api.showResultModal(_('没有测速结果'), false, _('先点「立即测速」跑一轮，或者点「刷新结果」把已有结果拉回来。'));
							return;
						}
						ctx.picked = ctx.picked || {};
						ctx.picked[key] = { n: pn, k: pk2, names: pickRows(rows, pn, pk2, pr) };
						ctx.rerender[key]();
					};
					var have = ((ctx.results || {})[key] || {}).rows;
					if (Array.isArray(have) && have.length) { take(have); return; }
					callSpeedtestResults(key).then(function(rr) {
						ctx.results = ctx.results || {};
						ctx.results[key] = rr || {};
						take((rr || {}).rows);
					}).catch(function(e) { api.showResultModal(_('精选失败'), false, String(e)); });
				}
			}, _('立即精选'));

			var refreshBtn = E('button', {
				'class': 'btn cbi-button cbi-button-neutral',
				'click': function(ev) {
					ev.preventDefault();
					callSpeedtestRemark(key,
						skipCb.checked ? '1' : '0',
						String(skipVal.value || '0').trim() || '0',
						skipUnit.value || 'kb').then(function(r) {
						ctx.results = ctx.results || {};
						ctx.results[key] = r || {};
						dom.content(resultWrap, [ buildResultTable(key) ]);
					}).catch(function() {});
				}
			}, _('刷新结果'));

			var uploadBtn = E('button', {
				'class': 'btn cbi-button cbi-button-action',
				'click': function(ev) {
					ev.preventDefault();
					var subInput = E('input', {
						'type': 'text', 'class': 'cbi-input-text',
						'style': 'width:170px;',
						'value': 'VwEI', 'placeholder': 'VwEI'
					});
					var fileInput = E('input', {
						'type': 'file',
						'accept': '.tsv,text/tab-separated-values,text/plain',
						'style': 'max-width:100%;'
					});
					var statusEl = E('div', {
						'style': 'color:#777;font-size:12px;margin-top:8px;line-height:1.55;'
					}, _('选择 clash-speedtest 用 -rs-output 生成的 .tsv 文件（8 列、无表头）；上传后会按当前低速阈值重标备注，并自动重排策略组。'));
					var fillCurBtn = E('button', {
						'class': 'btn cbi-button cbi-button-neutral',
						'style': 'padding:1px 8px;font-size:12px;',
						'click': function(e) {
							e.preventDefault();
							subInput.value = key;
						}
					}, _('填入当前卡片名'));
					var submitBtn = E('button', {
						'class': 'btn cbi-button cbi-button-action',
						'click': function(e) {
							e.preventDefault();
							var sub = String(subInput.value || '').trim() || 'VwEI';
							if (!/^[A-Za-z0-9_-]{1,32}$/.test(sub)) {
								statusEl.style.color = '#c00';
								statusEl.textContent = _('订阅名只能包含字母、数字、下划线、横线，最长 32 个字符');
								return;
							}
							var f = fileInput.files && fileInput.files[0];
							if (!f) {
								statusEl.style.color = '#c00';
								statusEl.textContent = _('先选择一个 .tsv 文件');
								return;
							}
							if (f.size > 2097152) {
								statusEl.style.color = '#c00';
								statusEl.textContent = _('文件太大（上限 2MB）');
								return;
							}
							submitBtn.disabled = true;
							submitBtn.textContent = _('上传中…');
							statusEl.style.color = '#777';
							statusEl.textContent = _('正在上传并校验…');
							var readText = f.text
								? f.text()
								: new Promise(function(resolve, reject) {
									var reader = new FileReader();
									reader.onload = function() { resolve(String(reader.result || '')); };
									reader.onerror = function() { reject(reader.error || new Error(_('读取文件失败'))); };
									reader.readAsText(f, 'utf-8');
								});
							readText.then(function(txt) {
								if (!txt || !String(txt).trim()) throw new Error(_('文件是空的'));
								return callSpeedtestUpload(sub, String(txt));
							}).then(function(r) {
								if (!(r && r.ok)) throw new Error((r && r.error) || _('上传失败'));
								ui.hideModal();
								var target = r.sub || sub;
								var msg = _('已上传到订阅「') + target + _('」：') + (r.rows || 0) + _(' 行');
								if (r.reapplied) msg += _('，已按新结果重排策略组');
								else if (r.reapply_error) msg += _('；策略组重排失败：') + r.reapply_error;
								if (target === key && resultRefreshers[key]) resultRefreshers[key]();
								if (target !== key)
									msg += _('。当前卡片是「') + key + _('」，可切到对应订阅卡片查看，或填入当前卡片名重新上传');
								api.showResultModal(_('上传完成'), true, msg);
							}).catch(function(err) {
								statusEl.style.color = '#c00';
								statusEl.textContent = String(err && err.message || err || _('上传失败'));
								submitBtn.disabled = false;
								submitBtn.textContent = _('上传');
							});
						}
					}, _('上传'));
					ui.showModal(_('上传测速结果'), [
						E('div', { 'style': 'line-height:1.7;' }, [
							E('div', { 'style': 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
								E('span', { 'style': 'font-weight:600;white-space:nowrap;' }, _('订阅名')),
								subInput,
								fillCurBtn
							]),
							E('div', { 'style': 'margin-top:8px;' }, [
								E('div', { 'style': 'font-weight:600;margin-bottom:4px;' }, _('TSV 文件')),
								fileInput
							]),
							statusEl
						]),
						E('div', { 'style': 'margin-top:14px;display:flex;gap:8px;justify-content:flex-end;' }, [
							E('button', {
								'class': 'btn cbi-button cbi-button-neutral',
								'click': function(e) { e.preventDefault(); ui.hideModal(); }
							}, _('取消')),
							submitBtn
						])
					]);
				}
			}, _('上传测速结果'));

			var clearBtn = E('button', {
				'class': 'btn cbi-button cbi-button-remove',
				'click': function(ev) {
					ev.preventDefault();
					api.showConfirmModal(_('清空测速结果'),
						_('将删除 ') + name + _(' 的测速记录（.tsv / .meta / .best）和跑测日志；策略组和配置不受影响。'),
						_('清空'), function() {
							callSpeedtestClear(key).then(function(r) {
								if (!(r && r.ok)) {
									api.showResultModal(_('清空失败'), false, (r && r.error) || _('未知错误'));
									return;
								}
								ctx.results = ctx.results || {};
								ctx.results[key] = { rows: [], total: 0, done: 0, finished: 0, running: false, ts: 0, mtime: 0, start: 0, error: '' };
								if (ctx.picked) delete ctx.picked[key];
								stopPoll();
								dom.content(resultWrap, [ buildResultTable(key) ]);
							}).catch(function(e) { api.showResultModal(_('清空失败'), false, String(e)); });
						});
				}
			}, _('清空结果'));

			if ((((ctx.results || {})[key]) || {}).running)
				startPoll();

			var tplNote = E('div', { 'style': 'color:#777;font-size:12px;margin-top:6px;line-height:1.45;' }, '');
			tplNoteEls[key] = tplNote;

			var gslot = E('div', { 'style': 'margin-top:12px;' });
			var pane = E('div', {
				'style': 'border:1px solid #e3e3e3;border-radius:6px;padding:10px 12px;margin-top:10px;display:none;'
			}, [
				E('div', { 'style': 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;' }, [
					E('strong', {}, name),
					enBox,
					E('span', { 'style': 'color:#777;font-size:12px;' }, _('参与测速'))
				]),
				E('div', { 'style': 'display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-top:10px;row-gap:8px;' }, [
					fieldGroup([ fieldLabel(_('模式')), modeSel ]),
					fieldGroup([ fieldLabel(_('每轮总预算')), budgetVal, budgetUnit ]),
					fieldGroup([ fieldLabel(_('单节点上限')), capVal, capUnit ]),
					fieldGroup([ fieldLabel(_('单节点保底')), minKb, E('span', { 'style': 'white-space:nowrap;' }, 'KB') ]),
					E('div', { 'style': 'margin-left:28px;' }, [
						fieldGroup([ autoBox, fieldLabel(_('总预算自动')), E('span', { 'style': 'white-space:nowrap;color:#777;font-size:12px;' }, _('= 节点数 × 单节点上限')) ])
					])
				]),
				E('div', { 'style': 'display:flex;align-items:flex-start;gap:24px;flex-wrap:wrap;margin-top:22px;row-gap:10px;' }, [
					fCol(_('包含'), filterInc, _('留空 = 不限。填「0.1倍 0.01倍」就只保留这两种节点，多个关键词用空格或逗号分开'), 300),
					fCol(_('排除'), filterExc, _('名字命中就剔除，优先于包含。默认已填「剩余流量 / 套餐到期」这类假节点的关键词'), 380)
				]),
				gslot,
				E('div', { 'style': 'display:flex;align-items:center;gap:6px;white-space:nowrap;margin-top:12px;flex-wrap:wrap;' }, [
					fieldLabel(_('精选节点数')), pickN, E('span', { 'style': 'white-space:nowrap;' }, _('个')), fieldLabel(_('再按')), pickKeySel,
					pickHint
				]),
				E('div', { 'style': 'margin-top:8px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;' }, [ runBtn, pauseBtn, pickBtn, refreshBtn, uploadBtn, clearBtn, limSel ]),
				tplNote,
				resultWrap
			]);
			subPanes.push({ key: key, el: pane, gslot: gslot });
		});
		/* 首屏就把模板接管状态同步上去（选着模板时输入框一开始就是锁住的） */
		applyTplSync();
		/* 面板建好后再刷一次提示文案：这次 tplNoteEls 里才有每个订阅那行说明 */
		syncTplHint();

		var subSelect = E('select', { 'class': 'cbi-input-select', 'style': 'min-width:220px;' },
			stSections.map(function(s) {
				var nm = uci.get('prism_rs', s['.name'], 'name') || s['.name'];
				return E('option', { 'value': s['.name'] }, nm + '  (' + s['.name'] + ')');
			}));
		var mountGroup = null;
		var showPane = function(key) {
			subPanes.forEach(function(p) {
				p.el.style.display = (p.key === key ? '' : 'none');
				if (p.key === key && mountGroup && p.gslot)
					mountGroup(p.gslot);
			});
		};
		subSelect.addEventListener('change', function() { showPane(subSelect.value); });
		if (subPanes.length) {
			subSelect.value = subPanes[0].key;
			showPane(subPanes[0].key);
		}

		var saveSpeedtest = function() {
			uci.set('prism_rs', 'speedtest', 'speedtest_enabled', stEnabled.checked ? '1' : '0');
			uci.set('prism_rs', 'speedtest', 'follow_lite', liteCb.checked ? '1' : '0');
			uci.set('prism_rs', 'speedtest', 'lite_host', (liteHost.value || '').trim());
			uci.set('prism_rs', 'speedtest', 'lite_window_h', liteWin.value || '2');
			uci.set('prism_rs', 'speedtest', 'speedtest_interval_h', stInterval.value || '12');
			uci.set('prism_rs', 'speedtest', 'speedtest_timeout', stTimeout.value || '8');
			uci.set('prism_rs', 'speedtest', 'speedtest_template', tplSel.value || '');
			var sTypes = pageGroupTypes();
			var sPrefer = (groupPreferSel && groupPreferSel.value) || 'url-test';
			if (GROUP_KINDS.indexOf(sPrefer) < 0) sPrefer = 'url-test';
			if (sTypes.indexOf(sPrefer) < 0) sTypes = sTypes.concat([ sPrefer ]);
			uci.set('prism_rs', 'speedtest', 'speedtest_group_types', sTypes.join(','));
			uci.set('prism_rs', 'speedtest', 'speedtest_group_prefer', sPrefer);
			uci.set('prism_rs', 'speedtest', 'speedtest_group_type', sPrefer);
			/* 三个地址列表：空行已在 values() 里过滤；全删空时回落到默认地址，不能把 uci 写成空列表 */
			var dlV = dlList.values(), ulV = ulList.values(), latV = latList.values();
			uci.set('prism_rs', 'speedtest', 'speedtest_url',
				dlV.length ? dlV : [ 'https://speed.cloudflare.com/__down?bytes=' ]);
			uci.set('prism_rs', 'speedtest', 'speedtest_upload_url',
				ulV.length ? ulV : [ 'https://speed.cloudflare.com/__up' ]);
			uci.set('prism_rs', 'speedtest', 'speedtest_latency_url',
				latV.length ? latV : [ 'http://google.com/generate_204' ]);
			uci.set('prism_rs', 'speedtest', 'group_probe_rewrite', grpCb.checked ? '1' : '0');
			uci.set('prism_rs', 'speedtest', 'group_probe_url', String(grpUrl.value || '').trim());
			uci.set('prism_rs', 'speedtest', 'skip_enabled', skipCb.checked ? '1' : '0');
			uci.set('prism_rs', 'speedtest', 'skip_val', skipVal.value || '0');
			uci.set('prism_rs', 'speedtest', 'skip_unit', skipUnit.value || 'kb');
			uci.set('prism_rs', 'speedtest', 'skip_sec', skipSec.value || '5');
			uci.set('prism_rs', 'speedtest', 'group_speed_filter', spdCb.checked ? '1' : '0');
			uci.set('prism_rs', 'speedtest', 'group_speed_min', String(spdMin.value || '512').trim() || '512');
			uci.set('prism_rs', 'speedtest', 'group_speed_fallback',
				String(spdFb.value || '').split(/[,，\s]+/).map(function(x) { return x.trim(); })
					.filter(function(x) { return x.length > 0; }).join(','));
			uci.set('prism_rs', 'speedtest', 'prescreen', preCb.checked ? '1' : '0');
			uci.set('prism_rs', 'speedtest', 'prescreen_mult', preMult.value || '2');
			uci.set('prism_rs', 'speedtest', 'prescreen_min', preMin.value || '8');
			var tplActive = tplOf(tplSel.value);
			Object.keys(subRules).forEach(function(key) {
				var r = subRules[key];
				var bk = tplBase[key] || {};
				uci.set('prism_rs', key, 'enabled', r.enabled.checked ? '1' : '0');
				/* 模板选着的时候，订阅自己那份参数保持原样，不把模板值写回配置 */
				if (tplActive) {
					uci.set('prism_rs', key, 'mode', bk.mode || 'download');
					uci.set('prism_rs', key, 'budget_val', bk.budgetVal || '20');
					uci.set('prism_rs', key, 'budget_unit', bk.budgetUnit || 'mb');
					uci.set('prism_rs', key, 'node_cap_val', bk.capVal || '8');
					uci.set('prism_rs', key, 'node_cap_unit', bk.capUnit || 'mb');
					uci.set('prism_rs', key, 'node_min_kb', bk.min || '256');
					uci.set('prism_rs', key, 'budget_ratio', bk.ratio || '70');
					uci.set('prism_rs', key, 'budget_auto', bk.auto ? '1' : '0');
					/* 精选节点数 / 排序键是手动精选用的：选着模板也照页面上的值存 */
					uci.set('prism_rs', key, 'pick_n', (r.pickN && r.pickN.value) || '0');
					uci.set('prism_rs', key, 'pick_key', (r.pickKey && r.pickKey.value) || 'latency');
					uci.set('prism_rs', key, 'filter_include', (bk.fInc || '').trim());
					uci.set('prism_rs', key, 'filter_exclude', (bk.fExc || '').trim());
					return;
				}
				uci.set('prism_rs', key, 'mode', r.mode.value || 'download');
				uci.set('prism_rs', key, 'budget_val', r.budgetVal.value || '20');
				uci.set('prism_rs', key, 'budget_unit', r.budgetUnit.value || 'mb');
				uci.set('prism_rs', key, 'node_cap_val', r.capVal.value || '8');
				uci.set('prism_rs', key, 'node_cap_unit', r.capUnit.value || 'mb');
				uci.set('prism_rs', key, 'node_min_kb', r.min.value || '256');
				uci.set('prism_rs', key, 'budget_ratio', r.ratio.value || '70');
				uci.set('prism_rs', key, 'budget_auto', r.auto.checked ? '1' : '0');
				uci.set('prism_rs', key, 'pick_n', r.pickN.value || '0');
				uci.set('prism_rs', key, 'pick_key', r.pickKey.value || 'latency');
				uci.set('prism_rs', key, 'filter_include', (r.fInc.value || '').trim());
				uci.set('prism_rs', key, 'filter_exclude', (r.fExc.value || '').trim());
			});
			return commitUci();
		};

		var saveBtn = E('button', {
			'class': 'btn cbi-button cbi-button-save',
			'click': function(ev) {
				ev.preventDefault();
				saveSpeedtest().then(function() {
					return callSpeedtestCron();
				}).then(function() {
					api.showResultModal(_('测速设置已保存'), true,
						_('已写入 /etc/config/prism_rs（已 commit），并按开关重建了定时任务。'));
				}).catch(function(err) {
					api.showResultModal(_('保存失败'), false, String(err && err.message || err));
				});
			}
		}, _('保存测速设置'));

		/*
		 * 底部 LuCI 的「保存 / 保存并应用」走的是全局 uci apply：
		 * 本页字段（尤其低速中断、预筛、模板、生成策略组勾选、筛选、预算）都在 saveSpeedtest() 里整体落盘，
		 * autoApply 也已经 commit 过，再点底部按钮只会弹「没有待应用的更改」，看着像没保存。
		 * 这里直接把底部按钮接管成「保存整页」，只弹一个结果框。
		 */
		document.addEventListener('click', function(ev) {
			var b = ev.target && ev.target.closest ? ev.target.closest('button') : null;
			if (!b || !b.closest('.cbi-page-actions')) return;
			var t = (b.textContent || '').trim();
			if (!/^(保存|保存并应用|应用|强制应用|Save|Save & Apply|Apply)$/.test(t)) return;
			ev.preventDefault();
			ev.stopImmediatePropagation();
			ev.stopPropagation();
			saveBtn.click();
		}, true);

		/*
		 * 改完即落盘：所有「立即生效」类控件都绑 change，
		 * 只改控件不写 uci 的话刷新就丢；统一弹一条通知，避免多个控件各自打标签造成错位。
		 */
		var autoTimer = null;
		var autoApply = function() {
			if (autoTimer) clearTimeout(autoTimer);
			autoTimer = setTimeout(function() {
				autoTimer = null;
				saveSpeedtest().then(function() {
					return callSpeedtestCron();
				}).then(function() {
					ui.addNotification(null, E('p', {},
						_('优选设置已保存，定时任务已按新设置重建')), 'info');
				}).catch(function(err) {
					ui.addNotification(null, E('p', {},
						_('保存失败：') + String(err && err.message || err)), 'danger');
				});
			}, 400);
		};
		stEnabled.addEventListener('change', function() { autoApply(_('定时自动测试')); });
		liteCb.addEventListener('change', function() { autoApply(_('自动跟进 lite')); });
		liteHost.addEventListener('change', function() { autoApply(_('lite 地址')); });
		liteWin.addEventListener('change', function() { autoApply(_('lite 超时')); });
		stInterval.addEventListener('change', function() { autoApply(_('定时间隔')); });
		stTimeout.addEventListener('change', function() { autoApply(_('单请求超时')); });
		skipCb.addEventListener('change', function() { autoApply(_('低速中断')); });
		skipVal.addEventListener('change', function() { autoApply(_('低速中断阈值')); });
		skipUnit.addEventListener('change', function() { autoApply(_('低速中断单位')); });
		skipSec.addEventListener('change', function() { autoApply(_('低速中断秒数')); });
		preCb.addEventListener('change', function() { autoApply(_('延迟预筛')); });
		preMult.addEventListener('change', function() { autoApply(_('预筛倍数')); });
		preMin.addEventListener('change', function() { autoApply(_('预筛门槛')); });

		/* 生成策略组：三个类型可多选（url-test 默认勾选），优先使用项单独一个下拉 */
		var savedTypes = String(uci.get('prism_rs', 'speedtest', 'speedtest_group_types') || '').split(',')
			.map(function(x) { return x.trim(); })
			.filter(function(x) { return GROUP_KINDS.indexOf(x) >= 0; });
		if (!savedTypes.length)
			savedTypes = [ uci.get('prism_rs', 'speedtest', 'speedtest_group_type') || 'url-test' ];
		var mkKindCb = function(kind, label) {
			var cb = E('input', { 'type': 'checkbox' });
			cb.checked = (savedTypes.indexOf(kind) >= 0) || (kind === 'url-test' && !savedTypes.length);
			groupCbs[kind] = cb;
			return E('label', { 'style': 'display:flex;align-items:center;gap:4px;font-weight:600;white-space:nowrap;cursor:pointer;' }, [ cb, label ]);
		};
		groupPreferSel = E('select', { 'class': 'cbi-input-select', 'style': 'width:118px;' }, [
			E('option', { 'value': 'url-test' }, 'url-test'),
			E('option', { 'value': 'fallback' }, 'fallback'),
			E('option', { 'value': 'load-balance' }, 'load-balance')
		]);
		groupPreferSel.value = uci.get('prism_rs', 'speedtest', 'speedtest_group_prefer') ||
			uci.get('prism_rs', 'speedtest', 'speedtest_group_type') || 'url-test';
		if (GROUP_KINDS.indexOf(groupPreferSel.value) < 0) groupPreferSel.value = 'url-test';

		var groupBlock = E('div', { 'style': 'display:flex;align-items:center;gap:14px;flex-wrap:wrap;row-gap:8px;' }, [
			E('span', { 'style': 'font-weight:600;white-space:nowrap;' }, _('生成策略组')),
			mkKindCb('url-test', 'url-test'),
			mkKindCb('fallback', 'fallback'),
			mkKindCb('load-balance', 'load-balance'),
			E('span', { 'style': 'font-weight:600;white-space:nowrap;' }, _('优先使用')),
			groupPreferSel,
			saveBtn
		]);
		var groupNote = E('div', { 'style': 'color:#777;font-size:12px;line-height:1.45;margin-top:4px;' },
			_('勾了哪个类型就生成哪个组（组名 ⚡测速优选-<类型>），url-test 默认勾选；「优先使用」那个无论勾没勾都会生成，并排在「🚀节点选择」第一位。url-test = 自动用延迟最低的；fallback = 按精选顺序优先用第一个、挂了才降级；load-balance = 按轮询把连接摊到所有精选节点。'));
		mountGroup = function(slot) { dom.content(slot, [ groupBlock, groupNote ]); };
		var curPane = subPanes.filter(function(p) { return p.key === subSelect.value; })[0] || subPanes[0];
		if (curPane && curPane.gslot)
			mountGroup(curPane.gslot);

		var speedSection = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('优选规则（测速设置）')),
			E('div', { 'class': 'cbi-section-descr' },
				_('这里是节点优选用的测速规则（「总预算自动」= 节点数 × 单节点上限，订阅增减节点不用再改预算；「精选节点数」先按下载速率取前 N，再按二级指标排优先顺序）：全局的定时与测速端点（每条可填多个地址，按顺序自动挑可用的一个），加上每份配置自己的模式、总流量预算与单节点上下限。预算按节点数摊到每个节点；「下载占比」只在「上传 + 下载」模式下出现，填下载百分比，上传百分比自动按 100 - 下载 算出来。第一行右边「模板选择」可以套用一份精选模板：点 ➕ 新建，✎ 改当前模板，🗑 删当前模板（删掉的正是在用的那份会自动切回「不使用模板」），模板存到 /etc/prism-rs/picktemplates/，选中后定时/自动测速那一轮按模板的模式/预算/筛选/精选节点数执行，定时任务跑完会自动把精选结果写成策略组（组名「⚡测速优选-<类型>」）；手动「立即精选」不受模板限制，按你在页面上填的精选节点数和排序键来。')),
			liteRow,
			liteHintRow,
			liteFlowRow,
			stRow,
			tplHint,
			stGrid,
			E('div', { 'class': 'cbi-section', 'style': 'margin-top:14px;border-top:1px solid #eee;padding-top:10px;' }, [
				E('div', { 'style': 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;' }, [
					E('strong', {}, _('配置文件')), subSelect
				]),
				E('div', {}, subPanes.map(function(p) { return p.el; })),
			]),
		]);

		return speedSection;
	}
});
