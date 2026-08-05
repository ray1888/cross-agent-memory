import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { scanText } from "../policy/scanner";

export type AuditLayer = "shared" | "project" | "observation";

type TopicDefinition = {
  id: string;
  label: string;
  patterns: RegExp[];
};

const topics: TopicDefinition[] = [
  { id: "isolated_worktree", label: "Use an isolated worktree for substantial changes", patterns: [/worktree|独立分支|单独.{0,6}分支/i] },
  { id: "real_environment_acceptance", label: "Validate in a real container or product environment", patterns: [/docker|compose|容器/i, /手动.{0,8}(?:测试|回归)|真实环境|整套服务/] },
  { id: "handoff_and_autonomy", label: "Continue autonomously and hand off a verifiable result", patterns: [/直接.{0,6}(?:做|推进|开干)|继续.{0,6}(?:做|推进)|不用.{0,6}(?:问|确认)|交接|handoff|接着做/i] },
  { id: "documentation_flywheel", label: "Turn repeated work into durable documentation and a feedback flywheel", patterns: [/README|AGENTS\.md|文档/i, /飞轮|沉淀|持续迭代|每天.{0,8}(?:洗|整理)/] },
  { id: "visual_quality_control", label: "Convert visual failures into QC rules and rerun generation", patterns: [/QC|quality control|质检|验收规则/i, /重跑|重新生成|视觉|图片|图像/] },
  { id: "configurable_product_rules", label: "Make changing product rules configurable and observable", patterns: [/可配置|配置化|不要.{0,6}写死|hard.?cod/i, /可观测|日志|审计|状态/i] },
  { id: "skill_application_boundary", label: "Keep reusable capabilities in skills and product UI or workers in the app layer", patterns: [/skill/i, /(?:web|worker|frontend|前端|网页).{0,20}(?:app|应用|产品)|(?:app|应用|产品).{0,20}(?:web|worker|frontend|前端|网页)/i] },
  { id: "external_api_test_double", label: "Use test doubles for expensive or unstable external APIs in CI", patterns: [/mock|stub|测试替身/i, /外部 API|external API|昂贵|不稳定|CI/i] },
];

type CursorMessage = { role?: unknown; message?: { content?: unknown } };
type EvidenceKind = "user_query" | "plain_user_text" | "mixed";
type Evidence = { project: string; conversation_id: string; source: string; evidence_kind: EvidenceKind };
type AuditError = { code: "ROOT_NOT_FOUND" | "ROOT_NOT_DIRECTORY" | "UNRECOGNIZED_LAYOUT" | "READ_ERROR" | "PARSE_ERROR"; path?: string; count: number; message: string };

export type CursorAuditTopic = {
  id: string;
  label: string;
  recommended_layer: AuditLayer;
  conversation_count: number;
  project_count: number;
  evidence_quality: "none" | "plain" | "tagged" | "mixed";
  evidence: Evidence[];
};

export type CursorAuditReport = {
  format: "cross-agent-memory-cursor-audit-v2";
  status: "complete" | "partial";
  source_root: string;
  generated_at: string;
  coverage: { discovered_jsonl: number; processed_main_conversations: number; failed_files: number; parsed_records: number; malformed_records: number };
  errors: AuditError[];
  inventory: {
    main_conversations: number;
    subagent_transcripts: number;
    projects: number;
    user_text_characters: number;
    sensitive_conversations_redacted: number;
    sensitive_message_blocks_excluded: number;
    injected_message_blocks_excluded: number;
    parse_errors: number;
  };
  policy: { primary_evidence: string; subagent_handling: string; injected_handling: string; sensitive_handling: string; layer_rules: string; output_contains_raw_messages: false };
  topics: CursorAuditTopic[];
};

type ProjectRoot = { id: string; path: string };
type Transcript = { project: string; conversationId: string; file: string; source: string; subagent: boolean };

function jsonlFiles(root: string, project: string, transcriptRoot: string, errors: AuditError[]): string[] {
  const result: string[] = [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    const nested = relative(transcriptRoot, root).split("\\").join("/");
    errors.push({ code: "READ_ERROR", path: `${project}/agent-transcripts${nested ? `/${nested}` : ""}`, count: 1, message: "Could not enumerate transcript directory" });
    return result;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...jsonlFiles(path, project, transcriptRoot, errors));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) result.push(path);
  }
  return result;
}

