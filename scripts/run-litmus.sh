#!/usr/bin/env bash
set -euo pipefail

# litmus -k may exit zero even when a suite reports failed tests. Keep its full
# output and independently require a successful summary for each requested suite.
LC_ALL=C TESTS="${TESTS:?set TESTS to the litmus suites to run}" litmus -k "$@" 2>&1 | awk -v suites="$TESTS" '
BEGIN {
	n = split(suites, names, /[[:space:]]+/)
	for (i = 1; i <= n; i++)
		if (names[i] != "") { expected[names[i]] = 1; configured++ }
	if (!configured) bad = 1
}
{ print; fflush() }
/^<- summary for `/ {
	suite = $0
	sub(/^<- summary for `/, "", suite)
	sub(/\047:.*/, "", suite)
	if (!(suite in expected) || seen[suite]++ ||
	    $0 !~ /\047: of [0-9]+ tests run: [0-9]+ passed, [0-9]+ failed\./ ||
	    $6 <= 0 || $6 != $9 || $11 != 0)
		bad = 1
}
END {
	for (suite in expected)
		if (!(suite in seen)) {
			print "litmus: missing summary for " suite > "/dev/stderr"
			bad = 1
		}
	if (bad) print "litmus: suite results did not pass validation" > "/dev/stderr"
	exit (bad ? 1 : 0)
}'
