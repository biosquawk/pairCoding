const keys = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(field => Object.hasOwn(value, field));
export const literalPath = s => typeof s === 'string' && s.length > 0 && s.length <= 512 && !s.startsWith('/') && !/[\x00-\x1f\x7f\\:*?![\]{}<>|"$`;&]/u.test(s) && s.split('/').every(p => p && p !== '.' && p !== '..' && !p.startsWith('-'));
const name = s => typeof s === 'string' && s.length <= 256 && /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*(?:#[A-Za-z_$][A-Za-z0-9_$]*)?$/.test(s);

function selectors(values, accepts) {
  if (!Array.isArray(values) || values.length > 100 || new Set(values).size !== values.length) return false;
  for (const value of values) if (!accepts(value)) return false;
  return true;
}

function validateTask(task) {
  if (!keys(task, ['workingDirectory','entry','tests']) ||
      (task.workingDirectory !== '.' && !literalPath(task.workingDirectory)) ||
      !keys(task.tests, ['paths','names']) || !selectors(task.tests.paths, literalPath) || !selectors(task.tests.names, name)) {
    throw new Error('Invalid selectors');
  }
}

const fields = {SCRIPT:['kind','path'],MODULE:['kind','name'],JAVA_MAIN:['kind','className'],SPRING_BOOT:['kind','containerPort','healthPath'],TESTS:['kind']};
function validEntry(entry, mode) {
  switch (entry.kind) {
    case 'SCRIPT': return literalPath(entry.path);
    case 'MODULE': return name(entry.name) && !entry.name.includes('#');
    case 'JAVA_MAIN': return name(entry.className) && !entry.className.includes('#');
    case 'SPRING_BOOT':
      return Number.isInteger(entry.containerPort) && entry.containerPort > 0 && entry.containerPort <= 65535 &&
        typeof entry.healthPath === 'string' && /^\/(?!\/)[^\s?#\\]{0,1023}$/.test(entry.healthPath);
    case 'TESTS': return mode === 'RUN_TESTS';
    default: return false;
  }
}

function validateMaven({ release, task: {entry, tests} }) {
  if (![11,17,21,27].includes(release) || !['JAVA_MAIN','SPRING_BOOT','TESTS'].includes(entry.kind) ||
      tests.paths.length || (entry.kind === 'SPRING_BOOT' && ![21,27].includes(release))) throw new Error('Java task mismatch');
}

function validateScripts({family, release, preview, mode, task: {entry, tests}}) {
  if (release !== null || preview || !['SCRIPT','MODULE','TESTS'].includes(entry.kind) ||
      (entry.kind === 'MODULE' && family !== 'python') || tests.names.length || (mode === 'RUN_TESTS' && !tests.paths.length)) {
    throw new Error('Non-Java task mismatch');
  }
  const ext = family === 'node' ? /\.(?:js|cjs|mjs)$/ : family === 'typescript' ? /\.ts$/ : /\.py$/;
  if ((entry.kind === 'SCRIPT' && !ext.test(entry.path)) || tests.paths.some(p => !ext.test(p))) throw new Error('Source extension mismatch');
}

/** Independent container check. Java release identifies the JDK, never a POM rewrite. */
export function validateSpec(s) {
  if (!keys(s,['schemaVersion','family','release','preview','runId','manifestSha256','mode','task','cache']) ||
      s.schemaVersion !== 1 || !['node','typescript','python','java-maven'].includes(s.family) ||
      !['RUN_MAIN','RUN_TESTS'].includes(s.mode) || typeof s.runId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(s.runId) ||
      typeof s.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(s.manifestSha256) || typeof s.preview !== 'boolean') {
    throw new Error('Invalid runtime spec');
  }
  if (s.cache !== '/cache/0') throw new Error('Invalid managed cache');
  validateTask(s.task);
  const entry = s.task.entry;
  if (!entry || typeof entry.kind !== 'string' || !Object.hasOwn(fields, entry.kind)) throw new Error('Invalid entry');
  if (!keys(entry, fields[entry.kind]) || !validEntry(entry, s.mode)) throw new Error('Invalid entry data');
  if (s.family === 'java-maven') validateMaven(s);
  else validateScripts(s);
  return s;
}
export function canonicalJSON(value) {
  const order = v => Array.isArray(v) ? v.map(order) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,order(v[k])])) : v;
  return JSON.stringify(order(value));
}
export function encodeSpec(spec) {
  validateSpec(spec);
  const encoded=Buffer.from(canonicalJSON(spec),'utf8').toString('base64url');
  if(encoded.length>4096) throw new Error('TASK_CONFIG_INVALID: selectors exceed4096 argument budget');
  return encoded;
}
export function decodeSpec(encoded) {
  if(typeof encoded!=='string' || !/^[A-Za-z0-9_-]{1,4096}$/.test(encoded)) throw new Error('Invalid encoded spec');
  const bytes=Buffer.from(encoded,'base64url');
  if(bytes.toString('base64url')!==encoded) throw new Error('Noncanonical base64url');
  const json=new TextDecoder('utf-8',{fatal:true}).decode(bytes),spec=JSON.parse(json);
  if(canonicalJSON(spec)!==json) throw new Error('Noncanonical/duplicate-key JSON');
  return validateSpec(spec);
}
