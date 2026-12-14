/**
 * dsh-modelscope-pts — RPC 通道机制。
 *
 * 从 lib/index.js 原样迁出（2026-11-22-004，函数体逐字未动），供同一 bundle 里的
 * 两个组件共用：余额组件（lib/index.js）与每日魔粒互动组件（lib/magicube.js）
 * 各挂一条独立通道，但信封契约、信任判定与限长逻辑只有这一份。
 *
 * 契约（照抄 dsh-amd-model-load 的 mountRpcChannel，其源自 dsh-pause）：
 *   请求  POST <channel>/<method>  content-type: application/json
 *         {type:"client-request", rpcId, method, payload}
 *   响应  {type:"server-response", rpcId, result:{ok:true,value}|{ok:false,error:{...}}}
 *   信任  0.3.0+ 由 WebServer 完成准入并把 Peer 传给 handler；0.2.x 回退 requestRejection
 *   method 必须等于路径末段，否则回 gateway/bad-request
 *
 * @module dsh-modelscope-pts/rpc
 */

//#region rpc channel（形状照抄 dsh-amd-model-load 的 mountRpcChannel / serve / reply）
/** 端点路径段的合法字符集，与官方 ENDPOINT_SEGMENT_PATTERN 一致。 */
const SEGMENT = /^[A-Za-z0-9_$.-]+$/
/** 唯一接受的 content-type，与官方信封契约一致。 */
const JSON_MIME = 'application/json'

/** 请求体超限的标记错误，由 serve 决定如何回写与断开。 */
export class PayloadTooLargeError extends Error {}

/**
 * 挂载 RPC 通道。webServer 或 connection 缺席时不挂载，插件其余功能不受影响。
 *
 * @param ctx - 插件上下文。
 * @param channel - 绝对通道前缀。
 * @param handler - `(endpoint, payload) => Promise<result>`，result 已是 `{ok,...}` 信封。
 * @param maxBodyBytes - 请求体上限。
 * @param knownEndpoints - 可选：本通道拥有的端点名；未知端点直接 404。
 */
export function mountRpcChannel(ctx, channel, handler, maxBodyBytes, knownEndpoints) {
  // 必须延迟注册：组合期 webServer 还没起，ctx.get 会拿到 undefined，
  // 而 register 一个 undefined 不会报错，路由就此静默消失。
  ctx.inject(['connection', 'webServer'], (scope) => {
    scope.effect(
      () =>
        scope.webServer.register({
          kind: 'prefix',
          path: channel,
          // DSH 0.3.0+ 在进入 handler 前完成准入，并把 Peer 作为第三参传入；
          // 这里必须声明 required（默认值），让宿主做认证。若声明 anonymous，
          // 宿主会跳过认证且不传 Peer，通道将失去鉴权。
          auth: 'required',
          handler: (req, res, peer) => serve(scope.connection, channel, handler, maxBodyBytes, req, res, peer, knownEndpoints),
        }),
      `${channel}: rpc channel`,
    )
  })
}

/**
 * 处理一次 HTTP 请求：信任判定、端点解析、信封校验、结果回写。
 *
 * @param connection - connection 服务，用其信任判定。
 * @param channel - 本通道前缀。
 * @param handler - 端点处理器。
 * @param maxBodyBytes - 请求体上限。
 * @param req - node 请求。
 * @param res - node 响应。
 * @param peer - 0.3.0+ WebServer 已准入的 Peer；旧宿主为 undefined。
 * @param knownEndpoints - 可选：本通道拥有的端点名；未知端点直接 404。
 */
