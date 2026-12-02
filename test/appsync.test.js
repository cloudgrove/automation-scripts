const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AppSyncDeployment = require('../src/helpers/domains/appsync');

function fixture(config = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudgrove-appsync-'));
  fs.writeFileSync(path.join(root, 'operation.mjs'), 'export function request(ctx) { return {}; }\nexport function response(ctx) { return ctx.result; }');
  fs.writeFileSync(path.join(root, 'schema.graphql'), 'type Query { fetch: String }');
  const calls = [];
  const functions = new Map();
  const resolvers = new Map();
  const aws = (...args) => {
    calls.push(args);
    const operation = args[1];
    const value = name => args[args.indexOf(name) + 1];
    if (operation === 'list-graphql-apis') return { graphqlApis: [{ name: 'example-dev-api', apiId: 'api' }] };
    if (operation === 'list-data-sources') return { dataSources: [{ name: 'example', type: 'AWS_LAMBDA' }] };
    if (operation === 'list-types') return { types: [{ definition: JSON.stringify({ name: 'Query', fields: [{ name: 'fetch' }] }) }] };
    if (operation === 'list-resolvers') return { resolvers: [...resolvers.values()] };
    if (operation === 'list-functions') return { functions: [...functions.values()] };
    if (operation === 'get-api-cache') throw new Error('NotFoundException');
    if (operation === 'start-schema-creation') return {};
    if (operation === 'get-schema-creation-status') return { status: 'SUCCESS' };
    if (operation === 'get-function') return { functionConfiguration: functions.get(value('--function-id')) };
    if (operation === 'get-resolver') return { resolver: resolvers.get(value('--type-name') + '.' + value('--field-name')) };
    if (['create-function', 'update-function'].includes(operation)) {
      const body = JSON.parse(value('--cli-input-json'));
      const fn = { ...body, functionId: body.functionId || body.name };
      functions.set(fn.functionId, fn);
      return { functionConfiguration: fn };
    }
    if (['create-resolver', 'update-resolver'].includes(operation)) {
      const body = JSON.parse(value('--cli-input-json'));
      resolvers.set(body.typeName + '.' + body.fieldName, body);
      return { resolver: body };
    }
    throw new Error('Unexpected AWS operation: ' + operation);
  };
  const deployment = new AppSyncDeployment({ root, environment: 'dev', config: { api: { name: 'example-${env}-api' }, ...config }, aws });
  return { root, deployment, calls, functions, resolvers };
}

test('ordinary Lambda bindings deploy as UNIT resolvers through the standard application deployer', t => {
  const { root, deployment, resolvers, calls } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]);
  assert.equal(resolvers.get('Query.fetch').kind, 'UNIT');
  assert.equal(calls.filter(call => call[1] === 'create-function').length, 0);
});

test('declared functions precede the original operation, verify read-back and update idempotently', t => {
  const { root, deployment, resolvers, functions, calls } = fixture({
    functions: { authorize: { name: 'authorize', code: 'operation.mjs', data_source: 'example' } },
    resolver_defaults: { Query: { functions: ['authorize'] } }, disable_caching: true,
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [{ type: 'Query', field: 'fetch', data_source: 'example', code: 'operation.mjs' }];
  deployment.deploy('schema.graphql', entries);
  assert.deepEqual(resolvers.get('Query.fetch').pipelineConfig.functions, ['authorize', 'cloudgrove_Query_fetch']);
  const original = fs.readFileSync(path.join(root, 'operation.mjs'), 'utf8');
  assert.equal(functions.get('cloudgrove_Query_fetch').code, original);
  deployment.deploy('schema.graphql', entries);
  assert.equal(calls.filter(call => call[1] === 'create-resolver').length, 1);
  assert.equal(calls.filter(call => call[1] === 'update-resolver').length, 1);
});

test('missing sources, unknown pipeline functions and excessive stages fail without publishing a schema', t => {
  for (const entry of [
    { type: 'Query', field: 'fetch', data_source: 'missing' },
    { type: 'Query', field: 'fetch', data_source: 'example', functions: ['unknown'] },
    { type: 'Query', field: 'fetch', data_source: 'example', functions: Array(10).fill('unknown') },
    { type: 'Query', field: 'fetch', data_source: 'example', before: [] },
  ]) {
    const { root, deployment, calls } = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.throws(() => deployment.deploy('schema.graphql', [entry]));
    assert.equal(calls.some(call => call[1] === 'start-schema-creation'), false);
  }
});

test('failed read-back stops deployment rather than reporting a protected resolver', t => {
  const { root, deployment } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const aws = deployment.aws;
  deployment.aws = (...args) => args[1] === 'get-resolver' ? { resolver: { kind: 'UNIT', code: 'stale' } } : aws(...args);
  assert.throws(() => deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]), /verification failed/);
});

