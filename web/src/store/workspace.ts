// Workspace state. One binary at a time; multiple decompiled functions
// kept open in tabs; a small LRU cache so re-focusing a tab is instant.

import { create } from "zustand";
import { DecompilerClient, DecompilerSession } from "@/decompiler/client";
import { parseBinary } from "@/parsers";
import type { ParsedBinary, Hex, FunctionEntry } from "@/decompiler/types";
import { resolveCall, iterCallsites } from "@/decompiler/resolveCall";
import { registerFunction } from "@/decompiler/function-registry";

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
  decompiled: Map<string, string>;
  decompileFailures: Map<string, string>;
  bulkProgress: BulkProgress | null;
  status: "idle" | "loading" | "ready" | "error";
  errorMessage: string | null;

  loadFile(file: File): Promise<void>;
  openTab(addr: Hex): Promise<void>;
  decompileAll(): Promise<{ files: DecompiledFunction[]; failures: string[]; undefinedCalls: { caller: DecompiledFunction; callee: DecompiledFunction }[] }>;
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
  for (const f of binary.functions) {
    const name = functionName(f);
    nameToAddr.set(name, f.addr);
    if (f.name) nameToAddr.set(f.name, f.addr);
  }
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
  decompiled: new Map(),
  decompileFailures: new Map(),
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
        decompiled: new Map(),
        decompileFailures: new Map(),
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

      // Start whole-binary analysis automatically after the initial view is ready.
      // It runs in the background so the interface remains usable.
      void get().decompileAll().catch((err) => {
        set({ errorMessage: err instanceof Error ? err.message : String(err) });
      });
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
    const cached = state.decompiled.get(addr.toString()) ?? state.cache.get(addr.toString());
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
      const decompiled = new Map(state.decompiled);
      const key = addr.toString();
      decompiled.set(key, code);
      cache.set(key, code);
      cacheOrder.push(key);
      evictTo({ cache, cacheOrder });

      const xrefsTo = new Map(state.xrefsTo);
      indexCallers(code, addr, state.binary, xrefsTo);
      set((s) => ({
        cache,
        cacheOrder,
        decompiled,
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

  async decompileAll(): Promise<{
    files: DecompiledFunction[];
    failures: string[];
    undefinedCalls: { caller: DecompiledFunction; callee: DecompiledFunction }[];
  }> {
    const initial = get();
    if (!initial.session || !initial.binary) {
      throw new Error("Load a binary before decompiling.");
    }
    if (initial.bulkProgress) {
      throw new Error("A full decompilation is already running.");
    }

    const { session } = initial;
    // Parser and analysis share this exact array as the function registry.
    const workingBinary: ParsedBinary = initial.binary;
    const queue = [...workingBinary.functions];
    const files: DecompiledFunction[] = [];
    const failures: string[] = [];
    const undefinedCalls: { caller: DecompiledFunction; callee: DecompiledFunction }[] = [];
    const xrefsTo = new Map(initial.xrefsTo);
    const decompiled = new Map(initial.decompiled);
    const decompileFailures = new Map(initial.decompileFailures);
    let completed = 0;

    // Every parser-known function is queued, not just functions with open tabs.
    // Also resolve callsites by all parser symbols and all supported Ghidra
    // address spellings so hidden callees become part of this same inventory.
    const queued = new Set(queue.map((entry) => entry.addr.toString()));
    const isMappedAddress = (addr: Hex) =>
      workingBinary.regions.some(
        (region) => addr >= region.vaddr && addr < region.vaddr + BigInt(region.bytes.length),
      );
    const buildNameToAddr = () => {
      const names = new Map<string, Hex>();
      for (const fn of workingBinary.functions) {
        names.set(functionName(fn), fn.addr);
        if (fn.name) names.set(fn.name, fn.addr);
      }
      for (const [addr, symbol] of workingBinary.symbols) {
        if (symbol) names.set(symbol, addr);
      }
      return names;
    };

    set({ bulkProgress: { completed, total: queue.length, failed: 0 } });

    try {
      while (completed < queue.length) {
        const entry = queue[completed];
        const name = functionName(entry);
        const key = entry.addr.toString();
        let code: string | null = null;

        try {
          code =
            decompiled.get(key) ??
            get().cache.get(key) ??
            get().tabs.find((tab) => tab.addr === entry.addr && tab.code)?.code ??
            await session.decompile(entry.addr, name);
          decompiled.set(key, code);
          decompileFailures.delete(key);

          const result: DecompiledFunction = { addr: entry.addr, name, code };
          files.push(result);

          const discoveredThisCaller = new Set<string>();
          const nameToAddr = buildNameToAddr();
          for (const id of iterCallsites(code)) {
            // resolveCall handles FUN_<hex>, func_0x<hex>, and named symbols.
            // WebAssembly func_N names are resolved through the parser registry.
            const target = resolveCall(id, nameToAddr);
            if (target == null || target === entry.addr) continue;
            const targetKey = target.toString();
            if (discoveredThisCaller.has(targetKey)) continue;
            discoveredThisCaller.add(targetKey);
            if (!isMappedAddress(target)) continue;

            let callee = workingBinary.functions.find((fn) => fn.addr === target);
            if (!callee) {
              const syntheticName = /^(?:FUN_[0-9a-fA-F]+|func_0x[0-9a-fA-F]+)$/i.test(id)
                ? `FUN_${target.toString(16)}`
                : id;
              registerFunction(workingBinary.functions, { addr: target, name: syntheticName });
              callee = workingBinary.functions.find((fn) => fn.addr === target) ?? {
                addr: target,
                name: syntheticName,
              };
            }

            // Queue by address, not by tab or display name. This also catches
            // parser-known callees that were absent from the original tab set.
            if (!queued.has(targetKey)) {
              queued.add(targetKey);
              queue.push(callee);
            }

            if (/^(?:FUN_[0-9a-fA-F]+|func_0x[0-9a-fA-F]+)$/i.test(callee.name)) {
              undefinedCalls.push({
                caller: result,
                callee: { addr: target, name: functionName(callee), code: "" },
              });
            }
          }

          indexCallers(code, entry.addr, workingBinary, xrefsTo);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          failures.push(`${name} (0x${entry.addr.toString(16)}): ${message}`);
          decompileFailures.set(key, message);
        }

        completed++;
        set({
          binary: { ...workingBinary },
          xrefsTo: new Map(xrefsTo),
          decompiled: new Map(decompiled),
          decompileFailures: new Map(decompileFailures),
          bulkProgress: {
            completed,
            total: queue.length,
            failed: failures.length,
          },
        });
      }
      return { files, failures, undefinedCalls };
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
      decompiled: new Map(),
      decompileFailures: new Map(),
      bulkProgress: null,
      status: "idle",
      errorMessage: null,
    });
  },
}));
