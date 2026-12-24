// Smoke test for the magicube component (dsh-modelscope-pts/magicube).
// Offline & self-contained: fake ctx/credentials/configEditor/upstream/random/now,
// real RPC envelope through serve(), no network, no DSH install.
//
// Covers: schedule gating (before/after dailyTime, natural catch-up, no re-run),
// candidate filtering (AlreadyStar/own path/own created/liked today), pagination
// bounds (early stop at need*3, short page, 6-page cap), like request shape
// (Cookie/CSRF/accept-language/trace-id headers, URL escaping, body {}), delay
// range (both ends of 1000+random()*9000 ms), 401/403 abort, non-auth failure
// continues, token-only error, missing csrf error, saveSettings validation,
// editor-missing behavior, volatile write shape, secret hygiene.
//
// 0.3.0 adds: reward-page browser open (profile-URL priority / custom URL on
// whoami failure / homepage fallback, once-per-day gate incl. same-day runNow,
// openBrowser off, failed open still gated), availability probe (fixture YAML
// parse with decoy providers, two-tier verdicts 可用/推理不可用/已下架, probeNow
// mutex, probeIntervalDays gating + validation, Bearer header + key hygiene),
// extended saveSettings with legacy-payload compatibility. No real browser is
// ever opened: openUrlImpl is always injected in the regions that enable it, and
// the fixture default openBrowser=false keeps pre-existing regions inert.
//
// Like scripts/smoke-host.mjs, creates minimal @deepseek-ai/schemastery and
// js-yaml stubs under lib/node_modules and removes them afterwards.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LIB_DIR = new URL('../lib/', import.meta.url);
const STUB_ROOT = new URL('node_modules/', LIB_DIR);
const STUB_DIR = new URL('@deepseek-ai/schemastery/', STUB_ROOT);
const stubRootExisted = existsSync(STUB_ROOT);

mkdirSync(STUB_DIR, { recursive: true });
writeFileSync(
  new URL('package.json', STUB_DIR),
  JSON.stringify({ name: '@deepseek-ai/schemastery', version: '0.0.0-smoke-stub', type: 'module', main: 'index.js' }),
  'utf8',
);
writeFileSync(
  new URL('index.js', STUB_DIR),
  [
    '// Minimal stand-in for @deepseek-ai/schemastery (created by scripts/smoke-magicube.mjs, deleted after).',
    'function makeSchema(kind) {',
    '  const schema = { kind };',
    '  for (const method of ["default", "min", "max", "step"]) schema[method] = function (value) { this.defaultValue = value; return this; };',
    '  schema.volatile = function () { this.volatileMark = true; return this; };',
    '  schema.required = function () { this.requiredMark = true; return this; };',
    '  return schema;',
    '}',
    'export default {',
    '  object(fields) { return { kind: "object", fields, default(v) { this.defaultValue = v; return this; } }; },',
    '  boolean: () => makeSchema("boolean"),',
    '  number: () => makeSchema("number"),',
    '  string: () => makeSchema("string"),',
    '};',
    '',
  ].join('\n'),
  'utf8',
);

// js-yaml stand-in (real js-yaml is the production dependency declared in
// package.json; the smoke stays install-free with a minimal YAML-subset parser
// covering exactly the fixture shape: block maps, block seqs, quoted/plain
// scalars, full-line comments).
const JSYAML_STUB_DIR = new URL('js-yaml/', STUB_ROOT);
mkdirSync(JSYAML_STUB_DIR, { recursive: true });
writeFileSync(
  new URL('package.json', JSYAML_STUB_DIR),
  JSON.stringify({ name: 'js-yaml', version: '4.1.0-smoke-stub', main: 'index.js' }),
  'utf8',
);
writeFileSync(
  new URL('index.js', JSYAML_STUB_DIR),
  String.raw`'use strict';
function stripQuotes(value) {
  const t = value.trim();
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) return t.slice(1, -1);
  return t;
}
function load(text) {
  const lines = [];
  for (const raw of String(text).split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(raw)) continue;
    const indent = raw.match(/^ */)[0].length;
    lines.push({ indent, text: raw.slice(indent).replace(/\r+$/, '') });
  }
  let pos = 0;
  function parseNode(minIndent) {
    if (pos >= lines.length) return null;
    const line = lines[pos];
    if (line.indent < minIndent) return null;
    if (line.text.startsWith('-')) return parseSeq(line.indent);
    return parseMap(line.indent);
  }
  function parseSeq(indent) {
    const arr = [];
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent !== indent || !line.text.startsWith('-')) break;
      const rest = line.text.replace(/^- */, '');
      if (rest === '') {
        pos += 1;
        arr.push(parseNode(indent + 1));
      } else if (rest.includes(':')) {
        lines.splice(pos, 1, { indent: indent + 2, text: rest });
        arr.push(parseMap(indent + 2));
      } else {
        pos += 1;
        arr.push(stripQuotes(rest));
      }
    }
    return arr;
  }
  function parseMap(indent) {
    const obj = {};
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent !== indent || line.text.startsWith('- ')) break;
      const m = line.text.match(/^([^:]+):(?: (.*))?$/);
      if (m === null) break;
      const key = stripQuotes(m[1]);
      const rest = m[2] === undefined ? '' : m[2];
      pos += 1;
      if (rest.trim() === '') {
        const next = lines[pos];
        if (next !== undefined && next.indent > indent) obj[key] = parseNode(indent + 1);
        else if (next !== undefined && next.indent === indent && next.text.startsWith('-')) obj[key] = parseSeq(indent);
        else obj[key] = null;
      } else {
        obj[key] = stripQuotes(rest);
      }
    }
    return obj;
  }
  return parseNode(0);
}
// The host shim for magicube's tolerant !!js-tag schema: Type/Schema shims and an
// empty DEFAULT_SCHEMA (production reads implicit/explicit off it).
class Type {
  constructor(tag, options) {
    this.tag = tag;
    this.kind = options.kind;
    this.resolve = options.resolve;
    this.construct = options.construct;
  }
}
class Schema {
  constructor(definition) {
    this.implicit = definition.implicit ?? [];
    this.explicit = definition.explicit ?? [];
  }
}
module.exports = { load, Type, Schema, DEFAULT_SCHEMA: { implicit: [], explicit: [] } };
`,
  'utf8',
);

try {
  const magicube = await import('../lib/magicube.js');
  await runChecks(magicube);
} finally {
  rmSync(STUB_ROOT, { recursive: true, force: true });
}

