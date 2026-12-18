import { useState } from "react";
import { useWorkspace } from "@/store/workspace";
import { downloadZip } from "@/utils/zip";

export function StatusBar() {
  const binary = useWorkspace((s) => s.binary);
  const fileName = useWorkspace((s) => s.fileName);
  const tabs = useWorkspace((s) => s.tabs);
  const focused = useWorkspace((s) => s.focusedAddr);
  const bulkProgress = useWorkspace((s) => s.bulkProgress);
  const decompileAll = useWorkspace((s) => s.decompileAll);
  const reset = useWorkspace((s) => s.reset);
  const [exporting, setExporting] = useState(false);
  const [exportMessage, setExportMessage] = useState("");

  const focusedTab = tabs.find((t) => t.addr === focused);

  async function handleExport() {
    if (!binary || exporting) return;
    setExporting(true);
    setExportMessage("");
    try {
      const { files, failures } = await decompileAll();
      if (files.length === 0) {
        throw new Error("No functions were successfully decompiled.");
      }
      const stem = (fileName ?? "binary").replace(/\.[^.]+$/, "") || "binary";
      const zipFiles = files.map((file) => {
        const safeName = file.name.replace(/[^a-zA-Z0-9_.-]+/g, "_").slice(0, 100) || "function";
        return {
          name: `${safeName}_0x${file.addr.toString(16)}.c`,
          content: file.code,
        };
      });
      zipFiles.push({
        name: "export-report.txt",
        content: [
          `Binary: ${fileName ?? "unknown"}`,
          `Functions discovered: ${binary.functions.length}`,
          `Successfully decompiled: ${files.length}`,
          `Failed: ${failures.length}`,
          "",
          ...failures,
        ].join("\n"),
      });
      downloadZip(zipFiles, `${stem}-decompiled.zip`);
      setExportMessage(
        failures.length
          ? `Exported ${files.length}; ${failures.length} failed`
          : `Exported all ${files.length} functions`,
      );
    } catch (err) {
      setExportMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }

  const progressLabel = bulkProgress
    ? `Decompiling ${bulkProgress.completed.toLocaleString()}/${bulkProgress.total.toLocaleString()}${bulkProgress.failed ? ` · ${bulkProgress.failed} failed` : ""}`
    : "";

  return (
    <div className="h-10 px-3 bg-ink-900 border-b border-ink-800 flex items-center text-xs text-ink-400 gap-3 select-none">
      <span className="text-accent-fg font-semibold">⌬ Pyre</span>
      <span className="text-ink-700">·</span>
      {binary ? (
        <>
          <span className="font-mono truncate max-w-[20ch]" title={fileName ?? ""}>
            {fileName}
          </span>
          <span className="text-ink-700">·</span>
          <span className="uppercase">{binary.format}</span>
          <span className="text-ink-700">·</span>
          <span>{binary.languageId}</span>
          <span className="text-ink-700">·</span>
          <span>{binary.functions.length.toLocaleString()} functions</span>
          <span className="ml-auto" />
          {(progressLabel || exportMessage) && (
            <span className="text-ink-500 truncate max-w-[34ch]" title={exportMessage || progressLabel}>
              {progressLabel || exportMessage}
            </span>
          )}
          {focusedTab?.ms != null && !bulkProgress && (
            <span className="text-ink-500">
              {focusedTab.name} · {focusedTab.ms}ms
            </span>
          )}
          <button
            onClick={handleExport}
            disabled={exporting || !!bulkProgress || binary.functions.length === 0}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 ml-1 rounded border border-ink-700 bg-ink-850 text-ink-200 hover:text-white hover:border-accent hover:bg-ink-800 disabled:opacity-50 disabled:cursor-wait transition-colors"
            title="Decompile every discovered function and download the C source files as a ZIP"
          >
            {exporting ? (
              <span className="inline-block h-3 w-3 rounded-full border-2 border-ink-500 border-t-accent animate-spin" />
            ) : (
              <span aria-hidden="true">↓</span>
            )}
            {exporting ? "Exporting…" : "Export all"}
          </button>
          <button
            onClick={reset}
            className="px-2 py-0.5 rounded text-ink-400 hover:text-white hover:bg-ink-800"
            title="Close binary and load a different one"
          >
            close
          </button>
        </>
      ) : (
        <span className="text-ink-500">no binary loaded</span>
      )}
    </div>
  );
}
