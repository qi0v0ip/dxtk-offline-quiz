// ==UserScript==
// @name         dxtk 题库整库抓取（个人复习）
// @namespace    https://local.study/dxtk
// @version      1.0.0
// @description  顺序读取当前账号可访问的题目；完整保留尖括号/按键名选项；修复旧解析器误删的 <Esc>、<Ctrl>、<a> 等内容。
// @match        https://dxtk.ecnupress.com.cn/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

/* dxtk 题库采集器 v1.0.0（用户脚本 / 控制台通用版）
 * 修复：平台选项里的 <Esc>+<Delete>、<a>、<p>、<> 等尖括号内容不再被当作 HTML 标签删除。
 * 用法：登录平台后 F12 → Console，粘贴本文件全部内容并回车。
 */
(function () {
  'use strict';

/*
 * dxtk 题库采集核心（浏览器 / Node 通用）
 * 只调用当前账号本来就有权限访问的 /items/set 接口。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DXTKCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------- 文本与题目转换 ----------

  function normalizeAngleLiterals(v) {
    if (v == null) return '';
    var s = String(v);
    // 旧版曾把全角尖括号改成 ＜title＞ 之类来规避误删；这里统一还原为正常标签写法。
    s = s.replace(/[＜〈]\s*([\/／]?)\s*([A-Za-z][A-Za-z0-9]{0,24})([^<>＜＞〈〉]*?)\s*[＞〉]/g, function (_, slash, name, attrs) {
      return '<' + (slash ? '/' : '') + name + attrs + '>';
    });
    s = s.replace(/＜/g, '<').replace(/＞/g, '>');
    return s;
  }

  function htmlToText(v, keepLines, preserveTagLiteral) {
    if (v == null) return '';
    var s = normalizeAngleLiterals(v);
    // 平台前端按纯文本显示题目，<Esc>、<Ctrl>、<a>、<p>、<>、<body></body> 都是正文内容。
    // 主转换不再删除尖括号内容；只有真正的 <img src=...> 才替换为 [图片] 占位。
    var hasImg = /<img\b[^>]*\bsrc\s*=/i.test(s);
    if (hasImg) s = s.replace(/<img\b[^>]*>/gi, ' ');
    if (!preserveTagLiteral) {
      s = s
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|tr|h[1-6]|section|article)>/gi, '\n')
        .replace(/<[^>]*>/g, ' ');
    }
    s = s
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/gi, '&');
    if (keepLines) {
      s = s
        .replace(/\r/g, '')
        .split('\n')
        .map(function (x) { return x.replace(/[ \t\u3000]+/g, ' ').trim(); })
        .filter(Boolean)
        .join('\n');
    } else {
      s = s.replace(/\s+/g, ' ').trim();
    }
    if (hasImg) s = (s ? s + ' ' : '') + '[图片]';
    return s;
  }

  function hashQuestion(q) {
    var identity = q && q.sourceKey ? 'source:' + String(q.sourceKey) + '\u0004' : '';
    var s = identity + String(q.stem || '') + '\u0001' +
      (q.options || []).map(function (o) { return String(o.key) + '\u0002' + String(o.text); }).join('\u0003');
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'q' + (h >>> 0).toString(36) + s.length.toString(36);
  }

  function extractSourceId(it) {
    if (!it || typeof it !== 'object') return null;
    var objects = [it];
    ['item', 'questionInfo', 'question_info', 'detail'].forEach(function (k) {
      if (it[k] && typeof it[k] === 'object' && !Array.isArray(it[k])) objects.push(it[k]);
    });
    var aliases = ['id', 'itemid', 'questionid', 'qid', 'item_id', 'question_id', 'uuid'];
    for (var oi = 0; oi < objects.length; oi++) {
      var obj = objects[oi];
      var keys = Object.keys(obj);
      for (var ai = 0; ai < aliases.length; ai++) {
        var found = keys.find(function (k) { return k.toLowerCase() === aliases[ai]; });
        if (!found) continue;
        var v = obj[found];
        if (v !== null && v !== undefined && (typeof v === 'string' || typeof v === 'number')) {
          var value = String(v).trim();
          if (value) return { field: found, value: value };
        }
      }
    }
    return null;
  }

  // 保留平台记录中可能代表题号/排序的原始字段。
  // 注意：sourcePage/sourceIndex 只是接口分页位置，不等于网站显示题号。
  function collectSourceMeta(value) {
    var result = { keys: [], scalar: {} };
    var skipValue = /^(question|stem|title|explanation|analysis|answer|choice[a-h]|content|description)$/i;
    function walk(obj, prefix, depth) {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 3) return;
      Object.keys(obj).forEach(function (key) {
        var path = prefix ? prefix + '.' + key : key;
        result.keys.push(path);
        var v = obj[key];
        if (v == null) return;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          if (!skipValue.test(key) && String(v).length <= 200) result.scalar[path] = v;
        } else if (typeof v === 'object' && !Array.isArray(v)) {
          walk(v, path, depth + 1);
        }
      });
    }
    walk(value, '', 0);
    return result;
  }

  function contentSignature(q) {
    return String(q.type || '') + '\u0001' + String(q.stem || '') + '\u0002' +
      (q.options || []).map(function (o) { return String(o.key) + '\u0003' + String(o.text); }).join('\u0004');
  }

  function identitySignature(q) {
    return contentSignature(q) + '\u0005' + JSON.stringify(q.answer || []);
  }

  function hashText(s) {
    var h = 2166136261;
    s = String(s || '');
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36) + s.length.toString(36);
  }

  // 仅按接口分页位置排序；不得将其解释为网站显示的题号。
  function sortQuestions(list) {
    return list.slice().sort(function (a, b) {
      var ap = a.sourcePage == null ? Number.MAX_SAFE_INTEGER : Number(a.sourcePage);
      var bp = b.sourcePage == null ? Number.MAX_SAFE_INTEGER : Number(b.sourcePage);
      if (ap !== bp) return ap - bp;
      var ai = a.sourceIndex == null ? Number.MAX_SAFE_INTEGER : Number(a.sourceIndex);
      var bi = b.sourceIndex == null ? Number.MAX_SAFE_INTEGER : Number(b.sourceIndex);
      return ai - bi;
    });
  }

  function judgeOf(v) {
    var s = String(v == null ? '' : v).trim().replace(/[。．.]$/, '');
    if (!s) return null;
    if (/^(正确|对|是|true|t|√|✓|1)$/i.test(s)) return '对';
    if (/^(错误|错|否|false|f|×|✗|0)$/i.test(s)) return '错';
    return null;
  }

  function resolveAnswer(raw, options) {
    if (raw == null) return null;
    options = Array.isArray(options) ? options : [];
    var s0 = String(raw).trim();
    if (!s0) return null;
    var tokens = s0.split(/[,，、;；\s/|]+/).filter(Boolean);
    var keys = [];
    for (var i = 0; i < tokens.length; i++) {
      var s = tokens[i].trim();
      if (!s) continue;
      if (/^[A-Ha-h]$/.test(s)) {
        var up = s.toUpperCase();
        var o = options.find(function (x) { return String(x.key).toUpperCase() === up; }) ||
          options[up.charCodeAt(0) - 65];
        if (o && keys.indexOf(o.key) < 0) keys.push(o.key);
        continue;
      }
      var exact = options.find(function (x) { return x.text === s; });
      if (exact && keys.indexOf(exact.key) < 0) keys.push(exact.key);
    }
    if (!keys.length) return null;
    return { type: keys.length > 1 ? 'multiple' : 'single', answer: keys };
  }

  function rawAnswerTexts(raw) {
    var values = Array.isArray(raw) ? raw : [raw];
    return values.map(function (v) {
      if (v == null) return '';
      if (typeof v === 'object') {
        if (v.text != null) v = v.text;
        else if (v.value != null) v = v.value;
        else return '';
      }
      return htmlToText(v, false, true);
    }).filter(Boolean);
  }

  function isChoiceLetterAnswer(raw) {
    var s = Array.isArray(raw) ? raw.join(',') : String(raw == null ? '' : raw);
    s = s.trim();
    return /^[A-H](?:\s*[,，、;；|/]\s*[A-H])*$/i.test(s);
  }

  function fromPlatformItem(it, meta) {
    meta = meta || {};
    function invalid(reason) { meta.reason = reason; return null; }
    if (!it || typeof it !== 'object') return invalid('返回项不是对象');
    var stemRaw = it.question != null ? it.question : (it.stem != null ? it.stem : it.title);
    var stem = htmlToText(stemRaw, true, true);
    if (!stem) return invalid('题干为空');

    var t = Number(it.type);
    var analysis = htmlToText(it.explanation || it.analysis || '', true, true);
    var type = 'fill';
    var options = [];
    var answer = [];

    if (t === 1) {
      type = 'single';
      // 平台数据中的选项字段偶尔会出现 G/H，或大小写不同；统一按字段名读取。
      var ownKeys = Object.keys(it);
      for (var i = 0; i < 8; i++) {
        var k = String.fromCharCode(65 + i);
        var rawKey = ownKeys.find(function (name) { return name.toLowerCase() === ('choice' + k).toLowerCase(); });
        var raw = rawKey ? it[rawKey] : null;
        if (raw == null) continue;
        var text = htmlToText(raw, false, true) || (/<img\b/i.test(String(raw)) ? '[图片选项]' : '');
        if (text) options.push({ key: k, text: text });
      }

      // 旧版转换器把“题型标为选择题、但答案是文字且选项字段缺失”的记录丢弃了。
      // 这类记录按答案文本恢复为填空题；若答案只是 A-H 选项代码，仍保留为未解析记录。
      if (options.length < 2) {
        var freeAnswers = rawAnswerTexts(it.answer);
        if (freeAnswers.length && !isChoiceLetterAnswer(it.answer)) {
          type = 'fill';
          options = [];
          answer = freeAnswers;
        } else {
          return invalid('选择题选项不足两个，且答案无法安全识别为填空答案');
        }
      } else {
        // 只按完整 token 解析 A/B/C 等选项键，不能在答案单词内部搜索 A-H 字母，
        // 否则像“Tab”这样的文字答案会被误判成选项 A、B。
        var r = resolveAnswer(it.answer, options);
        if (!r) return invalid('选择题答案无法解析：' + String(it.answer == null ? '' : it.answer));
        answer = r.answer;
        type = r.type;
      }
    } else if (t === 2) {
      type = 'judge';
      var a = String(it.answer == null ? '' : it.answer).trim().toLowerCase();
      if (['true', '1', '对', '正确', '是', 't'].indexOf(a) >= 0) answer = ['对'];
      else if (['false', '0', '错', '错误', '否', 'f'].indexOf(a) >= 0) answer = ['错'];
      else return invalid('判断题答案无法识别：' + a);
    } else {
      type = 'fill';
      var rawFill = Array.isArray(it.answer) ? it.answer.join(';') : (it.answer == null ? '' : String(it.answer));
      answer = rawFill.split(/[;；]/).map(function (x) { return htmlToText(x, false, true); }).filter(Boolean);
      if (!answer.length) return invalid('填空题答案为空');
    }

    var sourceIdentity = extractSourceId(it);
    var sourceKey = sourceIdentity
      ? 'platform:' + sourceIdentity.field.toLowerCase() + ':' + sourceIdentity.value
      : '';
    var q = {
      id: '',
      type: type,
      stem: stem,
      options: type === 'judge' ? [] : options,
      answer: answer,
      analysis: analysis,
      source: 'dxtk'
    };
    if (sourceKey) q.sourceKey = sourceKey;
    if (sourceIdentity) {
      q.sourceId = sourceIdentity.value;
      q.sourceIdField = sourceIdentity.field;
    }
    if (meta.page != null) q.sourcePage = Number(meta.page);
    if (meta.index != null) q.sourceIndex = Number(meta.index);
    if (meta.ordinal != null) q.collectorOrdinal = Number(meta.ordinal);
    q.sourceMeta = collectSourceMeta(it);
    q.id = hashQuestion(q);
    return q;
  }

  // ---------- 采集器 ----------

  function clamp(n, min, max) {
    n = Number(n) || min;
    return Math.max(min, Math.min(max, n));
  }

  function num(v) {
    var n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function createCollector(options) {
    var opt = options || {};
    var apiBase = (opt.apiBase ||
      (typeof window !== 'undefined' && window.__DXTK_API_BASE__) ||
      'https://dxtk.ecnupress.com.cn/api').replace(/\/$/, '');
    var token = opt.token || '';
    var concurrency = clamp(opt.concurrency || 3, 1, 6);
    var maxPages = clamp(opt.maxPages || 5000, 10, 100000);
    var throttleMs = opt.throttleMs == null ? 60 : Math.max(0, Number(opt.throttleMs) || 0);
    var onEvent = typeof opt.onEvent === 'function' ? opt.onEvent : function () {};
    var fetchImpl = opt.fetch || (typeof fetch !== 'undefined' ? fetch : null);
    var signal = opt.signal || null;

    var started = Date.now();
    var map = new Map();
    var byType = { single: 0, multiple: 0, judge: 0, fill: 0 };
    var requests = 0;
    var retries = 0;
    var duplicates = 0;
    var contentDuplicates = 0;
    var duplicatePages = 0;
    var sourceIdCount = 0;
    var fallbackIdentityCount = 0;
    var sourceIdFields = Object.create(null);
    var invalid = 0;
    var invalidSamples = [];
    var invalidRecords = [];
    var pageRowCounts = Object.create(null);
    var attemptedPages = [];
    var failedPages = [];
    var rawRows = 0;
    var contentSeen = new Set();
    var fallbackOccurrences = new Map();
    var pageFingerprints = new Map();
    var pageNumbers = new Set();
    var totalHint = 0;
    var effectiveSize = 0;
    var pagesDone = 0;
    var warning = '';
    var failedPage = 0;
    var failedMessage = '';
    var nextSlot = 0;

    function aborted() {
      return !!(signal && signal.aborted);
    }

    function abortError() {
      var e = new Error('已停止');
      e.__abort = true;
      return e;
    }

    function fatal(message, status) {
      var e = new Error(message);
      e.__fatal = true;
      if (status) e.status = status;
      return e;
    }

    function emit(type, data) {
      try {
        onEvent(Object.assign({ type: type }, data || {}));
      } catch (e) { /* ignore */ }
    }

    function sleep(ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    async function throttle() {
      if (!throttleMs) return;
      var now = Date.now();
      var slot = Math.max(now, nextSlot);
      nextSlot = slot + throttleMs;
      if (slot > now) await sleep(slot - now);
    }

    async function apiGet(path, params, quick) {
      var url = new URL(apiBase + path);
      if (params) {
        Object.keys(params).forEach(function (k) {
          var v = params[k];
          if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, v);
        });
      }
      var retryLimit = quick ? 1 : 4;
      var timeoutMs = quick ? 12000 : 30000;
      var lastErr = null;

      for (var attempt = 0; attempt <= retryLimit; attempt++) {
        if (aborted()) throw abortError();
        await throttle();
        if (aborted()) throw abortError();
        var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var timedOut = false;
        var onAbort = function () { if (ctrl) ctrl.abort(); };
        var timer = null;
        if (ctrl) {
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(function () { timedOut = true; ctrl.abort(); }, timeoutMs);
        }
        try {
          requests++;
          var res = await fetchImpl(url.toString(), {
            method: 'GET',
            headers: { token: token },
            credentials: 'same-origin',
            cache: 'no-store',
            signal: ctrl ? ctrl.signal : undefined
          });
          if (res.status === 401 || res.status === 403) {
            throw fatal('登录状态失效（HTTP ' + res.status + '），请重新登录后再试', res.status);
          }
          if (res.status === 429 || res.status >= 500) {
            var e429 = new Error('HTTP ' + res.status);
            e429.status = res.status;
            throw e429;
          }
          if (!res.ok) {
            throw fatal('HTTP ' + res.status, res.status);
          }
          var data = await res.json();
          if (data && data.code != null && Number(data.code) !== 200) {
            var msg = data.message || data.msg || ('接口返回 code ' + data.code);
            if (Number(data.code) === 10013 || /频繁|稍后|超时|timeout|busy/i.test(msg)) {
              throw new Error(msg);
            }
            throw fatal(msg);
          }
          return data;
        } catch (e) {
          if (e && (e.__fatal || e.__abort)) throw e;
          if (e && e.name === 'AbortError') {
            if (aborted()) throw abortError();
            e = new Error(timedOut ? '请求超时（' + Math.round(timeoutMs / 1000) + ' 秒）' : '请求被中断');
          }
          lastErr = e;
          if (attempt >= retryLimit) break;
          retries++;
          var wait = Math.min(6000, 350 * Math.pow(2, attempt)) + Math.floor(Math.random() * 250);
          emit('retry', {
            attempt: attempt + 1,
            wait: wait,
            message: (e && e.message) || String(e)
          });
          await sleep(wait);
        } finally {
          if (timer) clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
        }
      }
      var finalErr = fatal('请求失败：' + ((lastErr && lastErr.message) || lastErr || '未知错误'));
      if (lastErr && lastErr.status) finalErr.status = lastErr.status;
      throw finalErr;
    }

    async function getPage(page, size, quick) {
      var data = await apiGet('/items/set/' + page + '/' + size, null, quick);
      var d = data && data.data;
      var list = d && Array.isArray(d.item_list) ? d.item_list : null;
      if (!list) {
        throw fatal((data && (data.message || data.msg)) || '接口返回格式异常');
      }
      return list;
    }

    async function getTotalHint() {
      try {
        var data = await apiGet('/items/stat/1', null, true);
        var t = data && data.data && data.data.Total;
        if (t && typeof t === 'object') {
          var n = num(t.select) + num(t.fill) + num(t.judge);
          if (n > 0) return n;
        }
      } catch (e) {
        if (e && e.__abort) throw e;
      }
      return 0;
    }

    function rawPageFingerprint(list) {
      var parts = list.map(function (it) {
        var sid = extractSourceId(it);
        if (sid) return 'id:' + sid.field.toLowerCase() + ':' + sid.value;
        var q = fromPlatformItem(it);
        if (q) return 'content:' + hashText(identitySignature(q));
        var raw = '';
        try { raw = JSON.stringify(it); } catch (e) { raw = String(it && it.question || ''); }
        return 'invalid:' + hashText(raw);
      });
      parts.sort();
      return hashText(parts.join('\\u0003')) + ':' + parts.length;
    }

    function cloneRawRecord(value) {
      try { return JSON.parse(JSON.stringify(value)); }
      catch (e) { return { serializationError: String(e), preview: String(value && value.question || value || '') }; }
    }

    function addItems(list, page) {
      var added = 0;
      var fresh = [];
      for (var i = 0; i < list.length; i++) {
        var ordinal = (page - 1) * effectiveSize + i + 1;
        var meta = { page: page, index: i, ordinal: ordinal };
        var q = fromPlatformItem(list[i], meta);
        if (!q) {
          invalid++;
          var bad = list[i] || {};
          var sid = extractSourceId(bad);
          var invalidEntry = {
            page: page,
            index: i,
            collectorOrdinal: ordinal,
            sourceId: sid ? sid.value : '',
            type: bad.type == null ? '' : String(bad.type),
            reason: meta.reason || '未知解析错误',
            questionPreview: htmlToText(bad.question || bad.stem || '', false).slice(0, 160),
            rawKeys: Object.keys(bad),
            sourceMeta: collectSourceMeta(bad),
            raw: cloneRawRecord(bad)
          };
          invalidSamples.push({
            page: invalidEntry.page,
            index: invalidEntry.index,
            collectorOrdinal: invalidEntry.collectorOrdinal,
            sourceId: invalidEntry.sourceId,
            type: invalidEntry.type,
            reason: invalidEntry.reason,
            questionPreview: invalidEntry.questionPreview,
            rawKeys: invalidEntry.rawKeys
          });
          invalidRecords.push(invalidEntry);
          continue;
        }
        if (!q.sourceKey) {
          var fallbackSignature = identitySignature(q);
          var occurrence = (fallbackOccurrences.get(fallbackSignature) || 0) + 1;
          fallbackOccurrences.set(fallbackSignature, occurrence);
          q.sourceKey = 'fallback:' + hashText(fallbackSignature) + ':' + occurrence;
          q.id = hashQuestion(q);
        }
        var key = q.sourceKey || q.id;
        if (map.has(key)) {
          duplicates++;
          var prior = map.get(key);
          var priorPage = Number(prior.sourcePage) || Number.MAX_SAFE_INTEGER;
          var priorIndex = Number(prior.sourceIndex) || Number.MAX_SAFE_INTEGER;
          if (page < priorPage || (page === priorPage && i < priorIndex)) map.set(key, q);
          continue;
        }
        if (q.sourceId != null) {
          sourceIdCount++;
          var idField = q.sourceIdField || 'unknown';
          sourceIdFields[idField] = (sourceIdFields[idField] || 0) + 1;
        } else {
          fallbackIdentityCount++;
        }
        var sig = contentSignature(q);
        if (contentSeen.has(sig)) contentDuplicates++;
        else contentSeen.add(sig);
        map.set(key, q);
        if (byType[q.type] == null) byType[q.type] = 0;
        byType[q.type]++;
        added++;
        fresh.push(q);
      }
      if (fresh.length) emit('batch', { questions: fresh, added: fresh.length });
      return added;
    }

    function emitProgress(page) {
      emit('progress', {
        count: map.size,
        page: page,
        pages: pagesDone,
        requests: requests,
        byType: Object.assign({}, byType),
        totalHint: totalHint,
        elapsed: Date.now() - started,
        duplicates: duplicates,
        invalid: invalid
      });
    }

    // 探测接口允许的最大分页；同时判断是否已经取完。
    async function probe() {
      var sizes = [1000, 500, 200, 100, 50, 30, 20, 10];
      var lastErr = null;
      for (var round = 0; round < 2; round++) {
        for (var i = 0; i < sizes.length; i++) {
          var size = sizes[i];
          if (aborted()) throw abortError();
          emit('status', { text: '探测分页大小（每页 ' + size + '）…' });
          var list;
          try {
            list = await getPage(1, size, true);
          } catch (e) {
            if (e && e.__abort) throw e;
            if (e && e.__fatal && /登录/.test(e.message)) throw e;
            lastErr = e;
            continue;
          }
          if (!list.length) {
            return { size: size, page1: [], done: true };
          }
          if (list.length === size) {
            return { size: size, page1: list, done: false };
          }
          // 返回条数少于请求值：可能是最后一页，也可能是服务端分页上限。
          // 用相同条数再取第 2 页：有数据说明被截断，没有则说明已取完。
          var list2 = [];
          try {
            list2 = await getPage(2, list.length, true);
          } catch (e) {
            if (e && e.__abort) throw e;
            // 第 2 页失败时按“被截断”处理，交给正式分页重试。
          }
          if (!list2.length) {
            return { size: list.length, page1: list, done: true };
          }
          return { size: list.length, page1: list, done: false };
        }
        // 一整轮都失败（多半是临时限流/网络抖动），等一会儿再试一轮
        if (round === 0) {
          emit('status', { text: '接口暂时无响应，2 秒后重试…' });
          await sleep(2000);
        }
      }
      throw fatal('无法确定分页大小' + (lastErr ? '：' + lastErr.message : ''));
    }

    function collectOrderFieldSamples(questions, badRecords) {
      var counts = Object.create(null);
      var samples = Object.create(null);
      function visit(meta) {
        if (!meta || !meta.scalar) return;
        Object.keys(meta.scalar).forEach(function (key) {
          if (!/(order|sort|seq|serial|position|rank|number|\bnum\b|\bno\b|index|ordinal|xuhao|paixu|shunxu)/i.test(key)) return;
          counts[key] = (counts[key] || 0) + 1;
          if (!samples[key]) samples[key] = [];
          if (samples[key].length < 8) samples[key].push(meta.scalar[key]);
        });
      }
      (questions || []).forEach(function (q) { visit(q.sourceMeta); });
      (badRecords || []).forEach(function (q) { visit(q.sourceMeta); });
      return { counts: counts, samples: samples };
    }

    function finish(abortedFlag) {
      var questions = sortQuestions(Array.from(map.values()));
      if (!warning && failedPage) {
        warning = '第 ' + failedPage + ' 页请求失败（' + failedMessage + '），已停止；可以稍后补抓。';
      }
      if (!warning && duplicatePages) {
        warning = '检测到接口重复返回相同分页，已停止继续请求，避免重复抓取。';
      }
      if (!warning && totalHint && rawRows < totalHint && !abortedFlag) {
        warning = '接口统计约 ' + totalHint + ' 条，实际读取 ' + rawRows + ' 条原始记录；请结合解析失败与账号可见范围判断是否完整。';
      }
      if (invalid) {
        warning = (warning ? warning + '；' : '') + '其中 ' + invalid + ' 条未能解析，诊断样例已写入导出文件。';
      }
      if (fallbackIdentityCount && !sourceIdCount) {
        warning = (warning ? warning + '；' : '') + '接口记录中未识别到平台 ID，备用身份由题目内容、标准答案和相同记录的出现次数组成。';
      }
      var sortedPages = Array.from(pageNumbers).sort(function (a, b) { return a - b; });
      var pageGaps = [];
      var expectedPages = totalHint > 0 && effectiveSize > 0 ? Math.ceil(totalHint / effectiveSize) : (sortedPages.length ? sortedPages[sortedPages.length - 1] : 0);
      for (var pg = 1; pg <= expectedPages; pg++) {
        if (!pageNumbers.has(pg)) pageGaps.push(pg);
      }
      // 分开判断“接口分页完整”和“题目解析完整”，避免原始记录全到达但解析失败时仍误报 complete=true。
      var transportComplete = !abortedFlag && failedPages.length === 0 && duplicatePages === 0 &&
        (totalHint > 0 ? rawRows === totalHint : true) && pageGaps.length === 0;
      var parseComplete = invalid === 0;
      var complete = transportComplete && parseComplete;
      if (pageGaps.length) {
        warning = (warning ? warning + '；' : '') + '发现分页缺口：' + pageGaps.slice(0, 20).join(',') + (pageGaps.length > 20 ? '…' : '');
      }
      var result = {
        questions: questions,
        count: questions.length,
        rawRows: rawRows,
        byType: Object.assign({}, byType),
        requests: requests,
        retries: retries,
        duplicates: duplicates,
        contentDuplicates: contentDuplicates,
        duplicatePages: duplicatePages,
        sourceIdCount: sourceIdCount,
        fallbackIdentityCount: fallbackIdentityCount,
        sourceIdFields: Object.assign({}, sourceIdFields),
        orderFieldSamples: collectOrderFieldSamples(questions, invalidRecords),
        invalid: invalid,
        invalidSamples: invalidSamples.slice(),
        invalidRecords: invalidRecords.slice(),
        totalHint: totalHint,
        effectiveSize: effectiveSize,
        pageSize: effectiveSize,
        expectedPages: expectedPages,
        attemptedPages: attemptedPages.slice(),
        failedPages: failedPages.slice(),
        pageRowCounts: Object.assign({}, pageRowCounts),
        complete: complete,
        transportComplete: transportComplete,
        parseComplete: parseComplete,
        pages: pagesDone,
        pageNumbers: sortedPages,
        pageGaps: pageGaps,
        elapsed: Date.now() - started,
        aborted: !!abortedFlag,
        warning: warning
      };
      emit('done', { result: result });
      return result;
    }

    async function run() {
      if (!fetchImpl) throw fatal('当前环境不支持 fetch');
      if (!token) throw fatal('未找到登录 token，请先登录平台');

      emit('status', { text: '读取题库统计…' });
      totalHint = await getTotalHint();
      if (aborted()) return finish(true);

      var p = await probe();
      effectiveSize = p.size;
      emit('probe', { size: p.size, totalHint: totalHint, done: p.done });
      attemptedPages.push(1);
      pageRowCounts[1] = p.page1.length;
      rawRows += p.page1.length;
      pageNumbers.add(1);
      pageFingerprints.set(rawPageFingerprint(p.page1), 1);
      addItems(p.page1, 1);
      pagesDone = 1;
      emitProgress(1);

      if (p.done) return finish(false);
      if (aborted()) return finish(true);

      var expectedPages = totalHint > 0 ? Math.ceil(totalHint / effectiveSize) : maxPages;
      var endedOnEmpty = !!p.done;

      // 已知总量时严格逐页读取预期页数，不再由某个并发请求提前返回空页来终止整个任务。
      // 顺序请求也让页号和页内索引完全可审计。
      if (!p.done) {
        for (var page = 2; page <= expectedPages && page <= maxPages; page++) {
          if (aborted()) break;
          attemptedPages.push(page);
          var list;
          try {
            list = await getPage(page, effectiveSize, false);
          } catch (e) {
            if (e && e.__abort) break;
            if (e && e.__fatal && (e.status === 401 || e.status === 403)) throw e;
            failedPages.push({ page: page, reason: (e && e.message) || String(e) });
            warning = warning || ('第 ' + page + ' 页读取失败；已继续尝试后续页。');
            emitProgress(page);
            continue;
          }

          if (!list.length) {
            if (totalHint > 0 && rawRows < totalHint) {
              failedPages.push({ page: page, reason: '接口提前返回空页，但统计总量尚未达到' + totalHint });
              warning = warning || ('第 ' + page + ' 页提前返回空页；后续页仍会继续核查。');
              emitProgress(page);
              continue;
            }
            endedOnEmpty = true;
            break;
          }

          var fingerprint = rawPageFingerprint(list);
          var previousHits = pageFingerprints.get(fingerprint) || 0;
          if (previousHits > 0) {
            duplicatePages++;
            failedPages.push({ page: page, reason: '分页内容与已读取页面完全相同' });
            warning = warning || ('第 ' + page + ' 页与此前页面重复；该页未重复计入题库。');
            emitProgress(page);
            continue;
          }
          pageFingerprints.set(fingerprint, 1);
          pageNumbers.add(page);
          pageRowCounts[page] = list.length;
          rawRows += list.length;
          addItems(list, page);
          pagesDone++;
          emitProgress(page);

        }
      }

      if (expectedPages > maxPages) {
        warning = warning || ('预计需要 ' + expectedPages + ' 页，超过当前最大页数 ' + maxPages + '。');
      }
      if (!totalHint && !endedOnEmpty && attemptedPages.length >= maxPages) {
        warning = warning || ('已达到最大页数 ' + maxPages + '，无法确认题库完整。');
      }
      return finish(aborted());
    }

    return {
      run: run,
      getState: function () {
        return {
          count: map.size,
          byType: Object.assign({}, byType),
          requests: requests,
          effectiveSize: effectiveSize,
          totalHint: totalHint
        };
      }
    };
  }

  return {
    htmlToText: htmlToText,
    hashQuestion: hashQuestion,
    fromPlatformItem: fromPlatformItem,
    createCollector: createCollector
  };
});