async function runChecks(magicube) {
const {
  apply,
  CHANNEL,
  WHOAMI_URL,
  LIST_URL,
  MODELS_BASE_URL,
  INFERENCE_MODELS_URL,
  MY_OVERVIEW_URL,
  BALANCE_URL,
  MODELSCOPE_API_KEY_REF,
  extractConfiguredModelIds,
  DEFAULT_PROBE_INTERVAL_DAYS,
} = magicube;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const failures = [];
let passed = 0;
function check(label, condition, detail) {
  if (condition) {
    passed++;
    console.log('PASS', label);
  } else {
    failures.push(label);
    console.log('FAIL', label, detail === undefined ? '' : ':: ' + JSON.stringify(detail));
  }
}

//#region fixtures
const COOKIE = 'm_session_id=abc123; csrf_token=%7Babc%7D; tz=8';
const DECODED_CSRF = '{abc}';
const TOKEN = 'ms-token-smoke';
const TODAY = '2026-11-23';

function makeCredentials(records) {
  return {
    async readRecord(key) {
      return records[key];
    },
    // 0.3.0 探测用：MODELSCOPE_API_KEY 引用解析；records 里放了才有值。
    async resolve(key) {
      return records[key];
    },
    async modifyRecord(key, fn) {
      records[key] = await fn(records[key]);
      return records[key];
    },
    async deleteRecord(key) {
      delete records[key];
    },
  };
}
const credentialsWithCookie = () => makeCredentials({ 'dsh-modelscope-pts/modelscope-cookie': { kind: 'grant', payload: { cookie: COOKIE } } });
const credentialsWithTokenOnly = () => makeCredentials({ 'dsh-modelscope-pts/modelscope-token': { kind: 'grant', payload: { token: TOKEN } } });

function makeEditor(initial, onEdit) {
  const state = { current: initial !== undefined ? initial : {}, writes: [] };
  return {
    state,
    async edit(entry, fn) {
      const next = fn(state.current);
      state.current = next;
      state.writes.push({ entry, next });
      // 生产语义：宿主在 editor.edit 落盘后把 volatile 快照原地写回运行中的引用
      // （updateVolatile）。冒烟里用 onEdit 模拟这一步，让 config 的 volatile
      // getters 能看到最新值。
      if (typeof onEdit === 'function') onEdit(next);
      return next;
    },
  };
}

function makeCtx({ credentials, editor, connection } = {}) {
  const disposers = [];
  const routes = [];
  // 0.3.0 契约 fixture：默认同时提供 admit/requestRejection 两个 spy；
  // 传 connection:{} 可显式构造「两套 API 都不存在」的宿主。
  const connectionCalls = { admit: 0, requestRejection: 0 };
  const activeConnection = connection ?? {
    admit() {
      connectionCalls.admit += 1;
      throw new Error('connection.admit must not be called from the plugin');
    },
    requestRejection() {
      connectionCalls.requestRejection += 1;
      return undefined;
    },
  };
  const ctx = {
    inject(list, cb) {
      cb({
        effect(fn, tag) {
          const d = fn();
          disposers.push(d);
          return d;
        },
        connection: activeConnection,
        webServer: {
          register(spec) {
            routes.push(spec);
          },
        },
      });
    },
    effect(fn, tag) {
      const d = fn();
      disposers.push(d);
      return d;
    },
    credentials,
    get(key) {
      return key === 'configEditor' ? editor : undefined;
    },
    fiber: { entry: { kind: 'row', id: 'modelscope-magicube' } },
  };
  return { ctx, disposers, routes, connectionCalls, connection: activeConnection };
}

/** apply 用的 config：全部 volatile 字段呈 volatile 引用形状（{get()}）。
 *  传 state（可变对象）则 getters 读它，配合 editor 的 onEdit 回调实现原地更新。
 *  默认值刻意「惰性」：openBrowser=false、lastProbeDate=TODAY——既有用例不因此
 *  触发真实浏览器打开或探测网络请求（生产默认值由 Config schema 断言兜住）。 */
function makeConfig({
  dailyTime = '09:30',
  likeCount = 10,
  openBrowser = false,
  openUrl = '',
  popupNotify = true,
  showMagicubeInSettings = true,
  showBalanceInSettings = true,
  probeIntervalDays = DEFAULT_PROBE_INTERVAL_DAYS,
  lastRunDate = '',
  lastRunSummary = '',
  lastBrowserOpenDate = '',
  lastProbeDate = TODAY,
  lastProbeSummary = '',
  state,
} = {}) {
  const vol = state ?? { lastRunDate, lastRunSummary, lastBrowserOpenDate, lastProbeDate, lastProbeSummary };
  // 既有区域传入的旧形状 state 没有 lastProbeDate：补惰性默认（TODAY = 不探测），
  // 避免探测在既有用例的 tick 里意外到期自跑、污染 editor 写入计数。
  if (vol.lastProbeDate === undefined) vol.lastProbeDate = TODAY;
  return {
    dailyTime,
    likeCount,
    openBrowser,
    openUrl,
    popupNotify,
    showMagicubeInSettings,
    showBalanceInSettings,
    probeIntervalDays,
    lastRunDate: { get: () => vol.lastRunDate },
    lastRunSummary: { get: () => vol.lastRunSummary },
    lastBrowserOpenDate: { get: () => vol.lastBrowserOpenDate },
    lastProbeDate: { get: () => vol.lastProbeDate },
    lastProbeSummary: { get: () => vol.lastProbeSummary },
  };
}

/** editor.edit 后同步 volatile 字段到 config state（模拟宿主 updateVolatile）。 */
const VOLATILE_KEYS = ['lastRunDate', 'lastRunSummary', 'lastBrowserOpenDate', 'lastProbeDate', 'lastProbeSummary'];
function volatileSync(state) {
  return (next) => {
    if (next !== null && typeof next === 'object') {
      for (const key of VOLATILE_KEYS) {
        if (typeof next[key] === 'string') state[key] = next[key];
      }
    }
  };
}

/** fixed local clock: 2026-11-23 hh:mm local time. */
const clockAt = (h, m) => () => new Date(2026, 10, 23, h, m, 0);

function jsonResponse(status, body) {
  return { status, json: async () => body };
}

function legitModel(i, prefix = 'org') {
  // Path/Name 故意带空格与斜杠：验证 URL 转义。
  return { Path: `${prefix} ${i}/model ${i}`, Name: `Model ${i}`, AlreadyStar: false, Stars: 0, CreatedBy: `user${i}` };
}
const starredModel = (i) => ({ ...legitModel(i), AlreadyStar: true });
const ownPathModel = (i) => ({ Path: 'me', Name: `Own ${i}`, AlreadyStar: false, Stars: 0, CreatedBy: 'someone-else' });
const ownCreatedModel = (i) => ({ Path: `orgown/model-${i}`, Name: `OC ${i}`, AlreadyStar: false, Stars: 0, CreatedBy: 'me' });

/**
 * 假上游。pages[i] = LIST 第 i+1 页的模型数组；likeRule(callIndex) 决定第
 * callIndex+1 次点赞的响应。记录全部调用（url/method/headers/body/时刻）。
 */
function makeUpstream({ userName = 'me', pages = [], likeRule, whoamiStatus = 200, balanceStatus = 200, balanceBody = null } = {}) {
  const rule = likeRule ?? ((i) => ({ status: 200, json: { Code: 200, Data: { Stars: 100 + i }, Success: true } }));
  const calls = [];
  const likeCalls = [];
  const listCalls = [];
  let likeIndex = 0;
  const fetchImpl = async (url, init = {}) => {
    const record = { url, method: init.method, headers: init.headers ?? {}, body: init.body, t: Date.now() };
    calls.push(record);
    if (url === WHOAMI_URL) {
      return jsonResponse(whoamiStatus, whoamiStatus === 200 ? { Code: 200, Data: { user_name: userName } } : { Code: whoamiStatus, Message: 'unauthorized' });
    }
    if (url === BALANCE_URL) {
      return jsonResponse(
        balanceStatus,
        balanceBody ?? (balanceStatus === 200 ? { success: true, data: { available_balance: 44 } } : { success: false, code: 'InvalidAuthentication', message: 'unauthorized' }),
      );
    }
    if (url === LIST_URL) {
      listCalls.push(record);
      const pageNumber = JSON.parse(init.body).PageNumber;
      const models = pages[pageNumber - 1] ?? [];
      return jsonResponse(200, { Code: 200, Data: { Model: { Models: models } } });
    }
    if (url.startsWith(MODELS_BASE_URL)) {
      likeCalls.push(record);
      const r = rule(likeIndex++);
      return jsonResponse(r.status, r.json);
    }
    return jsonResponse(404, {});
  };
  return { fetchImpl, calls, likeCalls, listCalls };
}

/** like 请求的期望 URL 集合（对候选集逐个按实测契约拼 URL）。 */
function likeUrlOf(model) {
  return `${MODELS_BASE_URL}/${encodeURIComponent(model.Path)}/${encodeURIComponent(model.Name)}/stars`;
}

/**
 * 探测用假上游：/v1/models 清单 + /api/v1/models/{ns}/{name} 详情端点。
 * delayMs > 0 时每次请求延迟（probeNow 互斥测试用）。detailRule(url) 决定详情响应。
 */
function makeProbeUpstream({ inferenceIds = [], detailRule = () => ({ status: 404, json: { Code: 10010205001, Success: false } }), delayMs = 0 } = {}) {
  const calls = [];
  const detailCalls = [];
  const fetchImpl = async (url, init = {}) => {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const record = { url, method: init.method, headers: init.headers ?? {} };
    calls.push(record);
    if (url === INFERENCE_MODELS_URL) {
      return jsonResponse(200, { object: 'list', data: inferenceIds.map((id) => ({ id, object: 'model' })) });
    }
    if (url.startsWith(MODELS_BASE_URL)) {
      detailCalls.push(record);
      const r = detailRule(url);
      return jsonResponse(r.status, r.json);
    }
    return jsonResponse(404, {});
  };
  return { fetchImpl, calls, detailCalls };
}

function makeConfigFromVolatile(config) {
  return makeConfig({
    dailyTime: config.dailyTime,
    likeCount: config.likeCount,
    lastRunDate: typeof config.lastRunDate === 'object' && config.lastRunDate !== null ? config.lastRunDate.get() : config.lastRunDate,
    lastRunSummary:
      typeof config.lastRunSummary === 'object' && config.lastRunSummary !== null ? config.lastRunSummary.get() : config.lastRunSummary,
  });
}

/** 一次 apply 装配 + 返回 rpc 调用器；deps 由调用方拼装。 */
function assemble({ ctxBundle, config, deps }) {
  apply(ctxBundle.ctx, config, deps);
  check('route registered on ' + CHANNEL, ctxBundle.routes.length === 1 && ctxBundle.routes[0].path === CHANNEL, ctxBundle.routes.map((r) => r.path));
  return async function rpcCall(method, payload, options = {}) {
    const req = {
      url: CHANNEL + '/' + method,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() {
        yield JSON.stringify({ type: 'client-request', rpcId: 'r-' + Math.random().toString(36).slice(2), method, payload });
      },
    };
    const res = {
      code: 0,
      body: '',
      headers: {},
      writeHead(code, headers) {
        this.code = code;
        this.headers = headers ?? {};
      },
      end(data) {
        this.body = String(data);
      },
      on() {},
      off() {},
    };
    await ctxBundle.routes[0].handler(req, res, options.peer);
    let parsed = null;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      parsed = null;
    }
    return { http: res.code, result: parsed === null ? null : parsed.result, headers: res.headers, body: res.body };
  };
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(100);
  }
  console.log('TIMEOUT waiting for', label);
  return false;
}
//#endregion

const allDisposers = [];
const SUMMARY_KEYS = ['date', 'ok', 'trigger', 'wanted', 'likedCount', 'failedCount', 'skippedCount', 'liked', 'failed', 'interrupted', 'error', 'startedAt', 'finishedAt'];

//#region 0. Config schema declares volatile fields
{
  const cfg = magicube.Config;
  check('Config fields exist', cfg !== null && typeof cfg === 'object' && cfg.fields !== undefined &&
    ['dailyTime', 'likeCount', 'lastRunDate', 'lastRunSummary'].every((k) => cfg.fields[k] !== undefined), Object.keys(cfg.fields ?? {}));
  check('Config dailyTime kind string', cfg.fields.dailyTime.kind === 'string', cfg.fields.dailyTime);
  check('Config likeCount kind number', cfg.fields.likeCount.kind === 'number', cfg.fields.likeCount);
  check('Config lastRunDate declared volatile', cfg.fields.lastRunDate.volatileMark === true, cfg.fields.lastRunDate);
  check('Config lastRunSummary declared volatile', cfg.fields.lastRunSummary.volatileMark === true, cfg.fields.lastRunSummary);
  check('Config openBrowser/openUrl/probeIntervalDays exist', ['openBrowser', 'openUrl', 'probeIntervalDays'].every((k) => cfg.fields[k] !== undefined), Object.keys(cfg.fields));
  check('Config openBrowser default true (production default)', cfg.fields.openBrowser.defaultValue === true, cfg.fields.openBrowser);
  check('Config probeIntervalDays default 14 (production default)', cfg.fields.probeIntervalDays.defaultValue === DEFAULT_PROBE_INTERVAL_DAYS, cfg.fields.probeIntervalDays);
  check('Config showMagicubeInSettings/showBalanceInSettings default true', cfg.fields.showMagicubeInSettings?.defaultValue === true && cfg.fields.showBalanceInSettings?.defaultValue === true, { showMagicubeInSettings: cfg.fields.showMagicubeInSettings, showBalanceInSettings: cfg.fields.showBalanceInSettings });
  check('Config lastBrowserOpenDate/lastProbeDate/lastProbeSummary declared volatile', ['lastBrowserOpenDate', 'lastProbeDate', 'lastProbeSummary'].every((k) => cfg.fields[k].volatileMark === true), null);
}
//#endregion

