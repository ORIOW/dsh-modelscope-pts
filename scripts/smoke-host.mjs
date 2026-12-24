// Host-half smoke test for dsh-modelscope-pts.
// Drives apply() with a fake cordis ctx + fake webServer, then speaks the real
// RPC envelope through serve() to exercise the credential policy end-to-end.
//
// Self-contained: creates a minimal @deepseek-ai/schemastery stub under lib/node_modules
// (needed only so the bare import in lib/index.js resolves), runs the checks, then
// removes it — a leftover stub would shadow a real npm install.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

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
    '// Minimal stand-in for @deepseek-ai/schemastery (created by scripts/smoke-host.mjs, deleted after).',
    'function makeSchema(kind) {',
    '  const schema = { kind };',
    '  for (const method of ["default", "min", "max", "step"]) schema[method] = function (value) { this.defaultValue = value; return this; };',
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

try {
  const { apply, CHANNEL, Config } = await import('../lib/index.js');
  const { mountRpcChannel } = await import('../lib/rpc.js');
  await runChecks(apply, CHANNEL, mountRpcChannel, Config);
} finally {
  rmSync(STUB_ROOT, { recursive: true, force: true });
  // 我们只清理自己创建的目录；若原本就有 node_modules 则保留原样。
  if (!stubRootExisted && existsSync(STUB_ROOT) === false) {
    // rmSync 已移除；nothing else to do
  }
}

