import { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { confirm } from "@tauri-apps/plugin-dialog";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { Download, RefreshCw } from "lucide-react";
import { errorText } from "../../../lib/utils/format";
import { useTasks, runTask } from "../../state/tasks";
import { useHistory } from "../../state/history";
import { notify } from "../../state/notices";
import { Button } from "../../ui/controls";
import { ToolCard, ToolError, ToolPage, ToolProgress } from "./shared";

type Status = "idle" | "checking" | "latest" | "available" | "downloading" | "installing" | "error";
type ReleaseNote = { version: string; date?: string | null; body?: string | null };
type NotesState = "idle" | "loading" | "done" | "failed";
const RELEASES_API = "https://api.github.com/repos/Achilng/Smart-Spreadsheet/releases";
const parseVersion = (text?: string | null) => { const match = text?.match(/(\d+)\.(\d+)\.(\d+)/); return match ? match.slice(1).map(Number) : null; };
const compareVersion = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const plainNotes = (body?: string | null) => body?.trim().replace(/^#{1,6}\s+/gm, "").replace(/^\s*[-*+]\s+/gm, "• ").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1") || "这个版本没有附带更新说明。";

/** Release notes of every published version newer than `current` up to and including `latest`, newest first. */
async function loadMissedNotes(current: string, latest: string, signal: AbortSignal): Promise<ReleaseNote[]> {
  const from = parseVersion(current), to = parseVersion(latest);
  if (!from || !to) return [];
  const found = new Map<string, ReleaseNote>();
  for (let page = 1; page <= 5; page++) {
    const response = await fetch(`${RELEASES_API}?per_page=100&page=${page}`, { headers: { Accept: "application/vnd.github+json" }, signal });
    if (!response.ok) throw new Error(`GitHub 返回 ${response.status}`);
    const releases = await response.json() as { name?: string | null; body?: string | null; published_at?: string | null; draft?: boolean; prerelease?: boolean }[];
    let reachedCurrent = false;
    for (const release of releases) {
      const version = parseVersion(release.name);
      if (!version || release.draft || release.prerelease) continue;
      if (compareVersion(version, from) <= 0) { reachedCurrent = true; continue; }
      const key = version.join(".");
      if (compareVersion(version, to) <= 0 && !found.has(key)) found.set(key, { version: key, date: release.published_at, body: release.body });
    }
    if (reachedCurrent || releases.length < 100) break;
  }
  return [...found.values()].sort((a, b) => compareVersion(parseVersion(b.version)!, parseVersion(a.version)!));
}
export default function AppUpdateTool({ updateRequest = 0 }: { updateRequest?: number }) {
  const [version, setVersion] = useState("读取中…"), [status, setStatus] = useState<Status>("idle"), [update, setUpdate] = useState<Update | null>(null);
  const [checked, setChecked] = useState<Date | null>(null), [error, setError] = useState(""), [downloaded, setDownloaded] = useState(0), [total, setTotal] = useState<number | null>(null);
  const [notes, setNotes] = useState<ReleaseNote[]>([]), [notesState, setNotesState] = useState<NotesState>("idle");
  const resource = useRef<Update | null>(null), mounted = useRef(false), operation = useRef(false), notesRequest = useRef<AbortController | null>(null);
  const tasks = useTasks(), history = useHistory(), working = ["checking", "downloading", "installing"].includes(status);
  const blocked = tasks.busy || history.busy ? "还有任务正在进行，请等待任务结束后再更新。" : history.undoCount + history.redoCount > 0 ? "工具箱仍有可撤回或重做的修改。请关闭并重新打开工具箱，确认放弃这些记录后再更新。" : null;
  useEffect(() => {
    mounted.current = true; let disposed = false;
    void getVersion().then(value => { if (!disposed) setVersion(value); }).catch(error => { if (!disposed) { setVersion("未知"); notify(`无法读取当前版本：${errorText(error)}`, "error"); } });
    return () => { disposed = true; mounted.current = false; notesRequest.current?.abort(); const current = resource.current; resource.current = null; void current?.close().catch(() => {}); };
  }, []);
  useEffect(() => { if (updateRequest) void checkUpdate(); }, [updateRequest]);
  async function checkUpdate() {
    if (operation.current) return; operation.current = true; setStatus("checking"); setError(""); setDownloaded(0); setTotal(null);
    try {
      const previous = resource.current; resource.current = null; setUpdate(null); await previous?.close();
      const next = await check({ timeout: 15_000 });
      if (!mounted.current) { await next?.close(); return; }
      resource.current = next; setUpdate(next); setChecked(new Date()); setStatus(next ? "available" : "latest");
      notesRequest.current?.abort(); notesRequest.current = null;
      if (next) void loadNotes(next); else { setNotes([]); setNotesState("idle"); }
    } catch (cause) { setError(errorText(cause)); setStatus("error"); }
    finally { operation.current = false; }
  }
  async function loadNotes(next: Update) {
    const latestNote: ReleaseNote = { version: next.version, date: next.date, body: next.body };
    setNotes([latestNote]); setNotesState("loading");
    const controller = new AbortController(); notesRequest.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 15_000);
    try {
      const missed = await loadMissedNotes(await getVersion(), next.version, controller.signal);
      if (notesRequest.current !== controller) return;
      setNotes(missed.some(note => note.version === parseVersion(next.version)?.join(".")) ? missed : [latestNote, ...missed]); setNotesState("done");
    } catch { if (notesRequest.current === controller) setNotesState("failed"); }
    finally { window.clearTimeout(timer); if (notesRequest.current === controller) notesRequest.current = null; }
  }
  async function install() {
    if (!update || operation.current || blocked) return; operation.current = true;
    try {
      if (!await confirm(`将下载并安装智能表格 ${update.version}。安装时主窗口和工具箱会关闭，完成后自动重新打开。是否继续？`, { title: "安装应用更新", kind: "warning", okLabel: "下载并安装", cancelLabel: "取消" })) return;
      if (useHistory.getState().undoCount + useHistory.getState().redoCount > 0) throw new Error("仍有可撤回或重做的修改，请先处理这些记录。");
      await runTask("安装应用更新", async () => {
        setStatus("downloading"); setDownloaded(0); setTotal(null);
        await update.download(event => { if (event.event === "Started") setTotal(event.data.contentLength ?? null); else if (event.event === "Progress") setDownloaded(value => value + event.data.chunkLength); }, { timeout: 120_000 });
        setStatus("installing"); await update.install(); await relaunch();
      });
    } catch (cause) { setError(errorText(cause)); setStatus("error"); notify(`更新安装失败：${errorText(cause)}`, "error"); }
    finally { operation.current = false; }
  }
  return <ToolPage><ToolCard className="rt-row"><div><small>当前版本</small><h3>智能表格 {version}</h3><p>每次打开应用时会在后台检查一次，有新版本会在主窗口右上角提示；也可以随时点按钮手动检查。</p>{checked && <small>最近检查：{checked.toLocaleTimeString("zh-CN")}</small>}</div><Button disabled={working} onClick={() => void checkUpdate()}><RefreshCw size={15} />{status === "checking" ? "正在检查…" : status === "idle" ? "检查更新" : "重新检查"}</Button></ToolCard>
    {status === "latest" && <ToolCard><h3>已经是最新版本</h3><p>GitHub Release 暂时没有比 {version} 更新的版本。</p></ToolCard>}
    {status === "available" && update && <ToolCard><div className="rt-row"><div><small>发现新版本</small><h3>{update.version}</h3>{update.date && <small>发布于 {new Date(update.date).toLocaleString("zh-CN")}</small>}</div><Button variant="primary" disabled={!!blocked} data-tooltip={blocked ?? undefined} onClick={() => void install()}><Download size={15} />下载并安装</Button></div>{blocked && <p role="status" className="rt-warning">{blocked}</p>}<h4>更新说明{notes.length > 1 && `（从你现在的 ${version} 到 ${update.version} 一共 ${notes.length} 个版本，按从新到旧排列）`}</h4>{notesState === "loading" && <small role="status">正在读取之前几个版本的更新说明…</small>}{notesState === "failed" && <small role="status">没能读取之前版本的更新说明（可能是网络问题），下面只显示最新版本的说明。</small>}<div className="rt-notes">{notes.map(note => <section key={note.version}>{notes.length > 1 && <strong>{note.version}{note.date && <small> · 发布于 {new Date(note.date).toLocaleDateString("zh-CN")}</small>}</strong>}<pre>{plainNotes(note.body)}</pre></section>)}</div></ToolCard>}
    {(status === "downloading" || status === "installing") && <ToolCard><h3>{status === "downloading" ? "正在下载" : "正在安装"} {update?.version}</h3>{total ? <ToolProgress value={downloaded} total={total} label="字节" /> : <p role="status">{status === "downloading" ? `已下载 ${(downloaded / 1048576).toFixed(1)} MB` : "即将重新打开应用…"}</p>}<p>请不要关闭应用。Windows 安装程序接手后，当前窗口会自动退出。</p></ToolCard>}
    {status === "error" && <ToolError error={error} />}<small>更新源：github.com/Achilng/Smart-Spreadsheet · 安装包会先验证更新签名，验证失败不会安装。</small></ToolPage>;
}