//#region A0. schedule gate: before dailyTime nothing runs
{
  const upstream = makeUpstream({ pages: [[legitModel(0), legitModel(1), legitModel(2)]] });
  const editor = makeEditor();
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '10:00', likeCount: 2 }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);

  const status = await rpc('getStatus', {});
  const value = status.result?.value;
  check('A0: getStatus envelope ok', status.http === 200 && status.result?.ok === true, status);
  check('A0: status shape complete', value !== undefined &&
    ['hasCookie', 'hasToken', 'dailyTime', 'likeCount', 'todayDone', 'lastRunDate', 'lastRun', 'running'].every((k) => k in value), value);
  check('A0: booleans only for credentials', value?.hasCookie === true && value?.hasToken === false, value);
  check('A0: todayDone false, not running', value?.todayDone === false && value?.running === false && value?.lastRunDate === '', value);
  check('A0: before dailyTime, zero upstream calls', upstream.calls.length === 0, upstream.calls.map((c) => c.url));
  check('A0: editor not written', editor.state.writes.length === 0, editor.state.writes.length);
}
//#endregion

//#region A1. happy path: catch-up run at/after dailyTime, request shapes, volatile write shape
{
  const page1 = Array.from({ length: 100 }, (_, i) => legitModel(i));
  const upstream = makeUpstream({ pages: [page1] });
  const volState = { lastRunDate: '', lastRunSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 2, state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);

  // apply 的立即 tick 应已启动任务（now=09:30 恰好到达 dailyTime）。
  check('A1: running right after apply', (await rpc('getStatus', {})).result?.value?.running === true, null);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 20_000, 'A1 run completion');
  check('A1: run finished', finished === true, null);

  const whoami = upstream.calls[0];
  check('A1: whoami first, GET with cookie', whoami !== undefined && whoami.method === 'GET' && whoami.headers.cookie === COOKIE, whoami && { method: whoami.method, hasCookie: typeof whoami.headers.cookie === 'string' });

  check('A1: one LIST page (early stop at need*3)', upstream.listCalls.length === 1, upstream.listCalls.map((c) => c.body));
  const listBody = JSON.parse(upstream.listCalls[0].body);
  check('A1: LIST body exact shape', JSON.stringify(listBody) === JSON.stringify({ PageSize: 100, PageNumber: 1, SortBy: 'Default', Target: '', SingleCriterion: [], Criterion: [] }), listBody);
  check('A1: LIST headers cookie+json', upstream.listCalls[0].headers.cookie === COOKIE && upstream.listCalls[0].headers['content-type'] === 'application/json', upstream.listCalls[0].headers);
  check('A1: LIST method PUT', upstream.listCalls[0].method === 'PUT', upstream.listCalls[0].method);

  check('A1: exactly likeCount likes', upstream.likeCalls.length === 2, upstream.likeCalls.length);
  const expectedUrls = new Set([0, 1, 2, 3, 4, 5].map((i) => likeUrlOf(legitModel(i))));
  const traceIds = [];
  for (const like of upstream.likeCalls) {
    traceIds.push(like.headers['x-modelscope-trace-id']);
  }
  check('A1: like URLs are escaped candidate URLs', upstream.likeCalls.every((l) => expectedUrls.has(l.url)), upstream.likeCalls.map((l) => l.url));
  check('A1: like URL decodes to a legit candidate', upstream.likeCalls.every((l) => {
    const rest = l.url.slice(MODELS_BASE_URL.length + 1, -'/stars'.length);
    const [p, n] = rest.split('/').map((seg) => decodeURIComponent(seg));
    return typeof p === 'string' && typeof n === 'string' && expectedUrls.has(likeUrlOf({ Path: p, Name: n }));
  }), upstream.likeCalls.map((l) => l.url));
  check('A1: like method PUT + body {}', upstream.likeCalls.every((l) => l.method === 'PUT' && l.body === '{}'), upstream.likeCalls.map((l) => [l.method, l.body]));
  check('A1: like headers Cookie/CSRF/language', upstream.likeCalls.every((l) =>
    l.headers.cookie === COOKIE &&
    l.headers['x-csrf-token'] === DECODED_CSRF &&
    l.headers['x-modelscope-accept-language'] === 'zh_CN' &&
    l.headers['content-type'] === 'application/json',
  ), upstream.likeCalls.map((l) => l.headers));
  check('A1: trace ids unique across all upstream calls', new Set(upstream.calls.map((c) => c.headers['x-modelscope-trace-id'])).size === upstream.calls.length, traceIds);
  const gap = upstream.likeCalls[1].t - upstream.likeCalls[0].t;
  check('A1: inter-like delay ~1000+random*9000 with random=0.001 (measured)', gap >= 900 && gap < 2100, { measuredMs: gap });

  const status = (await rpc('getStatus', {})).result?.value;
  check('A1: todayDone true after run', status?.todayDone === true && status?.lastRunDate === TODAY, status);
  const run = status?.lastRun;
  check('A1: lastRun parsed with full shape', run !== null && typeof run === 'object' && SUMMARY_KEYS.every((k) => k in run), run);
  check('A1: likedCount 2, no failures', run?.likedCount === 2 && run?.failedCount === 0 && run?.skippedCount === 0 && run?.ok === true, run);
  check('A1: liked items carry path/name/namespace/stars', Array.isArray(run?.liked) && run.liked.length === 2 && run.liked.every((item) => typeof item.path === 'string' && typeof item.name === 'string' && typeof item.namespace === 'string' && Number.isFinite(item.stars)), run?.liked);
  check('A1: liked stars match like responses', JSON.stringify([...run.liked].map((l) => l.stars).sort()) === JSON.stringify([100, 101]), run?.liked);
  check('A1: liked paths are full candidate paths and URL-correspond', run.liked.every((l) => expectedUrls.has(likeUrlOf({ Path: l.namespace, Name: l.name }))) && run.liked.every((l) => l.path === l.namespace + '/' + l.name), run?.liked);
  check('A1: trigger schedule', run?.trigger === 'schedule' && typeof run?.startedAt === 'string' && typeof run?.finishedAt === 'string', run);

  // A1 夹具默认 openBrowser=false → 只有运行摘要一笔 editor.edit（浏览器门控写入见 L 区）。
  check('A1: one editor write (run summary; openBrowser off in fixture)', editor.state.writes.length === 1, editor.state.writes.map((w) => Object.keys(w.next)));
  const write = editor.state.writes[0];
  check('A1: edit targets fiber.entry', write.entry === bundle.ctx.fiber.entry, write.entry);
  check('A1: volatile lastRunDate is YYYY-MM-DD string', typeof write.next.lastRunDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(write.next.lastRunDate) && write.next.lastRunDate === TODAY, write.next.lastRunDate);
  check('A1: volatile lastRunSummary is JSON string', typeof write.next.lastRunSummary === 'string' && (() => { try { return JSON.parse(write.next.lastRunSummary) !== null } catch { return false } })() === true, typeof write.next.lastRunSummary);
}
//#endregion

//#region A-upper. delay upper end: random=0.9 -> ~9100ms gap (measured)
{
  const page1 = Array.from({ length: 100 }, (_, i) => legitModel(i));
  const upstream = makeUpstream({ pages: [page1] });
  const editor = makeEditor();
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 2 }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.9, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 30_000, 'A-upper run completion');
  check('A-upper: run finished', finished === true && upstream.likeCalls.length === 2, { finished, likes: upstream.likeCalls.length });
  const gap = upstream.likeCalls[1].t - upstream.likeCalls[0].t;
  check('A-upper: delay near 1000+0.9*9000=9100ms (measured, in range)', gap >= 8800 && gap < 10_500, { measuredMs: gap });
}
//#endregion

//#region A2. no re-run when lastRunDate is today (scheduler gate)
{
  const upstream = makeUpstream({ pages: [[legitModel(0)]] });
  const editor = makeEditor();
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 2, lastRunDate: TODAY }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(12, 0), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  await sleep(300);
  check('A2: no re-run when today already done', upstream.calls.length === 0, upstream.calls.map((c) => c.url));
  check('A2: todayDone true', (await rpc('getStatus', {})).result?.value?.todayDone === true, null);
}
//#endregion

