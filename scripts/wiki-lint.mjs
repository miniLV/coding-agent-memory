#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = process.env.LLM_WIKI_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wikiRoot = path.join(repoRoot, "wiki");
const reviewDir = path.join(repoRoot, ".vault-meta", "reviews");
const markdownReportPath = path.join(reviewDir, "wiki-lint-latest.md");
const jsonReportPath = path.join(reviewDir, "wiki-lint-latest.json");
const strict = process.argv.includes("--strict");
const config = JSON.parse(read(path.join(repoRoot, ".vault-meta", "config.json")) || "{}");
const detailedDaily = config.dailySummaryDetail !== "concise";

const dailyFields = ["date", "lookup_keys", "confidence", "contains_vault_answer"];
const secretEnvAssignment = /\b[A-Z][A-Z0-9_]*(?:API_KEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*["']?([A-Za-z0-9_\-]{12,})/;
const secretPatterns = [
  { code: "secret-anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{10,}\b/ },
  { code: "secret-github-token", pattern: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { code: "secret-aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { code: "secret-private-key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { code: "secret-env-assignment", pattern: secretEnvAssignment },
];
const secretPlaceholderValue = /^(?:your|example|placeholder|dummy|fake|redacted|changeme|replace)/i;
const issues = [];
const stats = { dailyPages: 0, concepts: 0, wikiFiles: 0, promotedRules: 0 };

function relative(file) {
  return path.relative(repoRoot, file).replaceAll(path.sep, "/");
}

function add(severity, code, file, message) {
  issues.push({ severity, code, file: file ? relative(file) : "", message });
}

function read(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function listMarkdown(dir) {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listMarkdown(full));
    if (entry.isFile() && entry.name.endsWith(".md")) files.push(full);
  }
  return files.sort();
}

function parseFrontmatter(text) {
  if (!text.startsWith("---\n")) return { fields: new Map() };
  const end = text.indexOf("\n---", 4);
  if (end === -1) return { fields: new Map() };
  const fields = new Map();
  let current = null;
  for (const line of text.slice(4, end).trimEnd().split("\n")) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (match) {
      current = match[1];
      fields.set(current, match[2] || "");
    } else if (current && /^\s+-\s+/.test(line)) {
      fields.set(current, `${fields.get(current)}\n${line}`);
    }
  }
  return { fields };
}

function section(text, heading) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start === -1) return "";
  const content = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index])) break;
    content.push(lines[index]);
  }
  return content.join("\n").trim();
}

