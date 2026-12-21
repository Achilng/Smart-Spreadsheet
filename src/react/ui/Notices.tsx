import { Check, CircleAlert, X } from "lucide-react";
import { dismissNotice, useNotices } from "../state/notices";
import { Button } from "./controls";
import { navigateHistory, useNavigation } from "../state/navigation";

export function Notices() {
  const notices = useNotices(state => state.notices);
  const arrival = useNavigation(state => state.arrival);
  return <div className="r-notices">
    {arrival && <div className="r-notice" role="status">
      <Check size={17} /><span>已定位 #{arrival.id}</span>
      <button type="button" className="r-text-action" onClick={() => void navigateHistory(-1)}>{arrival.returnLabel}</button>
      <Button variant="ghost" size="icon" aria-label="关闭定位提示" onClick={() => useNavigation.setState({ arrival: null })}><X size={14} /></Button>
    </div>}
    {notices.map(notice => <div key={notice.id} className={`r-notice ${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"}>
      {notice.tone === "error" ? <CircleAlert size={17} /> : <Check size={17} />}<span>{notice.text}</span>
      {notice.actions?.map(action => <button type="button" className="r-text-action" key={action.label} onClick={() => { dismissNotice(notice.id); action.run(); }}>{action.label}</button>)}
      <Button variant="ghost" size="icon" aria-label="关闭通知" onClick={() => dismissNotice(notice.id)}><X size={14} /></Button>
    </div>)}
  </div>;
}