//#region B. runNow bypasses the gate, excludes today-liked paths, mutual exclusion, merges liked list
{
  const priorSummary = { date: TODAY, ok: true, trigger: 'schedule', wanted: 2, likedCount: 2, failedCount: 0, skippedCount: 0, liked: [{ path: 'p1/P1', name: 'P1', namespace: 'p1', stars: 5 }, { path: 'p2/P2', name: 'P2', namespace: 'p2', stars: 6 }], failed: [], interrupted: null, error: null, startedAt: 'x', finishedAt: 'y' };
  const page1 = [{ Path: 'p1', Name: 'P1', AlreadyStar: false, Stars: 5, CreatedBy: 'u1' }, { Path: 'p2', Name: 'P2', AlreadyStar: false, Stars: 6, CreatedBy: 'u2' }, ...Array.from({ length: 100 }, (_, i) => legitModel(i))];
  const upstream = makeUpstream({ pages: [page1] });
  const volState = { lastRunDate: TODAY, lastRunSummary: JSON.stringify(priorSummary) };
  const editor = makeEditor({ dailyTime: '09:30', likeCount: 2 }, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const config = makeConfig({ dailyTime: '09:30', likeCount: 2, state: volState });
  const rpc = assemble({ ctxBundle: bundle, config, deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(10, 0), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  await sleep(300);
  check('B: scheduled tick skipped (already ran today)', upstream.calls.length === 0, upstream.calls.map((c) => c.url));

  const start1 = await rpc('runNow', {});
  check('B: runNow accepted', start1.http === 200 && start1.result?.ok === true && start1.result?.value?.started === true, start1);
  const start2 = await rpc('runNow', {});
  check('B: second runNow rejected (mutex)', start2.result?.ok === false && /已有一次互动任务在运行/.test(start2.result?.error?.message ?? ''), start2);
  check('B: running true while in flight', (await rpc('getStatus', {})).result?.value?.running === true, null);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 20_000, 'B run completion');
  check('B: manual run finished', finished === true, null);

  const forbidden = new Set([likeUrlOf({ Path: 'p1', Name: 'P1' }), likeUrlOf({ Path: 'p2', Name: 'P2' })]);
  check('B: today-liked paths never re-liked', upstream.likeCalls.length > 0 && upstream.likeCalls.every((l) => !forbidden.has(l.url)), upstream.likeCalls.map((l) => l.url));
  check('B: likes happened for fresh candidates', upstream.likeCalls.length === 2 && upstream.listCalls.length >= 1, { likes: upstream.likeCalls.length, lists: upstream.listCalls.length });

  const status = (await rpc('getStatus', {})).result?.value;
  const run = status?.lastRun;
  check('B: runNow recorded with trigger manual', run?.trigger === 'manual' && run?.likedCount === 2, run);
  check('B: liked list merged with prior same-day likes (deduped)', Array.isArray(run?.liked) && run.liked.length === 4, run?.liked);
  check('B: merged list keeps prior entries with stars', run.liked.some((l) => l.path === 'p1/P1' && l.stars === 5) && run.liked.some((l) => l.path === 'p2/P2' && l.stars === 6), run?.liked);
  const lastWrite = editor.state.writes[editor.state.writes.length - 1];
  check('B: editor write merges into row config', lastWrite !== undefined && lastWrite.next.dailyTime === '09:30' && lastWrite.next.likeCount === 2, lastWrite && lastWrite.next);
  check('B: editor write has volatile fields', typeof lastWrite.next.lastRunDate === 'string' && typeof lastWrite.next.lastRunSummary === 'string', Object.keys(lastWrite?.next ?? {}));
}
//#endregion

//#region C. 401 aborts remaining likes, still persists the date
{
  const page1 = Array.from({ length: 100 }, (_, i) => legitModel(i));
  const upstream = makeUpstream({ pages: [page1], likeRule: (i) => (i === 1 ? { status: 401, json: { Code: 401, Message: 'unauthorized' } } : { status: 200, json: { Code: 200, Data: { Stars: 7 }, Success: true } }) });
  const volState = { lastRunDate: '', lastRunSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 3, state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 20_000, 'C run completion');
  check('C: run finished', finished === true, null);
  check('C: aborted right after the 401 (no third like)', upstream.likeCalls.length === 2, upstream.likeCalls.length);
  const run = (await rpc('getStatus', {})).result?.value?.lastRun;
  check('C: interrupted=cookie recorded', run?.interrupted === 'cookie' && run?.ok === false, run);
  check('C: counts 1 liked / 0 failed / 2 skipped', run?.likedCount === 1 && run?.failedCount === 0 && run?.skippedCount === 2, run);
  check('C: editor write still happened with today date', editor.state.writes.some((w) => w.next?.lastRunDate === TODAY), editor.state.writes.map((w) => w.next?.lastRunDate));
}
//#endregion

//#region C2. 403 on the very first like -> immediate abort
{
  const page1 = Array.from({ length: 100 }, (_, i) => legitModel(i));
  const upstream = makeUpstream({ pages: [page1], likeRule: () => ({ status: 403, json: { Code: 403, Message: 'forbidden' } }) });
  const volState = { lastRunDate: '', lastRunSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 1, state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 20_000, 'C2 run completion');
  check('C2: run finished', finished === true && upstream.likeCalls.length === 1, { finished, likes: upstream.likeCalls.length });
  const run = (await rpc('getStatus', {})).result?.value?.lastRun;
  check('C2: 403 also interrupts with cookie marker', run?.interrupted === 'cookie' && run?.likedCount === 0 && run?.ok === false, run);
}
//#endregion

//#region D. non-auth like failure is recorded, loop continues, ok=false (plan not fulfilled)
{
  const page1 = Array.from({ length: 100 }, (_, i) => legitModel(i));
  const upstream = makeUpstream({ pages: [page1], likeRule: (i) => (i === 0 ? { status: 500, json: { Code: 500, Message: 'boom' } } : { status: 200, json: { Code: 200, Data: { Stars: 9 }, Success: true } }) });
  const volState = { lastRunDate: '', lastRunSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 2, state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 20_000, 'D run completion');
  check('D: run finished with both likes attempted', finished === true && upstream.likeCalls.length === 2, { finished, likes: upstream.likeCalls.length });
  const run = (await rpc('getStatus', {})).result?.value?.lastRun;
  check('D: failure recorded with detail, not an interruption', run?.interrupted === null && run?.failedCount === 1 && run?.likedCount === 1 && /500.*boom|boom/.test(run?.failed?.[0]?.error ?? ''), run);
  check('D: ok=false because plan not fulfilled', run?.ok === false && run?.skippedCount === 0, run);
  const gap = upstream.likeCalls[1].t - upstream.likeCalls[0].t;
  check('D: delay still applied after a failed like', gap >= 900 && gap < 2100, { measuredMs: gap });
}
//#endregion

//#region E. token-only: explicit error, zero upstream calls
{
  const upstream = makeUpstream({ pages: [[legitModel(0)]] });
  const volState = { lastRunDate: '', lastRunSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithTokenOnly(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 2, state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'E run completion');
  check('E: token-only run completed (no upstream)', finished === true && upstream.calls.length === 0, { finished, calls: upstream.calls.map((c) => c.url) });
  const status = (await rpc('getStatus', {})).result?.value;
  check('E: hasToken true, hasCookie false', status?.hasToken === true && status?.hasCookie === false, status);
  const run = status?.lastRun;
  check('E: error explains cookie requirement', run !== null && /Cookie/.test(run?.error ?? '') && /令牌/.test(run?.error ?? ''), run);
  check('E: failure still persisted with today date', editor.state.writes.some((w) => w.next?.lastRunDate === TODAY), editor.state.writes.map((w) => w.next?.lastRunDate));
}
//#endregion

//#region F. cookie without csrf_token: error before any request
{
  const upstream = makeUpstream({ pages: [[legitModel(0)]] });
  const volState = { lastRunDate: '', lastRunSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const records = { 'dsh-modelscope-pts/modelscope-cookie': { kind: 'grant', payload: { cookie: 'm_session_id=abc' } } };
  const bundle = makeCtx({ credentials: makeCredentials(records), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 2, state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'F run completion');
  check('F: csrf-missing run completed (no upstream)', finished === true && upstream.calls.length === 0, { finished, calls: upstream.calls.map((c) => c.url) });
  const run = (await rpc('getStatus', {})).result?.value?.lastRun;
  check('F: error explains csrf_token', run !== null && /csrf_token/.test(run?.error ?? ''), run);
}
//#endregion

//#region G. saveSettings validation + editor merge + editor-missing error
{
  const upstream = makeUpstream({ pages: [[legitModel(0)]] });
  const editor = makeEditor({ existing: 1, dailyTime: '09:30', likeCount: 10 });
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 10 }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(3, 0), configEditor: editor } });
  allDisposers.push(...bundle.disposers);

  const ok = await rpc('saveSettings', { dailyTime: '08:05', likeCount: 7 });
  check('G: valid settings accepted', ok.result?.ok === true && ok.result?.value?.dailyTime === '08:05' && ok.result?.value?.likeCount === 7, ok);
  const write = editor.state.writes[editor.state.writes.length - 1];
  check('G: editor received merged config', write !== undefined && write.next.existing === 1 && write.next.dailyTime === '08:05' && write.next.likeCount === 7 && write.entry === bundle.ctx.fiber.entry, write && write.next);
  const writeCountAfterOk = editor.state.writes.length;

  for (const [label, payload] of [
    ['time 9:30 (single digit hour)', { dailyTime: '9:30', likeCount: 5 }],
    ['time 25:00', { dailyTime: '25:00', likeCount: 5 }],
    ['time abc', { dailyTime: 'abc', likeCount: 5 }],
    ['count 0', { dailyTime: '09:30', likeCount: 0 }],
    ['count 11', { dailyTime: '09:30', likeCount: 11 }],
    ['count 2.5', { dailyTime: '09:30', likeCount: 2.5 }],
    ['count "x"', { dailyTime: '09:30', likeCount: 'x' }],
  ]) {
    const bad = await rpc('saveSettings', payload);
    check('G: rejected ' + label, bad.result?.ok === false && typeof bad.result?.error?.message === 'string' && bad.result.error.message.length > 0, bad.result);
  }
  check('G: invalid payloads never touch the editor', editor.state.writes.length === writeCountAfterOk, { before: writeCountAfterOk, after: editor.state.writes.length });

  // editor 缺失：明确报错。
  const bundleNoEditor = makeCtx({ credentials: credentialsWithCookie(), editor: undefined });
  const rpcNoEditor = assemble({ ctxBundle: bundleNoEditor, config: makeConfig({ dailyTime: '09:30', likeCount: 10 }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(3, 0) } });
  allDisposers.push(...bundleNoEditor.disposers);
  const missing = await rpcNoEditor('saveSettings', { dailyTime: '07:00', likeCount: 3 });
  check('G: editor missing -> explicit error', missing.result?.ok === false && /配置编辑器/.test(missing.result?.error?.message ?? ''), missing.result);
}
//#endregion

//#region H. editor missing during a scheduled run: warn + continue
{
  const page1 = Array.from({ length: 100 }, (_, i) => legitModel(i));
  const upstream = makeUpstream({ pages: [page1] });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map(String).join(' '));
  };
  let bundle;
  try {
    bundle = makeCtx({ credentials: credentialsWithCookie(), editor: undefined });
    const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 1 }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30) } });
    allDisposers.push(...bundle.disposers);
    const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'H run completion');
    check('H: run completed without editor', finished === true && upstream.likeCalls.length === 1, { finished, likes: upstream.likeCalls.length });
  } finally {
    console.warn = originalWarn;
  }
  check('H: warn mentions configEditor', warnings.some((w) => /configEditor/.test(w)), warnings);
}
//#endregion

