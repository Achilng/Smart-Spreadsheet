import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { LucideProvider } from "lucide-react";
import "./styles.css";

// Initialize IPC before importing window-aware modules. No mock reaches a production build.
async function start(): Promise<void> {
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("mock")) {
    const { installIpcMock } = await import("../lib/dev/ipc-mock");
    installIpcMock();
  }
  const windowType = new URLSearchParams(location.search).get("window");
  document.documentElement.dataset.window = windowType || "main";
  const { monitorMemory } = await import("../lib/images/memory-pressure");
  const stopMonitoring = monitorMemory();
  import.meta.hot?.dispose(stopMonitoring);
  const { ArtistHighlightEvents } = await import("./ui/ArtistText");
  const App = windowType === "compare" ? (await import("./views/compare/CompareWindow")).CompareWindow
    : windowType === "multi" ? (await import("./views/multi/MultiWindow")).MultiWindow
    : windowType === "toolbox" ? (await import("./views/tools/ToolboxWindow")).ToolboxWindow
    : windowType === "agent" ? (await import("./views/agent/AgentWindow")).AgentWindow
    : (await import("./App")).App;
  const root = document.getElementById("app");
  if (!root) throw new Error("Missing #app root element");
  createRoot(root).render(<StrictMode><LucideProvider size={16} strokeWidth={1.8}><ArtistHighlightEvents /><App /></LucideProvider></StrictMode>);
}

void start();
