/** 原图找不到时的标记：原图被移走、删除，或原位置被同名的新图替换，且没能自动找回。 */
export const ORIGINAL_MISSING_HINT = "原图找不到了：可能被移走、删除，或原位置被同名的新图替换。现在显示的是库里保存的副本，查看、导出、拖出都不受影响。把原图拖进软件即可重新关联。";

export function OriginalMissingBadge() {
  return <span className="missing-badge" data-tooltip={ORIGINAL_MISSING_HINT}>原图找不到</span>;
}