//#region I. pagination bounds
{
  // I1: 每页 100 条但每页只有 1 个合法候选 → 翻满 6 页（候选 6 < need*3=6? 等于 6 时会提前停吗？
  // 6 页 × 1 = 6 = target → 第 6 页内达到 target，提前返回，但仍在第 6 页 → LIST 恰 6 次。）
  const pages = Array.from({ length: 6 }, (_, p) => [...Array.from({ length: 99 }, (_, i) => starredModel(i)), legitModel(99, `pg${p}`)]);
  const upstream = makeUpstream({ pages });
  const editor = makeEditor();
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 2 }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 20_000, 'I1 run completion');
  check('I1: run finished', finished === true, null);
  const pageNumbers = upstream.listCalls.map((c) => JSON.parse(c.body).PageNumber);
  check('I1: LIST paginated 1..6 (page cap reached)', JSON.stringify(pageNumbers) === JSON.stringify([1, 2, 3, 4, 5, 6]), pageNumbers);
  check('I1: two likes from six candidates', upstream.likeCalls.length === 2, upstream.likeCalls.length);
}
{
  // I2: 短页（<100 条）→ 第 1 页即停（目录末页）。
  const upstream = makeUpstream({ pages: [[legitModel(0), legitModel(1), legitModel(2)]] });
  const editor = makeEditor();
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 2 }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'I2 run completion');
  check('I2: short page stops pagination after page 1', finished === true && upstream.listCalls.length === 1, { finished, lists: upstream.listCalls.length });
  check('I2: likes limited by catalog size (2 of 3 candidates)', upstream.likeCalls.length === 2, upstream.likeCalls.length);
}
{
  // I3: 过滤器专项 —— AlreadyStar/本人 Path/本人 CreatedBy 全部排除。
  const page1 = [starredModel(0), starredModel(1), ownPathModel(0), ownPathModel(1), ownCreatedModel(0), ownCreatedModel(1), legitModel(0), legitModel(1), legitModel(2)];
  const upstream = makeUpstream({ pages: [page1] });
  const editor = makeEditor();
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 3 }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  const finished = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'I3 run completion');
  check('I3: run finished', finished === true, null);
  const allowed = new Set([0, 1, 2].map((i) => likeUrlOf(legitModel(i))));
  check('I3: only non-starred non-own models liked', upstream.likeCalls.length === 3 && upstream.likeCalls.every((l) => allowed.has(l.url)), upstream.likeCalls.map((l) => l.url));
}
//#endregion

//#region J. unknown endpoint + envelope integrity
{
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor: makeEditor() });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 10 }), deps: { fetchImpl: async () => jsonResponse(500, {}), random: () => 0.001, now: clockAt(9, 30), configEditor: makeEditor() } });
  allDisposers.push(...bundle.disposers);
  const unknown = await rpc('nonexistent', {});
  check('J: unknown endpoint -> 404', unknown.http === 404 && unknown.result === null, unknown);
  const badMethod = await (async () => {
    // method 与路径末段不一致 → gateway/bad-request（信封契约校验，来自 lib/rpc.js）。
    const req = {
      url: CHANNEL + '/getStatus',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() {
        yield JSON.stringify({ type: 'client-request', rpcId: 'x', method: 'otherMethod', payload: {} });
      },
    };
    const res = { code: 0, body: '', writeHead(c) { this.code = c; }, end(d) { this.body = String(d); }, on() {}, off() {} };
    await bundle.routes[0].handler(req, res);
    return JSON.parse(res.body);
  })();
  check('J: method/endpoint mismatch rejected', badMethod?.result?.ok === false && badMethod.result.error.code === 'gateway/bad-request', badMethod);
}
//#endregion

//#region K. secrets never leak through RPC responses or editor writes
{
  const upstream = makeUpstream({ pages: [[legitModel(0)]] });
  const editor = makeEditor();
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ dailyTime: '09:30', likeCount: 1 }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'K run completion');
  const status = await rpc('getStatus', {});
  const manual = await rpc('runNow', {});
  await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 20_000, 'K manual completion');
  const settings = await rpc('saveSettings', { dailyTime: '08:00', likeCount: 1 });
  const probe = JSON.stringify([status.result, manual.result, settings.result, editor.state.writes]);
  check('K: cookie value never in RPC/editor payloads', !probe.includes('abc123'), null);
  check('K: csrf value never in RPC/editor payloads', !probe.includes('csrf_token=%7Babc%7D') && !probe.includes('{abc}'), null);
}
//#endregion

//#region L. reward page open: URL priority, once-per-day gate, openBrowser off, failed open still gated
{
  // L1: 默认打开「我的概览」页；门控经 editor 落盘；点赞不受影响。
  const upstream = makeUpstream({ userName: 'me', pages: [[legitModel(0)]] });
  const openCalls = [];
  const volState = { lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: '', lastProbeDate: TODAY, lastProbeSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({
    ctxBundle: bundle,
    config: makeConfig({ dailyTime: '09:30', likeCount: 1, openBrowser: true, state: volState }),
    deps: {
      fetchImpl: upstream.fetchImpl,
      random: () => 0.001,
      now: clockAt(9, 30),
      configEditor: editor,
      openUrlImpl: (url) => {
        openCalls.push(url);
        return true;
      },
    },
  });
  allDisposers.push(...bundle.disposers);
  const finishedL1 = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'L1 run completion');
  check('L1: run finished', finishedL1 === true, null);
  check('L1: browser opened exactly once with the my-overview URL', openCalls.length === 1 && openCalls[0] === MY_OVERVIEW_URL, openCalls);
  check('L1: gate persisted (lastBrowserOpenDate=TODAY)', volState.lastBrowserOpenDate === TODAY, volState.lastBrowserOpenDate);
  check('L1: likes unaffected by browser open', upstream.likeCalls.length === 1, upstream.likeCalls.length);

  // L2: 同日第二次 runNow 不再打开（每天最多一次门控）。
  const beforeSecond = openCalls.length;
  const second = await rpc('runNow', {});
  check('L2: second runNow accepted', second.result?.ok === true, second);
  await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 20_000, 'L2 run completion');
  check('L2: no second browser open on the same day', openCalls.length === beforeSecond, openCalls);
}
{
  // L3: whoami 失败 + 已配置自定义 openUrl → 打开自定义地址。
  const upstream = makeUpstream({ userName: 'me', pages: [[legitModel(0)]], whoamiStatus: 401 });
  const openCalls = [];
  const volState = { lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: '', lastProbeDate: TODAY, lastProbeSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({
    ctxBundle: bundle,
    config: makeConfig({ dailyTime: '09:30', likeCount: 1, openBrowser: true, openUrl: 'https://reward.example.cn/custom', state: volState }),
    deps: {
      fetchImpl: upstream.fetchImpl,
      random: () => 0.001,
      now: clockAt(9, 30),
      configEditor: editor,
      openUrlImpl: (url) => {
        openCalls.push(url);
        return true;
      },
    },
  });
  allDisposers.push(...bundle.disposers);
  const finishedL3 = await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'L3 run completion');
  check('L3: run finished (whoami 401)', finishedL3 === true, null);
  check('L3: custom URL wins when whoami fails', openCalls.length === 1 && openCalls[0] === 'https://reward.example.cn/custom', openCalls);
}
{
  // L4: 未配置 openUrl → 打开「我的概览」页。
  const upstream = makeUpstream({ userName: 'me', pages: [[legitModel(0)]], whoamiStatus: 403 });
  const openCalls = [];
  const volState = { lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: '', lastProbeDate: TODAY, lastProbeSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({
    ctxBundle: bundle,
    config: makeConfig({ dailyTime: '09:30', likeCount: 1, openBrowser: true, state: volState }),
    deps: {
      fetchImpl: upstream.fetchImpl,
      random: () => 0.001,
      now: clockAt(9, 30),
      configEditor: editor,
      openUrlImpl: (url) => {
        openCalls.push(url);
        return true;
      },
    },
  });
  allDisposers.push(...bundle.disposers);
  await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'L4 run completion');
  check('L4: my-overview used when openUrl empty', openCalls.length === 1 && openCalls[0] === MY_OVERVIEW_URL, openCalls);
}
{
  // L5: openBrowser=false → 完全不打开，点赞照常。
  const upstream = makeUpstream({ userName: 'me', pages: [[legitModel(0)]] });
  const openCalls = [];
  const volState = { lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: '', lastProbeDate: TODAY, lastProbeSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({
    ctxBundle: bundle,
    config: makeConfig({ dailyTime: '09:30', likeCount: 1, openBrowser: false, state: volState }),
    deps: {
      fetchImpl: upstream.fetchImpl,
      random: () => 0.001,
      now: clockAt(9, 30),
      configEditor: editor,
      openUrlImpl: (url) => {
        openCalls.push(url);
        return true;
      },
    },
  });
  allDisposers.push(...bundle.disposers);
  await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'L5 run completion');
  check('L5: openBrowser off -> no browser call', openCalls.length === 0, openCalls);
  check('L5: likes still happen', upstream.likeCalls.length === 1, upstream.likeCalls.length);
  check('L5: gate never written', volState.lastBrowserOpenDate === '', volState.lastBrowserOpenDate);
}
{
  // L6: openUrlImpl 返回 false（打开失败）也落门控：同日不再重试，绝不阻塞点赞。
  const upstream = makeUpstream({ userName: 'me', pages: [[legitModel(0)]] });
  const openCalls = [];
  const volState = { lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: '', lastProbeDate: TODAY, lastProbeSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({
    ctxBundle: bundle,
    config: makeConfig({ dailyTime: '09:30', likeCount: 1, openBrowser: true, state: volState }),
    deps: {
      fetchImpl: upstream.fetchImpl,
      random: () => 0.001,
      now: clockAt(9, 30),
      configEditor: editor,
      openUrlImpl: (url) => {
        openCalls.push(url);
        return false;
      },
    },
  });
  allDisposers.push(...bundle.disposers);
  await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'L6 run completion');
  check('L6: failed open still attempted once and gated', openCalls.length === 1 && volState.lastBrowserOpenDate === TODAY, { openCalls, gate: volState.lastBrowserOpenDate });
  await rpc('runNow', {});
  await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 20_000, 'L6 second run completion');
  check('L6: no retry after failed open (gate is by attempt)', openCalls.length === 1, openCalls);
}
//#endregion

