// Only messages from this class may be rendered. Never relay provider error
// bodies, fetch errors, file paths, credential values or traces to the TUI.
export class SideQuestionError extends Error {}

/** Flat KEY=value / KEY: value files only. No interpolation or shell. */
export function parseCredentials(text) {
  const out = {};
  for (const line of String(text).split("\n")) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.*?)\s*$/.exec(line);
    if (m && m[1] !== "__proto__") out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

export function endpoint(baseURL) {
  const url = typeof baseURL === "string" && URL.canParse(baseURL) ? new URL(baseURL) : null;
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw new SideQuestionError("请设置 btw.baseURL（HTTPS 或本机 HTTP，不含凭据、参数或片段）");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}/chat/completions`;
}

// OpenAI Chat Completions SSE. A UTF-8 codepoint, line, or event may span
// arbitrary network chunks. Ignore comments, reasoning, usage and tool calls.
async function readEvents(body, emit) {
  let pending = "", data = [], finished = false, size = 0;
  const decoder = new TextDecoder();
  for await (const bytes of body) {
    size += bytes.byteLength;
    if (size > 8 * 1024 * 1024) throw new SideQuestionError("侧问响应过长");
    const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
    pending = lines.pop();
    for (const raw of lines) {
      const line = raw.replace(/\r$/, "");
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      if (line || !data.length) continue;
      const value = data.join("\n");
      data = [];
      if (value.trim() === "[DONE]") return;
      const frame = JSON.parse(value);
      if (frame.error) throw new SideQuestionError("模型服务返回错误");
      const choice = frame.choices?.[0];
      if (choice?.finish_reason) finished = true;
      if (typeof choice?.delta?.content === "string") emit(choice.delta.content);
    }
  }
  if (!finished) throw new SideQuestionError("模型响应中断");
}

/** Compatibility API. /btw itself always supplies an explicit endpoint and
 * model. Supplying onDelta requests streaming, with a JSON-only fallback. */
export async function callDeepSeek(apiKey, messages, {
  baseUrl = "https://api.deepseek.com", baseURL = baseUrl, model = "deepseek-chat",
  fetchImpl = fetch, signal, onDelta,
} = {}) {
  if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey)) throw new SideQuestionError("侧问密钥缺失或格式无效");
  let answer = "";
  const emit = text => {
    if (!text) return;
    if (answer.length + text.length > 131072) throw new SideQuestionError("侧问响应过长");
    answer += text;
    onDelta?.(text);
  };
  try {
    const res = await fetchImpl(endpoint(baseURL), {
      method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages, stream: !!onDelta, max_tokens: 2048 }),
    });
    if (!res.ok) throw new SideQuestionError(Number.isInteger(res.status) ? `API 响应 ${res.status}` : "API 调用失败");
    if (onDelta && res.body && !res.headers?.get("content-type")?.includes("application/json")) {
      await readEvents(res.body, emit);
    } else {
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      if (typeof text === "string") emit(text);
    }
  } catch (e) {
    if (e instanceof SideQuestionError) throw e;
    throw new SideQuestionError(signal?.aborted ? "侧问已取消" : "模型连接或响应解析失败");
  }
  if (!answer.trim()) throw new SideQuestionError("模型未返回内容");
  return answer.trim();
}
