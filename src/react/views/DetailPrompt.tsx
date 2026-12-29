import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Filter } from "lucide-react";
import type { RowRecord } from "../../lib/api";
import { setDetailPromptMode, useDetailPreferences } from "../state/detail-preferences";
import { filterByArtists } from "../state/row-actions";
import { ArtistText } from "../ui/ArtistText";
import { Button, Hint } from "../ui/controls";
import { FieldEditor } from "../ui/FieldEditor";
import { LlmBadge } from "../ui/LlmBadge";
import "./detail-prompt.css";

function PositiveText({ text }: { text: string }) {
  const parts = text.split(/(\bartist:|(?<![\w.])[+-]?\d+(?:\.\d+)?::|::)/gi);
  return parts.map((part, index) => {
    if (index % 2 === 0) return part;
    const weight = part.length > 2 && part.endsWith("::");
    return <span key={index} className={weight ? "rd-weight" : "rd-syntax"}>{part}</span>;
  });
}

function PromptPreview({ text, artists = false }: { text: string; artists?: boolean }) {
  const paragraph = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const node = paragraph.current;
    if (!node || expanded) return;
    const measure = () => setOverflow(node.scrollHeight > node.clientHeight + 1);
    const resize = new ResizeObserver(measure);
    resize.observe(node);
    measure();
    return () => resize.disconnect();
  }, [text, expanded]);
  return <>
    <p ref={paragraph} className="r-prompt" data-expanded={expanded}>
      {artists ? <ArtistText text={text} /> : <PositiveText text={text} />}
    </p>
    {overflow && <Button className="rd-prompt-expand" variant="ghost" size="sm" aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}>
      {expanded ? "收起全文" : "展开全文"}<ChevronDown size={13} />
    </Button>}
  </>;
}

export function DetailPrompt({ row }: { row: RowRecord }) {
  const mode = useDetailPreferences(state => state.promptMode);
  const artists = row.artists?.trim() ? row.artists : null;
  const heading = <div className="rd-prompt-switch" role="group" aria-label="提示词显示（所有图片同步，自动记住）">
    {([["positive", "正向提示词"], ["artists", "画师串"]] as const).map(([value, label]) =>
      <Hint key={value} text="切换所有图片的展示内容，自动记住选择">
        <button type="button" aria-pressed={mode === value} onClick={() => setDetailPromptMode(value)}>{label}</button>
      </Hint>
    )}
  </div>;
  return <FieldEditor row={row} field="positivePrompt" label="正向提示词" heading={heading} className="rd-prompt-section"
    display={row.positivePrompt ? <PromptPreview text={row.positivePrompt} /> : undefined}
    alternate={mode === "artists" ? {
      label: "画师串",
      value: artists,
      action: <Hint text="筛选相同画师串">
        <Button size="icon" variant="ghost" disabled={!artists} aria-label="筛选相同画师串" onClick={() => artists && filterByArtists(artists)}>
          <Filter size={15} />
        </Button>
      </Hint>,
      content: <>
        {row.artistLlm && <div className="rd-prompt-source"><LlmBadge source={row.artistLlm} /></div>}
        {artists
          ? <PromptPreview text={artists} artists />
          : <p className="r-muted">暂无画师串</p>}
      </>,
    } : undefined}
  />;
}
