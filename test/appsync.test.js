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
  const types = [{ name: 'Query', fields: [{ name: 'fetch' }] }];
  const aws = (...args) => {
    calls.push(args);
    const operation = args[1];
    const value = name => args[args.indexOf(name) + 1];
    if (operation === 'list-graphql-apis') return { graphqlApis: [{ name: 'example-dev-api', apiId: 'api' }] };
    if (operation === 'list-data-sources') return { dataSources: [{ name: 'example', type: 'AWS_LAMBDA' }] };
    if (operation === 'list-types') return { types: types.map(type => ({ definition: JSON.stringify(type), name: type.name })) };
    if (operation === 'list-resolvers') return { resolvers: [...resolvers.values()].filter(resolver => resolver.typeName === value('--type-name')) };
    if (operation === 'list-functions') return { functions: [...functions.values()] };
    if (operation === 'get-api-cache') throw new Error('NotFoundException');
    if (operation === 'start-schema-creation') return {};
    if (operation === 'get-schema-creation-status') return { status: 'SUCCESS' };
    if (operation === 'get-function') return { functionConfiguration: functions.get(value('--function-id')) };
    if (operation === 'delete-function') {
      functions.delete(value('--function-id'));
      return {};
    }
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
  deployment.clock = () => new Date('2026-10-10T10:10:10Z');
  deployment.dataSources.set('example', { name: 'example', type: 'AWS_LAMBDA' });
  deployment.dataSources.set('another', { name: 'another', type: 'AWS_LAMBDA' });
  return { root, deployment, calls, functions, resolvers, types };
}

test('ordinary Lambda bindings deploy as UNIT resolvers through the standard application deployer', t => {
  const { root, deployment, resolvers, calls } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]);
  assert.equal(resolvers.get('Query.fetch').kind, 'UNIT');
  assert.equal(calls.filter(call => call[1] === 'create-function').length, 0);
});

