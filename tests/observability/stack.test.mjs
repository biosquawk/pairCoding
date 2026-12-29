import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { composeArguments, parseCommand, portSettings, projectSettings } from '../../scripts/observability.mjs';

const read = file => readFileSync(new URL('../../.observability/' + file, import.meta.url), 'utf8');
const dashboard = JSON.parse(read('paircoach-dashboard.json'));
const compose = read('docker-compose.yml');

test('CLI validates its commands and scopes Compose to the selected project', () => {
  for (const [command, flags] of Object.entries({
    up: ['up', '-d', '--no-build'],
    status: ['ps', '--all'],
    down: ['down', '--remove-orphans'],
    clean: ['down', '--volumes', '--remove-orphans']
  })) {
    assert.equal(parseCommand([command]), command);
    assert.deepEqual(composeArguments('paircoach-observability', command).slice(-flags.length - 2),
      ['--project-name', 'paircoach-observability', ...flags]);
  }
  for (const bad of [[], ['prune'], ['clean', 'other-project']]) assert.throws(() => parseCommand(bad));
  assert.equal(projectSettings({}).name, 'paircoach-observability');
  assert.throws(() => projectSettings({ XDG_STATE_HOME: 'relative' }));
  assert.throws(() => projectSettings({ PAIRCOACH_OBS_TEST_PROJECT: 'unrelated' }));
});

test('public container ports always use 127.0.0.1 with distinct valid defaults', () => {
  const keys = Object.keys(portSettings({ PAIRCOACH_OBS_BIND: '127.0.0.1' }));
  assert.equal(keys.length, 4);
  for (const key of keys) assert.match(compose, new RegExp('127\\.0\\.0\\.1:\\$\\{' + key + ':-\\d+\\}'));
  for (const invalid of ['0.0.0.0', '::', 'localhost']) {
    assert.throws(() => portSettings({ PAIRCOACH_OBS_BIND: invalid }));
  }
  for (const invalid of ['0', '999', '65536', '10:10', '08']) {
    assert.throws(() => portSettings({ PAIRCOACH_OBS_OTLP_PORT: invalid }));
  }
  assert.throws(() => portSettings({ PAIRCOACH_OBS_GRAFANA_PORT: '4320' }));
  assert.equal(portSettings({ PAIRCOACH_OBS_OTLP_PORT: '0' }, true).PAIRCOACH_OBS_OTLP_PORT, '0');
});

test('stack pins images and limits log and telemetry retention', () => {
  assert.equal([...compose.matchAll(/^    image: [\w/.-]+:v?\d+\.\d+\.\d+$/gm)].length, 4);
  assert.equal([...compose.matchAll(/<<: \*service/g)].length, 4);
  assert.doesNotMatch(compose, /^\s*build:/m);
  for (const setting of [
    'restart: "no"', 'driver: json-file', 'max-size: "10m"', 'max-file: "2"',
    '--storage.tsdb.retention.time=7d', '--storage.tsdb.retention.size=256MB',
    '--storage.tsdb.wal-compression', '--web.enable-otlp-receiver',
    'GF_ANALYTICS_REPORTING_ENABLED: "false"', 'GF_ANALYTICS_CHECK_FOR_UPDATES: "false"',
    'GF_AUTH_ANONYMOUS_ORG_ROLE: Viewer', 'GF_USERS_VIEWERS_CAN_EDIT: "true"'
  ]) assert.ok(compose.includes(setting), setting);
  assert.equal([...compose.matchAll(/nocopy: true/g)].length, 3);
  assert.match(read('tempo.yaml'), /block_retention: 168h/);
  assert.match(read('tempo.yaml'), /rate_limit_bytes: 1048576\s+burst_size_bytes: 4194304/);
  assert.match(read('tempo.yaml'), /reporting_enabled: false/);
  assert.match(read('collector.yaml'), /prometheus:9090\/api\/v1\/otlp/);
  assert.match(read('collector.yaml'), /tempo:4318/);
});

