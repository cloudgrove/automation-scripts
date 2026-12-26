const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

class WorkflowDeployment {
  constructor({ environment, aws, sleep = () => new Promise(resolve => setTimeout(resolve, 2000)) }) {
    if (!environment) throw new Error('Workflow environment is required');
    this.environment = environment;
    this.aws = aws || ((...args) => {
      const result = spawnSync('aws', [...args, '--output', 'json'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      if (result.status !== 0) throw new Error(`AWS ${args.slice(0, 2).join(' ')} failed: ${result.stderr || result.error?.message}`);
      return JSON.parse(result.stdout || '{}');
    });
    this.sleep = sleep;
  }

  static package(root, config) {
    const workflows = {};
    for (const [id, entry] of Object.entries(config.workflows || {})) {
      const { code = entry.source, input = { format: 'json', store: 'ssm', path: entry.deployment_parameter } } = entry;
      const format = input?.format ?? input?.structure;
      const store = input?.store ?? input?.medium;
      if (typeof code !== 'string' || !code.trim()) throw new Error(`Workflow ${id} requires code`);
      if (format !== 'json' || store !== 'ssm' || typeof input.path !== 'string' || !input.path.trim())
        throw new Error(`Workflow ${id} requires input with format json, store ssm and a path`);
      const filename = fs.realpathSync(path.resolve(root, code));
      if (!filename.startsWith(fs.realpathSync(root) + path.sep)) throw new Error(`Workflow source escapes project: ${id}`);
      workflows[id] = {
        deployment_parameter: input.path,
        definition: JSON.parse(fs.readFileSync(filename, 'utf8')),
      };
    }
    return { format: 1, workflows };
  }

  static substitute(value, bindings) {
    if (Array.isArray(value)) return value.map(item => this.substitute(item, bindings));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.substitute(item, bindings)]));
    if (typeof value !== 'string') return value;
    const exact = /^\$\{([a-zA-Z_][a-zA-Z0-9_]*)\}$/.exec(value);
    if (exact) {
      if (!Object.hasOwn(bindings, exact[1])) throw new Error(`Missing workflow binding: ${exact[1]}`);
      return bindings[exact[1]];
    }
    return value.replace(/\$\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (_, key) => {
      if (!Object.hasOwn(bindings, key) || typeof bindings[key] !== 'string') throw new Error(`Missing string workflow binding: ${key}`);
      return bindings[key];
    });
  }

  async deploy(artifact) {
    if (artifact.format !== 1 || artifact.environment !== this.environment || !artifact.workflows || typeof artifact.workflows !== 'object')
      throw new Error('Workflow artifact format/environment mismatch');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudgrove-workflows-'));
    try {
      const account = this.aws('sts', 'get-caller-identity').Account;
      const prepared = [];
      const targets = new Set();
      // Resolve and validate every definition before updating any state machine.
      for (const [id, entry] of Object.entries(artifact.workflows)) {
        const binding = JSON.parse(this.aws('ssm', 'get-parameter', '--name', entry.deployment_parameter).Parameter.Value);
        const arn = binding.state_machine_arn;
        const match = /^arn:[^:]+:states:([^:]+):(\d{12}):stateMachine:([^:]+)$/.exec(arn);
        if (!match || match[2] !== account || targets.has(arn)) throw new Error(`Invalid, duplicate, or cross-account workflow target: ${id}`);
        targets.add(arn);
        const definition = WorkflowDeployment.substitute(entry.definition, binding.substitutions || {});
        if (!definition?.StartAt || !definition.States) throw new Error(`Missing workflow definition: ${id}`);
        const filename = path.join(directory, `${prepared.length}.json`);
        fs.writeFileSync(filename, JSON.stringify(definition));
        const region = ['--region', match[1]];
        const current = this.aws('stepfunctions', 'describe-state-machine', '--state-machine-arn', arn, ...region);
        const validation = this.aws('stepfunctions', 'validate-state-machine-definition', '--definition', `file://${filename}`, '--type', current.type, ...region);
        if (validation.result !== 'OK') throw new Error(`Invalid workflow ${id}: ${JSON.stringify(validation.diagnostics)}`);
        prepared.push({ id, arn, definition, filename, region, current });
      }
      for (const { id, arn, definition, filename, region, current } of prepared) {
        if (WorkflowDeployment.equal(JSON.parse(current.definition), definition)) {
          console.log(` - Skipping unchanged workflow ${id}`);
          continue;
        }
        this.aws('stepfunctions', 'update-state-machine', '--state-machine-arn', arn, '--definition', `file://${filename}`, ...region);
        let verified = false;
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const installed = this.aws('stepfunctions', 'describe-state-machine', '--state-machine-arn', arn, ...region);
          if (WorkflowDeployment.equal(JSON.parse(installed.definition), definition)) { verified = true; break; }
          await this.sleep();
        }
        if (!verified) throw new Error(`Workflow read-back did not match: ${id}`);
        console.log(` - Deployed and verified workflow ${id}`);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  static equal(left, right) {
    const normalize = value => Array.isArray(value) ? value.map(normalize)
      : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])])) : value;
    return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
  }
}

if (require.main === module) {
  const [action, filename, output] = process.argv.slice(2);
  const input = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (action === 'package') {
    const artifact = WorkflowDeployment.package(process.env.PROJECT_DIR, input);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(artifact, null, 2) + '\n');
  } else if (action === 'bind') {
    if (!process.env.ENV) throw new Error('Workflow environment is required');
    input.environment = process.env.ENV;
    for (const entry of Object.values(input.workflows)) entry.deployment_parameter = entry.deployment_parameter.replaceAll('${env}', process.env.ENV);
    fs.writeFileSync(output, JSON.stringify(input, null, 2) + '\n');
  } else if (action === 'deploy') {
    new WorkflowDeployment({ environment: process.env.ENV }).deploy(input).catch(error => { console.error(error.message); process.exitCode = 1; });
  } else throw new Error(`Unknown workflow action: ${action}`);
}
module.exports = WorkflowDeployment;
