import { CamError } from "../errors";

export type ScanFinding = { rule: string; message: string };

const hardRules: Array<[string, RegExp, string]> = [
  ["private-key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/i, "private key material"],
  ["env-file", /(?:^|\n)\s*(?:export\s+)?[A-Z][A-Z0-9_]{2,}\s*=\s*[^\n]{8,}/, ".env-style credential or configuration dump"],
  ["api-key", /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|gh[opusr]_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16})\b/, "API or cloud access key"],
  ["auth-field", /\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|session[_ -]?cookie|password|passwd|recovery[_ -]?code)\s*[:=]\s*["']?\S{8,}/i, "credential field"],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}={0,2}\b/i, "bearer token"],
  ["sensitive-source", /(?:^|[/\\])(?:\.env(?:\.[\w.-]+)?|id_(?:rsa|ed25519|ecdsa)|credentials(?:\.json)?|\.aws[/\\]credentials)\b/i, "sensitive source path"],
  ["raw-output", /(?:^|\n)(?:tool output|terminal output|stdout|stderr|full conversation|assistant:|system:)\s*[:：]/i, "raw tool output or conversation"],
];

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts.values()].reduce((sum, count) => { const p = count / value.length; return sum - p * Math.log2(p); }, 0);
}

export function scanText(value: string): ScanFinding[] {
  const findings = hardRules.filter(([, rule]) => rule.test(value)).map(([name, , message]) => ({ rule: name, message }));
  const candidates = value.match(/\b[A-Za-z0-9+/_=-]{40,}\b/g) ?? [];
  if (candidates.some((token) => entropy(token) >= 4.5 && /[A-Za-z]/.test(token) && /\d/.test(token))) findings.push({ rule: "high-entropy", message: "high-entropy token-like value" });
  return findings;
}

export function assertSafeText(value: string, field: string): void {
  const findings = scanText(value);
  if (findings.length) throw new CamError("SENSITIVE_CONTENT", `${field} rejected by safety scanner (${[...new Set(findings.map((f) => f.rule))].join(", ")})`);
}

export function assertSafeMemory(item: { statement: string; evidence?: string }): void {
  assertSafeText(item.statement, "statement");
  if (item.evidence) assertSafeText(item.evidence, "evidence");
}
