export class ApiError extends Error {
  constructor(error) {
    super(`${error?.code ?? "error"}: ${error?.message ?? JSON.stringify(error)}`);
    this.name = "ApiError";
    this.code = error?.code;
    this.details = error?.details;
    this.status = error?.status;
  }
}

// Cover the response body as well as fetch(). Some adapters (and a shared
// authentication promise) don't observe the caller's signal themselves.
export async function withDeadline(timeoutMs, signals, run) {
  const timeout = new AbortController();
  const signal = AbortSignal.any([timeout.signal, ...signals.filter(Boolean)]);
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  let onAbort;
  try {
    signal.throwIfAborted();
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([run(signal), aborted]);
  } catch (error) {
    if (timeout.signal.aborted) throw new ApiError({ code: "timeout", message: `请求超时（${timeoutMs} 毫秒）` });
    if (signal.aborted) throw new ApiError({ code: "cancelled", message: "已取消请求" });
    if (error instanceof ApiError) throw error;
    if (error instanceof SyntaxError) throw new ApiError({ code: "protocol", message: "Host 响应格式错误" });
    // A fetch exception may contain the launch URL and its token.
    throw new ApiError({ code: "transport", message: "无法连接 Host 或响应中断" });
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function discardBody(response) {
  // Never wait for an error page or redirect to finish streaming.
  void response.body?.cancel().catch(() => {});
}
