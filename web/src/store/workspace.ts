// Workspace state. One binary at a time; multiple decompiled functions
// kept open in tabs; a small LRU cache so re-focusing a tab is instant.

import { create } from "zustand";
import { DecompilerClient, DecompilerSession } from "@/decompiler/client";
import { parseBinary } from "@/parsers";
import type { ParsedBinary, Hex, FunctionEntry } from "@/decompiler/types";
import { resolveCall, iterCallsites } from "@/decompiler/resolveCall";

const CACHE_CAP = 64;

export interface OpenTab {
  addr: Hex;
  name: string;
  code?: string;
  loading: boolean;
  error?: string;
  ms?: number;
}

export interface DecompiledFunction {
  addr: Hex;
  name: string;
  code: string;
}

export interface BulkProgress {
  completed: number;
  total: number;
  failed: number;
}

interface WorkspaceState {
  binary: ParsedBinary | null;
  fileName: string | null;
  client: DecompilerClient | null;
  session: DecompilerSession | null;
  tabs: OpenTab[];
  focusedAddr: Hex | null;
  xrefsTo: Map<string, Hex[]>;
  cache: Map<string, string>;
  cacheOrder: string[];
  bulkProgress: BulkProgress | null;
  status: "idle" | "loading" | "ready" | "error";
  errorMessage: string | null;

  loadFile(file: File): Promise<void>;
  openTab(addr: Hex): Promise<void>;
  decompileAll(): Promise<{ files: DecompiledFunction[]; failures: string[] }>;
  closeTab(addr: Hex): void;
  focusTab(addr: Hex): void;
  reset(): void;
}

function evictTo(state: { cache: Map<string, string>; cacheOrder: string[] }) {
  while (state.cacheOrder.length > CACHE_CAP) {
    const oldest = state.cacheOrder.shift()!;
    state.cache.delete(oldest);
  }
}

function indexCallers(
  code: string,
  callerAddr: Hex,
  binary: ParsedBinary,
  xrefs: Map<string, Hex[]>,
) {
  const nameToAddr = new Map<string, Hex>();
  for (const f of binary.functions) {\n    const name = functionName(f);\n    nameToAddr.set(name, f.addr);\n    if (f.name) nameToAddr.set(f.name, f.addr);\n  }
  const seenInThisFn = new Set<string>();
  for (const id of iterCallsites(code)) {
    if (seenInThisFn.has(id)) continue;
    seenInThisFn.add(id);
    const callee = resolveCall(id, nameToAddr);
    if (callee == null || callee === callerAddr) continue;
    const key = callee.toString();
    const existing = xrefs.get(key) ?? [];
    if (!existing.some((c) => c === callerAddr)) {
      xrefs.set(key, [...existing, callerAddr]);
    }
  }
}

function functionName(entry: FunctionEntry): string {
  return entry.name || `FUN_${entry.addr.toString(16)}`;
}

