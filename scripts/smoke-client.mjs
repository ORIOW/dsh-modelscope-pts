// Client-half smoke test for dsh-modelscope-pts.
// Loads lib/client.js with a fake window.__ModuleLoader__ + a recording React stub,
// then drives apply() and the badge/card components to verify the slot contract
// and the "every branch renders model.name" invariant.
import { readFileSync } from 'node:fs';

const failures = [];
function check(label, condition, detail) {
  if (condition) {
    console.log('PASS', label);
  } else {
    failures.push(label);
    console.log('FAIL', label, detail === undefined ? '' : ':: ' + JSON.stringify(detail));
  }
}

//#region React stub（只捕获元素树；hooks 给出首帧值即可满足渲染路径）
const ReactStub = {
  Fragment: "Fragment",
  createElement(type, props, ...children) {
    return { type, props, children };
  },
  useState(initial) {
    return [typeof initial === "function" ? initial() : initial, () => {}];
  },
  useEffect() {
    /* 渲染测试不跑副作用 */
  },
};
//#endregion

//#region 加载 client.js（普通脚本，工厂捕获）
const code = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
let captured = null;
globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      captured = def;
    },
  },
};
new Function(code)();
check("ModuleLoader envelope id", captured !== null && captured.id === "dsh-modelscope-pts", captured && captured.id);
const mod = captured.factory((id) => {
  if (id === "react") return ReactStub;
  throw new Error("unexpected require: " + id);
});
check("exports shape", typeof mod.apply === "function" && Array.isArray(mod.inject) && mod.inject.join() === "slots,connection" && mod.name === "dsh-modelscope-pts", { inject: mod.inject, name: mod.name });
//#endregion

//#region cookies.txt 导入解析（b-1 MVP）
{
  const now = Date.UTC(2026, 11, 20, 0, 0, 0);
  const future = Math.floor(now / 1000) + 3600;
  const past = Math.floor(now / 1000) - 3600;
  const sample = [
    "# Netscape HTTP Cookie File",
    "# This is a comment",
    `#HttpOnly_.modelscope.cn\tTRUE\t/\tTRUE\t${future}\tm_session_id\tsecret-session`,
    `.modelscope.cn\tTRUE\t/\tFALSE\t${future}\tcsrf_token\tsecret-csrf`,
    `www.modelscope.cn\tFALSE\t/\tFALSE\t0\tsession_only\tkeep-me`,
    `.example.com\tTRUE\t/\tFALSE\t${future}\tother\tshould-not-appear`,
    `evilmodelscope.cn\tTRUE\t/\tFALSE\t${future}\tevil\tshould-not-appear`,
    `modelscope.cn.evil.com\tTRUE\t/\tFALSE\t${future}\tsub\tshould-not-appear`,
    `.modelscope.cn\tTRUE\t/\tFALSE\t${past}\texpired\told`,
    "broken line without tabs",
  ].join("\n");
  const parsed = mod.parseNetscapeCookies(sample, { domain: "modelscope.cn", now });
  check(
    "cookie import: #HttpOnly_ + allowed domains parsed",
    parsed.cookieHeader === "m_session_id=secret-session; csrf_token=secret-csrf; session_only=keep-me",
    parsed.cookieHeader,
  );
  check(
    "cookie import: names only (no values)",
    parsed.names.join(",") === "m_session_id,csrf_token,session_only" && !parsed.names.join(",").includes("secret"),
    parsed.names,
  );
  check(
    "cookie import: multi-domain filtered",
    !parsed.cookieHeader.includes("other=") && !parsed.cookieHeader.includes("evil=") && !parsed.cookieHeader.includes("sub="),
    parsed.cookieHeader,
  );
  check("cookie import: expired skipped", !parsed.cookieHeader.includes("expired="), parsed.cookieHeader);
  const empty = mod.parseNetscapeCookies("", { domain: "modelscope.cn", now });
  check("cookie import: empty file -> empty", empty.cookieHeader === "" && empty.names.length === 0, empty);
  const broken = mod.parseNetscapeCookies("not a cookie file\n# comment\nonly\tthree\tcols", { domain: "modelscope.cn", now });
  check("cookie import: damaged file -> empty", broken.cookieHeader === "" && broken.names.length === 0, broken);
  const noMs = mod.parseNetscapeCookies(`.example.com\tTRUE\t/\tFALSE\t${future}\tother\tv`, { domain: "modelscope.cn", now });
  check("cookie import: no modelscope cookie -> empty", noMs.cookieHeader === "" && noMs.names.length === 0, noMs);
  const nonString = mod.parseNetscapeCookies(null, { domain: "modelscope.cn", now });
  check("cookie import: non-string -> empty", nonString.cookieHeader === "" && nonString.names.length === 0, nonString);
  const httpOnlyWww = mod.parseNetscapeCookies(`#HttpOnly_www.modelscope.cn\tTRUE\t/\tTRUE\t${future}\tm_session_id\tv`, { domain: "modelscope.cn", now });
  check("cookie import: #HttpOnly_www.modelscope.cn accepted", httpOnlyWww.cookieHeader === "m_session_id=v", httpOnlyWww);

  // Minor#2：解析器边界（CRLF、value 含 tab、空 value、空白 name、小写 httponly、混合大小写域名）
  const crlf = mod.parseNetscapeCookies(
    `# Netscape HTTP Cookie File\r\n#HttpOnly_.modelscope.cn\tTRUE\t/\tTRUE\t${future}\tm_session_id\tv1\r\n.modelscope.cn\tTRUE\t/\tFALSE\t${future}\tcsrf_token\tv2\r\n`,
    { domain: "modelscope.cn", now },
  );
  check(
    "cookie import: CRLF line endings parsed",
    crlf.cookieHeader === "m_session_id=v1; csrf_token=v2" && crlf.names.join(",") === "m_session_id,csrf_token",
    crlf,
  );
  const tabValue = mod.parseNetscapeCookies(`.modelscope.cn\tTRUE\t/\tFALSE\t0\tm_session_id\ta\tb`, { domain: "modelscope.cn", now });
  check(
    "cookie import: value containing tab preserved",
    tabValue.cookieHeader === "m_session_id=a\tb" && tabValue.names[0] === "m_session_id",
    tabValue,
  );
  const emptyValue = mod.parseNetscapeCookies(`.modelscope.cn\tTRUE\t/\tFALSE\t0\tempty_cookie\t`, { domain: "modelscope.cn", now });
  check(
    "cookie import: empty value preserved",
    emptyValue.cookieHeader === "empty_cookie=" && emptyValue.names.join(",") === "empty_cookie",
    emptyValue,
  );
  const blankName = mod.parseNetscapeCookies(`.modelscope.cn\tTRUE\t/\tFALSE\t0\t   \tvalue`, { domain: "modelscope.cn", now });
  check("cookie import: blank name skipped", blankName.cookieHeader === "" && blankName.names.length === 0, blankName);
  const lowerHttpOnly = mod.parseNetscapeCookies(`#httponly_.modelscope.cn\tTRUE\t/\tTRUE\t${future}\tm_session_id\tv`, { domain: "modelscope.cn", now });
  check("cookie import: lowercase #httponly_ accepted", lowerHttpOnly.cookieHeader === "m_session_id=v", lowerHttpOnly);
  const mixedDomain = mod.parseNetscapeCookies(
    `.ModelScope.CN\tTRUE\t/\tFALSE\t${future}\tcsrf_token\tv\nWWW.ModelScope.CN\tTRUE\t/\tFALSE\t${future}\tm_session_id\tv2`,
    { domain: "modelscope.cn", now },
  );
  check(
    "cookie import: mixed-case domains normalized",
    mixedDomain.cookieHeader === "csrf_token=v; m_session_id=v2" && mixedDomain.names.join(",") === "csrf_token,m_session_id",
    mixedDomain,
  );

  // Minor#1：完整 JSON 信封（含 rpcId/token/转义/UTF-8）对 65,536 字节上限的边界
  const baseBytes = mod.saveCredentialsBodyBytes("", "");
  const exactCookie = "a".repeat(65536 - baseBytes);
  check(
    "cookie import: save body boundary 65536 accepted / 65537 rejected",
    mod.saveCredentialsBodyBytes("", exactCookie) === 65536 && mod.saveCredentialsBodyBytes("", exactCookie + "a") === 65537,
    { baseBytes, at: mod.saveCredentialsBodyBytes("", exactCookie), over: mod.saveCredentialsBodyBytes("", exactCookie + "a") },
  );
  check(
    "cookie import: token counts toward save body limit",
    mod.saveCredentialsBodyBytes("tok", exactCookie) > 65536,
    mod.saveCredentialsBodyBytes("tok", exactCookie),
  );
  const escaped = '"'.repeat(40000);
  check(
    "cookie import: JSON escaping inflation counted",
    escaped.length < 65536 && mod.saveCredentialsBodyBytes("", escaped) > 65536,
    { chars: escaped.length, bytes: mod.saveCredentialsBodyBytes("", escaped) },
  );
  const unicode = "中".repeat(22000);
  check(
    "cookie import: UTF-8 byte length counted",
    unicode.length < 65536 && mod.saveCredentialsBodyBytes("", unicode) > 65536,
    { chars: unicode.length, bytes: mod.saveCredentialsBodyBytes("", unicode) },
  );
  const huge = mod.parseNetscapeCookies(
    `.modelscope.cn\tTRUE\t/\tFALSE\t0\tm_session_id\t${"a".repeat(70000)}`,
    { domain: "modelscope.cn", now },
  );
  check(
    "cookie import: oversized parsed cookie rejected by body check",
    huge.names.length === 1 && mod.saveCredentialsBodyBytes("", huge.cookieHeader) > 65536,
    { len: huge.cookieHeader.length, bytes: mod.saveCredentialsBodyBytes("", huge.cookieHeader) },
  );
}
//#endregion

