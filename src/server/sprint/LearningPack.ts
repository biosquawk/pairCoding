import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {LearningPack,LearningTask,KnowledgeFragment} from '../../shared/sprint';
import {canonicalDirectory,readRecord,privateDirectory,createRecord} from '../runtime-coordinator/storage';
import {TransportError} from '../transport';
import {DEFAULT_EXERCISE_AI_CONSENT} from '../../shared/runtime-v2';
import {validateSettingsV2} from '../../shared/validation-v2';
export const DEFAULT_PACK_PATH=fileURLToPath(new URL('../../../learning-packs/rest-spring/',import.meta.url));
const fail=(message:string):never=>{throw new TransportError(409,'LEARNING_PACK_INVALID',message);};
const id=(v:unknown):v is string=>typeof v==='string'&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(v);
const safe=(v:unknown):v is string=>typeof v==='string'&&v.length<1024&&v.split('/').every(id);
function packDocument(root:string,file:string) {
  try {
    const bytes=readRecord(path.join(root,file),262144)!;
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  } catch {
    return fail('Cannot read ' + file + ' as a learning pack document.');
  }
}

function validTopics(topics: LearningPack['topics']) {
  return Array.isArray(topics) && topics.length > 0 && topics.length <= 20 &&
    topics.every(topic => id(topic?.id) && typeof topic.title === 'string') &&
    new Set(topics.map(topic=>topic.id)).size === topics.length;
}

function validSource(source: KnowledgeFragment): boolean {
  if (!id(source?.id) || !['AUTHOR_TRAINING','USER_MATERIAL','REFERENCE'].includes(source.sourceKind)) return false;
  if (typeof source.sourceTitle !== 'string' || source.sourceTitle.length > 200 ||
      typeof source.section !== 'string' || source.section.length > 120 ||
      typeof source.text !== 'string' || source.text.length > 4000) return false;
  const quote = source.quote;
  return quote === undefined || (typeof quote === 'string' && quote.length <= 240 && source.text.includes(quote));
}

function validTask(task: LearningTask, topics: Set<string>, sources: Set<string>) {
  if (!id(task?.id) || !topics.has(task.topicId) || !safe(task.exercisePath) || task.exercisePath !== 'tasks/'+task.id) return false;
  if (typeof task.title !== 'string' || task.title.length > 160 || !['IMPLEMENTATION','BUGFIX'].includes(task.kind) ||
      typeof task.ready !== 'boolean') return false;
  if (!Number.isInteger(task.difficulty) || task.difficulty < 1 || task.difficulty > 5 ||
      !Number.isInteger(task.estimatedMinutes) || task.estimatedMinutes < 1 || task.estimatedMinutes > 240) return false;
  return Array.isArray(task.sourceIds) && task.sourceIds.length > 0 && task.sourceIds.every(s=>sources.has(s));
}

/** Only the opened project's own metadata can supply a local pack. An explicit server selection wins. */
export function projectPackPath(directory: string | undefined, configured?: string): string | undefined {
  if (configured !== undefined || !directory) return configured;
  const root = path.join(directory, '.pairCoding', 'learning-pack');
  const entry = fs.lstatSync(root, {throwIfNoEntry:false});
  if (!entry) return undefined;
  if (!entry.isDirectory()) fail('Invalid project learning pack directory.');
  return root;
}

export function readLearningPack(root=DEFAULT_PACK_PATH):LearningPack {
  canonicalDirectory(root);
  const c=packDocument(root,'curriculum.json') as LearningPack;
  const k=packDocument(root,'knowledge-index.json') as Pick<LearningPack,'sources'>;
  if (!id(c?.id) || !id(c.version) || typeof c.title !== 'string' || !validTopics(c.topics) ||
      (c.ordered !== undefined && typeof c.ordered !== 'boolean') ||
      !Array.isArray(c.tasks) || c.tasks.length > 100 || !Array.isArray(k?.sources) || k.sources.length > 100)
    fail('Invalid curriculum or index.');
  const sources=k.sources, tasks=c.tasks;
  const sourceIds=new Set(sources.map(source=>source?.id));
  if (sourceIds.size !== sources.length || !sources.every(validSource)) fail('Unknown source or quote not present in fragment.');
  const topics=new Set(c.topics.map(topic=>topic.id));
  if (new Set(tasks.map(task=>task?.id)).size !== tasks.length || !tasks.every(task=>validTask(task,topics,sourceIds)))
    fail('Invalid task or unknown source.');
  for(const task of tasks)canonicalDirectory(path.join(root,task.exercisePath));
  return {id:c.id,version:c.version,title:c.title,topics:c.topics,tasks,sources,...(c.ordered && {ordered:true})};
}
/** Install source-only exercise trees, once. Never replace a student's existing bytes.
 * No references, other exercises or private metadata enter an exercise workspace. */
export function installLearningTask(projectDirectory:string,pack:LearningPack,task:LearningTask,root=DEFAULT_PACK_PATH,allowExisting=false):string {
  const base=path.join(projectDirectory,'sprint-'+pack.id+'-'+pack.version);
  privateDirectory(base);privateDirectory(path.join(base,'tasks'));
  const destination=path.join(base,task.exercisePath);
  if(fs.existsSync(destination)){if(!allowExisting)fail('Unowned existing exercise; choose a fresh training project.');canonicalDirectory(destination);return destination;}
  const copy=(source:string,target:string,depth:number)=>{
    if(depth>12)fail('Exercise tree too deep.');
    canonicalDirectory(source);privateDirectory(target);
    for(const e of fs.readdirSync(source,{withFileTypes:true})) {
      if(e.isSymbolicLink()||!/^[-.a-zA-Z0-9]+$/.test(e.name)||e.name==='target'||e.name==='references')fail('Unsafe exercise asset.');
      const from=path.join(source,e.name),to=path.join(target,e.name);
      if(e.isDirectory())copy(from,to,depth+1);
      else createRecord(to,readRecord(from,262144)!);
    }
  };
  const staged=path.join(base,'install-'+randomUUID());
  copy(path.join(root,task.exercisePath),staged,0);
  privateDirectory(path.join(staged,'.paircoach'));
  // The pack author supplies the exercise, not the learner's AI preference.
  // Returning to an installed task takes the early return above and preserves opt-out.
  const settings = packDocument(staged,'settings.v2.json');
  if (!validateSettingsV2(settings)) fail('Invalid exercise settings.');
  createRecord(path.join(staged,'.paircoach','settings.json'),
    Buffer.from(JSON.stringify({...settings,aiConsent:DEFAULT_EXERCISE_AI_CONSENT}, null, 2) + '\n'));
  if(fs.existsSync(destination))fail('Exercise appeared during installation.');
  fs.renameSync(staged,destination);
  return destination;
}
export function learningTaskPath(projectDirectory:string,pack:LearningPack,task:LearningTask):string {
  return path.join(projectDirectory,'sprint-'+pack.id+'-'+pack.version,task.exercisePath);
}
