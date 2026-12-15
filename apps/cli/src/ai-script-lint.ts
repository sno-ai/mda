/** Static validation of legacy ai-script JSON blocks; never executes prompts. */
export type ScriptIssue = { line: number; code: string; message: string };
export type ModelPolicy = Record<string, readonly string[]>;
type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** JSON.parse silently collapses duplicate object keys. Check decoded keys at each object depth. */
export function parseUniqueJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  const tokens = text.match(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]|[^\s{}\[\]:,]+/g) ?? [];
  const stack: (Set<string> | null)[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (token.startsWith('"') && tokens[i + 1] === ':') {
      const keys = stack[stack.length - 1];
      const key = JSON.parse(token) as string;
      if (keys?.has(key)) throw new Error('Duplicate JSON key');
      keys?.add(key);
    }
  }
  return parsed;
}

export function parseModelPolicy(value: unknown): ModelPolicy {
	if (!isObject(value) || !Object.keys(value).length) throw new Error('Policy must map provider names to non-empty arrays of model names');
	const policy: ModelPolicy = Object.create(null);
	for (const [provider, models] of Object.entries(value)) {
		if (!nonempty(provider) || !Array.isArray(models) || !models.length || !models.every(nonempty)) {
			throw new Error(`Invalid model policy entry for ${provider}`);
		}
		policy[provider] = models;
	}
	return policy;
}