function headingBlocks(text, heading) {
  const content = section(text, heading);
  const lines = content.split(/\r?\n/);
  const blocks = [];
  let current = null;
  for (const line of lines) {
    const match = line.match(/^###\s+(.+)$/);
    if (match) {
      current = { title: match[1].trim(), lines: [] };
      blocks.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return blocks;
}

function headingPreamble(text, heading) {
  const lines = section(text, heading).split(/\r?\n/);
  const firstTopic = lines.findIndex((line) => /^###\s+/.test(line));
  return (firstTopic === -1 ? lines : lines.slice(0, firstTopic)).filter((line) => line.trim());
}

function snapshotEvidenceCards(text) {
  let capture;
  try {
    capture = JSON.parse(text);
  } catch {
    return {
      cards: new Map(),
      duplicateIds: new Set(),
      invalidCards: [],
      captureDate: "",
      evidenceCardCount: 0,
      containsVaultAnswer: null,
      invalidDocument: true,
    };
  }
  const cards = new Map();
  const duplicateIds = new Set();
  const invalidCards = [];
  for (const card of Array.isArray(capture.cards) ? capture.cards : []) {
    const evidenceId = String(card?.evidence_id || "");
    if (cards.has(evidenceId)) duplicateIds.add(evidenceId);
    cards.set(evidenceId, {
      anchor: evidenceId,
      agent: card?.agent,
      sourceFile: card?.source_file,
    });
    if (!/^(?:codex|claude)-[a-z0-9-]+$/.test(evidenceId) || !["Codex", "Claude Code"].includes(card?.agent) || !card?.source_file) {
      invalidCards.push(evidenceId || "missing");
    }
  }
  return {
    cards,
    duplicateIds,
    invalidCards,
    captureDate: String(capture.date || ""),
    evidenceCardCount: Number(capture.evidence_card_count ?? cards.size),
    containsVaultAnswer: typeof capture.contains_vault_answer === "boolean" ? capture.contains_vault_answer : null,
    invalidDocument: capture.snapshot_kind !== "bounded_daily_evidence"
      || !Array.isArray(capture.cards),
  };
}

function collectPages(files) {
  const pages = new Map();
  for (const file of files) {
    const withExtension = relative(file).replace(/^wiki\//, "");
    const withoutExtension = withExtension.replace(/\.md$/, "");
    const base = path.basename(file, ".md");
    pages.set(withExtension, file);
    pages.set(withoutExtension, file);
    if (!pages.has(base)) pages.set(base, file);
  }
  return pages;
}

function extractWikilinks(text) {
  return [...text.matchAll(/\[\[([^\]]+)\]\]/g)]
    .map((match) => match[1].split("|")[0].split("#")[0].trim().replace(/\.md$/, ""))
    .filter(Boolean);
}

function resolveLink(target, pages) {
  const clean = target.replace(/^wiki\//, "").replace(/^\/+/, "");
  return pages.get(clean) || pages.get(path.basename(clean));
}

function checkDailyPages() {
  const dir = path.join(wikiRoot, "sources", "ai-chats");
  const files = listMarkdown(dir).filter((file) => /^\d{4}-\d{2}-\d{2}\.md$/.test(path.basename(file)));
  stats.dailyPages = files.length;

  for (const file of files) {
    const text = read(file);
    const { fields } = parseFrontmatter(text);
    for (const key of dailyFields) {
      if (!fields.has(key)) add("error", "daily-frontmatter", file, `Missing frontmatter field: ${key}.`);
    }
    for (const key of fields.keys()) {
      if (!dailyFields.includes(key)) add("error", "daily-frontmatter-extra", file, `Unexpected frontmatter field: ${key}.`);
    }

    const filenameDate = path.basename(file, ".md");
    if (fields.has("date") && String(fields.get("date")).replace(/^['"]|['"]$/g, "") !== filenameDate) {
      add("error", "daily-date", file, `Frontmatter date must match filename: ${filenameDate}.`);
    }
    if (fields.has("confidence") && !/^(high|medium|low)$/.test(String(fields.get("confidence")).trim())) {
      add("error", "daily-confidence", file, "confidence must be high, medium, or low.");
    }
    if (fields.has("contains_vault_answer") && !/^(true|false)$/.test(String(fields.get("contains_vault_answer")).trim())) {
      add("error", "daily-derived-flag", file, "contains_vault_answer must be true or false.");
    }
    for (const heading of ["摘要", "关键会话", "可复用经验"]) {
      if (!section(text, heading)) add("error", "daily-section", file, `Missing or empty section: ## ${heading}.`);
    }
    if (/(?:\/\.codex\/(?:sessions|archived_sessions)\/|\/\.claude\/projects\/)[^\s)\]"']+\.jsonl/.test(text)) {
      add("error", "daily-raw-session-source", file, "Daily must link capture Evidence Cards, not raw Codex or Claude JSONL paths.");
    }

    const capturePath = path.join(repoRoot, ".vault-meta", "captures", "ai-chats", `${filenameDate}.capture.json`);
    const captureTarget = `../../../.vault-meta/captures/ai-chats/${filenameDate}.capture.json`;
    const capture = read(capturePath);
    const parsedCapture = snapshotEvidenceCards(capture);
    const { cards: captureCards, duplicateIds, invalidCards, captureDate, evidenceCardCount, containsVaultAnswer, invalidDocument } = parsedCapture;
    const topics = headingBlocks(text, "关键会话");
    const dailyContainsVaultAnswer = String(fields.get("contains_vault_answer") || "").trim();
    if (/^(true|false)$/.test(dailyContainsVaultAnswer) && containsVaultAnswer !== null && (dailyContainsVaultAnswer === "true") !== containsVaultAnswer) {
      add("error", "daily-derived-flag", file, `contains_vault_answer must match Capture: expected ${containsVaultAnswer}.`);
    }
    if (!capture) add("error", "daily-capture", file, `Dated capture does not exist: ${relative(capturePath)}.`);
    else if (invalidDocument) add("error", "daily-capture", file, `Dated capture is not a valid Evidence Snapshot: ${relative(capturePath)}.`);
    if (captureDate !== filenameDate) {
      add("error", "daily-capture-date", file, `Evidence Snapshot date must match Daily filename: expected ${filenameDate}, found ${captureDate || "none"}.`);
    }
    for (const evidenceId of duplicateIds) add("error", "daily-capture-card", file, `Dated capture has duplicate Evidence ID: ${evidenceId}.`);
    for (const evidenceId of invalidCards) add("error", "daily-capture-card", file, `Dated capture has malformed Evidence Card: ${evidenceId}.`);
    if (headingPreamble(text, "关键会话").length > 0) {
      add("error", "daily-topic-evidence", file, "## 关键会话 must start with a ### topic; page-wide provenance or preamble is not allowed.");
    }
    if (topics.length === 0) add("error", "daily-topic-evidence", file, "## 关键会话 must contain at least one ### topic with exact Evidence Card links.");
    for (const topic of topics) {
      const firstContent = topic.lines.find((line) => line.trim());
      if (!firstContent?.startsWith("- 证据来源：")) {
        add("error", "daily-topic-evidence", file, `Topic "${topic.title}" must start with - 证据来源：.`);
        continue;
      }
      const links = [...firstContent.matchAll(/\[([^\]]+)\]\(([^)#]+)#([^)]+)\)/g)];
      if (links.length === 0) {
        add("error", "daily-topic-evidence", file, `Topic "${topic.title}" has no linked capture Evidence Card.`);
        continue;
      }
      if (links.length > 3) {
        add("error", "daily-topic-evidence", file, `Topic "${topic.title}" must link one to three Evidence Cards.`);
      }
      const linkedIds = new Set();
      for (const [, label, target, evidenceId] of links) {
        if (target !== captureTarget) {
          add("error", "daily-topic-evidence", file, `Topic "${topic.title}" evidence must use ${captureTarget}, not ${target}.`);
          continue;
        }
        if (linkedIds.has(evidenceId)) add("error", "daily-topic-evidence", file, `Topic "${topic.title}" links Evidence ID more than once: ${evidenceId}.`);
        linkedIds.add(evidenceId);
        const card = captureCards.get(evidenceId);
        if (!card || card.anchor !== evidenceId) {
          add("error", "daily-topic-evidence", file, `Topic "${topic.title}" links missing Evidence ID: ${evidenceId}.`);
          continue;
        }
        if (!card.agent || label !== `${card.agent} · ${evidenceId}`) {
          add("error", "daily-topic-agent", file, `Topic "${topic.title}" must label ${evidenceId} as "${card.agent} · ${evidenceId}".`);
        }
        if (!card.sourceFile) {
          add("error", "daily-topic-evidence", file, `Capture card ${evidenceId} has no original session path.`);
        }
      }
    }
    if (detailedDaily && evidenceCardCount > 0) {
      const body = ["摘要", "关键会话", "可复用经验"].map((heading) => section(text, heading)).join("\n");
      const contentLength = body.replace(/\s/g, "").length;
      if (contentLength < 1200) {
        add("error", "daily-detailed-depth", file, `Detailed Daily is too shallow for ${evidenceCardCount} evidence card(s): ${contentLength}/1200 non-whitespace characters.`);
      }
      const keySessions = section(text, "关键会话");
      for (const [label, pattern] of [
        ["problem or goal", /问题|目标|背景/],
        ["evidence or reasoning", /证据|理由|推理|决定|尝试/],
        ["outcome", /结论|结果|完成|状态/],
        ["impact or follow-up", /影响|后续|未解决|下一步|阻塞/],
      ]) {
        if (!pattern.test(keySessions)) add("error", "daily-detailed-coverage", file, `Detailed Daily key sessions must preserve ${label}.`);
      }
    }
  }
}

function checkWikilinks(files, pages) {
  for (const file of files) {
    for (const link of extractWikilinks(read(file))) {
      const target = resolveLink(link, pages);
      if (!target) add("error", "broken-wikilink", file, `Broken wikilink: [[${link}]].`);
    }
  }
}

function cleanField(value) {
  return String(value || "").trim().replace(/^['"]|['"]$/g, "");
}

function conceptTarget(value) {
  return cleanField(value)
    .replace(/^\[\[|\]\]$/g, "")
    .split("|")[0]
    .split("#")[0]
    .replace(/^wiki\//, "")
    .replace(/^concepts\//, "")
    .replace(/\.md$/, "")
    .trim();
}

function checkConcepts() {
  const files = listMarkdown(path.join(wikiRoot, "concepts"));
  stats.concepts = files.length;
  const parsed = files.map((file) => {
    const text = read(file);
    return { file, text, fields: parseFrontmatter(text).fields };
  });
  const identifiers = new Map();
  const names = new Map();
  for (const { file, fields } of parsed) {
    const stem = path.basename(file, ".md");
    const name = cleanField(fields.get("name"));
    for (const id of [stem, name, `concepts/${stem}`, `concepts/${name}`].filter(Boolean)) {
      if (!identifiers.has(id)) identifiers.set(id, file);
    }
    if (name) {
      if (!names.has(name)) names.set(name, []);
      names.get(name).push(file);
    }
  }

  for (const { file, text, fields } of parsed) {
    const stem = path.basename(file, ".md");
    const name = cleanField(fields.get("name"));
    const description = cleanField(fields.get("description"));
    const asOf = cleanField(fields.get("as_of"));
    const status = cleanField(fields.get("status"));
    const supersededBy = conceptTarget(fields.get("superseded_by"));

    if (!name) add("error", "concept-frontmatter", file, "Missing frontmatter field: name.");
    else if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
      add("error", "concept-name", file, "Concept name must be a lowercase hyphenated slug.");
    } else if (stem !== name) {
      add("error", "concept-name-filename", file, `Concept name must match the filename stem: expected ${name}.md.`);
    }
    if (!description) add("error", "concept-frontmatter", file, "Missing frontmatter field: description.");
    if (!asOf) add("error", "concept-frontmatter", file, "Missing frontmatter field: as_of.");
    else {
      const parsedDate = new Date(`${asOf}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== asOf) {
        add("error", "concept-as-of", file, "as_of must be a valid ISO date (YYYY-MM-DD).");
      }
    }
    if (!status) add("error", "concept-frontmatter", file, "Missing frontmatter field: status.");
    else if (!["current", "stale", "disputed", "superseded"].includes(status)) {
      add("error", "concept-status", file, "status must be current, stale, disputed, or superseded.");
    }
    if (status === "superseded" && !supersededBy) {
      add("error", "concept-superseded-by", file, "superseded Concepts require superseded_by.");
    }
    if (status !== "superseded" && supersededBy) {
      add("error", "concept-superseded-by", file, "superseded_by is only allowed when status is superseded.");
    }
    if (supersededBy) {
      const target = identifiers.get(supersededBy);
      if (!target) {
        add("error", "concept-superseded-by", file, `superseded_by target does not resolve to a Concept: ${supersededBy}.`);
      } else if (target === file) {
        add("error", "concept-superseded-by", file, "A Concept cannot supersede itself.");
      }
    }

    const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    if (!/(sources\/ai-chats|\b20\d{2}-\d{2}-\d{2}\b|evidence|证据)/i.test(body)) {
      add("warning", "concept-missing-evidence", file, "Concept has no obvious Daily evidence link or date.");
    }
  }

  for (const [name, nameFiles] of names) {
    if (nameFiles.length > 1) {
      for (const file of nameFiles) add("error", "concept-duplicate-name", file, `Duplicate Concept name: ${name}.`);
    }
  }
}

function checkSecrets() {
  const files = [
    ...listMarkdown(path.join(wikiRoot, "sources", "ai-chats")),
    ...listMarkdown(path.join(wikiRoot, "concepts")),
  ];
  for (const file of files) {
    const lines = read(file).split(/\r?\n/);
    lines.forEach((line, index) => {
      const matches = secretPatterns.filter(({ pattern }) => pattern.test(line));
      if (matches.length === 0) return;
      const specific = matches.filter(({ code }) => code !== "secret-env-assignment");
      const reported = specific.length > 0 ? specific : matches;
      if (reported.length === 1 && reported[0].code === "secret-env-assignment") {
        const value = line.match(secretEnvAssignment)?.[1] || "";
        if (secretPlaceholderValue.test(value)) return;
      }
      for (const { code } of reported) {
        add("error", code, file, `Possible secret on line ${index + 1}; value not shown.`);
      }
    });
  }
}

function checkBehaviorRules() {
  const file = path.join(wikiRoot, "guardrails", "Agent Behavior Rules.md");
  const text = read(file);
  if (!text) {
    add("error", "missing-behavior-rules", file, "Agent Behavior Rules.md is missing.");
    return;
  }
  const rules = text.split("\n")
    .filter((line) => /^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line))
    .filter((line) => !/No promoted rules yet|Keep at most 10 rules/i.test(line));
  stats.promotedRules = rules.length;
  if (rules.length > 10) add("error", "behavior-rule-cap", file, `Promoted behavior rules exceed cap: ${rules.length}/10.`);
  rules.forEach((rule, index) => {
    if (!/\[\[[^\]]+\]\]|sources\/ai-chats|concepts\//.test(rule)) {
      add("warning", "behavior-rule-evidence", file, `Rule ${index + 1} has no concept or Daily evidence link.`);
    }
  });
}

function checkCoreFiles() {
  for (const name of ["index.md", "log.md"]) {
    const file = path.join(wikiRoot, name);
    if (!read(file).trim()) add("error", "missing-core-file", file, `${name} is missing or empty.`);
  }
}

function renderMarkdown() {
  const groups = Object.fromEntries(["error", "warning", "info"].map((severity) => [
    severity,
    issues.filter((issue) => issue.severity === severity),
  ]));
  const lines = [
    "# Wiki Lint Report",
    "",
    `Generated: ${new Date().toISOString()}`,
    `Repo: ${repoRoot}`,
    "",
    "## Summary",
    "",
    `- Errors: ${groups.error.length}`,
    `- Warnings: ${groups.warning.length}`,
    `- Daily pages: ${stats.dailyPages}`,
    `- Concepts: ${stats.concepts}`,
    `- Promoted behavior rules: ${stats.promotedRules}/10`,
    "",
  ];
  for (const [label, entries] of [["Errors", groups.error], ["Warnings", groups.warning], ["Info", groups.info]]) {
    lines.push(`## ${label}`, "");
    if (entries.length === 0) lines.push("- None", "");
    else {
      for (const issue of entries) {
        const location = issue.file ? ` (${issue.file})` : "";
        lines.push(`- [${issue.code}]${location} ${issue.message}`);
      }
      lines.push("");
    }
  }
  lines.push(
    "## Reconcile Notes",
    "",
    "- Fix deterministic errors before promotion work.",
    "- Apply the provenance and promotion rules from SCHEMA.md.",
    "- For insufficient or disputed evidence, inspect a linked Capture Card before the original session.",
    "",
  );
  return `${lines.join("\n").trimEnd()}\n`;
}

function main() {
  fs.mkdirSync(reviewDir, { recursive: true });
  if (!fs.existsSync(wikiRoot)) add("error", "missing-wiki", wikiRoot, "wiki/ directory is missing.");
  else {
    const files = listMarkdown(wikiRoot);
    stats.wikiFiles = files.length;
    checkCoreFiles();
    checkDailyPages();
    checkWikilinks(files, collectPages(files));
    checkConcepts();
    checkSecrets();
    checkBehaviorRules();
  }

  const report = { generatedAt: new Date().toISOString(), repoRoot, stats, issues };
  fs.writeFileSync(markdownReportPath, renderMarkdown());
  fs.writeFileSync(jsonReportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Wrote ${relative(markdownReportPath)}`);
  console.log(`Errors: ${issues.filter((issue) => issue.severity === "error").length}, warnings: ${issues.filter((issue) => issue.severity === "warning").length}`);
  if (strict && issues.some((issue) => issue.severity === "error")) process.exitCode = 1;
}

main();