//#region M. availability probe: fixture YAML parse, two-tier verdicts, gating, mutex, secret hygiene
const FIXTURE_YAML = `# smoke fixture: profile user patch layer (mirrors the real desktop profile shape)
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: modelscope
    model: Qwen/Qwen3.8-27B
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      modelscope:
        displayName: 魔搭社区 (ModelScope)
        api: openai-completions
        apiKeyEnv: MODELSCOPE_API_KEY
        baseURL: https://api-inference.modelscope.cn/v1
        models:
          - id: test-org/Model-Alpha
            name: test-org/Model-Alpha
            input:
              - text
              - image
            reasoningEfforts:
              off: off
              low: low
          - id: test-org/Model-Beta
            name: test-org/Model-Beta
            input:
              - text
              - image
          - id: test-org/Model-Gamma
            name: test-org/Model-Gamma
      ark-online:
        displayName: Volcano Engine (在线推理)
        api: openai-responses
        baseURL: https://ark.cn-beijing.volces.com/api/v3
        models:
          - id: ep-2026-decoy-1
            name: decoy-volcano
      qiniu:
        displayName: 七牛云
        api: anthropic-messages
        models:
          - id: qiniu/decoy-free
            name: decoy-qiniu
- id: ui-chat
  name: "@deepseek-ai/dsh-client-ui-chat"
  config:
    transcriptView: standard
`;
const ENV_BACKUP = { DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR, APPDATA: process.env.APPDATA };
function writeProbeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pts-smoke-'));
  const file = join(dir, 'cordis.patch.yml');
  writeFileSync(file, FIXTURE_YAML, 'utf8');
  return { dir, file };
}
function restoreEnv() {
  if (ENV_BACKUP.DSH_PROFILE_DIR === undefined) delete process.env.DSH_PROFILE_DIR;
  else process.env.DSH_PROFILE_DIR = ENV_BACKUP.DSH_PROFILE_DIR;
  if (ENV_BACKUP.APPDATA === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = ENV_BACKUP.APPDATA;
}
const PROBE_DETAIL_OK = { status: 200, json: { Code: 200, Success: true, Data: { Tasks: [{ Id: 1, Name: 'text-generation', ChineseName: '文本生成' }] } } };

// M1: 手动探测：夹具 YAML 解析（3 个 modelscope id，排除 ark/qiniu 干扰块）+ 两级判定 + 分组。
{
  const { dir, file } = writeProbeFixture();
  process.env.DSH_PROFILE_DIR = file;
  process.env.APPDATA = join(dir, 'no-such-appdata');
  try {
    const upstream = makeProbeUpstream({
      inferenceIds: ['test-org/Model-Alpha'],
      detailRule: (url) => {
        if (url.endsWith('/Model-Gamma')) return { status: 404, json: { Code: 10010205001, Success: false } };
        return PROBE_DETAIL_OK;
      },
    });
    const volState = { lastRunDate: TODAY, lastRunSummary: '', lastBrowserOpenDate: TODAY, lastProbeDate: TODAY, lastProbeSummary: '' };
    const editor = makeEditor({}, volatileSync(volState));
    const bundle = makeCtx({ credentials: makeCredentials({}), editor });
    const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
    allDisposers.push(...bundle.disposers);
    await sleep(300);
    check('M1: no auto probe when not due', upstream.calls.length === 0, upstream.calls.map((c) => c.url));
    const start = await rpc('probeNow', {});
    check('M1: probeNow accepted', start.result?.ok === true && start.result?.value?.started === true, start);
    const doneM1 = await waitFor(async () => {
      const p = (await rpc('getStatus', {})).result?.value?.probe;
      return p !== undefined && p.lastProbe !== null && p.probing === false;
    }, 10_000, 'M1 probe completion');
    check('M1: probe finished', doneM1 === true, null);
    const value = (await rpc('getStatus', {})).result?.value;
    const lp = value.probe.lastProbe;
    check('M1: getStatus old fields intact (backward compat)', ['hasCookie', 'hasToken', 'dailyTime', 'likeCount', 'todayDone', 'lastRunDate', 'lastRun', 'running'].every((k) => k in value), Object.keys(value));
    check('M1: lastProbe full shape', lp !== null && typeof lp === 'object' && ['date', 'trigger', 'startedAt', 'finishedAt', 'ok', 'error', 'note', 'total', 'availableCount', 'unavailableCount', 'removedCount', 'errorCount', 'missingModels', 'groups'].every((k) => k in lp), lp);
    check('M1: manual trigger, ok, no error/note', lp.trigger === 'manual' && lp.ok === true && lp.error === null && lp.note === null, lp);
    check('M1: totals 3/1/1/1/0 (fixture parsed: 3 modelscope ids, decoys excluded)', lp.total === 3 && lp.availableCount === 1 && lp.unavailableCount === 1 && lp.removedCount === 1 && lp.errorCount === 0, { total: lp.total, a: lp.availableCount, u: lp.unavailableCount, r: lp.removedCount, e: lp.errorCount });
    check('M1: missingModels = [Gamma]', JSON.stringify(lp.missingModels) === JSON.stringify(['test-org/Model-Gamma']), lp.missingModels);
    const grouped = lp.groups.map((g) => ({ category: g.category, ids: g.models.map((m) => m.id) }));
    check('M1: grouped by Tasks[0].ChineseName with 其他 fallback', lp.groups.length === 2 && grouped[0].category === '文本生成' && JSON.stringify(grouped[0].ids) === JSON.stringify(['test-org/Model-Alpha', 'test-org/Model-Beta']) && grouped[1].category === '其他' && JSON.stringify(grouped[1].ids) === JSON.stringify(['test-org/Model-Gamma']), grouped);
    const statuses = Object.fromEntries(lp.groups.flatMap((g) => g.models.map((m) => [m.id, m.status])));
    check('M1: two-tier verdicts 可用/推理不可用/已下架', statuses['test-org/Model-Alpha'] === '可用' && statuses['test-org/Model-Beta'] === '推理不可用' && statuses['test-org/Model-Gamma'] === '已下架', statuses);
    const beta = lp.groups[0].models.find((m) => m.id === 'test-org/Model-Beta');
    check('M1: Beta reason mentions gated', beta !== undefined && /gated/.test(beta.reason ?? ''), beta);
    check('M1: detail calls are anonymous GETs with escaped ns', upstream.detailCalls.length === 3 && upstream.detailCalls.every((c) => c.method === 'GET' && c.headers.authorization === undefined && c.url.startsWith(MODELS_BASE_URL + '/test-org/')), upstream.detailCalls.map((c) => c.url));
    check('M1: lastProbeDate/lastProbeSummary persisted', volState.lastProbeDate === TODAY && typeof volState.lastProbeSummary === 'string' && JSON.parse(volState.lastProbeSummary).ok === true, volState.lastProbeDate);
    check('M1: getStatus.probe fields (missingCount/intervalDays/probing)', value.probe.missingCount === 1 && value.probe.intervalDays === 14 && value.probe.probing === false, value.probe);
  } finally {
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  }
}

// M2: profile 读不到 → note「未找到已添加的 ModelScope 模型」，不报错、零上游请求。
{
  process.env.DSH_PROFILE_DIR = join(tmpdir(), 'dsh-pts-smoke-no-such-dir');
  process.env.APPDATA = join(tmpdir(), 'dsh-pts-smoke-no-such-appdata');
  try {
    const upstream = makeProbeUpstream({});
    const volState = { lastRunDate: TODAY, lastRunSummary: '', lastBrowserOpenDate: TODAY, lastProbeDate: '', lastProbeSummary: '' };
    const editor = makeEditor({}, volatileSync(volState));
    const bundle = makeCtx({ credentials: makeCredentials({}), editor });
    const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
    allDisposers.push(...bundle.disposers);
    const doneM2 = await waitFor(async () => {
      const p = (await rpc('getStatus', {})).result?.value?.probe;
      return p !== undefined && p.lastProbe !== null && p.probing === false;
    }, 10_000, 'M2 probe completion');
    const lpM2 = (await rpc('getStatus', {})).result?.value?.probe?.lastProbe;
    check('M2: auto probe ran at first tick (schedule trigger)', doneM2 === true && lpM2.trigger === 'schedule', lpM2);
    check('M2: note 未找到已添加的 ModelScope 模型, no error', lpM2.ok === true && lpM2.note === '未找到已添加的 ModelScope 模型' && lpM2.error === null && lpM2.groups.length === 0 && lpM2.missingModels.length === 0, lpM2);
    check('M2: zero upstream calls (nothing to ask)', upstream.calls.length === 0, upstream.calls.map((c) => c.url));
    check('M2: lastProbeDate persisted (no 60s re-probe)', volState.lastProbeDate === TODAY, volState.lastProbeDate);
  } finally {
    restoreEnv();
  }
}

// M3: MODELSCOPE_API_KEY 解析 → Bearer 头；密钥值绝不进日志/RPC。
{
  const { dir, file } = writeProbeFixture();
  process.env.DSH_PROFILE_DIR = file;
  process.env.APPDATA = join(dir, 'no-such-appdata');
  const captured = [];
  const originalLog = console.log;
  const originalError = console.error;
  try {
    const upstream = makeProbeUpstream({ inferenceIds: ['test-org/Model-Alpha'], detailRule: () => PROBE_DETAIL_OK });
    const volState = { lastRunDate: TODAY, lastRunSummary: '', lastBrowserOpenDate: TODAY, lastProbeDate: TODAY, lastProbeSummary: '' };
    const editor = makeEditor({}, volatileSync(volState));
    const credentials = makeCredentials({ MODELSCOPE_API_KEY: { value: 'msk-secret-123', source: 'env' } });
    const bundle = makeCtx({ credentials, editor });
    const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
    allDisposers.push(...bundle.disposers);
    console.log = (...args) => captured.push(args.map(String).join(' '));
    console.error = (...args) => captured.push(args.map(String).join(' '));
    const started = await rpc('probeNow', {});
    const doneM3 = await waitFor(async () => {
      const p = (await rpc('getStatus', {})).result?.value?.probe;
      return p !== undefined && p.lastProbe !== null && p.probing === false;
    }, 10_000, 'M3 probe completion');
    console.log = originalLog;
    console.error = originalError;
    const listCall = upstream.calls.find((c) => c.url === INFERENCE_MODELS_URL);
    check('M3: probeNow accepted + finished', started.result?.ok === true && doneM3 === true, started);
    check('M3: inference list carries Bearer from resolved key', listCall !== undefined && listCall.headers.authorization === 'Bearer msk-secret-123', listCall === undefined ? null : listCall.headers);
    check('M3: key value never in logs', captured.every((line) => !line.includes('msk-secret-123')), captured.filter((line) => line.includes('msk')));
    check('M3: key value never in RPC payloads', !JSON.stringify((await rpc('getStatus', {})).result).includes('msk-secret-123'), null);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  }
}

// M4: probeNow 互斥：第一次进行中时第二次被拒。
{
  const { dir, file } = writeProbeFixture();
  process.env.DSH_PROFILE_DIR = file;
  process.env.APPDATA = join(dir, 'no-such-appdata');
  try {
    const upstream = makeProbeUpstream({ inferenceIds: ['test-org/Model-Alpha'], detailRule: () => PROBE_DETAIL_OK, delayMs: 150 });
    const volState = { lastRunDate: TODAY, lastRunSummary: '', lastBrowserOpenDate: TODAY, lastProbeDate: TODAY, lastProbeSummary: '' };
    const editor = makeEditor({}, volatileSync(volState));
    const bundle = makeCtx({ credentials: makeCredentials({}), editor });
    const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
    allDisposers.push(...bundle.disposers);
    await sleep(100);
    const first = await rpc('probeNow', {});
    const second = await rpc('probeNow', {});
    check('M4: first accepted, second rejected (probe mutex)', first.result?.ok === true && second.result?.ok === false && /已有一次探测在运行/.test(second.result?.error?.message ?? ''), { first: first.result?.ok, second: second.result });
    await waitFor(async () => {
      const p = (await rpc('getStatus', {})).result?.value?.probe;
      return p !== undefined && p.lastProbe !== null && p.probing === false;
    }, 10_000, 'M4 probe completion');
  } finally {
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  }
}

// M5: 探测间隔调度：恰 14 天到期自动跑；13 天未到期零请求。
{
  const { dir, file } = writeProbeFixture();
  process.env.DSH_PROFILE_DIR = file;
  process.env.APPDATA = join(dir, 'no-such-appdata');
  try {
    const upstream = makeProbeUpstream({ inferenceIds: ['test-org/Model-Alpha'], detailRule: () => PROBE_DETAIL_OK });
    const volState = { lastRunDate: TODAY, lastRunSummary: '', lastBrowserOpenDate: TODAY, lastProbeDate: '2026-11-09', lastProbeSummary: '' };
    const editor = makeEditor({}, volatileSync(volState));
    const bundle = makeCtx({ credentials: makeCredentials({}), editor });
    const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
    allDisposers.push(...bundle.disposers);
    const doneM5 = await waitFor(async () => {
      const p = (await rpc('getStatus', {})).result?.value?.probe;
      return p !== undefined && p.lastProbe !== null && p.probing === false;
    }, 10_000, 'M5 probe completion');
    const lpM5 = (await rpc('getStatus', {})).result?.value?.probe?.lastProbe;
    check('M5: auto probe at exactly intervalDays=14 (schedule)', doneM5 === true && lpM5.trigger === 'schedule' && lpM5.ok === true, lpM5);
    check('M5: lastProbeDate advanced to today', volState.lastProbeDate === TODAY, volState.lastProbeDate);
  } finally {
    restoreEnv();
    rmSync(dir, { recursive: true, force: true });
  }
}
{
  const upstream = makeProbeUpstream({});
  const volState = { lastRunDate: TODAY, lastRunSummary: '', lastBrowserOpenDate: TODAY, lastProbeDate: '2026-11-10', lastProbeSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: makeCredentials({}), editor });
  const rpc = assemble({ ctxBundle: bundle, config: makeConfig({ state: volState }), deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor } });
  allDisposers.push(...bundle.disposers);
  await sleep(400);
  check('M5b: no probe before interval elapses (13 days)', upstream.calls.length === 0, upstream.calls.map((c) => c.url));
  check('M5b: probing false', (await rpc('getStatus', {})).result?.value?.probe?.probing === false, null);
}