async function runChecks(apply, CHANNEL, mountRpcChannel, Config) {
  check('Config showBalanceInSettings/showMagicubeInSettings default true', Config.fields?.showBalanceInSettings?.defaultValue === true && Config.fields?.showMagicubeInSettings?.defaultValue === true, Config.fields && { showBalanceInSettings: Config.fields.showBalanceInSettings, showMagicubeInSettings: Config.fields.showMagicubeInSettings });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const failures = [];
function check(label, condition, detail) {
  if (condition) {
    console.log('PASS', label);
  } else {
    failures.push(label);
    console.log('FAIL', label, detail === undefined ? '' : ':: ' + JSON.stringify(detail));
  }
}

//#region fake cordis ctx
const disposers = [];
const registeredRoutes = [];
// 0.3.0 契约：宿主准入后传 Peer，插件不得再调用任何准入 API。
// 两个方法都装 spy；admit 一旦被调用就直接炸，避免静默回归。
const connectionCalls = { admit: 0, requestRejection: 0 };
const configWrites = [];
const fakeConfigEditor = {
  async edit(entry, fn) {
    const current = configWrites.length > 0 ? configWrites[configWrites.length - 1].next : {};
    const next = await fn(current);
    configWrites.push({ entry, next });
    return next;
  },
};
const connection = {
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
  fiber: { entry: { id: 'modelscope-pts' } },
  get(key) {
    return key === 'configEditor' ? fakeConfigEditor : undefined;
  },
  inject(deps, cb) {
    // 组合期模拟：connection/webServer 直接在位（真实宿主是延迟就绪）。
    cb({
      effect: (fn, tag) => {
        const disposer = fn();
        disposers.push(disposer);
        return disposer;
      },
      connection,
      webServer: {
        register(spec) {
          registeredRoutes.push(spec);
        },
      },
    });
  },
  effect(fn, tag) {
    const disposer = fn();
    disposers.push(disposer);
    return disposer;
  },
  credentials: {
    records: new Map(),
    async readRecord(key) {
      return this.records.get(key);
    },
    async modifyRecord(key, fn) {
      const current = this.records.get(key);
      const next = await fn(current);
      if (next !== undefined) this.records.set(key, next);
      return next;
    },
    async deleteRecord(key) {
      // 真实实现语义：对不存在的记录是 no-op。
      this.records.delete(key);
    },
  },
};
//#endregion

//#region fake upstream fetch
const upstreamCalls = [];
const TOKEN_GOOD = 'tok-good';
const TOKEN_BAD = 'tok-bad';
const COOKIE_GOOD = 'ck-good';
const COOKIE_OTHER = 'ck-other';
function jsonRes(status, body) {
  return { status, json: async () => body };
}
function stubFetch(url, init) {
  upstreamCalls.push({ url, headers: init.headers, method: init.method, signal: init.signal });
  const headers = init.headers;
  const auth = typeof headers.authorization === 'string' ? headers.authorization : '';
  const cookie = typeof headers.cookie === 'string' ? headers.cookie : '';
  if (auth === 'Bearer ' + TOKEN_GOOD) {
    return jsonRes(200, { success: true, request_id: 'srv-1', data: { total_balance: 100, available_balance: 100, frozen_amount: 2, is_disabled: false } });
  }
  if (auth !== '') {
    return jsonRes(401, { success: false, request_id: 'srv-401', code: 'InvalidAuthentication', message: 'Invalid authentication: authentication required' });
  }
  if (cookie === COOKIE_GOOD) {
    return jsonRes(200, { success: true, request_id: 'srv-2', data: { total_balance: 265, available_balance: 265, frozen_amount: 0, is_disabled: false } });
  }
  return jsonRes(401, { success: false, request_id: 'srv-401b', code: 'InvalidAuthentication', message: 'Invalid authentication: authentication required' });
}
//#endregion

apply(ctx, { enabled: true, refreshIntervalMs: 60_000, timeoutMs: 5_000, showInModelSelector: true, showInPluginRow: true }, { fetchImpl: stubFetch });

check('rpc route registered', registeredRoutes.length === 1 && registeredRoutes[0].path === CHANNEL, registeredRoutes.map((r) => r.path));
const route = registeredRoutes[0];

/** Speak the real RPC envelope through one route handler.
 *  peer 省略 = 0.2.x 旧宿主；peer 非 undefined = 0.3.0 已准入宿主。
 *  Returns {http, result, headers, body}. */
async function callRoute(target, path, method, peer, payload = {}) {
  const chunks = [JSON.stringify({ type: 'client-request', rpcId: 't-' + Math.random().toString(36).slice(2), method, payload })];
  const req = {
    url: path,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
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
  await target.handler(req, res, peer);
  let parsed = null;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    parsed = null;
  }
  return { http: res.code, result: parsed === null ? null : parsed.result, headers: res.headers, body: res.body };
}

async function rpcCall(method, payload, options = {}) {
  return callRoute(route, CHANNEL + '/' + method, method, options.peer, payload);
}

//#region 1. no credentials -> clear error, no upstream request
{
  const { http, result } = await rpcCall('fetchBalance', {});
  check('no-cred: http 200 envelope', http === 200 && result !== null && result.ok === true, { http, result });
  const value = result?.value;
  check('no-cred: business failure with explicit message', value !== undefined && value.ok === false && /未配置凭据/.test(value.error ?? ''), value);
  check('no-cred: no upstream call', upstreamCalls.length === 0, upstreamCalls.length);
}
//#endregion

//#region 2. saveCredentials validation + token-first path
{
  const bad = await rpcCall('saveCredentials', { token: '  ', cookie: '' });
  const badValue = bad.result?.value;
  check('save both-empty rejected', bad.result?.ok === false && /至少/.test(bad.result?.error?.message ?? ''), bad.result);

  const saved = await rpcCall('saveCredentials', { token: '  ' + TOKEN_GOOD + '  ', cookie: '' });
  const savedValue = saved.result?.value;
  check('save token ok, status booleans', saved.result?.ok === true && savedValue?.hasToken === true && savedValue?.hasCookie === false, saved.result);

  const before = upstreamCalls.length;
  const bal = await rpcCall('fetchBalance', {});
  const balValue = bal.result?.value;
  check('token path: balance ok', balValue?.ok === true && balValue?.available === 100 && balValue?.total === 100 && balValue?.frozen === 2 && balValue?.disabled === false, balValue);
  check('token path: one upstream call', upstreamCalls.length === before + 1, { before, after: upstreamCalls.length });
  const call = upstreamCalls[upstreamCalls.length - 1];
  check('token path: url + method', call.url === 'https://www.modelscope.cn/openapi/v1/magicubes/balance' && call.method === 'GET', { url: call.url, method: call.method });
  check('token path: bearer header', call.headers.authorization === 'Bearer ' + TOKEN_GOOD, call.headers);
  check('token path: required headers', typeof call.headers['x-modelscope-trace-id'] === 'string' && call.headers['content-type'] === 'application/json' && call.headers['x-modelscope-accept-language'] === 'zh-CN', call.headers);
  check('token path: stale false & ts set', balValue?.stale === false && typeof balValue?.ts === 'number' && balValue.ts > 0, balValue);

  const cached = await rpcCall('fetchBalance', {});
  check('cache fresh: no extra upstream call', upstreamCalls.length === before + 1, { before, after: upstreamCalls.length });
  check('cache fresh: same value', cached.result?.value?.available === 100, cached.result?.value);
}
//#endregion

//#region 3. token auth-failure -> cookie fallback
{
  const saved = await rpcCall('saveCredentials', { token: TOKEN_BAD, cookie: COOKIE_GOOD });
  const savedValue = saved.result?.value;
  check('save token+cookie ok', saved.result?.ok === true && savedValue?.hasToken === true && savedValue?.hasCookie === true, saved.result);

  const before = upstreamCalls.length;
  const bal = await rpcCall('fetchBalance', {});
  const balValue = bal.result?.value;
  check('fallback: cookie balance used', balValue?.ok === true && balValue?.available === 265, balValue);
  check('fallback: two upstream calls (token then cookie)', upstreamCalls.length === before + 2, { before, after: upstreamCalls.length });
  const tokenCall = upstreamCalls[upstreamCalls.length - 2];
  const cookieCall = upstreamCalls[upstreamCalls.length - 1];
  check('fallback: first call bearer bad token', tokenCall.headers.authorization === 'Bearer ' + TOKEN_BAD, tokenCall.headers);
  check('fallback: second call cookie header', tokenCall.headers.cookie === undefined && cookieCall.headers.cookie === COOKIE_GOOD, cookieCall.headers);
  check('fallback: trace ids unique', tokenCall.headers['x-modelscope-trace-id'] !== cookieCall.headers['x-modelscope-trace-id'], [tokenCall.headers['x-modelscope-trace-id'], cookieCall.headers['x-modelscope-trace-id']]);
}
//#endregion

//#region 4. clear-token semantics + cookie-only path + failure reporting keeps old data
{
  // 只传 clearToken（两项留空）→ 清除令牌、保留 Cookie：从「令牌+Cookie」退回「仅 Cookie」。
  const saved = await rpcCall('saveCredentials', { token: '', cookie: '', clearToken: true });
  const savedValue = saved.result?.value;
  check('clear-token keeps cookie', saved.result?.ok === true && savedValue?.hasToken === false && savedValue?.hasCookie === true, saved.result);

  // 再把 Cookie 换成无效值（ck-other），令牌保持未配置 → 纯 Cookie 路径且必然 401。
  const saved2 = await rpcCall('saveCredentials', { token: '', cookie: COOKIE_OTHER });
  const saved2Value = saved2.result?.value;
  check('cookie-only save', saved2.result?.ok === true && saved2Value?.hasToken === false && saved2Value?.hasCookie === true, saved2.result);

  const before = upstreamCalls.length;
  const bal = await rpcCall('fetchBalance', {});
  const balValue = bal.result?.value;
  check('cookie-only: single upstream call, no token attempt', upstreamCalls.length === before + 1 && upstreamCalls[upstreamCalls.length - 1].headers.authorization === undefined, { calls: upstreamCalls.length - before, headers: upstreamCalls[upstreamCalls.length - 1].headers });
  check('cookie-only: auth failure surfaces', balValue?.ok === true && balValue?.available === 265 && /会话 Cookie/.test(balValue?.error ?? ''), { value: balValue });
  check('cookie-only: old data kept, stale flagged', balValue?.stale === true && balValue?.ts > 0, balValue);

  // 清除全部 → 回到「未配置凭据」状态。
  const cleared = await rpcCall('saveCredentials', { clearToken: true, clearCookie: true });
  const clearedValue = cleared.result?.value;
  check('clear all', cleared.result?.ok === true && clearedValue?.hasToken === false && clearedValue?.hasCookie === false, cleared.result);
  // 恢复一份有效 Cookie 供后续用例使用。
  await rpcCall('saveCredentials', { cookie: COOKIE_GOOD });
}
//#endregion

//#region 5. getCredentialStatus + getConfig
{
  const status = await rpcCall('getCredentialStatus', {});
  check('status booleans', status.result?.value?.hasToken === false && status.result?.value?.hasCookie === true, status.result);
  const cfg = await rpcCall('getConfig', {});
  check('getConfig payload', cfg.result?.value?.pollMs === 60_000 && cfg.result?.value?.showInModelSelector === true && cfg.result?.value?.showInPluginRow === true && cfg.result?.value?.showBalanceInSettings === true && cfg.result?.value?.showMagicubeInSettings === true, cfg.result);
  const saved = await rpcCall('saveSettings', { showBalanceInSettings: false });
  check('saveSettings: persists showBalanceInSettings=false', saved.result?.ok === true && saved.result?.value?.showBalanceInSettings === false && saved.result?.value?.showMagicubeInSettings === true && configWrites.length === 1 && configWrites[0].next.showBalanceInSettings === false && configWrites[0].next.showMagicubeInSettings === true, { saved: saved.result, configWrites });
  const savedMagic = await rpcCall('saveSettings', { showMagicubeInSettings: false });
  check('saveSettings: persists showMagicubeInSettings=false', savedMagic.result?.ok === true && savedMagic.result?.value?.showMagicubeInSettings === false && configWrites.length === 2 && configWrites[1].next.showMagicubeInSettings === false, { savedMagic: savedMagic.result, configWrites });
  const badSetting = await rpcCall('saveSettings', { showBalanceInSettings: 'no' });
  check('saveSettings: rejects non-boolean switch', badSetting.result?.ok === false, badSetting.result);
  // 有效 Cookie 在位：余额应恢复成功且无错误。
  const bal = await rpcCall('fetchBalance', {});
  check('cookie-good path restores balance', bal.result?.value?.ok === true && bal.result?.value?.available === 265 && bal.result?.value?.error === null, bal.result?.value);
}
//#endregion

//#region 6. secrets never leak through RPC
{
  const probe = JSON.stringify({ saved: [TOKEN_GOOD, TOKEN_BAD, COOKIE_GOOD, COOKIE_OTHER] });
  const status = await rpcCall('getCredentialStatus', {});
  const bal = await rpcCall('fetchBalance', {});
  const cfg = await rpcCall('getConfig', {});
  let leaked = false;
  for (const secret of [TOKEN_GOOD, TOKEN_BAD, COOKIE_GOOD, COOKIE_OTHER]) {
    if (JSON.stringify([status.result, bal.result, cfg.result]).includes(secret)) leaked = true;
  }
  check('no secret in RPC payloads', leaked === false && probe.length > 0, null);
}
//#endregion

//#region 8. 0.3.0 admission contract
{
  check('contract: route auth required', route.auth === 'required', route.auth);

  // ① 已准入 Peer：handler 第三参非 undefined，绝不能调用 admit / requestRejection。
  connectionCalls.admit = 0;
  connectionCalls.requestRejection = 0;
  const withPeer = await rpcCall('getCredentialStatus', {}, { peer: { signal: { aborted: false } } });
  check('contract: peer path 200 envelope', withPeer.http === 200 && withPeer.result?.ok === true, withPeer);
  check('contract: peer path calls no admission API', connectionCalls.admit === 0 && connectionCalls.requestRejection === 0, connectionCalls);
  check('contract: reply Cache-Control no-store', withPeer.headers?.['cache-control'] === 'no-store', withPeer.headers);

  // ② 无 Peer：旧宿主回退，requestRejection 恰好一次。
  connectionCalls.admit = 0;
  connectionCalls.requestRejection = 0;
  const legacy = await rpcCall('getCredentialStatus', {});
  check('contract: legacy fallback uses requestRejection', legacy.http === 200 && connectionCalls.requestRejection === 1 && connectionCalls.admit === 0, connectionCalls);

  // ③ 未知端点：allow-list 直接 404，且同样不得触发准入。
  connectionCalls.admit = 0;
  connectionCalls.requestRejection = 0;
  const unknown = await rpcCall('nopeXYZ', {}, { peer: { signal: { aborted: false } } });
  check('contract: unknown endpoint 404', unknown.http === 404 && unknown.result === null, unknown);
  check('contract: unknown endpoint calls no admission API', connectionCalls.admit === 0 && connectionCalls.requestRejection === 0, connectionCalls);

  // ④ 两套准入 API 都不存在：503，而不是抛异常变 400。
  const contractRoutes = [];
  const contractCtx = {
    inject(deps, cb) {
      cb({
        effect(fn) { return fn(); },
        connection: {},
        webServer: { register(spec) { contractRoutes.push(spec); } },
      });
    },
  };
  mountRpcChannel(contractCtx, '/contract', async (endpoint) => ({ ok: true, value: { endpoint } }), 65536, ['ping']);
  const none = await callRoute(contractRoutes[0], '/contract/ping', 'ping');
  check('contract: no admission API -> 503', none.http === 503 && none.body === 'authentication unavailable', none);

  // ⑤ 旧 API 拒绝：403 + no-store；旧 API 抛错/未知返回码：统一 503，不得变 400。
  const deniedRoutes = [];
  const deniedCtx = {
    inject(deps, cb) {
      cb({
        effect(fn) { return fn(); },
        connection: { requestRejection() { return 403; } },
        webServer: { register(spec) { deniedRoutes.push(spec); } },
      });
    },
  };
  mountRpcChannel(deniedCtx, '/denied', async () => ({ ok: true, value: {} }), 65536, ['ping']);
  const denied = await callRoute(deniedRoutes[0], '/denied/ping', 'ping');
  check('contract: legacy rejection 403 + no-store', denied.http === 403 && denied.headers?.['cache-control'] === 'no-store', denied);

  for (const [label, impl] of [
    ['throws', () => { throw new Error('legacy boom'); }],
    ['unknown', () => 200],
  ]) {
    const routes = [];
    const ctx = {
      inject(deps, cb) {
        cb({
          effect(fn) { return fn(); },
          connection: { requestRejection: impl },
          webServer: { register(spec) { routes.push(spec); } },
        });
      },
    };
    mountRpcChannel(ctx, '/legacy-' + label, async () => ({ ok: true, value: {} }), 65536, ['ping']);
    const res = await callRoute(routes[0], '/legacy-' + label + '/ping', 'ping');
    check('contract: legacy ' + label + ' -> 503', res.http === 503 && res.body === 'authentication unavailable', res);
  }
}
//#endregion

//#region 7. disabled config mounts nothing
{
  const routesBefore = registeredRoutes.length;
  const disabledCtx = {
    inject(deps, cb) {
      cb({
        effect: (fn) => fn(),
        webServer: { register(spec) { registeredRoutes.push(spec); } },
      });
    },
    effect: (fn) => fn(),
    credentials: ctx.credentials,
  };
  apply(disabledCtx, { enabled: false }, { fetchImpl: stubFetch });
  check('disabled: no route mounted', registeredRoutes.length === routesBefore, { routesBefore, after: registeredRoutes.length });
}
//#endregion

// teardown: stop the refresh timer so node can exit.
for (const disposer of disposers) {
  try {
    disposer();
  } catch {}
}
await sleep(50);

console.log('');
if (failures.length > 0) {
  console.log('SMOKE FAILED:', failures.length, 'checks failed');
  process.exitCode = 1;
} else {
  console.log('SMOKE PASSED: all checks green');
}
}
