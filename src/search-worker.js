// Only user-supplied regular expressions run here. A slow expression can be
// interrupted without blocking terminal input or the application's live mux.
import { parentPort, workerData } from "node:worker_threads";
import { matchPage } from "./search-match.js";

parentPort.postMessage(matchPage(workerData.records, workerData.filter, workerData.limit));
