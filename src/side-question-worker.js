// One request per fork. Credentials from disk never enter the parent process.
import { readFile } from "node:fs/promises";
import { callDeepSeek, parseCredentials, SideQuestionError } from "./side-question-direct.js";

process.once("disconnect", () => process.exit());
process.once("message", async ({ apiKey, apiKeyEnv, credentialsFile, baseURL, model, messages }) => {
  try {
    if (credentialsFile) {
      const keys = parseCredentials(await readFile(credentialsFile, "utf8"));
      apiKey = Object.hasOwn(keys, apiKeyEnv) ? keys[apiKeyEnv] : undefined;
    }
    await callDeepSeek(apiKey, messages, {
      baseURL, model, onDelta: delta => process.send({ delta }),
    });
    process.send({ done: true });
  } catch (e) {
    process.send({ err: e instanceof SideQuestionError ? e.message : "读取侧问凭据或请求模型失败" });
  }
});