/* 浏览器界面 + 本地保存（依赖同文件上方的 DXTKCore） */
(function () {
  'use strict';

  var Core = typeof window !== 'undefined' ? window.DXTKCore : null;
  if (!Core) return;
  // 防止控制台重复粘贴产生两个面板
  if (window.__dxtkGrabber || document.getElementById('dxtk-grabber-root')) return;

  var DB_NAME = 'dxtk_fast_db';
  var DB_STORE = 'kv';
  var DB_KEY = 'bank_v1';

  var state = {
    map: new Map(),
    running: false,
    aborter: null,
    totalHint: 0,
    effectiveSize: 0,
    startedAt: 0,
    saveTimer: null,
    saving: false,
    dirty: false,
    dbPromise: null,
    lastResult: null,
    ui: null
  };

  // ---------- 本地保存（IndexedDB） ----------

  function openDB() {
    if (state.dbPromise) return state.dbPromise;
    state.dbPromise = new Promise(function (resolve) {
      if (typeof indexedDB === 'undefined') return resolve(null);
      var req;
      try {
        req = indexedDB.open(DB_NAME, 1);
      } catch (e) {
        return resolve(null);
      }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
      req.onblocked = function () { resolve(null); };
    });
    return state.dbPromise;
  }

  function idbGet() {
    return openDB().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(DB_STORE, 'readonly');
          var req = tx.objectStore(DB_STORE).get(DB_KEY);
          req.onsuccess = function () { resolve(req.result || null); };
          req.onerror = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
    });
  }

  function idbPut(value) {
    return openDB().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(DB_STORE, 'readwrite');
          tx.objectStore(DB_STORE).put(value, DB_KEY);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
          tx.onabort = function () { resolve(false); };
        } catch (e) { resolve(false); }
      });
    });
  }

  function localContentSignature(q) {
    return String(q.type || '') + '\\u0001' + String(q.stem || '') + '\\u0002' +
      (q.options || []).map(function (o) { return String(o.key) + '\\u0003' + String(o.text); }).join('\\u0004') + '\\u0005' + JSON.stringify(q.answer || []);
  }

  function orderedLocalQuestions() {
    return Array.from(state.map.values()).sort(function (a, b) {
      var ao = Number(a.sourceOrdinal) || 0;
      var bo = Number(b.sourceOrdinal) || 0;
      if (ao && bo && ao !== bo) return ao - bo;
      var ap = Number(a.sourcePage) || Number.MAX_SAFE_INTEGER;
      var bp = Number(b.sourcePage) || Number.MAX_SAFE_INTEGER;
      if (ap !== bp) return ap - bp;
      var ai = Number(a.sourceIndex) || 0;
      var bi = Number(b.sourceIndex) || 0;
      return ai - bi;
    });
  }

  function ingest(list) {
    if (!Array.isArray(list)) return 0;
    var added = 0;
    var legacyBySignature = new Map();
    state.map.forEach(function (q, key) {
      if (q && !q.sourceId) {
        var sig = localContentSignature(q);
        if (!legacyBySignature.has(sig)) legacyBySignature.set(sig, []);
        legacyBySignature.get(sig).push({ key: key, question: q });
      }
    });

    for (var i = 0; i < list.length; i++) {
      var q = list[i];
      if (!q || !q.stem || !Array.isArray(q.answer) || !q.answer.length) continue;
      if (!q.id) q.id = Core.hashQuestion(q);
      var key = q.sourceKey || q.id;
      var existing = state.map.get(key);

      // 升级旧版题库：把第一条同内容旧记录升级为来源 ID 记录，保留原练习统计；
      // 后续同题干但来源 ID 不同的记录会单独保留。
      if (!existing && q.sourceKey) {
        var bucket = legacyBySignature.get(localContentSignature(q));
        if (bucket && bucket.length) {
          var legacy = bucket.shift();
          state.map.delete(legacy.key);
          existing = legacy.question;
          existing.sourceKey = q.sourceKey;
          existing.sourceId = q.sourceId;
          existing.sourceIdField = q.sourceIdField;
          existing.sourcePage = q.sourcePage;
          existing.sourceIndex = q.sourceIndex;
          existing.id = q.id;
          state.map.set(key, existing);
        }
      }

      if (existing) {
        var keepStats = existing.stats;
        Object.assign(existing, q);
        if (keepStats) existing.stats = keepStats;
        state.map.set(key, existing);
      } else {
        state.map.set(key, q);
        added++;
      }
    }
    return added;
  }

  function saveSoon() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(flush, 700);
  }

  function flush() {
    clearTimeout(state.saveTimer);
    if (state.saving) {
      state.dirty = true;
      return;
    }
    state.saving = true;
    state.dirty = false;
    var payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      questions: orderedLocalQuestions()
    };
    idbPut(payload).then(function () {
      state.saving = false;
      if (state.dirty) {
        state.dirty = false;
        state.saveTimer = setTimeout(flush, 250);
      }
    });
  }

  function loadStored() {
    return idbGet().then(function (data) {
      var added = 0;
      if (data && Array.isArray(data.questions)) added += ingest(data.questions);
      // 迁移旧版脚本（dxtk_bank_v1）已经浏览收集的题目
      try {
        var old = localStorage.getItem('dxtk_bank_v1');
        if (old) {
          var parsed = JSON.parse(old);
          if (parsed && Array.isArray(parsed.questions)) added += ingest(parsed.questions);
        }
      } catch (e) { /* ignore */ }
      if (added) saveSoon();
    }).catch(function () { /* ignore */ });
  }

  // ---------- 小工具 ----------

  function pad(n) { return String(n).padStart(2, '0'); }

  function stamp() {
    var d = new Date();
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes());
  }

  function secs(ms) {
    var s = ms / 1000;
    return s < 10 ? s.toFixed(1) : String(Math.round(s));
  }

  function typeCounts() {
    var c = { single: 0, multiple: 0, judge: 0, fill: 0 };
    state.map.forEach(function (q) {
      if (c[q.type] == null) c[q.type] = 0;
      c[q.type]++;
    });
    return c;
  }

  // ---------- 界面 ----------

  function buildUI() {
    if (state.ui) return;

    var host = document.createElement('div');
    host.id = 'dxtk-grabber-root';
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML =
      '<style>' +
      ':host{all:initial}' +
      '*{box-sizing:border-box}' +
      '.wrap{position:fixed;right:20px;bottom:20px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#1f2a28;font-size:13px;line-height:1.5}' +
      '.pill{display:flex;align-items:center;gap:8px;border:0;border-radius:999px;background:#0f766e;color:#fff;padding:10px 15px;font-size:13px;font-weight:600;box-shadow:0 10px 26px rgba(15,118,110,.32);cursor:pointer}' +
      '.pill b{background:rgba(255,255,255,.22);border-radius:999px;padding:1px 8px;font-size:12px;font-weight:600}' +
      '.dot{width:8px;height:8px;border-radius:50%;background:#7ee2d8;box-shadow:0 0 0 3px rgba(126,226,216,.22)}' +
      '.panel{position:absolute;right:0;bottom:50px;width:352px;max-width:calc(100vw - 32px);background:#fffdf7;border:1px solid #e3ded0;border-radius:16px;box-shadow:0 24px 60px -24px rgba(31,42,40,.45);padding:16px;font-size:13px}' +
      '.panel[hidden]{display:none}' +
      '.head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}' +
      '.head b{font-size:14.5px;letter-spacing:.2px}' +
      '.sub{color:#6f7f7a;font-size:11.5px;margin-top:3px}' +
      '.x{border:0;background:transparent;color:#6f7f7a;font-size:19px;line-height:1;cursor:pointer;padding:0 2px}' +
      '.big{display:flex;align-items:baseline;gap:6px;margin:14px 0 2px}' +
      '.big b{font-size:34px;line-height:1;color:#0f766e;font-variant-numeric:tabular-nums}' +
      '.big span{color:#6f7f7a;font-size:12px}' +
      '.bar{height:7px;border-radius:999px;background:#eee9dc;overflow:hidden;margin:9px 0 8px;position:relative}' +
      '.bar i{display:block;height:100%;width:0;border-radius:999px;background:#0f766e;transition:width .25s ease}' +
      '.bar.indeterminate i{width:34%;animation:slide 1.1s ease-in-out infinite}' +
      '@keyframes slide{0%{transform:translateX(-110%)}100%{transform:translateX(320%)}}' +
      '.status{color:#4d5d58;font-size:12px;min-height:44px;background:#f5f2e9;border-radius:10px;padding:8px 10px;overflow-wrap:anywhere}' +
      '.status-sub{color:#8a9994;font-size:11px;margin-top:3px}' +
      '.types{display:flex;flex-wrap:wrap;gap:6px;margin:9px 0 2px}' +
      '.types span{background:#eef6f4;color:#0f766e;border-radius:999px;padding:2px 8px;font-size:11.5px}' +
      '.types b{font-weight:700}' +
      '.btns{display:flex;gap:8px;margin-top:11px}' +
      '.btns button{flex:1;border:1px solid #e3ded0;background:#fff;color:#1f2a28;border-radius:9px;padding:8px 8px;font-size:12.5px;cursor:pointer;font-family:inherit}' +
      '.btns button.primary{background:#0f766e;border-color:#0f766e;color:#fff;font-weight:600}' +
      '.btns button.stop{background:#b45309;border-color:#b45309;color:#fff;font-weight:600}' +
      '.btns button:disabled{opacity:.45;cursor:default}' +
      '.under{display:flex;justify-content:space-between;align-items:center;margin-top:10px;gap:8px}' +
      '.ghost{border:0;background:transparent;color:#6f7f7a;font-size:11.5px;cursor:pointer;padding:2px 0;font-family:inherit}' +
      '.ghost:disabled{opacity:.45;cursor:default}' +
      '.hint{color:#9aa8a3;font-size:10.5px;text-align:right;flex:1}' +
      '.toast{position:fixed;right:20px;bottom:78px;max-width:300px;background:#1f2a28;color:#fff;border-radius:999px;padding:8px 13px;font-size:12px;opacity:0;transform:translateY(6px);transition:.2s;pointer-events:none}' +
      '.toast.show{opacity:1;transform:none}' +
      '@media (prefers-color-scheme: dark){' +
      '.wrap{color:#e7eeeb}' +
      '.panel{background:#1b2321;border-color:#33403c;box-shadow:0 24px 60px -24px rgba(0,0,0,.7)}' +
      '.sub,.big span{color:#9db0aa}' +
      '.x{color:#9db0aa}' +
      '.big b{color:#2dd4bf}' +
      '.bar{background:#2a3532}' +
      '.bar i{background:#2dd4bf}' +
      '.status{background:#141c1a;color:#c9d6d2}' +
      '.status-sub{color:#7d918b}' +
      '.types span{background:#1f2d29;color:#5eead4}' +
      '.btns button{background:#222d2a;border-color:#3a4844;color:#e7eeeb}' +
      '.btns button.primary{background:#0f766e;border-color:#0f766e;color:#fff}' +
      '.btns button.stop{background:#b45309;border-color:#b45309;color:#fff}' +
      '.ghost{color:#9db0aa}' +
      '.hint{color:#7d918b}' +
      '.toast{background:#e7eeeb;color:#141c1a}' +
      '}' +
      '</style>' +
      '<div class="wrap">' +
      '<div class="toast" id="toast"></div>' +
      '<div class="panel" id="panel" hidden>' +
      '<div class="head"><div><b>题库抓取</b><div class="sub">读取当前账号可访问的题目，保留来源 ID 与分页顺序</div></div><button class="x" id="close" title="收起">×</button></div>' +
      '<div class="big"><b id="count">0</b><span>道题</span></div>' +
      '<div class="bar" id="bar"><i id="barFill"></i></div>' +
      '<div class="status" id="status"><div id="statusMain">点“开始抓取”即可。</div><div class="status-sub" id="statusSub">只读取你账号本来就能看到的题目；相同题干但不同来源 ID 会分别保留。</div></div>' +
      '<div class="types" id="types"></div>' +
      '<div class="btns"><button class="primary" id="start">开始抓取</button><button class="stop" id="stop" hidden>暂停</button><button id="export">导出 JSON</button></div>' +
      '<div class="under"><button class="ghost" id="clear">清空本地结果</button><span class="hint">仅个人复习 · 不保存账号密码</span></div>' +
      '</div>' +
      '<button class="pill" id="pill"><span class="dot"></span><span>题库抓取</span><b id="pillCount">0</b></button>' +
      '</div>';

    (document.body || document.documentElement).appendChild(host);

    function $(id) { return root.getElementById(id); }
    state.ui = {
      host: host,
      root: root,
      panel: $('panel'),
      pill: $('pill'),
      pillCount: $('pillCount'),
      count: $('count'),
      bar: $('bar'),
      barFill: $('barFill'),
      status: $('status'),
      statusMain: $('statusMain'),
      statusSub: $('statusSub'),
      types: $('types'),
      start: $('start'),
      stop: $('stop'),
      exportBtn: $('export'),
      clear: $('clear'),
      close: $('close'),
      toast: $('toast')
    };

    state.ui.pill.addEventListener('click', function () {
      state.ui.panel.hidden = !state.ui.panel.hidden;
    });
    state.ui.close.addEventListener('click', function () { state.ui.panel.hidden = true; });
    state.ui.start.addEventListener('click', start);
    state.ui.stop.addEventListener('click', stop);
    state.ui.exportBtn.addEventListener('click', function () { exportJSON(false); });
    state.ui.clear.addEventListener('click', clearAll);

    render();
  }

  function setStatus(main, sub) {
    if (!state.ui) return;
    state.ui.statusMain.textContent = main || '';
    state.ui.statusSub.textContent = sub || '';
    state.ui.statusSub.style.display = sub ? '' : 'none';
  }

  function setProgress(count, total) {
    if (!state.ui) return;
    if (total > 0) {
      state.ui.bar.classList.remove('indeterminate');
      state.ui.barFill.style.width = Math.min(100, Math.round(count / total * 100)) + '%';
    } else {
      state.ui.bar.classList.add('indeterminate');
      state.ui.barFill.style.width = '34%';
    }
  }

  function renderTypes(counts) {
    if (!state.ui) return;
    counts = counts || typeCounts();
    state.ui.types.innerHTML =
      '<span>单选 <b>' + (counts.single || 0) + '</b></span>' +
      '<span>多选 <b>' + (counts.multiple || 0) + '</b></span>' +
      '<span>判断 <b>' + (counts.judge || 0) + '</b></span>' +
      '<span>填空 <b>' + (counts.fill || 0) + '</b></span>';
  }

  function render() {
    if (!state.ui) return;
    var n = state.map.size;
    state.ui.count.textContent = n;
    state.ui.pillCount.textContent = n;
    state.ui.exportBtn.disabled = n === 0 || state.running;
    state.ui.clear.disabled = n === 0 || state.running;
    renderTypes();
  }

  var toastTimer = null;
  function toast(msg) {
    if (!state.ui) return;
    state.ui.toast.textContent = msg;
    state.ui.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { state.ui.toast.classList.remove('show'); }, 2600);
  }

  // ---------- 抓取 ----------

  function onEvent(ev) {
    if (!ev) return;
    if (ev.type === 'status') {
      setStatus(ev.text, '');
      if (/探测|重试/.test(ev.text)) setProgress(0, 0);
    } else if (ev.type === 'probe') {
      state.totalHint = ev.totalHint || 0;
      state.effectiveSize = ev.size || 0;
      if (state.totalHint) {
        setStatus('接口统计约 ' + state.totalHint + ' 题，开始读取…',
          '分页 ' + ev.size + ' 题/页 · 按页码顺序逐页核对');
        setProgress(state.map.size, state.totalHint);
      } else {
        setStatus('开始读取…', '分页 ' + ev.size + ' 题/页 · 按页码顺序逐页核对');
        setProgress(0, 0);
      }
    } else if (ev.type === 'batch') {
      if (ingest(ev.questions)) {
        render();
        saveSoon();
      }
      setProgress(state.map.size, state.totalHint);
    } else if (ev.type === 'progress') {
      setStatus('已获取 ' + ev.count + ' 题 · ' + secs(ev.elapsed) + ' 秒',
        '第 ' + ev.page + ' 页 · 请求 ' + ev.requests + ' 次' +
        (state.effectiveSize ? ' · 每页 ' + state.effectiveSize + ' 题' : ''));
      setProgress(ev.count, ev.totalHint || state.totalHint);
      renderTypes(ev.byType);
    } else if (ev.type === 'retry') {
      setStatus('接口繁忙，正在重试…',
        (ev.wait / 1000).toFixed(1) + ' 秒后第 ' + ev.attempt + ' 次重试' + (ev.message ? '：' + ev.message : ''));
    }
  }

  function setRunning(running) {
    state.running = running;
    if (!state.ui) return;
    state.ui.start.hidden = running;
    state.ui.stop.hidden = !running;
    state.ui.start.textContent = state.map.size ? '补全题库' : '开始抓取';
    state.ui.exportBtn.disabled = running || state.map.size === 0;
    state.ui.clear.disabled = running || state.map.size === 0;
  }

  async function start() {
    if (state.running) return;
    var token = '';
    try { token = localStorage.getItem('token') || ''; } catch (e) { /* ignore */ }
    if (!token) {
      setStatus('未登录', '请先登录平台，再点“开始抓取”。');
      toast('请先登录平台');
      return;
    }

    if (!state.ui.panel.hidden) {
      // 保持面板展开
    }
    state.totalHint = 0;
    state.effectiveSize = 0;
    state.startedAt = Date.now();
    var beforeCount = state.map.size;
    state.aborter = new AbortController();
    setRunning(true);
    setStatus('准备中…', '正在探测接口分页大小…');
    setProgress(state.map.size, 0);

    try {
      var collector = Core.createCollector({
        token: token,
        concurrency: 3,
        signal: state.aborter.signal,
        onEvent: onEvent
      });
      var result = await collector.run();
      // 一次完整扫描以平台当前快照为准，移除本地旧版本遗留的过期记录；中断/缺页时则只合并，不删除旧记录。
      if (result.complete) state.map.clear();
      ingest(result.questions);
      render();
      flush();
      finish(result, beforeCount);
    } catch (e) {
      if (e && e.__abort) {
        setStatus('已暂停：本次抓取 ' + (state.map.size - beforeCount) + ' 题',
          '本地共 ' + state.map.size + ' 题 · 点“补全题库”可继续（保留同内容的不同记录）');
        flush();
      } else {
        setStatus('抓取中断', (e && e.message) || String(e));
        toast('抓取中断');
      }
    } finally {
      setRunning(false);
      render();
    }
  }

  function finish(result, beforeCount) {
    state.lastResult = result;
    var added = state.map.size - beforeCount;
    var main = (result.aborted ? '已暂停' : '完成') + '：本次收录 ' + result.count + ' 条有效记录，新增 ' + added + ' 条';
    var sub = '本地共 ' + state.map.size + ' 条 · 原始记录 ' + result.rawRows + ' 条 · 用时 ' + secs(result.elapsed) + ' 秒 · 请求 ' + result.requests + ' 次';
    if (result.duplicates) sub += ' · 重复来源 ID ' + result.duplicates + ' 条';
    if (result.contentDuplicates) sub += ' · 同内容不同记录 ' + result.contentDuplicates + ' 条（已保留）';
    sub += ' · 有平台 ID ' + result.sourceIdCount + ' 条 · 内容备用 ID ' + result.fallbackIdentityCount + ' 条';
    if (result.complete) sub += ' · 分页完整';
    else sub += ' · 尚未确认完整';
    if (result.invalid) sub += ' · 未解析 ' + result.invalid + ' 条';
    if (result.warning) sub += '。' + result.warning;
    setStatus(main, sub);
    setProgress(result.rawRows, result.totalHint || result.rawRows);
    if (!result.aborted && result.count && result.complete) {
      sub += ' · 已自动导出（含采集诊断）';
      setStatus(main, sub);
      setTimeout(function () { exportJSON(true); }, 350);
    }
  }

  function stop() {
    if (!state.running || !state.aborter) return;
    setStatus('正在停止…', '已抓到的题目会保留');
    state.aborter.abort();
  }

  function exportJSON(auto) {
    if (!state.map.size) {
      toast('还没有题目');
      return;
    }
    var payload = {
      version: 2,
      updatedAt: new Date().toISOString(),
      questions: orderedLocalQuestions()
    };
    if (state.lastResult) {
      payload.collection = {
        totalHint: state.lastResult.totalHint,
        rawRows: state.lastResult.rawRows,
        count: state.lastResult.count,
        pages: state.lastResult.pages,
        pageNumbers: state.lastResult.pageNumbers,
        pageGaps: state.lastResult.pageGaps,
        duplicatesBySourceId: state.lastResult.duplicates,
        repeatedContentCount: state.lastResult.contentDuplicates,
        repeatedPages: state.lastResult.duplicatePages,
        sourceIdCount: state.lastResult.sourceIdCount,
        fallbackIdentityCount: state.lastResult.fallbackIdentityCount,
        sourceIdFields: state.lastResult.sourceIdFields,
        orderFieldSamples: state.lastResult.orderFieldSamples,
        invalid: state.lastResult.invalid,
        invalidSamples: state.lastResult.invalidSamples,
        invalidRecords: state.lastResult.invalidRecords,
        pageSize: state.lastResult.pageSize,
        expectedPages: state.lastResult.expectedPages,
        attemptedPages: state.lastResult.attemptedPages,
        failedPages: state.lastResult.failedPages,
        pageRowCounts: state.lastResult.pageRowCounts,
        complete: state.lastResult.complete,
        warning: state.lastResult.warning
      };
    }
    var data = JSON.stringify(payload);
    var blob = new Blob([data], { type: 'application/json;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'dxtk题库_' + stamp() + '.json';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    toast(auto ? '已自动导出；若没下载，点“导出 JSON”' : '已导出 ' + state.map.size + ' 题');
  }

  function clearAll() {
    if (!state.map.size) return;
    if (!confirm('确定清空本地已抓取的 ' + state.map.size + ' 题？建议先导出备份。')) return;
    state.map.clear();
    flush();
    render();
    setStatus('已清空', '点“开始抓取”重新读取。');
    toast('已清空');
  }

  // ---------- 启动 ----------

  function init() {
    if (state.ui) return;
    buildUI();
    loadStored().then(function () {
      render();
      if (state.map.size) {
        setStatus('本地已有 ' + state.map.size + ' 题', '点“补全题库”可重新核对（按来源 ID 合并），或直接导出。');
        setProgress(state.map.size, state.map.size);
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }

  window.addEventListener('beforeunload', function () {
    if (state.map.size) flush();
  });

  // 方便在控制台里调用
  window.__dxtkGrabber = {
    start: start,
    stop: stop,
    export: function () { exportJSON(false); },
    count: function () { return state.map.size; }
  };
})();

})();
