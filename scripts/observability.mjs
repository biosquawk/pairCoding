import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const sourceDir = fileURLToPath(new URL('../.observability/',import.meta.url));
const productionProject = 'paircoach-observability';
const dashboardUid = 'paircoach-dashboard';
const components = [
  ['grafana',3000,'/api/health',3310],
  ['tempo',3200,'/ready',3210],
  ['prometheus',9090,'/-/ready',9096],
  ['collector',4318,'/v1/traces',4320]
];
const dataServices = ['grafana','tempo','prometheus'];

export function parseCommand(args) {
  if (args.length!==1 || !['up','status','down','clean'].includes(args[0]))
    throw Error('Usage: npm run observability -- <up|status|down|clean>');
  return args[0];
}

export function portSettings(env, smoke = false) {
  if (env.PAIRCOACH_OBS_BIND !== undefined && env.PAIRCOACH_OBS_BIND !== '127.0.0.1')
    throw Error('Observability can only bind to 127.0.0.1');
  const ports = {};
  for (const [service,,,fallback] of components) {
    const key = 'PAIRCOACH_OBS_'+(service==='collector'?'OTLP':service.toUpperCase())+'_PORT';
    const value = env[key] ?? String(fallback);
    if (!/^(0|[1-9][0-9]{0,4})$/.test(value) || Number(value)>65535 || !smoke && Number(value)<1024)
      throw Error('Invalid loopback port for '+key);
    ports[key] = value;
  }
  const fixed = Object.values(ports).filter(value=>value!=='0');
  if (new Set(fixed).size!==fixed.length) throw Error('Observability ports must be different');
  return ports;
}

export function projectSettings(env) {
  const name = env.PAIRCOACH_OBS_TEST_PROJECT;
  if (name !== undefined) {
    const temp = env.RUN_TMP;
    if (!/^paircoach-obs-smoke-[0-9a-f]{12}$/.test(name) ||
        !temp || !/^\/tmp\/paircoach-pr2-[a-zA-Z0-9]+$/.test(temp) || fs.realpathSync(temp)!==temp)
      throw Error('A smoke project requires a private PairCoach test directory');
    return {name,state:path.join(temp,name),smoke:true};
  }
  const stateHome = env.XDG_STATE_HOME || path.join(homedir(),'.local','state');
  if (!path.isAbsolute(stateHome)) throw Error('XDG_STATE_HOME must be absolute');
  return {name:productionProject,state:path.join(stateHome,'paircoach','observability-stack'),smoke:false};
}

export function composeArguments(project, command) {
  const base = ['compose','--project-directory',sourceDir,'--env-file','/dev/null',
    '--file',path.join(sourceDir,'docker-compose.yml'),'--project-name',project];
  const actions = {
    up:['up','-d','--no-build'],
    status:['ps','--all'],
    down:['down','--remove-orphans'],
    clean:['down','--volumes','--remove-orphans']
  };
  return [...base,...actions[command]];
}

function run(args,env) {
  const result = spawnSync('docker',args,{env,encoding:'utf8',maxBuffer:2*1024*1024,timeout:180_000});
  if (result.error) throw result.error;
  if (result.status!==0) throw Error(result.stderr.trim() || 'Docker command failed');
  return result.stdout.trim();
}

function checkState(opts,create = false) {
  const marker = path.join(opts.state,'.paircoach-observability');
  if (create && !fs.existsSync(opts.state)) {
    fs.mkdirSync(path.dirname(opts.state),{recursive:true,mode:0o700});
    fs.mkdirSync(opts.state,{mode:0o700});
    fs.writeFileSync(marker,opts.name+'\n',{mode:0o600,flag:'wx'});
  }
  const root = fs.lstatSync(opts.state,{throwIfNoEntry:false});
  if (!root) return false;
  const stamp = fs.lstatSync(marker,{throwIfNoEntry:false});
  if (!root.isDirectory() || fs.realpathSync(opts.state)!==opts.state ||
      root.uid!==process.getuid() || root.mode & 0o077 ||
      !stamp?.isFile() || stamp.nlink!==1 || stamp.size>80 || fs.readFileSync(marker,'utf8')!==opts.name+'\n')
    throw Error('Observability state is not a private directory owned by this project');
  for (const service of dataServices) {
    const dir = path.join(opts.state,service);
    if (create && !fs.existsSync(dir)) fs.mkdirSync(dir,{mode:0o700});
    const stat = fs.lstatSync(dir,{throwIfNoEntry:false});
    if (stat && (!stat.isDirectory() || stat.uid!==process.getuid() || stat.mode & 0o077))
      throw Error('Unsafe observability data directory for '+service);
  }
  return true;
}