//#region apply：两个挂载点 + 共享 store
const registrations = [];
const activeRegistrations = new Set();
const ctx = {
  connection: { rpc: undefined },
  slots: {
    inject(slot, cb) {
      const disposer = cb();
      registrations.push({ slot, disposer });
    },
    register(spec, component) {
      const entry = { spec, component, disposed: false };
      registrations.push(entry);
      activeRegistrations.add(entry);
      return () => {
        if (entry.disposed) return;
        entry.disposed = true;
        activeRegistrations.delete(entry);
      };
    },
  },
};
mod.apply(ctx);
const specs = registrations.filter((r) => r.spec !== undefined);
check("four registrations (row card ×2 keys + settings section + model label)", specs.length === 4, specs.map((s) => s.spec.name ?? s.spec.key));
const rowSpec = specs.find((s) => s.spec.name === "plugins.row.config" && s.spec.key === "dsh-modelscope-pts#modelscope-pts");
const magicubeSpec = specs.find((s) => s.spec.name === "plugins.row.config" && s.spec.key === "dsh-modelscope-pts#modelscope-magicube");
const labelSpec = specs.find((s) => s.spec.name === "conversation.input.model.label");
const settingsSpec = specs.find((s) => s.spec.name === "settings.section");
check("row config key = NS#rowId", rowSpec !== undefined, rowSpec && rowSpec.spec);
check("magicube row config key = NS#magicubeRowId", magicubeSpec !== undefined, magicubeSpec && magicubeSpec.spec);
check("model label priority = -1", labelSpec !== undefined && labelSpec.spec.priority === -1 && labelSpec.spec.id === "dsh-modelscope-pts.modelrow", labelSpec && labelSpec.spec);
const injectedA = rowSpec.spec.inject();
const injectedB = labelSpec.spec.inject();
const injectedM = magicubeSpec.spec.inject();
const injectedS = settingsSpec.spec.inject();
check("same store instance shared (balance card + badge)", injectedA.store !== undefined && injectedA.store === injectedB.store, null);
check("magicube store independent from balance store", injectedM.store !== undefined && injectedM.store !== injectedA.store, null);
check("settings section registration", settingsSpec !== undefined && settingsSpec.spec.id === "modelscope-pts" && settingsSpec.spec.order === 90 && settingsSpec.spec.label === "ModelScope_pts", settingsSpec && settingsSpec.spec);
check("settings section injects both stores", injectedS.store === injectedA.store && injectedS.magicubeStore === injectedM.store, null);
check("components registered", typeof rowSpec.component === "function" && typeof labelSpec.component === "function" && typeof magicubeSpec.component === "function" && typeof settingsSpec.component === "function", null);
const PtsCard = rowSpec.component;
const ModelRowBadge = labelSpec.component;
const MagicubeCard = magicubeSpec.component;
const SettingsSection = settingsSpec.component;
//#endregion