function discoverProjects(root: string): { projects: ProjectRoot[]; errors: AuditError[] } {
  if (!existsSync(root)) return { projects: [], errors: [{ code: "ROOT_NOT_FOUND", count: 1, message: "Cursor transcript root does not exist" }] };
  try {
    if (!lstatSync(root).isDirectory()) return { projects: [], errors: [{ code: "ROOT_NOT_DIRECTORY", count: 1, message: "Cursor transcript root is not a directory" }] };
  } catch {
    return { projects: [], errors: [{ code: "READ_ERROR", count: 1, message: "Could not inspect Cursor transcript root" }] };
  }
  const transcriptRoot = join(root, "agent-transcripts");
  try {
    if (existsSync(transcriptRoot) && lstatSync(transcriptRoot).isDirectory()) return { projects: [{ id: basename(root), path: root }], errors: [] };
  } catch {
    return { projects: [], errors: [{ code: "READ_ERROR", path: "agent-transcripts", count: 1, message: "Could not inspect transcript directory" }] };
  }
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return { projects: [], errors: [{ code: "READ_ERROR", count: 1, message: "Could not enumerate Cursor transcript root" }] };
  }
  const projects: ProjectRoot[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const projectRoot = join(root, entry.name);
    const projectTranscripts = join(projectRoot, "agent-transcripts");
    try {
      if (existsSync(projectTranscripts) && lstatSync(projectTranscripts).isDirectory()) projects.push({ id: entry.name, path: projectRoot });
    } catch {
      return { projects, errors: [{ code: "READ_ERROR", path: `${entry.name}/agent-transcripts`, count: 1, message: "Could not inspect transcript directory" }] };
    }
  }
  if (projects.length) return { projects, errors: [] };
  if (entries.length === 0) return { projects: [], errors: [] };
  return { projects: [], errors: [{ code: "UNRECOGNIZED_LAYOUT", count: 1, message: "Expected a .cursor/projects root or a project directory containing agent-transcripts" }] };
}

function transcriptFor(project: ProjectRoot, file: string): Transcript {
  const source = relative(project.path, file).split("\\").join("/");
  const parts = source.split("/");
  const transcriptIndex = parts.indexOf("agent-transcripts");
  const conversationId = parts[transcriptIndex + 1] || basename(file, ".jsonl");
  return { project: project.id, conversationId, file, source, subagent: parts.includes("subagents") };
}

const injectedMarkup = /<\/?(?:mcp_instructions|available_skills|environment_context|project_memory|project-memory|session_restore|system_reminder|rules|user_info|agent_transcripts|hook[^>]*)\b/i;
const injectedProse = /^(?:\s*(?:MCP (?:metadata|instructions)|hook (?:output|context)|session (?:restore|context)|project[- ]memory)\s*[:：])/i;

function extractText(text: string): Array<{ text: string; kind: Exclude<EvidenceKind, "mixed"> }> {
  const queries = [...text.matchAll(/<user_query(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/user_query>/gi)]
    .map((match) => match[1]?.trim() ?? "")
    .filter(Boolean)
    .map((value) => ({ text: value, kind: "user_query" as const }));
  if (queries.length) return queries;
  const trimmed = text.trim();
  if (!trimmed || injectedMarkup.test(trimmed) || injectedProse.test(trimmed) || /^<[^>]+>[\s\S]*<\/[^>]+>$/.test(trimmed)) return [];
  return [{ text: trimmed, kind: "plain_user_text" }];
}

function textBlocks(message: CursorMessage): { accepted: Array<{ text: string; kind: EvidenceKind }>; excluded: number } {
  if (message.role !== "user") return { accepted: [], excluded: 0 };
  const content = message.message?.content;
  const values: string[] = [];
  if (typeof content === "string") values.push(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const value = block as { type?: unknown; text?: unknown };
      if (value.type === "text" && typeof value.text === "string") values.push(value.text);
    }
  }
  const accepted: Array<{ text: string; kind: Exclude<EvidenceKind, "mixed"> }> = [];
  let excluded = 0;
  for (const value of values) {
    const extracted = extractText(value);
    if (extracted.length) accepted.push(...extracted);
    else excluded += 1;
  }
  return { accepted, excluded };
}

function recommendedLayer(conversations: number, projects: number): AuditLayer {
  if (projects >= 2 && conversations >= 2) return "shared";
  if (projects === 1 && conversations >= 2) return "project";
  return "observation";
}

function errorSummary(errors: AuditError[]): AuditError[] {
  const grouped = new Map<string, AuditError>();
  for (const error of errors) {
    const key = `${error.code}\0${error.path ?? ""}\0${error.message}`;
    const current = grouped.get(key);
    if (current) current.count += error.count;
    else grouped.set(key, { ...error });
  }
  return [...grouped.values()].sort((a, b) => `${a.code}:${a.path ?? ""}`.localeCompare(`${b.code}:${b.path ?? ""}`));
}

