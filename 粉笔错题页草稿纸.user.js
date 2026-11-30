// ==UserScript==
// @name         粉笔错题页草稿纸
// @namespace    https://www.fenbi.com/
// @version      1.1.1
// @description  给粉笔网页版错题板块的每道题加一张手写草稿纸：题干和 ABCD 选项都能直接落笔，笔迹自动存在本机，切题、刷新都不丢。顶部自带 ABCD 字母盒，写字时不会误选到选项；每题一套撤销 / 重做 / 清空 / 橡皮。资料分析自动左右分栏铺满一屏：左材料、右题目，中间分隔条可拖动，另有字号滑块与一屏缩放。支持 Apple Pencil——笔能写、手掌防误触，两侧空白照常滚动。
// @match        *://www.fenbi.com/spa/*
// @match        *://spa.fenbi.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  var GUARD = '__FBP_PRACTICE_DRAFT__';
  var VER = '1.1.1';
  // 粉笔把做题页搬到了 spa.fenbi.com（Angular 重写）。那边同时还有套题页 /ti/exam/，
  // 8270（粉笔自动全开草稿）已自带草稿，本脚本只认错题路由，避免两套画布叠在一页。
  var SPA_HOST = location.hostname === 'spa.fenbi.com';
  function isErrorRoute() { return /\/error\//.test(location.pathname); }
  function mountAllowed() { return !SPA_HOST || isErrorRoute(); }
  // 旧版用布尔锁，会把重新注入的新实例直接挡掉（升级后必须手动刷新的根因）。
  // 改为：若页面已有旧实例，先调用它的 destroy 彻底清理，再接管。
  var __old = window[GUARD];
  if (__old) {
    if (typeof __old.destroy === 'function') { try { __old.destroy(); } catch (e) {} }
    else if (window.__fbppDraft && typeof window.__fbppDraft.destroy === 'function') {
      try { window.__fbppDraft.destroy(); } catch (e) {}
    }
  }
  // 先占锁再初始化，防止两个实例并发都进到 start
  window[GUARD] = { version: VER, destroy: function () {} };
  // 统一收集本实例的定时器/监听器/history hook，destroy 时全部撤销，避免新旧实例打架
  var CLEAN = { timers: [], listeners: [], histHooks: [] };
  function ownInterval(fn, ms) { var id = setInterval(fn, ms); CLEAN.timers.push(id); return id; }
  function ownTimeout(fn, ms) { var id = setTimeout(fn, ms); CLEAN.timers.push(id); return id; }
  function ownOn(target, type, fn, opt) { target.addEventListener(type, fn, opt); CLEAN.listeners.push([target, type, fn, opt]); }

  /* ============ 0. 选择器 & 配置 ============ */
  // 练习页有两套题目渲染，必须都支持：
  //   A. 已作答/解析态：div.ti-container（老 DOM，选项是 li.choice-radio）
  //   B. 未作答态：fb-local-question（Angular 新组件，选项是 li.theme-ques-option）
  var SEL = {
    // A 套（ti-container）
    ti:         'div.ti-container',
    material:   'div.ti-container.fb-material-block',
    content:    'div.ti-content',
    question:   '.fp-ts-stem, article.question-content, .question-content',
    li:         'li.choice-radio',
    label:      'label.choice-radio-label',
    titleIndex: '.title-index',
    solution:   '.fb-solution-block',
    // B 套（fb-local-question）
    fbQ:        'fb-local-question',
    fbContent:  'fb-ng-choice-question',
    fbQWrap:    '.ques-options-dry',
    fbQuestion: 'article.question-content',
    fbLi:       'li.theme-ques-option',
    fbLabel:    'label.fb-label',
    // B 套作答/解析态：fb-ng-choice-question 被换成 app-fb-practice-solution
    fbSol:      'app-fb-practice-solution',
    fbSolWrap:  '.fb-solution-sub',
    fbSolQ:     '.question-content',
    fbSolLi:    'ul.options > li'
  };
  // 两套画布/工具条共用同一批 class，靠 host 的 fbpp-host 定位，无需额外区分。

  /* 适配器：封装两套 DOM 的差异（找选项、判分、题号、下一题） */
  var ADP = {
    ti: {
      root: SEL.ti, li: SEL.li, label: SEL.label, qWrap: SEL.content, question: SEL.question,
      idx: function (ti) { var e = ti.querySelector(SEL.titleIndex); return e ? e.textContent.trim() : ''; },
      selCls: /\bselected\b/, rightCls: /\bright\b/, wrongCls: /\bwrong\b/,
      next: function (ti) { var n = ti.nextElementSibling; while (n && (!n.matches || !n.matches(SEL.ti))) n = n && n.nextElementSibling; return n; }
    },
    fb: {
      root: SEL.fbQ, li: SEL.fbLi, label: SEL.fbLabel, qWrap: SEL.fbQWrap, question: SEL.fbQuestion,
      idx: function (q) { var e = q.querySelector('.options-title'); return e ? e.textContent.trim().replace(/[^\d]/g, '') : ''; },
      // fb 套判分：选中态在 label 的 input:checked；对错态在 li 的类名 right/wrong 或 fb-radioInput 的类
      selCls: null, rightCls: /\bright\b/, wrongCls: /\bwrong\b/,
      checked: function (li) { var r = li.querySelector('input[type=radio]'); return !!(r && (r.checked || r.hasAttribute('checked'))); },
      next: function (q) { var n = q.nextElementSibling; while (n && n.tagName !== 'FB-LOCAL-QUESTION') n = n && n.nextElementSibling; return n; }
    },
    // 作答/解析态：选项在 ul.options>li（裸 li），题干用 .question-content 兼容 article/div
    fbSol: {
      root: SEL.fbQ, li: SEL.fbSolLi, label: SEL.fbLabel, qWrap: SEL.fbSolWrap, question: SEL.fbSolQ,
      idx: function (q) { var e = q.querySelector('.options-title'); return e ? e.textContent.trim().replace(/[^\d]/g, '') : ''; },
      selCls: null, rightCls: /\bright-options\b/, wrongCls: /\berror-options\b/,
      checked: function (li) { var r = li.querySelector('input[type=radio]'); return !!(r && (r.checked || r.hasAttribute('checked'))); },
      next: function (q) { return null; }
    }
  };
  var LS_PREFIX   = 'fbpp-cv-';     // 笔迹
  var BRUSH_KEY   = 'fbpp-brush';   // 笔刷配置
  var MAX_STROKES = 300;
  var MAX_POINTS  = 1200;
  var SAVE_DELAY  = 400;

  var brushColor = '#000000';
  var brushWidth = 1;
  try {
    var sb = JSON.parse(localStorage.getItem(BRUSH_KEY) || 'null');
    if (sb) {
      if (typeof sb.color === 'string' && /^#[0-9a-f]{6}$/i.test(sb.color)) brushColor = sb.color;
      if (typeof sb.width === 'number' && isFinite(sb.width)) brushWidth = Math.min(4, Math.max(0.5, sb.width));
    }
  } catch (e) {}
  function saveBrush() { try { localStorage.setItem(BRUSH_KEY, JSON.stringify({ color: brushColor, width: brushWidth })); } catch (e) {} }

  /* ============ 1. 工具函数 ============ */
  function hashStr(s) {
    var h = 2166136261 >>> 0;
    s = String(s || '');
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }
  function cssText(el, text) { el.setAttribute('style', text); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  /* ============ 2. 样式（具名 <style>，退出可拆） ============ */
  var STYLE_ID = 'fbpp-practice-style';
  function installStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent = [
      '.fbpp-host{position:relative!important}',
      /* B 套：未作答 fb-local-question，画布挂 .ques-options-dry */
      'fb-ng-choice-question .ques-options-dry.fbpp-host{position:relative!important}',
      'fb-local-question.fbpp-split{display:flex!important;align-items:flex-start;gap:12px}',
      'fb-local-question.fbpp-split>fb-ng-question-material{flex:0 0 42%!important;min-width:0;position:sticky;top:64px;align-self:flex-start;max-height:76vh;overflow-y:auto}',
      'fb-local-question.fbpp-split>fb-ng-choice-question{flex:1 1 auto!important;min-width:0}',
      // 手掌防误触（照 8270）：覆盖层对命中测试隐身——手指点选项/滚动原生直达页面；
      // 笔/鼠标在 window 捕获层按 pointerType 分流，setPointerCapture 到画布后照常书写。
      /* 高度由 sizeSheet() 按「题干宿主 → 整道题（含选项）」算出行内值：
         宿主 .ques-options-dry 只包题干，选项在它外面；画布原点仍是宿主左上角，
         只向下延伸，老笔迹的 x/y 一个都不用迁移。bottom:auto 让行内 height 生效。 */
      /* z-index 提到 2147481000：画布向下盖住选项后，笔迹必须压在选项文字之上才看得见
         （8270 同款处理）。canvas 空白处透明，不挡工具条/字母盒的显示与点击。 */
      '.fbpp-cover{position:absolute;left:0;right:0;top:0;bottom:auto;z-index:2147481000;pointer-events:none;touch-action:none;user-select:none;-webkit-user-select:none}',
      '.fbpp-cover canvas{display:block;width:100%;height:100%;pointer-events:none;touch-action:none}',
      /* 防误触开启时整片题目内容对命中隐身（8270 同款做法）：笔/手指都命不中原生 ABCD，
         粉笔的 :hover 阴影与数字标颜色不会再被笔尖带出来。脚本自己的工具条/字母盒/公式窗
         挂在题目内部，下面显式恢复命中，照常可点。 */
      '.fbpp-palm-on .fbpp-ink-root,.fbpp-palm-on .fbpp-ink-root *{pointer-events:none!important}',
      '.fbpp-palm-on .fbpp-ink-root .fbpp-bar,.fbpp-palm-on .fbpp-ink-root .fbpp-bar *,' +
      '.fbpp-palm-on .fbpp-ink-root .fbpp-lbox,.fbpp-palm-on .fbpp-ink-root .fbpp-lbox *,' +
      '.fbpp-palm-on .fbpp-ink-root .marvis-lbox,.fbpp-palm-on .fbpp-ink-root .marvis-lbox *,' +
      '.fbpp-palm-on .fbpp-ink-root .fbpp-formula,.fbpp-palm-on .fbpp-ink-root .fbpp-formula *{pointer-events:auto!important}',
      /* 每题工具条上的「关闭草稿」：只收起本题画布，题目内容恢复可点（工具条留在标题行，随时能开回来） */
      '.fbpp-cover.fbpp-off{display:none!important}',
      '.fbpp-bar.fbpp-bar-off button:not([data-act=draftoff]){display:none!important}',
      '.fbpp-bar{position:absolute;top:2px;right:6px;z-index:2147481100;display:flex;align-items:center;gap:4px;padding:4px 6px;background:rgba(255,255,255,.96);border:1px solid #d0d7de;border-radius:8px;font:12px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 1px 5px rgba(0,0,0,.14);flex-wrap:wrap;max-width:calc(100% - 12px)}',
      /* 新错题页的工具条挂进题目自带的粘性标题行（右侧留白），不压题干首行 */
      '.fbpp-bar.fbpp-bar-in-title{top:50%;transform:translateY(-50%);right:8px;flex-wrap:nowrap}',
      '.fbpp-bar button{border:1px solid #c8d1da;background:#fff;color:#333;border-radius:5px;padding:3px 7px;cursor:pointer;font:12px/1.2 inherit;white-space:nowrap}',
      '.fbpp-bar button:hover{background:#eef4fb}',
      '.fbpp-bar button.fbpp-on{background:#1a73e8;color:#fff;border-color:#1a73e8}',
      '.fbpp-bar .fbpp-dot{width:15px;height:15px;border-radius:50%;border:2px solid #fff;padding:0;box-shadow:0 0 0 1px #c8d1da}',
      '.fbpp-bar .fbpp-dot.fbpp-on{box-shadow:0 0 0 2px #1a73e8}',
      '.fbpp-bar .fbpp-sep{width:1px;height:16px;background:#d8dee4;margin:0 2px}',
      '.fbpp-lbox{position:absolute;top:2px;left:74px;z-index:2147481100;display:flex;align-items:center;gap:15px;padding:0;background:none;border:0;border-radius:0;box-shadow:none}',
      '.fbpp-lbox button{box-sizing:border-box;width:22px;height:22px;padding:0;border:1px solid #3b6ef0;color:#3b6ef0;background:#fff;border-radius:4px;cursor:pointer;font-size:12px;line-height:20px;text-align:center}',
      '.fbpp-lbox button:hover{background:#eef4fb}',
      '.fbpp-lbox button.fbpp-sel{background:#1a73e8;color:#fff}',
      '.fbpp-lbox button.fbpp-right{background:#1a9c5b;color:#fff;border-color:#1a9c5b}',
      '.fbpp-lbox button.fbpp-wrong{background:#e04343;color:#fff;border-color:#e04343}',
      '.fbpp-formula{position:absolute;z-index:2147481200;top:40px;right:6px;width:min(460px,94vw);max-height:72vh;overflow:auto;background:#fff;border:1px solid #c8d1da;border-radius:10px;padding:12px 14px;box-shadow:0 4px 18px rgba(0,0,0,.2);font:13px/1.6 inherit;color:#222}',
      '.fbpp-formula h4{margin:10px 0 4px;font-size:13px;font-weight:600;color:#1a73e8}',
      '.fbpp-formula p{margin:3px 0}',
      '.fbpp-formula .fbpp-close{float:right;border:0;background:#f0f2f5;border-radius:4px;padding:2px 8px;cursor:pointer}',
      /* 资料分析材料块：左右分栏（材料在左，草稿画布在右） */
      'div.ti-container.fb-material-block.fbpp-split>div.ti-content{display:flex!important;align-items:stretch;gap:10px}',
      'div.ti-container.fb-material-block.fbpp-split article.question-content{flex:1 1 50%!important;min-width:0}',
      'div.ti-container.fb-material-block.fbpp-split .fbpp-matpaper{flex:1 1 50%!important;min-width:0;position:relative;border:1px dashed #b9c6d4;border-radius:8px;background:#fff;min-height:220px}',
      /* ===== 资料分析全屏分栏看板 ===== */
      /* 看板模式：顶栏工具栏继续保留显示（进看板不再隐藏），看板 top 由 JS 动态跟随顶栏底部 */
      '.fbpp-board{position:fixed;left:0;right:0;top:120px;bottom:0;z-index:2147481900;display:flex;flex-direction:column;background:#f4f6f9}',
      '.fbpp-board-nav{flex:0 0 auto;display:flex;align-items:center;gap:6px;padding:6px 12px;background:#fff;border-bottom:1px solid #d8dee4;box-shadow:0 1px 4px rgba(0,0,0,.06);flex-wrap:wrap}',
      '.fbpp-board-nav .fbpp-bd-title{font:600 13px/1.2 inherit;color:#1a73e8;margin-right:6px}',
      '.fbpp-board-nav button{border:1px solid #c8d1da;background:#fff;color:#333;border-radius:6px;padding:5px 11px;cursor:pointer;font:13px/1.2 inherit;white-space:nowrap}',
      '.fbpp-board-nav button:hover{background:#eef4fb}',
      '.fbpp-board-nav button.fbpp-bd-on{background:#1a73e8;color:#fff;border-color:#1a73e8}',
      '.fbpp-board-nav .fbpp-bd-exit{margin-left:auto;background:#f5f7fa;color:#555}',
      '.fbpp-board-body{flex:1 1 auto;display:flex;min-height:0;gap:0}',
      // 左栏固定内边距（不参与正文 transform 缩放），材料不再贴边；box-sizing 保证百分比宽度含 padding
      '.fbpp-board-left{flex:0 0 42%;width:42%;box-sizing:border-box;padding:0 18px;overflow-y:auto;overflow-x:hidden;position:relative;background:#fafbfc;overscroll-behavior:contain}',
      // 可左右拖动的分隔条：命中带 12px，视觉 3px 细线 + 中间把手
      '.fbpp-bd-split{flex:0 0 12px;width:12px;position:relative;background:#eef1f5;cursor:col-resize;touch-action:none;user-select:none;z-index:5}',
      '.fbpp-bd-split:hover,.fbpp-bd-split.on{background:#dfe9f7}',
      '.fbpp-bd-split::before{content:"";position:absolute;top:0;bottom:0;left:5px;width:2px;background:#cbd5e1}',
      '.fbpp-bd-split:hover::before,.fbpp-bd-split.on::before{background:#1a73e8}',
      '.fbpp-bd-split::after{content:"";position:absolute;top:50%;left:2px;width:8px;height:34px;margin-top:-17px;border-radius:4px;background:#fff;border:1px solid #cbd5e1;box-shadow:0 1px 3px rgba(0,0,0,.12)}',
      '.fbpp-bd-split:hover::after,.fbpp-bd-split.on::after{border-color:#1a73e8}',
      '.fbpp-board-right{flex:1 1 auto;min-width:0;overflow-y:auto;overflow-x:hidden;position:relative;background:#fff;overscroll-behavior:contain}',
      '.fbpp-board-left>fb-ng-question-material,.fbpp-board-right>fb-local-question{display:block!important;width:100%!important}',
      /* 材料移进左栏后铺满、去掉内部层层缩进 */
      '.fbpp-board-left fb-ng-question-material{width:100%!important;max-height:none!important;height:auto!important;overflow:visible!important;margin:0!important}',
      '.fbpp-board-left .fb-question-material{width:100%!important;max-width:none!important;box-sizing:border-box!important;background:#fff!important}',
      '.fbpp-board-left article.material-content{width:100%!important;max-width:none!important;box-sizing:border-box!important;padding:14px 18px!important;font-size:15px!important;line-height:1.75!important}',
      '.fbpp-board-left article.material-content p{max-width:none!important;width:auto!important;margin:0 0 10px!important}',
      /* 子题移进右栏后：一次显示一道，题干+选项铺开 */
      '.fbpp-board-right>fb-local-question{margin:0 0 0!important;padding:0!important}',
      '.fbpp-board-right>fb-local-question.fbpp-split{display:block!important}',
      '.fbpp-board-right .options-title{max-width:none!important}',
      // 作答态子题内部自带材料副本，材料已在左栏显示，这里隐藏避免重复
      '.fbpp-board-right fb-ng-question-material{display:none!important}',
      // 材料区"弹出"按钮：进分栏后材料已固定在左栏，弹出按钮无意义，隐藏（退出看板自动恢复）
      '.fbpp-board-on .fbpp-hide-pop{display:none!important}',
      // 材料区顶部"材料"标题条：粉笔原生的一行浅灰标题（约占 70px 高），位于正文 article 之外、
      // 不参与一屏缩放，导致 article(锁一屏高)+标题条 超过左栏、必须下滚才看得全。看板内隐藏以腾出空间。
      '.fbpp-board-on .fbpp-hide-mattitle{display:none!important}',
      /* 看板两栏顶部预留工具行：正文从工具行下方开始，不再被撤销/ABCD 压住首行 */
      // 工具行只由 article 自己承担；外层 fb-ng 若再加 padding-top，会在隐藏标题条后
      // 多撑出 40px 导致一屏仍需下滚，故外层 padding 归零。
      '.fbpp-board-left article.material-content{padding-top:40px!important}',
      '.fbpp-board-left fb-ng-question-material{padding-top:0!important}',
      '.fbpp-board-right .fbpp-host{padding-top:44px!important}',
      /* 画布从工具行下方开始，不拦截顶部工具行 */
      '.fbpp-board .fbpp-cover{top:38px!important}',
      '.fbpp-board-right .fbpp-cover{top:42px!important}',
      /* 一屏缩放包裹层：只缩放正文，画布留在外层，坐标不受影响 */
      '.fbpp-fit-wrap{transform-origin:0 0;will-change:transform}',
      '.fbpp-fit-wrap.fbpp-fit-inner>*{max-width:none!important;box-sizing:border-box!important}',
      /* 右栏选项 2×2 网格：面积最大化，一屏放得下 */
      '.fbpp-board-right .fbpp-host ul.options,',
      '.fbpp-board-right .fbpp-host ul.theme-ques-options,',
      '.fbpp-board-right .fbpp-host .options{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr))!important;gap:8px 12px!important;width:100%!important;max-width:none!important;padding:0!important;margin:6px 0!important;list-style:none!important}',
      '.fbpp-board-right .fbpp-host ul.options>li,',
      '.fbpp-board-right .fbpp-host ul.theme-ques-options>li,',
      '.fbpp-board-right .fbpp-host .options>li{min-width:0!important;max-width:none!important;width:auto!important;box-sizing:border-box!important;margin:0!important}',
      /* 看板导航条里的字号滑块 / 一屏开关 / 公式按钮 */
      '.fbpp-board-nav .fbpp-bd-fs{display:inline-flex;align-items:center;gap:6px;padding:0 8px;border:1px solid #e2e8f0;border-radius:6px;background:#fbfcfe;color:#333;font:12px/1.2 inherit;white-space:nowrap}',
      '.fbpp-board-nav .fbpp-bd-fs input[type=range]{width:110px;accent-color:#1a73e8;cursor:pointer}',
      '.fbpp-board-nav .fbpp-bd-fs b{min-width:34px;text-align:center;color:#1a73e8;font-weight:600}',
      '.fbpp-board-nav [data-mf].fbpp-on{background:#1a73e8;color:#fff;border-color:#1a73e8}',
      /* 看板导航条并入顶栏后：去掉自身的白底/边框/阴影，作为顶栏里的一组融入进去 */
      '.fbpp-topbar .fbpp-board-nav{flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;padding:0;margin:0;background:transparent;border:0;box-shadow:none;flex-wrap:nowrap}',
      '.fbpp-topbar .fbpp-board-nav .fbpp-bd-title{color:#1a73e8}',
      /* ===== 全局常驻顶栏 ===== */
      '.fbpp-topbar{position:fixed;left:0;right:0;top:0;z-index:2147483200;display:flex;align-items:center;gap:5px;',
        'box-sizing:border-box;min-height:46px;padding:5px 10px;background:rgba(255,255,255,.98);',
        'border-bottom:1px solid #d0d7de;box-shadow:0 2px 8px rgba(0,0,0,.10);',
        'font:12px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;flex-wrap:wrap}',
      '.fbpp-topbar button{border:1px solid #c8d1da;background:#fff;color:#333;border-radius:6px;padding:5px 10px;',
        'cursor:pointer;font:12px/1.2 inherit;white-space:nowrap}',
      '.fbpp-topbar button:hover{background:#eef4fb}',
      '.fbpp-topbar button:disabled{opacity:.45;cursor:default}',
      '.fbpp-topbar button.fbpp-on{background:#1a73e8;color:#fff;border-color:#1a73e8}',
      '.fbpp-topbar .fbpp-dot{width:17px;height:17px;border-radius:50%;border:2px solid #fff;padding:0;',
        'box-shadow:0 0 0 1px #c8d1da}',
      '.fbpp-topbar .fbpp-dot.fbpp-on{box-shadow:0 0 0 2px #1a73e8}',
      '.fbpp-topbar .fbpp-sep{width:1px;height:20px;background:#d8dee4;margin:0 3px}',
      '.fbpp-topbar .fbpp-w{min-width:24px;padding:5px 6px;text-align:center}',
      '.fbpp-topbar .fbpp-wv{min-width:30px;text-align:center;color:#333;font:12px/1.2 inherit}',
      '.fbpp-topbar .fbpp-cur{margin-left:2px;padding:4px 9px;border-radius:6px;background:#eef4fb;color:#1a73e8;',
        'font-weight:600;white-space:nowrap}',
      '.fbpp-topbar .fbpp-sp{flex:1 1 auto}',
      /* 顶栏让位由 JS 动态测量粉笔原生贴顶条后设置（写死值会压住固定页头） */
      'body.fbpp-has-topbar{padding-top:60px}',
      /* 顶栏上的公式按钮高亮（两颗：百化分 / 公式） */
      '.fbpp-topbar [data-mf].fbpp-on{background:#1a73e8;color:#fff;border-color:#1a73e8}',
      /* ===== 公式/百化分弹出速查窗（移植自 8270） ===== */
      '.fbpp-mf{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2147483310;',
        'display:none;flex-direction:column;box-sizing:border-box;width:min(97vw,1180px);height:auto;',
        'max-height:min(90vh,780px);background:#fff;border:1px solid #D8E2F4;border-radius:14px;overflow:hidden;',
        'box-shadow:0 14px 44px rgba(20,40,90,.24);color:#243044;',
        'font:400 13px/1.5 -apple-system,"PingFang SC",sans-serif;touch-action:auto}',
      '.fbpp-mf.on{display:flex}',
      '.fbpp-mf .mf-head{display:flex;align-items:center;gap:10px;height:44px;flex:0 0 auto;padding:0 10px 0 14px;',
        'border-bottom:1px solid #E6ECF7;background:#F7F9FE}',
      '.fbpp-mf .mf-title{font:700 14px/1 -apple-system,"PingFang SC",sans-serif;color:#1B3A82;flex:0 0 auto}',
      '.fbpp-mf .mf-sp{flex:1 1 auto}',
      '.fbpp-mf .mf-x{width:30px;height:30px;flex:0 0 auto;border:0;border-radius:8px;background:transparent;',
        'color:#5C6775;font:600 18px/1 -apple-system,sans-serif;cursor:pointer}',
      '.fbpp-mf .mf-x:active{background:#E9EEF9}',
      '.fbpp-mf .mf-page{display:none;flex:0 1 auto;min-height:0;padding:.9em 1.2em 1.05em;box-sizing:border-box;',
        'overflow:hidden;font-size:var(--mf-k,13px)}',
      '.fbpp-mf .mf-page.on{display:block}',
      '.fbpp-mf .mf-tip{font-size:.92em;color:#6B7684;background:#F4F7FE;border-radius:8px;padding:.55em .75em}',
      '.fbpp-mf .mf-foot{margin-top:.75em}',
      '.fbpp-mf .mf-sym{margin-top:.6em;font-size:.88em;padding:.4em .6em}',
      '.fbpp-mf .mf-sec{font-weight:600;font-size:.96em;color:#2F5BEA;margin:.8em 0 .55em;padding-left:.5em;',
        'border-left:3px solid #2F5BEA}',
      '.fbpp-mf .mf-grid4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:0 .9em;align-items:start}',
      '.fbpp-mf table{width:auto;min-width:7.8em;justify-self:start;border-collapse:collapse;font-size:1.04em}',
      '.fbpp-mf th,.fbpp-mf td{padding:.1em .3em;border-bottom:1px solid #F0F3F9;white-space:nowrap}',
      '.fbpp-mf th{color:#8A929B;font-weight:600;text-align:left;font-size:.92em}',
      '.fbpp-mf td.mf-f{color:#243044}',
      '.fbpp-mf td.mf-p{color:#2F5BEA;text-align:left}',
      '.fbpp-mf .mf-grid4 .mf-frac{font-size:.76em}',
      '.fbpp-mf .mf-wall{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:0 .9em;align-items:start}',
      '.fbpp-mf .mf-col{min-width:0}',
      '.fbpp-mf .mf-grp{margin-bottom:.55em}',
      '.fbpp-mf .mf-gt{font-weight:600;font-size:.96em;color:#2F5BEA;padding-left:.5em;border-left:3px solid #2F5BEA;margin-bottom:.3em}',
      '.fbpp-mf .mf-eq{font-size:1em;line-height:1.32;padding:.15em 0;border-bottom:1px solid #F0F3F9;color:#1B3A82}',
      '.fbpp-mf .mf-eq > b{font-weight:600;font-size:.92em;color:#5C6775;margin-right:.4em}',
      '.fbpp-mf .mf-eq.txt{font-size:.92em;line-height:1.3;color:#3C464F}',
      '.fbpp-mf .mf-eq.txt > b{font-size:.88em}',
      '.fbpp-mf .mf-eq small{font-size:.85em;color:#8A929B}',
      '.fbpp-mf .mf-frac{display:inline-flex;flex-direction:column;align-items:stretch;vertical-align:middle;',
        'text-align:center;font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;',
        'font-variant-numeric:tabular-nums;font-size:.82em;line-height:1.12;margin:0 2px;color:#1B3A82}',
      '.fbpp-mf .mf-frac i{font-style:normal;font-size:1em;color:inherit;margin:0;padding:0 3px 1px}',
      '.fbpp-mf .mf-frac b{font-weight:400;font-size:1em;color:inherit;margin:0;border-top:1px solid currentColor;',
        'padding:1px 3px 0}',
      '@media (max-width:900px){.fbpp-mf .mf-wall{grid-template-columns:repeat(2,minmax(0,1fr))}',
        '.fbpp-mf .mf-page{overflow-y:auto;touch-action:pan-y}}',
      '@media (max-width:620px){.fbpp-mf .mf-grid4{grid-template-columns:repeat(2,minmax(0,1fr))}}'
    ].join('\n');
    document.head.appendChild(s);
  }

  /* ============ 3. 笔迹核心（Catmull-Rom + 坐标 + coalesced events） ============
   * 坐标约定 v2：x 为横向归一化(0-1)，y 为相对宿主顶部的 CSS 像素。
   *   —— 作答前后画布高度会变，若 y 也归一化会随高度缩放导致笔迹上下漂移；
   *      题干相对宿主顶部恒为 32px，故 y 用绝对 CSS px 可把笔迹锚定在题面上。
   * v1（历史数据）：x、y 均为归一化(0-1)，加载时迁移为 v2。
   */
  var COORD_V = 2;
  function loadStrokes(key) {
    try {
      var raw = localStorage.getItem(LS_PREFIX + key);
      if (!raw) return { strokes: [], ver: COORD_V };
      var d = JSON.parse(raw);
      if (!d || !Array.isArray(d.strokes)) return { strokes: [], ver: COORD_V };
      // bax/bay：笔迹基准锚点（CSS px）。回放位移 = 当前锚点 - 基准锚点，
      // 作答前后题号/背景/判分样式导致正文位移时，笔迹自动跟着正文走。
      var bax = d.bax == null ? NaN : +d.bax, bay = d.bay == null ? NaN : +d.bay;
      if (!isFinite(bax)) bax = NaN;
      if (!isFinite(bay)) bay = NaN;
      return { strokes: sanitize(d.strokes), ver: (d.v === 2 ? 2 : 1), bax: bax, bay: bay };
    } catch (e) { return { strokes: [], ver: COORD_V }; }
  }
  function sanitize(strokes) {
    var out = [];
    for (var i = 0; i < strokes.length; i++) {
      var s = strokes[i];
      if (s && (s.__clear || s.__erase)) { out.push(s); continue; }
      if (!s || !s.length) continue;
      var pts = [];
      for (var j = 0; j < s.length; j++) {
        var p = s[j];
        if (!p || p.length < 2) continue;
        var x = +p[0], y = +p[1];
        if (!isFinite(x) || !isFinite(y)) continue;
        pts.push([x, y]);
      }
      if (pts.length < 1) continue;
      out.push(pts);
    }
    return out;
  }
  var saveTimers = {};
  function scheduleSave(sh) {
    if (saveTimers[sh.key]) clearTimeout(saveTimers[sh.key]);
    saveTimers[sh.key] = setTimeout(function () {
      saveTimers[sh.key] = 0;
      try {
        var arr = sh.strokes.slice(-MAX_STROKES).map(function (s) {
          if (s && (s.__clear || s.__erase)) return s;
          return s && s.slice ? s.slice(-MAX_POINTS) : s;
        });
        localStorage.setItem(LS_PREFIX + sh.key, JSON.stringify({ v: COORD_V, strokes: arr, bax: sh.bax, bay: sh.bay }));
      } catch (e) {}
    }, SAVE_DELAY);
  }
  function flushAll() {
    Object.keys(saveTimers).forEach(function (k) { if (saveTimers[k]) { clearTimeout(saveTimers[k]); saveTimers[k] = 0; } });
    sheets.forEach(function (sh) {
      try { localStorage.setItem(LS_PREFIX + sh.key, JSON.stringify({ v: COORD_V, strokes: sh.strokes.slice(-MAX_STROKES), bax: sh.bax, bay: sh.bay })); } catch (e) {}
    });
  }

  function penPoint(canvas, e) {
    var r = canvas.getBoundingClientRect();
    var sx = r.width ? canvas.width / r.width : 1;
    var sy = r.height ? canvas.height / r.height : 1;
    return { x: (e.clientX - r.left) * sx, y: (e.clientY - r.top) * sy };
  }
  function penCoalesce(e) {
    try { if (typeof e.getCoalescedEvents === 'function') { var l = e.getCoalescedEvents(); if (l && l.length) return l; } } catch (err) {}
    return [e];
  }
  function penStyle(ctx) {
    ctx.strokeStyle = brushColor;
    ctx.lineWidth = 4 * brushWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
  }
  function penDot(ctx, x, y) {
    if (!ctx || !isFinite(x) || !isFinite(y)) return;
    ctx.fillStyle = brushColor;
    ctx.beginPath(); ctx.arc(x, y, 2 * brushWidth, 0, Math.PI * 2); ctx.fill();
  }
  function penAdvance(ctx, pts, done) {
    var n = pts.length, d = done || 0;
    while (d + 2 <= n - 1) {
      var p0 = d > 0 ? pts[d - 1] : pts[d], p1 = pts[d], p2 = pts[d + 1];
      var p3 = d + 2 <= n - 1 ? pts[d + 2] : pts[d + 1];
      var c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
      var c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
      ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.bezierCurveTo(c1x, c1y, c2x, c2y, p2.x, p2.y); ctx.stroke();
      d++;
    }
    return d;
  }
  function penFinalize(ctx, pts) {
    var n = pts.length;
    if (n < 2) return;
    if (n === 2) { ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); ctx.lineTo(pts[1].x, pts[1].y); ctx.stroke(); return; }
    var p0 = pts[n - 3], p1 = pts[n - 2], p2 = pts[n - 1];
    var p3 = { x: p2.x + (p2.x - p1.x), y: p2.y + (p2.y - p1.y) };
    var c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
    var c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
    ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.bezierCurveTo(c1x, c1y, c2x, c2y, p2.x, p2.y); ctx.stroke();
  }
  /* ---- 内容锚定：作答前后粉笔会更换题目组件（题号、粉色题干底、判分圈），
         正文在 host 内的起点会整体位移。笔迹若只锚在画布左上角就会错位。
         做法：存笔迹时扣掉当前位移，回放时加上「新锚点 - 旧锚点」的累计位移。 ---- */
  // 取 host 里【第一段正文文字】的行盒左上角（视口 CSS px）作为内容锚点。
  // 不能量容器 top：作答后粉笔会在容器里插判分条/题号块，容器 top 变了而文字没动，
  // 用容器做锚点会把整张草稿错误地往下推。文字行位置只跟题干文字本身走。
  function contentAnchor(sh) {
    var h = sh && sh.host;
    if (!h) return null;
    // 收窄到「题干元素内部」：新错题页的题干是 .fp-ts-stem，作答后判分条会插在它的
    // 兄弟位置（不在 stem 里），锚点就不会被「回答正确」这类文字顶走。
    // 按由窄到宽逐个找，不能用逗号选择器（querySelector 返回文档序第一个，宽的会先命中）。
    var scope = h;
    if (h.querySelector) {
      var order = ['.fp-ts-stem', 'article.question-content', '.question-content'];
      for (var k = 0; k < order.length; k++) {
        var cand = h.querySelector(order[k]);
        if (cand) { scope = cand; break; }
      }
    }
    var walker = document.createTreeWalker
      ? document.createTreeWalker(scope, 4 /* SHOW_TEXT */, null, false) : null;
    var node;
    while (walker && (node = walker.nextNode())) {
      if (!node.nodeValue || !node.nodeValue.replace(/\s/g, '')) continue;
      var raw = node.nodeValue.replace(/\s+/g, '');
      // 只认“真正的正文”：作答瞬间粉笔会插入题号「7.」「单选题」「正确答案」这类短文本，
      // 若把它们当锚点，锚点位置整体换一个（甚至换行），草稿就会被推一下。
      if (raw.length < 4) continue;
      if (/^(答案|解析|正确|我的|考点|来源|题型|正确率|易错项|笔记|收藏|单选题|多选题|判断题|不定项|回答|作答|你的|得分|用时|已答|未答)/.test(raw)) continue;
      var p = node.parentElement;
      if (!p) continue;
      if (p.closest && p.closest('.fbpp-bar,.fbpp-lbox,.fbpp-formula,.fbpp-cover')) continue;
      // 判分/解析块里的文字会随作答插入，位置与题干无关，一律不当锚点
      if (p.closest && p.closest('[class*="solution"],[class*="analysis"],[class*="answer"],[class*="judge"],[class*="result"]')) continue;
      try {
        var cs = getComputedStyle(p);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      } catch (e) {}
      try {
        var rg = document.createRange();
        rg.setStart(node, 0);
        rg.setEnd(node, 1);
        var r = rg.getBoundingClientRect();
        if (r.width || r.height) return { x: r.left, y: r.top };
      } catch (e) {}
    }
    var er = scope.getBoundingClientRect();
    return { x: er.left, y: er.top };
  }
  // 量锚点相对画布左上角的 CSS 像素偏移；量不到就保留上次值（组件换掉瞬间 rect 会暂时为 0）。
  // 笔迹整体位移 = 当前锚点 - 基准锚点 - 累计噪声。
  // 作答后粉笔会在题干上方插判分条/题号，字号行高微变会让锚点抖几像素（用户看到的
  // 就是草稿被轻轻推一下）。因此小于 ANCHOR_DEAD 的抖动全部记进 noise 抵掉，画面不动；
  // 只有累计位移够大（真重排）才一次性计入，笔迹跟着正文走。
  var ANCHOR_DEAD = 12;
  function inkShift(sh) {
    var bx = isFinite(sh.bax) ? sh.bax : (sh.ax || 0);
    var by = isFinite(sh.bay) ? sh.bay : (sh.ay || 0);
    return { x: (sh.ax || 0) - bx - (sh.noiseX || 0), y: (sh.ay || 0) - by - (sh.noiseY || 0) };
  }
  function measureAnchor(sh) {
    if (!sh || !sh.canvas) return;
    var cr = sh.canvas.getBoundingClientRect();
    var ae = contentAnchor(sh);
    if (!ae || !cr.width || !cr.height) return;
    var nx = ae.x - cr.left, ny = ae.y - cr.top;
    if (!isFinite(sh.bax)) {
      sh.ax = sh.bax = nx; sh.ay = sh.bay = ny;
      sh.noiseX = 0; sh.noiseY = 0;
      scheduleSave(sh);
      return;
    }
    var ix = nx - (sh.ax || 0), iy = ny - (sh.ay || 0);
    if (!ix && !iy) return;
    sh.ax = nx; sh.ay = ny;
    sh.noiseX = (sh.noiseX || 0) + ix;
    sh.noiseY = (sh.noiseY || 0) + iy;
    if (Math.abs(sh.noiseX) >= ANCHOR_DEAD || Math.abs(sh.noiseY) >= ANCHOR_DEAD) {
      // 确认为真实重排：把累计位移一次性计入，笔迹跟着正文走
      sh.noiseX = 0; sh.noiseY = 0;
      replay(sh); scheduleSave(sh);
    }
  }
  // 组件被 Angular 换掉时：笔迹/撤销栈与基准锚点原样迁移。
  // 新宿主的锚点由 measureAnchor 量出，回放时自动算位移，无需手工累加。
  function migrateSheet(oldSh, newSh) {
    if (!oldSh || !newSh || oldSh === newSh) return;
    // 正在写的时候组件被换掉：旧 sheet 的半截笔不能跟过去（坐标已失效），
    // 必须收掉这一笔，否则 window 路由还在往旧画布喂点、新画布一个点都没有。
    if (inkSh === oldSh) {
      if (oldSh.abortPen) oldSh.abortPen();
      inkSh = null; inkSwallowClick = false;
    }
    newSh.strokes = oldSh.strokes;
    newSh.at = oldSh.at;
    newSh.ver = oldSh.ver;
    newSh.mode = oldSh.mode;
    newSh.bax = oldSh.bax; newSh.bay = oldSh.bay;
    if (activeSh === oldSh) activeSh = newSh;
    measureAnchor(newSh);
    replay(newSh); scheduleSave(newSh); syncBar();
  }
  function replay(sh) {
    var cv = sh.canvas, ctx = sh.ctx;
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    var w = cv.width, h = cv.height, dpr = sh.dpr || 1, ver = sh.ver || 1;
    // 内容锚定：当前正文位置相对笔迹基准的位移（已扣掉抖动噪声），作答前后自动对位
    var shift = inkShift(sh);
    var sx = shift.x * dpr, sy = shift.y * dpr;
    function py(ny) { return ver === 2 ? ny * dpr : ny * h; }
    for (var i = 0; i < sh.at && i < sh.strokes.length; i++) {
      var s = sh.strokes[i];
      if (!s) continue;
      if (s.__clear) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, w, h); continue; }
      // 每笔先套内容锚定位移，再画；drawErase 内部 save/restore 会回到这个变换
      ctx.setTransform(1, 0, 0, 1, sx, sy);
      if (s.__erase && s.pts) { drawErase(ctx, s.pts, w, h, dpr, ver); continue; }
      if (!s.length) continue;
      if (s.length === 1) { penStyle(ctx); penDot(ctx, s[0][0] * w, py(s[0][1])); continue; }
      var px = [];
      for (var j = 0; j < s.length; j++) px.push({ x: s[j][0] * w, y: py(s[j][1]) });
      penStyle(ctx); penAdvance(ctx, px, 0); penFinalize(ctx, px);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
  // 橡皮：destination-out 把经过处的笔迹擦掉（笔宽比书写粗一些）
  var ERASE_W = 22;
  function eraseStyle(ctx) {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.strokeStyle = 'rgba(0,0,0,1)';
    ctx.fillStyle = 'rgba(0,0,0,1)';
    ctx.lineWidth = ERASE_W * brushWidth;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  }
  function drawErase(ctx, ptsNorm, w, h, dpr, ver) {
    if (!ptsNorm || !ptsNorm.length) return;
    ctx.save();
    eraseStyle(ctx);
    var py = function (ny) { return ver === 2 ? ny * dpr : ny * h; };
    var px = [];
    for (var j = 0; j < ptsNorm.length; j++) px.push({ x: ptsNorm[j][0] * w, y: py(ptsNorm[j][1]) });
    if (px.length === 1) { ctx.beginPath(); ctx.arc(px[0].x, px[0].y, ERASE_W * brushWidth / 2, 0, Math.PI * 2); ctx.fill(); }
    else {
      ctx.beginPath(); ctx.moveTo(px[0].x, px[0].y);
      for (var k = 1; k < px.length; k++) ctx.lineTo(px[k].x, px[k].y);
      ctx.stroke();
    }
    ctx.restore();
  }
  /* ---- 8270 同款：一笔之内的指针归属与去重（治 iPad 双指针流 / 中途换 id / 重复采样） ----
     Apple Pencil 在 iPadOS 上会同时冒出 pen 与 touch 两路指针流，同一批物理采样投递两遍；
     第三方 WebView 还会中途换 pointerId。若来者不拒，点序变成 A,B,A,B…，样条来回重描，
     再加上 strict id 匹配把后半段丢掉，屏幕上就是「断断续续的短线」。这里照 8270 的
     fpStrokeOwns / fpStrokeDup 做最小移植：一笔只认本笔认领过的指针；别的 id 只有它自己
     没 down 过（浏览器换 id）才认领；同一物理坐标 1px 内只收一次。 */
  var inkDownIds = {};   // 全局旁观：哪些 pointerId 自己 down 过（用来分辨换 id 与第二指针）
  function inkOwns(st, e) {
    if (!st || !e) return false;
    var id = e.pointerId;
    if (id === undefined || id === null) return true;
    if (!st.ids) st.ids = {};
    if (st.ids[id]) return true;               // 本笔已认领
    if (inkDownIds[id]) return false;          // 自己 down 过的第二指针（手掌/另一支笔）→ 拒
    st.ids[id] = true;                          // 中途换 id → 认领
    return true;
  }
  function inkEnds(st, e) {
    if (!st) return false;
    if (!e) return true;
    var id = e.pointerId;
    if (id === undefined || id === null) return true;
    return !!(st.ids && st.ids[id]);           // 只认本笔认领过的指针收笔
  }
  function inkDup(st, p) {
    if (!st || !p) return false;
    if (!st.seen) { st.seen = {}; st.seenKeys = []; }
    if (st.last) {
      var dx = p.x - st.last.x, dy = p.y - st.last.y;
      if (dx * dx + dy * dy < 0.36) return true;   // 0.6px 内 = 抖动重复
    }
    var k = Math.round(p.x * 2) + ',' + Math.round(p.y * 2);
    if (st.seen[k]) return true;
    st.seen[k] = 1; st.seenKeys.push(k);
    if (st.seenKeys.length > 256) { delete st.seen[st.seenKeys.shift()]; }
    return false;
  }
  function attachPen(sh) {
    var canvas = sh.canvas, ctx = sh.ctx;
    var drawing = false, pts = [], last = null, done = 0, pid = null, st = null;
    // 鼠标「单击」（按下后几乎没移动）不算落墨，改成点击穿透：
    // 防误触开着时题目区对命中隐身，里面的解析视频 / 链接 / 按钮鼠标点不动，
    // 所以要靠这里把这一下点击转交给页面元素。拖动作画不受影响。
    var clickLike = false, downAt = null;
    var CLICK_SLOP = 4;   // CSS 像素：移动超过这个距离就认定是在写，不是点
    // 落笔/移动/收笔入口全部由 window 捕获层调用（见 installPenRouter），
    // 不再依赖 setPointerCapture 一定成功——iPad Safari 上捕获到 pointer-events:none
    // 的画布后 move/up 会丢，只剩起笔那一个点，正是「写不出连贯字」的根因。
    sh.penDown = function (e) {
      if (drawing) return false;
      setActive(sh);
      if (e.pointerType === 'mouse' && e.button !== 0) return false;
      drawing = true; pid = e.pointerId;
      try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
      last = penPoint(canvas, e); pts = [last]; done = 0;
      // 鼠标画笔画模式：先不落点，等移动超过阈值再真正起笔（否则单击会留一个墨点）
      clickLike = (e.pointerType === 'mouse' && sh.mode !== 'erase');
      downAt = { x: e.clientX, y: e.clientY };
      var ids = {}; ids[pid] = true;
      st = { ids: ids, seen: {}, seenKeys: [], last: { x: last.x, y: last.y }, t0: Date.now() };
      if (sh.mode === 'erase') { ctx.save(); eraseStyle(ctx); ctx.beginPath(); ctx.moveTo(last.x - ERASE_W * brushWidth / 2, last.y); ctx.lineTo(last.x + ERASE_W * brushWidth / 2, last.y); ctx.stroke(); ctx.restore(); }
      else if (!clickLike) { penDot(ctx, last.x, last.y); penStyle(ctx); }
      else { penStyle(ctx); }
      e.preventDefault(); e.stopPropagation();
      return true;
    };
    sh.penMove = function (e) {
      if (!drawing) return;
      if (!inkOwns(st, e)) return;
      if (clickLike) {
        if (Math.abs(e.clientX - downAt.x) > CLICK_SLOP || Math.abs(e.clientY - downAt.y) > CLICK_SLOP) clickLike = false;
        else return;   // 还在「点按」的抖动范围内：既不落墨也不拦事件
      }
      var evs = penCoalesce(e);
      if (sh.mode === 'erase') {
        // 用「上一采样点 → 当前采样点」连续描边擦除，必须在更新 last 之前取起点
        ctx.save(); eraseStyle(ctx);
        ctx.beginPath(); ctx.moveTo(last.x, last.y);
        for (var q = 0; q < evs.length; q++) {
          var ep = penPoint(canvas, evs[q]);
          ctx.lineTo(ep.x, ep.y);
          if (Math.sqrt((ep.x - last.x) ** 2 + (ep.y - last.y) ** 2) >= 0.35) {
            pts.push(ep); last = ep; st.last = { x: ep.x, y: ep.y };
          }
        }
        ctx.stroke(); ctx.restore();
      } else {
        for (var k = 0; k < evs.length; k++) {
          var p = penPoint(canvas, evs[k]);
          var dx = p.x - last.x, dy = p.y - last.y;
          if (Math.sqrt(dx * dx + dy * dy) >= 0.35) {
            if (inkDup(st, p)) continue;
            pts.push(p); last = p; st.last = { x: p.x, y: p.y };
          }
        }
        done = penAdvance(ctx, pts, done);
      }
      e.preventDefault(); e.stopPropagation();
    };
    sh.penUp = function (e) {
      if (!drawing) return false;
      if (!inkEnds(st, e)) return false;
      drawing = false; pid = null;
      if (clickLike) {
        // 只是点了一下：不落墨，把这一下交给页面（解析视频 / 链接 / 按钮）
        clickLike = false;
        var cx = e.clientX, cy = e.clientY;
        pts = []; last = null; done = 0; st = null;
        passClickThrough(cx, cy);
        return true;   // 吞掉浏览器随后那条合成 click，避免同一次点击触发两回
      }
      if (pts.length >= 1) {
        var w = canvas.width || 1, dpr = sh.dpr || 1;
        var shiftNow = inkShift(sh);
        var offX = shiftNow.x * dpr;
        var offY = shiftNow.y * dpr;
        sh.strokes.length = sh.at;
        // v2: x 横向归一化, y 为 CSS 像素；存储时扣掉锚点累计位移，回放再加回
        var norm = pts.map(function (p) { return [(p.x - offX) / w, (p.y - offY) / dpr]; });
        if (sh.mode === 'erase') sh.strokes.push({ __erase: true, pts: norm });
        else { if (pts.length >= 2) penFinalize(ctx, pts); sh.strokes.push(norm); }
        sh.at = sh.strokes.length;
        scheduleSave(sh); syncBar(sh);
      }
      pts = []; last = null; done = 0; st = null;
      return true;
    };
    sh.abortPen = function () { drawing = false; pid = null; pts = []; last = null; done = 0; st = null; clickLike = false; };
  }
  // 手掌防误触路由（照 8270 fp 层）：覆盖层 pointer-events:none 对命中隐身。
  // 关键差异：起笔、移动、收笔【全部】挂在 window 捕获层——不依赖 setPointerCapture 成功。
  // 之前只在 window 接 pointerdown、move/up 留在 pointer-events:none 的 canvas 上，
  // iPad Safari 一捕获就把后续采样吞掉，只剩起笔那一个点 = 断笔。现在整段笔程都由
  // window 兜住，捕获成功只是锦上添花。
  var penSeen = false;       // 本会话是否见过真正的 pointerType=pen（用来认「把笔报成 touch」的设备）
  var inkSh = null;          // 当前笔程归属的 sheet
  var inkSwallowClick = false; // 收笔后只吞【紧接着一次】合成 click，不误伤之后的正常点击
  var palmClickBlock = false;  // 手掌按在题目区域后吞【紧接着一次】合成 click
  var OWN_UI_SEL = '';       // start() 里拼上 TOPBAR_ID
  // 落点是否落在某张画布内（画布已扩到整道题，含 ABCD 选项）。
  // 防误触的「生效区域」就用它界定：区域内手指全拦，区域外（两边空白）放行滚动。
  // 落点上方是否压着「别人的」草稿画布。只认高层覆盖物（自身或近亲 z-index>=1000、
  // 面积够大），题内的图表 canvas 不受影响。命中就说明这一笔该归对方，我们别抢。
  function foreignInkOnTop(x, y) {
    var all = document.querySelectorAll('canvas');
    for (var i = 0; i < all.length; i++) {
      var c = all[i];
      if (!c.isConnected || (c.closest && c.closest('.fbpp-cover'))) continue;  // 自己的画布
      var cs;
      try { cs = getComputedStyle(c); } catch (e) { continue; }
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      var z = 0;
      for (var n = c, k = 0; n && k < 4; n = n.parentElement, k++) {   // 画布常见是 z:auto，靠容器抬层
        var zc = parseInt(getComputedStyle(n).zIndex, 10);
        if (isFinite(zc) && zc > z) z = zc;
      }
      if (z < 1000) continue;
      var r = c.getBoundingClientRect();
      if (r.width * r.height < 20000) continue;
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
    }
    return false;
  }
  // 页面上是否已有「别人的草稿画布」：占屏够大 + 层级够高（比如 8270「粉笔自动全开草稿」）。
  // 两套草稿叠在一页时，笔迹归谁、点谁的清除都会有歧义 —— 命中就整页让位。
  function foreignDraftLayer() {
    var all = document.querySelectorAll('canvas');
    var vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    var minArea = Math.max(120000, vw * vh * 0.15);
    for (var i = 0; i < all.length; i++) {
      var c = all[i];
      if (!c.isConnected || (c.closest && c.closest('.fbpp-cover'))) continue;   // 自己的画布不算
      var cs;
      try { cs = getComputedStyle(c); } catch (e) { continue; }
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      var z = 0;
      for (var n = c, k = 0; n && k < 4; n = n.parentElement, k++) {   // 画布常是 z:auto，靠容器抬层
        var zc = parseInt(getComputedStyle(n).zIndex, 10);
        if (isFinite(zc) && zc > z) z = zc;
      }
      if (z < 1000) continue;
      var r = c.getBoundingClientRect();
      if (r.width * r.height < minArea) continue;
      return c;
    }
    return null;
  }
  // 让位：把本脚本已经挂上去的东西全部撤干净，之后不再挂载。
  function yieldPage() {
    if (yielded) return;
    yielded = true;
    try { if (board) exitBoard(); } catch (e) {}
    sheets.slice().forEach(function (sh) {
      try { if (sh.cover) sh.cover.remove(); if (sh.bar) sh.bar.remove(); } catch (e) {}
      if (sh.host) { try { sh.host.classList.remove('fbpp-host'); } catch (e2) {} delete sh.host.__fbppSheet; }
    });
    sheets = [];
    // 兜底清干净：.fbpp-cover / .fbpp-bar 是本脚本专有类名，残留的一律拆掉
    document.querySelectorAll('.fbpp-cover,.fbpp-bar').forEach(function (el) { el.remove(); });
    document.querySelectorAll('.fbpp-host').forEach(function (el) { el.classList.remove('fbpp-host'); delete el.__fbppSheet; });
    document.querySelectorAll('.fbpp-lbox,.fbpp-formula').forEach(function (el) { el.remove(); });
    document.querySelectorAll('.fbpp-split').forEach(function (el) { el.classList.remove('fbpp-split'); });
    if (topbar) { try { topbar.remove(); } catch (e) {} topbar = null; }
    document.body.classList.remove('fbpp-has-topbar', 'fbpp-board-on', 'fbpp-palm-on');
    document.body.style.removeProperty('padding-top');
    try { console.info('[粉笔错题页草稿纸] 资料分析页已有其他草稿画布（如「粉笔自动全开草稿」），本页让位；其它题型照常挂载。'); } catch (e) {}
  }
  function hitSheetAt(x, y) {    for (var i = sheets.length - 1; i >= 0; i--) {
      var sh = sheets[i];
      if (!sh.canvas || !sh.canvas.isConnected) continue;
      var r = sh.canvas.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return sh;
    }
    return null;
  }
  // 鼠标单击穿透：防误触开着时题目区被设成 pointer-events:none，命中会落到 body，
  // 解析视频、题目里的链接/按钮就点不动。这里临时撤掉隐身层量一次真实落点，
  // 再把 click 派发给它（Angular 的 (click) 靠冒泡也能接住）。
  function passClickThrough(x, y) {
    var body = document.body, wasPalm = body.classList.contains('fbpp-palm-on');
    if (wasPalm) body.classList.remove('fbpp-palm-on');
    var el = null;
    try { el = document.elementFromPoint(x, y); } catch (e) {}
    if (wasPalm) body.classList.add('fbpp-palm-on');
    if (!el || el === body || el === document.documentElement) return false;
    if (el.closest && el.closest('#' + TOPBAR_ID + ',.fbpp-cover,.fbpp-bar,.fbpp-lbox,.fbpp-formula,.fbpp-board')) return false;
    try {
      if (typeof el.click === 'function') el.click();
      else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    } catch (e) { return false; }
    return true;
  }
  function installPenRouter() {
    OWN_UI_SEL = '#' + TOPBAR_ID + ',.fbpp-bar,.fbpp-lbox,.fbpp-board-nav,.fbpp-bd-split,.fbpp-formula';
    // 旁观：记下哪些 pointerId 自己 down 过（inkOwns 据此分辨「浏览器换 id」与「手掌第二指针」）
    ownOn(window, 'pointerdown', function (e) {
      if (e.pointerId !== undefined && e.pointerId !== null) inkDownIds[e.pointerId] = true;
    }, true);
    ownOn(window, 'pointermove', function (e) {
      if (inkSh && inkSh.penMove) inkSh.penMove(e);
    }, true);
    ['pointerup', 'pointercancel'].forEach(function (ty) {
      ownOn(window, ty, function (e) {
        if (!inkSh) return;
        if (inkSh.penUp(e)) { inkSh = null; inkSwallowClick = true; }
      }, true);
    });
    // 题目区域的手指手势一律在捕获层拦掉：不落墨、也不让原生页面收到（点不到 ABCD）。
    // touchstart 是 8270 的双保险——只拦 pointerdown 时，部分浏览器仍会合成 click 选中选项。
    // 画布外（两边空白）直接放行，手指照常滚动/点击。
    ownOn(document, 'touchstart', function (e) {
      if (!(passMode && penSeen)) return;
      var t0 = e.touches && e.touches[0];
      if (!t0) return;
      var el = e.target;
      if (el && el.closest && el.closest(OWN_UI_SEL)) return;  // 字母盒/工具条等自己的控件照常可点
      if (!hitSheetAt(t0.clientX, t0.clientY)) return;         // 画布外放行
      if (e.cancelable) { e.preventDefault(); e.stopPropagation(); }
    }, { capture: true, passive: false });
    // touchmove：书写中，或手指按在题目区域内 → 拦（不滚页面，防笔流被手势仲裁掐断）；
    // 画布外放行 → 可以滑两边空白往下滚。
    ownOn(document, 'touchmove', function (e) {
      var t0 = e.touches && e.touches[0];
      var inside = t0 && hitSheetAt(t0.clientX, t0.clientY);
      if (!inkSh && !inside) return;
      if (e.cancelable) { e.preventDefault(); e.stopPropagation(); }
    }, { capture: true, passive: false });
    ownOn(document, 'wheel', function (e) {
      if (!inkSh) return;
      if (e.cancelable) { e.preventDefault(); e.stopPropagation(); }
    }, { capture: true, passive: false });
    // 只吞【紧接着一记】合成 click（收笔 / 手掌按题目区域各一种来源），不误伤之后的正常点击。
    ownOn(document, 'click', function (e) {
      if (!inkSwallowClick && !palmClickBlock) return;
      inkSwallowClick = false; palmClickBlock = false;
      var el = e.target;
      if (el && el.closest && el.closest(OWN_UI_SEL)) return;
      e.preventDefault(); e.stopPropagation();
    }, true);
    ownOn(window, 'pointerdown', function (e) {
      var t = e.pointerType || 'mouse';
      if (t === 'pen') penSeen = true;
      inkSwallowClick = false;                             // 上一笔的合成 click 已过期
      palmClickBlock = false;                              // 上一记手掌拦截已过期
      if (inkSh) return;                                   // 已有一笔在进行：手掌/第二支笔不抢
      if (t !== 'pen' && t !== 'mouse' && t !== 'touch') return;
      var el = e.target;
      if (el && el.closest && el.closest(OWN_UI_SEL)) return;  // 自己的控件永远可点（字母盒点选走这里）
      var sh = hitSheetAt(e.clientX, e.clientY);
      // 真笔在场时手指是手掌：题目区域内全拦（不落墨、不选 ABCD），区域外放行滚动。
      // 本会话没见过 pen 的设备（把笔报成 touch）则把 touch 当笔，否则永远写不了。
      if (t === 'touch' && passMode && penSeen) {
        if (sh) { palmClickBlock = true; e.preventDefault(); e.stopPropagation(); }
        return;
      }
      if (t === 'mouse' && el && el.closest && el.closest('button,a,label,input,select,textarea,[role=button]')) return;
      if (!sh) return;
      // 命中点上压着别人的草稿画布（高 z-index 覆盖层）时让位：两套草稿并存时，
      // 谁抢到 pointerdown 墨迹就记在谁家，抢错了就出现「墨迹是我的、点对方的清空清不掉」。
      if (foreignInkOnTop(e.clientX, e.clientY)) return;
      if (sh.penDown(e)) inkSh = sh;
    }, true);
  }

  /* ============ 4. 画布会话 ============ */
  var sheets = [];
  var yielded = false;      // 资料分析页已有别人的草稿层 → 本页让位（其它题型照常挂）
  var yieldHref = '';       // 让位时的 URL：换路由后自动解除，重新判定
  var brushDots = [];
  var activeSh = null;      // 当前活动题（顶栏按钮作用于它）
  var passMode = true;      // 手掌防误触（默认开）：笔/鼠标可写，手指不写只点选项/滚动
  var topbar = null;        // 全局常驻顶栏
  // 从 key 解析出一个可读的当前题标签
  function shLabel(sh) {
    if (!sh) return '未选题';
    var m = /^(qf|mat-fb|q|mat)-(\d+)-/.exec(sh.key);
    if (m) return (m[1] === 'mat' || m[1] === 'mat-fb' ? '材料 ' : '第 ') + m[2] + (m[1] === 'mat' || m[1] === 'mat-fb' ? '' : ' 题');
    return sh.kind === 'mat' ? '材料' : '题目';
  }
  function setActive(sh) {
    if (!sh) return;
    activeSh = sh;
    syncBar();
  }
  function makeSheet(host, key, opts) {
    opts = opts || {};
    if (host.__fbppSheet && host.__fbppSheet.host === host && host.contains(host.__fbppSheet.cover)) return host.__fbppSheet;
    if (opts.wrap) host.classList.add('fbpp-host');
    var cover = document.createElement('div');
    cover.className = 'fbpp-cover';
    var canvas = document.createElement('canvas');
    cover.appendChild(canvas);
    host.appendChild(cover);
    var loaded = loadStrokes(key);
    var sh = {
      key: key, host: host, cover: cover, canvas: canvas, wrap: !!opts.wrap,
      ctx: (function () { try { return canvas.getContext('2d'); } catch (e) { return null; } })(),
      strokes: loaded.strokes, at: 0, mode: 'draw', bar: null, lbox: null, lastW: 0, lastH: 0,
      dpr: 1, ver: loaded.ver, kind: opts.kind || 'q',
      bax: loaded.bax, bay: loaded.bay, ax: 0, ay: 0
    };
    sh.at = sh.strokes.length;
    attachPen(sh);
    host.__fbppSheet = sh;
    sheets.push(sh);
    if (!activeSh) activeSh = sh;
    sizeSheet(sh);
    measureAnchor(sh);
    return sh;
  }
  // 维护「对命中隐身」的题目容器集合：防误触开启时这些容器及后代 pointer-events:none，
  // 原生 ABCD 的 :hover 阴影与点击都不再生效。集合变化时摘掉旧标记，避免残留。
  function setInkRoots(sh, list) {
    if (sh.off) list = [];   // 本题草稿已收起：不再对命中隐身，页面照常可点
    (sh.inkRoots || []).forEach(function (el) {
      if (list.indexOf(el) < 0) { try { el.classList.remove('fbpp-ink-root'); } catch (e) {} }
    });
    list.forEach(function (el) { try { el.classList.add('fbpp-ink-root'); } catch (e) {} });
    sh.inkRoots = list;
    sh.inkRoot = list[0];
  }
  function sizeSheet(sh) {
    var host = sh.host, cv = sh.canvas;
    measureAnchor(sh); // 内容锚点随作答态变化，先量后重绘
    var r = host.getBoundingClientRect();
    var w = Math.max(1, Math.round(r.width)), h = Math.max(1, Math.round(r.height));
    // 题目画布要盖住 ABCD 四个选项：宿主只是 .ques-options-dry（题干），
    // 选项在它的兄弟节点里。取宿主最近的内容祖先（fb-ng-choice-question /
    // app-fb-practice-solution / .ti-content）的底边，把画布高度扩到那里。
    // 原点不变、x 归一化与 y 像素都不动，老笔迹照旧对位。
    if (sh.kind === 'q' && host.parentElement) {
      var root = host.parentElement;
      // 若父级本身很矮（极端套嵌），再往外找一层真正包住选项的容器
      var rr = root.getBoundingClientRect();
      if (rr.height < r.height) {
        var gp = root.parentElement;
        if (gp) { var gr = gp.getBoundingClientRect(); if (gr.height > rr.height) { root = gp; rr = gr; } }
      }
      // 防误触的“题目区域”要按整道题圈定：作答后粉笔会把选项挪进 app-fb-practice-solution
      // 的另一层，只标最近父级会漏掉选项 → 笔尖悬浮时 :hover 阴影又冒出来。
      // 优先整题容器，其次作答组件，最后才退回最近父级。
      var block = root;
      try {
        block = host.closest('fb-local-question') ||
                host.closest('app-fb-practice-solution') ||
                host.closest('fb-ng-choice-question') || root;
      } catch (e) {}
      setInkRoots(sh, block === root ? [root] : [root, block]);
      // D 选项底边框下方再留一段空白，笔可以在选项下方继续写（原来刚好卡在内容根底边）
      var bottom = Math.round(rr.bottom - r.top) + 24;
      if (bottom > h && bottom < 8000) h = bottom;
    }
    // 看板（分栏）里两栏都是滚动容器，题目/材料自然高度之外的下方是空白，
    // 那儿没有画布 → 右下角写不了字。只把「栏里最后一个」节点的画布向下补到栏底：
    // 补中间的会盖住下一题的画布。
    if (board && board.left && board.right) {
      var col = board.left.contains(host) ? board.left : (board.right.contains(host) ? board.right : null);
      if (col) {
        var isLast = true;
        if (sh.kind === 'q') {
          var lastQ = null, kids = col.children;
          for (var ci = kids.length - 1; ci >= 0; ci--) {
            var kk = kids[ci];
            if (kk.tagName && /^FB-LOCAL-QUESTION$/i.test(kk.tagName)) { lastQ = kk; break; }
          }
          isLast = !lastQ || lastQ === host || lastQ.contains(host);
        }
        if (isLast && col.scrollHeight <= col.clientHeight + 2) {   // 栏内不需要滚动时，栏底才是真空白
          var colBottom = Math.round(col.getBoundingClientRect().bottom - r.top);
          if (colBottom > h && colBottom < 8000) h = colBottom;
        }
      }
    }
    // cover 高度是布局尺寸，canvas 的 CSS height:100% 会跟着它；
    // 只在变化时写，避免巡逻反复触发重排。
    var wantPx = h + 'px';
    if (sh.cover.style.height !== wantPx) sh.cover.style.height = wantPx;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    sh.dpr = dpr;
    // v1 旧数据（y 为归一化比例）一次性迁移为 v2（y 为 CSS 像素），按首次量到的 CSS 高度换算
    if (sh.ver === 1 && h > 0) {
      sh.strokes.forEach(function (s) {
        if (!s) return;
        if (s.__clear) return;
        var pts = s.__erase ? s.pts : s;
        if (!pts) return;
        for (var j = 0; j < pts.length; j++) pts[j][1] = pts[j][1] * h;
      });
      sh.ver = 2;
      scheduleSave(sh);
    }
    if (w === sh.lastW && h === sh.lastH && cv.width === Math.round(w * dpr)) return;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    sh.lastW = w; sh.lastH = h;
    replay(sh);
  }
  function undo(sh) { if (!sh || sh.at <= 0) return; sh.at--; replay(sh); scheduleSave(sh); syncBar(sh); }
  function redo(sh) { if (!sh || sh.at >= sh.strokes.length) return; sh.at++; replay(sh); scheduleSave(sh); syncBar(sh); }
  function clearSheet(sh) {
    if (!sh) return;
    sh.strokes.length = sh.at;
    sh.strokes.push({ __clear: true });
    sh.at = sh.strokes.length;
    replay(sh); scheduleSave(sh); syncBar(sh);
  }
  function setMode(sh, mode) {
    // mode 仅剩 draw / erase（每题独立）；防误触改由全局 passMode 管理
    sh.mode = mode;
    syncBar();
  }
  function setPassMode(on) {
    // 手掌防误触开关：只决定手指要不要被忽略；画布恒定对命中隐身，笔/鼠标始终可写。
    passMode = on;
    try { document.body.classList.toggle('fbpp-palm-on', !!on); } catch (e) {}
    syncBar();
  }
  // 「关闭草稿」只作用于本题：收起画布、撤掉本题的命中隐身，解析视频/链接/按钮恢复可点。
  // 笔迹不清空，再点一次原样回来；工具条在标题行，不受画布影响，随时能点回来。
  function setSheetOff(sh, on) {
    if (!sh) return;
    sh.off = !!on;
    if (sh.cover) sh.cover.classList.toggle('fbpp-off', sh.off);
    if (sh.bar) sh.bar.classList.toggle('fbpp-bar-off', sh.off);   // 收起时工具条只剩「开启草稿」
    try { sizeSheet(sh); } catch (e) {}   // sizeSheet 里按 sh.off 决定要不要打 fbpp-ink-root
    syncBar(sh);
  }

  /* ============ 5. 全局常驻顶栏 ============ */
  var TOPBAR_ID = 'fbpp-topbar';
  function mkBtn(label, act, title) {
    var b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.setAttribute('data-act', act);
    if (title) b.title = title;
    return b;
  }
  function mkSep() { var s = document.createElement('span'); s.className = 'fbpp-sep'; return s; }
  function buildTopbar() {
    if (document.getElementById(TOPBAR_ID)) { topbar = document.getElementById(TOPBAR_ID); return topbar; }
    var bar = document.createElement('div');
    bar.id = TOPBAR_ID; bar.className = 'fbpp-topbar';
    // 笔色圆点（全局）
    [['#000000', '黑'], ['#1565c0', '蓝'], ['#d32f2f', '红']].forEach(function (pair) {
      var d = mkBtn('', 'color', pair[1] + '色');
      d.className = 'fbpp-dot'; d.setAttribute('data-color', pair[0]); cssText(d, 'background:' + pair[0]);
      d.addEventListener('click', function (e) { e.stopPropagation(); brushColor = pair[0]; saveBrush(); syncBar(); });
      bar.appendChild(d); brushDots.push(d);
    });
    bar.appendChild(mkSep());
    // 笔宽 细 / 数值 / 粗（全局）
    var thin = mkBtn('细', 'thin', '笔尖减小');
    thin.addEventListener('click', function (e) { e.stopPropagation(); brushWidth = Math.max(0.5, +(brushWidth - 0.2).toFixed(1)); saveBrush(); syncBar(); });
    var wval = document.createElement('span');
    wval.setAttribute('data-act', 'wval'); wval.title = '当前笔尖粗细'; wval.className = 'fbpp-wv';
    wval.textContent = brushWidth.toFixed(1);
    var thick = mkBtn('粗', 'thick', '笔尖增大');
    thick.addEventListener('click', function (e) { e.stopPropagation(); brushWidth = Math.min(4, +(brushWidth + 0.2).toFixed(1)); saveBrush(); syncBar(); });
    thin.className = 'fbpp-w'; thick.className = 'fbpp-w';
    bar.appendChild(thin); bar.appendChild(wval); bar.appendChild(thick);
    bar.appendChild(mkSep());
    // 撤销/反撤/清空/橡皮 已下沉到每题工具条（随题走），顶栏不再重复
    // 手掌防误触（默认开）：笔/鼠标可写；若浏览器把笔报成 touch，第一次触摸也会当笔接管
    var modeB = mkBtn('防误触', 'mode', '手掌防误触（默认开）：笔可写、有笔时手掌不落墨；若设备把笔报成触摸则触摸也当笔写；再点一次关闭后手指也能写');
    modeB.addEventListener('click', function (e) { e.stopPropagation(); setPassMode(!passMode); });
    bar.appendChild(modeB);
    // 百化分 / 公式 / 资料分析草稿纸按钮均已移除（用户不需要；页面原生已左右分栏）
    // 右侧：当前活动题指示
    var sp = document.createElement('span'); sp.className = 'fbpp-sp'; bar.appendChild(sp);
    var cur = document.createElement('span'); cur.className = 'fbpp-cur'; cur.setAttribute('data-act', 'cur');
    bar.appendChild(cur);
    document.body.appendChild(bar);
    document.body.classList.add('fbpp-has-topbar');
    topbar = bar;
    syncBar();
    placeTopbar();
    return bar;
  }
  // 让顶栏避开粉笔原生贴顶条（进度条/页头），避免压住下方内容。
  // 粉笔原生条多为 fixed/sticky，body 的 padding 推不动它，必须把顶栏 top 设到它下方。
  function placeTopbar() {
    if (!topbar || !topbar.isConnected) return;
    // 看板模式下顶栏工具栏继续显示，也要正常定位（不能 return）
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var top = 0;
    var all = document.querySelectorAll('body *');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el === topbar || topbar.contains(el) || el.closest && el.closest('#' + TOPBAR_ID)) continue;
      if (board && board.el && (el === board.el || board.el.contains(el))) continue; // 排除看板自身
      var cs;
      try { cs = getComputedStyle(el); } catch (e) { continue; }
      if (!cs) continue;
      var pos = cs.position;
      if (pos !== 'fixed' && pos !== 'sticky') continue;
      if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) continue;
      var r;
      try { r = el.getBoundingClientRect(); } catch (e) { continue; }
      // 只认贴顶(top≤4)且横跨大半屏的条，排除悬浮按钮/侧边栏/弹窗
      if (r.top > 4 || r.top < -4) continue;
      if (r.width < vw * 0.6) continue;
      if (r.height < 12 || r.height > 160) continue;
      if (r.bottom > top) top = r.bottom;
    }
    top = Math.max(0, Math.round(top));
    if (top > 200) top = 0; // 异常值兜底
    topbar.style.top = top + 'px';
    // 看板模式下：正文被看板覆盖，不需要给 body 留 padding（顶栏仍显示在最上）
    if (document.body.classList.contains('fbpp-board-on')) {
      document.body.style.removeProperty('padding-top');
    } else {
      document.body.style.setProperty('padding-top', (top + 56) + 'px', 'important');
    }
    // 看板顶部跟随顶栏底部（顶栏可能换行变高），保证不遮挡工具栏
    positionBoard();
  }
  // 看板 top = 顶栏实际底边 + 2px；顶栏隐藏/不存在时回退到粉笔原生页头下方
  function positionBoard() {
    if (!board || !board.el) return;
    var base = 0;
    // 顶栏是 position:fixed，offsetParent 恒为 null，不能用它判断可见性。
    // 改用 getBoundingClientRect 的有效宽高：宽高>0 且真的连在文档上才算可见。
    if (topbar && topbar.isConnected) {
      try {
        var r = topbar.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && getComputedStyle(topbar).display !== 'none') {
          base = Math.round(r.bottom);
        }
      } catch (e) { base = 0; }
    }
    if (base < 0) base = 0;
    var t = Math.max(0, base + 2);
    board.el.style.top = t + 'px';
    // 看板高度变了，重新量画布
    try { sheets.forEach(function (sh) { if (sh.host && sh.host.isConnected) sizeSheet(sh); }); } catch (e) {}
  }
  // 同步状态：每题工具条按各自 sheet，顶栏只留全局项
  function syncBar(sh) {
    // 每题独立工具条
    var list = sh ? [sh] : sheets;
    for (var i = 0; i < list.length; i++) {
      var s = list[i], bb = s && s.bar;
      if (!bb) continue;
      var u = bb.querySelector('[data-act=undo]'), r = bb.querySelector('[data-act=redo]');
      var era = bb.querySelector('[data-act=erase]');
      if (u) u.disabled = s.at <= 0;
      if (r) r.disabled = s.at >= s.strokes.length;
      if (era) era.classList.toggle('fbpp-on', s.mode === 'erase');
      var ofb = bb.querySelector('[data-act=draftoff]');
      if (ofb) {
        ofb.textContent = s.off ? '开启草稿' : '关闭草稿';
        ofb.classList.toggle('fbpp-on', !!s.off);
      }
    }
    // 顶栏全局项
    var b = topbar || document.getElementById(TOPBAR_ID);
    if (!b) return;
    var modeB = b.querySelector('[data-act=mode]');
    if (modeB) modeB.classList.toggle('fbpp-on', passMode);
    var wval = b.querySelector('[data-act=wval]');
    if (wval) wval.textContent = brushWidth.toFixed(1);
    var cur = b.querySelector('[data-act=cur]');
    if (cur) cur.textContent = shLabel(activeSh);
    brushDots.forEach(function (d) { d.classList.toggle('fbpp-on', d.getAttribute('data-color') === brushColor); });
  }
  // 每题独立工具条：撤销/反撤/清空/橡皮，按钮直接作用于本题 sheet，随题走
  // barHost：可选的工具条宿主（新错题页把它放进题目的粘性标题行，避免压住题干首行）
  function makeBar(sh, host, barHost) {
    if (!sh || !host) return;
    var target = barHost || host;
    if (sh.bar && sh.bar.parentElement === target && target.contains(sh.bar)) { syncBar(sh); return; }
    var b = document.createElement('div');
    b.className = 'fbpp-bar';
    var u = mkBtn('撤销', 'undo', '撤销本题的一笔');
    u.addEventListener('click', function (e) { e.stopPropagation(); undo(sh); });
    var r = mkBtn('反撤', 'redo', '反撤本题的一笔');
    r.addEventListener('click', function (e) { e.stopPropagation(); redo(sh); });
    var c = mkBtn('清空', 'clear', '清空本题草稿');
    c.addEventListener('click', function (e) { e.stopPropagation(); clearSheet(sh); });
    var er = mkBtn('橡皮', 'erase', '橡皮擦：擦掉本题笔迹（再点一次退出）');
    er.addEventListener('click', function (e) { e.stopPropagation(); setMode(sh, sh.mode === 'erase' ? 'draw' : 'erase'); });
    var of = mkBtn('关闭草稿', 'draftoff', '收起本题草稿，方便点解析视频、链接和按钮；再点一次恢复（笔迹不会丢）');
    of.addEventListener('click', function (e) { e.stopPropagation(); setSheetOff(sh, !sh.off); });
    b.appendChild(u); b.appendChild(r); b.appendChild(c); b.appendChild(er); b.appendChild(of);
    if (target !== host) b.classList.add('fbpp-bar-in-title');
    target.appendChild(b);
    sh.bar = b;
    if (!activeSh) activeSh = sh;
    syncBar(sh);
  }
  /* ==== 公式/百化分速查窗（完整移植自 8270 v2.9.47）==== */
  var MF_BASE = [
    ['1/2', '50%'], ['1/3', '33.3%'], ['1/4', '25%'], ['1/5', '20%'],
    ['1/6', '16.7%'], ['1/7', '14.3%'], ['1/8', '12.5%'], ['1/9', '11.1%'],
    ['1/10', '10%'], ['1/11', '9.1%'], ['1/12', '8.3%'], ['1/13', '7.7%'],
    ['1/14', '7.1%'], ['1/15', '6.7%'], ['1/16', '6.25%'], ['1/17', '5.9%'],
    ['1/18', '5.6%'], ['1/19', '5.3%'], ['1/20', '5%'], ['1/25', '4%'],
    ['1/30', '3.3%'], ['1/50', '2%']
  ];
  var MF_MULT = [
    ['2/3', '66.7%'], ['3/4', '75%'], ['2/5', '40%'], ['3/5', '60%'],
    ['4/5', '80%'], ['5/6', '83.3%'], ['2/7', '28.6%'], ['3/7', '42.9%'],
    ['4/7', '57.1%'], ['5/7', '71.4%'], ['6/7', '85.7%'], ['3/8', '37.5%'],
    ['5/8', '62.5%'], ['7/8', '87.5%'], ['2/9', '22.2%'], ['4/9', '44.4%'],
    ['5/9', '55.6%'], ['7/9', '77.8%'], ['8/9', '88.9%'], ['3/11', '27.3%'],
    ['5/12', '41.7%'], ['7/12', '58.3%']
  ];
  var MF_SECS = [
    ['一、增长：现期 / 基期 / 增长量 / 增长率', [
      ['现期量 A', 'A = B ×(1 + r) = B + X'],
      ['基期量 B', 'B = {{A::1 + r}} = A − X'],
      ['增长量 X', 'X = A − B = B × r = {{A × r::1 + r}}'],
      ['增长率 r', 'r = {{X::B}} = {{A − B::B}} = {{A::B}} − 1'],
      ['发展速度', '{{A::B}} = 1 + r'],
      ['百化分秒杀', 'r ≈ {{1::n}} → X ≈ {{A::n + 1}}（见左栏）'],
      ['增长量比大小', '比 {{A × r::1 + r}}；现期与增速同向才可直接判'],
      ['减少量', 'B − A = {{A × |r|::1 + r}}，r 取负']
    ]],
    ['二、隔年 / 年均 / 混合增长', [
      ['隔年增长率', 'R = r₁ + r₂ + r₁ × r₂'],
      ['隔年基期', '{{A::(1 + r₁)(1 + r₂)}}'],
      ['隔年增长量', 'A − 隔年基期'],
      ['年均增长量', '{{末期 − 初期::n}}，n = 末年 − 初年'],
      ['年均增长率', '(1 + r)ⁿ = {{末期::初期}}'],
      ['年均增速近似', 'r ≈ {{({{末期::初期}} − 1)::n}}（偏大，选略小）'],
      ['n 相同比大小', '只比 {{末期::初期}}，不必开 n 次方'],
      ['混合增长率', '介于各部分增速之间，偏向基期量大的一方'],
      ['线段法', '两部分基期量之比 = 到两端距离的反比']
    ]],
    ['三、比重', [
      ['现期比重', '{{A::B}} × 100%'],
      ['部分 / 整体', 'A = B × 比重；B = {{A::比重}}'],
      ['基期比重', '{{A::B}} × {{1 + b::1 + a}}'],
      ['两期比重差', '{{A::B}} × {{a − b::1 + a}}　单位：百分点'],
      ['比重升降', 'a 大于 b 上升；a 小于 b 下降'],
      ['各部分之和', '所有部分比重相加 = 100%']
    ]],
    ['四、平均数', [
      ['现期平均数', '{{总量::份数}}'],
      ['基期平均数', '{{A::B}} × {{1 + b::1 + a}}'],
      ['平均数增长率', '{{a − b::1 + b}}'],
      ['平均数增长量', '现期平均 − 基期平均'],
      ['平均数升降', '分子增速大于分母增速 → 上升']
    ]],
    ['五、倍数与比值', [
      ['A 是 B 的几倍', '{{A::B}}'],
      ['A 比 B 多几倍', '{{A::B}} − 1'],
      ['基期倍数', '{{A::B}} × {{1 + b::1 + a}}'],
      ['番数', '{{A::B}} = 2ⁿ，n 即番数'],
      ['比值变化率', '{{a − b::1 + b}}，与平均数增长率同形']
    ]],
    ['六、百分点 / 贡献率 / 拉动增长', [
      ['百分点', '两个百分数直接相减，单位是百分点，不是 %'],
      ['贡献率', '{{部分增长量::整体增长量}} × 100%'],
      ['拉动增长', '{{部分增长量::整体基期}} × 100%（百分点）'],
      ['拉动 = 比重 × 增速', '基期比重 × 部分增速'],
      ['三者关系', '拉动增长 = 整体增长率 × 贡献率']
    ]],
    ['七、常见统计口径', [
      ['进出口总额', '出口 + 进口'],
      ['顺差 / 逆差', '顺差 = 出口 − 进口；逆差 = 进口 − 出口'],
      ['产销率', '{{销量::产量}} × 100%'],
      ['利润率', '{{利润::营业收入}} × 100%'],
      ['密度 / 城镇化率', '{{人口::面积}}；{{城镇人口::总人口}}'],
      ['同比 / 环比', '同比比上年同期；环比紧邻的上一个周期'],
      ['指数（上年 = 100）', '增长率 = {{指数::100}} − 1'],
      ['成数 / 翻番', '几成 = 十分之几；翻 n 番 = 2ⁿ 倍']
    ]],
    ['八、速算与比较', [
      ['基期小增速近似', '{{A::1 + r}} ≈ A ×(1 − r)，r 越小越准'],
      ['化除为乘', '{{A::1 + r}} ≈ A ×(1 − r + r²)'],
      ['截位直除', '选项首位不同截 2 位，首位相同次位不同截 3 位'],
      ['分数比较', '同分子比分母（小者大）；同分母比分子（大者大）'],
      ['差分法', '用 {{a − c::b − d}} 与较小分数比较'],
      ['尾数法', '纯加减且选项尾数不同，只算末 1~2 位'],
      ['年均增速代入', '把 10%、20% 代进 (1 + r)ⁿ 卡区间']
    ]]
  ];
  var MF_FRAC_RE = /\{\{([^{}]*?)::([^{}]*?)\}\}/g;
  function mfRender(t) {
    var v = String(t), m = /^(\d+)\/(\d+)$/.exec(v);
    if (m) v = '{{' + m[1] + '::' + m[2] + '}}';
    var prev, guard = 0;
    do {
      prev = v;
      v = v.replace(MF_FRAC_RE, function (_, a, b) {
        return '<span class="mf-frac"><i>' + a + '</i><b>' + b + '</b></span>';
      });
    } while (v !== prev && ++guard < 8);
    return v;
  }
  function mfTable4(rows) {
    var n = Math.ceil(rows.length / 4), h = '<div class="mf-grid4">';
    for (var c = 0; c < 4; c++) {
      var part = rows.slice(c * n, (c + 1) * n);
      if (!part.length) break;
      h += '<table><thead><tr><th>分数</th><th>百分数</th></tr></thead><tbody>';
      for (var i = 0; i < part.length; i++) {
        h += '<tr><td class="mf-f">' + mfRender(part[i][0]) + '</td><td class="mf-p">' + part[i][1] + '</td></tr>';
      }
      h += '</tbody></table>';
    }
    return h + '</div>';
  }
  var MF_CATS = ['增长', '隔年·年均', '比重', '平均数', '倍数', '贡献·拉动', '统计口径', '速算'];
  var MF_CN = ['一', '二', '三', '四', '五', '六', '七', '八'];
  function mfIsTxt(v) { return v.length >= 18 && /[；，（）才只]/.test(v); }
  function mfGrp(i) {
    var sec = MF_SECS[i] || MF_SECS[0];
    var h = '<div class="mf-grp"><div class="mf-gt">' + MF_CN[i] + ' · ' + (MF_CATS[i] || sec[0]) + '</div>';
    for (var j = 0; j < sec[1].length; j++) {
      var name = sec[1][j][0], raw = sec[1][j][1];
      var body = mfRender(raw).replace(/（([^）]*)）/g, '<small>（$1）</small>');
      h += '<div class="mf-eq' + (mfIsTxt(raw) ? ' txt' : '') + '"><b>' + name + '</b>' + body + '</div>';
    }
    return h + '</div>';
  }
  function mfWall() {
    var cols = [[0, 4], [1, 5], [2, 6], [3, 7]], h = '<div class="mf-wall">';
    for (var c = 0; c < cols.length; c++) {
      h += '<div class="mf-col">' + mfGrp(cols[c][0]) + mfGrp(cols[c][1]) + '</div>';
    }
    return h + '</div>';
  }
  var MF_ID = 'fbpp-mf';
  function mfHTML() {
    var bh = '<div class="mf-page" data-p="bh">' +
      '<div class="mf-tip">增长率 r ≈ 1/n 时：<b>增长量 ≈ 现期 ÷(n + 1)</b>，' +
      '下降量 ≈ 现期 ÷(n − 1)。百化分就是把 A × r ÷(1 + r) 变成一步除法。</div>' +
      '<div class="mf-sec">基础百化分（必背）</div>' + mfTable4(MF_BASE) +
      '<div class="mf-sec">常用倍数分数</div>' + mfTable4(MF_MULT) +
      '<div class="mf-tip mf-foot">倍数法：22.2% = 2 × 11.1% = 2/9　｜　' +
      '退位法：5% = 1/20，0.5% = 1/200　｜　插值法：10.5% 可取 1/9.5</div>' +
      '</div>';
    var f = '<div class="mf-page" data-p="f">' + mfWall() +
      '<div class="mf-tip mf-sym">符号：增长组 A 现期 / B 基期；比重等组 A 分子 / B 分母；' +
      'X 增长量、r 增长率；a 分子增速、b 分母增速、n 年份差。</div>' +
      '</div>';
    return '<div class="mf-head"><span class="mf-title"></span><span class="mf-sp"></span>' +
           '<button type="button" class="mf-x" title="收起">×</button></div>' + bh + f;
  }
  function mfPop() {
    var p = document.getElementById(MF_ID);
    if (p) return p;
    p = document.createElement('div'); p.id = MF_ID; p.className = 'fbpp-mf';
    p.innerHTML = mfHTML();
    p.addEventListener('click', function (e) { e.stopPropagation(); });
    p.querySelector('.mf-x').addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); mfClose(); });
    document.body.appendChild(p);
    mfSetPage('bh');
    return p;
  }
  function mfSetK(k) { var p = document.getElementById(MF_ID); if (p) p.style.setProperty('--mf-k', k.toFixed(2) + 'px'); }
  function mfOver() {
    var p = document.getElementById(MF_ID); if (!p) return 0;
    var pg = p.querySelector('.mf-page.on') || p.querySelector('.mf-page'); if (!pg) return 0;
    return Math.max(pg.scrollHeight - pg.clientHeight, pg.scrollWidth - pg.clientWidth, p.scrollHeight - p.clientHeight);
  }
  function mfFitOne() {
    var lo = 11.5, hi = 15.5, best = 11.5;
    for (var i = 0; i < 16; i++) { var k = (lo + hi) / 2; mfSetK(k); if (mfOver() <= 0) { best = k; lo = k; } else hi = k; }
    return best;
  }
  function mfFit() {
    var p = document.getElementById(MF_ID);
    if (!p || !p.classList.contains('on')) return;
    if (window.innerWidth <= 900) { mfSetK(13); return; }
    var pages = p.querySelectorAll('.mf-page'), cur = -1;
    for (var i = 0; i < pages.length; i++) if (pages[i].classList.contains('on')) cur = i;
    var k1 = mfFitOne();
    if (cur >= 0) pages[cur].classList.remove('on');
    var other = pages[cur === 0 ? 1 : 0]; if (other) other.classList.add('on');
    var k2 = mfFitOne();
    if (other) other.classList.remove('on');
    if (cur >= 0) pages[cur].classList.add('on');
    mfSetK(Math.min(k1, k2));
  }
  function mfSetPage(page) {
    var p = mfPop();
    p.setAttribute('data-page', page);
    var t = p.querySelector('.mf-title'); if (t) t.textContent = page === 'bh' ? '百化分速查' : '资料分析公式大全';
    var pages = p.querySelectorAll('.mf-page');
    for (var i = 0; i < pages.length; i++) {
      var hit = pages[i].getAttribute('data-p') === page;
      if (hit) { if (!pages[i].classList.contains('on')) pages[i].classList.add('on'); }
      else if (pages[i].classList.contains('on')) pages[i].classList.remove('on');
    }
    mfSync(); mfFit();
  }
  function mfToggle(page) {
    var p = mfPop();
    if (p.classList.contains('on') && p.getAttribute('data-page') === page) { mfClose(); return; }
    mfSetPage(page);
    if (!p.classList.contains('on')) p.classList.add('on');
    mfFit();
  }
  function mfClose() {
    var p = document.getElementById(MF_ID);
    if (p && p.classList.contains('on')) p.classList.remove('on');
    mfSync();
  }
  function mfSync() {
    var bs = document.querySelectorAll('.fbpp-topbar [data-mf],.fbpp-board-nav [data-mf]');
    var p = document.getElementById(MF_ID);
    var on = !!(p && p.classList.contains('on')), page = p && p.getAttribute('data-page');
    for (var i = 0; i < bs.length; i++) {
      var hit = on && bs[i].getAttribute('data-mf') === page;
      if (hit) { if (!bs[i].classList.contains('on')) bs[i].classList.add('on'); }
      else if (bs[i].classList.contains('on')) bs[i].classList.remove('on');
    }
  }

  /* ============ 6. 字母盒 ABCD（画布盖住选项时仍能点选，含判分回填） ============ */
  var LETTERS = ['A', 'B', 'C', 'D', 'E'];
  function makeLetterBox(root, host, ad) {
    // 新错题页里 8270（粉笔自动全开草稿）已在标题行放了 .marvis-lbox 字母盒，
    // 同一道题不要摆两套 ABCD：直接让位，并把先前误挂的撤掉。
    if (root.querySelector('.marvis-lbox')) {
      var stray = host.querySelector(':scope > .fbpp-lbox');
      if (stray) { try { stray.remove(); } catch (e) {} }
      return null;
    }
    var old = host.querySelector(':scope > .fbpp-lbox');
    if (old) return old;
    var lis = [].slice.call(root.querySelectorAll(ad.li));
    if (!lis.length) return null;
    var box = document.createElement('div');
    box.className = 'fbpp-lbox';
    lis.forEach(function (li, i) {
      if (i >= LETTERS.length) return;
      var b = document.createElement('button');
      b.type = 'button'; b.textContent = LETTERS[i];
      b.setAttribute('data-letter', LETTERS[i]);
      b.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        if (host.__fbppSheet) setActive(host.__fbppSheet);
        var lisNow = [].slice.call(root.querySelectorAll(ad.li));
        var lab = lisNow[i] && lisNow[i].querySelector(ad.label);
        if (lab) lab.click();
        setTimeout(function () { syncFeedback(root, ad); }, 150);
      });
      box.appendChild(b);
    });
    host.appendChild(box);
    return box;
  }
  function syncFeedback(root, ad) {
    var box = root.querySelector('.fbpp-lbox');
    if (!box) return;
    var lis = [].slice.call(root.querySelectorAll(ad.li));
    lis.forEach(function (li, i) {
      var b = box.querySelector('[data-letter="' + LETTERS[i] + '"]');
      if (!b) return;
      var cls = li.className || '';
      b.classList.remove('fbpp-sel', 'fbpp-right', 'fbpp-wrong');
      if (ad.rightCls.test(cls)) b.classList.add('fbpp-right');
      else if (ad.wrongCls.test(cls)) b.classList.add('fbpp-wrong');
      else if (ad.selCls ? ad.selCls.test(cls) : (ad.checked && ad.checked(li))) b.classList.add('fbpp-sel');
    });
  }

  /* ============ 6b. 资料分析全屏分栏看板 ============
   * 错题本里一组材料下的子题被打散成独立 fb-local-question：
   *   带 fb-ng-question-material 的是组首，其后紧跟的若干无材料 question 是同组错题。
   * 看板把这些节点 move 进 fixed 双栏：左材料、右当前子题，顶部切组。
   */
  var BOARD_TOP = 120;
  var board = null;          // { el, groups, idx, moves[], nav, left, right }
  var boardOff = false;      // 看板级「关闭草稿」：收起两栏所有画布（笔迹保留）
  var boardOffBtn = null;
  var boardDismissed = false; // 用户主动退出看板后为 true：本次路由内不再自动进看板（切题后重置）
  /* ===== 一屏缩放（移植 8270 fitmat 机制，简化版）=====
     只缩放正文包裹层，画布留在 host 里不缩放 —— 落笔坐标是 CSS 像素，
     正文缩放不会让笔迹错位。求比例时「量→缩→再量→再缩」迭代收敛，
     最后只向下修正，保证内容始终不超出一屏。 */
  var FIT_LS = 'fbpp-fit';      // 一屏开关（1 开 / 0 关）
  var FS_LS  = 'fbpp-fs';       // 字号倍率（相对原字号，如 1.2）
  var SPLIT_LS = 'fbpp-split';  // 左右栏宽比例（左栏占比，如 0.42）
  var fitEnabled = true, fontScale = 1, splitRatio = 0.42;
  try { if (localStorage.getItem(FIT_LS) === '0') fitEnabled = false; } catch (e) {}
  try { var _fs = parseFloat(localStorage.getItem(FS_LS)); if (isFinite(_fs) && _fs >= 0.7 && _fs <= 2) fontScale = _fs; } catch (e) {}
  try { var _sp = parseFloat(localStorage.getItem(SPLIT_LS)); if (isFinite(_sp) && _sp >= 0.25 && _sp <= 0.7) splitRatio = _sp; } catch (e) {}
  function saveFitOpt() {
    try { localStorage.setItem(FIT_LS, fitEnabled ? '1' : '0'); localStorage.setItem(FS_LS, String(fontScale)); } catch (e) {}
  }
  function saveSplit() { try { localStorage.setItem(SPLIT_LS, String(splitRatio)); } catch (e) {} }
  // 应用左栏宽度比例（百分比，含 padding 由 box-sizing:border-box 兜住）
  function applySplitRatio() {
    if (!board || !board.left) return;
    var pct = (splitRatio * 100).toFixed(2) + '%';
    board.left.style.flexBasis = pct;
    board.left.style.width = pct;
  }
  function fitWrapOf(host) {
    var kids = host && host.children;
    if (!kids) return null;
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].classList && kids[i].classList.contains('fbpp-fit-wrap')) return kids[i];
    }
    return null;
  }
  function fitScaleOfWrap(wrap) {
    if (!wrap || !wrap.style.transform) return 1;
    var m = wrap.style.transform.match(/scale\(([\d.]+)\)/);
    return m ? parseFloat(m[1]) : 1;
  }
  // 把 host 里除画布/工具条/字母盒外的正文搬进包裹层（幂等）
  function fitEnsureWrap(host) {
    var wrap = fitWrapOf(host);
    if (wrap) return wrap;
    wrap = document.createElement('div');
    wrap.className = 'fbpp-fit-wrap fbpp-fit-inner';
    var kids = [].slice.call(host.children);
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      if (k.classList && (k.classList.contains('fbpp-cover') || k.classList.contains('fbpp-bar') ||
          k.classList.contains('fbpp-lbox') || k.classList.contains('fbpp-fit-wrap'))) continue;
      wrap.appendChild(k);
    }
    host.appendChild(wrap);
    wrap.style.transformOrigin = '0 0';
    return wrap;
  }
  function fitUnwrap(host) {
    var wrap = fitWrapOf(host);
    if (!wrap) return;
    while (wrap.firstChild) wrap.parentNode.insertBefore(wrap.firstChild, wrap);
    try { wrap.remove(); } catch (e) {}
  }
  // 内层粉笔写死固定 px 宽会致缩放后右侧留白，缩放时把直接子元素宽度拉到目标宽
  function fitStretch(wrap, wpx) {
    var kids = wrap.children;
    for (var j = 0; j < kids.length; j++) {
      var k = kids[j];
      if (k.getAttribute('data-fbpp-ow') === null) k.setAttribute('data-fbpp-ow', k.style.width || '');
      k.style.width = wpx;
    }
  }
  function fitRestoreKids(wrap) {
    var kids = wrap.children;
    for (var j = 0; j < kids.length; j++) {
      var ow = kids[j].getAttribute('data-fbpp-ow');
      if (ow !== null) { kids[j].style.width = ow; kids[j].removeAttribute('data-fbpp-ow'); }
    }
  }
  // 对单个 host 做一屏收敛。
  // 模型：host 锁成"整栏高度"（画布铺满这一屏），正文 wrap 用 transform 缩到
  // (栏宽 × 栏高-工具行)。工具行由 CSS padding-top 预留，画布 top:38 从工具行下方起。
  // box = {w:栏宽, h:栏高}，不传则从 columnEl 读。
  function fitOne(host, columnEl, box) {
    if (!host || (!columnEl && !box)) return;
    var W = box && box.w ? box.w : (columnEl ? columnEl.clientWidth : 0);
    var colH = box && box.h ? box.h : (columnEl ? columnEl.clientHeight : 0);
    if (W < 120 || colH < 80) return;
    var barH = host.classList.contains('fbpp-host') ? 44 : 40;  // 与 CSS padding-top 一致
    var H = colH - barH - 8; if (H < 80) H = colH - barH;
    if (H < 60) return;
    // 锁 host 高度为一整栏：transform 不改变布局盒，不锁高画布就会按未缩放的自然高度铺开
    if (host.getAttribute('data-fbpp-fitbox') === null) {
      host.setAttribute('data-fbpp-fitbox', (host.style.height || '') + '|' + (host.style.overflow || '') + '|' + (host.style.boxSizing || ''));
    }
    host.style.boxSizing = 'border-box';
    host.style.overflow = 'hidden';
    host.style.height = colH + 'px';
    var wrap = fitEnsureWrap(host);
    // 第 0 步：应用字号倍率（只作用在正文包裹层，不碰画布/工具）
    applyFontSize(wrap);
    // 迭代求缩放比：量→缩→再量→再缩，收敛到内容刚好填满一屏
    wrap.style.transform = 'none';
    var scale = 1, fits = false;
    for (var it = 0; it < 6; it++) {
      var wpx = Math.round(W / scale) + 'px';
      wrap.style.width = wpx; fitStretch(wrap, wpx);
      var ch = wrap.scrollHeight;
      if (ch <= H + 2) { fits = true; break; }
      var ns = H / ch;
      if (Math.abs(ns - scale) < 0.004) { scale = ns; fits = false; break; }
      scale = ns;
    }
    if (fits && scale === 1) {
      wrap.style.transform = ''; wrap.style.width = '';
      fitRestoreKids(wrap);
      return;
    }
    // 只向下修正：真实宽度下超高就压比例，绝不放宽导致内容滚出屏
    for (var g = 0; g < 4; g++) {
      var wpx2 = Math.round(W / scale) + 'px';
      wrap.style.width = wpx2; fitStretch(wrap, wpx2);
      var ch2 = wrap.scrollHeight;
      if (!(ch2 > 0) || ch2 * scale <= H + 2) break;
      scale = Math.max(0.12, H / ch2);
    }
    var wEnd = Math.round(W / scale) + 'px';
    wrap.style.width = wEnd; fitStretch(wrap, wEnd);
    wrap.style.transform = scale > 0.999 ? '' : 'scale(' + scale.toFixed(4) + ')';
    // host 高度变了 → 画布像素缓冲需按新高度重算，否则笔迹被拉伸
    var sh = host.__fbppSheet;
    if (sh) sizeSheet(sh);
  }
  // 字号倍率：给正文包裹层设置内联 font-size 与固定行高。
  // 行高锁成固定 px（不随字号涨），放大字号时一屏缩放只会部分回落，屏幕上字才真正变大。
  function applyFontSize(wrap) {
    var nodes = wrap.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      // 只处理含直接文本的节点，避免给容器叠加样式
      var hasText = false;
      for (var c = 0; c < el.childNodes.length; c++) {
        if (el.childNodes[c].nodeType === 3 && (el.childNodes[c].nodeValue || '').trim()) { hasText = true; break; }
      }
      if (!hasText) continue;
      if (el.getAttribute('data-fbpp-fs0') === null) {
        var cs = window.getComputedStyle(el);
        var fs = parseFloat(cs.fontSize) || 14;
        var lh = parseFloat(cs.lineHeight); if (!isFinite(lh) || lh <= 0) lh = fs * 1.5;
        el.setAttribute('data-fbpp-fs0', fs + '|' + lh);
      }
      var raw = (el.getAttribute('data-fbpp-fs0') || '').split('|');
      var f0 = parseFloat(raw[0]) || 14, l0 = parseFloat(raw[1]) || f0 * 1.5;
      var fNew = f0 * fontScale;
      // 行高锁原值但保底 1.08×新字号：放大后既不压字，也不让行盒随字号线性疯涨
      var lNew = Math.max(l0, fNew * 1.08);
      el.style.fontSize = fNew.toFixed(2) + 'px';
      el.style.lineHeight = lNew.toFixed(2) + 'px';
    }
  }
  function clearFontSize(wrap) {
    var nodes = wrap.querySelectorAll('[data-fbpp-fs0]');
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].style.fontSize = ''; nodes[i].style.lineHeight = '';
      nodes[i].removeAttribute('data-fbpp-fs0');
    }
  }
  // 对整个看板当前组应用一屏
  function fitAll() {
    if (!board || !fitEnabled) return;
    var grp = board.groups[board.idx];
    if (!grp) return;
    if (grp.mat) {
      var mc = grp.mat.querySelector('article.material-content') || grp.mat;
      var sh = mc && mc.__fbppSheet;
      // 左栏可用宽 = 材料节点内容区（已扣左栏 18px 内边距 + article 自身左右 padding），
      // 这样一屏 wrap 缩放后正好铺满内容区、不溢出被裁。
      var availW = board.left.clientWidth;
      if (mc) {
        try {
          var cs = window.getComputedStyle(mc);
          availW = mc.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
        } catch (e) {}
      }
      if (sh) fitOne(mc, null, { w: availW, h: board.left.clientHeight });
    }
    // 子题一屏：整组铺满右栏，每题按题数占一份高度，选项目前用 2×2 网格
    var subs = grp.subs || [];
    if (!subs.length) return;
    var Rw = board.right.clientWidth;
    var per = Math.max(230, Math.floor((board.right.clientHeight - 12) / subs.length));
    subs.forEach(function (s) {
      var host = s.cq ? (s.cq.querySelector(SEL.fbQWrap) || s.cq)
                      : (s.sol ? (s.sol.querySelector(SEL.fbSolWrap) || s.sol) : null);
      if (host && host.__fbppSheet) fitOne(host, null, { w: Rw, h: per });
    });
  }
  // 退出一屏：拆包裹层、还原字号与宽度
  function unfitAll() {
    if (!board) return;
    var all = [].slice.call(board.left.querySelectorAll('.fbpp-fit-wrap'))
      .concat([].slice.call(board.right.querySelectorAll('.fbpp-fit-wrap')));
    all.forEach(function (wrap) {
      clearFontSize(wrap);
      fitRestoreKids(wrap);
      var host = wrap.parentElement;
      while (wrap.firstChild) host.insertBefore(wrap.firstChild, wrap);
      try { wrap.remove(); } catch (e) {}
      // 还原 host 高度/溢出，让画布随原题自然高度重铺
      if (host && host.getAttribute('data-fbpp-fitbox') !== null) {
        var raw = (host.getAttribute('data-fbpp-fitbox') || '').split('|');
        host.style.height = raw[0] || ''; host.style.overflow = raw[1] || ''; host.style.boxSizing = raw[2] || '';
        host.removeAttribute('data-fbpp-fitbox');
        var sh = host.__fbppSheet; if (sh) sizeSheet(sh);
      }
    });
  }
  var fitRaf = 0;
  function scheduleFit() {
    if (fitRaf) cancelAnimationFrame(fitRaf);
    fitRaf = requestAnimationFrame(function () {
      fitRaf = 0;
      setTimeout(function () { try { fitAll(); } catch (e) {} }, 30);
    });
  }
  function buildGroups() {
    var qs = [].slice.call(document.querySelectorAll(SEL.fbQ));
    var gs = [], cur = null;
    qs.forEach(function (q) {
      var mat = q.querySelector(':scope > fb-ng-question-material');
      if (mat) {
        cur = { mat: mat, matQ: q, subs: [], idx: gs.length };
        gs.push(cur);
      }
      // 这道 question 本身作为一个子题（题干在 cq 或 sol 里）
      var cq = q.querySelector(':scope > ' + SEL.fbContent);
      var sol = q.querySelector(':scope > ' + SEL.fbSol);
      if (cq || sol) {
        if (!cur) { cur = { mat: null, matQ: null, subs: [], idx: gs.length }; gs.push(cur); }
        cur.subs.push({ q: q, cq: cq, sol: sol });
      }
    });
    return gs.filter(function (g) { return g.subs.length; });
  }
  function saveMove(node, store) {
    var rec = { node: node, parent: node.parentElement, next: node.nextSibling };
    store.push(rec);
    return rec;
  }
  function restoreMoves(store) {
    store.slice().reverse().forEach(function (r) {
      try {
        if (!r.node || !r.parent) return;
        if (r.next && r.next.parentNode === r.parent) r.parent.insertBefore(r.node, r.next);
        else r.parent.appendChild(r.node);
      } catch (e) {}
    });
    store.length = 0;
  }
  // 隐藏材料区"弹出"按钮：粉笔原生组件，点它会把材料弹成独立大窗。
  // 进全屏分栏后材料已固定在左栏，这按钮没用还占位置。按文本精准命中，
  // 只给命中的元素打标记，由 CSS `.fbpp-board-on .fbpp-hide-pop` 隐藏；
  // 退出看板 body 去掉 fbpp-board-on 后自动恢复，不污染原题。
  function markMatPopup() {
    if (!board || !board.left) return 0;
    var hit = 0;
    var nodes = board.left.querySelectorAll('button,a,span,div,[role=button]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var t = (el.textContent || '').replace(/\s+/g, '');
      if (t !== '弹出') continue;           // 只认文字恰好是"弹出"的元素，避免误伤正文
      if (el.querySelector('article,p,fb-ng-question-material')) continue; // 跳过容器
      if (!el.classList.contains('fbpp-hide-pop')) { el.classList.add('fbpp-hide-pop'); hit++; }
    }
    return hit;
  }
  // 隐藏材料区顶部的"材料"标题条：粉笔原生的一行浅灰标题，位于 article.material-content
  // 之外、不参与一屏缩放，额外占约 70px 导致左栏一屏放不下。按文本"材料"精准命中标题，
  // 再向上找到那条较矮的标题行容器打标记，由 CSS 在看板内隐藏（退出自动恢复）。
  // 要求：命中元素文本恰为"材料"，且其祖先行高不超过 120px，避免误伤正文。
  function markMatTitle() {
    if (!board || !board.left) return 0;
    var hit = 0;
    var cands = board.left.querySelectorAll('div,span,p,h1,h2,h3,h4,h5,h6,strong,b,header');
    for (var i = 0; i < cands.length; i++) {
      var el = cands[i];
      var t = (el.textContent || '').replace(/\s+/g, '');
      if (t !== '材料') continue;                 // 文本恰好是"材料"
      if (el.querySelector('article,img,table,fb-ng-question-material')) continue; // 跳过容器
      var r = el.getBoundingClientRect();
      if (r.height > 120 || r.width < 20) continue; // 只要矮小的标题文字，不碰正文块
      // 向上找到那条浅灰标题行：父级仍只含短文本、且高度<=120 时才并入
      var box = el;
      for (var up = 0; up < 3 && box.parentElement; up++) {
        var par = box.parentElement;
        if (par === board.left || par.classList.contains('material-content')) break;
        var pr = par.getBoundingClientRect();
        var pt = (par.textContent || '').replace(/\s+/g, '');
        if (pr.height > 120 || pt.length > 24) break; // 父级已超出标题行范围，停在这层
        box = par;
      }
      if (!box.classList.contains('fbpp-hide-mattitle')) { box.classList.add('fbpp-hide-mattitle'); hit++; }
      break; // 只处理第一条，避免正文里的"材料"字样被误伤
    }
    return hit;
  }
  function mountMaterial(grp) {
    if (!grp.mat) return;
    var mc = grp.mat.querySelector('article.material-content') || grp.mat;
    var msh = makeSheet(mc, keyOf(grp.matQ, 'mat-fb', ADP.fb), { kind: 'mat' });
    makeBar(msh, mc); sizeSheet(msh);
    if (boardOff) setSheetOff(msh, true);   // 看板级已关草稿：新挂的画布保持关闭
    markMatPopup();
    markMatTitle();
  }
  function mountSub(sub) {
    var q = sub.q;
    var host = sub.cq ? (sub.cq.querySelector(SEL.fbQWrap) || sub.cq)
                      : (sub.sol ? (sub.sol.querySelector(SEL.fbSolWrap) || sub.sol) : null);
    if (!host) return;
    var ad = sub.cq ? ADP.fb : ADP.fbSol;
    var sh = makeSheet(host, keyOf(q, 'qf', ad), { wrap: true, kind: 'q' });
    makeBar(sh, host); makeLetterBox(q, host, ad); syncFeedback(q, ad); sizeSheet(sh);
    if (boardOff) setSheetOff(sh, true);   // 看板级已关草稿：作答重建后的画布保持关闭
  }
  function boardShow(idx) {
    if (!board) return;
    // 切组前先拆掉上一组的一屏包裹层，避免残留样式被带进 stash
    unfitAll();
    board.groups.forEach(function (g) {
      [g.mat].concat(g.subs.map(function (s) { return s.q; })).forEach(function (n) {
        if (n && n.parentElement && n.parentElement !== board.stash && n.parentElement !== board.left && n.parentElement !== board.right) {
          saveMove(n, board.moves);
        }
      });
    });
    // 先把所有组节点收进 stash
    board.groups.forEach(function (g) {
      if (g.mat) { board.stash.appendChild(g.mat); }
      g.subs.forEach(function (s) { board.stash.appendChild(s.q); });
    });
    var grp = board.groups[idx];
    board.idx = idx;
    // 当前组：材料 -> 左栏，子题 -> 右栏
    if (grp.mat) { board.left.appendChild(grp.mat); }
    grp.subs.forEach(function (s) { board.right.appendChild(s.q); });
    // 挂载画布（幂等：makeSheet 检查 host.__fbppSheet）
    if (grp.mat) mountMaterial(grp);
    grp.subs.forEach(function (s) { mountSub(s); });
    // 更新导航高亮
    [].slice.call(board.nav.querySelectorAll('[data-gi]')).forEach(function (b) {
      b.classList.toggle('fbpp-bd-on', +b.getAttribute('data-gi') === idx);
    });
    board.left.scrollTop = 0; board.right.scrollTop = 0;
    // 切组后默认活动题为材料（若该组有材料），否则第一道子题
    var defSh = grp.mat ? (function () { var mc = grp.mat.querySelector('article.material-content') || grp.mat; return mc.__fbppSheet; })() : null;
    if (!defSh && grp.subs.length) {
      var h0 = grp.subs[0].q.querySelector('.fbpp-host');
      defSh = h0 && h0.__fbppSheet;
    }
    if (defSh) setActive(defSh);
    // 重新量所有画布尺寸（节点刚 move，布局已定），随后计算一屏
    setTimeout(function () {
      try { sheets.forEach(function (sh) { if (sh.host && sh.host.isConnected) sizeSheet(sh); }); } catch (e) {}
      scheduleFit();
    }, 30);
  }
  // 看板级「关闭草稿」：一次收起两栏所有画布（左栏材料 + 右栏子题），
  // 解析视频 / 链接 / 选项恢复可点。笔迹保留，再点一次原样回来。
  function setBoardOff(on) {
    boardOff = !!on;
    sheets.slice().forEach(function (s) { try { setSheetOff(s, boardOff); } catch (e) {} });
    if (boardOffBtn) {
      boardOffBtn.textContent = boardOff ? '开启草稿' : '关闭草稿';
      boardOffBtn.classList.toggle('fbpp-on', boardOff);
    }
  }
  function enterBoard() {
    if (board) return;
    if (SPA_HOST) return;   // 新错题页原生就是左右分栏，再进看板只会把布局拆坏
    var groups = buildGroups();
    var matGroups = groups.filter(function (g) { return !!g.mat; });
    // 只有存在"带材料的组"才进看板（普通练习页不触发）
    if (!matGroups.length) return;
    var el = document.createElement('div');
    el.className = 'fbpp-board';
    var nav = document.createElement('div'); nav.className = 'fbpp-board-nav';
    var title = document.createElement('span'); title.className = 'fbpp-bd-title'; title.textContent = '资料分析';
    nav.appendChild(title);
    groups.forEach(function (g, i) {
      var b = document.createElement('button');
      b.type = 'button'; b.setAttribute('data-gi', i);
      var label = g.mat ? ('材料 ' + (i + 1)) : ('题 ' + (g.subs[0] ? (g.subs[0].q.querySelector('.options-title') || {}).textContent || '' : ''));
      b.textContent = label.trim() || ('组 ' + (i + 1));
      b.addEventListener('click', function (e) { e.stopPropagation(); boardShow(i); });
      nav.appendChild(b);
    });
    // 百化分/公式只在顶栏保留；进看板后顶栏仍显示，导航条不再重复放这两个按钮
    // 一屏开关
    var fitB = document.createElement('button'); fitB.className = 'fbpp-bd-fit';
    fitB.textContent = fitEnabled ? '一屏：开' : '一屏：关';
    fitB.title = '材料一屏：整块材料等比缩放到一屏内，不用滚动（默认开）';
    fitB.addEventListener('click', function (e) {
      e.stopPropagation();
      if (fitEnabled) { unfitAll(); fitEnabled = false; }
      else { fitEnabled = true; scheduleFit(); }
      fitB.textContent = fitEnabled ? '一屏：开' : '一屏：关';
      saveFitOpt();
    });
    nav.appendChild(fitB);
    // 看板级「关闭草稿」：一键收起整页草稿，方便点解析视频（不用一题一题关）
    var offB = document.createElement('button');
    offB.className = 'fbpp-bd-draftoff';
    offB.textContent = boardOff ? '开启草稿' : '关闭草稿';
    offB.title = '收起本页所有草稿（左栏材料 + 右栏题目），解析视频/链接/选项恢复可点；再点一次恢复，笔迹不丢';
    offB.addEventListener('click', function (e) { e.stopPropagation(); setBoardOff(!boardOff); });
    nav.appendChild(offB);
    boardOffBtn = offB;
    // 字号滑块（缓解一屏字小：行高锁固定 px，字号放大后屏幕上真正变大）
    var fsBox = document.createElement('span'); fsBox.className = 'fbpp-bd-fs';
    var fsRange = document.createElement('input');
    fsRange.type = 'range'; fsRange.min = '70'; fsRange.max = '200'; fsRange.step = '5';
    fsRange.value = String(Math.round(fontScale * 100));
    fsRange.title = '正文字号（100% = 粉笔原样）';
    var fsVal = document.createElement('b'); fsVal.textContent = Math.round(fontScale * 100) + '%';
    fsRange.addEventListener('input', function (e) {
      e.stopPropagation();
      fontScale = (+fsRange.value) / 100; fsVal.textContent = fsRange.value + '%';
      saveFitOpt(); scheduleFit();
    });
    fsBox.appendChild(document.createTextNode('字号'));
    fsBox.appendChild(fsRange); fsBox.appendChild(fsVal);
    nav.appendChild(fsBox);
    // "退出分栏"按钮不再单列：顶栏已有"关闭资料分析草稿纸"，二者重复，合并为一条工具栏
    var body = document.createElement('div'); body.className = 'fbpp-board-body';
    var left = document.createElement('div'); left.className = 'fbpp-board-left';
    var right = document.createElement('div'); right.className = 'fbpp-board-right';
    var split = document.createElement('div'); split.className = 'fbpp-bd-split';
    split.title = '左右拖动：调整材料 / 选项的宽度';
    var stash = document.createElement('div'); stash.style.cssText = 'display:none';
    body.appendChild(left); body.appendChild(split); body.appendChild(right);
    el.appendChild(body); el.appendChild(stash);
    document.body.appendChild(el);
    // 导航条并入顶栏：屏幕上只保留顶栏这一条工具栏，全部在最顶部
    if (!topbar || !topbar.isConnected) buildTopbar();
    if (topbar && topbar.isConnected) topbar.insertBefore(nav, topbar.firstChild);
    document.body.classList.add('fbpp-board-on');  // 看板模式：隐藏材料"弹出"按钮等，但顶栏保留
    board = { el: el, groups: groups, idx: 0, moves: [], nav: nav, left: left, right: right, split: split, stash: stash };
    // 顶栏保留显示，看板顶部紧贴顶栏底边（避免遮挡工具栏）
    placeTopbar();
    // 恢复上次拖动的栏宽比例
    applySplitRatio();
    // 拖动分隔条：pointer 事件 + setPointerCapture（照搬 8270 成熟做法）
    var drag = null, splitTick = 0;
    split.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      var total = body.clientWidth;
      drag = { id: e.pointerId, x0: e.clientX, w0: left.getBoundingClientRect().width, total: total };
      try { split.setPointerCapture(e.pointerId); } catch (e2) {}
      split.classList.add('on');
    }, true);
    split.addEventListener('pointermove', function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      e.preventDefault(); e.stopPropagation();
      var nw = drag.w0 + (e.clientX - drag.x0);
      var r = nw / (drag.total || 1);
      r = Math.max(0.25, Math.min(0.7, r));
      splitRatio = r;
      var pct = (r * 100).toFixed(2) + '%';
      left.style.flexBasis = pct; left.style.width = pct;
      // 拖动中：节流做轻量一屏重算（量两次的近似），松手再做精确重算
      if (!splitTick) {
        splitTick = ownTimeout(function () { splitTick = 0; try { fitAll(); } catch (e2) {} }, 60);
      }
    }, true);
    function endDrag(e) {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      drag = null; split.classList.remove('on');
      if (splitTick) { clearTimeout(splitTick); splitTick = 0; }
      saveSplit();
      // 松手：画布尺寸 + 一屏全套重算
      try {
        sheets.forEach(function (sh) { if (sh.host && sh.host.isConnected) sizeSheet(sh); });
        fitAll();
      } catch (e2) {}
    }
    split.addEventListener('pointerup', endDrag, true);
    split.addEventListener('pointercancel', endDrag, true);
    syncBar(); // 顶栏按钮文字切为"关闭资料分析草稿纸"（自动进看板时也要更新）
    boardShow(0);
    window.__fbppBoard = board;
    watchBoardDom(); // 作答后组件重建：微任务级即时修复，消除选项/材料闪烁
  }
  function exitBoard(byUser) {
    if (!board) return;
    unwatchBoardDom(); // 先停即时观察器，避免归位节点时触发误修复
    if (byUser) boardDismissed = true; // 用户主动退出：本次路由内不再自动进看板
    // 先拆一屏包裹层、还原字号，避免把缩放样式带回原题
    unfitAll();
    // 把 stash + 两栏里的所有节点移回原位
    var nodes = [].slice.call(board.stash.children)
      .concat([].slice.call(board.left.children))
      .concat([].slice.call(board.right.children));
    nodes.forEach(function (n) {
      var rec = null;
      for (var i = 0; i < board.moves.length; i++) if (board.moves[i].node === n) { rec = board.moves[i]; break; }
      try {
        if (rec && rec.parent) {
          if (rec.next && rec.next.parentNode === rec.parent) rec.parent.insertBefore(n, rec.next);
          else rec.parent.appendChild(n);
        }
      } catch (e) {}
    });
    board.moves.length = 0;
    // 导航条在顶栏里，board.el.remove() 不会带走它，需单独移除
    if (board.nav && board.nav.parentElement) board.nav.remove();
    board.el.remove();
    board = null;
    boardOff = false; boardOffBtn = null;   // 退出看板：草稿开关复位
    delete window.__fbppBoard;
      document.body.classList.remove('fbpp-board-on');  // 恢复全局顶栏
      topbar.style.top = '0px';
      placeTopbar(); // 退出看板后重新避让粉笔原生页头
      // 清除看板挂载的画布/工具条/字母盒，让普通 scan 重新接管
    sheets.forEach(function (sh) {
      try { if (sh.cover) sh.cover.remove(); if (sh.bar) sh.bar.remove(); } catch (e) {}
      if (sh.host) { sh.host.classList.remove('fbpp-host'); delete sh.host.__fbppSheet; }
    });
    sheets = [];
    // 清掉材料"弹出"按钮 / "材料"标题条的隐藏标记，退出看板后原题完整还原
    document.querySelectorAll('.fbpp-hide-pop').forEach(function (el) { el.classList.remove('fbpp-hide-pop'); });
    document.querySelectorAll('.fbpp-hide-mattitle').forEach(function (el) { el.classList.remove('fbpp-hide-mattitle'); });
    document.querySelectorAll('.fbpp-lbox,.fbpp-formula').forEach(function (el) { el.remove(); });
    schedule();
  }
  // 看板巡检：作答态切换后 Angular 会替换子题组件，需要给新组件补挂画布/字母盒
  // 看板修复核心：检测作答后 Angular 重建导致的新组件/材料丢失/标题条重现，
  // 立即重挂并打标记。全程幂等（只在确实缺失时动），可被微任务观察器与 1200ms 巡检
  // 反复调用而不自触发。返回是否需要重算一屏。
  function boardRepairCore() {
    if (!board) return false;
    var grp = board.groups[board.idx];
    if (!grp) return false;
    var needFit = false;
    // 作答后 Angular 重建题目组件时会把"被 move 出原 question 的材料节点"从 DOM 移除，
    // 导致左栏空白。巡检发现材料不在左栏就捞回来（节点内容完整，笔迹画布随之恢复）。
    if (grp.mat && grp.mat.parentElement !== board.left) {
      board.left.appendChild(grp.mat);
      needFit = true;
      (function (m) {
        setTimeout(function () {
          var mc = m.querySelector('article.material-content') || m;
          var sh = mc && mc.__fbppSheet;
          if (sh) sizeSheet(sh);
        }, 60);
      })(grp.mat);
    }
    // 材料画布：若 host 不在 sheets（被替换），重挂
    if (grp.mat) {
      var mc = grp.mat.querySelector('article.material-content') || grp.mat;
      if (mc && !mc.__fbppSheet) { mountMaterial(grp); needFit = true; }
      // Angular 作答后可能重建"弹出"按钮 / "材料"标题条，巡检重新打标记（内部幂等）
      markMatPopup();
      if (markMatTitle()) { needFit = true; board.left.scrollTop = 0; } // 新标题条被隐藏后布局变高，重算一屏消除滚动
    }
    // 当前显示的子题：检查每题挂载点是否仍有效
    grp.subs.forEach(function (s) {
      var host = s.cq ? (s.cq.querySelector(SEL.fbQWrap) || s.cq)
                      : (s.sol ? (s.sol.querySelector(SEL.fbSolWrap) || s.sol) : null);
      // 若原 cq/sol 节点已被 Angular 换掉（脱离 s.q），重新判定
      var cqNow = s.q.querySelector(':scope > ' + SEL.fbContent);
      var solNow = s.q.querySelector(':scope > ' + SEL.fbSol);
      var ad = cqNow ? ADP.fb : ADP.fbSol;
      var hostNow = cqNow ? (cqNow.querySelector(SEL.fbQWrap) || cqNow)
                          : (solNow ? (solNow.querySelector(SEL.fbSolWrap) || solNow) : null);
      if (hostNow && !hostNow.__fbppSheet) {
        // 作答换了题目组件：找到本题旧 sheet（按题节点归属，其次按 key），先迁笔迹再量锚点补偿
        var oldSh = null, k2 = keyOf(s.q, 'qf', ad);
        for (var j = 0; j < sheets.length; j++) {
          var hh = sheets[j].host;
          if (hh && hh !== hostNow && (s.q.contains(hh) || sheets[j].key === k2)) { oldSh = sheets[j]; break; }
        }
        s.cq = cqNow; s.sol = solNow;
        mountSub({ q: s.q, cq: cqNow, sol: solNow });
        if (oldSh) migrateSheet(oldSh, hostNow.__fbppSheet);
        needFit = true;
      }
    });
    // 清理失效 sheet（host 已脱离 DOM），并把活动题引用迁到同 key 的有效 sheet。
    // Angular 作答重建会把旧画布及其 sheet 留在数组里，若 activeSh 指向旧 sheet，
    // 顶栏撤销/橡皮就会作用在看不见的孤儿画布上（表现为"按钮没反应"）。
    var alive = sheets.filter(function (sh) { return sh.host && sh.host.isConnected; });
    if (alive.length !== sheets.length) {
      if (activeSh && activeSh.host && !activeSh.host.isConnected) {
        var repl = null;
        for (var i = 0; i < alive.length; i++) if (alive[i].key === activeSh.key) { repl = alive[i]; break; }
        // 同 key 的新 sheet 继承旧 sheet 的笔迹状态，并补偿作答态正文位移
        if (repl) migrateSheet(activeSh, repl);
        activeSh = repl || alive[0] || null;
      }
      sheets.forEach(function (sh) {
        if (sh.host && !sh.host.isConnected) {
          try { if (sh.cover) sh.cover.remove(); } catch (e) {}
          if (sh.host) delete sh.host.__fbppSheet;
          var idx = saveTimers[sh.key]; if (idx) { clearTimeout(idx); saveTimers[sh.key] = 0; }
        }
      });
      sheets = alive;
      syncBar();
    }
    return needFit;
  }
  // 1200ms 巡检兜底：延迟重算一屏（即时场景交给下面的 MutationObserver）
  function boardTick() {
    if (!board) return;
    // 保持每张笔迹的锚点测量为最新；组件被替换时用旧值算位移，不能等 rect 归零
    sheets.forEach(function (sh) { if (sh.host && sh.host.isConnected) measureAnchor(sh); });
    if (boardRepairCore()) scheduleFit();
  }

  // 作答后 Angular 把未作答组件换成作答组件：新组件先按粉笔默认样式渲染，
  // 若等 1200ms 巡检才发现并重挂，用户就看到"选项弹回默认样式→又弹回 2×2"的闪烁。
  // 这里在看板内挂一条 MutationObserver，subtree 节点一变就在微任务里立刻修复：
  // 微任务跑在浏览器绘制之前，样式/一屏在用户看到前就已覆盖，闪烁被消除。
  // 只监听 childList（不监听 style/attributes），且修复全程幂等，避免 8270 踩过的
  // "写样式→触发自己观察器→抽搐"死循环。
  var boardMo = null;
  function watchBoardDom() {
    unwatchBoardDom();
    if (!board || typeof MutationObserver !== 'function') return;
    boardMo = new MutationObserver(function () {
      if (!board) return;
      // 微任务内立即修复；有新挂载才同步重算一屏（不等 rAF/30ms）
      if (boardRepairCore()) { try { fitAll(); } catch (e) {} }
    });
    boardMo.observe(board.el, { childList: true, subtree: true });
  }
  function unwatchBoardDom() {
    if (boardMo) { try { boardMo.disconnect(); } catch (e) {} boardMo = null; }
  }

  /* ============ 7. 扫描挂载（幂等 + DOM 重渲染对抗） ============ */
  function keyOf(root, kind, ad) {
    var idx = ad.idx(root);
    var qelm = root.querySelector(ad.question);
    // 题干元素被作答态换掉时退回整块内容：key 只靠题号会在多材料页撞车，
    // 宁可多带一段正文，也别让同一页两道「1.」共用一张草稿。
    if (!qelm) qelm = root.querySelector('.ti-content') || root;
    var qtxt = qelm ? (qelm.textContent || '').trim().slice(0, 80) : '';
    return kind + '-' + (idx || hashStr(location.pathname)) + '-' + hashStr(qtxt);
  }
  // 挂一道普通题（两套通用）
  function mountQuestion(root, host, ad, kindPrefix, barHost) {
    var sh = makeSheet(host, keyOf(root, kindPrefix, ad), { wrap: true, kind: 'q' });
    makeBar(sh, host, barHost);
    makeLetterBox(root, host, ad);
    syncFeedback(root, ad);
    sizeSheet(sh);
  }
  function scan() {
    if (yielded) return;
    if (!mountAllowed()) return;   // spa 上只做错题页，套题页交给 8270
    // A 套：ti-container
    var tis = [].slice.call(document.querySelectorAll(SEL.ti));
    tis.forEach(function (ti) {
      var isMat = ti.classList.contains('fb-material-block');
      var content = ti.querySelector(':scope > ' + SEL.content);
      if (!content) return;
      if (isMat) {
        // 资料分析材料块：左右分栏（材料在左，草稿画布在右）
        if (!ti.classList.contains('fbpp-split')) ti.classList.add('fbpp-split');
        var paper = content.querySelector(':scope > .fbpp-matpaper');
        if (!paper) { paper = document.createElement('div'); paper.className = 'fbpp-matpaper'; content.appendChild(paper); }
        var msh = makeSheet(paper, keyOf(ti, 'mat', ADP.ti), { kind: 'mat' });
        makeBar(msh, paper);
        sizeSheet(msh);
        return;
      }
      // 新错题页有独立的粘性标题行：工具条挂那儿，别压住题干首行
      var tbar = SPA_HOST ? ti.querySelector(':scope > div.title') : null;
      mountQuestion(ti, content, ADP.ti, 'q', tbar);
    });
    // B 套：fb-local-question（未作答态）—— 看板模式下由看板接管，避免重复挂载冲突
    if (!board) {
      var fbQs = [].slice.call(document.querySelectorAll(SEL.fbQ));
      fbQs.forEach(function (q) {
        // 已被看板 move 走的节点（在 stash/看板内）跳过
        if (board && (board.left.contains(q) || board.right.contains(q) || board.stash.contains(q))) return;
        var mat = q.querySelector(':scope > fb-ng-question-material');
        if (mat) {
          if (!q.classList.contains('fbpp-split')) q.classList.add('fbpp-split');
          var mc = mat.querySelector('article.material-content') || mat;
          var msh = makeSheet(mc, keyOf(q, 'mat-fb', ADP.fb), { kind: 'mat' });
          makeBar(msh, mc);
          sizeSheet(msh);
        }
        // 未作答：fb-ng-choice-question；作答/解析：app-fb-practice-solution
        var cq = q.querySelector(':scope > ' + SEL.fbContent);
        if (cq) {
          mountQuestion(q, cq.querySelector(SEL.fbQWrap) || cq, ADP.fb, 'qf');
        } else {
          var sol = q.querySelector(':scope > ' + SEL.fbSol);
          if (sol) mountQuestion(q, sol.querySelector(SEL.fbSolWrap) || sol, ADP.fbSol, 'qf');
        }
      });
    }
    sheets = sheets.filter(function (sh) { return sh.host && sh.host.isConnected; });
  }

  var raf = 0;
  function schedule() { if (raf) return; raf = requestAnimationFrame(function () { raf = 0; try { scan(); } catch (e) {} }); }
  var mo = null;
  // 是否练习页：URL 含 /practice/ 或页面已有题目节点。列表页不匹配时脚本虽注入但不显顶栏。
  function isPracticePage() {
    if (SPA_HOST) return isErrorRoute();   // spa：只有错题路由才显顶栏
    if (/\/practice\//.test(location.pathname)) return true;
    return !!(document.querySelector(SEL.fbQ) || document.querySelector(SEL.ti));
  }
  // 顶栏存在性随页面同步：练习页建/显，列表页隐藏
  function syncTopbarPresence() {
    var bar = topbar || document.getElementById(TOPBAR_ID);
    var want = isPracticePage();
    if (want && !bar) { buildTopbar(); return; }
    if (!bar) return;
    if (want) { if (bar.style.display === 'none') { bar.style.display = ''; placeTopbar(); } }
    else { bar.style.display = 'none'; document.body.style.removeProperty('padding-top'); }
  }
  function start() {
    installStyle();
    installPenRouter();   // 手掌防误触：window 捕获层按 pointerType 分流（默认开）
    try { document.body.classList.toggle('fbpp-palm-on', !!passMode); } catch (e) {}
    syncTopbarPresence(); // 列表页注入但不显示顶栏
    // 点窗体外面收起公式/百化分弹窗（顶栏按钮除外）
    ownOn(document, 'pointerdown', function (e) {
      var p = document.getElementById(MF_ID);
      if (!p || !p.classList.contains('on')) return;
      var t = e.target;
      if (t && t.closest && (t.closest('#' + MF_ID) || t.closest('[data-mf]'))) return;
      mfClose();
    }, true);
    // 等题目渲染出来再判定：资料分析页进全屏分栏，否则走普通逐题挂载。
    // 抽成可重复调用：SPA 路由切换题目后要能重新引导，而不是只在首次加载跑一次。
    // 判定是否资料分析页：标题优先（准），结构兜底（应对标题未渲染/结构差异）。
    // 用"排除法"：明确是别的题型就判否，宁可让自动进看板失败也不在言语页挂资料按钮。
    // 判断题型模块：只认"当前题型"的精确标签，不扫整页正文，
    // 避免题型导航栏同时列出多个模块名时互相干扰。
    var MODULES = ['资料分析', '判断推理', '言语理解', '数量关系', '常识判断', '申论', '数量分析'];
    function pageModule() {
      var i, k, t, hit;
      // 1) document.title 命中即返回（页面标题就是当前练习）
      var title = document.title || '';
      for (i = 0; i < MODULES.length; i++) if (title.indexOf(MODULES[i]) >= 0) return MODULES[i];
      // 2) 页面里的精确短标签（文本恰好等于某题型名，排除长导航容器）
      //    必须排除脚本自己的 UI：看板顶栏也写着"资料分析"，扫到它会自我强化，
      //    导致误进看板后再也判不回非资料分析。
      var hits = [];
      var nodes = document.querySelectorAll('h1,h2,h3,h4,h5,span,div,p,b,strong,em,li,a');
      for (i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (node.closest && node.closest('#' + TOPBAR_ID + ',.fbpp-board,.fbpp-topbar')) continue;
        t = (node.textContent || '').trim();
        if (t.length > 12) continue;
        for (k = 0; k < MODULES.length; k++) {
          if (t === MODULES[k]) { hit = MODULES[k]; break; }
        }
        if (hit && hits.indexOf(hit) < 0) hits.push(hit);
        hit = null;
      }
      if (hits.length === 1) return hits[0];
      // 3) 页面没有独立标签时，正文只出现一种题型名也可判定；
      //    出现多种 = 题型导航，放弃判据避免互相干扰
      var bodyText = '';
      try { bodyText = (document.body.innerText || document.body.textContent || '').slice(0, 5000); } catch (e) {}
      var appear = [];
      for (i = 0; i < MODULES.length; i++) if (bodyText.indexOf(MODULES[i]) >= 0) appear.push(MODULES[i]);
      return appear.length === 1 ? appear[0] : '';
    }
    function detectMatPage() {
      // 新错题页里粉笔自己就把材料放左栏、题目放右栏（.left-part / .right-part），
      // 本脚本的看板会把这些节点搬走反而拆坏原生布局，一律不进看板。
      if (SPA_HOST) return false;
      // 题型标签优先：判断推理的"1拖5"同样带 fb-ng-question-material 节点，
      // 只靠"有没有材料"会把整页判断推理误判成资料分析。明确是别的题型直接判否。
      var mod = pageModule();
      if (mod && mod !== '资料分析') return false;
      if (mod === '资料分析') return true;
      // 没有可靠题型标签时，才退回结构判据
      try { if (buildGroups().some(function (g) { return !!g.mat; })) return true; } catch (e) {}
      var qs = document.querySelectorAll(SEL.fbQ);
      if ([].slice.call(qs).some(function (q) { return !!q.querySelector(':scope > fb-ng-question-material'); })) return true;
      if (document.querySelector('.ti.fb-material-block')) return true;
      return false;
    }
    function bootOnce() {
      if (yieldHref && yieldHref !== location.href) { yielded = false; yieldHref = ''; }  // 换路由重新判定
      if (yielded) return true;
      var qs = document.querySelectorAll(SEL.fbQ);
      var hasTi = document.querySelectorAll(SEL.ti).length;
      if (!qs.length && !hasTi) return false; // 还没渲染，下轮再来
      // 分工：资料分析页若已有别的草稿层（自动全开草稿），它自家草稿更完整 → 本脚本让位；
      // 其它题型两边都没有草稿，必须由本脚本兜住，所以只对资料分析让位，不整页让位。
      var isMatPage = detectMatPage();
      if (isMatPage && foreignDraftLayer()) { yieldHref = location.href; yieldPage(); return true; }
      // 从列表页软导航进练习页：此时顶栏可能还没建/还隐藏，补建并显示
      syncTopbarPresence();
      // 题目渲染后原生页头也稳定了，重新量顶栏让位
      placeTopbar();
      if (isMatPage) {
        // 自动进看板：题型已由 detectMatPage 判定为资料分析（含结构兜底），这里直接进。
        // boardDismissed：用户主动退出后本次路由内不再自动拉回。
        if (!board && !boardDismissed) { try { enterBoard(); } catch (e) {} }
        if (!board) scan(); // 进看板失败兜底：普通挂载也别让草稿全无
      } else {
        scan();
      }
      return true;
    }
    var bootTries = 0;
    var bootTimer = ownInterval(function () {
      bootTries++;
      var ok = false;
      try { ok = bootOnce(); } catch (e) {}
      // 非练习页（报告/列表/首页）可能永远没题目，最多轮询 10 秒即停，
      // 省得整站注入后长跑；后续靠路由监听 + 巡逻定时器接管。
      if (ok || bootTries > 100) clearInterval(bootTimer);
    }, 100);

    // === 关键：粉笔是 Angular SPA，站内切换题目只改 URL、不重载页面。
    // 用户脚本默认只在硬加载注入一次，软导航不会重跑 → 表现为"有时候不生效"。
    // 这里监听 URL 变化，主动拆掉旧看板 + 重新引导（成熟脚本的通用做法）。
    var lastUrl = location.href;
    function onRouteChange() {
      if (!window[GUARD] || window[GUARD].version !== VER) return; // 已被新实例接管，旧 hook 不再干预
      var urlNow = location.href;
      // 列表页 ↔ 练习页 都要同步顶栏存在性（不一定有题目渲染）
      syncTopbarPresence();
      if (urlNow === lastUrl) return;
      lastUrl = urlNow;
      // 换了题页：清除"用户主动退出"标记，允许新材料页自动进看板
      boardDismissed = false;
      // 新页面原生页头可能变高/变低，稍后重新量顶栏让位
      ownTimeout(placeTopbar, 60);
      // 拆掉旧看板：把 move 走的节点归位、清一屏包裹层，否则新题挂不上
      if (board) { try { exitBoard(); } catch (e) {} }
      // 重置 sheets / 活动题，避免指向已销毁的旧题
      try { flushAll(); } catch (e) {}
      sheets = sheets.filter(function (sh) { return sh.host && sh.host.isConnected; });
      activeSh = sheets[0] || null;
      // 未清干净的旧挂载也一并移除，让新题重新挂
      document.querySelectorAll('.fbpp-cover,.fbpp-bar,.fbpp-lbox,.fbpp-matpaper').forEach(function (el) {
        if (!el.closest || !el.closest('.fbpp-board')) { try { el.remove(); } catch (e) {} }
      });
      // 重启引导轮询
      var tries = 0;
      var rt = ownInterval(function () {
        tries++;
        var ok = false;
        try { ok = bootOnce(); } catch (e) {}
        if (ok || tries > 60) clearInterval(rt); // 最多再等 6 秒
      }, 100);
    }
    // hook pushState/replaceState（覆盖 Angular 路由的软导航）——记录原函数以便 destroy 还原
    ['pushState', 'replaceState'].forEach(function (name) {
      var orig = history[name];
      if (typeof orig !== 'function') return;
      CLEAN.histHooks.push({ name: name, orig: orig });
      history[name] = function () {
        var r = orig.apply(this, arguments);
        setTimeout(onRouteChange, 0); // 等 URL/微任务稳定后再判定
        return r;
      };
    });
    ownOn(window, 'popstate', onRouteChange);
    ownOn(window, 'hashchange', onRouteChange);

    if (typeof MutationObserver === 'function') {
      mo = new MutationObserver(function (muts) {
        // URL 变了但 pushState 被别的脚本改写/没触发 hook 时的兜底
        if (location.href !== lastUrl) { onRouteChange(); return; }
        if (board) return; // 看板模式下不接受页面 DOM 变更触发的 scan
        for (var i = 0; i < muts.length; i++) if (muts[i].addedNodes.length) { schedule(); break; }
      });
      mo.observe(document.documentElement, { childList: true, subtree: true });
    }
    ownInterval(function () {
      try {
        // 让位状态：换路由自动解除（其它题型要重新挂）；本页内则一直让着
        if (yielded) {
          if (yieldHref && yieldHref !== location.href) { yielded = false; yieldHref = ''; }
          else return;
        }
        // 资料分析页对方草稿层后来才出现（懒加载/后装脚本）→ 当场撤掉我们的画布让位。
        // 先查便宜的画布探测，再做题型判定（后者要扫正文）。
        if (foreignDraftLayer() && detectMatPage()) { yieldHref = location.href; yieldPage(); return; }
        syncTopbarPresence(); // 巡逻兜底：任何时刻 URL/页面形态变了都同步顶栏
        // 防误触的 body 标记也要守着：SPA 换页/组件重建后若被清掉，hover 阴影会回来
        document.body.classList.toggle('fbpp-palm-on', !!passMode);
        sheets.forEach(function (sh) { if (sh.host && sh.host.isConnected) sizeSheet(sh); });
        if (board) boardTick();
        else {
          // 普通模式兜底：bootTimer 超时那刻没题目、且 MutationObserver 漏触发时补挂。
          // scan 全程幂等（makeSheet/makeBar/makeLetterBox 都查已挂载），代价可控。
          if (yielded) return;
          var qs = document.querySelectorAll(SEL.fbQ), tis = document.querySelectorAll(SEL.ti);
          if (qs.length || tis.length) {
            // 材料晚渲染兜底：bootOnce 那刻材料组还没成型，现在成型了就自动进看板。
            // 必须先过 detectMatPage 题型判定——判断推理的"1拖5"也有材料节点，
            // 直接看 buildGroups 会把整页判断推理误拉进看板。
            if (!boardDismissed) {
              var isMatNow = false;
              try { isMatNow = detectMatPage(); } catch (e) {}
              if (isMatNow) { try { enterBoard(); } catch (e) {} }
            }
            if (board) return; // 刚进了看板，本轮不再普通挂载
            var mounted = sheets.filter(function (sh) { return sh.host && sh.host.isConnected; }).length;
            if (!mounted) scan();
          }
        }
      } catch (e) {}
    }, 1200);
    ownOn(window, 'pagehide', flushAll);
    ownOn(window, 'beforeunload', flushAll);
    ownOn(window, 'scroll', schedule, { passive: true });
    ownOn(window, 'resize', placeTopbar);
  }

  /* ============ 8. 调试与退出 ============ */
  window.__fbppDraft = {
    version: VER,
    diag: function () {
      return {
        url: location.href, version: VER, guardVersion: window[GUARD] ? window[GUARD].version : null,
        practicePage: isPracticePage(), topbar: !!(topbar && topbar.isConnected), board: !!board,
        palmReject: passMode, penSeen: penSeen, inStroke: !!inkSh, ownUISel: OWN_UI_SEL,
        yielded: yielded, foreignDraft: !!foreignDraftLayer(),
        questionNodes: document.querySelectorAll(SEL.fbQ).length + document.querySelectorAll(SEL.ti).length,
        sheets: sheets.length,
        // 页面上别人的画布（非本脚本 .fbpp-cover 内）：排查「两套草稿叠在一页」用
        foreignCanvases: [].slice.call(document.querySelectorAll('canvas')).filter(function (c) {
          return !(c.closest && c.closest('.fbpp-cover'));
        }).map(function (c) {
          var b = c.getBoundingClientRect();
          return { w: Math.round(b.width), h: Math.round(b.height), x: Math.round(b.x), y: Math.round(b.y),
                   parent: (c.parentElement && (c.parentElement.className || c.parentElement.tagName)) || '' };
        }).slice(0, 8),
        activeKey: activeSh ? activeSh.key : null, activeAt: activeSh ? activeSh.at : null, activeMode: activeSh ? activeSh.mode : null,
        byKey: sheets.map(function (s) { return { key: s.key, kind: s.kind, strokes: s.strokes.length, at: s.at, w: s.canvas.width, h: s.canvas.height, dpr: s.dpr, ver: s.ver, hostH: s.host ? Math.round(s.host.getBoundingClientRect().height) : 0, mode: s.mode, ax: s.ax, ay: s.ay, bax: s.bax, bay: s.bay }; })
      };
    },
    destroy: function () {
      // 1) 停所有定时器、撤所有监听器、还原 history hook
      CLEAN.timers.forEach(function (id) { try { clearInterval(id); clearTimeout(id); } catch (e) {} });
      CLEAN.timers.length = 0;
      CLEAN.listeners.forEach(function (a) { try { a[0].removeEventListener(a[1], a[2], a[3]); } catch (e) {} });
      CLEAN.listeners.length = 0;
      CLEAN.histHooks.forEach(function (h) { try { history[h.name] = h.orig; } catch (e) {} });
      CLEAN.histHooks.length = 0;
      if (mo) { try { mo.disconnect(); } catch (e) {} mo = null; }
      if (raf) { try { cancelAnimationFrame(raf); } catch (e) {} raf = 0; }
      // 2) 拆看板、存笔迹、清挂载
      if (board) { try { exitBoard(); } catch (e) {} }
      flushAll();
      sheets.forEach(function (sh) {
        try { if (sh.cover) sh.cover.remove(); if (sh.bar) sh.bar.remove(); } catch (e) {}
        if (sh.host) { sh.host.classList.remove('fbpp-host'); delete sh.host.__fbppSheet; }
      });
      sheets = [];
      try { document.body.classList.remove('fbpp-palm-on'); } catch (e) {}
      document.querySelectorAll('.fbpp-ink-root').forEach(function (el) { el.classList.remove('fbpp-ink-root'); });
      document.querySelectorAll('.fbpp-cover,.fbpp-bar,.fbpp-lbox,.fbpp-formula,.fbpp-matpaper').forEach(function (el) { el.remove(); });
      document.querySelectorAll('.fbpp-split').forEach(function (el) { el.classList.remove('fbpp-split'); });
      if (topbar) topbar.remove();
      topbar = null;
      var mf = document.getElementById(MF_ID); if (mf) mf.remove();
      document.body.classList.remove('fbpp-has-topbar');
      document.body.classList.remove('fbpp-is-mat');
      document.body.style.removeProperty('padding-top');
      var st = document.getElementById(STYLE_ID); if (st) st.remove();
      delete window.__fbppDraft;
      // 清 GUARD：若已被新实例接管（版本不同），别误删新实例的锁
      if (window[GUARD] && window[GUARD].version === VER) delete window[GUARD];
    }
  };
  // 让 GUARD 持有真正的 destroy，供下次重新注入时清理本实例
  if (window[GUARD] && window[GUARD].version === VER) window[GUARD].destroy = window.__fbppDraft.destroy;

  start();
})();
