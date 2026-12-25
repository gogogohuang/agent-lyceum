import type { GateFacts } from "./delivery-gate.js";
export type Delivery = { state: string; reason: string; detail: string; next: { text: string; command?: string[] }[]; evidence: { verification: string; review: string; gate: string; head?: string } };
export type DeliveryFacts = { project: string; run: Record<string, unknown>; gate?: GateFacts } & Record<string, any>;
export function deriveDelivery(_f: DeliveryFacts): Delivery {
  return { state: "unset", reason: "", detail: "", next: [], evidence: { verification: "", review: "", gate: "" } };
}