test('only explicitly selected public environment bindings become JSON code definitions', t => {
  const { root, deployment } = fixture({ code_defines: { __CLIENT_IDS__: { lambda: { name: 'example-${env}-user', environment: ['WEB', 'MOBILE'] } } } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  deployment.aws = (...args) => {
    assert.deepEqual(args, ['lambda', 'get-function-configuration', '--function-name', 'example-dev-user']);
    return { Environment: { Variables: { WEB: 'web', MOBILE: 'mobile', SECRET: 'not-exported' } } };
  };
  deployment.resolveDefines();
  assert.deepEqual(deployment.defines, { __CLIENT_IDS__: '["web","mobile"]' });
});

test('declared checkpoint-only resolvers preserve previously implicit null-result fields', t => {
  const { root, deployment, resolvers } = fixture({
    functions: { authorize: { name: 'authorize', code: 'operation.mjs', data_source: 'example' } },
    resolver_defaults: { Query: { functions: ['authorize'] } },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch' }]);
  assert.deepEqual(resolvers.get('Query.fetch').pipelineConfig.functions, ['authorize']);
  assert.match(resolvers.get('Query.fetch').code, /request\(ctx\) \{ return null; \}/);
});

test('API caching fails before schema publication', t => {
  const { root, deployment, calls } = fixture({ disable_caching: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const aws = deployment.aws;
  deployment.aws = (...args) => args[1] === 'get-api-cache' ? { apiCache: { ttl: 60 } } : aws(...args);
  assert.throws(() => deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]), /caching/);
  assert.equal(calls.some(call => call[1] === 'start-schema-creation'), false);
});

test('compiled artifacts retain exact code and public bindings for replay', t => {
  const { root, deployment } = fixture({ functions: { authorize: { name: 'authorize', code: 'operation.mjs', data_source: 'example' } } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'artifact');
  deployment.package(directory, 'schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example', code: 'operation.mjs' }]);
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'deployment.json'), 'utf8'));
  assert.equal(saved.environment, 'dev');
  assert.equal(saved.config.bundle, false);
  for (const entry of [...saved.resolvers, ...Object.values(saved.config.functions)])
    assert.equal(fs.readFileSync(path.join(directory, entry.code), 'utf8'), fs.readFileSync(path.join(root, 'operation.mjs'), 'utf8'));
  const replay = new AppSyncDeployment({ root: directory, dependencyRoot: root, config: saved.config, environment: 'dev', aws: deployment.aws });
  assert.equal(replay.deploy('schema.graphql', saved.resolvers).resolvers, 1);
});

test('a stale first-party binding cannot silently bypass current admission during artifact replay', t => {
  const { root, deployment, calls } = fixture({ code_defines: { __CLIENT_IDS__: { value: ['current'] } } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  deployment.expectedDefines = { __CLIENT_IDS__: '["old"]' };
  assert.throws(() => deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]), /bindings are stale/);
  assert.equal(calls.length, 0);
});

test('the standard loader preserves an explicit caller project and sources its project configuration', t => {
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudgrove-loader-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'project.env'), 'PROJECT_TYPE=awseda/bin\nDOCKER_IMAGE_PREFIX=example/\n');
  spawnSync('git', ['init', '--quiet', root]);
  spawnSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '--quiet', '-m', 'fixture']);
  spawnSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/example/project.git']);
  const loader = path.resolve(__dirname, '../src/helpers/loaders.sh');
  const result = spawnSync('bash', ['-c', 'source "$1"; load_project_variables; test "$PROJECT_TYPE" = awseda/bin; test "$PWD" = "$PROJECT_DIR"', 'bash', loader], {
    cwd: os.tmpdir(), env: { ...process.env, PROJECT_DIR: root }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
});

test('shell libraries without JavaScript test files retain their no-op test lifecycle', t => {
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudgrove-shell-library-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'project.env'), 'PROJECT_TYPE=shell/lib\nDOCKER_IMAGE_PREFIX=example/\n');
  spawnSync('git', ['init', '--quiet', root]);
  spawnSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '--quiet', '-m', 'fixture']);
  spawnSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/example/library.git']);
  const script = path.resolve(__dirname, '../src/cicd/shell/lib/test.sh');
  const result = spawnSync('bash', [script], { cwd: os.tmpdir(), env: { ...process.env, PROJECT_DIR: root }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
