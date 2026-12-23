export function syntheticFixture() {
  const day = '2026-11-23';
  const instance = 'https://jira-mock.invalid';
  const zone = 'Asia/Shanghai';
  const projects = ['DEMO', 'DEMO2', 'VISIBLE'];
  const identities = { 'mock-reader':'reader', 'mock-uf-a':'uf-a', 'mock-uf-b':'uf-b' };
  const issues = {
    'DEMO-1': { key:'DEMO-1', type:'Epic' },
    'DEMO2-2': { key:'DEMO2-2', type:'Sub-task', assignee:'uf-b' },
  };
  const records = [
    { id:'old-b', uf:'uf-b', issue:'DEMO2-2', day, seconds:3600, comment:'既有工时', start_time:'20:30' },
    { id:'visible-a', uf:'uf-a', issue:'VISIBLE-5', day, seconds:3600, comment:'另一可见项目', start_time:'21:30' },
  ];
  const calls = [];
  function can(ref, p, mode) {
    return Boolean(identities[ref] && projects.includes(p) && (mode === 'read' || ref !== 'mock-reader'));
  }
  let nextId = 1;
  const jira = {
    instance, zone, projects,
    identity: (ref) => identities[ref], readOnly: (ref) => ref === 'mock-reader', can,
    query: (ref, issue) => {
      if (ref !== 'mock-reader') throw new Error('WRONG_READER');
      return { issue:issues[issue] ?? null, worklogs:records.filter((r) => r.issue === issue) };
    },
    issue: (_ref,key) => issues[key],
    role: (ref) => ref === 'mock-uf-a' ? { verified:true, name:'BA', epic:'DEMO-1' } : { verified:true, name:'OTHER' },
    get: (ref, issue, id) => records.find((r) => r.uf === identities[ref] && r.issue === issue && r.id === id),
    monthly: (ref, ym) => ({ complete:true, rows:records.filter((r) => r.uf === identities[ref] && r.day.startsWith(ym)) }),
    add: (ref, body) => {
      calls.push({ op:'add', ref, body });
      const id = 'new-' + nextId++;
      const { issue, day, seconds, comment, start_time } = body;
      records.push({ id, uf:identities[ref], issue, day, seconds, comment, start_time });
      return { id };
    },
    adjust: (ref, body) => {
      calls.push({ op:'adjust', ref, body });
      const r = jira.get(ref, body.issue, body.id);
      if (!r) throw new Error('MISSING_WORKLOG');
      r.seconds = body.seconds;
      return { id:r.id };
    },
  };
  const config = {
    instance, zone, projects:projects.slice(0,2),
    read: { uf:'reader', ref:'mock-reader', enabled:true, projects:projects.slice(0,2) },
    accounts: { 'uf-a':{ ref:'mock-uf-a', enabled:true, projects:['DEMO'] }, 'uf-b':{ ref:'mock-uf-b', enabled:true, projects:['DEMO2'] } },
    operators: { operator:{ projects:projects.slice(0,2), uf:['uf-a','uf-b'] } },
  };
  return { jira, config, calls, records, principal:{ operator:'operator', session:'sample' }, rows:[
    { op:'add', uf:'uf-a', issue:'DEMO-1', day, seconds:7200, comment:'合成工时' },
    { op:'adjust', uf:'uf-b', issue:'DEMO2-2', worklogId:'old-b', seconds:5400 },
  ] };
}
