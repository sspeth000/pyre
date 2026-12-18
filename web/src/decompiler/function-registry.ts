// Shared function inventory operations used by binary parsers and
// background analysis. The array itself is the registry: callers retain
// the same array reference while entries are added or enriched.
import type { FunctionEntry } from "@/decompiler/types";

export function registerFunction(registry: FunctionEntry[], incoming: FunctionEntry): boolean {
  const existing = registry.find((entry) => entry.addr === incoming.addr);
  if (!existing) {
    registry.push({ ...incoming });
    return true;
  }
  const existingIsSynthetic = !existing.name || /^FUN_[0-9a-fA-F]+$/.test(existing.name);
  const incomingIsNamed = !!incoming.name && !/^FUN_[0-9a-fA-F]+$/.test(incoming.name);
  if (existingIsSynthetic && incomingIsNamed) existing.name = incoming.name;
  if (existing.size == null && incoming.size != null) existing.size = incoming.size;
  return false;
}

export function normalizeFunctionRegistry(registry: FunctionEntry[]): FunctionEntry[] {
  const unique: FunctionEntry[] = [];
  for (const entry of registry) registerFunction(unique, entry);
  unique.sort((a, b) => a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0);
  // Preserve the identity of the parser-owned registry array.
  registry.splice(0, registry.length, ...unique);
  return registry;
}