function bindings(base,env) {
  const result = {};
  for (const [service,port] of components) {
    let output;
    try { output=run([...base,'port',service,String(port)],env); }
    catch { continue; } // A stopped or missing service has no published port.
    if (!/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(output))
      throw Error('Unexpected published bind for '+service);
    result[service]='http://'+output;
  }
  return result;
}

function allocatedBytes(dir) {
  const stat=fs.lstatSync(dir,{throwIfNoEntry:false});
  if (!stat || stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.blocks*512;
  return fs.readdirSync(dir).reduce((total,entry)=>total+allocatedBytes(path.join(dir,entry)),0);
}

async function ready(base,env) {
  const deadline=Date.now()+60_000;
  do {
    const ps = run([...base,'ps','--all','--format','json'],env);
    const entries = ps.startsWith('[') ? JSON.parse(ps) : ps.split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const exited = entries.filter(entry=>entry.State==='exited' || entry.State==='dead');
    if (exited.length) throw Error('Observability services exited: '+exited.map(entry=>entry.Service).join(', '));
    const urls=bindings(base,env);
    const results=await Promise.all(components.map(async([service,,route])=>{
      if (!urls[service]) return false;
      try {
        const response=await fetch(urls[service]+route,{signal:AbortSignal.timeout(1000),redirect:'error'});
        const status=response.status;
        if (service==='grafana') return response.ok && (await response.json()).database==='ok';
        await response.body?.cancel();
        return service==='collector' ? status===405 : response.ok;
      } catch { return false; }
    }));
    if (results.every(Boolean)) return urls;
    await delay(500);
  } while (Date.now()<deadline);
  throw Error('Observability did not become ready in 60 seconds. Check status and the Compose logs.');
}

function verifyRemoval(project,env) {
  const filter=['--filter','label=com.docker.compose.project='+project,'--quiet'];
  for (const args of [['container','ls','--all'],['volume','ls'],['network','ls']]) {
    if (run([...args,...filter],env)) throw Error('Compose left '+args[0]+' resources for '+project);
  }
}

export async function main(args = process.argv.slice(2), environment = process.env) {
  const action=parseCommand(args);
  const opts=projectSettings(environment);
  const env={...environment,...portSettings(environment,opts.smoke),PAIRCOACH_OBS_STATE_DIR:opts.state,
    PAIRCOACH_OBS_UID:String(process.getuid()),PAIRCOACH_OBS_GID:String(process.getgid())};
  const command=composeArguments(opts.name,action);
  const base=composeArguments(opts.name,'status').slice(0,-2);
  const exists=checkState(opts,action==='up');
  const output=run(command,env);
  if (action==='up') {
    const urls=await ready(base,env);
    console.log('Grafana '+urls.grafana+'/d/'+dashboardUid);
    console.log('PAIRCOACH_OTLP_ENDPOINT='+urls.collector);
  } else if (action==='status') {
    if (output) console.log(output);
    for (const [service,url] of Object.entries(bindings(base,env))) console.log(service+' '+url);
    for (const service of dataServices) console.log(service+' data '+allocatedBytes(path.join(opts.state,service))+' bytes');
  } else if (action==='clean') {
    verifyRemoval(opts.name,env);
    if (exists) fs.rmSync(opts.state,{recursive:true});
    console.log('Clean complete for '+opts.name);
  } else console.log('Stopped '+opts.name+' (data retained)');
}

if (process.argv[1] && fileURLToPath(import.meta.url)===path.resolve(process.argv[1])) {
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
}