export async function serve(connection, channel, handler, maxBodyBytes, req, res, peer, knownEndpoints) {
  // 0.3.0+：WebServer 已完成 Host/Origin 与凭据准入，并把 Peer 传进来。
  // 绝不能在 handler 内再次调用 connection.admit：插件 scope 没有注入
  // connection.authentication，admit 内部的 this.authentication 会抛
  // "cannot get property \"connection.authentication\" without inject"，
  // 被 WebServer 兜底成 HTTP 400（0.4.1 的事故根因）。
  if (peer === undefined) {
    // 0.2.x 旧宿主：路由公开、没有 Peer，沿用旧的 requestRejection 准入。
    const rejection = await legacyRejection(connection, req)
    if (rejection !== undefined) {
      res.writeHead(rejection, { 'cache-control': 'no-store' })
      res.end(rejection === 401 ? 'unauthorized' : rejection === 503 ? 'authentication unavailable' : 'forbidden')
      return
    }
  }
  if (req.method !== 'POST') return missing(res)

  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  const prefix = `${channel}/`
  if (!pathname.startsWith(prefix)) return missing(res)
  const endpoint = pathname.slice(prefix.length)
  if (!endpoint.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && SEGMENT.test(part))) {
    return missing(res)
  }
  if (Array.isArray(knownEndpoints) && !knownEndpoints.includes(endpoint)) return missing(res)

  if (!isJsonContentType(req)) {
    res.writeHead(415)
    res.end('unsupported media type')
    return
  }

  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBodyBytes) return tooLarge(req, res)

  let raw
  try {
    raw = await readBody(req, maxBodyBytes)
  } catch (error) {
    if (error instanceof PayloadTooLargeError) return tooLarge(req, res)
    res.writeHead(400)
    res.end('body read failed')
    return
  }

  let message
  try {
    message = JSON.parse(raw)
  } catch {
    res.writeHead(400)
    res.end('body is not JSON')
    return
  }

  const rpcId = typeof message.rpcId === 'string' ? message.rpcId : 'invalid-request'
  if (message.type !== 'client-request' || typeof message.method !== 'string') {
    return reply(res, rpcId, {
      ok: false,
      error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: {} },
    })
  }
  if (message.method !== endpoint) {
    return reply(res, rpcId, {
      ok: false,
      error: {
        code: 'gateway/bad-request',
        message: `method ${JSON.stringify(message.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
        details: {},
      },
    })
  }

  const controller = new AbortController()
  const onClose = () => {
    controller.abort(new Error('client disconnected'))
  }
  res.on('close', onClose)

  let result
  try {
    result = await handler(endpoint, message.payload, controller.signal)
  } catch (error) {
    result = {
      ok: false,
      error: { code: 'internal', message: error instanceof Error ? error.message : String(error), details: {} },
    }
  } finally {
    res.off('close', onClose)
  }
  reply(res, rpcId, result)
}

/**
 * 0.2.x 旧宿主的准入回退。0.3.0 起 WebServer 自己完成准入并传 Peer，本函数
 * 只在没有 Peer（旧宿主）时使用；新宿主的 connection 已无 requestRejection，
 * 因此返回 503 而不是去调用已删除的 API。
 *
 * @param connection - connection 服务。
 * @param req - node 请求。
 */
export async function legacyRejection(connection, req) {
  if (typeof connection?.requestRejection !== 'function') return 503
  try {
    const rejection = await connection.requestRejection(req)
    if (rejection === undefined) return undefined
    return rejection === 401 || rejection === 403 || rejection === 503 ? rejection : 503
  } catch {
    // 旧 API 抛错或返回未知值时统一按认证不可用处理，绝不让异常冒到
    // WebServer 的兜底 catch 再次变成 HTTP 400。
    return 503
  }
}

/** 路径不匹配或方法不符时统一 404，与官方未认领端点一致。 */
export function missing(res) {
  res.writeHead(404)
  res.end('not found')
}

/** 回写一个 server-response 信封；凭据状态与写结果禁止缓存。 */
export function reply(res, rpcId, result) {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ type: 'server-response', rpcId, result }))
}

/** 先回 413 再关闭连接；未读完的请求体不继续消费。 */
export function tooLarge(req, res) {
  res.writeHead(413, { connection: 'close' })
  res.end('payload too large')
  req.destroy()
}

/** content-type 必须声明为 application/json，charset 等参数可忽略。 */
export function isJsonContentType(req) {
  const header = req.headers['content-type']
  if (typeof header !== 'string') return false
  const mime = header.split(';', 1)[0]
  return mime !== undefined && mime.trim().toLowerCase() === JSON_MIME
}

/** 读取并限长请求体，超限抛 PayloadTooLargeError，由调用方回写 413。 */
export async function readBody(req, maxBodyBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    size += buffer.length
    if (size > maxBodyBytes) throw new PayloadTooLargeError('rpc channel: request body exceeds limit')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}
//#endregion
