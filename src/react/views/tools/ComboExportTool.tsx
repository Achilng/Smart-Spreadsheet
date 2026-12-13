import { useEffect, useMemo, useRef, useState } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Link2, ListChecks, ListX, Settings2 } from "lucide-react";
import { comboExportSources, exportComboJson, getComboExportBindings, type ComboBinding, type ComboSources, type RowSelection } from "../../../lib/api";
import { COMBO_WARN_COUNT, boundPresetIds, comboCellKey, comboPositive, planCombos, usableComboRows, type ComboColumn, type ComboPositiveMode } from "../../../lib/features/combo-export";
import { focusMainWindow, openRowInMainWindow } from "../../../lib/windows/toolbox";
import { errorText, formatCount } from "../../../lib/utils/format";
import type { ComboExportRequest } from "../../state/combo-export-request";
import { ensureNegativePresets, useNegativePresets } from "../../state/negative-presets";
import { useLibrary } from "../../state/library";
import { notify } from "../../state/notices";
import { runTask, useTasks } from "../../state/tasks";
import { useToolboxSelection } from "../../state/tools/use-toolbox-selection";
import { requestConfirmation } from "../../ui/ConfirmationDialog";
import { Button, Checkbox, Hint, Segmented } from "../../ui/controls";
import { Thumbnail } from "../../ui/Thumbnail";
import { NegativePresetsDialog } from "../NegativePresetsDialog";
import { ComboBindingsDialog } from "./ComboBindingsDialog";
import { ToolCard, ToolError, ToolPage } from "./shared";
import "./combo-export.css";

type Source = { kind: "main" } | ({ kind: "picked" } & ComboExportRequest);
type CheckState = boolean | "indeterminate";

const MODE_KEY = "combo-export:mode", PRESETS_KEY = "combo-export:presets";
const NO_ROWS: ComboSources["rows"] = [];
const ROW_HEIGHT = 64, IMAGE_COLUMN = 280, NEGATIVE_COLUMN = 108;

function readMode(): ComboPositiveMode {
  try { return localStorage.getItem(MODE_KEY) === "artists" ? "artists" : "positive"; } catch { return "positive"; }
}
function readChosen(): number[] {
  try { const value: unknown = JSON.parse(localStorage.getItem(PRESETS_KEY) ?? "[]"); return Array.isArray(value) ? value.filter((id): id is number => Number.isInteger(id)) : []; } catch { return []; }
}
const stateOf = (count: number, total: number): CheckState => count === 0 ? false : count === total ? true : "indeterminate";