// M6: saveSettings 扩展字段校验 + 旧版载荷兼容（不得清掉用户配置）。
{
  const upstream = makeUpstream({ userName: 'me', pages: [[legitModel(0)]] });
  const editor = makeEditor({ existing: 1, openBrowser: false, openUrl: 'https://keep.example.cn/x', probeIntervalDays: 3 });
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({
    ctxBundle: bundle,
    config: makeConfig({ dailyTime: '09:30', likeCount: 10, openBrowser: false, openUrl: 'https://keep.example.cn/x', probeIntervalDays: 3 }),
    deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(3, 0), configEditor: editor },
  });
  allDisposers.push(...bundle.disposers);

  const okSave = await rpc('saveSettings', { dailyTime: '08:00', likeCount: 5, openBrowser: true, openUrl: 'https://new.example.cn/y', probeIntervalDays: 7 });
  check('M6: extended saveSettings accepted', okSave.result?.ok === true && okSave.result?.value?.openBrowser === true && okSave.result?.value?.openUrl === 'https://new.example.cn/y' && okSave.result?.value?.probeIntervalDays === 7, okSave);
  const writeM6 = editor.state.writes[editor.state.writes.length - 1];
  check('M6: editor merged all fields', writeM6.next.existing === 1 && writeM6.next.dailyTime === '08:00' && writeM6.next.likeCount === 5 && writeM6.next.openBrowser === true && writeM6.next.openUrl === 'https://new.example.cn/y' && writeM6.next.probeIntervalDays === 7, writeM6.next);

  for (const [label, payload] of [
    ['openUrl ftp://', { dailyTime: '08:00', likeCount: 5, openBrowser: true, openUrl: 'ftp://x', probeIntervalDays: 7 }],
    ['probeIntervalDays 0', { dailyTime: '08:00', likeCount: 5, probeIntervalDays: 0 }],
    ['probeIntervalDays 1.5', { dailyTime: '08:00', likeCount: 5, probeIntervalDays: 1.5 }],
    ['probeIntervalDays "x"', { dailyTime: '08:00', likeCount: 5, probeIntervalDays: 'x' }],
  ]) {
    const bad = await rpc('saveSettings', payload);
    check('M6: rejected ' + label, bad.result?.ok === false && typeof bad.result?.error?.message === 'string' && bad.result.error.message.length > 0, bad.result);
  }

  // 旧版 client 载荷（只有 dailyTime/likeCount）：openBrowser/openUrl/probeIntervalDays
  // 保持「当前生效配置」（apply 时的 configRef），绝不清回默认值。
  const legacy = await rpc('saveSettings', { dailyTime: '07:00', likeCount: 2 });
  check('M6: legacy payload accepted', legacy.result?.ok === true, legacy);
  const legacyWrite = editor.state.writes[editor.state.writes.length - 1];
  check('M6: legacy payload keeps effective openBrowser/openUrl/probeIntervalDays', legacyWrite.next.openBrowser === false && legacyWrite.next.openUrl === 'https://keep.example.cn/x' && legacyWrite.next.probeIntervalDays === 3, legacyWrite.next);
}
//#endregion

//#region N. real js-yaml cross-check: skipped when the dependency is not installed in this checkout
{
  let realYaml = null;
  try {
    realYaml = (await import("js-yaml")).default;
  } catch {
    realYaml = null;
  }
  if (realYaml !== null && typeof realYaml.load === "function") {
    const ids = extractConfiguredModelIds(FIXTURE_YAML);
    check("N: real js-yaml parses the real-machine-shaped profile patch", Array.isArray(ids) && ids.length === 3 && ids[0] === "test-org/Model-Alpha" && ids[2] === "test-org/Model-Gamma", ids);
    const malformed = extractConfiguredModelIds("llm-pi-ai: [unclosed");
    check("N: malformed YAML degrades to null (never throws)", malformed === null, malformed);
  } else {
    console.log("SKIP N: real js-yaml not installed in this checkout (stub-based checks cover the parse path)");
  }
}
//#endregion

