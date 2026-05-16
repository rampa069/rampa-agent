import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

const WORKSPACE = process.env.GITHUB_WORKSPACE || process.cwd();
const API_BASE = process.env.ZAI_API_BASE || 'https://api.z.ai/api/paas/v4';
const API_KEY = process.env.ZAI_API_KEY;
const MODEL = process.env.ZAI_MODEL || 'glm-5.1';
const MAX_TURNS = parseInt(process.env.MAX_TURNS || '50', 10);
const MAX_TOOL_OUTPUT = 50000;

if (!API_KEY) {
  console.error('ZAI_API_KEY is required');
  process.exit(1);
}

function trunc(s, max = MAX_TOOL_OUTPUT) {
  const str = String(s);
  return str.length > max ? str.slice(0, max) + `\n... truncated (${str.length} total chars)` : str;
}

function run(cmd, timeout = 120_000) {
  try {
    const out = execSync(cmd, {
      cwd: WORKSPACE,
      timeout,
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
    });
    return { ok: true, stdout: out };
  } catch (e) {
    const parts = [];
    if (e.stdout) parts.push(e.stdout);
    if (e.stderr) parts.push(e.stderr);
    return { ok: false, stdout: parts.join('\n'), code: e.status };
  }
}

function safe(p) {
  const full = resolve(WORKSPACE, p);
  if (!full.startsWith(WORKSPACE)) throw new Error('path outside workspace');
  return full;
}

const handlers = {
  bash({ command, timeout: ms }) {
    const r = run(command, ms || 120_000);
    let out = r.stdout || '';
    if (!r.ok) out += `\n[exit ${r.code}]`;
    return trunc(out.trim() || '(no output)');
  },

  read_file({ path, offset, limit }) {
    try {
      const content = readFileSync(safe(path), 'utf-8');
      const lines = content.split('\n');
      const start = Math.max(0, (offset || 1) - 1);
      const end = limit ? start + limit : lines.length;
      return trunc(lines.slice(start, end).map((l, i) => `${start + i + 1}: ${l}`).join('\n'));
    } catch (e) { return `Error: ${e.message}`; }
  },

  write_file({ path, content }) {
    try {
      const full = safe(path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf-8');
      return `OK: wrote ${content.length} chars to ${path}`;
    } catch (e) { return `Error: ${e.message}`; }
  },

  edit_file({ path, old_string, new_string, replace_all }) {
    try {
      const full = safe(path);
      let content = readFileSync(full, 'utf-8');
      if (!content.includes(old_string)) return `Error: old_string not found in ${path}`;
      const count = content.split(old_string).length - 1;
      if (!replace_all && count > 1) return `Error: old_string found ${count} times; use replace_all`;
      content = replace_all ? content.replaceAll(old_string, new_string) : content.replace(old_string, new_string);
      writeFileSync(full, content, 'utf-8');
      return `OK: replaced ${replace_all ? count : 1} occurrence(s) in ${path}`;
    } catch (e) { return `Error: ${e.message}`; }
  },

  list_directory({ path, pattern }) {
    try {
      const dir = safe(path || '.');
      if (pattern) {
        const r = run(`find "${dir}" -type f -name "${pattern}" | head -200`);
        return r.ok ? trunc(r.stdout) : `Error: ${r.stdout}`;
      }
      const entries = readdirSync(dir, { withFileTypes: true });
      return entries.map(e => e.isDirectory() ? e.name + '/' : e.name).join('\n') || '(empty)';
    } catch (e) { return `Error: ${e.message}`; }
  },

  search_content({ pattern, include, path }) {
    const dir = safe(path || '.');
    let cmd = `grep -rn "${pattern}" "${dir}" | head -200`;
    if (include) cmd = `grep -rn --include="${include}" "${pattern}" "${dir}" | head -200`;
    const r = run(cmd);
    return r.ok ? trunc(r.stdout) : 'No matches found';
  },
};

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Execute a bash command. Use for git, gh CLI, dotnet, npm, curl, and all shell operations.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Bash command to run' },
          timeout: { type: 'number', description: 'Timeout in ms (default 120000)' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read file contents with line numbers.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to workspace root' },
          offset: { type: 'number', description: 'Start line (1-indexed)' },
          limit: { type: 'number', description: 'Max lines (default 2000)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to workspace root' },
          content: { type: 'string', description: 'File content' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact string in a file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to workspace root' },
          old_string: { type: 'string', description: 'Exact string to find' },
          new_string: { type: 'string', description: 'Replacement string' },
          replace_all: { type: 'boolean', description: 'Replace all occurrences (default false)' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: 'List directory contents or find files by glob pattern.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (default ".")' },
          pattern: { type: 'string', description: 'Glob like "*.ts" or "**/*.cs"' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_content',
      description: 'Search files for a regex pattern (grep).',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex pattern' },
          include: { type: 'string', description: 'File filter like "*.cs"' },
          path: { type: 'string', description: 'Directory to search (default ".")' },
        },
        required: ['pattern'],
      },
    },
  },
];

