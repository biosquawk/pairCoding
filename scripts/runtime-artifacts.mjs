import { lstatSync, readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
export const MAX_JUNIT_BYTES = 4 * 1024 * 1024;

const xmlChildren = value => value === undefined ? [] : Array.isArray(value) ? value : [value];

function countSuite(suite, depth = 0) {
  if (depth > 64) throw new Error('JUnit suite nesting limit');
  const cases = xmlChildren(suite?.testcase);
  const totals = { tests: cases.length, failures: 0, errors: 0, skipped: 0 };
  for (const testcase of cases) {
    const failed = Number(testcase?.failure !== undefined);
    const error = Number(testcase?.error !== undefined);
    const skipped = Number(testcase?.skipped !== undefined);
    if (failed + error + skipped > 1) throw new Error('JUnit case has conflicting outcomes');
    totals.failures += failed;
    totals.errors += error;
    totals.skipped += skipped;
  }
  for (const child of xmlChildren(suite?.testsuite)) {
    const counts = countSuite(child, depth + 1);
    for (const key of Object.keys(totals)) totals[key] += counts[key];
  }
  for (const [key, count] of Object.entries(totals)) {
    const declared = suite?.['@_' + key];
    if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) !== count)) {
      throw new Error('JUnit suite count differs: ' + key);
    }
  }
  return totals;
}

export function readJUnitEvidence(xml, parser, validator) {
  if (Buffer.byteLength(xml) > MAX_JUNIT_BYTES || /<!\s*(?:DOCTYPE|ENTITY)/i.test(xml) || validator.validate(xml) !== true) {
    throw new Error('Unsafe JUnit');
  }
  const tree = new parser({ ignoreAttributes: false, parseTagValue: false, processEntities: false }).parse(xml);
  const root = tree.testsuite ?? tree.testsuites;
  if (root === undefined) throw new Error('JUnit root');
  return countSuite(root);
}

/** Export standard Surefire XML only AFTER Maven exit, before dispatcher/container terminal exit.
 * Fresh build starts without target; never search the original or old/cache reports. */
export function exportMavenReports(taskDirectory,artifactsDirectory) {
  const source=path.join(taskDirectory,'target','surefire-reports');
  let dir;
  try {dir=lstatSync(source);} catch(error) {if(error.code==='ENOENT')return 0;throw error;}
  if(!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('Unsafe Surefire report directory');
  const names=readdirSync(source).filter(n=>/^TEST-[^/\\]+\.xml$/.test(n)).sort();
  if(names.length>64) throw new Error('Too many Surefire reports');
  let total=0;
  const reports=names.map(name=>{
    const file=path.join(source,name),st=lstatSync(file);
    if(!st.isFile() || st.isSymbolicLink() || st.size>MAX_JUNIT_BYTES || (total+=st.size)>16*1024*1024) throw new Error('Unsafe/oversized Surefire report');
    const bytes=readFileSync(file);
    if(bytes.length!==st.size)throw new Error('Report changed after exit');
    return {name,bytes};
  });
  if(reports.length) {
    const out=path.join(artifactsDirectory,'junit');mkdirSync(out,{recursive:true});
    for(const r of reports)writeFileSync(path.join(out,r.name),r.bytes,{flag:'wx'});
  }
  return reports.length;
}