test('dashboard uses provisioned sources and every query honors the three filters', () => {
  assert.equal(dashboard.uid, 'paircoach-dashboard');
  const provisioning = read('provisioning/datasources/paircoach.yaml');
  for (const uid of ['paircoach-tempo', 'paircoach-prometheus']) assert.ok(provisioning.includes('uid: ' + uid));
  assert.match(read('provisioning/dashboards/paircoach.yaml'), /\/etc\/paircoach\/dashboards/);
  const vars = dashboard.templating.list;
  assert.deepEqual(vars.map(variable => [variable.name, variable.query.label]), [
    ['session', 'span.paircoach.sessionHash12'],
    ['provider', 'span.paircoach.provider'],
    ['exercise', 'span.paircoach.exerciseId']
  ]);
  assert.equal(dashboard.panels.length, 8);
  for (const panel of dashboard.panels) {
    assert.equal(panel.datasource.uid, 'paircoach-tempo');
    for (const target of panel.targets) {
      for (const variable of vars) assert.ok(target.query.includes('${' + variable.name + ':regex}'));
    }
  }
  assert.deepEqual(dashboard.panels.map(panel => panel.type),
    ['stat', 'stat', 'stat', 'stat', 'timeseries', 'timeseries', 'timeseries', 'table']);
  for (const panel of dashboard.panels.slice(0, 3)) {
    assert.equal(panel.fieldConfig.defaults.thresholds.steps.length, 3);
  }
  const budget = dashboard.panels[3];
  assert.equal(budget.targets.length, 4);
  assert.match(budget.targets[0].query, /sum_over_time\(span\.paircoach\.budget\.costUsdNano\).* \/ 1000000000/);
  assert.match(budget.targets[1].query, /sum_over_time\(span\.paircoach\.budget\.creditsNano\).* \/ 1000000000/);
  assert.ok(budget.fieldConfig.overrides[3].properties.some(property => property.id === 'thresholds'));
  const table = dashboard.panels[7];
  assert.ok(table.transformations[0].options.include.names.includes('traceIdHidden'));
  const conversions = table.transformations.find(transform => transform.id === 'convertFieldType').options.conversions;
  assert.ok(conversions.some(field => field.targetField === 'paircoach.ordinal' && field.destinationType === 'number'));
  assert.deepEqual(budget.fieldConfig.overrides.slice(2, 4).map(override => override.matcher), [
    { id: 'byFrameRefID', options: 'C' }, { id: 'byFrameRefID', options: 'D' }
  ]);
  assert.ok(table.fieldConfig.overrides.some(override =>
    override.properties.some(property => property.id === 'custom.cellOptions' && property.value.type === 'data-links')
  ));
  for (const field of ['instructionHash12', 'schemaHash12', 'threadResetReason', 'supersededByEditMs']) {
    assert.ok(table.targets[0].query.includes('paircoach.' + field));
  }
  for (const content of [JSON.stringify(dashboard), compose, provisioning, read('collector.yaml')]) {
    assert.doesNotMatch(content, /\/home\/[^/\s]+|\/mnt\/[cd]\/|OPENAI_API_KEY|GEMINI_API_KEY|Bearer\s|sk-[A-Za-z0-9_-]{10,}/);
  }
});

test('panels that query spans or sort by start time preserve the Tempo time field', () => {
  for (const panel of dashboard.panels) {
    const transforms = panel.transformations ?? [];
    const sortsByStartTime = transforms.some(transform => transform.id === 'sortBy' &&
      transform.options.sort.some(sort => sort.field === 'Start time'));
    if (!sortsByStartTime && !panel.targets.some(target => target.tableType === 'spans')) continue;

    const filter = transforms.find(transform => transform.id === 'filterFieldsByName');
    const order = transforms.find(transform => transform.id === 'organize');
    assert.ok(filter?.options.include.names.includes('Start time'), panel.title);
    assert.equal(order?.options.indexByName['Start time'], 0, panel.title);
  }
});
