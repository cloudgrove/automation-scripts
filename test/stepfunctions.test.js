const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WorkflowDeployment = require('../src/helpers/domains/stepfunctions');

const arn = 'arn:aws:states:us-east-1:123456789012:stateMachine:example-dev';
const definition = { StartAt: 'Done', States: { Done: { Type: 'Succeed' } } };
function fixture(options = {}) {
  const calls = [];
  let installed = { StartAt: 'Boot', States: { Boot: { Type: 'Fail' } } };
  let updated = false;
  const artifact = { format: 1, environment: 'dev', workflows: { example: { deployment_parameter: '/example/dev/workflow', definition } } };
  const aws = (...args) => {
    calls.push(args);
    const operation = args[1];
    if (operation === 'get-caller-identity') return { Account: '123456789012' };
    if (operation === 'get-parameter') return { Parameter: { Value: JSON.stringify({ state_machine_arn: options.arn || arn, substitutions: options.bindings || {} }) } };
    if (operation === 'describe-state-machine') return { type: 'STANDARD', definition: JSON.stringify(installed) };
    if (operation === 'validate-state-machine-definition') return { result: options.invalid ? 'FAIL' : 'OK', diagnostics: [] };
    if (operation === 'update-state-machine') {
      const filename = args[args.indexOf('--definition') + 1].slice(7);
      if (!options.stale) installed = JSON.parse(fs.readFileSync(filename, 'utf8'));
      updated = true;
      return {};
    }
    throw new Error(`Unexpected call: ${operation}`);
  };
  return { artifact, calls, deployment: new WorkflowDeployment({ environment: 'dev', aws, sleep: async () => {} }), updated: () => updated };
}

test('packages valid JSON templates without environment or AWS access', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'workflow.json'), JSON.stringify(definition));
  const input = { format: 'json', store: 'ssm', path: '/example/${env}/workflows/example/deployment/inputs' };
  const artifact = WorkflowDeployment.package(root, { workflows: { example: { code: 'workflow.json', input } } });
  assert.equal(artifact.environment, undefined);
  assert.equal(artifact.workflows.example.deployment_parameter, input.path);
  assert.deepEqual(artifact.workflows.example.definition, definition);
  assert.throws(() => WorkflowDeployment.package(root, { workflows: { example: {} } }), /requires/);
  for (const invalid of [{ ...input, format: 'yaml', structure: 'json' }, { ...input, store: 's3' }, { ...input, path: '' }])
    assert.throws(() => WorkflowDeployment.package(root, { workflows: { example: { code: 'workflow.json', input: invalid } } }), /requires input/);
  assert.deepEqual(WorkflowDeployment.package(root, {
    workflows: { example: { code: 'workflow.json', input: { structure: 'json', medium: 'ssm', path: input.path } } },
  }), artifact);
  assert.deepEqual(WorkflowDeployment.package(root, {
    workflows: { example: { source: 'workflow.json', deployment_parameter: input.path } },
  }), artifact);
});

test('substitution preserves arrays, escaping, and Step Functions intrinsic strings', () => {
  assert.deepEqual(WorkflowDeployment.substitute({ Subnets: '${subnets}', Name: '${name}', 'Value.$': "States.Format('{}', $.runId)" }, {
    subnets: ['subnet-1', 'subnet-2'], name: 'quoted "name"',
  }), { Subnets: ['subnet-1', 'subnet-2'], Name: 'quoted "name"', 'Value.$': "States.Format('{}', $.runId)" });
  assert.throws(() => WorkflowDeployment.substitute('${missing}', {}), /Missing workflow binding/);
});

test('validates, deploys only definition through CLI, verifies, and skips identical replay', async () => {
  const f = fixture();
  await f.deployment.deploy(f.artifact);
  assert.equal(f.updated(), true);
  const update = f.calls.find(call => call[1] === 'update-state-machine');
  assert.equal(update.includes('--role-arn'), false);
  assert.equal(update.includes('--logging-configuration'), false);
  assert.deepEqual(update.slice(-2), ['--region', 'us-east-1']);
  assert(f.calls.findIndex(call => call[1] === 'validate-state-machine-definition') < f.calls.indexOf(update));
  await f.deployment.deploy(f.artifact);
  assert.equal(f.calls.filter(call => call[1] === 'update-state-machine').length, 1);
  assert.equal(fs.existsSync(update[update.indexOf('--definition') + 1].slice(7)), false);
});

test('rejects wrong-environment artifact before AWS access', async () => {
  const f = fixture();
  f.artifact.environment = 'prod';
  await assert.rejects(f.deployment.deploy(f.artifact), /environment mismatch/);
  assert.equal(f.calls.length, 0);
});

test('rejects validation failure before mutation', async () => {
  const f = fixture({ invalid: true });
  await assert.rejects(f.deployment.deploy(f.artifact), /Invalid workflow/);
  assert.equal(f.updated(), false);
});

