// 带路页：把 magpie 的框架导航到本插件的页面服务。
// 插件页面的 CSP 是 connect-src 'none'，不能先探测服务，只能直接跳转。
(async () => {
  const DEFAULT_PORT = 3498;
  const words = {
    zh: {
      title: "供应商体检",
      connecting: "正在连接本地体检服务…",
      stopped: (port) => `本地体检服务没有应答（127.0.0.1:${port}）。如果页面一直空白，请把下面的地址复制到本机浏览器打开：`,
      remote: (port) => `服务只在运行 magpie 的那台机器上监听 127.0.0.1:${port}，请在本机打开或做端口转发。`,
      retry: "重试",
    },
    en: {
      title: "Provider Health",
      connecting: "Connecting to the local health service...",
      stopped: (port) => `The local health service is not answering (127.0.0.1:${port}). If the page stays blank, open this address in a browser on this computer:`,
      remote: (port) => `The service listens on 127.0.0.1:${port} on the machine running magpie. Open the page there, or forward that port.`,
      retry: "Retry",
    },
  };

  const said = document.getElementById("said");
  const retry = document.getElementById("retry");
  const address = document.getElementById("address");

  let port = DEFAULT_PORT;
  let theme = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  let lang = String(navigator.language || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";
  let service = "";

  function applyLang() {
    const text = words[lang];
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = text.title;
    document.getElementById("title").textContent = text.title;
    said.textContent = text.connecting;
    retry.textContent = text.retry;
  }

  try {
    const current = await window.magpie?.ready;
    if (current) {
      theme = current.dark ? "dark" : "light";
      lang = String(current.lang || lang).toLowerCase().startsWith("zh") ? "zh" : "en";
    }
  } catch {
    // 没有桥接时页面照样能用。
  }

  try {
    const options = await window.magpie?.options?.get?.();
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value;
  } catch {
    // 用声明的默认端口。
  }

  try {
    const value = window.magpie?.service;
    if (typeof value === "string" && /^https?:\/\//.test(value)) service = value;
  } catch {
    // 桌面窗口直接导航到回环地址。
  }

  applyLang();

  const query = new URLSearchParams();
  query.set("theme", theme);
  query.set("lang", lang);
  query.set("embedded", "1");
  // 每次打开换一个地址，浏览器不会拿缓存里的旧页面。
  query.set("_", String(Date.now()));

  const go = (base) => location.replace(base + (base.includes("?") ? "&" : "?") + query.toString());

  retry.hidden = false;
  retry.addEventListener("click", () => location.reload());

  let base = service;
  if (!base) {
    const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    const local = !host || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
    if (!local) {
      said.textContent = words[lang].remote(port);
      return;
    }
    base = "http://127.0.0.1:" + port + "/";
    // 服务没起来时跳转过去只会看到空白：几秒后把原因和地址写回这一页。
    setTimeout(() => {
      said.textContent = words[lang].stopped(port);
      address.value = base;
      address.hidden = false;
      address.onclick = () => address.select();
    }, 5000);
  }

  go(base);
})();