async function callAPI(messages) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${API_BASE}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${API_KEY}`,
          'Accept-Language': 'en-US,en',
        },
        body: JSON.stringify({
          model: MODEL,
          messages,
          tools: TOOLS,
          tool_choice: 'auto',
          temperature: 0.7,
          max_tokens: 16384,
        }),
      });

      if (!res.ok) {
        const err = await res.text();
        if (res.status === 429 && attempt < 2) {
          const wait = (attempt + 1) * 5;
          console.log(`Rate limited, retrying in ${wait}s...`);
          await new Promise(r => setTimeout(r, wait * 1000));
          continue;
        }
        throw new Error(`API ${res.status}: ${err}`);
      }

      return await res.json();
    } catch (e) {
      if (attempt === 2) throw e;
      console.log(`Attempt ${attempt + 1} failed: ${e.message}, retrying...`);
      await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

async function runAgent(systemPrompt, userMessage) {
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userMessage },
  ];

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    console.log(`--- Turn ${turn + 1}/${MAX_TURNS} ---`);

    const data = await callAPI(messages);
    const choice = data.choices?.[0];
    if (!choice) throw new Error('No choices in API response');

    const msg = choice.message;
    messages.push({
      role: 'assistant',
      content: msg.content || '',
      ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}),
    });

    if (msg.content) {
      console.log(`Assistant: ${msg.content.slice(0, 500)}`);
    }

    if (!msg.tool_calls?.length) {
      console.log('Done (no more tool calls).');
      return msg.content || '';
    }

    for (const tc of msg.tool_calls) {
      const args = typeof tc.function.arguments === 'string'
        ? JSON.parse(tc.function.arguments)
        : tc.function.arguments;

      console.log(`Tool: ${tc.function.name}(${JSON.stringify(args).slice(0, 300)})`);

      let result;
      try {
        result = handlers[tc.function.name]?.(args) ?? `Unknown tool: ${tc.function.name}`;
      } catch (e) {
        result = `Tool error: ${e.message}`;
      }

      console.log(`Result (${result.length} chars): ${result.slice(0, 200)}`);
      messages.push({ role: 'tool', tool_call_id: tc.id, content: result });
    }
  }

  console.log(`Max turns (${MAX_TURNS}) reached.`);
  return 'Max turns reached.';
}

function buildUserMessage() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !existsSync(eventPath)) {
    return process.env.AGENT_USER_MESSAGE || 'No event context.';
  }

  const ev = JSON.parse(readFileSync(eventPath, 'utf-8'));
  const name = process.env.GITHUB_EVENT_NAME || 'unknown';
  const repo = process.env.GITHUB_REPOSITORY || 'unknown';
  const actor = ev.sender?.login || process.env.GITHUB_ACTOR || 'unknown';

  const lines = [`Event: ${name}`, `Repo: ${repo}`, `Actor: @${actor}`];

  if (ev.issue) {
    lines.push(`Issue #${ev.issue.number}: ${ev.issue.title}`);
    if (ev.issue.body) lines.push(`Issue body:\n${ev.issue.body.slice(0, 3000)}`);
  }
  if (ev.pull_request) {
    lines.push(`PR #${ev.pull_request.number}: ${ev.pull_request.title}`);
  }
  if (ev.comment) {
    lines.push(`Comment by @${ev.comment.user?.login || 'unknown'}:\n${(ev.comment.body || '').slice(0, 3000)}`);
  }
  if (ev.review) {
    lines.push(`Review by @${ev.review.user?.login || 'unknown'}:\n${(ev.review.body || '').slice(0, 3000)}`);
  }

  return lines.join('\n');
}

async function main() {
  const systemPrompt = process.env.AGENT_SYSTEM_PROMPT;
  if (!systemPrompt) {
    console.error('AGENT_SYSTEM_PROMPT env var is required');
    process.exit(1);
  }

  const userMessage = buildUserMessage();
  console.log(`=== rampa-agent | model=${MODEL} max_turns=${MAX_TURNS} ===`);
  console.log(`Context:\n${userMessage.slice(0, 800)}`);

  const result = await runAgent(systemPrompt, userMessage);
  console.log(`=== rampa-agent finished ===`);
  console.log(result.slice(0, 2000));
}

main().catch(e => {
  console.error('rampa-agent failed:', e);
  process.exit(1);
});
