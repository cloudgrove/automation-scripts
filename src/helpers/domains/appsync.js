const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

class AppSyncDeployment {
  constructor({ root, config, environment, aws, bundle, dependencyRoot = root, expectedDefines = null, clock = () => new Date() }) {
    this.root = root;
    this.dependencyRoot = dependencyRoot;
    const { bundle: bundleCode, disable_caching: disableCaching, require_root_resolvers: requireRootResolvers, ...settings } = config;
    this.config = {
      ...settings,
      deployment: {
        bundle: bundleCode ?? false, disable_caching: disableCaching ?? false,
        require_root_resolvers: requireRootResolvers ?? false, ...settings.deployment,
      },
    };
    this.environment = environment;
    this.aws = aws || ((...args) => AppSyncDeployment.command('aws', [...args, '--output', 'json']));
    this.bundle = bundle || (options => createRequire(path.join(dependencyRoot, 'src/package.json'))('esbuild').buildSync(options));
    this.functions = new Map();
    this.defines = {};
    this.expectedDefines = expectedDefines;
    this.codeCache = new Map();
    this.publishedFunctions = new Set();
    this.dataSources = new Map();
    this.functionNames = new Map();
    this.allocatedNames = new Set();
    this.clock = clock;
  }

  static command(program, args) {
    const result = spawnSync(program, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (result.status !== 0) throw new Error(`${program} ${args.slice(0, 2).join(' ')} failed: ${result.stderr || result.error?.message || result.status}`);
    return JSON.parse(result.stdout || '{}');
  }

  render(value) {
    return value.replaceAll('${env}', this.environment);
  }

  file(filename) {
    const resolved = path.resolve(this.root, filename);
    if (!resolved.startsWith(path.resolve(this.root) + path.sep) || !fs.statSync(resolved).isFile()) throw new Error(`Invalid application source: ${filename}`);
    return resolved;
  }

  resolveDefines() {
    this.defines = {};
    this.codeCache.clear();
    for (const [name, binding] of Object.entries(this.config.code_defines || {})) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) throw new Error(`Invalid code define: ${name}`);
      if (binding.lambda) {
        const result = this.aws('lambda', 'get-function-configuration', '--function-name', this.render(binding.lambda.name));
        const names = binding.lambda.environment;
        if (!Array.isArray(names) || !names.length) throw new Error(`Missing explicit environment attributes for ${name}`);
        const values = names.map(key => result.Environment?.Variables?.[key]);
        if (values.some(value => typeof value !== 'string' || !value)) throw new Error(`Missing public code binding: ${name}`);
        this.defines[name] = JSON.stringify([...new Set(values)]);
      } else this.defines[name] = JSON.stringify(binding.value);
    }
  }

  verifyDefines() {
    if (this.expectedDefines && JSON.stringify(this.expectedDefines) !== JSON.stringify(this.defines))
      throw new Error('Artifact public code bindings are stale; rebuild and verify this release');
  }

  code(filename) {
    if (!this.config.deployment.bundle) return fs.readFileSync(this.file(filename), 'utf8');
    if (this.codeCache.has(filename)) return this.codeCache.get(filename);
    const result = this.bundle({
      entryPoints: [this.file(filename)], bundle: true, write: false, format: 'esm', platform: 'neutral',
      target: 'es2020', external: ['@aws-appsync/*'], define: this.defines,
    });
    this.codeCache.set(filename, result.outputFiles[0].text);
    return result.outputFiles[0].text;
  }

  entries() {
    const directory = path.join(this.root, '.cloudgrove/appsync/resolvers');
    return fs.readdirSync(directory).filter(name => /\.ya?ml$/.test(name)).sort().flatMap(name =>
      AppSyncDeployment.command('yq', ['-o=json', '.', path.join(directory, name)]));
  }

  operation(entry) {
    if (entry.code) return this.code(entry.code);
    return `import { util } from '@aws-appsync/utils';
export function request(ctx) {
  return { operation: 'Invoke', payload: { arguments: ctx.args, identity: ctx.identity, info: ctx.info, source: ctx.source, request: ctx.request } };
}
export function response(ctx) {
  if (ctx.error) util.error(ctx.error.message, ctx.error.type);
  return ctx.result;
}`;
  }

  pipeline(entry) {
    if (Object.hasOwn(entry, 'middleware') && Object.hasOwn(entry, 'functions'))
      throw new Error(`Use middleware or legacy functions, not both: ${entry.type}.${entry.field}`);
    const prefix = Object.hasOwn(entry, 'middleware')
      ? entry.middleware : entry.functions ?? this.config.resolver_defaults?.[entry.type]?.functions ?? [];
    if (!Array.isArray(prefix) || prefix.length > 9) throw new Error(`Invalid resolver middleware: ${entry.type}.${entry.field}`);
    for (const name of prefix)
      if (typeof name !== 'string' || !Object.hasOwn(this.config.functions || {}, name)) throw new Error(`Unknown AppSync function: ${name}`);
    return prefix;
  }

  domainFunctionName(entry) {
    return this.functionName(entry, this.operation(entry), 'domain');
  }

  functionName(entry, code, role, nameTemplate = null) {
    const signature = JSON.stringify([role, entry.data_source, code, 'APPSYNC_JS', '1.0.0', nameTemplate]);
    if (this.functionNames.has(signature)) return this.functionNames.get(signature);
    const source = this.dataSources.get(entry.data_source);
    if (!source?.type) throw new Error(`Missing data source type: ${entry.data_source}`);
    const service = source.type.replace(/^(AWS|AMAZON)_/, '').toLowerCase();
    const resource = source.type === 'AMAZON_DYNAMODB' ? entry.data_source.replace(/_table(?=_legacy$|$)/, '') : entry.data_source;
    const [prefix, suffix] = (nameTemplate || `${service}_${resource}_` + '${timestamp}').split('${timestamp}');
    const reusable = [...this.functions.values()].filter(fn =>
      [role === 'domain' ? 'cloudgrove:datasource' : 'cloudgrove:middleware', `cloudgrove:${role}`].includes(fn.description) &&
      fn.dataSourceName === entry.data_source && fn.code === code &&
      fn.runtime?.name === 'APPSYNC_JS' && fn.runtime?.runtimeVersion === '1.0.0' &&
      fn.name.startsWith(prefix) && fn.name.endsWith(suffix) &&
      /^\d{14}$/.test(fn.name.slice(prefix.length, suffix ? -suffix.length : undefined)) && !this.allocatedNames.has(fn.name));
    let name = reusable.sort((a, b) => a.name.localeCompare(b.name))[0]?.name;
    let timestamp = this.clock().getTime();
    while (!name || this.allocatedNames.has(name)) {
      const candidate = prefix + new Date(timestamp).toISOString().replace(/\D/g, '').slice(0, 14) + suffix;
      timestamp += 1000;
      if (!this.functions.has(candidate) && !this.allocatedNames.has(candidate)) name = candidate;
    }
    this.allocatedNames.add(name);
    this.functionNames.set(signature, name);
    return name;
  }

  sharedFunctionName(key, entry) {
    return this.usesGeneratedName(entry) ? this.functionName(entry, this.code(entry.code), `shared:${key}`, entry.name) : entry.name;
  }

  usesGeneratedName(entry) {
    return entry.name === undefined || (typeof entry.name === 'string' && entry.name.includes('${timestamp}'));
  }

  validate(entries) {
    const keys = new Set();
    for (const entry of entries) {
      const key = `${entry.type}.${entry.field}`;
      if (keys.has(key)) throw new Error(`Duplicate resolver: ${key}`);
      keys.add(key);
      if (![entry.type, entry.field].every(name => typeof name === 'string' && /^[_A-Za-z][_0-9A-Za-z]*$/.test(name)))
        throw new Error(`Invalid resolver name: ${key}`);
      if (!entry.type || !entry.field || (!entry.data_source && !this.pipeline(entry).length)) throw new Error(`Incomplete resolver: ${key}`);
      if (Object.hasOwn(entry, 'before')) throw new Error('Use declared AppSync functions, not before stages');
      if (entry.type === 'Subscription' && this.pipeline(entry).length) throw new Error('Subscription admission and response filters must stay in their resolver code');
      this.pipeline(entry);
      this.operation(entry);
    }
    const names = new Set();
    for (const [key, entry] of Object.entries(this.config.functions || {})) {
      if (!this.usesGeneratedName(entry) && names.has(entry.name)) throw new Error(`Duplicate AppSync function name: ${entry.name}`);
      if (!this.usesGeneratedName(entry)) names.add(entry.name);
      if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(key)) throw new Error(`Invalid function key: ${key}`);
      if (!entry.data_source || !entry.code) throw new Error('Shared functions require data_source and code');
      if (entry.name !== undefined && (typeof entry.name !== 'string' || !/^[_A-Za-z][_0-9A-Za-z]*$/.test(entry.name.replace('${timestamp}', '20000101000000'))))
        throw new Error(`Invalid AppSync function name: ${entry.name}`);
      this.code(entry.code);
    }
  }

  validateSchema(schema, entries) {
    if (!this.config.deployment.require_root_resolvers) return;
    const graphql = createRequire(path.join(this.dependencyRoot, 'src/package.json'))('graphql');
    const ast = graphql.parse(fs.readFileSync(this.file(schema), 'utf8'));
    for (const type of ['Query', 'Mutation', 'Subscription']) {
      const declared = new Set(entries.filter(entry => entry.type === type).map(entry => entry.field));
      const fields = ast.definitions.filter(definition => definition.name?.value === type).flatMap(definition => definition.fields || []);
      if (fields.some(field => !declared.has(field.name.value))) throw new Error(`Every ${type} field requires an explicit resolver declaration`);
    }
  }

  package(directory, schema, entries = this.entries()) {
    this.resolveDefines();
    this.verifyDefines();
    this.validate(entries);
    this.validateSchema(schema, entries);
    fs.mkdirSync(path.join(directory, 'code'), { recursive: true });
    const config = JSON.parse(JSON.stringify(this.config));
    const write = (name, code) => {
      const filename = `code/${name}.mjs`;
      fs.writeFileSync(path.join(directory, filename), code);
      return filename;
    };
    for (const [name, entry] of Object.entries(config.functions || {})) entry.code = write(`function-${name}`, this.code(entry.code));
    const resolvers = entries.map(entry => entry.data_source
      ? { ...entry, code: write(`resolver-${entry.type}-${entry.field}`, this.operation(entry)) } : { ...entry });
    config.deployment.bundle = false;
    fs.writeFileSync(path.join(directory, 'deployment.json'), JSON.stringify({ environment: this.environment, code_defines: this.defines, config, resolvers }, null, 2));
    fs.copyFileSync(this.file(schema), path.join(directory, 'schema.graphql'));
    return { resolvers: resolvers.length };
  }

  upsertFunction(api, name, entry, code, description = entry.description) {
    const existing = this.functions.get(name);
    if (this.publishedFunctions.has(name)) return existing.functionId;
    const body = { apiId: api, name, dataSourceName: entry.data_source, code, runtime: { name: 'APPSYNC_JS', runtimeVersion: '1.0.0' } };
    if (description !== undefined) body.description = description;
    if (existing) body.functionId = existing.functionId;
    const result = this.aws('appsync', existing ? 'update-function' : 'create-function', '--cli-input-json', JSON.stringify(body)).functionConfiguration;
    if (!result?.functionId) throw new Error(`Missing AppSync function ID: ${name}`);
    this.functions.set(name, result);
    const actual = this.aws('appsync', 'get-function', '--api-id', api, '--function-id', result.functionId).functionConfiguration;
    if (actual?.code !== code || actual.dataSourceName !== entry.data_source || actual.runtime?.runtimeVersion !== '1.0.0') throw new Error(`AppSync function verification failed: ${name}`);
    if (description !== undefined && actual.description !== description) throw new Error(`AppSync function ownership verification failed: ${name}`);
    this.publishedFunctions.add(name);
    return result.functionId;
  }

  resolver(api, entry, ids, existing) {
    const functions = this.pipeline(entry);
    const code = this.operation(entry);
    const body = {
      apiId: api, typeName: entry.type, fieldName: entry.field,
      kind: functions.length ? 'PIPELINE' : 'UNIT', runtime: { name: 'APPSYNC_JS', runtimeVersion: '1.0.0' },
    };
    if (functions.length) {
      const stages = functions.map(name => ids[name]);
      if (entry.data_source) {
        const name = this.domainFunctionName(entry);
        stages.push(this.upsertFunction(api, name, entry, code, 'cloudgrove:datasource'));
      }
      body.pipelineConfig = { functions: stages };
      body.code = `export function request(ctx) { return ${entry.data_source ? '{}' : 'null'}; }\nexport function response(ctx) { return ctx.prev.result; }`;
    } else {
      body.dataSourceName = entry.data_source;
      body.code = code;
    }
    const keys = ['kind', 'code', 'dataSourceName', 'pipelineConfig', 'runtime'];
    const previous = existing.get(`${entry.type}.${entry.field}`);
    if (previous && keys.every(key => JSON.stringify(previous[key]) === JSON.stringify(body[key]))) return;
    this.aws('appsync', previous ? 'update-resolver' : 'create-resolver', '--cli-input-json', JSON.stringify(body));
    const actual = this.aws('appsync', 'get-resolver', '--api-id', api, '--type-name', entry.type, '--field-name', entry.field).resolver;
    for (const key of keys)
      if (JSON.stringify(actual?.[key]) !== JSON.stringify(body[key])) throw new Error(`Resolver verification failed: ${entry.type}.${entry.field} (${key})`);
  }

  roots(api) {
    return this.aws('appsync', 'list-types', '--api-id', api, '--format', 'JSON').types
      .map(type => JSON.parse(type.definition)).filter(type => ['Query', 'Mutation', 'Subscription'].includes(type.name));
  }

  pruneFunctions(api) {
    const prefix = this.config.function_name_prefix;
    const stale = [...this.functions.values()].filter(fn =>
      (/^cloudgrove:(datasource|middleware|domain|shared:[A-Za-z][A-Za-z0-9_-]*)$/.test(fn.description || '') || (prefix && fn.name.startsWith(prefix))) &&
      !this.publishedFunctions.has(fn.name));
    if (!stale.length) return 0;
    const referenced = new Set();
    const types = this.aws('appsync', 'list-types', '--api-id', api, '--format', 'JSON').types;
    for (const type of types) {
      if (!Array.isArray(JSON.parse(type.definition).fields)) continue;
      const resolvers = this.aws('appsync', 'list-resolvers', '--api-id', api, '--type-name', type.name).resolvers;
      for (const resolver of resolvers)
        for (const id of resolver.pipelineConfig?.functions || []) referenced.add(id);
    }
    let removed = 0;
    for (const fn of stale) {
      if (referenced.has(fn.functionId)) continue;
      this.aws('appsync', 'delete-function', '--api-id', api, '--function-id', fn.functionId);
      this.functions.delete(fn.name);
      removed++;
    }
    return removed;
  }

  deploy(schema, entries = this.entries()) {
    this.functions.clear();
    this.publishedFunctions.clear();
    this.functionNames.clear();
    this.allocatedNames = new Set(Object.values(this.config.functions || {}).filter(entry => !this.usesGeneratedName(entry)).map(entry => entry.name));
    this.resolveDefines();
    this.verifyDefines();
    this.validate(entries);
    this.validateSchema(schema, entries);
    const name = this.render(this.config.api.name);
    const apis = this.aws('appsync', 'list-graphql-apis').graphqlApis.filter(api => api.name === name);
    if (apis.length !== 1) throw new Error(`Expected exactly one application API: ${name}`);
    if (this.config.api.authentication_type && apis[0].authenticationType !== this.config.api.authentication_type)
      throw new Error('Application API authentication mode does not match its declaration');
    const api = apis[0].apiId;
    const sources = new Map(this.aws('appsync', 'list-data-sources', '--api-id', api).dataSources.map(source => [source.name, source]));
    this.dataSources = sources;
    for (const entry of [...entries, ...Object.values(this.config.functions || {})])
      if (entry.data_source && !sources.has(entry.data_source)) throw new Error(`Missing infrastructure-owned data source: ${entry.data_source}`);
    for (const entry of Object.values(this.config.functions || {})) {
      if (!entry.lambda_function) continue;
      const expected = this.aws('lambda', 'get-function-configuration', '--function-name', this.render(entry.lambda_function));
      if (sources.get(entry.data_source)?.lambdaConfig?.lambdaFunctionArn !== expected.FunctionArn)
        throw new Error(`Data source does not target its declared Lambda: ${entry.data_source}`);
    }
    for (const fn of this.aws('appsync', 'list-functions', '--api-id', api).functions) this.functions.set(fn.name, fn);
    for (const [key, entry] of Object.entries(this.config.functions || {})) this.sharedFunctionName(key, entry);
    for (const entry of entries.filter(value => value.data_source && this.pipeline(value).length)) this.domainFunctionName(entry);
    if (this.config.deployment.disable_caching) {
      try {
        const cache = this.aws('appsync', 'get-api-cache', '--api-id', api);
        if (cache.apiCache) throw new Error('Application requires API caching to be disabled');
      } catch (error) { if (!String(error.message).includes('NotFoundException')) throw error; }
    }
    if (this.config.deployment.disable_caching) {
      for (const root of this.roots(api)) {
        const resolvers = this.aws('appsync', 'list-resolvers', '--api-id', api, '--type-name', root.name).resolvers;
        if (resolvers.some(resolver => resolver.cachingConfig?.ttl)) throw new Error('Application requires resolver caching to be disabled');
      }
    }
    this.aws('appsync', 'start-schema-creation', '--api-id', api, '--definition', `fileb://${this.file(schema)}`);
    let ready = false;
    for (let attempt = 0; attempt < 180; attempt++) {
      const result = this.aws('appsync', 'get-schema-creation-status', '--api-id', api);
      if (['SUCCESS', 'ACTIVE'].includes(result.status)) { ready = true; break; }
      if (result.status === 'FAILED') throw new Error('AppSync schema creation failed');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
    if (!ready) throw new Error('AppSync schema creation timed out');
    const roots = this.roots(api);
    const existing = new Map();
    for (const root of roots) {
      const declared = new Set(entries.filter(entry => entry.type === root.name).map(entry => entry.field));
      if (this.config.deployment.require_root_resolvers && root.fields.some(field => !declared.has(field.name)))
        throw new Error(`Every ${root.name} field requires an explicit resolver declaration`);
      for (const item of this.aws('appsync', 'list-resolvers', '--api-id', api, '--type-name', root.name).resolvers) {
        if (this.config.deployment.disable_caching && item.cachingConfig?.ttl) throw new Error('Application requires resolver caching to be disabled');
        existing.set(`${item.typeName}.${item.fieldName}`, item);
      }
    }
    for (const type of new Set(entries.map(entry => entry.type))) {
      if (roots.some(root => root.name === type)) continue;
      for (const item of this.aws('appsync', 'list-resolvers', '--api-id', api, '--type-name', type).resolvers)
        existing.set(`${item.typeName}.${item.fieldName}`, item);
    }
    const ids = {};
    for (const [key, entry] of Object.entries(this.config.functions || {})) {
      const name = this.sharedFunctionName(key, entry);
      ids[key] = this.upsertFunction(api, name, entry, this.code(entry.code), this.usesGeneratedName(entry) ? 'cloudgrove:middleware' : entry.description);
    }
    for (const entry of entries) this.resolver(api, entry, ids, existing);
    const removedFunctions = this.pruneFunctions(api);
    const sharedFunctions = Object.keys(ids).length;
    return {
      api, resolvers: entries.length, functions: this.publishedFunctions.size,
      sharedFunctions, domainFunctions: this.publishedFunctions.size - sharedFunctions, removedFunctions,
    };
  }
}

module.exports = AppSyncDeployment;

if (require.main === module) {
  try {
    const artifact = process.env.AWS_EDA_GRAPHQL_ARTIFACT_DIR;
    let config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
    let root = process.env.PROJECT_DIR;
    let schema = process.argv[3];
    let entries;
    let expectedDefines = null;
    if (artifact) {
      const saved = JSON.parse(fs.readFileSync(path.join(artifact, 'deployment.json'), 'utf8'));
      if (saved.environment !== process.env.ENV) throw new Error('GraphQL artifact environment does not match the deployment target');
      config = saved.config;
      entries = saved.resolvers;
      expectedDefines = saved.code_defines;
      root = path.resolve(artifact);
      schema = 'schema.graphql';
    }
    const deployment = new AppSyncDeployment({ root, dependencyRoot: process.env.PROJECT_DIR, environment: process.env.ENV, config, expectedDefines });
    const result = process.argv[4] === '--package'
      ? deployment.package(process.argv[5], schema) : deployment.deploy(schema, entries);
    console.log(JSON.stringify(result));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
