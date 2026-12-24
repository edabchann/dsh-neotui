/**
 * Explicit Host-side execution for a local session migration plan.
 *
 * This module deliberately does not import or construct Api.  Callers must
 * inject an already configured adapter, and must opt out of the default
 * dry-run mode with an explicit confirmation and target.  That separation is
 * what keeps importing a local export from silently connecting to a Host.
 */

const SAFE_TEXT = /^[^\u0000-\u001f\u007f]{1,256}$/u;

function fail(message, code = "migration-invalid") {
  const error = new Error(message);
  error.code = code;
  return error;
}

function targetOf(plan) {
  const target = plan?.target;
  if (!target || typeof target !== "object") throw fail("迁移计划缺少明确目标");
  const sessionId = target.sessionId;
  const title = target.title;
  if (typeof sessionId !== "string" || !SAFE_TEXT.test(sessionId)) {
    throw fail("迁移计划缺少安全的目标会话 ID");
  }
  if (typeof title !== "string" || !SAFE_TEXT.test(title)) {
    throw fail("迁移计划缺少安全的目标会话标题");
  }
  return { sessionId, title };
}

function eventsOf(plan) {
  if (plan?.kind !== "dsh-session-migration" || plan?.version !== 1 || !Array.isArray(plan.events)) {
    throw fail("无效的会话迁移计划");
  }
  const source = plan.source;
  if (!source || typeof source !== "object") throw fail("迁移计划缺少源预检信息");
  const sequence = source.sequence;
  if (!sequence || sequence.contiguous !== true || sequence.ordered !== true) {
    throw fail("迁移计划序列存在缺口或乱序，已拒绝执行", "migration-sequence");
  }
  // A plan without the preflight conflict list is not trusted.  Older or
  // hand-written plans cannot prove that duplicate/gap/session conflicts were
  // checked, so they fail closed instead of silently becoming writes.
  if (!Array.isArray(source.conflicts)) {
    throw fail("迁移计划缺少冲突预检证据，已拒绝执行", "migration-conflict");
  }
  if (source.conflicts.length > 0) {
    throw fail("迁移计划包含冲突，已拒绝执行", "migration-conflict");
  }

  const seen = new Set();
  let previous = null;
  for (const event of plan.events) {
    if (!event || typeof event !== "object" || !Number.isSafeInteger(event.seq) || event.seq < 0 || typeof event.type !== "string" || !event.type) {
      throw fail("迁移计划包含无效事件", "migration-event");
    }
    if (seen.has(event.seq)) throw fail(`事件序号 ${event.seq} 重复，已拒绝执行`, "migration-duplicate");
    if (previous != null && event.seq !== previous + 1) {
      throw fail(`事件序号从 ${previous} 到 ${event.seq} 存在缺口或乱序`, "migration-sequence");
    }
    seen.add(event.seq);
    previous = event.seq;
  }
  return plan.events;
}

function userContent(event) {
  const data = event?.data;
  const content = data?.content ?? data?.message?.content;
  if (Array.isArray(content) && content.length > 0) return structuredClone(content);
  if (typeof content === "string" && content.length > 0) return [{ type: "text", text: content }];
  throw fail(`用户事件 ${event.seq} 缺少可发送内容`, "migration-event");
}

function classify(events) {
  const skipped = events.filter(event => event.type !== "user/message").map(event => ({ seq: event.seq, type: event.type }));
  return {
    skipped,
    skippedTypes: [...new Set(skipped.map(event => event.type))],
    promptCount: events.length - skipped.length,
  };
}

function adapterSupported(api) {
  if (!api || typeof api.call !== "function" || !api.methods || typeof api.methods !== "object") return false;
  const create = api.methods["session.create"];
  const prompt = api.methods["session.prompt"];
  return create?.wire === "session/create" && prompt?.wire === "session/prompt";
}

function partialResult(target, details, dryRun) {
  return {
    ok: true,
    dryRun,
    executed: !dryRun,
    target,
    created: false,
    prompted: 0,
    promptCount: details.promptCount,
    skipped: details.skipped,
    skippedTypes: details.skippedTypes,
  };
}

/**
 * Validate a plan and, unless dryRun is true, create exactly one Host session
 * and replay user messages in source order.  A failed RPC is never retried by
 * this runner and terminates the replay before the next write.
 */
export async function executeSessionMigration(plan, options = {}) {
  const target = targetOf(plan);
  const events = eventsOf(plan);
  const details = classify(events);
  // Validate every replayable payload before the first Host write.  This keeps
  // malformed user records from creating a target and then failing halfway
  // through the migration.
  const promptContent = new Map(events.filter(event => event.type === "user/message")
    .map(event => [event.seq, userContent(event)]));
  const dryRun = options.dryRun !== false;
  const result = partialResult(target, details, dryRun);

  if (dryRun) return result;
  if (options.confirmed !== true) throw fail("必须显式确认迁移后才能写入 Host", "migration-confirmation");
  if (options.targetSessionId !== target.sessionId) throw fail("必须明确指定与计划一致的目标会话 ID", "migration-target");
  if (typeof options.title !== "string" || !SAFE_TEXT.test(options.title)) throw fail("必须明确指定安全的目标会话标题", "migration-target");
  if (options.title !== target.title) throw fail("目标会话标题与迁移计划不一致", "migration-target");
  if (!adapterSupported(options.api)) throw fail("Host 未提供明确适配的 session/create 与 session/prompt", "migration-adapter");

  let created;
  try {
    // Do not add retry logic here: one create call is the only safe write
    // before replay, and an uncertain result must not mint a second session.
    created = await options.api.call("session.create", {
      sessionId: target.sessionId,
      title: target.title,
    });
  } catch (cause) {
    const error = fail(`创建迁移目标失败：${cause?.message ?? cause}`, "migration-create");
    error.cause = cause;
    error.result = result;
    throw error;
  }
  if (created?.sessionId !== target.sessionId) {
    const error = fail("Host 返回的会话 ID 与明确目标不一致，已停止迁移", "migration-create");
    error.result = result;
    throw error;
  }
  result.created = true;

  for (const event of events) {
    if (event.type !== "user/message") continue;
    try {
      await options.api.call("session.prompt", {
        sessionId: target.sessionId,
        mode: "queue",
        content: promptContent.get(event.seq),
      });
      result.prompted++;
    } catch (cause) {
      const error = fail(`回放事件 ${event.seq} 失败，已停止且不会重试：${cause?.message ?? cause}`, "migration-prompt");
      error.cause = cause;
      error.result = { ...result, failedSeq: event.seq };
      throw error;
    }
  }
  return result;
}

/** Alias with a verb matching command-layer callers. */
export const runSessionMigration = executeSessionMigration;
