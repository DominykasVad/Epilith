import { Document } from "yaml";

export function formatYamlScalar(value: string): string {
  // Use core + yaml-1.1 compat so values that plain YAML parsers would read as
  // numbers, booleans, nulls, dates, or syntax tokens are quoted as text.
  const doc = new Document(
    { v: value },
    { schema: "core", compat: "yaml-1.1" },
  );
  const serialized = doc.toString({ lineWidth: 0 });
  const withoutKey = serialized.slice("v: ".length);
  return withoutKey.endsWith("\n") ? withoutKey.slice(0, -1) : withoutKey;
}

export function formatTicketsFlow(tickets: readonly string[]): string {
  return `[${tickets.map((id) => formatYamlScalar(id)).join(", ")}]`;
}
