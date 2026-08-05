import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { scanText } from "../policy/scanner";

type Layer = "global" | "project" | "observation";

type TopicDefinition = {
  id: string;
  label: string;
  layer: Layer;
  patterns: RegExp[];
};

const topics: TopicDefinition[] = [
  {
    id: "isolated_worktree",
    label: "Use an isolated worktree for substantial changes",
    layer: "global",
    patterns: [/worktree|独立分支|单独.{0,6}分支/i],
  },
  {
    id: "real_environment_acceptance",
    label: "Validate in a real container or product environment",
    layer: "global",
    patterns: [/docker|compose|容器/i, /手动.{0,8}(?:测试|回归)|真实环境|整套服务/],
  },
  {
    id: "handoff_and_autonomy",
    label: "Continue autonomously and hand off a verifiable result",
    layer: "global",
    patterns: [/直接.{0,6}(?:做|推进|开干)|继续.{0,6}(?:做|推进)|不用.{0,6}(?:问|确认)|交接|handoff|接着做/i],
  },
  {
    id: "documentation_flywheel",
    label: "Turn repeated work into durable documentation and a feedback flywheel",
    layer: "global",
    patterns: [/README|AGENTS\.md|文档/i, /飞轮|沉淀|持续迭代|每天.{0,8}(?:洗|整理)/],
  },
  {
    id: "visual_quality_control",
    label: "Convert visual failures into QC rules and rerun generation",
    layer: "project",
    patterns: [/QC|quality control|质检|验收规则/i, /重跑|重新生成|视觉|图片|图像/],
  },
  {
    id: "configurable_product_rules",
    label: "Make changing product rules configurable and observable",
    layer: "global",
    patterns: [/可配置|配置化|不要.{0,6}写死|hard.?cod/i, /可观测|日志|审计|状态/i],
  },
  {
    id: "skill_application_boundary",
    label: "Keep reusable capabilities in skills and product UI or workers in the app layer",
    layer: "global",
    patterns: [/skill/i, /(?:web|worker|frontend|前端|网页).{0,20}(?:app|应用|产品)|(?:app|应用|产品).{0,20}(?:web|worker|frontend|前端|网页)/i],
  },
  {
    id: "external_api_test_double",
    label: "Use test doubles for expensive or unstable external APIs in CI",
    layer: "observation",
    patterns: [/mock|stub|测试替身/i, /外部 API|external API|昂贵|不稳定|CI/i],
  },
];

type CursorMessage = {
  role?: unknown;
  message?: { content?: unknown };
};

export type CursorAuditTopic = {
  id: string;
  label: string;
  recommended_layer: Layer;
  conversation_count: number;
  project_count: number;
  evidence_conversation_ids: string[];
};

export type CursorAuditReport = {
  format: "cross-agent-memory-cursor-audit-v1";
  source_root: string;
  generated_at: string;
  inventory: {
    main_conversations: number;
    subagent_transcripts: number;
    projects: number;
    user_text_characters: number;
    sensitive_conversations_redacted: number;
    sensitive_message_blocks_excluded: number;
    parse_errors: number;
  };
  policy: {
    primary_evidence: string;
    subagent_handling: string;
    sensitive_handling: string;
    output_contains_raw_messages: false;
  };
  topics: CursorAuditTopic[];
};

function filesRecursively(root: string): string[] {
  if (!existsSync(root)) return [];
  const result: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...filesRecursively(path));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) result.push(path);
  }
  return result;
}

function textBlocks(message: CursorMessage): string[] {
  if (message.role !== "user") return [];
  const content = message.message?.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    if (!block || typeof block !== "object") return [];
    const value = block as { type?: unknown; text?: unknown };
    if (value.type !== "text" || typeof value.text !== "string") return [];
    const queries = [...value.text.matchAll(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/g)].map((match) => match[1] ?? "");
    return queries.length ? queries : [value.text];
  });
}

function projectId(root: string, file: string): string {
  const parts = relative(root, file).split(/[\\/]/);
  const transcript = parts.indexOf("agent-transcripts");
  return transcript > 0 ? parts.slice(0, transcript).join("/") : dirname(relative(root, file));
}

export function auditCursorHistory(root: string, now = new Date()): CursorAuditReport {
  const files = filesRecursively(root).sort();
  const main = files.filter((path) => !path.split(/[\\/]/).includes("subagents"));
  const subagents = files.length - main.length;
  const projects = new Set<string>();
  const sensitive = new Set<string>();
  const matches = new Map<string, Map<string, string>>();
  let userCharacters = 0;
  let parseErrors = 0;
  let sensitiveBlocks = 0;
  const credentialRules = new Set(["private-key", "env-file", "api-key", "auth-field", "bearer", "high-entropy"]);

  for (const topic of topics) matches.set(topic.id, new Map());
  for (const file of main) {
    const conversationId = basename(file, ".jsonl");
    const project = projectId(root, file);
    projects.add(project);
    let userText = "";
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        for (const block of textBlocks(JSON.parse(line) as CursorMessage)) {
          if (scanText(block).some(({ rule }) => credentialRules.has(rule))) {
            sensitive.add(conversationId);
            sensitiveBlocks += 1;
          } else {
            userText += `${block}\n`;
          }
        }
      } catch {
        parseErrors += 1;
      }
    }
    userCharacters += userText.length;
    for (const topic of topics) {
      if (topic.patterns.every((pattern) => pattern.test(userText))) matches.get(topic.id)!.set(conversationId, project);
    }
  }

  return {
    format: "cross-agent-memory-cursor-audit-v1",
    source_root: root,
    generated_at: now.toISOString(),
    inventory: {
      main_conversations: main.length,
      subagent_transcripts: subagents,
      projects: projects.size,
      user_text_characters: userCharacters,
      sensitive_conversations_redacted: sensitive.size,
      sensitive_message_blocks_excluded: sensitiveBlocks,
      parse_errors: parseErrors,
    },
    policy: {
      primary_evidence: "user text from main conversations only",
      subagent_handling: "counted in inventory but excluded from preference evidence",
      sensitive_handling: "exclude only message blocks flagged by the safety scanner; retain other safe user-query blocks from the conversation",
      output_contains_raw_messages: false,
    },
    topics: topics.map((topic) => {
      const evidence = matches.get(topic.id)!;
      return {
        id: topic.id,
        label: topic.label,
        recommended_layer: topic.layer,
        conversation_count: evidence.size,
        project_count: new Set(evidence.values()).size,
        evidence_conversation_ids: [...evidence.keys()].sort(),
      };
    }).sort((a, b) => b.conversation_count - a.conversation_count || a.id.localeCompare(b.id)),
  };
}
