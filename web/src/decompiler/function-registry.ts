// Shared function inventory operations used by binary parsers and
// background analysis. The array itself is the registry: callers retain
// the same array reference while entries are added or enriched.
//
// A WeakMap keeps address lookups O(1) after the first registration.
// This matters for stripped PE files whose .pdata table can contain
// hundreds of thousands of runtime-function records.
import type { FunctionEntry } from "@/decompiler/types";

type AddressIndex = Map<string, FunctionEntry>;
const indexes = new WeakMap<FunctionEntry[], AddressIndex>();

function buildIndex(registry: FunctionEntry[]): AddressIndex {
  const index: AddressIndex = new Map();
  for (const entry of registry) {
    const key = entry.addr.toString();
    const existing = index.get(key);
    if (!existing) {
      index.set(key, entry);
      continue;
    }
    const existingIsSynthetic = !existing.name || /^FUN_[0-9a-fA-F]+$/.test(existing.name);
    const incomingIsNamed = !!entry.name && !/^FUN_[0-9a-fA-F]+$/.test(entry.name);
    if (existingIsSynthetic && incomingIsNamed) existing.name = entry.name;
    if (existing.size == null && entry.size != null) existing.size = entry.size;
  }
  indexes.set(registry, index);
  return index;
}

export function registerFunction(registry: FunctionEntry[], incoming: FunctionEntry): boolean {
  const index = indexes.get(registry) ?? buildIndex(registry);
  const key = incoming.addr.toString();
  const existing = index.get(key);
  if (!existing) {
    const entry = { ...incoming };
    registry.push(entry);
    index.set(key, entry);
    return true;
  }

  const existingIsSynthetic = !existing.name || /^FUN_[0-9a-fA-F]+$/.test(existing.name);
  const incomingIsNamed = !!incoming.name && !/^FUN_[0-9a-fA-F]+$/.test(incoming.name);
  if (existingIsSynthetic && incomingIsNamed) existing.name = incoming.name;
  if (existing.size == null && incoming.size != null) existing.size = incoming.size;
  return false;
}

export function normalizeFunctionRegistry(registry: FunctionEntry[]): FunctionEntry[] {
  // Rebuild through a Map instead of repeatedly scanning the growing list.
  // Clear/push preserves the parser-owned array identity without a huge
  // spread operation (which can overflow the JS argument limit).
  const unique = new Map<string, FunctionEntry>();
  for (const entry of registry) {
    const key = entry.addr.toString();
    const existing = unique.get(key);
    if (!existing) {
      unique.set(key, { ...entry });
      continue;
    }
    const existingIsSynthetic = !existing.name || /^FUN_[0-9a-fA-F]+$/.test(existing.name);
    const incomingIsNamed = !!entry.name && !/^FUN_[0-9a-fA-F]+$/.test(entry.name);
    if (existingIsSynthetic && incomingIsNamed) existing.name = entry.name;
    if (existing.size == null && entry.size != null) existing.size = entry.size;
  }

  const sorted = [...unique.values()].sort((a, b) =>
    a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0,
  );
  registry.length = 0;
  for (const entry of sorted) registry.push(entry);

  const index: AddressIndex = new Map();
  for (const entry of registry) index.set(entry.addr.toString(), entry);
  indexes.set(registry, index);
  return registry;
}
