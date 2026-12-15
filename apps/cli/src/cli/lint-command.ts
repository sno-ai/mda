import { readFileSync } from 'node:fs';
import { lintAiScripts, parseModelPolicy, parseUniqueJson, type ModelPolicy } from '../ai-script-lint.js';
import { EXIT, commandResult, diag, usage, type Diagnostic } from '../types.js';
import { oneOption, parseOptions, unknownOptions } from './shared.js';

function readText(path: string) { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)); }

export function runLint(args: string[]) {
	const parsed = parseOptions(args);
	const err = unknownOptions(parsed, ['--policy']);
	if (err) return usage('lint', err);
	if (!parsed.positional.length) return usage('lint', 'Expected one or more files: mda lint <file...> [--policy <file>]');
	if ((parsed.options.get('--policy')?.length ?? 0) > 1) return usage('lint', 'Expected at most one --policy file');
	const policyPath = oneOption(parsed.options, '--policy');
	let policy: ModelPolicy | undefined;
	if (policyPath) {
		try { policy = parseModelPolicy(parseUniqueJson(readText(policyPath))); }
		catch { return commandResult(false, 'lint', EXIT.usage, [diag('input.ai_script_policy', 'Unreadable or invalid provider/model policy', { path: policyPath })]); }
	}
	const diagnostics: Diagnostic[] = [];
	let blocks = 0;
	let ioFailure = false;
	for (const file of parsed.positional) {
		try {
			const result = lintAiScripts(readText(file), policy);
			blocks += result.blocks;
			for (const issue of result.issues) diagnostics.push(diag(issue.code, `Line ${issue.line}: ${issue.message}`, { path: file }));
		} catch {
			ioFailure = true;
			diagnostics.push(diag('filesystem.ai_script_read', 'Could not read file as UTF-8', { path: file }));
		}
	}
	const ok = diagnostics.length === 0;
	return commandResult(ok, 'lint', ioFailure ? EXIT.io : ok ? EXIT.ok : EXIT.failure, diagnostics, {
		summary: `${blocks} ai-script blocks checked in ${parsed.positional.length} files; ${diagnostics.length} errors`,
		files: parsed.positional, blocks,
	});
}
