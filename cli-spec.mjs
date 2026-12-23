// Declarative spec of every CLI command: how many positional args it takes,
// which flags it understands, and which MCP tool action (if any) mirrors it.
// Three things read this:
//   1. cli.mjs's validateArgs() - rejects an unknown flag or an extra
//      positional BEFORE dispatch. A silently ignored argument was a real bug:
//      `token-report --session 206` dropped the flag and returned the
//      all-time report; a typo'd `--dryrun` on `idb put` would have WRITTEN.
//   2. cli-parity.test.mjs - every command has an MCP action or an explicit
//      exemption, and every flag maps to an MCP param or is declared CLI-only.
//   3. docs-drift.test.mjs - every command appears in usage.txt and README.md.
//
// pos: [min, max] positional args after the command path (flags excluded).
// bool / val: flags without / with a value. `--agent` is universal for
// page-dispatched commands and is never parity-checked.
// mcp: 'tool.action' | null. mcpExempt (required when mcp is null): why.
// params: { '--flag': 'mcpParamName' }. cliOnly: { '--flag': 'why' }.
// lenient: true = an unknown --flag is treated as data (eval's expression).
// read: the HTTP route (GET, no arguments) whose answer this command prints unchanged. surface-roundtrip.test.mjs runs every
// such row over HTTP, the real CLI and the real MCP server and requires the same answer, and fails for a friction read
// that declares neither read nor a reason in its exempt list.

// Reply shaping every cacheable read accepts (see read-pipeline.mjs): rows as
// {columns, rows}, a pointer/delta instead of a repeat body, a shape-only peek, and
// the override for the session-budget guard.
const SHAPE_BOOL = ['--table', '--if-changed', '--delta', '--peek', '--no-guard'];
const SHAPE_PARAMS = { '--table': 'table', '--if-changed': 'ifChanged', '--delta': 'delta', '--peek': 'peek', '--no-guard': 'noGuard' };

const NOMCP_PROCESS = 'process control of the relay itself - not something an MCP tool call should be able to do to its own backend';

