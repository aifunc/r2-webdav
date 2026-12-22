import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const summary = (suite, passed, failed) =>
	`<- summary for \`${suite}': of ${passed + failed} tests run: ${passed} passed, ${failed} failed.`;

const passing = [summary('basic', 16, 0), summary('locks', 40, 0)];

function runLitmus(lines, toolStatus = 0) {
	return spawnSync(
		'bash',
		[
			'-c',
			'litmus() { printf "%s\\n" "$MOCK_OUTPUT" >&2; return "$MOCK_STATUS"; }; export -f litmus; bash scripts/run-litmus.sh',
		],
		{
			encoding: 'utf8',
			env: { ...process.env, TESTS: 'basic locks', MOCK_OUTPUT: lines.join('\n'), MOCK_STATUS: toolStatus },
		},
	);
}

test('litmus runner preserves diagnostics without treating warnings as failures', () => {
	let result = runLitmus(['WARNING: example warning', ...passing]);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /WARNING: example warning/);
});

test('litmus runner rejects reported failures even when litmus -k exits zero', () => {
	let result = runLitmus([passing[0], summary('locks', 39, 1)]);
	assert.equal(result.status, 1);
	assert.match(result.stdout, /1 failed/);
});

test('litmus runner rejects missing or duplicate suite summaries and nonzero tool status', () => {
	assert.equal(runLitmus([passing[0]]).status, 1);
	assert.equal(runLitmus([...passing, passing[1]]).status, 1);
	assert.equal(runLitmus(passing, 2).status, 2);
});
