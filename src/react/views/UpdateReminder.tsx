import { useEffect, useState } from "react";
import { check } from "@tauri-apps/plugin-updater";
import { ArrowRight, Rocket, X } from "lucide-react";
import { openToolboxWindow } from "../../lib/windows/toolbox";
import { errorText } from "../../lib/utils/format";
import { notify } from "../state/notices";
import { Button } from "../ui/controls";

/** Leaves the first seconds after launch to loading the library. */
const STARTUP_DELAY_MS = 4000;
type Release = { version: string; headline: string };
let pending: Promise<Release | null> | null = null;

/** One silent check per app launch; any failure just means no reminder. */
function newerVersion(): Promise<Release | null> {
  pending ??= new Promise(resolve => setTimeout(resolve, STARTUP_DELAY_MS))
    .then(() => check({ timeout: 15_000 }))
    .then(async update => {
      if (!update) return null;
      const { version, currentVersion, body } = update;
      await update.close().catch(() => {});
      const headline = body?.trim().split(/\r?\n/, 1)[0]
        .replace(/^(?:#{1,6}|[-*+])\s+/, "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/\*\*|`/g, "").trim();
      return { version, headline: headline || `当前版本 ${currentVersion}` };
    })
    .catch(() => null);
  return pending;
}

export function UpdateReminder() {
  const [release, setRelease] = useState<Release | null>(null);
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void newerVersion().then(value => { if (!cancelled && value) setRelease(value); });
    return () => { cancelled = true; };
  }, []);

  async function openUpdate() {
    setOpening(true);
    try {
      await openToolboxWindow("update");
      setRelease(null);
    } catch (error) {
      notify(`无法打开应用更新：${errorText(error)}`, "error");
    } finally { setOpening(false); }
  }

  if (!release) return null;
  return <div className="r-update-reminder" role="status">
    <button className="r-update-open" type="button" disabled={opening} onClick={() => void openUpdate()}>
      <span className="r-update-heading">
        <span className="r-update-icon"><Rocket size={21} aria-hidden /></span>
        <strong>发现新版本</strong>
        <span className="r-update-version">v{release.version}</span>
      </span>
      <span className="r-update-headline" data-tooltip={release.headline}>{release.headline}</span>
      <span className="r-update-action">{opening ? "正在打开…" : <>查看更新 <ArrowRight size={16} aria-hidden /></>}</span>
    </button>
    <Button variant="ghost" size="icon" aria-label="关闭更新提示" data-tooltip="关闭更新提示" onClick={() => setRelease(null)}><X size={17} /></Button>
  </div>;
}
