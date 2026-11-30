/* 跨标签页共享唯一一条 /api/events(SSE) 看板连接。
 *
 * 浏览器对同一 origin 的 HTTP/1.1 并发连接上限是 6 条；如果每个标签页都
 * 自己 new EventSource("/api/events")，开几个标签就会把连接池占满，后续
 * 的普通请求只能排队，直到 15s 超时——页面表现为一直 loading。
 *
 * SharedWorker 在每个浏览器 profile 里只运行一份，所有标签页通过 MessagePort
 * 订阅同一条流，所以看板连接数恒为 1，与标签页数量无关。页面隐藏/显示不影响
 * 这条连接，后台标签仍能更新标题角标；页面关闭时通知 worker 回收端口，SPA
 * 退订到 0（端口仍在）时发 pause 暂停连接，重新订阅时用 hello 恢复。
 *
 * 浏览器在收到非 200 响应（例如部署重启期间反代返回 502）后会放弃自动重连，
 * 所以这里检测到 CLOSED 后按指数退避重建；页面发来 retry（手动重连或网络
 * 恢复）时立即重建。
 */
const ports = new Set();
/* 已订阅（发过 hello 且未 pause）的端口。SPA 从看板页切到详情页只会退订、
   不会 pagehide，端口仍然存在；只有活跃端口为 0 时才能彻底停掉连接和退避。 */
const activePorts = new Set();
let source = null;
let sourceStatus = "idle";
let retryTimer = null;
let retryAttempt = 0;

/* 必须与 web/src/board-stream.ts 的 retryDelayMs 保持一致：1s、2s、4s……
   上限 30s，再乘 50%~100% 的抖动，避免多个浏览器实例同时重连打满刚恢复的
   服务。两边是独立文件，改一处必须同步改另一处；board-worker.test.ts 会
   比对该函数与 board-stream.ts 的结果。 */
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30000;

function retryDelayMs(attempt) {
  const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, Math.max(0, attempt - 1)));
  return Math.round(base * (0.5 + Math.random() * 0.5));
}

function post(port, message) {
  try {
    port.postMessage(message);
  } catch {
    /* 端口已随页面关闭，忽略。 */
  }
}

function broadcast(message) {
  for (const port of ports) post(port, message);
}

function clearRetryTimer() {
  if (retryTimer === null) return;
  clearTimeout(retryTimer);
  retryTimer = null;
}

function closeSource() {
  clearRetryTimer();
  if (!source) return;
  source.close();
  source = null;
}

function scheduleReconnect() {
  /* 没有活跃订阅者时不用重连；等 hello/resume 再建。 */
  if (retryTimer !== null || activePorts.size === 0) return;
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    ensureSource();
  }, retryDelayMs(retryAttempt));
}

function ensureSource() {
  /* 端口可能还开着但全部 pause（例如 SPA 切到详情页）；此时不要为没人
     接收的事件重建 SSE。 */
  if (source || activePorts.size === 0) return;
  clearRetryTimer();
  sourceStatus = "connecting";
  broadcast({ type: "status", status: sourceStatus });
  const eventSource = new EventSource("/api/events");
  source = eventSource;
  eventSource.addEventListener("open", () => {
    if (source !== eventSource) return;
    retryAttempt = 0;
    clearRetryTimer();
    sourceStatus = "live";
    broadcast({ type: "status", status: sourceStatus });
  });
  eventSource.addEventListener("error", () => {
    if (source !== eventSource) return;
    sourceStatus = "error";
    broadcast({ type: "status", status: sourceStatus });
    /* readyState CLOSED 表示浏览器不会再自动重连（非 200 响应会这样），
       需要自己按退避重建。CONNECTING 时浏览器仍在重试，不插手。 */
    if (eventSource.readyState === EventSource.CLOSED) {
      eventSource.close();
      source = null;
      scheduleReconnect();
    }
  });
  eventSource.addEventListener("session", (event) => {
    if (source !== eventSource) return;
    broadcast({ type: "event", data: event.data });
  });
}

self.onconnect = (connectEvent) => {
  const port = connectEvent.ports[0];
  ports.add(port);
  port.onmessage = (messageEvent) => {
    const message = messageEvent.data || {};
    if (message.type === "close") {
      ports.delete(port);
      activePorts.delete(port);
      try {
        port.close();
      } catch {
        /* 已关闭。 */
      }
      if (activePorts.size === 0) {
        closeSource();
        sourceStatus = "idle";
        retryAttempt = 0;
      }
      return;
    }
    if (message.type === "pause") {
      /* 页面退订到 0 只是暂停，端口还在（SPA 路由切换）；停止重连，
         等下一次 hello/resume 再恢复。 */
      activePorts.delete(port);
      if (activePorts.size === 0) {
        closeSource();
        sourceStatus = "idle";
        retryAttempt = 0;
      }
      return;
    }
    if (message.type === "retry") {
      if (!activePorts.has(port)) return;
      /* 页面切回前台/网络恢复时会催重试。OPEN 的健康连接不能切断；
         CONNECTING 时浏览器自己在重试，同样不插手（与单标签/详情流一致）。 */
      if (source && (source.readyState === EventSource.OPEN || source.readyState === EventSource.CONNECTING)) {
        return;
      }
      closeSource();
      retryAttempt = 0;
      ensureSource();
      return;
    }
    /* hello/resume：新标签页接入或重新订阅。只把当前状态回给这个订阅者
       （带 helloId），已经 live 时它立刻做一次整表同步，补上接入前错过的
       事件；不要让其它标签页跟着重新拉数据。ensureSource 也会取消等待中
       的退避，订阅恢复时立即尝试建连。 */
    activePorts.add(port);
    ensureSource();
    post(port, { type: "status", status: sourceStatus, helloId: message.helloId });
  };
  /* 不在端口连接时建流：页面 add() 时才发 hello；避免只打开端口的页面
     （例如刚创建就被取消的订阅）占住连接。 */
};
