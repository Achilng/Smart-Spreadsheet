import { emitTo, listen } from "@tauri-apps/api/event";
import { Window } from "@tauri-apps/api/window";
import { useHistory } from "../history";
import { useTasks } from "../tasks";

type Status = { requestId: string; busy: boolean; history: boolean };

export function reportToolboxStatus() {
  return listen<string>("settings://request-toolbox-status", ({ payload: requestId }) => {
    const history = useHistory.getState();
    const status: Status = {
      requestId,
      busy: useTasks.getState().busy || history.busy,
      history: history.undoCount + history.redoCount > 0,
    };
    void emitTo("settings", "toolbox://status", status).catch(() => {});
  });
}

// The settings webview has its own stores. Read the actual toolbox before
// restarting the app or replacing the library, never a cached busy flag.
export async function ensureToolboxIdle(operation: "update" | "library") {
  if (!await Window.getByLabel("toolbox")) return;
  const requestId = crypto.randomUUID();
  let receive!: (status: Status) => void;
  const response = new Promise<Status>(resolve => { receive = resolve; });
  const stop = await listen<Status>("toolbox://status", ({ payload }) => {
    if (payload.requestId === requestId) receive(payload);
  });
  let timer: number | undefined;
  try {
    await emitTo("toolbox", "settings://request-toolbox-status", requestId);
    const status = await Promise.race([response, new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error("工具箱暂时没有响应，请稍后重试。")), 3000);
    })]);
    if (status.busy) throw new Error("工具箱还有任务正在进行，请等待任务结束后再试。");
    if (operation === "update" && status.history) {
      throw new Error("工具箱仍有可撤回或重做的修改。请先处理这些记录，或确认放弃记录并关闭工具箱后再更新。");
    }
  } finally {
    window.clearTimeout(timer);
    stop();
  }
}