test('rejects cross-account or qualified targets', async () => {
  for (const target of [arn.replace('123456789012', '999999999999'), `${arn}:1`]) {
    const f = fixture({ arn: target });
    await assert.rejects(f.deployment.deploy(f.artifact), /workflow target/);
    assert.equal(f.updated(), false);
  }
});

test('preflights all workflows before any mutation', async () => {
  const f = fixture();
  f.artifact.workflows.second = { ...f.artifact.workflows.example, definition: '${missing}' };
  await assert.rejects(f.deployment.deploy(f.artifact));
  assert.equal(f.updated(), false);
});

test('fails if deployed definition cannot be verified', async () => {
  const f = fixture({ stale: true });
  await assert.rejects(f.deployment.deploy(f.artifact), /read-back did not match/);
});

test('semantic comparison ignores JSON object order but preserves array order', () => {
  assert(WorkflowDeployment.equal({ a: 1, b: 2 }, { b: 2, a: 1 }));
  assert(!WorkflowDeployment.equal([1, 2], [2, 1]));
});

test('shell lifecycle packages offline, pushes env-bound artifact, deploys it and selects source changes', t => {
  const { execFileSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-shell-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.cloudgrove'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'workflow.json'), JSON.stringify(definition));
  fs.writeFileSync(path.join(root, '.cloudgrove/deployment-manifest.yml'), JSON.stringify({
    lambda: { artifact: { bucket: 'unused', path: 'lambda' } },
    appsync: { graphql: { artifact: { bucket: 'unused', path: 'graphql' } } },
    sfn: { artifact: { bucket: 'example.${env}', path: '${version}/workflows' }, workflows: {
      example: { code: 'workflow.json', input: { format: 'json', store: 'ssm', path: '/example/${env}/workflows/example/deployment/inputs' } },
    } },
  }));
  fs.writeFileSync(path.join(root, 'bin/aws'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const root = process.env.PROJECT_DIR;
fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(args) + '\\n');
let result = {};
const value = key => args[args.indexOf(key) + 1];
if (args[0] === 's3') {
  const [source, target] = args.slice(2);
  if (source.startsWith('s3://')) fs.copyFileSync(path.join(root, 'stored.json'), target);
  else fs.copyFileSync(source, path.join(root, 'stored.json'));
} else if (args[1] === 'get-caller-identity') result = { Account: '123456789012' };
else if (args[1] === 'get-parameter') result = { Parameter: { Value: JSON.stringify({ state_machine_arn: '${arn}', substitutions: {} }) } };
else if (args[1] === 'describe-state-machine') result = { type: 'STANDARD', definition: fs.existsSync(path.join(root, 'installed.json')) ? fs.readFileSync(path.join(root, 'installed.json'), 'utf8') : JSON.stringify({ StartAt: 'Boot', States: { Boot: { Type: 'Fail' } } }) };
else if (args[1] === 'validate-state-machine-definition') result = { result: 'OK' };
else if (args[1] === 'update-state-machine') fs.copyFileSync(value('--definition').slice(7), path.join(root, 'installed.json'));
else throw new Error('Unexpected operation');
process.stdout.write(JSON.stringify(result));
`);
  fs.chmodSync(path.join(root, 'bin/aws'), 0o755);
  const helper = path.resolve(__dirname, '../src/helpers/domains/awseda.sh');
  const script = `set -euo pipefail
source "$WORKFLOW_TEST_HELPER"
unset ENV
awseda_package_workflows
test ! -e "$PROJECT_DIR/calls.jsonl"
ENV=dev
awseda_push_workflows
awseda_deploy_workflows
awseda_load_manifest
AWS_EDA_CHANGED_FILES=unrelated.js
if awseda_workflows_changed; then exit 90; fi
AWS_EDA_COMPONENTS=sfn
awseda_workflows_changed
legacy_config=$(mktemp "$PROJECT_DIR/legacy.XXXXXX")
jq '.stepfunctions = .sfn | del(.sfn)' "$AWS_EDA_CONFIG_FILE" > "$legacy_config"
AWS_EDA_CONFIG_FILE=$legacy_config
awseda_workflows_changed
test "$(awseda_workflow_artifact_location)" = "s3://example.dev/revision/workflows/deployment.json"
`;
  execFileSync('bash', ['-c', script], { env: { ...process.env, PROJECT_DIR: root, WORKFLOW_TEST_HELPER: helper,
    AWS_EDA_CHANGED_FILES: 'workflow.json', AWS_EDA_REVISION: 'revision', PATH: `${root}/bin:${process.env.PATH}` } });
  const stored = JSON.parse(fs.readFileSync(path.join(root, 'stored.json'), 'utf8'));
  assert.equal(stored.environment, 'dev');
  assert.equal(stored.workflows.example.deployment_parameter, '/example/dev/workflows/example/deployment/inputs');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'installed.json'), 'utf8')), definition);
  const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert(calls.some(call => call.includes('s3://example.dev/revision/workflows/deployment.json')));
  assert(calls.some(call => call[1] === 'get-parameter' && call.includes('/example/dev/workflows/example/deployment/inputs')));
});
