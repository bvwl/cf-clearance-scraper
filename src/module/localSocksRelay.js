// 本地 HTTP→SOCKS5 中继：给只能使用 http://host:port 形式的 Chrome 浏览器上下文提供
// 带账号密码的 socks5/socks5h 上游代理（例如 novproxy）。
// 每个 /turnstile 请求启动一个临时中继（127.0.0.1:随机端口），用完即关。
const http = require("http");
const net = require("net");

function parseProxyUrl(proxyUrl) {
  let parsed;
  try {
    parsed = new URL(proxyUrl);
  } catch (e) {
    throw new Error(`proxyUrl 格式不对: ${proxyUrl}`);
  }
  const scheme = parsed.protocol.replace(":", "").toLowerCase();
  if (!["socks5", "socks5h"].includes(scheme)) {
    throw new Error("proxyUrl 只支持 socks5:// 或 socks5h://");
  }
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 1080),
    username: decodeURIComponent(parsed.username || ""),
    password: decodeURIComponent(parsed.password || ""),
  };
}

// 通过 upstream socks5 建立到 targetHost:targetPort 的连接，返回 { socket, rest }
function connectViaSocks5(upstream, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: upstream.host, port: upstream.port });
    let stage = "method"; // method → auth → connect
    let buffer = Buffer.alloc(0);
    let done = false;

    const fail = (err) => {
      if (done) return;
      done = true;
      socket.destroy();
      reject(err);
    };
    socket.setTimeout(20000, () => fail(new Error("socks5: 连接超时")));
    socket.on("error", fail);
    socket.on("connect", () => {
      if (upstream.username) {
        socket.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
      } else {
        socket.write(Buffer.from([0x05, 0x01, 0x00]));
      }
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);

      if (stage === "method") {
        if (buffer.length < 2) return;
        if (buffer[0] !== 0x05) return fail(new Error("socks5: 协议版本错误"));
        const method = buffer[1];
        buffer = buffer.subarray(2);
        if (method === 0x00) {
          stage = "connect";
          sendConnect();
        } else if (method === 0x02) {
          if (!upstream.username) return fail(new Error("socks5: 需要账号密码"));
          const user = Buffer.from(upstream.username);
          const pass = Buffer.from(upstream.password);
          socket.write(Buffer.concat([
            Buffer.from([0x01, user.length]), user,
            Buffer.from([pass.length]), pass,
          ]));
          stage = "auth";
        } else {
          return fail(new Error("socks5: 不支持的认证方式"));
        }
        return;
      }

      if (stage === "auth") {
        if (buffer.length < 2) return;
        if (buffer[1] !== 0x00) return fail(new Error("socks5: 账号密码认证失败"));
        buffer = buffer.subarray(2);
        stage = "connect";
        sendConnect();
        return;
      }

      if (stage === "connect") {
        if (buffer.length < 4) return;
        if (buffer[1] !== 0x00) return fail(new Error(`socks5: CONNECT 失败(${buffer[1]})`));
        const atyp = buffer[3];
        let addrLen;
        if (atyp === 0x01) addrLen = 4;
        else if (atyp === 0x03) {
          if (buffer.length < 5) return;
          addrLen = 1 + buffer[4];
        } else if (atyp === 0x04) addrLen = 16;
        else return fail(new Error("socks5: 地址类型错误"));
        const total = 4 + addrLen + 2;
        if (buffer.length < total) return;
        const rest = Buffer.from(buffer.subarray(total));
        done = true;
        socket.removeAllListeners("data");
        socket.setTimeout(0);
        resolve({ socket, rest });
      }
    });

    function sendConnect() {
      const hostBuf = Buffer.from(targetHost);
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(targetPort);
      // ATYP=0x03 域名：由代理解析 DNS（socks5h 行为）
      socket.write(Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf,
      ]));
    }
  });
}

// 启动本地 HTTP 中继，返回 { url, port, close() }
function startSocksRelay(proxyUrl) {
  const upstream = parseProxyUrl(proxyUrl);
  const activeSockets = new Set();

  const server = http.createServer((req, res) => {
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("only CONNECT is supported");
  });

  server.on("connect", async (req, clientSocket, head) => {
    const target = String(req.url || "");
    const idx = target.lastIndexOf(":");
    const host = target.slice(0, idx).replace(/^\[|\]$/g, "");
    const port = Number(target.slice(idx + 1)) || 443;
    activeSockets.add(clientSocket);
    clientSocket.on("error", () => {});
    clientSocket.on("close", () => activeSockets.delete(clientSocket));
    try {
      const { socket: upstreamSocket, rest } = await connectViaSocks5(upstream, host, port);
      activeSockets.add(upstreamSocket);
      upstreamSocket.on("error", () => { clientSocket.destroy(); });
      upstreamSocket.on("close", () => activeSockets.delete(upstreamSocket));
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) upstreamSocket.write(head);
      if (rest && rest.length) clientSocket.write(rest);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    } catch (e) {
      try { clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); } catch (err) { /* ignore */ }
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        close: () => new Promise((done) => {
          for (const socket of activeSockets) {
            try { socket.destroy(); } catch (e) { /* ignore */ }
          }
          activeSockets.clear();
          server.close(() => done());
        }),
      });
    });
  });
}

module.exports = { startSocksRelay, parseProxyUrl, connectViaSocks5 };