export default function ComboExportTool({ active, comboRequest = 0 }: { active: boolean; comboRequest?: number }) {
  const { selection: snapshot, error: selectionError } = useToolboxSelection(active);
  const library = useLibrary(state => state.snapshot);
  const presets = useNegativePresets(state => state.list);
  const presetsLoaded = useNegativePresets(state => state.loaded);
  const busy = useTasks(state => state.busy);
  const [source, setSource] = useState<Source>({ kind: "main" });
  const [mode, setModeState] = useState<ComboPositiveMode>(readMode);
  const [chosenIds, setChosenIdsState] = useState<number[]>(readChosen);
  const [sources, setSources] = useState<ComboSources | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [bindings, setBindings] = useState<ComboBinding[]>([]);
  const [bindingsOpen, setBindingsOpen] = useState(false);
  const [managerOpen, setManagerOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const seenRows = useRef(new Set<number>()), seenColumns = useRef(new Set<number>()), loadGeneration = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => { ensureNegativePresets(); }, []);
  useEffect(() => { void getComboExportBindings().then(setBindings).catch(cause => setError(`读取分组 / TAG 绑定失败：${errorText(cause)}`)); }, []);

  // 右键「组合导出 JSON」：向主窗口取右键时选中的那些图。
  useEffect(() => {
    if (!comboRequest) return;
    let disposed = false, stop: (() => void) | undefined;
    void listen<ComboExportRequest | null>("main://combo-source", event => {
      if (disposed) return;
      stop?.(); stop = undefined;
      if (event.payload) setSource({ kind: "picked", ...event.payload });
    }).then(async unlisten => {
      if (disposed) { unlisten(); return; }
      stop = unlisten;
      await emitTo("main", "toolbox://request-combo-source");
    }).catch(cause => { if (!disposed) setError(`无法读取右键选中的图片：${errorText(cause)}`); });
    return () => { disposed = true; stop?.(); };
  }, [comboRequest]);

  const selection: RowSelection | null = source.kind === "picked" ? source.selection : snapshot ? (snapshot.count > 0 ? snapshot.selection : snapshot.filteredSelection ?? null) : null;
  const selectionKey = selection ? JSON.stringify(selection) : "";
  useEffect(() => {
    if (!active || !selection) return;
    const request = ++loadGeneration.current;
    const timer = setTimeout(() => {
      setLoading(true);
      comboExportSources(selection)
        .then(result => { if (request === loadGeneration.current) { setSources(result); setError(null); } })
        .catch(cause => { if (request === loadGeneration.current) { setSources(null); setError(`读取图片失败：${errorText(cause)}`); } })
        .finally(() => { if (request === loadGeneration.current) setLoading(false); });
    }, 200);
    return () => clearTimeout(timer);
    // selectionKey 代表 selection 的内容；资料库刷新（如切回本窗口）时也重新读一遍提示词。
  }, [active, selectionKey, library]); // eslint-disable-line react-hooks/exhaustive-deps

  const setMode = (value: ComboPositiveMode) => { setModeState(value); try { localStorage.setItem(MODE_KEY, value); } catch { /* 记不住也不影响使用 */ } };
  const setChosenIds = (ids: number[]) => { setChosenIdsState(ids); try { localStorage.setItem(PRESETS_KEY, JSON.stringify(ids)); } catch { /* 同上 */ } };

  const allRows = sources?.rows ?? NO_ROWS;
  const rows = useMemo(() => usableComboRows(allRows, mode), [allRows, mode]);
  const skipped = allRows.length - rows.length;
  const columns: ComboColumn[] = useMemo(() => { const chosen = new Set(chosenIds); return presets.filter(preset => chosen.has(preset.id)).map(({ id, name, text }) => ({ id, name, text })); }, [presets, chosenIds]);

  // 新出现的图、新勾上的负面，默认全部打勾。
  useEffect(() => {
    const freshRows = rows.filter(row => !seenRows.current.has(row.id));
    const freshColumns = columns.filter(column => !seenColumns.current.has(column.id));
    seenColumns.current = new Set(columns.map(column => column.id));
    freshRows.forEach(row => seenRows.current.add(row.id));
    if (!freshRows.length && !freshColumns.length) return;
    setChecked(previous => {
      const next = new Set(previous);
      for (const row of freshRows) for (const column of columns) next.add(comboCellKey(row.id, column.id));
      for (const column of freshColumns) for (const row of rows) next.add(comboCellKey(row.id, column.id));
      return next;
    });
  }, [rows, columns]);

  const plan = useMemo(() => planCombos(rows, columns, checked, mode), [rows, columns, checked, mode]);
  const columnCounts = useMemo(() => columns.map(column => rows.reduce((count, row) => count + (checked.has(comboCellKey(row.id, column.id)) ? 1 : 0), 0)), [rows, columns, checked]);
  const duplicates = plan.duplicateOf.size;
  const totalCells = rows.length * columns.length;
  const checkedCells = columnCounts.reduce((sum, count) => sum + count, 0);
  const uncheckedCells = totalCells - checkedCells;

  const update = (change: (next: Set<string>) => void) => setChecked(previous => { const next = new Set(previous); change(next); return next; });
  const setAll = (value: boolean) => update(next => { for (const row of rows) for (const column of columns) { const key = comboCellKey(row.id, column.id); if (value) next.add(key); else next.delete(key); } });
  const toggleColumn = (column: ComboColumn, value: boolean) => update(next => { for (const row of rows) { const key = comboCellKey(row.id, column.id); if (value) next.add(key); else next.delete(key); } });
  const toggleRow = (rowId: number, value: boolean) => update(next => { for (const column of columns) { const key = comboCellKey(rowId, column.id); if (value) next.add(key); else next.delete(key); } });
  const toggleCell = (key: string, value: boolean) => update(next => { if (value) next.add(key); else next.delete(key); });
  const togglePreset = (id: number, value: boolean) => setChosenIds(value ? [...chosenIds.filter(item => item !== id), id] : chosenIds.filter(item => item !== id));

  function applyBindings(list = bindings) {
    if (!list.length) { setBindingsOpen(true); return; }
    const existing = new Set(presets.map(preset => preset.id));
    const next = new Set<string>(), used = new Set<number>();
    let matched = 0;
    for (const row of rows) {
      const ids = boundPresetIds(row, list).filter(id => existing.has(id));
      if (ids.length) matched++;
      for (const id of ids) { used.add(id); next.add(comboCellKey(row.id, id)); }
    }
    const chosen = [...new Set([...chosenIds, ...used])];
    // 由绑定加进来的负面列，按绑定的结果打勾，不再默认整列打勾。
    seenColumns.current = new Set(chosen);
    setChosenIds(chosen);
    setChecked(next);
    const unmatched = rows.length - matched;
    notify(matched ? `已按绑定打勾：${formatCount(matched)} 张图配上了负面${unmatched ? `；另有 ${formatCount(unmatched)} 张图不在任何绑定里，暂时没有勾选，可以手动勾` : ""}` : "这些图都不在已设置的分组或 TAG 里，表格已清空，可以检查一下绑定设置");
  }

  async function runExport() {
    if (!plan.items.length || exporting || busy) return;
    if (plan.items.length > COMBO_WARN_COUNT && !await requestConfirmation(`这次要导出 ${formatCount(plan.items.length)} 条组合，超过了 ${COMBO_WARN_COUNT} 条。确定继续导出吗？`)) return;
    let path: string | null;
    try { path = await save({ title: "保存组合导出的 JSON（已有同名文件会被替换）", defaultPath: "组合导出.json", filters: [{ name: "JSON 文件", extensions: ["json"] }] }); }
    catch (cause) { setError(errorText(cause)); return; }
    if (!path) return;
    setExporting(true); setError(null);
    try {
      const items = plan.items, target = path;
      const exported = await runTask("组合导出 JSON", () => exportComboJson(target, items));
      notify(`已导出 ${formatCount(exported)} 条组合到 ${target}`);
    } catch (cause) { setError(`导出失败：${errorText(cause)}`); }
    finally { setExporting(false); }
  }

  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => ROW_HEIGHT, overscan: 6 });
  const gridTemplateColumns = `minmax(${IMAGE_COLUMN}px, 1fr) repeat(${columns.length}, ${NEGATIVE_COLUMN}px)`;
  const gridWidth = `max(100%, ${IMAGE_COLUMN + columns.length * NEGATIVE_COLUMN}px)`;
  const tooMany = !!sources && sources.total > sources.limit;
  const emptyLabel = mode === "artists" ? "没有画师串" : "没有正向提示词";

  const sourceText = source.kind === "picked"
    ? `用的是你在主窗口右键时选中的 ${formatCount(source.count)} 张图。`
    : !snapshot ? "正在读取主窗口的选择…"
      : snapshot.count > 0 ? `用的是主窗口勾选的 ${formatCount(snapshot.count)} 张图。`
        : `主窗口没有勾选图片，用的是当前筛选出来的${sources ? ` ${formatCount(sources.total)} 张` : ""}图。`;

  return <ToolPage><div className="ce-page">
    <ToolCard>
      <div className="rt-row"><span className="rt-step">1</span><div><h3>用哪些图</h3><p>{sourceText}想换图的话，回主窗口重新勾选或筛选，这里会自动跟着变。</p></div></div>
      <div className="rt-actions ce-left">
        <Button onClick={() => void focusMainWindow().catch(cause => setError(`无法切换到主窗口：${errorText(cause)}`))}>回主窗口挑图</Button>
        {source.kind === "picked" && <Button variant="ghost" onClick={() => setSource({ kind: "main" })}>改用主窗口现在的选择</Button>}
      </div>
      <div className="ce-mode"><span>导出时「正向」写：</span><Segmented label="正向写什么" value={mode} onChange={setMode} options={[{ value: "positive", label: "图片的正向提示词" }, { value: "artists", label: "画师串" }]} /></div>
      {tooMany ? <p className="rt-warning">这次选到了 {formatCount(sources.total)} 张图，一次最多 {formatCount(sources.limit)} 张。请回主窗口勾选或筛选出少一些的图。</p>
        : sources && <p className="ce-note">{loading ? "正在读取…" : `能用 ${formatCount(rows.length)} 张`}{skipped ? `，另有 ${formatCount(skipped)} 张${emptyLabel}，已跳过` : ""}。</p>}
    </ToolCard>

    <ToolCard>
      <div className="rt-row"><span className="rt-step">2</span><div><h3>选负面</h3><p>勾上的每个负面，都会成为下面表格里的一列。</p></div></div>
      <div className="rt-actions ce-left">
        <Button size="sm" disabled={!presets.length} onClick={() => setChosenIds(presets.map(preset => preset.id))}><ListChecks size={14} />全选</Button>
        <Button size="sm" disabled={!columns.length} onClick={() => setChosenIds([])}><ListX size={14} />全不选</Button>
        <Button size="sm" variant="ghost" onClick={() => setManagerOpen(true)}><Settings2 size={14} />登记 / 管理负面…</Button>
      </div>
      {!presetsLoaded ? <p className="ce-note">正在读取登记的负面…</p>
        : !presets.length ? <p className="ce-note">还没有登记过负面。点「登记 / 管理负面」，给常用的一整段负面起个名字，就能在这里用了。</p>
          : <div className="ce-presets">{presets.map(preset => <label key={preset.id} className="ce-preset" title={preset.text}>
            <Checkbox checked={chosenIds.includes(preset.id)} onCheckedChange={value => togglePreset(preset.id, value === true)} />
            <span><strong>@{preset.name}</strong><small>{preset.text}</small></span>
          </label>)}</div>}
    </ToolCard>

    <ToolCard>
      <div className="rt-row"><span className="rt-step">3</span><div><h3>搭配</h3><p>表格里每一行是一张图，每一列是一个负面，<b>打了勾的格子就会导出</b>。新加进来的图和负面默认全部打勾，不想要的点一下取消。点列标题可以整列勾选，点图片左边的勾可以整行勾选。</p></div></div>
      <div className="rt-actions ce-left">
        <Button size="sm" disabled={!rows.length || !columns.length} onClick={() => setAll(true)}>全部打勾</Button>
        <Button size="sm" disabled={!rows.length || !columns.length} onClick={() => setAll(false)}>全部取消</Button>
        <Hint text="按你设好的「分组 / TAG → 负面」重新打勾"><Button size="sm" disabled={!rows.length} onClick={() => applyBindings()}><Link2 size={14} />按绑定打勾</Button></Hint>
        <Button size="sm" variant="ghost" onClick={() => setBindingsOpen(true)}>设置绑定…{bindings.length ? `（${bindings.length} 条）` : ""}</Button>
      </div>
      {!rows.length || !columns.length
        ? <div className="ce-empty">{!rows.length ? (tooMany ? "图片太多，先回主窗口缩小范围。" : loading || !sources ? "正在读取图片…" : `没有能用的图${skipped ? `（选中的图都${emptyLabel}）` : ""}。`) : "先在第 2 步勾选至少一个负面。"}</div>
        : <div className="ce-table" ref={scroller}>
          <div className="ce-grid ce-head" style={{ gridTemplateColumns, width: gridWidth }}>
            <div className="ce-head-image">图片（{formatCount(rows.length)} 张）</div>
            {columns.map((column, index) => <label key={column.id} className="ce-head-cell" title={`整列勾选：@${column.name}\n\n${column.text}`}>
              <Checkbox checked={stateOf(columnCounts[index], rows.length)} onCheckedChange={() => toggleColumn(column, columnCounts[index] !== rows.length)} />
              <span>@{column.name}</span>
            </label>)}
          </div>
          <div style={{ height: virtual.getTotalSize(), width: gridWidth, position: "relative" }}>
            {virtual.getVirtualItems().map(item => {
              const row = rows[item.index], positive = comboPositive(row, mode);
              const count = columns.reduce((total, column) => total + (checked.has(comboCellKey(row.id, column.id)) ? 1 : 0), 0);
              return <div key={row.id} className="ce-grid ce-row" style={{ gridTemplateColumns, width: gridWidth, height: item.size, transform: `translateY(${item.start}px)` }}>
                <div className="ce-image">
                  <Checkbox aria-label={`整行勾选 #${row.id}`} checked={stateOf(count, columns.length)} onCheckedChange={() => toggleRow(row.id, count !== columns.length)} />
                  <button type="button" className="ce-thumb" title="在主窗口里找到这张图" onClick={() => void openRowInMainWindow(row.id).catch(cause => notify(`无法定位图片：${errorText(cause)}`, "error"))}><Thumbnail rowId={row.id} alt={`#${row.id}`} /></button>
                  <div className="ce-prompt"><strong>#{row.id}</strong><span title={positive}>{positive}</span></div>
                </div>
                {columns.map(column => {
                  const key = comboCellKey(row.id, column.id), on = checked.has(key), duplicate = plan.duplicateOf.get(key);
                  return <label key={column.id} className={`ce-cell${duplicate !== undefined ? " is-duplicate" : ""}`} title={duplicate !== undefined ? `和 #${duplicate} 的组合一模一样（正向、负面都相同），不会重复导出` : `#${row.id} 配 @${column.name}`}>
                    <Checkbox aria-label={`#${row.id} 配 @${column.name}`} checked={on} onCheckedChange={value => toggleCell(key, value === true)} />
                    {duplicate !== undefined && <small>重复</small>}
                  </label>;
                })}
              </div>;
            })}
          </div>
        </div>}
    </ToolCard>

    <ToolError error={error ?? selectionError} />
    <footer className="rt-row rt-card ce-footer">
      <div>
        {!rows.length || !columns.length ? <p>选好图和负面后，这里会算出一共要导出多少条。</p>
          : <p className="ce-math" aria-label="导出条数计算">
            <span><b>{formatCount(rows.length)}</b> 张图</span><i>×</i><span><b>{formatCount(columns.length)}</b> 个负面</span><i>=</i><span><b>{formatCount(totalCells)}</b> 种搭配</span>
            {uncheckedCells > 0 && <><i>−</i><span className="is-minus"><b>{formatCount(uncheckedCells)}</b> 格没打勾</span></>}
            {duplicates > 0 && <><i>−</i><span className="is-minus"><b>{formatCount(duplicates)}</b> 格重复</span></>}
            <i>=</i><span className="is-result">导出 <b>{formatCount(plan.items.length)}</b> 条</span>
          </p>}
        <small>
          {[plan.items.length && plan.emptyRows ? `${formatCount(plan.emptyRows)} 张图一个负面都没勾，不会出现在文件里` : "", skipped ? `另有 ${formatCount(skipped)} 张${emptyLabel}，没算进来` : "", plan.items.length > COMBO_WARN_COUNT ? `超过 ${COMBO_WARN_COUNT} 条，导出前会再确认一次` : ""].filter(Boolean).join("；") || "名字是「#图片编号_序号」，例如 #12345_1、#12345_2；格式与智绘姬 JSON 相同。"}
        </small>
      </div>
      <Button variant="primary" disabled={!plan.items.length || exporting || busy} onClick={() => void runExport()}>{exporting ? "正在导出…" : "导出 JSON…"}</Button>
    </footer>
  </div>
    {managerOpen && <NegativePresetsDialog canFilter={false} onClose={() => setManagerOpen(false)} />}
    {bindingsOpen && <ComboBindingsDialog bindings={bindings} presets={presets} onClose={() => setBindingsOpen(false)} onSaved={(list, apply) => { setBindings(list); setBindingsOpen(false); if (apply && rows.length) applyBindings(list); }} />}
  </ToolPage>;
}