export const CLI_SPEC = [
  { cmd: 'help', pos: [0, 2], mcp: 'webscout_meta.describe' },
  { cmd: 'status', pos: [0, 0], mcp: 'webscout_meta.status' },
  { cmd: 'agents', read: '/agents', pos: [0, 0], mcp: 'webscout_meta.agents' },
  { cmd: 'ping', pos: [0, 0], val: ['--agent'], mcp: 'webscout_meta.ping' },
  { cmd: 'dashboard', pos: [0, 0], mcp: 'webscout_meta.dashboard_url' },
  { cmd: 'analytics', pos: [0, 0], mcp: 'webscout_meta.analytics' },
  { cmd: 'search', pos: [1, Infinity], mcp: 'webscout_meta.search' },
  { cmd: 'friction resolve', pos: [2, 2], val: ['--note'], mcp: 'webscout_meta.friction', params: { '--note': 'note' } },
  { cmd: 'friction unresolve', pos: [2, 2], mcp: 'webscout_meta.friction' },
  { cmd: 'friction explain', pos: [2, 2], val: ['--agent'], mcp: 'webscout_meta.friction' },
  { cmd: 'friction list', read: '/friction/resolutions', pos: [0, 0], mcp: 'webscout_meta.friction' },
  { cmd: 'friction config', read: '/friction/config', pos: [0, 0], mcp: 'webscout_meta.friction' },
  { cmd: 'friction session', read: '/friction/session', pos: [0, 0], mcp: 'webscout_meta.friction' },
  { cmd: 'friction targets', read: '/friction/targets', pos: [0, 0], val: ['--filter', '--sort', '--limit'], mcp: 'webscout_meta.friction', params: { '--filter': 'filter', '--sort': 'sort', '--limit': 'limit' } },
  { cmd: 'friction notices', read: '/friction/notices', pos: [0, 0], val: ['--session', '--since'], mcp: 'webscout_meta.friction', params: { '--session': 'session', '--since': 'since' } },
  { cmd: 'friction next', read: '/friction/next', pos: [0, 0], bool: ['--confirm'], val: ['--notice', '--step'], mcp: 'webscout_meta.friction', params: { '--notice': 'notice', '--step': 'step', '--confirm': 'confirm' } },
  { cmd: 'friction trend', read: '/friction/trend', pos: [0, 2], val: ['--sessions'], mcp: 'webscout_meta.friction', params: { '--sessions': 'sessions' } },
  { cmd: 'friction snooze', pos: [2, 2], val: ['--for', '--note'], mcp: 'webscout_meta.friction', params: { '--for': 'for', '--note': 'note' } },
  { cmd: 'friction unsnooze', pos: [2, 2], mcp: 'webscout_meta.friction' },
  { cmd: 'friction snoozes', read: '/friction/snoozes', pos: [0, 0], mcp: 'webscout_meta.friction' },
  { cmd: 'friction check', read: '/friction/check', pos: [0, 0], val: ['--fail-on'], mcp: 'webscout_meta.friction', params: { '--fail-on': 'failOn' } },
  { cmd: 'friction export', read: '/friction/export', pos: [0, 0], val: ['--out'], mcp: 'webscout_meta.friction', cliOnly: { '--out': 'writes a local file - an MCP caller gets the document inline' } },
  { cmd: 'friction import', pos: [1, 1], bool: ['--confirm'], mcp: 'webscout_meta.friction', params: { '--confirm': 'confirm' } },
  { cmd: 'friction watch', pos: [0, 0], val: ['--for', '--count', '--session'], mcp: null, mcpExempt: 'an open-ended stream has no request/response shape - an MCP caller polls "friction notices" with the since cursor instead' },
  { cmd: 'friction regressions', read: '/friction/regressions', pos: [0, 0], bool: ['--fail'], mcp: 'webscout_meta.friction', cliOnly: { '--fail': 'sets the exit status for CI - an MCP caller reads the count in the reply' } },
  { cmd: 'friction prune', pos: [0, 0], bool: ['--confirm', '--vacuum'], val: ['--days', '--notice-days', '--read-days', '--capture-days'], mcp: 'webscout_meta.friction', params: { '--days': 'days', '--notice-days': 'noticeDays', '--read-days': 'readDays', '--capture-days': 'captureDays', '--vacuum': 'vacuum', '--confirm': 'confirm' } },
  { cmd: 'known-issues review', read: '/known-issues/review', pos: [0, 0], mcp: 'webscout_meta.friction' },
  { cmd: 'known-issues renew', pos: [1, 1], bool: ['--confirm'], val: ['--review-by'], mcp: 'webscout_meta.friction', params: { '--confirm': 'confirm', '--review-by': 'reviewBy' } },
  { cmd: 'known-issues retire', pos: [1, 1], bool: ['--confirm'], mcp: 'webscout_meta.friction', params: { '--confirm': 'confirm' } },
  {
    cmd: 'known-issues export', pos: [0, 0], val: ['--out'], mcp: 'webscout_meta.friction',
    cliOnly: { '--out': 'writes a local file - an MCP caller gets the entries inline' },
  },
  {
    cmd: 'known-issues import', pos: [1, 1], bool: ['--confirm'], mcp: 'webscout_meta.friction', params: { '--confirm': 'confirm' },
  },
  {
    cmd: 'known-issues promote', pos: [1, 1], bool: ['--confirm', '--with-retry'], val: ['--remediation', '--description', '--signature', '--review-by'], mcp: 'webscout_meta.friction',
    params: { '--confirm': 'confirm', '--with-retry': 'withRetry', '--remediation': 'remediation', '--description': 'description', '--review-by': 'reviewBy' },
    cliOnly: { '--signature': 'rarely needed - the draft already carries the stable literal prefix; an MCP caller can edit known-issues.json directly for a custom matcher' },
  },
  { cmd: 'token-report', pos: [0, 0], val: ['--session'], mcp: 'webscout_meta.token_report', params: { '--session': 'sessionId' } },
  { cmd: 'ask', pos: [1, Infinity], val: ['--session', '--agent'], mcp: 'webscout_session.ask', params: { '--session': 'sessionId' } },
  { cmd: 'db version-check', pos: [0, 0], val: ['--agent'], mcp: 'webscout_meta.db_version_check' },

  {
    cmd: 'scratch cleanup', pos: [0, 0], bool: ['--dry-run', '--include-wl', '--confirm'], val: ['--min-age-min'], mcp: null,
    mcpExempt: 'deletes temp dirs and kills browser processes on the local machine - host housekeeping, not something an MCP tool call should trigger',
  },
  { cmd: 'scratch status', pos: [0, 0], mcp: null, mcpExempt: 'host disk housekeeping report - not an MCP capability' },
  { cmd: 'harness sync', pos: [1, 1], bool: ['--dry-run'], mcp: null, mcpExempt: 'copies harness files into another project on the local machine - a maintainer task, not an agent capability' },
  { cmd: 'harness check', pos: [1, 1], mcp: null, mcpExempt: 'compares the vendored harness of another project with this checkout - a maintainer task, not an agent capability' },
  { cmd: 'surfacemap build', pos: [0, 0], mcp: null, mcpExempt: 'regenerates docs/surfacemap.html in this checkout - a maintainer task, not something an agent calls' },
  { cmd: 'surfacemap check', pos: [0, 0], mcp: null, mcpExempt: 'CI-style staleness check of docs/surfacemap.html in this checkout - not an agent capability' },
  { cmd: 'surfacemap serve', pos: [0, 0], val: ['--target', '--port'], mcp: null, mcpExempt: 'starts a local web server that runs until Ctrl+C - a person looks at it, an agent has no use for it' },
  { cmd: 'relay start', pos: [0, 0], mcp: null, mcpExempt: NOMCP_PROCESS },
  { cmd: 'relay stop', pos: [0, 0], mcp: null, mcpExempt: NOMCP_PROCESS },
  { cmd: 'relay restart', pos: [0, 0], mcp: null, mcpExempt: NOMCP_PROCESS },
  { cmd: 'relay status', pos: [0, 0], mcp: null, mcpExempt: NOMCP_PROCESS },
  {
    cmd: 'browsers', pos: [0, 0], bool: ['--kill', '--all'], mcp: null,
    mcpExempt: 'lists and kills headless browser processes on the host machine - process control outside any page, like the relay commands, not something an MCP tool call should be able to do',
  },

  {
    cmd: 'session start', pos: [1, 2], bool: ['--strict-crv', '--auto-snapshot', '--no-briefing', '--lean', '--crv-compact', '--allow-remote', '--auto-recover'], val: ['--tags', '--stores', '--token-budget', '--if-stale-min', '--agent'],
    mcp: 'webscout_session.start',
    params: { '--strict-crv': 'strictCrv', '--stores': 'strictCrvStores', '--tags': 'tags', '--token-budget': 'tokenBudget', '--if-stale-min': 'ifStaleMin', '--no-briefing': 'noBriefing', '--lean': 'lean', '--crv-compact': 'crvCompact', '--allow-remote': 'allowRemote', '--auto-recover': 'autoRecover' },
    cliOnly: { '--auto-snapshot': 'convenience wrapper - an MCP caller takes an explicit webscout_idb snapshot action' },
  },
  { cmd: 'session end', pos: [0, 1], bool: ['--trace', '--apply-suggestions'], mcp: 'webscout_session.end', params: { '--trace': 'trace', '--apply-suggestions': 'applySuggestions' } },
  { cmd: 'session current', pos: [0, 0], mcp: 'webscout_session.current' },
  { cmd: 'session list', read: '/sessions', pos: [0, 0], mcp: 'webscout_session.list' },
  { cmd: 'session show', pos: [1, 1], mcp: 'webscout_session.show' },
  {
    cmd: 'session report', pos: [1, 1], val: ['--format', '--out', '--verity'], mcp: 'webscout_session.report',
    params: { '--format': 'format', '--out': 'out', '--verity': 'verityPath' },
  },
  { cmd: 'session replay', pos: [1, 1], bool: ['--all', '--confirm'], val: ['--agent'], mcp: 'webscout_session.replay', params: { '--all': 'all', '--confirm': 'confirm' } },
  {
    cmd: 'session cleanup', pos: [1, 1], bool: ['--confirm', '--summary'], val: ['--since-snapshot', '--agent'], mcp: 'webscout_session.cleanup',
    params: { '--confirm': 'confirm', '--summary': 'summary', '--since-snapshot': 'sinceSnapshotId' },
  },
  {
    cmd: 'session viz', pos: [1, 1], val: ['--section'], mcp: null,
    mcpExempt: 'the dashboard\'s own derived views (swimlane/state machine/episodes/sequence/waste/cost/failure-heatmap/causality/route-FSM) - an agent already gets the same evidence from session show/report; this is a human debugging convenience for comparing against what the dashboard renders, not a distinct capability',
  },
  { cmd: 'session assert', pos: [2, 2], val: ['--agent'], mcp: 'webscout_session.assert' },
  {
    cmd: 'session intents', pos: [1, 1], val: ['--transcript', '--format'], mcp: null,
    mcpExempt: 'reads the calling agent\'s own transcript file off disk after the fact - an agent already knows why it acted, and an MCP tool that took a transcript path would only be a way to make it read one',
  },
  { cmd: 'verity import', pos: [2, 2], val: ['--label'], mcp: 'webscout_session.verity_import', params: { '--label': 'label' } },
  {
    cmd: 'verity history', pos: [0, 0], val: ['--label', '--limit', '--session'], mcp: 'webscout_session.verity_history',
    params: { '--label': 'label', '--limit': 'limit', '--session': 'sessionId' },
  },
  { cmd: 'verity show', pos: [1, 1], mcp: 'webscout_session.verity_show' },

  {
    cmd: 'dom query', pos: [0, 1], bool: ['--full', '--meta', ...SHAPE_BOOL], val: ['--pick', '--selector-file', '--agent'], mcp: 'webscout_dom.query',
    params: { '--full': 'full', '--meta': 'meta', '--pick': 'pick', ...SHAPE_PARAMS }, cliOnly: { '--selector-file': 'shell-quoting workaround - an MCP caller passes the selector as a JSON string' },
  },
  { cmd: 'dom click', pos: [0, 1], bool: ['--auto-remediate'], val: ['--nth', '--selector-file', '--agent'], mcp: 'webscout_dom.click', params: { '--nth': 'nth' }, cliOnly: { '--selector-file': 'shell-quoting workaround', '--auto-remediate': 'CLI convenience - an MCP caller already receives knownIssue.retry in the failure reply and can dispatch it itself' } },
  {
    cmd: 'dom drag', pos: [0, 1], val: ['--to', '--nth', '--to-nth', '--selector-file', '--agent'], mcp: 'webscout_dom.drag',
    params: { '--to': 'to', '--nth': 'nth', '--to-nth': 'toNth' }, cliOnly: { '--selector-file': 'shell-quoting workaround - an MCP caller passes the selector as a JSON string' },
  },
  {
    cmd: 'dom extract-all', pos: [0, 1], bool: SHAPE_BOOL, val: ['--fields', '--selector-file', '--agent'], mcp: 'webscout_dom.extract_all',
    params: { '--fields': 'fields', ...SHAPE_PARAMS }, cliOnly: { '--selector-file': 'shell-quoting workaround - an MCP caller passes the selector as a JSON string' },
  },
  { cmd: 'dom fill', pos: [1, 2], bool: ['--auto-remediate'], val: ['--nth', '--selector-file', '--agent'], mcp: 'webscout_dom.fill', params: { '--nth': 'nth' }, cliOnly: { '--selector-file': 'shell-quoting workaround', '--auto-remediate': 'CLI convenience - an MCP caller already receives knownIssue.retry in the failure reply and can dispatch it itself' } },
  { cmd: 'dom rect', pos: [0, 1], bool: SHAPE_BOOL, val: ['--selector-file', '--agent'], mcp: 'webscout_dom.rect', params: SHAPE_PARAMS, cliOnly: { '--selector-file': 'shell-quoting workaround' } },
  { cmd: 'react inspect', pos: [0, 1], bool: SHAPE_BOOL, val: ['--nth', '--pick', '--selector-file', '--agent'], mcp: 'webscout_react.inspect', params: { '--nth': 'nth', '--pick': 'pick', ...SHAPE_PARAMS }, cliOnly: { '--selector-file': 'shell-quoting workaround' } },
  { cmd: 'react tree', pos: [0, 2], bool: SHAPE_BOOL, val: ['--nth', '--selector-file', '--agent'], mcp: 'webscout_react.tree', params: { '--nth': 'nth', ...SHAPE_PARAMS }, cliOnly: { '--selector-file': 'shell-quoting workaround' } },
  { cmd: 'dom style', pos: [0, 2], bool: SHAPE_BOOL, val: ['--selector-file', '--agent'], mcp: 'webscout_dom.style', params: SHAPE_PARAMS, cliOnly: { '--selector-file': 'shell-quoting workaround' } },
  {
    cmd: 'dom wait', pos: [0, 1], bool: ['--changed', '--stable'], val: ['--text', '--timeout', '--stable-count', '--selector-file', '--agent'], mcp: 'webscout_dom.wait',
    params: { '--changed': 'changed', '--stable': 'stable', '--text': 'text', '--timeout': 'timeoutMs', '--stable-count': 'stableCount' }, cliOnly: { '--selector-file': 'shell-quoting workaround' },
  },
  {
    cmd: 'dom click-wait', pos: [0, 1], bool: ['--changed', '--stable', '--auto-remediate'], val: ['--wait-selector', '--text', '--timeout', '--stable-count', '--nth', '--selector-file', '--agent'], mcp: 'webscout_dom.click_wait',
    params: { '--changed': 'changed', '--stable': 'stable', '--wait-selector': 'waitSelector', '--text': 'text', '--timeout': 'timeoutMs', '--stable-count': 'stableCount', '--nth': 'nth' }, cliOnly: { '--selector-file': 'shell-quoting workaround', '--auto-remediate': 'CLI convenience - an MCP caller already receives knownIssue.retry in the failure reply and can dispatch it itself' },
  },
  { cmd: 'dom pick', pos: [0, 0], val: ['--timeout', '--agent'], mcp: 'webscout_dom.pick', params: { '--timeout': 'timeoutMs' } },
  { cmd: 'dom settle', pos: [0, 1], val: ['--quiet-ms', '--timeout', '--agent'], mcp: 'webscout_dom.settle', params: { '--quiet-ms': 'quietMs', '--timeout': 'timeoutMs' } },
  { cmd: 'dom screenshot', pos: [0, 1], val: ['--out', '--agent'], mcp: 'webscout_dom.screenshot', params: { '--out': 'outPath' } },

  { cmd: 'idb seed-template', pos: [1, 1], val: ['--agent'], mcp: 'webscout_idb.seed_template' },
  { cmd: 'idb list', pos: [0, 0], bool: ['--non-empty', ...SHAPE_BOOL], val: ['--stores', '--agent'], mcp: 'webscout_idb.list', params: { '--stores': 'stores', '--non-empty': 'nonEmpty', ...SHAPE_PARAMS } },
  { cmd: 'idb dump', pos: [1, 1], bool: ['--count', ...SHAPE_BOOL], val: ['--where', '--fields', '--limit', '--agent'], mcp: 'webscout_idb.dump', params: { '--where': 'where', '--fields': 'fields', '--limit': 'limit', '--count': 'countOnly', ...SHAPE_PARAMS } },
  { cmd: 'idb get', pos: [2, 2], bool: SHAPE_BOOL, val: ['--fields', '--agent'], mcp: 'webscout_idb.get', params: { '--fields': 'fields', ...SHAPE_PARAMS } },
  {
    cmd: 'idb snapshot', pos: [0, 0], val: ['--stores', '--where', '--golden', '--since', '--agent'], mcp: 'webscout_idb.snapshot',
    params: { '--stores': 'stores', '--where': 'where', '--golden': 'golden', '--since': 'since' },
  },
  {
    cmd: 'idb verify', pos: [0, 1], bool: ['--allow-extra', '--verbose'], val: ['--stores', '--expect', '--expect-file', '--samples', '--agent'], mcp: 'webscout_idb.verify',
    params: { '--stores': 'stores', '--expect': 'expect', '--allow-extra': 'allowExtra', '--samples': 'samples', '--verbose': 'verbose' },
    cliOnly: { '--expect-file': 'shell-quoting workaround - an MCP caller passes expect inline as a string or JSON' },
  },
  {
    cmd: 'crv run', pos: [0, 0], bool: ['--allow-extra', '--verbose'], val: ['--stores', '--type', '--params', '--expect', '--expect-file', '--witness', '--samples', '--agent'], mcp: 'webscout_idb.crv_run',
    params: { '--stores': 'stores', '--type': 'type', '--params': 'params', '--expect': 'expect', '--witness': 'witness', '--allow-extra': 'allowExtra', '--samples': 'samples', '--verbose': 'verbose' },
    cliOnly: { '--expect-file': 'shell-quoting workaround - an MCP caller passes expect inline as a string or JSON' },
  },
  {
    // Read-only diagnostic. The optional trailing positional is the
    // selector - CLI convention (domSelector, same as every dom.* command);
    // MCP takes it as the named param `selector` instead (no flag/param
    // mapping needed for a bare positional).
    cmd: 'crv preflight', pos: [0, 1], bool: ['--check-fresh'], val: ['--stores', '--agent', '--plan'], mcp: 'webscout_idb.crv_preflight',
    params: { '--stores': 'stores', '--plan': 'plan', '--check-fresh': 'checkFresh' },
  },
  {
    cmd: 'crv seed', pos: [2, 2], val: ['--manifest', '--agent'], mcp: 'webscout_idb.crv_seed',
    params: { '--manifest': 'manifest' },
  },
  {
    cmd: 'crv cleanup', pos: [0, 0], val: ['--manifest', '--agent'], mcp: 'webscout_idb.crv_cleanup',
    params: { '--manifest': 'manifest' },
  },
  { cmd: 'crv serve', pos: [1, 1], val: ['--port'], mcp: null, mcpExempt: 'process control - spawns a local static-file-server process on the caller\'s own machine, same category as relay start/stop' },
  { cmd: 'crv stop', pos: [0, 0], val: ['--port'], mcp: null, mcpExempt: 'process control - kills a local process by pid, same category as relay start/stop' },
  { cmd: 'crv launch', pos: [1, 1], bool: ['--headless', '--headed'], val: ['--agent'], mcp: null, mcpExempt: 'process control - launches a real OS browser process on the caller\'s own machine, same category as relay start/stop' },
  { cmd: 'idb diff', pos: [2, 2], bool: ['--to-expect'], mcp: 'webscout_idb.diff', params: { '--to-expect': 'toExpect' } },
  { cmd: 'idb diff-golden', pos: [2, 2], bool: ['--to-expect'], mcp: 'webscout_idb.diff_golden', params: { '--to-expect': 'toExpect' } },
  { cmd: 'idb restore', pos: [0, 1], val: ['--golden', '--agent'], mcp: 'webscout_idb.restore', params: { '--golden': 'golden' } },
  {
    cmd: 'idb put', pos: [1, 2], bool: ['--dry-run'], val: ['--agent', '--file'], mcp: 'webscout_idb.put',
    params: { '--dry-run': 'dryRun' }, cliOnly: { '--file': 'shell-quoting workaround - an MCP caller passes row as a JSON value directly' },
  },
  {
    cmd: 'idb put-many', pos: [1, 2], bool: ['--dry-run'], val: ['--agent', '--file'], mcp: 'webscout_idb.put_many',
    params: { '--dry-run': 'dryRun' }, cliOnly: { '--file': 'shell-quoting workaround - an MCP caller passes rows as a JSON value directly' },
  },
  { cmd: 'idb patch', pos: [3, 3], val: ['--agent'], mcp: 'webscout_idb.patch' },
  { cmd: 'idb delete', pos: [2, 2], val: ['--agent'], mcp: 'webscout_idb.delete' },
  { cmd: 'idb delete-many', pos: [2, 2], val: ['--agent'], mcp: 'webscout_idb.delete_many' },
  { cmd: 'idb clear', pos: [1, 1], val: ['--agent'], mcp: 'webscout_idb.clear' },
  { cmd: 'idb wait', pos: [1, 1], val: ['--count-gte', '--timeout', '--agent'], mcp: 'webscout_idb.wait', params: { '--count-gte': 'countGte', '--timeout': 'timeoutMs' } },
  { cmd: 'idb watch', pos: [1, 1], val: ['--count-gte', '--timeout', '--agent'], mcp: null, mcpExempt: 'an indefinite streaming poll with no single request/response mapping - MCP callers use "idb wait" for a bounded check' },

  { cmd: 'net log', pos: [0, 0], bool: ['--failed', ...SHAPE_BOOL], val: ['--limit', '--url', '--fields', '--agent'], mcp: 'webscout_net.log', params: { '--limit': 'limit', '--url': 'urlContains', '--fields': 'fields', '--failed': 'failed', ...SHAPE_PARAMS } },
  { cmd: 'net wait', pos: [1, 1], val: ['--timeout', '--grace', '--agent'], mcp: 'webscout_net.wait', params: { '--timeout': 'timeoutMs', '--grace': 'graceMs' } },
  {
    cmd: 'net history', pos: [0, 0], val: ['--filter', '--min-duration', '--sort', '--limit', '--session'], mcp: 'webscout_net.history',
    params: { '--filter': 'filter', '--min-duration': 'minDuration', '--sort': 'sort', '--limit': 'limit', '--session': 'sessionId' },
  },
  { cmd: 'net capture', pos: [0, 1], bool: ['--off'], val: ['--agent'], mcp: 'webscout_net.capture', params: { '--off': 'off' } },
  { cmd: 'net clear', pos: [0, 0], val: ['--agent'], mcp: 'webscout_net.clear' },
  { cmd: 'console log', pos: [0, 0], bool: SHAPE_BOOL, val: ['--limit', '--level', '--contains', '--fields', '--agent'], mcp: 'webscout_console.log', params: { '--limit': 'limit', '--level': 'level', '--contains': 'contains', '--fields': 'fields', ...SHAPE_PARAMS } },
  { cmd: 'console wait', pos: [1, 1], val: ['--timeout', '--grace', '--agent'], mcp: 'webscout_console.wait', params: { '--timeout': 'timeoutMs', '--grace': 'graceMs' } },
  {
    cmd: 'console history', pos: [0, 0], val: ['--contains', '--level', '--limit', '--session'], mcp: 'webscout_console.history',
    params: { '--contains': 'contains', '--level': 'level', '--limit': 'limit', '--session': 'sessionId' },
  },
  { cmd: 'console clear', pos: [0, 0], val: ['--agent'], mcp: 'webscout_console.clear' },

  {
    cmd: 'css has-rule', pos: [0, 1], bool: SHAPE_BOOL, val: ['--sheet', '--selector-file', '--agent'], mcp: 'webscout_css.has_rule',
    params: { '--sheet': 'sheet', ...SHAPE_PARAMS }, cliOnly: { '--selector-file': 'shell-quoting workaround - an MCP caller passes the selector substring as a JSON string' },
  },

  { cmd: 'debug state', pos: [0, 0], val: ['--agent'], mcp: 'webscout_meta.debug_state' },
  { cmd: 'debug sweep', pos: [1, 1], mcp: null, mcpExempt: 'greps the CLI process\'s own working directory for a leftover debug tag - the MCP server has no stable cwd contract' },
  { cmd: 'dev bump-reload', pos: [1, 1], bool: ['--no-reload'], val: ['--agent'], mcp: null, mcpExempt: 'walks and rewrites files under the CLI\'s working directory - the MCP server has no stable cwd contract' },

  { cmd: 'page reload', pos: [0, 0], bool: ['--hard', '--wait-reconnect'], val: ['--timeout', '--agent'], mcp: 'webscout_page.reload', params: { '--hard': 'hard', '--wait-reconnect': 'waitReconnect', '--timeout': 'timeoutMs' } },
  { cmd: 'page fresh', pos: [1, 1], val: ['--url', '--agent'], mcp: 'webscout_page.fresh', params: { '--url': 'urlPath' } },
  { cmd: 'eval', pos: [0, Infinity], val: ['--file', '--timeout', '--agent'], lenient: true, mcp: 'webscout_eval', params: { '--file': 'filePath', '--timeout': 'timeoutMs' } },

  { cmd: 'macro record', pos: [2, 2], bool: ['--all'], mcp: 'webscout_macro.record', params: { '--all': 'all' } },
  { cmd: 'macro list', read: '/macros', pos: [0, 0], bool: ['--risk', '--health'], mcp: 'webscout_macro.list', params: { '--risk': 'risk', '--health': 'health' } },
  { cmd: 'macro show', pos: [1, 1], mcp: 'webscout_macro.show' },
  {
    cmd: 'macro run', pos: [1, 1], bool: ['--continue-on-error', '--confirm', '--full', '--bisect'], val: ['--from-step', '--agent'], mcp: 'webscout_macro.run',
    params: { '--continue-on-error': 'continueOnError', '--confirm': 'confirm', '--full': 'full', '--bisect': 'bisect', '--from-step': 'fromStep' },
  },
  { cmd: 'macro update', pos: [2, 2], mcp: 'webscout_macro.update' },
  { cmd: 'macro delete', pos: [1, 1], mcp: 'webscout_macro.delete' },
  { cmd: 'macro export-verity', pos: [1, 1], val: ['--out'], mcp: 'webscout_macro.export_verity', params: { '--out': 'outPath' } },
  { cmd: 'suite run', pos: [1, 1], bool: ['--continue-on-error'], mcp: 'webscout_suite.run', params: { '--continue-on-error': 'continueOnError' } },

  // Self-repair loop (see webscout2.md, self-repair.mjs) - scoped to the example app under
  // self-repair.mjs's configured scopeDir only, disabled by default.
  { cmd: 'repair status', pos: [0, 0], mcp: 'webscout_repair.status' },
  { cmd: 'repair enable', pos: [0, 0], val: ['--by'], mcp: 'webscout_repair.enable', params: { '--by': 'by' } },
  { cmd: 'repair disable', pos: [0, 0], val: ['--by'], mcp: 'webscout_repair.disable', params: { '--by': 'by' } },
  {
    cmd: 'repair patch', pos: [3, 3], val: ['--fixes-action-id'], mcp: 'webscout_repair.patch',
    params: { '--fixes-action-id': 'fixesActionId' },
  },
  {
    cmd: 'repair verify', pos: [0, 0], bool: ['--allow-extra', '--verbose'], val: ['--stores', '--type', '--params', '--expect', '--expect-file', '--patch-action-id', '--samples', '--agent'], mcp: 'webscout_repair.verify',
    params: { '--stores': 'stores', '--type': 'type', '--params': 'params', '--expect': 'expect', '--patch-action-id': 'patchActionId', '--samples': 'samples', '--allow-extra': 'allowExtra', '--verbose': 'verbose' },
    cliOnly: { '--expect-file': 'shell-quoting workaround - an MCP caller passes expect inline as a string or JSON' },
  },
  { cmd: 'repair causal-diff', pos: [2, 2], mcp: 'webscout_repair.causal_diff' },
];