//#region P. 0.4.0 popupNotify + bothCredentialsDead（弹窗策略宿主判定）
{
  // P1: Cookie 中断 + 无令牌引用（resolve 缺失/无值）→ bothCredentialsDead=true，且不发余额请求。
  const upstream = makeUpstream({ userName: 'me', pages: [[legitModel(0)]], whoamiStatus: 401 });
  const volState = { lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: TODAY, lastProbeDate: TODAY, lastProbeSummary: '' };
  const editor = makeEditor({}, volatileSync(volState));
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor });
  const rpc = assemble({
    ctxBundle: bundle,
    config: makeConfig({ dailyTime: '09:30', likeCount: 1, openBrowser: false, state: volState }),
    deps: { fetchImpl: upstream.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor },
  });
  allDisposers.push(...bundle.disposers);
  await rpc('runNow', {});
  await waitFor(async () => (await rpc('getStatus', {})).result?.value?.running === false, 10_000, 'P1 run completion');
  const statusP1 = (await rpc('getStatus', {})).result?.value;
  check('P1: cookie-interrupt with no key resolves bothCredentialsDead=true', statusP1?.lastRun?.bothCredentialsDead === true, statusP1?.lastRun);
  check('P1: no balance call without a key', upstream.calls.every((c) => c.url !== BALANCE_URL), upstream.calls.map((c) => c.url));

  // P2: Cookie 中断 + 令牌被余额接口认可（200 success）→ bothCredentialsDead=false（静默）。
  const upstream2 = makeUpstream({ userName: 'me', pages: [[legitModel(0)]], whoamiStatus: 401, balanceStatus: 200 });
  const creds2 = makeCredentials({
    'dsh-modelscope-pts/modelscope-cookie': { kind: 'grant', payload: { cookie: COOKIE } },
    [MODELSCOPE_API_KEY_REF]: { value: 'ms-key', source: 'test' },
  });
  const volState2 = { lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: TODAY, lastProbeDate: TODAY, lastProbeSummary: '' };
  const editor2 = makeEditor({}, volatileSync(volState2));
  const bundle2 = makeCtx({ credentials: creds2, editor: editor2 });
  const rpc2 = assemble({
    ctxBundle: bundle2,
    config: makeConfig({ dailyTime: '09:30', likeCount: 1, openBrowser: false, state: volState2 }),
    deps: { fetchImpl: upstream2.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor2 },
  });
  allDisposers.push(...bundle2.disposers);
  await rpc2('runNow', {});
  await waitFor(async () => (await rpc2('getStatus', {})).result?.value?.running === false, 10_000, 'P2 run completion');
  const statusP2 = (await rpc2('getStatus', {})).result?.value;
  check('P2: valid token resolves bothCredentialsDead=false (silent)', statusP2?.lastRun?.bothCredentialsDead === false, statusP2?.lastRun);
  check('P2: balance probed with Bearer key', upstream2.calls.some((c) => c.url === BALANCE_URL && /Bearer ms-key/.test(c.headers.authorization ?? c.headers.Authorization ?? '')), upstream2.calls.map((c) => c.url));

  // P3: Cookie 中断 + 令牌被余额接口拒绝（401）→ bothCredentialsDead=true（弹窗）。
  const upstream3 = makeUpstream({ userName: 'me', pages: [[legitModel(0)]], whoamiStatus: 401, balanceStatus: 401 });
  const creds3 = makeCredentials({
    'dsh-modelscope-pts/modelscope-cookie': { kind: 'grant', payload: { cookie: COOKIE } },
    [MODELSCOPE_API_KEY_REF]: { value: 'ms-key', source: 'test' },
  });
  const volState3 = { lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: TODAY, lastProbeDate: TODAY, lastProbeSummary: '' };
  const editor3 = makeEditor({}, volatileSync(volState3));
  const bundle3 = makeCtx({ credentials: creds3, editor: editor3 });
  const rpc3 = assemble({
    ctxBundle: bundle3,
    config: makeConfig({ dailyTime: '09:30', likeCount: 1, openBrowser: false, state: volState3 }),
    deps: { fetchImpl: upstream3.fetchImpl, random: () => 0.001, now: clockAt(9, 30), configEditor: editor3 },
  });
  allDisposers.push(...bundle3.disposers);
  await rpc3('runNow', {});
  await waitFor(async () => (await rpc3('getStatus', {})).result?.value?.running === false, 10_000, 'P3 run completion');
  const statusP3 = (await rpc3('getStatus', {})).result?.value;
  check('P3: rejected token resolves bothCredentialsDead=true (popup)', statusP3?.lastRun?.bothCredentialsDead === true, statusP3?.lastRun);

  // P4: getStatus.popupNotify 默认 true；saveSettings 持久化 popupNotify=false。
  const upstream4 = makeUpstream({ userName: 'me', pages: [[legitModel(0)]] });
  const editor4 = makeEditor({ dailyTime: '09:30', likeCount: 10, openBrowser: true, openUrl: '', probeIntervalDays: 14, popupNotify: true }, volatileSync({ lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: '', lastProbeDate: TODAY, lastProbeSummary: '' }));
  const bundle4 = makeCtx({ credentials: credentialsWithCookie(), editor: editor4 });
  const rpc4 = assemble({
    ctxBundle: bundle4,
    config: makeConfig({ dailyTime: '09:30', likeCount: 10, openBrowser: true, state: { lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: '', lastProbeDate: TODAY, lastProbeSummary: '' } }),
    deps: { fetchImpl: upstream4.fetchImpl, random: () => 0.5, now: clockAt(9, 30), configEditor: editor4 },
  });
  allDisposers.push(...bundle4.disposers);
  const st4 = (await rpc4('getStatus', {})).result?.value;
  check('P4: getStatus.popupNotify defaults true', st4?.popupNotify === true, st4);
  check('P4: getStatus settings switches default true', st4?.showMagicubeInSettings === true && st4?.showBalanceInSettings === true, st4);
  const sv = await rpc4('saveSettings', { dailyTime: '09:30', likeCount: 10, popupNotify: false, showMagicubeInSettings: false });
  check('P4: saveSettings accepts popupNotify/showMagicubeInSettings', sv.result?.ok === true && sv.result?.value?.showMagicubeInSettings === false && sv.result?.value?.showBalanceInSettings === true, sv);
  const lastWrite4 = editor4.state.writes[editor4.state.writes.length - 1];
  check('P4: popupNotify persisted to row config', lastWrite4 !== undefined && lastWrite4.next.popupNotify === false && lastWrite4.next.showMagicubeInSettings === false, lastWrite4 && lastWrite4.next);
  // 生产语义：普通字段编辑会重启插件并以新 config 重跑 apply。冒烟里用「按已持久化
  // 的行配置重新装配」模拟重启后的 getStatus。
  const editor4b = makeEditor(editor4.state.current, volatileSync({ lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: '', lastProbeDate: TODAY, lastProbeSummary: '' }));
  const bundle4b = makeCtx({ credentials: credentialsWithCookie(), editor: editor4b });
  const rpc4b = assemble({
    ctxBundle: bundle4b,
    config: makeConfig({ dailyTime: '09:30', likeCount: 10, openBrowser: true, popupNotify: editor4.state.current.popupNotify === false ? false : true, showMagicubeInSettings: editor4.state.current.showMagicubeInSettings === false ? false : true, state: { lastRunDate: '', lastRunSummary: '', lastBrowserOpenDate: '', lastProbeDate: TODAY, lastProbeSummary: '' } }),
    deps: { fetchImpl: upstream4.fetchImpl, random: () => 0.5, now: clockAt(9, 30), configEditor: editor4b },
  });
  allDisposers.push(...bundle4b.disposers);
  const st4b = (await rpc4b('getStatus', {})).result?.value;
  check('P4: getStatus reflects popupNotify=false after restart-like reassembly', st4b?.popupNotify === false, st4b);
  check('P4: getStatus reflects showMagicubeInSettings=false after restart-like reassembly', st4b?.showMagicubeInSettings === false, st4b);
}
//#endregion

//#region K. 0.3.0 admission contract
{
  const bundle = makeCtx({ credentials: credentialsWithCookie(), editor: makeEditor() });
  const rpc = assemble({
    ctxBundle: bundle,
    config: makeConfig({ dailyTime: '09:30', likeCount: 10 }),
    deps: { fetchImpl: async () => jsonResponse(500, {}), random: () => 0.001, now: clockAt(9, 30), configEditor: makeEditor() },
  });
  allDisposers.push(...bundle.disposers);
  check('K: route auth required', bundle.routes[0].auth === 'required', bundle.routes[0].auth);

  bundle.connectionCalls.admit = 0;
  bundle.connectionCalls.requestRejection = 0;
  const withPeer = await rpc('getStatus', {}, { peer: { signal: { aborted: false } } });
  check('K: peer path 200 envelope', withPeer.http === 200 && withPeer.result?.ok === true, withPeer);
  check('K: peer path calls no admission API', bundle.connectionCalls.admit === 0 && bundle.connectionCalls.requestRejection === 0, bundle.connectionCalls);
  check('K: reply Cache-Control no-store', withPeer.headers?.['cache-control'] === 'no-store', withPeer.headers);

  bundle.connectionCalls.admit = 0;
  bundle.connectionCalls.requestRejection = 0;
  const legacy = await rpc('getStatus', {});
  check('K: legacy fallback uses requestRejection', legacy.http === 200 && bundle.connectionCalls.requestRejection === 1 && bundle.connectionCalls.admit === 0, bundle.connectionCalls);

  bundle.connectionCalls.admit = 0;
  bundle.connectionCalls.requestRejection = 0;
  const unknown = await rpc('nopeXYZ', {}, { peer: { signal: { aborted: false } } });
  check('K: unknown endpoint 404', unknown.http === 404 && unknown.result === null, unknown);
  check('K: unknown endpoint calls no admission API', bundle.connectionCalls.admit === 0 && bundle.connectionCalls.requestRejection === 0, bundle.connectionCalls);

  const noApi = makeCtx({ credentials: credentialsWithCookie(), editor: makeEditor(), connection: {} });
  const rpcNoApi = assemble({
    ctxBundle: noApi,
    config: makeConfig({ dailyTime: '09:30', likeCount: 10 }),
    deps: { fetchImpl: async () => jsonResponse(500, {}), random: () => 0.001, now: clockAt(9, 30), configEditor: makeEditor() },
  });
  allDisposers.push(...noApi.disposers);
  const none = await rpcNoApi('getStatus', {});
  check('K: no admission API -> 503', none.http === 503 && none.body === 'authentication unavailable', none);
}
//#endregion

// teardown: stop schedulers so node can exit promptly.
for (const disposer of allDisposers) {
  try {
    disposer();
  } catch {}
}
await sleep(50);

console.log('');
console.log(`magicube smoke: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log('SMOKE FAILED:', failures.length, 'checks failed');
  for (const f of failures) console.log('  -', f);
  process.exitCode = 1;
} else {
  console.log('SMOKE PASSED: all checks green');
}
}