//#region 测试用 store / snapshot
function fakeStore(snapshot) {
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listener(snapshot);
      return () => {};
    },
  };
}
const SNAPSHOT_OK = { data: { ok: true, available: 265, total: 265, frozen: 0, disabled: false, error: null, stale: false, ts: 1_700_000_000_000 }, error: null, loaded: true, cred: { hasToken: true, hasCookie: false }, config: null };
const SNAPSHOT_EMPTY = { data: null, error: "未配置凭据，请在插件设置中填写访问令牌或会话 Cookie", loaded: false, cred: { hasToken: false, hasCookie: false }, config: null };
//#endregion

//#region 模型行徽章分支（核心契约：任何分支都渲染 model.name）
{
  const out = ModelRowBadge({ model: { id: "m1", name: "GPT-X" }, provider: { id: "other" }, placement: "trigger", store: fakeStore(SNAPSHOT_OK) });
  check("trigger placement: plain model name", out === "GPT-X", out);
}
{
  const out = ModelRowBadge({ model: { id: "m1", name: "GPT-X" }, provider: { id: "other" }, placement: "menu", store: fakeStore(SNAPSHOT_OK) });
  check("menu placement: plain model name", out === "GPT-X", out);
}
{
  const out = ModelRowBadge({ model: { id: "m1", name: "GPT-X" }, provider: { id: "modelscope" }, placement: "option", store: fakeStore(SNAPSHOT_OK) });
  check("option: fragment rendered", out !== null && typeof out === "object" && out.type === "Fragment", out && out.type);
  check("option: name is first child", out.children[0] === "GPT-X", out.children && out.children[0]);
  const chip = out.children[1];
  check("option: chip title carries balance", typeof chip?.props?.title === "string" && chip.props.title.includes("可用 265"), chip?.props?.title);
  const chipText = chip.children[1].children[0];
  check("option: chip text 魔粒 265", chipText === "魔粒 265", chipText);
}
{
  const out = ModelRowBadge({ model: { id: "m1", name: "GPT-X" }, provider: { id: "modelscope" }, placement: "option", store: fakeStore(SNAPSHOT_EMPTY) });
  const chip = out.children[1];
  check("option + no data: name still rendered + chip dash", out.children[0] === "GPT-X" && chip.children[1].children[0] === "魔粒 —", { name: out.children[0], chip: chip.children[1].children[0] });
  check("option + no data: title explains error", chip.props.title.includes("未配置凭据"), chip.props.title);
}
{
  // 非 ModelScope provider 的 option 行：零侵入，只渲染模型名，不出 chip
  // （0.1.3 起 chip 仅限 ModelScope provider；魔粒是账号级数据，deepseek 行没有它）。
  const out = ModelRowBadge({ model: { id: "m1", name: "GPT-X" }, provider: { id: "other" }, placement: "option", store: fakeStore(SNAPSHOT_OK) });
  check("option + non-modelscope provider: plain model name, no chip", out === "GPT-X", out);
}
{
  // 配置关闭：showInModelSelector=false → 只渲染名字。
  const snapshot = { ...SNAPSHOT_OK, config: { pollMs: 60_000, showInModelSelector: false, showInPluginRow: true } };
  const out = ModelRowBadge({ model: { id: "m1", name: "GPT-X" }, provider: { id: "other" }, placement: "option", store: fakeStore(snapshot) });
  check("config off: plain model name on option too", out === "GPT-X", out);
}
{
  // 代画 1017：判定条件逐字一致。deepSeek1017Name 的输出是 span[name, " ", badge]。
  const out = ModelRowBadge({ model: { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" }, provider: { id: "deepseek-official" }, placement: "trigger", store: fakeStore(SNAPSHOT_OK) });
  const badgeText = out.children[2] !== undefined && out.children[2] !== null ? out.children[2].children[0] : undefined;
  check("1017 badge re-rendered on official flash", badgeText === "1017", out.children);
  const other = ModelRowBadge({ model: { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" }, provider: { id: "deepseek-account" }, placement: "option", store: fakeStore(SNAPSHOT_EMPTY) });
  check(
    "1017 row on option: badge kept, no chip (chip is modelscope-only)",
    other.children[0].children[0] === "DeepSeek-V4.1-Flash" &&
      other.children[2] !== undefined &&
      other.children[2].children[0] === "1017",
    other.children,
  );
  const msChip = ModelRowBadge({ model: { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" }, provider: { id: "modelscope" }, placement: "option", store: fakeStore(SNAPSHOT_EMPTY) });
  check(
    "modelscope option: chip present, 1017 not applied (provider mismatch)",
    msChip.children[0] === "DeepSeek-V4.1-Flash" && msChip.children[1].children[1].children[0] === "魔粒 —",
    msChip.children,
  );
}
//#endregion

//#region 配置卡：summary / page 两视图
/** 展开 stub 元素树里的函数组件（SecretField/CredentialStatusLine 无 hooks，可直接调用）。 */
function expand(el) {
  if (el === null || el === undefined || typeof el !== "object") return el;
  if (Array.isArray(el)) return el.map(expand);
  if (typeof el.type === "function") return expand(el.type(el.props ?? {}));
  return { type: el.type, props: el.props, children: Array.isArray(el.children) ? el.children.map(expand) : el.children };
}
function stringifyTree(el) {
  return JSON.stringify(expand(el), (key, value) => (typeof value === "function" ? undefined : value));
}
function collectInputs(el, out = []) {
  if (el === null || el === undefined || typeof el !== "object") return out;
  if (Array.isArray(el)) {
    for (const child of el) collectInputs(child, out);
    return out;
  }
  if (typeof el.type === "function") return collectInputs(el.type(el.props ?? {}), out);
  if (el.type === "input" && el.props !== null && typeof el.props === "object") out.push(el);
  if (Array.isArray(el.children)) for (const child of el.children) collectInputs(child, out);
  return out;
}
{
  const summary = PtsCard({ store: fakeStore(SNAPSHOT_OK), view: "summary" });
  check("summary: one-line balance", summary.children[0].includes("魔粒 265 · 更新于"), summary.children);
  const page = PtsCard({ store: fakeStore(SNAPSHOT_OK), view: "page" });
  const text = stringifyTree(page);
  check("page: balance panel present", text.includes("可用") && text.includes("265"), null);
  check("page: credential form present", text.includes("访问令牌") && text.includes("会话 Cookie") && text.includes("保存凭据") && text.includes("清除已存凭据"), null);
  check("page: cookies.txt import control present", text.includes("导入 cookies.txt") && text.includes('"type":"file"') && text.includes('"accept":".txt,text/plain"'), null);
  check("page: inputs are password type (no secret echo)", (text.match(/"type":"password"/g) ?? []).length === 2, null);
  check("page: credential status booleans only", text.includes("访问令牌：已配置") && text.includes("会话 Cookie：未配置"), null);
  const hidden = { ...SNAPSHOT_OK, config: { pollMs: 60_000, showInModelSelector: true, showInPluginRow: false } };
  const hiddenSummary = PtsCard({ store: fakeStore(hidden), view: "summary" });
  check("summary: display-off note", hiddenSummary.children[0].includes("关闭"), hiddenSummary.children);
  const hiddenPage = PtsCard({ store: fakeStore(hidden), view: "page" });
  const hiddenText = stringifyTree(hiddenPage);
  check("page with display off: credential form still present", hiddenText.includes("保存凭据") && hiddenText.includes("showInPluginRow"), null);
  check("page: balance settings display toggle present", text.includes("在 DSH 设置页显示 ModelScope 魔粒余额"), null);
  const credentialsOnlyText = stringifyTree(PtsCard({ store: fakeStore(SNAPSHOT_OK), view: "page", credentialsOnly: true }));
  check("page credentialsOnly: keeps cookie import, hides balance toggle", credentialsOnlyText.includes("导入 cookies.txt") && !credentialsOnlyText.includes("在 DSH 设置页显示 ModelScope 魔粒余额"), null);
}

//#region DSH 设置页分节（settings.section）基础用例
{
  const SETTINGS_BALANCE_CONFIG = {
    pollMs: 60_000,
    showInModelSelector: true,
    showInPluginRow: true,
    showBalanceInSettings: true,
    showMagicubeInSettings: true,
  };
  const SETTINGS_MAGICUBE_STATUS = {
    hasCookie: true,
    hasToken: false,
    dailyTime: "09:30",
    likeCount: 10,
    todayDone: false,
    lastRunDate: "",
    lastRun: null,
    running: false,
    openBrowser: false,
    openUrl: "",
    popupNotify: true,
    showMagicubeInSettings: true,
    showBalanceInSettings: true,
    probe: { intervalDays: 14, lastProbeDate: "", lastProbe: null, probing: false, missingCount: 0 },
  };
  const balanceOn = fakeStore({ ...SNAPSHOT_OK, config: SETTINGS_BALANCE_CONFIG });
  const magicOn = fakeStore({ loaded: true, error: null, status: SETTINGS_MAGICUBE_STATUS });
  const both = SettingsSection({ store: balanceOn, magicubeStore: magicOn });
  const bothText = stringifyTree(both);
  check("settings section: renders balance + interaction subsections", bothText.includes("ModelScope 魔粒余额") && bothText.includes("魔粒余额：可用 265") && bothText.includes("每日互动"), null);
  check("settings section: balance credential management + cookie import", bothText.includes("导入 cookies.txt") && bothText.includes("保存凭据"), null);
  check("settings section: interaction form + run now + last result line", bothText.includes("每日运行时间") && bothText.includes("立即运行") && bothText.includes("上次结果：暂无"), null);
  check("settings section: hides plugin-page display toggles", !bothText.includes("在 DSH 设置页显示 ModelScope 魔粒余额") && !bothText.includes("在 DSH 设置页显示 ModelScope 每日互动"), null);
  const balanceOff = fakeStore({ ...SNAPSHOT_OK, config: { ...SETTINGS_BALANCE_CONFIG, showBalanceInSettings: false } });
  const balanceOffText = stringifyTree(SettingsSection({ store: balanceOff, magicubeStore: magicOn }));
  check("settings section: balance off hides balance subsection", !balanceOffText.includes("ModelScope 魔粒余额") && balanceOffText.includes("每日互动"), null);
  const magicOff = fakeStore({ loaded: true, error: null, status: { ...SETTINGS_MAGICUBE_STATUS, showMagicubeInSettings: false } });
  const magicOffText = stringifyTree(SettingsSection({ store: balanceOn, magicubeStore: magicOff }));
  check("settings section: magicube off hides interaction subsection", !magicOffText.includes("每日互动") && magicOffText.includes("ModelScope 魔粒余额"), null);
  const bothOff = SettingsSection({ store: balanceOff, magicubeStore: magicOff });
  const bothOffText = stringifyTree(bothOff);
  check("settings section: defensive fallback never null when both off", bothOff !== null && bothOffText.includes("已在插件页关闭显示"), bothOff);
  const magicFullText = stringifyTree(MagicubeCard({ store: magicOn, view: "page" }));
  check("magicube page: settings display toggle present", magicFullText.includes("在 DSH 设置页显示 ModelScope 每日互动"), null);
  const magicCompactText = stringifyTree(MagicubeCard({ store: magicOn, view: "page", compact: true }));
  check("magicube compact: hides probe/rules/display toggle", !magicCompactText.includes("模型可用性探测") && !magicCompactText.includes("在 DSH 设置页显示 ModelScope 每日互动"), null);
  const saveCalls = [];
  const balanceStore = mod.createSnapshotStore({
    call(channel, method, payload) {
      saveCalls.push({ channel, method, payload });
      if (method === "saveSettings") {
        return Promise.resolve({ ok: true, value: { showBalanceInSettings: payload.showBalanceInSettings, showMagicubeInSettings: true } });
      }
      return Promise.resolve({ ok: true, value: { pollMs: 60_000 } });
    },
  });
  const saveRes = await balanceStore.saveSettings(false);
  check("balance store: saveSettings updates local config", saveRes.ok === true && saveCalls.some((c) => c.channel === "/dsh-modelscope-pts" && c.method === "saveSettings" && c.payload.showBalanceInSettings === false) && balanceStore.getSnapshot().config?.showBalanceInSettings === false, { saveRes, config: balanceStore.getSnapshot().config });
  const magicSaveCalls = [];
  const magicStore = mod.createMagicubeStore({
    call(channel, method, payload) {
      magicSaveCalls.push({ channel, method, payload });
      if (method === "getStatus") {
        return Promise.resolve({ ok: true, value: { ...SETTINGS_MAGICUBE_STATUS } });
      }
      if (method === "saveSettings") {
        return Promise.resolve({ ok: true, value: { dailyTime: "09:30", likeCount: 10, openBrowser: false, openUrl: "", probeIntervalDays: 14, showMagicubeInSettings: payload.showMagicubeInSettings, showBalanceInSettings: true } });
      }
      return Promise.resolve({ ok: true, value: {} });
    },
  });
  await magicStore.pull();
  const magicSaveRes = await magicStore.saveSettings("09:30", 10, false, "", 14, false);
  check("magicube store: saveSettings forwards showMagicubeInSettings and updates status", magicSaveRes.ok === true && magicSaveCalls.some((c) => c.method === "saveSettings" && c.payload.showMagicubeInSettings === false) && magicStore.getSnapshot().status?.showMagicubeInSettings === false, { magicSaveRes, status: magicStore.getSnapshot().status });

  // 勾选即存：直接触发 checkbox onChange，确认走 store.saveSettings。
  const balanceToggleCalls = [];
  const balanceToggleStore = { ...fakeStore(SNAPSHOT_OK), saveSettings: async (checked) => { balanceToggleCalls.push(checked); return { ok: true }; } };
  const balanceTogglePage = PtsCard({ store: balanceToggleStore, view: "page" });
  const balanceCheckboxes = collectInputs(balanceTogglePage).filter((el) => el.props.type === "checkbox");
  await balanceCheckboxes[0]?.props?.onChange?.({ target: { checked: false } });
  check("balance page: display toggle saves immediately", balanceToggleCalls.length === 1 && balanceToggleCalls[0] === false, balanceToggleCalls);
  const magicToggleCalls = [];
  const magicToggleStore = { ...magicOn, saveSettings: async (...args) => { magicToggleCalls.push(args); return { ok: true }; } };
  const magicTogglePage = MagicubeCard({ store: magicToggleStore, view: "page" });
  const magicCheckboxes = collectInputs(magicTogglePage).filter((el) => el.props.type === "checkbox");
  await magicCheckboxes[magicCheckboxes.length - 1]?.props?.onChange?.({ target: { checked: false } });
  check("magicube page: display toggle saves immediately", magicToggleCalls.length === 1 && magicToggleCalls[0][5] === false, magicToggleCalls);
}
//#endregion

//#region settings.section 动态注销 / 重新注册（双关时侧栏条目完全消失）
{
  const flush = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const makeSettingsHarness = (initialShowBalance, initialShowMagicube) => {
    let balanceConfig = {
      pollMs: 60_000,
      showInModelSelector: true,
      showInPluginRow: true,
      showBalanceInSettings: initialShowBalance,
      showMagicubeInSettings: initialShowMagicube,
    };
    let magicubeStatus = {
      hasCookie: true,
      hasToken: false,
      dailyTime: "09:30",
      likeCount: 10,
      todayDone: false,
      lastRunDate: "",
      lastRun: null,
      running: false,
      openBrowser: false,
      openUrl: "",
      popupNotify: true,
      showMagicubeInSettings: initialShowMagicube,
      showBalanceInSettings: initialShowBalance,
      removedCount: 0,
      unavailableCount: 0,
      errorCount: 0,
      total: 0,
      availableCount: 0,
      missingModels: [],
      probe: { intervalDays: 14, lastProbeDate: "", lastProbe: null, probing: false, missingCount: 0 },
    };
    const rpc = {
      call(channel, method, payload) {
        if (channel === "/dsh-modelscope-pts") {
          if (method === "getConfig") return Promise.resolve({ ok: true, value: { ...balanceConfig } });
          if (method === "fetchBalance") {
            return Promise.resolve({
              ok: true,
              value: { ok: true, available: 265, total: 265, frozen: 0, disabled: false, error: null, stale: false, ts: 1_700_000_000_000 },
            });
          }
          if (method === "getCredentialStatus") return Promise.resolve({ ok: true, value: { hasToken: true, hasCookie: false } });
          if (method === "saveSettings") {
            if (typeof payload?.showBalanceInSettings === "boolean") balanceConfig = { ...balanceConfig, showBalanceInSettings: payload.showBalanceInSettings };
            if (typeof payload?.showMagicubeInSettings === "boolean") balanceConfig = { ...balanceConfig, showMagicubeInSettings: payload.showMagicubeInSettings };
            return Promise.resolve({ ok: true, value: { ...balanceConfig } });
          }
        } else if (channel === "/dsh-modelscope-pts-magicube") {
          if (method === "getStatus") return Promise.resolve({ ok: true, value: { ...magicubeStatus } });
          if (method === "saveSettings") {
            if (typeof payload?.showMagicubeInSettings === "boolean") magicubeStatus = { ...magicubeStatus, showMagicubeInSettings: payload.showMagicubeInSettings };
            if (typeof payload?.showBalanceInSettings === "boolean") magicubeStatus = { ...magicubeStatus, showBalanceInSettings: payload.showBalanceInSettings };
            return Promise.resolve({ ok: true, value: { ...magicubeStatus } });
          }
        }
        return Promise.resolve({ ok: true, value: {} });
      },
    };
    const registrations = [];
    const active = new Set();
    let injectDispose = () => {};
    const ctx = {
      connection: { rpc },
      effect(fn) {
        const cleanup = fn();
        return () => {
          if (typeof cleanup === "function") cleanup();
        };
      },
      slots: {
        inject(slot, cb) {
          const dispose = cb();
          registrations.push({ slot, dispose });
          if (slot === "settings.section") {
            injectDispose = () => {
              if (typeof dispose === "function") dispose();
            };
          }
          return () => {
            if (typeof dispose === "function") dispose();
          };
        },
        register(spec, component) {
          const entry = { spec, component, disposed: false };
          registrations.push(entry);
          active.add(entry);
          return () => {
            if (entry.disposed) return;
            entry.disposed = true;
            active.delete(entry);
          };
        },
      },
    };
    const activeSettings = () => [...active].filter((entry) => entry.spec.name === "settings.section");
    return { ctx, activeSettings, disposeInject: () => injectDispose() };
  };

  // 场景一：初始开启 -> 双关注销 -> 单开恢复 -> 幂等 -> 插件 dispose 清理
  const h = makeSettingsHarness(true, true);
  mod.apply(h.ctx);
  await flush();
  check("settings slot: registered when switches on", h.activeSettings().length === 1, h.activeSettings().length);
  const firstEntry = h.activeSettings()[0];
  const firstInjected = firstEntry.spec.inject();
  const balanceStore = firstInjected.store;
  const magicubeStore = firstInjected.magicubeStore;
  await magicubeStore.saveSettings("09:30", 10, false, "", 14, false);
  check("settings slot: single switch off keeps slot registered", h.activeSettings().length === 1 && h.activeSettings()[0] === firstEntry, h.activeSettings().length);
  await balanceStore.saveSettings(false);
  check("settings slot: both off unregisters slot (sidebar entry gone)", h.activeSettings().length === 0 && firstEntry.disposed === true, { active: h.activeSettings().length, disposed: firstEntry.disposed });
  await magicubeStore.saveSettings("09:30", 10, false, "", 14, true);
  const secondEntry = h.activeSettings()[0];
  check("settings slot: single switch back on re-registers slot", h.activeSettings().length === 1 && secondEntry !== undefined && secondEntry !== firstEntry && secondEntry.disposed === false, { active: h.activeSettings().length });
  await magicubeStore.saveSettings("09:30", 10, false, "", 14, true);
  check("settings slot: repeated sync is idempotent (no duplicate registration)", h.activeSettings().length === 1 && h.activeSettings()[0] === secondEntry, h.activeSettings().length);
  h.disposeInject();
  h.disposeInject();
  check("settings slot: plugin dispose unregisters active slot (idempotent)", h.activeSettings().length === 0 && secondEntry !== undefined && secondEntry.disposed === true, { active: h.activeSettings().length });
  await magicubeStore.saveSettings("09:30", 10, false, "", 14, true);
  check("settings slot: no re-register after plugin dispose", h.activeSettings().length === 0, h.activeSettings().length);

  // 场景二：启动时双关（配置异步到达后注销）
  const h2 = makeSettingsHarness(false, false);
  mod.apply(h2.ctx);
  await flush();
  check("settings slot: boot with both off ends unregistered", h2.activeSettings().length === 0, h2.activeSettings().length);
  h2.disposeInject();
}
//#endregion
//#endregion

//#region ptsBadgeView 派生
{
  const view = mod.ptsBadgeView(SNAPSHOT_OK.data, null);
  check("badgeView: text/title", view.text === "魔粒 265" && view.title.includes("更新于") && view.stale === false, view);
  const staleView = mod.ptsBadgeView({ ...SNAPSHOT_OK.data, stale: true }, null);
  check("badgeView: stale flagged", staleView.stale === true, staleView);
  const errView = mod.ptsBadgeView(null, "未配置凭据");
  check("badgeView: snapshot-level error in title", errView.text === "魔粒 —" && errView.title.includes("未配置凭据"), errView);
}
//#endregion

//#region 每日魔粒互动卡（0.2.0）：summary/page 全分支，永不返回 null
{
  const MAGICUBE_STATUS_BASE = { hasCookie: true, hasToken: false, dailyTime: "09:30", likeCount: 10, todayDone: false, lastRunDate: "", lastRun: null, running: false };
  const summaryPending = MagicubeCard({ store: fakeStore({ loaded: false, error: null, status: null }), view: "summary" });
  check("magicube summary: reading placeholder (never null)", summaryPending !== null && typeof summaryPending === "object" && summaryPending.children[0].includes("正在读取状态"), summaryPending);
  const summaryNoCookie = MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: { ...MAGICUBE_STATUS_BASE, hasCookie: false } }), view: "summary" });
  check("magicube summary: cookie missing guidance", summaryNoCookie.children[0].includes("缺少会话 Cookie"), summaryNoCookie);
  const summaryRunning = MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: { ...MAGICUBE_STATUS_BASE, running: true } }), view: "summary" });
  check("magicube summary: running", summaryRunning.children[0].includes("运行中"), summaryRunning);
  const summaryDone = MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: { ...MAGICUBE_STATUS_BASE, todayDone: true, lastRun: { date: "2026-11-23", ok: true, liked: [{ path: "a", name: "b", stars: 5 }] } } }), view: "summary" });
  check("magicube summary: done with today count", summaryDone.children[0].includes("今日已完成（成功 1）"), summaryDone);
  const summaryPlanned = MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: MAGICUBE_STATUS_BASE }), view: "summary" });
  check("magicube summary: planned time shown", summaryPlanned.children[0].includes("09:30"), summaryPlanned);

  const RUN = {
    date: "2026-11-23",
    ok: false,
    trigger: "schedule",
    wanted: 2,
    likedCount: 1,
    failedCount: 1,
    skippedCount: 0,
    liked: [{ path: "org 1/model 1", name: "Model 1", stars: 100 }],
    failed: [{ path: "org 2/model 2", name: "Model 2", error: "HTTP 500：boom" }],
    interrupted: null,
    error: null,
    startedAt: "s",
    finishedAt: new Date(2026, 10, 23, 9, 31, 0).toISOString(),
  };
  const page = MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: { ...MAGICUBE_STATUS_BASE, lastRun: RUN } }), view: "page" });
  check("magicube page: never null", page !== null && typeof page === "object", page);
  const text = stringifyTree(page);
  check("magicube page: settings form present", text.includes("每日运行时间") && text.includes("每次点赞数量") && text.includes("保存设置"), null);
  check("magicube page: run button present", text.includes("立即运行"), null);
  check("magicube page: credential booleans only", text.includes("会话 Cookie：已配置") && text.includes("访问令牌：未配置"), null);
  check("magicube page: no password inputs (secrets live in the balance card)", (text.match(/"type":"password"/g) ?? []).length === 0, null);
  check("magicube page: last-run detail lines", text.includes("上次运行 2026-11-23") && text.includes("成功（今日累计）1") && text.includes("失败 1") && text.includes("跳过 0"), null);
  check("magicube page: liked detail with stars", text.includes("Model 1（Stars 100）"), null);
  check("magicube page: failed detail with error", text.includes("Model 2（HTTP 500：boom）"), null);
  check("magicube page: rules note incl. no-python", text.includes("无需安装独立的 Python 版"), null);

  const pageNoStatus = MagicubeCard({ store: fakeStore({ loaded: false, error: "RPC 通道不可用", status: null }), view: "page" });
  const errText = stringifyTree(pageNoStatus);
  check("magicube page: status-null branch renders placeholder (never null)", pageNoStatus !== null && errText.includes("状态读取失败：RPC 通道不可用"), errText);
  const pageNoCookie = MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: { ...MAGICUBE_STATUS_BASE, hasCookie: false } }), view: "page" });
  const noCookieText = stringifyTree(pageNoCookie);
  check("magicube page: cookie guidance block", noCookieText.includes("点赞需要完整会话 Cookie") && noCookieText.includes("仅访问令牌无法点赞"), noCookieText);
  const pageInterrupted = MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: { ...MAGICUBE_STATUS_BASE, lastRun: { ...RUN, interrupted: "cookie", failed: [], failedCount: 0, likedCount: 0, liked: [], ok: false, error: "Cookie 已失效（users/info 返回 HTTP 401）" } } }), view: "page" });
  const interruptedText = stringifyTree(pageInterrupted);
  check("magicube page: interrupted note + error line", interruptedText.includes("Cookie 失效中断") && interruptedText.includes("上次错误：Cookie 已失效"), null);
}
//#endregion