export const useWorkspace = create<WorkspaceState>((set, get) => ({
  binary: null,
  fileName: null,
  client: null,
  session: null,
  tabs: [],
  focusedAddr: null,
  xrefsTo: new Map(),
  cache: new Map(),
  cacheOrder: [],
  bulkProgress: null,
  status: "idle",
  errorMessage: null,

  async loadFile(file: File) {
    set({ status: "loading", errorMessage: null, bulkProgress: null });
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const binary = await parseBinary(bytes);

      const prev = get();
      if (prev.session) await prev.session.close().catch(() => {});
      if (prev.client) prev.client.terminate();

      const client = new DecompilerClient();
      const base = import.meta.env.BASE_URL;
      await client.init({
        specBaseUrl: `${base}specs/`,
        manifestUrl: `${base}specs/manifest.json`,
        arch: binary.arch,
      });
      const session = await client.open({
        languageId: binary.languageId,
        regions: binary.regions,
        symbols: binary.symbols,
        readonly: binary.readonly,
        strings: binary.strings,
      });

      set({
        binary,
        fileName: file.name,
        client,
        session,
        tabs: [],
        focusedAddr: null,
        xrefsTo: new Map(),
        cache: new Map(),
        cacheOrder: [],
        bulkProgress: null,
        status: "ready",
      });

      const byName = (n: string) => binary.functions.find((f) => f.name === n);
      const first =
        byName("main") ??
        byName("_main") ??
        (binary.entryPoint
          ? binary.functions.find((f) => f.addr === binary.entryPoint)
          : null) ??
        binary.functions[0];
      if (first) await get().openTab(first.addr);
    } catch (err) {
      set({
        status: "error",
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async openTab(addr: Hex) {
    const state = get();
    if (!state.session || !state.binary) return;

    const existing = state.tabs.find((t) => t.addr === addr);
    if (existing) {
      set({ focusedAddr: addr });
      return;
    }
    const fnEntry = state.binary.functions.find((f) => f.addr === addr);
    const name = fnEntry ? functionName(fnEntry) : `FUN_${addr.toString(16)}`;
    const cached = state.cache.get(addr.toString());
    if (cached) {
      set({
        tabs: [...state.tabs, { addr, name, code: cached, loading: false }],
        focusedAddr: addr,
      });
      return;
    }

    set({
      tabs: [...state.tabs, { addr, name, loading: true }],
      focusedAddr: addr,
    });

    const t0 = performance.now();
    try {
      const code = await state.session.decompile(addr, name);
      const ms = Math.round(performance.now() - t0);
      const cache = new Map(state.cache);
      const cacheOrder = [...state.cacheOrder];
      const key = addr.toString();
      cache.set(key, code);
      cacheOrder.push(key);
      evictTo({ cache, cacheOrder });

      const xrefsTo = new Map(state.xrefsTo);
      indexCallers(code, addr, state.binary, xrefsTo);
      set((s) => ({
        cache,
        cacheOrder,
        xrefsTo,
        tabs: s.tabs.map((t) =>
          t.addr === addr ? { ...t, code, loading: false, ms } : t,
        ),
      }));
    } catch (err) {
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.addr === addr
            ? {
                ...t,
                loading: false,
                error: err instanceof Error ? err.message : String(err),
              }
            : t,
        ),
      }));
    }
  },

  async decompileAll() {
    const initial = get();
    if (!initial.session || !initial.binary) {
      throw new Error("Load a binary before decompiling.");
    }
    if (initial.bulkProgress) {
      throw new Error("A full decompilation is already running.");
    }

    const { session, binary } = initial;
    const entries = binary.functions;
    const files: DecompiledFunction[] = [];
    const failures: string[] = [];
    const xrefsTo = new Map(initial.xrefsTo);
    set({ bulkProgress: { completed: 0, total: entries.length, failed: 0 } });

    try {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const name = functionName(entry);
        const key = entry.addr.toString();
        try {
          // Reuse an existing result when available; otherwise ask the
          // existing worker session to decompile this function directly.
          const code = get().cache.get(key) ??
            get().tabs.find((tab) => tab.addr === entry.addr && tab.code)?.code ??
            await session.decompile(entry.addr, name);

          files.push({ addr: entry.addr, name, code });
          indexCallers(code, entry.addr, binary, xrefsTo);
        } catch (err) {
          failures.push(`${name} (0x${entry.addr.toString(16)}): ${err instanceof Error ? err.message : String(err)}`);
        }

        set({
          xrefsTo: new Map(xrefsTo),
          bulkProgress: {
            completed: i + 1,
            total: entries.length,
            failed: failures.length,
          },
        });
      }
      return { files, failures };
    } finally {
      set({ bulkProgress: null });
    }
  },

  closeTab(addr: Hex) {
    const state = get();
    const idx = state.tabs.findIndex((t) => t.addr === addr);
    if (idx < 0) return;
    const newTabs = state.tabs.filter((t) => t.addr !== addr);
    let nextFocus = state.focusedAddr;
    if (state.focusedAddr === addr) {
      nextFocus = newTabs[Math.max(0, idx - 1)]?.addr ?? null;
    }
    set({ tabs: newTabs, focusedAddr: nextFocus });
  },

  focusTab(addr: Hex) {
    set({ focusedAddr: addr });
  },

  reset() {
    const state = get();
    if (state.session) state.session.close().catch(() => {});
    if (state.client) state.client.terminate();
    set({
      binary: null,
      fileName: null,
      client: null,
      session: null,
      tabs: [],
      focusedAddr: null,
      xrefsTo: new Map(),
      cache: new Map(),
      cacheOrder: [],
      bulkProgress: null,
      status: "idle",
      errorMessage: null,
    });
  },
}));