export function lintAiScripts(text: string, policy?: ModelPolicy): { blocks: number; issues: ScriptIssue[] } {
	const issues: ScriptIssue[] = [];
	const ids = new Set<string>();
	const lines = text.split(/\r\n|\n/);
	const validated: JsonObject[] = [];
	if (/\r(?!\n)/.test(text) || text.startsWith('\uFEFF')) return { blocks: 0, issues: [{ line: 1, code: 'input.ai_script_line_endings', message: 'Legacy lint requires LF or CRLF without BOM' }] };
	let blocks = 0;
	let index = 0;
	const recognized = new Set<number>();
	if (lines[0] === '---') {
		const end = lines.indexOf('---', 1);
		if (end < 0) return { blocks, issues: [{ line: 1, code: 'input.ai_script_frontmatter', message: 'Unterminated frontmatter' }] };
		index = end + 1;
	}
	let fence: { char: string; length: number; line: number; script: boolean; body: string[] } | undefined;
	let comment = false;
	for (; index < lines.length; index++) {
		const line = lines[index]!;
		if (fence) {
			const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
			if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
				if (fence.script) {
					const body = fence.body.join('\n');
					if (!/^```[ \t]*$/.test(line)) issue(fence.line, 'legacy_closer', 'Use exactly three closing backticks');
					if (fence.char === '`' && body.includes('```')) issue(fence.line, 'ambiguous_fence', 'Embedded backtick fence may truncate the legacy extractor');
					validate(body, fence.line);
				}
				fence = undefined;
			} else if (fence.script) fence.body.push(line);
			continue;
		}
		// Ignore fences inside a standalone HTML comment (common documentation examples).
		if (comment || /^ {0,3}<!--/.test(line)) {
			comment = !line.includes('-->');
			continue;
		}
		const open = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
		if (!open || (open[1]![0] === '`' && open[2]!.includes('`'))) continue;
		const script = open[2]!.trim().split(/\s+/)[0] === 'ai-script';
		if (script && line !== '```ai-script') issue(index + 1, 'legacy_opener', 'Use exactly three backticks followed by ai-script and a newline');
		fence = { char: open[1]![0]!, length: open[1]!.length, line: index + 1, script, body: [] };
		if (script) { blocks++; recognized.add(index + 1); }
	}
	// Reject every script-looking opener outside the canonical top-level grammar.
	// The legacy extractor searches raw text, including comments and nested fences.
	for (let i = 0; i < lines.length; i++) {
		if (/(?:`{3,}|~{3,})[ \t]*ai-script(?:\s|$)/.test(lines[i]!) && !recognized.has(i + 1)) {
			issue(i + 1, 'ambiguous_fence', 'ai-script opener outside supported top-level fence; remove or normalize it');
		}
	}
	if (fence?.script) issue(fence.line, 'unterminated', 'Unterminated ai-script fence');
	// The legacy parser strips frontmatter, then matches raw backtick fences.
	// A successful lint must agree on count and decoded values, not just Markdown syntax.
	const legacyBody = text.replace(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/, '');
	const legacy: unknown[] = [];
	for (const match of legacyBody.matchAll(/```ai-script\r?\n([\s\S]*?)```/g)) {
		try { legacy.push(JSON.parse(match[1]!.trim())); }
		catch { issue(1, 'legacy_json', 'Legacy extractor finds malformed JSON'); }
	}
	if (legacy.length !== blocks || JSON.stringify(legacy) !== JSON.stringify(validated))
		issue(1, 'legacy_mismatch', 'Validated script blocks differ from the legacy extractor');
	return { blocks, issues };

	function issue(line: number, code: string, message: string) { issues.push({ line, code: `input.ai_script_${code}`, message }); }
	function validate(body: string, line: number) {
		let parsed: unknown;
		try { parsed = parseUniqueJson(body); }
		catch { issue(line, 'json', 'Invalid or duplicate-key JSON in ai-script block'); return; }
		if (!isObject(parsed)) { issue(line, 'object', 'ai-script must contain a JSON object'); return; }
		validated.push(parsed);
		for (const key of ['script-id', 'prompt']) {
			if (!nonempty(parsed[key])) issue(line, 'required', `${key} must be a non-empty string`);
		}
		if (nonempty(parsed['script-id'])) {
			if (ids.has(parsed['script-id'])) issue(line, 'duplicate', `Duplicate script-id: ${parsed['script-id']}`);
			ids.add(parsed['script-id']);
		}
		for (const key of ['provider', 'model-name', 'system-prompt', 'runtime-env', 'output-format', 'interactive-type', 'interactive-label', 'interactive-placeholder']) {
			if (Object.hasOwn(parsed, key) && typeof parsed[key] !== 'string') issue(line, 'type', `${key} must be a string`);
		}
		for (const key of ['auto-run', 'stream']) {
			if (Object.hasOwn(parsed, key) && typeof parsed[key] !== 'boolean') issue(line, 'type', `${key} must be a boolean`);
		}
		if (Object.hasOwn(parsed, 'priority') && !['high', 'medium', 'low'].includes(parsed.priority as string)) {
			issue(line, 'type', 'priority must be high, medium or low');
		}
		if (Object.hasOwn(parsed, 'retry-times') && (typeof parsed['retry-times'] !== 'number' || !Number.isSafeInteger(parsed['retry-times']) || parsed['retry-times'] < 0)) {
			issue(line, 'type', 'retry-times must be a non-negative integer');
		}
		if (Object.hasOwn(parsed, 'output-schema') && !isObject(parsed['output-schema'])) issue(line, 'type', 'output-schema must be an object');
		if (Object.hasOwn(parsed, 'parameters')) {
			if (!isObject(parsed.parameters)) issue(line, 'type', 'parameters must be an object');
			else {
				const p = parsed.parameters;
				if (Object.hasOwn(p, 'temperature') && (typeof p.temperature !== 'number' || !Number.isFinite(p.temperature))) issue(line, 'type', 'parameters.temperature must be a finite number');
				if (Object.hasOwn(p, 'max-tokens') && (typeof p['max-tokens'] !== 'number' || !Number.isSafeInteger(p['max-tokens']) || p['max-tokens'] <= 0)) issue(line, 'type', 'parameters.max-tokens must be a positive integer');
			}
		}
		if (policy) {
			const provider = parsed.provider;
			if (!nonempty(provider) || !Object.hasOwn(policy, provider)) issue(line, 'policy', 'provider is required and must appear in the configured policy');
			else if (!nonempty(parsed['model-name']) || !policy[provider]!.includes(parsed['model-name'])) {
				issue(line, 'policy', `model-name is not allowed for provider ${provider}`);
			}
		}
	}
}