test('per-resolver middleware executes in order and remains specific to its operation', t => {
  const { root, deployment, resolvers } = fixture({
    functions: {
      admission: { name: 'admission', code: 'operation.mjs', data_source: 'example' },
      preflight: { name: 'preflight', code: 'operation.mjs', data_source: 'example' },
    },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [
    { type: 'Query', field: 'fetch', data_source: 'example', middleware: ['admission', 'preflight'] },
    { type: 'Mutation', field: 'save', data_source: 'example', middleware: ['admission'] },
    { type: 'Query', field: 'direct', data_source: 'example', middleware: [] },
    { type: 'Query', field: 'empty', middleware: ['admission'] },
  ];
  deployment.deploy('schema.graphql', entries);
  const operation = deployment.domainFunctionName(entries[0]);
  assert.deepEqual(resolvers.get('Query.fetch').pipelineConfig.functions, ['admission', 'preflight', operation]);
  assert.deepEqual(resolvers.get('Mutation.save').pipelineConfig.functions, ['admission', operation]);
  assert.equal(resolvers.get('Query.direct').kind, 'UNIT');
  assert.deepEqual(resolvers.get('Query.empty').pipelineConfig.functions, ['admission']);
});

test('explicit middleware replaces historical type defaults without changing legacy entry behavior', t => {
  const { root, deployment } = fixture({
    functions: { admission: { name: 'admission', code: 'operation.mjs', data_source: 'example' } },
    resolver_defaults: { Query: { functions: ['admission'] } },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(deployment.pipeline({ type: 'Query', middleware: [] }), []);
  assert.deepEqual(deployment.pipeline({ type: 'Query' }), ['admission']);
  assert.deepEqual(deployment.pipeline({ type: 'Query', functions: [] }), []);
});

test('invalid, ambiguous and subscription middleware fail before schema publication', t => {
  for (const entry of [
    { middleware: null }, { middleware: 'admission' }, { middleware: ['unknown'] }, { middleware: [null] },
    { middleware: Array(10).fill('admission') }, { middleware: [], functions: [] },
    { type: 'Subscription', middleware: ['admission'] },
  ]) {
    const { root, deployment, calls } = fixture({ functions: { admission: { name: 'admission', code: 'operation.mjs', data_source: 'example' } } });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.throws(() => deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example', ...entry }]));
    assert.equal(calls.some(call => call[1] === 'start-schema-creation'), false);
  }
});

test('nested deployment settings override flat compatibility settings, including false values', t => {
  const { root, deployment, resolvers, calls } = fixture({
    bundle: true, disable_caching: true, require_root_resolvers: true,
    deployment: { bundle: false, disable_caching: false, require_root_resolvers: false },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(deployment.config.deployment, { bundle: false, disable_caching: false, require_root_resolvers: false });
  for (const key of ['bundle', 'disable_caching', 'require_root_resolvers']) assert.equal(Object.hasOwn(deployment.config, key), false);
  deployment.bundle = () => { throw new Error('Bundling must remain disabled'); };
  deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example', code: 'operation.mjs' }]);
  assert.equal(resolvers.get('Query.fetch').kind, 'UNIT');
  assert.equal(calls.some(call => ['get-api-cache', 'create-function'].includes(call[1])), false);
});

test('older flat deployment settings normalize while unspecified nested values inherit them', t => {
  const { root, deployment } = fixture({ bundle: true, disable_caching: true, require_root_resolvers: true, deployment: { bundle: false } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(deployment.config.deployment, { bundle: false, disable_caching: true, require_root_resolvers: true });
});

test('declared functions precede the original operation, verify read-back and update idempotently', t => {
  const { root, deployment, resolvers, functions, calls } = fixture({
    functions: { authorize: { name: 'authorize', code: 'operation.mjs', data_source: 'example' } },
    resolver_defaults: { Query: { functions: ['authorize'] } }, disable_caching: true,
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [{ type: 'Query', field: 'fetch', data_source: 'example', code: 'operation.mjs' }];
  deployment.deploy('schema.graphql', entries);
  const name = deployment.domainFunctionName(entries[0]);
  assert.deepEqual(resolvers.get('Query.fetch').pipelineConfig.functions, ['authorize', name]);
  const original = fs.readFileSync(path.join(root, 'operation.mjs'), 'utf8');
  assert.equal(functions.get(name).code, original);
  deployment.deploy('schema.graphql', entries);
  assert.equal(calls.filter(call => call[1] === 'create-resolver').length, 1);
  assert.equal(calls.filter(call => call[1] === 'update-resolver').length, 0);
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

test('identical operations share one verified function across queries and mutations and report the full count', t => {
  const { root, deployment, resolvers, calls } = fixture({
    functions: { authorize: { name: 'authorize', code: 'operation.mjs', data_source: 'example' } },
    resolver_defaults: { Query: { functions: ['authorize'] }, Mutation: { functions: ['authorize'] } },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [
    { type: 'Query', field: 'fetch', data_source: 'example' },
    { type: 'Mutation', field: 'save', data_source: 'example' },
  ];
  const result = deployment.deploy('schema.graphql', entries);
  assert.deepEqual(result, { api: 'api', resolvers: 2, functions: 2, sharedFunctions: 1, domainFunctions: 1, removedFunctions: 0 });
  assert.equal(calls.filter(call => call[1] === 'create-function').length, 2);
  assert.deepEqual(resolvers.get('Query.fetch').pipelineConfig, resolvers.get('Mutation.save').pipelineConfig);
  const name = deployment.domainFunctionName(entries[0]);
  assert.equal(name, 'lambda_example_20261010101010');
  assert.equal(deployment.domainFunctionName({ ...entries[0], field: 'renamed' }), name);
  const replay = deployment.deploy('schema.graphql', entries);
  assert.equal(replay.removedFunctions, 0);
  assert.equal(calls.filter(call => call[1] === 'update-function').length, 2);
});

test('different executable code or data sources remain distinct and content changes get a new name', t => {
  const { root, deployment } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = { data_source: 'example', code: 'operation.mjs' };
  const name = deployment.domainFunctionName(entry);
  fs.copyFileSync(path.join(root, 'operation.mjs'), path.join(root, 'copy.mjs'));
  assert.equal(deployment.domainFunctionName({ ...entry, code: 'copy.mjs' }), name);
  assert.notEqual(deployment.domainFunctionName({ ...entry, data_source: 'another' }), name);
  fs.appendFileSync(path.join(root, 'operation.mjs'), '\nexport const changed = true;');
  assert.notEqual(deployment.domainFunctionName(entry), name);
});

test('service/resource names use UTC timestamps and omit the DynamoDB table infix', t => {
  const { root, deployment } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  deployment.dataSources.set('contact_table_legacy', { type: 'AMAZON_DYNAMODB' });
  deployment.clock = () => new Date('2026-10-10T12:10:10+02:00');
  assert.equal(deployment.domainFunctionName({ data_source: 'contact_table_legacy' }), 'dynamodb_contact_legacy_20261010101010');
  assert.equal(deployment.domainFunctionName({ data_source: 'example' }), 'lambda_example_20261010101010');
});

test('automatic shared and domain functions remain distinct on the same source in the same second', t => {
  const { root, deployment, functions, resolvers } = fixture({
    functions: { authorize: { code: 'operation.mjs', data_source: 'example' } },
    resolver_defaults: { Query: { functions: ['authorize'] } },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [{ type: 'Query', field: 'fetch', data_source: 'example', code: 'operation.mjs' }];
  assert.equal(deployment.deploy('schema.graphql', entries).functions, 2);
  const stages = resolvers.get('Query.fetch').pipelineConfig.functions;
  assert.deepEqual(stages, ['lambda_example_20261010101010', 'lambda_example_20261010101011']);
  assert.equal(functions.get(stages[0]).description, 'cloudgrove:middleware');
  assert.equal(functions.get(stages[1]).description, 'cloudgrove:datasource');
  deployment.clock = () => new Date('2026-12-03T12:00:00Z');
  assert.equal(deployment.deploy('schema.graphql', entries).removedFunctions, 0);
  assert.deepEqual(resolvers.get('Query.fetch').pipelineConfig.functions, stages);
});

test('application-defined timestamp templates stay generic and retain names on unchanged deployment', t => {
  const { root, deployment, resolvers, functions } = fixture({
    functions: { admission: { name: 'authorize_${timestamp}_identity', code: 'operation.mjs', data_source: 'example' } },
    resolver_defaults: { Query: { functions: ['admission'] } },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [{ type: 'Query', field: 'fetch', data_source: 'example' }];
  deployment.deploy('schema.graphql', entries);
  assert.equal(resolvers.get('Query.fetch').pipelineConfig.functions[0], 'authorize_20261010101010_identity');
  assert.equal(functions.get('authorize_20261010101010_identity').description, 'cloudgrove:middleware');
  deployment.clock = () => new Date('2030-01-01T00:00:00Z');
  deployment.deploy('schema.graphql', entries);
  assert.equal(resolvers.get('Query.fetch').pipelineConfig.functions[0], 'authorize_20261010101010_identity');
});

test('legacy owned descriptions migrate in place without changing function IDs or resolver bindings', t => {
  const { root, deployment, functions, resolvers, calls } = fixture({
    functions: { admission: { name: 'authorize_${timestamp}', code: 'operation.mjs', data_source: 'example' } },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [{ type: 'Query', field: 'fetch', data_source: 'example', middleware: ['admission'] }];
  deployment.deploy('schema.graphql', entries);
  const stages = [...resolvers.get('Query.fetch').pipelineConfig.functions];
  functions.get(stages[0]).description = 'cloudgrove:shared:admission';
  functions.get(stages[1]).description = 'cloudgrove:domain';
  deployment.clock = () => new Date('2030-01-01T00:00:00Z');
  calls.length = 0;
  assert.equal(deployment.deploy('schema.graphql', entries).removedFunctions, 0);
  assert.deepEqual(resolvers.get('Query.fetch').pipelineConfig.functions, stages);
  assert.equal(functions.get(stages[0]).description, 'cloudgrove:middleware');
  assert.equal(functions.get(stages[1]).description, 'cloudgrove:datasource');
  assert.equal(calls.some(call => ['create-function', 'delete-function', 'update-resolver'].includes(call[1])), false);
});

test('multiple generated middleware retain distinct bindings with a common role description', t => {
  const { root, deployment, functions, resolvers } = fixture({
    functions: {
      admission: { code: 'operation.mjs', data_source: 'example' },
      preflight: { code: 'operation.mjs', data_source: 'example' },
    },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [{ type: 'Query', field: 'fetch', data_source: 'example', middleware: ['admission', 'preflight'] }];
  assert.equal(deployment.deploy('schema.graphql', entries).functions, 3);
  const stages = [...resolvers.get('Query.fetch').pipelineConfig.functions];
  assert.equal(new Set(stages).size, 3);
  assert.deepEqual(stages.map(id => functions.get(id).description), ['cloudgrove:middleware', 'cloudgrove:middleware', 'cloudgrove:datasource']);
  deployment.clock = () => new Date('2030-01-01T00:00:00Z');
  const result = deployment.deploy('schema.graphql', entries);
  assert.equal(result.functions, 3);
  assert.equal(result.removedFunctions, 0);
  assert.deepEqual(resolvers.get('Query.fetch').pipelineConfig.functions, stages);
});

test('cleanup recognizes both description generations and preserves nested references and unmanaged functions', t => {
  const { root, deployment, functions, resolvers, types } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [index, description] of ['cloudgrove:domain', 'cloudgrove:shared:admission', 'cloudgrove:datasource', 'cloudgrove:middleware'].entries()) {
    functions.set(`stale_${index}`, { name: `stale_${index}`, functionId: `stale_${index}`, description });
    functions.set(`referenced_${index}`, { name: `referenced_${index}`, functionId: `referenced_${index}`, description });
  }
  functions.set('unmanaged', { name: 'unmanaged', functionId: 'unmanaged' });
  types.push({ name: 'Contact', fields: [{ name: 'details' }] });
  resolvers.set('Contact.details', { typeName: 'Contact', fieldName: 'details', pipelineConfig: { functions: [0, 1, 2, 3].map(i => `referenced_${i}`) } });
  const result = deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]);
  assert.equal(result.removedFunctions, 4);
  for (let i = 0; i < 4; i++) {
    assert.equal(functions.has(`stale_${i}`), false);
    assert.equal(functions.has(`referenced_${i}`), true);
  }
  assert.equal(functions.has('unmanaged'), true);
});

test('invalid literal and templated function names fail before schema publication', t => {
  for (const name of ['bad-name', 'bad.name', '${timestamp}', 'bad_${timestamp}_${timestamp}', 'bad_${unknown}', 123, '']) {
    const { root, deployment, calls } = fixture({ functions: { admission: { name, code: 'operation.mjs', data_source: 'example' } } });
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.throws(() => deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]), /Invalid AppSync function name/);
    assert.equal(calls.some(call => call[1] === 'start-schema-creation'), false);
  }
});

test('changed code gets a new timestamp and only unreferenced owned versions are retired', t => {
  const { root, deployment, functions, resolvers } = fixture({
    functions: { authorize: { name: 'authorize', code: 'operation.mjs', data_source: 'example' } },
    resolver_defaults: { Query: { functions: ['authorize'] } },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [{ type: 'Query', field: 'fetch', data_source: 'example', code: 'operation.mjs' }];
  deployment.deploy('schema.graphql', entries);
  const old = resolvers.get('Query.fetch').pipelineConfig.functions[1];
  functions.set('lambda_example_20200101000000', { name: 'lambda_example_20200101000000', functionId: 'unmanaged' });
  fs.appendFileSync(path.join(root, 'operation.mjs'), '\nexport const changed = true;');
  const result = deployment.deploy('schema.graphql', entries);
  assert.equal(result.removedFunctions, 1);
  assert.notEqual(resolvers.get('Query.fetch').pipelineConfig.functions[1], old);
  assert.equal(functions.has(old), false);
  assert.equal(functions.has('lambda_example_20200101000000'), true);
});

test('obsolete owned functions are removed only after rewiring; nested and unrelated references remain', t => {
  const { root, deployment, functions, resolvers, calls, types } = fixture({
    function_name_prefix: 'domain_',
    functions: { authorize: { name: 'authorize', code: 'operation.mjs', data_source: 'example' } },
    resolver_defaults: { Query: { functions: ['authorize'] } },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['domain_Query_fetch', 'domain_nested', 'unrelated']) functions.set(name, { name, functionId: name });
  types.push({ name: 'Contact', fields: [{ name: 'details' }] });
  resolvers.set('Query.fetch', { typeName: 'Query', fieldName: 'fetch', pipelineConfig: { functions: ['authorize', 'domain_Query_fetch'] } });
  resolvers.set('Contact.details', { typeName: 'Contact', fieldName: 'details', pipelineConfig: { functions: ['domain_nested'] } });
  const result = deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]);
  assert.equal(result.removedFunctions, 1);
  assert.equal(functions.has('domain_Query_fetch'), false);
  assert.equal(functions.has('domain_nested'), true);
  assert.equal(functions.has('unrelated'), true);
  const deletion = calls.findIndex(call => call[1] === 'delete-function');
  assert.ok(deletion > calls.findLastIndex(call => call[1] === 'get-resolver'));
});

test('failed resolver verification never removes old functions', t => {
  const { root, deployment, functions, calls } = fixture({ function_name_prefix: 'domain_' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  functions.set('domain_old', { name: 'domain_old', functionId: 'domain_old' });
  const aws = deployment.aws;
  deployment.aws = (...args) => args[1] === 'get-resolver' ? { resolver: {} } : aws(...args);
  assert.throws(() => deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]), /verification failed/);
  assert.equal(calls.some(call => call[1] === 'delete-function'), false);
  assert.equal(functions.has('domain_old'), true);
});

test('failed read-back stops deployment rather than reporting a protected resolver', t => {
  const { root, deployment } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const aws = deployment.aws;
  deployment.aws = (...args) => args[1] === 'get-resolver' ? { resolver: { kind: 'UNIT', code: 'stale' } } : aws(...args);
  assert.throws(() => deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]), /verification failed/);
});

test('listed resolver drift is repaired while exactly matching bindings are left unchanged', t => {
  const { root, deployment, resolvers, calls } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entries = [{ type: 'Query', field: 'fetch', data_source: 'example' }];
  deployment.deploy('schema.graphql', entries);
  deployment.deploy('schema.graphql', entries);
  assert.equal(calls.filter(call => call[1] === 'update-resolver').length, 0);
  resolvers.get('Query.fetch').runtime.runtimeVersion = 'stale';
  deployment.deploy('schema.graphql', entries);
  assert.equal(calls.filter(call => call[1] === 'update-resolver').length, 1);
  assert.equal(resolvers.get('Query.fetch').runtime.runtimeVersion, '1.0.0');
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

test('flat and nested caching enforcement fail before schema publication', t => {
  for (const config of [{ disable_caching: true }, { deployment: { disable_caching: true } }]) {
    const { root, deployment, calls } = fixture(config);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const aws = deployment.aws;
    deployment.aws = (...args) => args[1] === 'get-api-cache' ? { apiCache: { ttl: 60 } } : aws(...args);
    assert.throws(() => deployment.deploy('schema.graphql', [{ type: 'Query', field: 'fetch', data_source: 'example' }]), /caching/);
    assert.equal(calls.some(call => call[1] === 'start-schema-creation'), false);
  }
});

test('compiled artifacts retain exact code and public bindings for replay', t => {
  const { root, deployment } = fixture({
    deployment: { bundle: true, disable_caching: true },
    functions: { authorize: { name: 'authorize_${timestamp}', code: 'operation.mjs', data_source: 'example' } },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let bundled = 0;
  deployment.bundle = options => {
    bundled++;
    return { outputFiles: [{ text: fs.readFileSync(options.entryPoints[0], 'utf8') }] };
  };
  const directory = path.join(root, 'artifact');
  const entries = [{ type: 'Query', field: 'fetch', data_source: 'example', code: 'operation.mjs', middleware: ['authorize'] }];
  deployment.deploy('schema.graphql', entries);
  deployment.package(directory, 'schema.graphql', entries);
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'deployment.json'), 'utf8'));
  assert.equal(saved.environment, 'dev');
  assert.deepEqual(saved.resolvers[0].middleware, ['authorize']);
  assert.ok(bundled > 0);
  assert.equal(Object.hasOwn(saved.config, 'bundle'), false);
  assert.deepEqual(saved.config.deployment, { bundle: false, disable_caching: true, require_root_resolvers: false });
  for (const entry of [...saved.resolvers, ...Object.values(saved.config.functions)])
    assert.equal(fs.readFileSync(path.join(directory, entry.code), 'utf8'), fs.readFileSync(path.join(root, 'operation.mjs'), 'utf8'));
  const replay = new AppSyncDeployment({
    root: directory, dependencyRoot: root, config: saved.config, environment: 'dev', aws: deployment.aws,
    clock: () => new Date('2030-01-01T00:00:00Z'), bundle: () => { throw new Error('Compiled artifacts must not be bundled again'); },
  });
  assert.equal(replay.deploy('schema.graphql', saved.resolvers).resolvers, 1);
  assert.equal(replay.sharedFunctionName('authorize', saved.config.functions.authorize), deployment.sharedFunctionName('authorize', deployment.config.functions.authorize));
  assert.equal(replay.domainFunctionName(saved.resolvers[0]), deployment.domainFunctionName(entries[0]));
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