//#region 模型可用性探测 + 奖励页打开控件（0.3.0）
{
  const PROBE_STATUS_BASE = { hasCookie: true, hasToken: false, dailyTime: "09:30", likeCount: 10, todayDone: false, lastRunDate: "", lastRun: null, running: false, openBrowser: true, openUrl: "" };
  const PROBE_LAST = {
    date: "2026-11-26",
    ok: true,
    trigger: "schedule",
    startedAt: "s",
    finishedAt: "f",
    error: null,
    note: null,
    total: 3,
    availableCount: 1,
    unavailableCount: 1,
    removedCount: 1,
    errorCount: 0,
    missingModels: ["test-org/Model-Gamma"],
    groups: [
      { category: "文本生成", models: [{ id: "test-org/Model-Alpha", status: "可用", reason: null }, { id: "test-org/Model-Beta", status: "推理不可用", reason: "gated" }] },
      { category: "其他", models: [{ id: "test-org/Model-Gamma", status: "已下架", reason: null }] },
    ],
  };
  const PROBE_STATUS = { ...PROBE_STATUS_BASE, probe: { intervalDays: 14, lastProbeDate: "2026-11-26", lastProbe: PROBE_LAST, probing: false, missingCount: 1 } };
  const probePage = MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: PROBE_STATUS }), view: "page" });
  check("magicube page (0.3.0): never null", probePage !== null && typeof probePage === "object", probePage);
  const probeText = stringifyTree(probePage);
  check("magicube page (0.3.0): probe section + 立即探测 button", probeText.includes("模型可用性探测") && probeText.includes("立即探测"), null);
  check("magicube page (0.3.0): probe summary line", probeText.includes("上次探测 2026-11-26") && probeText.includes("可用 1") && probeText.includes("已下架 1"), null);
  check("magicube page (0.3.0): red removal warning block", probeText.includes("⚠ 1 个已添加模型已下架：test-org/Model-Gamma") && probeText.includes("#dc2626"), null);
  check("magicube page (0.3.0): grouped detail lines", probeText.includes("文本生成：") && probeText.includes("Model-Alpha（可用）") && probeText.includes("Model-Gamma（已下架）"), null);
  check("magicube page (0.3.0): browser checkbox + url input", probeText.includes("打开浏览器领登录奖励") && probeText.includes('"type":"checkbox"') && probeText.includes("打开地址"), null);
  const probeSummary = MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: PROBE_STATUS }), view: "summary" });
  const probeSummaryText = stringifyTree(probeSummary);
  check("magicube summary (0.3.0): red warning appended", probeSummaryText.includes("⚠ 1 个已添加模型已下架：test-org/Model-Gamma") && probeSummaryText.includes("#dc2626"), null);
  const probingStatus = { ...PROBE_STATUS_BASE, probe: { intervalDays: 14, lastProbeDate: "", lastProbe: null, probing: true, missingCount: 0 } };
  const probingPage = MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: probingStatus }), view: "page" });
  const probingText = stringifyTree(probingPage);
  check("magicube page (0.3.0): probing placeholders", probingText.includes("探测运行中…") && probingText.includes("探测中…"), null);
  const noProbeStatus = { ...PROBE_STATUS_BASE, openBrowser: false, probe: { intervalDays: 14, lastProbeDate: "", lastProbe: null, probing: false, missingCount: 0 } };
  const noProbeText = stringifyTree(MagicubeCard({ store: fakeStore({ loaded: true, error: null, status: noProbeStatus }), view: "page" }));
  check("magicube page (0.3.0): no-probe placeholder", noProbeText.includes("尚未探测"), null);
  check("magicube page (0.3.0): no red warning without removals", !noProbeText.includes("⚠"), null);
  check("magicube page (0.3.0): openBrowser off hides url input", !noProbeText.includes("打开地址"), null);
}
{
  // store 端点形状：probeNow 与 saveSettings 的 0.3.0 五参签名。
  const calls = [];
  const rpc = {
    call(channel, method, payload) {
      calls.push({ channel, method, payload });
      return Promise.resolve({ ok: true, value: {} });
    },
  };
  const store = mod.createMagicubeStore(rpc);
  await store.probeNow();
  await store.saveSettings("08:00", 5, true, "https://example.com/p", 7);
  check("store (0.3.0): probeNow hits probeNow endpoint on magicube channel", calls.some((c) => c.channel === "/dsh-modelscope-pts-magicube" && c.method === "probeNow"), calls.map((c) => c.method));
  const save = calls.find((c) => c.method === "saveSettings");
  check("store (0.3.0): saveSettings payload carries openBrowser/openUrl/probeIntervalDays", save !== undefined && save.payload.dailyTime === "08:00" && save.payload.likeCount === 5 && save.payload.openBrowser === true && save.payload.openUrl === "https://example.com/p" && save.payload.probeIntervalDays === 7, save && save.payload);
}
//#endregion