export function auditCursorHistory(inputRoot: string, now = new Date()): CursorAuditReport {
  const root = resolve(inputRoot);
  const discovery = discoverProjects(root);
  const errors: AuditError[] = [...discovery.errors];
  const transcripts = discovery.projects.flatMap((project) => {
    const transcriptRoot = join(project.path, "agent-transcripts");
    return jsonlFiles(transcriptRoot, project.id, transcriptRoot, errors).map((file) => transcriptFor(project, file));
  });
  const main = transcripts.filter(({ subagent }) => !subagent);
  const conversations = new Map<string, { project: string; conversationId: string; sources: string[]; text: string; kinds: Set<EvidenceKind>; sensitive: boolean }>();
  let parsedRecords = 0, malformedRecords = 0, failedFiles = 0, sensitiveBlocks = 0, injectedBlocks = 0;

  for (const transcript of main) {
    const key = `${transcript.project}\0${transcript.conversationId}`;
    const conversation = conversations.get(key) ?? { project: transcript.project, conversationId: transcript.conversationId, sources: [], text: "", kinds: new Set<EvidenceKind>(), sensitive: false };
    conversation.sources.push(transcript.source);
    let fileFailed = false;
    try {
      for (const [index, line] of readFileSync(transcript.file, "utf8").split("\n").entries()) {
        if (!line.trim()) continue;
        try {
          const extracted = textBlocks(JSON.parse(line) as CursorMessage);
          parsedRecords += 1;
          injectedBlocks += extracted.excluded;
          for (const block of extracted.accepted) {
            if (scanText(block.text).length) {
              conversation.sensitive = true;
              sensitiveBlocks += 1;
            } else {
              conversation.text += `${block.text}\n`;
              conversation.kinds.add(block.kind);
            }
          }
        } catch {
          malformedRecords += 1;
          fileFailed = true;
          errors.push({ code: "PARSE_ERROR", path: `${transcript.project}/${transcript.source}:${index + 1}`, count: 1, message: "Invalid JSONL record" });
        }
      }
    } catch {
      fileFailed = true;
      errors.push({ code: "READ_ERROR", path: `${transcript.project}/${transcript.source}`, count: 1, message: "Could not read transcript" });
    }
    if (fileFailed) failedFiles += 1;
    conversations.set(key, conversation);
  }

  const matches = new Map<string, Evidence[]>();
  for (const topic of topics) matches.set(topic.id, []);
  for (const conversation of conversations.values()) {
    for (const topic of topics) {
      if (!topic.patterns.every((pattern) => pattern.test(conversation.text))) continue;
      const kind: EvidenceKind = conversation.kinds.size > 1 ? "mixed" : conversation.kinds.has("user_query") ? "user_query" : "plain_user_text";
      matches.get(topic.id)!.push({ project: conversation.project, conversation_id: conversation.conversationId, source: conversation.sources.sort()[0]!, evidence_kind: kind });
    }
  }

  const summarizedErrors = errorSummary(errors);
  return {
    format: "cross-agent-memory-cursor-audit-v2",
    status: summarizedErrors.length ? "partial" : "complete",
    source_root: root,
    generated_at: now.toISOString(),
    coverage: { discovered_jsonl: transcripts.length, processed_main_conversations: conversations.size, failed_files: failedFiles, parsed_records: parsedRecords, malformed_records: malformedRecords },
    errors: summarizedErrors,
    inventory: {
      main_conversations: conversations.size,
      subagent_transcripts: transcripts.filter(({ subagent }) => subagent).length,
      projects: discovery.projects.length,
      user_text_characters: [...conversations.values()].reduce((sum, value) => sum + value.text.length, 0),
      sensitive_conversations_redacted: [...conversations.values()].filter(({ sensitive }) => sensitive).length,
      sensitive_message_blocks_excluded: sensitiveBlocks,
      injected_message_blocks_excluded: injectedBlocks,
      parse_errors: malformedRecords,
    },
    policy: {
      primary_evidence: "trusted <user_query> content or conservative plain user text from main conversations",
      subagent_handling: "counted in inventory but excluded from preference evidence",
      injected_handling: "known MCP, hook, session-restore, project-memory, and other tagged wrappers are excluded",
      sensitive_handling: "exclude every message block flagged by scanText, including sensitive-source and raw-output",
      layer_rules: "shared requires evidence in at least two projects; project requires at least two conversations in one project; all other candidates remain observations",
      output_contains_raw_messages: false,
    },
    topics: topics.map((topic) => {
      const evidence = matches.get(topic.id)!.sort((a, b) => `${a.project}\0${a.conversation_id}\0${a.source}`.localeCompare(`${b.project}\0${b.conversation_id}\0${b.source}`));
      const projectCount = new Set(evidence.map(({ project }) => project)).size;
      const kinds = new Set(evidence.map(({ evidence_kind }) => evidence_kind));
      const evidenceQuality: CursorAuditTopic["evidence_quality"] = evidence.length === 0 ? "none" : kinds.size > 1 || kinds.has("mixed") ? "mixed" : kinds.has("user_query") ? "tagged" : "plain";
      return { id: topic.id, label: topic.label, recommended_layer: recommendedLayer(evidence.length, projectCount), conversation_count: evidence.length, project_count: projectCount, evidence_quality: evidenceQuality, evidence };
    }).sort((a, b) => b.conversation_count - a.conversation_count || a.id.localeCompare(b.id)),
  };
}
