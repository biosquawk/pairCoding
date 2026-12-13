/** Source included in the fake Codex subprocess, with native rollout receipts. */
export const nativeUsageFixture = `
  const recordUsage = (id, last, totals, announceCompletion = true) => {
    const path=require('node:path'), sessions=path.join(process.env.CODEX_HOME,'sessions');
    fs.mkdirSync(sessions,{recursive:true});
    const rollout=path.join(sessions,'rollout-'+id+'.jsonl');
    if (totals === undefined) {
      const previousLine=fs.existsSync(rollout) ? fs.readFileSync(rollout,'utf8').trimEnd().split('\\n').at(-1) : '';
      const previous=previousLine ? JSON.parse(previousLine).payload.info.total_token_usage : {};
      totals=Object.fromEntries(Object.entries(last).map(([field,count])=>[field,count+(previous[field]??0)]));
    }
    const payloads=[{type:'task_started'},{type:'token_count',info:{last_token_usage:last,total_token_usage:totals}}];
    fs.appendFileSync(rollout,
      payloads.map(payload=>JSON.stringify({type:'event_msg',payload})).join('\\n')+'\\n');
    if (announceCompletion) emit({type:'turn.completed',usage:totals});
  };
`;