//#region 0.4.0 浮窗触发器（createPopupWatcher：基线静默/双失效/成功/去重/关闭静默）
{
  const mkRun = (over) => Object.assign({ finishedAt: "2026-11-28T01:00:00Z", likedCount: 8, failedCount: 0, skippedCount: 2, ok: true, interrupted: null, bothCredentialsDead: false }, over);
  const snap = (status) => ({ status });
  const pops = [];
  const w = mod.createPopupWatcher(null, (p) => pops.push(p));

  // 首帧带完整 lastRun 也只记基线，不翻旧账
  w.notify(snap({ popupNotify: true, lastRun: mkRun({}), probe: null }));
  check("popup: first snapshot is baseline (no fire)", pops.length === 0, pops);

  // 同 sig 重复推送不重弹
  w.notify(snap({ popupNotify: true, lastRun: mkRun({}), probe: null }));
  check("popup: identical run sig does not refire", pops.length === 0, pops);

  // 运行成功（sig 变化）→ ok 弹
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T09:00:00Z" }), probe: null }));
  check("popup: completed run fires ok tone", pops.length === 1 && pops[0].tone === "ok" && pops[0].title === "每日互动完成", pops);

  // Cookie 中断但 key 仍有效 → 静默（弹与不弹都推进基线）
  pops.length = 0;
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T10:00:00Z", ok: false, interrupted: "cookie", bothCredentialsDead: false }), probe: null }));
  check("popup: cookie-interrupt with live key stays silent", pops.length === 0, pops);

  // 双凭据都失效 → error 弹
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T11:00:00Z", ok: false, interrupted: "cookie", bothCredentialsDead: true }), probe: null }));
  check("popup: both credentials dead fires error", pops.length === 1 && pops[0].tone === "error" && pops[0].title === "凭据全部失效", pops);

  // 非 Cookie 失败 → warn 弹
  pops.length = 0;
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T12:00:00Z", ok: false, interrupted: null, error: "network down" }), probe: null }));
  check("popup: hard failure fires warn", pops.length === 1 && pops[0].tone === "warn" && pops[0].title === "每日互动未按计划完成", pops);

  // popupNotify=false：sig 变化也不弹，但基线照更新（关掉再开不补弹旧结果）
  pops.length = 0;
  w.notify(snap({ popupNotify: false, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: null }));
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: null }));
  check("popup: notify-off suppresses yet advances baseline", pops.length === 0, pops);

  // 探测：无下架无不可用 → 不弹；有下架 → warn 弹（run 静默时走 probe 分支）
  pops.length = 0;
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 0, lastProbe: { removedCount: 0, unavailableCount: 0, errorCount: 0, total: 3, availableCount: 3, missingModels: [] } } }));
  check("popup: clean probe stays silent", pops.length === 0, pops);
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 2, lastProbe: { removedCount: 2, unavailableCount: 0, errorCount: 0, total: 3, availableCount: 1, missingModels: ["a/b1", "c/d2"] } } }));
  check("popup: removals fire probe warn", pops.length === 1 && pops[0].tone === "warn" && pops[0].title.includes("2 个已下架") && pops[0].lines[0] === "a/b1、c/d2", pops);

  // 同日重复探测：完全相同结果不重弹（签名不含 finishedAt/startedAt）
  pops.length = 0;
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 2, lastProbe: { removedCount: 2, unavailableCount: 0, errorCount: 0, total: 3, availableCount: 1, missingModels: ["a/b1", "c/d2"] } } }));
  check("popup: identical probe result does not refire", pops.length === 0, pops);

  // 同日 missingCount 不变，但下架模型名集合变化 → 新签名必弹
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 2, lastProbe: { removedCount: 2, unavailableCount: 0, errorCount: 0, total: 3, availableCount: 1, missingModels: ["a/b1", "e/f3"] } } }));
  check("popup: same count but changed missing set refires", pops.length === 1 && pops[0].lines[0] === "a/b1、e/f3", pops);

  // 同日 missingCount 为 0，但推理不可用数量变化 → 新签名必弹
  pops.length = 0;
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 0, lastProbe: { removedCount: 0, unavailableCount: 1, errorCount: 0, total: 3, availableCount: 2, missingModels: [] } } }));
  check("popup: unavailable count change refires", pops.length === 1 && pops[0].title.includes("1 个推理不可用"), pops);

  // 同日错误摘要变化 → 新签名必弹
  pops.length = 0;
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 0, lastProbe: { removedCount: 0, unavailableCount: 0, errorCount: 2, error: "详情确认失败 2 个", total: 3, availableCount: 1, missingModels: [] } } }));
  check("popup: error summary change refires", pops.length === 1 && pops[0].title === "模型探测有错误" && pops[0].lines[0] === "详情确认失败 2 个", pops);

  // 同日同 unavailableCount，但不可用模型名集合变化 → 新签名必弹
  pops.length = 0;
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 0, lastProbe: { removedCount: 0, unavailableCount: 1, unavailableModels: ["x/y"], errorCount: 0, errorModels: [], total: 3, availableCount: 2, missingModels: [] } } }));
  check("popup: unavailable model set change refires", pops.length === 1 && pops[0].title.includes("1 个推理不可用") && pops[0].lines[0] === "x/y", pops);
  pops.length = 0;
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 0, lastProbe: { removedCount: 0, unavailableCount: 1, unavailableModels: ["x/y"], errorCount: 0, errorModels: [], total: 3, availableCount: 2, missingModels: [] } } }));
  check("popup: identical unavailable set does not refire", pops.length === 0, pops);
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 0, lastProbe: { removedCount: 0, unavailableCount: 1, unavailableModels: ["x/z"], errorCount: 0, errorModels: [], total: 3, availableCount: 2, missingModels: [] } } }));
  check("popup: same unavailable count but changed set refires", pops.length === 1 && pops[0].lines[0] === "x/z", pops);

  // 同日同 errorCount，但错误模型集合变化 → 新签名必弹
  pops.length = 0;
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 0, lastProbe: { removedCount: 0, unavailableCount: 0, errorCount: 2, errorModels: ["a/b"], error: "", total: 3, availableCount: 1, missingModels: [] } } }));
  check("popup: error model set change refires", pops.length === 1 && pops[0].title === "模型探测有错误", pops);
  pops.length = 0;
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 0, lastProbe: { removedCount: 0, unavailableCount: 0, errorCount: 2, errorModels: ["a/b"], error: "", total: 3, availableCount: 1, missingModels: [] } } }));
  check("popup: identical error set does not refire", pops.length === 0, pops);
  w.notify(snap({ popupNotify: true, lastRun: mkRun({ finishedAt: "2026-11-28T13:00:00Z" }), probe: { lastProbeDate: "2026-11-28", missingCount: 0, lastProbe: { removedCount: 0, unavailableCount: 0, errorCount: 2, errorModels: ["c/d"], error: "", total: 3, availableCount: 1, missingModels: [] } } }));
  check("popup: same error count but changed set refires", pops.length === 1 && pops[0].title === "模型探测有错误", pops);
}
//#endregion

console.log("");
if (failures.length > 0) {
  console.log("SMOKE FAILED:", failures.length, "checks failed");
  process.exitCode = 1;
} else {
  console.log("CLIENT SMOKE PASSED: all checks green");
}
