import { XMLParser, XMLValidator } from 'fast-xml-parser';
const list = v => v === undefined ? [] : Array.isArray(v) ? v : [v];
const configurationsOf = plugin => [plugin.configuration ?? {},
  ...list(plugin.executions?.execution).map(e => e.configuration ?? {})];
const forked = value => String(value).toLowerCase() === 'true';

function parseProject(xml) {
  if (typeof xml !== 'string' || Buffer.byteLength(xml) > 4*1024*1024 || /<!\s*(DOCTYPE|ENTITY)/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('Invalid/unsafe effective POM');
  const p = new XMLParser({ ignoreAttributes: false, parseTagValue: false, processEntities: false }).parse(xml).project;
  if (!p || p.modules) throw new Error('Select one Maven module; aggregate reactors require explicit module task.');
  return p;
}

function compilerPlugin(plugins) {
  const compiler = plugins.filter(v => v.artifactId === 'maven-compiler-plugin');
  if (compiler.length !== 1 || typeof compiler[0].version !== 'string' || !/^\d+\.\d+\.\d+$/.test(compiler[0].version ?? '')) throw new Error('Compiler plugin must be explicitly pinned in effective POM');
  if(plugins.some(v=>v.artifactId==='maven-toolchains-plugin')) throw new Error('Alternate Maven toolchain prohibited');
  return compiler[0];
}

function compilerTarget(properties, configurations) {
  const releases = [properties['maven.compiler.release'], properties['maven.compiler.testRelease'], ...configurations.flatMap(c => [c.release, c.testRelease])].filter(v => v !== undefined);
  const targetRelease = Number(releases[0]);
  if (!releases.length || !/^[1-9][0-9]{0,2}$/.test(String(releases[0])) || releases.some(v => String(v) !== String(targetRelease))) throw new Error('TARGET_PROFILE_CONFLICT: effective release is absent, invalid or inconsistent');
  for (const value of [properties['maven.compiler.source'], properties['maven.compiler.target'], properties['maven.compiler.testSource'], properties['maven.compiler.testTarget'], ...configurations.flatMap(c => [c.source,c.target,c.testSource,c.testTarget])].filter(v => v !== undefined)) if (String(value) !== String(targetRelease)) throw new Error('TARGET_PROFILE_CONFLICT: source/target differs');
  return targetRelease;
}

function checkCompiler(properties, compiler, configurations, preview) {
  if (properties['maven.compiler.executable'] || forked(properties['maven.compiler.fork']) ||
      (properties['maven.compiler.compilerId'] && properties['maven.compiler.compilerId'] !== 'javac')) {
    throw new Error('Alternate compiler properties prohibited');
  }
  for (const c of configurations) {
    if (forked(c.fork) || c.executable || c.jdkToolchain || c.compilerId && c.compilerId !== 'javac') throw new Error('Alternate compiler/toolchain prohibited');
    const args = list(c.compilerArgs?.arg).concat(c.compilerArgument ? [c.compilerArgument] : []);
    if (args.length) throw new Error('Extra compiler flags require reviewed adapter support (no hidden release/preview overrides).');
    if (c.enablePreview !== undefined && String(c.enablePreview) !== String(preview)) throw new Error('TARGET_PROFILE_CONFLICT: preview differs');
  }
  const enabled = properties['maven.compiler.enablePreview'] ?? compiler.configuration?.enablePreview ?? 'false';
  if (String(enabled) !== String(preview)) throw new Error('TARGET_PROFILE_CONFLICT: preview differs');
}

function checkSurefire(plugins) {
  const tests = plugins.filter(v => v.artifactId === 'maven-surefire-plugin');
  if (tests.length !== 1 || typeof tests[0].version !== 'string' || !/^\d+\.\d+\.\d+$/.test(tests[0].version)) {
    throw new Error('Surefire must be pinned');
  }
  for (const config of configurationsOf(tests[0])) {
    if (config.reportsDirectory && config.reportsDirectory !== '/artifacts/junit') throw new Error('Custom report directory unsupported');
    if (config.argLine && !/^(?:--enable-preview)?$/.test(config.argLine)) throw new Error('Unreviewed test VM arguments');
  }
}

/** Input MUST be Maven help:effective-pom output. The selected JDK and target release are independent. */
export function inspectEffectivePom(xml, actualJDK, preview) {
  const p = parseProject(xml);
  const plugins = list(p.build?.plugins?.plugin);
  const compiler = compilerPlugin(plugins);
  const properties = p.properties ?? {};
  const configurations = configurationsOf(compiler);
  const targetRelease = compilerTarget(properties, configurations);
  checkCompiler(properties, compiler, configurations, preview);
  checkSurefire(plugins);
  const spring = plugins.find(v => v.artifactId === 'spring-boot-maven-plugin');
  return { actualJDK, targetRelease, release: targetRelease, preview, compilerVersion: compiler.version, springVersion: spring?.version ?? null };
}
