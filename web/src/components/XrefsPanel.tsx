import { useMemo, useState } from "react";
import { useWorkspace } from "@/store/workspace";
import type { Hex } from "@/decompiler/types";
import { resolveCall, iterCallsites } from "@/decompiler/resolveCall";
import { downloadZip } from "@/utils/zip";

function functionName(f: { name: string; addr: Hex }): string {
  return f.name || `FUN_${f.addr.toString(16)}`;
}

export function XrefsPanel() {
  const binary = useWorkspace((s) => s.binary);
  const fileName = useWorkspace((s) => s.fileName);
  const focused = useWorkspace((s) => s.focusedAddr);
  const tabs = useWorkspace((s) => s.tabs);
  const xrefsTo = useWorkspace((s) => s.xrefsTo);
  const decompiled = useWorkspace((s) => s.decompiled);
  const bulkProgress = useWorkspace((s) => s.bulkProgress);
  const openTab = useWorkspace((s) => s.openTab);
  const [exporting, setExporting] = useState(false);
  const [exportMessage, setExportMessage] = useState("");

  const focusedTab = tabs.find((t) => t.addr === focused);

  const callees = useMemo<{ addr: Hex; name: string }[]>(() => {
    if (!binary || !focusedTab?.code) return [];
    const nameToAddr = new Map<string, Hex>();
    const addrToName = new Map<string, string>();
    for (const f of binary.functions) {
      const name = functionName(f);
      nameToAddr.set(name, f.addr);
      if (f.name) nameToAddr.set(f.name, f.addr);
      addrToName.set(f.addr.toString(), name);
    }
    const out: { addr: Hex; name: string }[] = [];
    const seen = new Set<string>();
    for (const id of iterCallsites(focusedTab.code)) {
      const addr = resolveCall(id, nameToAddr);
      if (addr == null || addr === focused) continue;
      const key = addr.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ addr, name: addrToName.get(key) ?? id });
    }
    return out;
  }, [binary, focusedTab?.code, focused]);

  const callers = useMemo<{ addr: Hex; name: string }[]>(() => {
    if (!binary || focused == null) return [];
    const list = xrefsTo.get(focused.toString()) ?? [];
    const addrToName = new Map<string, string>();
    for (const f of binary.functions) {
      addrToName.set(f.addr.toString(), functionName(f));
    }
    return list.map((a) => ({
      addr: a,
      name: addrToName.get(a.toString()) ?? `FUN_${a.toString(16)}`,
    }));
  }, [binary, focused, xrefsTo]);

  function handleExport() {
    if (!binary || exporting || bulkProgress) return;
    setExporting(true);
    setExportMessage("");
    try {
      // The parser/analysis pipeline owns discovery. Export is deliberately
      // a read-only consumer of the shared function inventory and source cache.
      const inventory = [...binary.functions].sort((a, b) =>
        a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0,
      );
      const files = inventory
        .map((entry) => ({
          addr: entry.addr,
          name: functionName(entry),
          code: decompiled.get(entry.addr.toString()) ?? "",
        }))
        .filter((entry) => entry.code.length > 0);

      if (files.length === 0) {
        throw new Error("No decompiled functions are available yet.");
      }

      const stem = (fileName ?? "binary").replace(/\.[^.]+$/, "") || "binary";
      const safe = (value: string) =>
        value.replace(/[^a-zA-Z0-9_.-]+/g, "_").slice(0, 100) || "function";
      const scriptPath = (file: { name: string; addr: Hex }) =>
        `${safe(file.name)}_0x${file.addr.toString(16)}.c`;

      const zipFiles: { name: string; content: string }[] = [];
      const exportedAddresses = new Set(files.map((f) => f.addr.toString()));
      for (const file of files) {
        const isUndefined = /^FUN_[0-9a-fA-F]+$/.test(file.name);
        zipFiles.push({
          name: `${isUndefined ? "undefined_scripts" : "scripts"}/${scriptPath(file)}`,
          content: file.code,
        });
      }

      const missing = inventory.filter((entry) =>
        !exportedAddresses.has(entry.addr.toString()),
      );
      const report = [
        `Binary: ${fileName ?? "unknown"}`,
        `Functions in parser/analysis inventory: ${inventory.length}`,
        `Functions exported: ${files.length}`,
        `Named functions exported: ${files.filter((f) => !/^FUN_[0-9a-fA-F]+$/.test(f.name)).length}`,
        `Undefined functions exported: ${files.filter((f) => /^FUN_[0-9a-fA-F]+$/.test(f.name)).length}`,
        `Functions without decompiled source: ${missing.length}`,
        "",
        "Functions without source:",
        ...missing.map((f) => `  ${functionName(f)} @ 0x${f.addr.toString(16)}`),
      ];
      zipFiles.push({ name: "report.txt", content: report.join("\n") });

      downloadZip(zipFiles, `${stem}-decompiled.zip`);
      setExportMessage(
        `Exported ${files.length} of ${inventory.length} inventoried functions.${missing.length ? ` ${missing.length} had no source.` : ""}`,
      );
    } catch (err) {
      setExportMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }

  if (!focusedTab) {
    return (
      <div className="h-full bg-ink-900 border-l border-ink-800 p-3 text-xs text-ink-500">
        No function selected.
      </div>
    );
  }

  return (
    <div className="h-full bg-ink-900 border-l border-ink-800 flex flex-col">
      <div className="px-3 py-2 border-b border-ink-800">
        <div className="text-xs uppercase tracking-wide text-ink-500">Cross-references</div>
        <div className="text-sm font-mono text-white truncate">{focusedTab.name}</div>
      </div>
      <div className="flex-1 overflow-auto">
        <Section
          title="Callers (To)"
          empty="No callers indexed yet — open more functions to grow the index."
          items={callers}
          onClick={openTab}
        />
        <Section
          title="Callees (From)"
          empty="No outgoing calls."
          items={callees}
          onClick={openTab}
        />
        <div className="border-t border-ink-800 p-3">
          <button
            onClick={handleExport}
            disabled={!binary || binary.functions.length === 0 || exporting || !!bulkProgress}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded border border-ink-700 bg-ink-850 text-ink-200 hover:text-white hover:border-accent hover:bg-ink-800 disabled:opacity-50 disabled:cursor-wait transition-colors text-xs"
            title="Export the parser/analysis function inventory and its cached C source"
          >
            {exporting ? (
              <span className="inline-block h-3 w-3 rounded-full border-2 border-ink-500 border-t-accent animate-spin" />
            ) : (
              <span aria-hidden="true">↓</span>
            )}
            {exporting ? "Building ZIP…" : "Export all functions"}
          </button>
          {exportMessage && (
            <div className="mt-2 text-xs text-ink-400 break-words">{exportMessage}</div>
          )}
        </div>
      </div>
    </div>
  );
}

function Section({
  title,
  items,
  empty,
  onClick,
}: {
  title: string;
  items: { addr: Hex; name: string }[];
  empty: string;
  onClick: (a: Hex) => void;
}) {
  return (
    <div className="border-b border-ink-800">
      <div className="px-3 py-1.5 text-xs uppercase tracking-wide text-ink-500 bg-ink-850">
        {title} {items.length > 0 && <span className="opacity-60">({items.length})</span>}
      </div>
      {items.length === 0 ? (
        <div className="px-3 py-2 text-xs text-ink-500">{empty}</div>
      ) : (
        <ul>
          {items.map((it) => (
            <li key={it.addr.toString() + it.name}>
              <button
                className="w-full text-left px-3 py-1 font-mono text-xs flex items-center gap-2 hover:bg-ink-800 transition-colors"
                onClick={() => onClick(it.addr)}
                title={`0x${it.addr.toString(16)}`}
              >
                <span className="text-ink-500 shrink-0">{it.addr.toString(16).slice(-8)}</span>
                <span className="truncate text-ink-200">{it.name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