// Output formatting (--pretty), accepted by every command and never sent to the relay; and
// --ack-risk, which acknowledges an escalated selector-risk warning on a relay running with
// WEBSCOUT_RISKY_BLOCK=1 (sent as a request-level flag, never as a page param).
export const UNIVERSAL_BOOL = new Set(['--pretty', '--ack-risk', '--try-recovery']);

const BY_CMD = new Map(CLI_SPEC.map((s) => [s.cmd, s]));

// Longest match first: "dom click-wait" before "dom click" is not an issue
// (exact string match), but "eval"/"status" are one token and "dom query" two.
export function findSpec(command, rest) {
  return BY_CMD.get(`${command} ${rest[0] ?? ''}`.trim()) ?? BY_CMD.get(command) ?? null;
}

// Returns null when the arguments are acceptable, else a one-line error.
export function validateArgs(command, rest) {
  const spec = findSpec(command, rest);
  if (!spec) return null; // unknown command - the dispatcher's own "Unknown command" path reports it
  const nameTokens = spec.cmd.split(' ').length;
  const args = rest.slice(nameTokens - 1);
  const bool = new Set(spec.bool ?? []);
  const val = new Set(spec.val ?? []);
  const positional = [];
  const unknown = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (bool.has(a) || UNIVERSAL_BOOL.has(a)) continue;
    if (val.has(a)) { i += 1; continue; }
    // Only a bare --word counts as a flag: a fill value like "-- Choose --" (has spaces) is data.
    if (!spec.lenient && /^--[a-z][a-z0-9-]*$/i.test(a)) unknown.push(a);
    else positional.push(a);
  }
  const known = [...bool, ...val];
  if (unknown.length) {
    return `'${spec.cmd}' does not take ${unknown.join(', ')}${known.length ? ` (valid flags: ${known.join(', ')})` : ' (it takes no flags)'} - nothing was run.`;
  }
  const [, max] = spec.pos;
  if (positional.length > max) {
    const extra = positional.slice(max);
    return `'${spec.cmd}' got ${positional.length} positional argument(s) but takes at most ${max} - extra: ${extra.map((e) => JSON.stringify(e)).join(', ')}. Quote a multi-word value, or check for a flag spelled without its leading "--". Nothing was run.`;
  }
  return null;
}

// Git Bash on Windows rewrites an argument that starts with "/" into a Windows
// path (`net wait /api/save` arrives as `C:/Program Files/Git/api/save`), so the
// command silently matches nothing. Returns the mangled args, empty if none.
export function findMsysMangledArgs(args) {
  return args.filter((a) => /^[A-Za-z]:[\/]Program Files[\/]Git[\/]/.test(a));
}
