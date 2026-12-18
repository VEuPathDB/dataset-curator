import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTicketClient, STATUSES } from '../shared/scripts/lib/ticket/index.js';

const githubCfg = {
  ticket: {
    system: 'github',
    github: {
      repo: 'VEuPathDB/VEuPathDatasets',
      milestone: 'Build {build}',
      typeLabels: { 'bulk-rnaseq': 'rnaseq', 'genome-assembly': 'genome' },
      project: { owner: 'VEuPathDB', number: 25, statusField: 'Status', statusOptions: { draft: 'Initial draft', proposed: 'Proposed', verifying: 'Preprocessing', ready: 'Ready to load', revision: 'Needs revision', loading: 'Loading in progress', qa: 'Post Load QA', finalqa: 'Final QA', done: 'Done' } }
    }
  }
};

const ISSUE_URL = 'https://github.com/VEuPathDB/VEuPathDatasets/issues/9';

/** A GraphQL answer listing the issue's project items as [owner, number, status option]. */
const projectItems = (...items) => JSON.stringify({
  data: { repository: { issue: { projectItems: { nodes: items.map(([login, number, name]) => ({
    project: { number, owner: { login } },
    fieldValueByName: name === null ? null : { name }
  })) } } } }
});

const STATUS_OPTIONS = [{ id: 'O_OTHER', name: 'Unrelated option' }, { id: 'O_DRAFT', name: 'Initial draft' }, { id: 'O_PROP', name: 'Proposed' }, { id: 'O_VER', name: 'Preprocessing' }, { id: 'O_READY', name: 'Ready to load' }, { id: 'O_REV', name: 'Needs revision' }, { id: 'O_LOAD', name: 'Loading in progress' }, { id: 'O_QA', name: 'Post Load QA' }, { id: 'O_FQA', name: 'Final QA' }, { id: 'O_DONE', name: 'Done' }];
const FIELDS = [{ id: 'F_TITLE', name: 'Title' }, { id: 'F_STATUS', name: 'Status', options: STATUS_OPTIONS }];

function fakeGh({
  milestones = [], labels = [], labelCreateError = null, labelsAfterCreate = null, itemAddFails = false, itemEditFails = false,
  graphql = projectItems(), fields = FIELDS, viewError = null, createOutput = `${ISSUE_URL}\n`, openIssues = []
} = {}) {
  const calls = [];
  const envs = [];
  let labelCreated = false;
  const exec = (cmd, args, opts) => {
    calls.push(args);
    envs.push(opts.env);
    if (args[0] === 'api' && args[1] === 'graphql') return graphql;
    if (args[0] === 'api' && args.includes('--jq')) {
      if (args.some(a => a.includes('/labels'))) return ((labelCreated && labelsAfterCreate) || labels).join('\n');
      return milestones.join('\n');
    }
    if (args[0] === 'api') return '{}';
    if (args[0] === 'label') {
      labelCreated = true;
      if (labelCreateError) throw new Error(labelCreateError);
      return '';
    }
    if (args[0] === 'issue' && args[1] === 'create') return createOutput;
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify(openIssues);
    if (args[1] === 'item-add') {
      if (itemAddFails) throw new Error('missing project scope');
      return JSON.stringify({ id: 'ITEM_1' });
    }
    if (args[1] === 'item-edit' && itemEditFails) throw new Error('field is read-only');
    if (args[0] === 'project' && args[1] === 'view') {
      if (viewError) throw new Error(viewError);
      return JSON.stringify({ id: 'PROJ_1' });
    }
    if (args[1] === 'field-list') return JSON.stringify({ fields });
    return '';
  };
  return { exec, calls, envs };
}

const argAfter = (args, flag) => args[args.indexOf(flag) + 1];
const newProposal = { title: 'T', body: 'B', build: '73', datasetType: 'bulk-rnaseq' };

test('STATUSES is the shared vocabulary', () => {
  assert.deepEqual(STATUSES, ['draft', 'proposed', 'verifying', 'revision', 'ready', 'loading', 'qa', 'finalqa', 'done']);
});

test('github backend drives gh with GITHUB_TOKEN stripped', async () => {
  const { exec, envs } = fakeGh({ milestones: ['Build 73'], labels: ['rnaseq'] });
  const client = createTicketClient(githubCfg, { exec, env: { GITHUB_TOKEN: 'x', PATH: '/bin' } });
  const ref = await client.create(newProposal);
  assert.deepEqual(ref, { system: 'github', id: '9', url: ISSUE_URL });
  assert.ok(envs.length > 0);
  assert.equal(envs.some(e => 'GITHUB_TOKEN' in e), false);
});

test('a reference from a different system than the configured one is refused', async () => {
  const client = createTicketClient(githubCfg, { exec: () => '' });
  await assert.rejects(client.getStatus({ system: 'jira', id: '1' }), /configured for github/);
});

test('a pull request cites a github issue by qualified number', () => {
  const client = createTicketClient(githubCfg, { exec: () => '' });
  assert.equal(client.mention({ system: 'github', id: '76', url: 'https://github.com/VEuPathDB/VEuPathDatasets/issues/76' }),
    'VEuPathDB/VEuPathDatasets#76');
});

test('the redmine system is no longer accepted', () => {
  assert.throws(() => createTicketClient({ ticket: { system: 'redmine', redmine: {} } }), /Unknown ticket system "redmine"/);
});

test('github hasComment compares whole comment bodies read as JSON', async () => {
  const calls = [];
  const body = 'Loading into rebuild02. Pull request: https://gh/pull/11';
  const exec = (cmd, args) => {
    calls.push(args);
    if (args[1] === 'view') return JSON.stringify({ comments: [{ body: 'first note' }, { body: `${body}\n` }] });
    return '';
  };
  const client = createTicketClient(githubCfg, { exec });
  const ref = { system: 'github', id: '9' };
  assert.equal(await client.hasComment(ref, body), true);
  assert.deepEqual(calls[0].slice(0, 5), ['issue', 'view', '9', '--json', 'comments']);
  assert.equal(calls[0].includes('--jq'), false);
  assert.ok(calls[0].includes('--repo'));
  assert.equal(await client.hasComment(ref, 'https://gh/pull/11'), false);
  assert.equal(await client.hasComment(ref, `${body}\nand more`), false);
});

test('github hasComment does not treat a pull/70 comment as pull/7', async () => {
  const exec = (cmd, args) => {
    if (args[1] === 'view') return JSON.stringify({ comments: [{ body: 'Pull request: https://gh/pull/70' }] });
    return '';
  };
  const client = createTicketClient(githubCfg, { exec });
  const ref = { system: 'github', id: '9' };
  assert.equal(await client.hasComment(ref, 'Pull request: https://gh/pull/7'), false);
  assert.equal(await client.hasComment(ref, 'Pull request: https://gh/pull/70'), true);
});

test('github hasComment is false on an issue with no comments', async () => {
  const client = createTicketClient(githubCfg, { exec: () => JSON.stringify({ comments: [] }) });
  assert.equal(await client.hasComment({ system: 'github', id: '9' }, 'anything'), false);
});

test('hasComment refuses a reference from a different ticket system', async () => {
  const client = createTicketClient(githubCfg, { exec: () => '' });
  await assert.rejects(client.hasComment({ system: 'jira', id: '1' }, 'x'), /configured for github/);
});

test('commentOnce comments the first time and stays quiet afterwards', async () => {
  const bodies = [];
  const exec = (cmd, args) => {
    if (args[1] === 'view') return JSON.stringify({ comments: bodies.map(body => ({ body })) });
    if (args[1] === 'comment') { bodies.push(args[args.indexOf('--body') + 1]); return ''; }
    return '';
  };
  const client = createTicketClient(githubCfg, { exec });
  const ref = { system: 'github', id: '9' };
  assert.equal(await client.commentOnce(ref, 'Pull request: https://gh/pull/11'), true);
  assert.equal(await client.commentOnce(ref, 'Pull request: https://gh/pull/11'), false);
  assert.deepEqual(bodies, ['Pull request: https://gh/pull/11']);
  assert.equal(await client.commentOnce(ref, 'Pull request: https://gh/pull/12'), true);
  assert.equal(bodies.length, 2);
});

// --- create ----------------------------------------------------------------

test('github create files the issue under an existing build milestone', async () => {
  const { exec, calls } = fakeGh({ milestones: ['Build 72', 'Build 73'], labels: ['rnaseq'] });
  const client = createTicketClient(githubCfg, { exec });
  await client.create(newProposal);
  assert.equal(calls.some(a => a[0] === 'api' && a.includes('-f')), false);
  const create = calls.find(a => a[0] === 'issue' && a[1] === 'create');
  assert.equal(argAfter(create, '--milestone'), 'Build 73');
  assert.ok(calls.indexOf(create) > calls.findIndex(a => a[0] === 'api'));
});

test('github create assigns the new issue to the curator filing it', async () => {
  const { exec, calls } = fakeGh({ milestones: ['Build 73'], labels: ['rnaseq'] });
  await createTicketClient(githubCfg, { exec }).create(newProposal);
  assert.equal(argAfter(calls.find(a => a[0] === 'issue' && a[1] === 'create'), '--assignee'), '@me');
});

test('github create makes the build milestone when it is missing', async () => {
  const { exec, calls } = fakeGh({ milestones: ['Build 72'], labels: ['rnaseq'] });
  const client = createTicketClient(githubCfg, { exec });
  await client.create(newProposal);
  const made = calls.find(a => a[0] === 'api' && a.includes('-f'));
  assert.deepEqual(made, ['api', 'repos/VEuPathDB/VEuPathDatasets/milestones', '-f', 'title=Build 73']);
});

test('github create labels the issue with its dataset type and no status label', async () => {
  const { exec, calls } = fakeGh({ milestones: ['Build 73'], labels: ['bug', 'rnaseq'] });
  const client = createTicketClient(githubCfg, { exec });
  await client.create(newProposal);
  const create = calls.find(a => a[0] === 'issue' && a[1] === 'create');
  assert.deepEqual(create.filter((a, i) => create[i - 1] === '--label'), ['rnaseq']);
  assert.ok(calls.some(a => a[0] === 'api' && a.includes('repos/VEuPathDB/VEuPathDatasets/labels?per_page=100')));
  assert.equal(calls.some(a => a[0] === 'label' && a[1] === 'create'), false);
});

test('github create makes the dataset-type label on first use, before filing the issue', async () => {
  const { exec, calls } = fakeGh({ milestones: ['Build 73'], labels: ['bug', 'rnaseq'] });
  const client = createTicketClient(githubCfg, { exec });
  await client.create({ ...newProposal, datasetType: 'genome-assembly' });
  const made = calls.findIndex(a => a[0] === 'label' && a[1] === 'create');
  assert.ok(made >= 0);
  assert.equal(calls[made][2], 'genome');
  assert.equal(argAfter(calls[made], '--repo'), 'VEuPathDB/VEuPathDatasets');
  const create = calls.findIndex(a => a[0] === 'issue' && a[1] === 'create');
  assert.ok(made < create);
  assert.equal(argAfter(calls[create], '--label'), 'genome');
});

const variantCfg = {
  ticket: {
    ...githubCfg.ticket,
    github: { ...githubCfg.ticket.github, typeLabels: { ...githubCfg.ticket.github.typeLabels, 'genome-assembly': { annotated: 'genome & annotation', unannotated: 'genome sequence' } } }
  }
};

test('github create labels a map-valued dataset type by its variant', async () => {
  for (const [labelVariant, label] of [['annotated', 'genome & annotation'], ['unannotated', 'genome sequence']]) {
    const { exec, calls } = fakeGh({ milestones: ['Build 73'], labels: ['genome & annotation', 'genome sequence'] });
    const client = createTicketClient(variantCfg, { exec });
    await client.create({ ...newProposal, datasetType: 'genome-assembly', labelVariant });
    const create = calls.find(a => a[0] === 'issue' && a[1] === 'create');
    assert.equal(argAfter(create, '--label'), label);
  }
});

test('github create ignores the variant for a dataset type with one label', async () => {
  const { exec, calls } = fakeGh({ milestones: ['Build 73'], labels: ['rnaseq'] });
  const client = createTicketClient(variantCfg, { exec });
  await client.create({ ...newProposal, labelVariant: 'annotated' });
  assert.equal(argAfter(calls.find(a => a[0] === 'issue' && a[1] === 'create'), '--label'), 'rnaseq');
});

test('github refuses a variant missing from a map-valued label before calling gh', async () => {
  const { exec, calls } = fakeGh();
  const client = createTicketClient(variantCfg, { exec });
  await assert.rejects(client.create({ ...newProposal, datasetType: 'genome-assembly' }),
    /No issue label for dataset type "genome-assembly" variant "\(none\)"; add it to ticket\.github\.typeLabels\.genome-assembly \(has annotated, unannotated\)/);
  assert.throws(() => client.checkDatasetType('genome-assembly', 'draft'), /variant "draft"/);
  assert.doesNotThrow(() => client.checkDatasetType('genome-assembly', 'annotated'));
  // Without a variant the check only confirms the type has an entry, as publish's preflight needs.
  assert.doesNotThrow(() => client.checkDatasetType('genome-assembly'));
  assert.deepEqual(calls, []);
});

test('github refuses a typeLabels entry that is neither a name nor a map of names', () => {
  for (const bad of ['', {}, { annotated: '' }, ['genome'], 7]) {
    const cfg = { ticket: { ...githubCfg.ticket, github: { ...githubCfg.ticket.github, typeLabels: { 'genome-assembly': bad } } } };
    assert.throws(() => createTicketClient(cfg, { exec: () => '' }),
      /ticket\.github\.typeLabels\.genome-assembly must be a label name or a map from variant to label name/);
  }
});

test('github create refuses a dataset type with no label before calling gh', async () => {
  const { exec, calls } = fakeGh();
  const client = createTicketClient(githubCfg, { exec });
  await assert.rejects(client.create({ ...newProposal, datasetType: 'chip-seq' }),
    /No issue label for dataset type "chip-seq"; add it to ticket\.github\.typeLabels \(has bulk-rnaseq, genome-assembly\)/);
  assert.deepEqual(calls, []);
});

test('github create adds the issue to the project with Status Initial draft', async () => {
  const { exec, calls } = fakeGh({ milestones: ['Build 73'], labels: ['rnaseq'] });
  const client = createTicketClient(githubCfg, { exec });
  await client.create(newProposal);
  const add = calls.find(a => a[1] === 'item-add');
  assert.equal(add[2], '25');
  assert.equal(argAfter(add, '--owner'), 'VEuPathDB');
  assert.equal(argAfter(add, '--url'), ISSUE_URL);
  assert.equal(add.includes('--repo'), false);
  const edit = calls.find(a => a[1] === 'item-edit');
  assert.equal(argAfter(edit, '--id'), 'ITEM_1');
  assert.equal(argAfter(edit, '--project-id'), 'PROJ_1');
  assert.equal(argAfter(edit, '--field-id'), 'F_STATUS');
  assert.equal(argAfter(edit, '--single-select-option-id'), 'O_DRAFT');
});

test('a project failure after filing the issue throws, names the issue and carries its reference', async () => {
  const { exec } = fakeGh({ milestones: ['Build 73'], labels: ['rnaseq'], itemAddFails: true });
  const client = createTicketClient(githubCfg, { exec });
  const err = await client.create(newProposal).then(() => null, e => e);
  assert.ok(err);
  assert.ok(err.message.includes(`Issue ${ISSUE_URL} was created but its Status could not be set to "Initial draft": Cannot update project VEuPathDB/25: missing project scope\nRun: gh auth refresh -s project`));
  assert.deepEqual(err.ticket, { system: 'github', id: '9', url: ISSUE_URL });
});

test('github create treats a label another run just created as created', async () => {
  const { exec, calls } = fakeGh({ milestones: ['Build 73'], labels: [], labelCreateError: 'label with name "rnaseq" already exists', labelsAfterCreate: ['rnaseq'] });
  await createTicketClient(githubCfg, { exec }).create(newProposal);
  assert.ok(calls.some(a => a[0] === 'issue' && a[1] === 'create'));
});

test('github create stops when the label cannot be created', async () => {
  const { exec, calls } = fakeGh({ milestones: ['Build 73'], labels: [], labelCreateError: 'HTTP 403' });
  await assert.rejects(createTicketClient(githubCfg, { exec }).create(newProposal), /HTTP 403/);
  assert.equal(calls.some(a => a[0] === 'issue' && a[1] === 'create'), false);
});

test('github create recovers the issue by its exact title when gh prints no URL', async () => {
  const { exec, calls } = fakeGh({
    milestones: ['Build 73'], labels: ['rnaseq'], createOutput: 'Creating issue in VEuPathDB/VEuPathDatasets\n',
    openIssues: [{ number: 8, url: 'https://github.com/VEuPathDB/VEuPathDatasets/issues/8', title: 'T (old)' }, { number: 9, url: ISSUE_URL, title: 'T' }]
  });
  const ref = await createTicketClient(githubCfg, { exec }).create(newProposal);
  assert.deepEqual(ref, { system: 'github', id: '9', url: ISSUE_URL });
  const list = calls.find(a => a[0] === 'issue' && a[1] === 'list');
  assert.equal(argAfter(list, '--state'), 'open');
  assert.equal(argAfter(calls.find(a => a[1] === 'item-add'), '--url'), ISSUE_URL);
});

test('github create says an issue may exist when it cannot find what gh created', async () => {
  const { exec } = fakeGh({ milestones: ['Build 73'], labels: ['rnaseq'], createOutput: 'something odd\n' });
  await assert.rejects(createTicketClient(githubCfg, { exec }).create(newProposal),
    /gh issue create did not return an issue URL, and no open issue is titled "T"\. An issue may have been created: check VEuPathDB\/VEuPathDatasets issues before re-running\./);
});

test('github assign adds the current gh user as assignee', async () => {
  const calls = [];
  await createTicketClient(githubCfg, { exec: (cmd, args) => { calls.push(args); return ''; } }).assign({ system: 'github', id: '9' });
  assert.deepEqual(calls, [['issue', 'edit', '9', '--add-assignee', '@me', '--repo', 'VEuPathDB/VEuPathDatasets']]);
  await assert.rejects(createTicketClient(githubCfg, { exec: () => '' }).assign({ system: 'jira', id: '9' }), /configured for github/);
});

test('github isOpen reads the issue state', async () => {
  const calls = [];
  const state = (s) => (cmd, args) => { calls.push(args); return JSON.stringify({ state: s }); };
  assert.equal(await createTicketClient(githubCfg, { exec: state('OPEN') }).isOpen({ system: 'github', id: '9' }), true);
  assert.deepEqual(calls[0].slice(0, 5), ['issue', 'view', '9', '--json', 'state']);
  assert.equal(await createTicketClient(githubCfg, { exec: state('CLOSED') }).isOpen({ system: 'github', id: '9' }), false);
  await assert.rejects(createTicketClient(githubCfg, { exec: () => 'nope' }).isOpen({ system: 'github', id: '9' }), /Issue #9: could not read its state/);
});

// --- project ---------------------------------------------------------------

test('checkProject reads the project and its Status field without writing', async () => {
  const { exec, calls } = fakeGh();
  await createTicketClient(githubCfg, { exec }).checkProject();
  assert.deepEqual(calls.map(a => a.slice(0, 2)), [['project', 'view'], ['project', 'field-list']]);
  const list = calls[1];
  assert.equal(argAfter(list, '--limit'), '100');
  assert.equal(argAfter(list, '--owner'), 'VEuPathDB');
});

test('checkProject names a missing Status field', async () => {
  const { exec } = fakeGh({ fields: [{ id: 'F_TITLE', name: 'Title' }] });
  await assert.rejects(createTicketClient(githubCfg, { exec }).checkProject(),
    /Project VEuPathDB\/25 has no single-select field "Status"/);
});

test('checkProject names every missing option', async () => {
  const fields = [{ id: 'F_STATUS', name: 'Status', options: STATUS_OPTIONS.filter(o => !['Ready to load', 'Needs revision'].includes(o.name)) }];
  const { exec } = fakeGh({ fields });
  await assert.rejects(createTicketClient(githubCfg, { exec }).checkProject(),
    /Project VEuPathDB\/25 field "Status" has no option "Needs revision", "Ready to load"; add them to the field by hand/);
});

test('checkProject points at the project scope when gh is not allowed to read the project', async () => {
  const { exec } = fakeGh({ viewError: "error: your authentication token is missing required scopes [read:project]" });
  await assert.rejects(createTicketClient(githubCfg, { exec }).checkProject(),
    /Cannot read project VEuPathDB\/25: .*missing required scopes.*\nRun: gh auth refresh -s project/s);
  const other = fakeGh({ viewError: 'could not resolve to a ProjectV2' });
  const err = await createTicketClient(githubCfg, { exec: other.exec }).checkProject().then(() => null, e => e);
  assert.match(err.message, /Cannot read project VEuPathDB\/25: could not resolve/);
  assert.doesNotMatch(err.message, /gh auth refresh/);
});

// --- status ----------------------------------------------------------------

test('github getStatus maps the project Status option to our status in one GraphQL call', async () => {
  for (const [option, status] of [['Initial draft', 'draft'], ['Proposed', 'proposed'], ['Preprocessing', 'verifying'], ['Ready to load', 'ready'], ['Needs revision', 'revision'], ['Loading in progress', 'loading'], ['Post Load QA', 'qa'], ['Final QA', 'finalqa'], ['Done', 'done']]) {
    const { exec, calls } = fakeGh({ graphql: projectItems(['VEuPathDB', 3, 'Unrelated option'], ['VEuPathDB', 25, option]) });
    const client = createTicketClient(githubCfg, { exec });
    assert.equal(await client.getStatus({ system: 'github', id: '9' }), status);
    assert.equal(calls.length, 1);
    const q = calls[0];
    assert.deepEqual(q.slice(0, 2), ['api', 'graphql']);
    for (const v of ['owner=VEuPathDB', 'repo=VEuPathDatasets', 'number=9', 'field=Status']) assert.ok(q.includes(v), v);
    assert.equal(q[q.indexOf('number=9') - 1], '-F');
  }
});

test('github getStatus matches the project owner regardless of case', async () => {
  const { exec } = fakeGh({ graphql: projectItems(['veupathdb', 25, 'Loading in progress']) });
  const client = createTicketClient(githubCfg, { exec });
  assert.equal(await client.getStatus({ system: 'github', id: '9' }), 'loading');
});

test('github getStatus refuses an issue that is not in the project, marking it as having no status', async () => {
  const { exec } = fakeGh({ graphql: projectItems(['VEuPathDB', 3, 'Proposed'], ['Other', 25, 'Proposed']) });
  const client = createTicketClient(githubCfg, { exec });
  const err = await client.getStatus({ system: 'github', id: '9' }).then(() => null, e => e);
  assert.match(err.message, /Issue #9 is not in project VEuPathDB\/25/);
  assert.equal(err.code, 'NO_STATUS');
});

test('github getStatus refuses an item with no Status', async () => {
  const { exec } = fakeGh({ graphql: projectItems(['VEuPathDB', 25, null]) });
  const client = createTicketClient(githubCfg, { exec });
  const err = await client.getStatus({ system: 'github', id: '9' }).then(() => null, e => e);
  assert.match(err.message, /Issue #9 has no Status in project VEuPathDB\/25/);
  assert.equal(err.code, 'NO_STATUS');
});

test('github getStatus refuses a Status option it does not know, naming it and the configured ones', async () => {
  const { exec } = fakeGh({ graphql: projectItems(['VEuPathDB', 25, 'Unrelated option']) });
  const client = createTicketClient(githubCfg, { exec });
  await assert.rejects(client.getStatus({ system: 'github', id: '9' }),
    /Issue #9 has Status "Unrelated option" in project VEuPathDB\/25; expected one of Initial draft, Proposed, Preprocessing, Needs revision, Ready to load, Loading in progress, Post Load QA, Final QA, Done/);
});

test('github getStatus refuses an answer it cannot read', async () => {
  for (const graphql of ['not json', JSON.stringify({ errors: [{ message: 'Could not resolve to an Issue' }] })]) {
    const client = createTicketClient(githubCfg, { exec: () => graphql });
    await assert.rejects(client.getStatus({ system: 'github', id: '9' }), /Issue #9: could not read its project items/);
  }
});

test('github setStatus edits the project item and touches no labels', async () => {
  const { exec, calls } = fakeGh();
  const client = createTicketClient(githubCfg, { exec });
  await client.setStatus({ system: 'github', id: '9' }, 'loading');
  assert.equal(argAfter(calls.find(a => a[1] === 'item-add'), '--url'), ISSUE_URL);
  assert.equal(argAfter(calls.find(a => a[1] === 'item-edit'), '--single-select-option-id'), 'O_LOAD');
  assert.equal(argAfter(calls.find(a => a[1] === 'field-list'), '--limit'), '100');
  assert.equal(calls.some(a => a[0] === 'label' || (a[0] === 'issue' && a[1] === 'edit')), false);
});

test('github setStatus sets Ready to load', async () => {
  const { exec, calls } = fakeGh();
  await createTicketClient(githubCfg, { exec }).setStatus({ system: 'github', id: '9' }, 'ready');
  assert.equal(argAfter(calls.find(a => a[1] === 'item-edit'), '--single-select-option-id'), 'O_READY');
});

test('statusOption names the configured project option for a status', () => {
  const client = createTicketClient(githubCfg, { exec: () => '' });
  assert.equal(client.statusOption('revision'), 'Needs revision');
  assert.equal(client.statusOption('loading'), 'Loading in progress');
  assert.throws(() => client.statusOption('archived'), /Unknown ticket status "archived"/);
});

test('checkDatasetType refuses an unlabelled dataset type without calling gh', () => {
  const calls = [];
  const client = createTicketClient(githubCfg, { exec: (cmd, args) => { calls.push(args); return ''; } });
  assert.doesNotThrow(() => client.checkDatasetType('genome-assembly'));
  assert.throws(() => client.checkDatasetType('chip-seq'), /No issue label for dataset type "chip-seq"; add it to ticket\.github\.typeLabels/);
  assert.deepEqual(calls, []);
});

test('github setStatus failures throw', async () => {
  const ref = { system: 'github', id: '9' };
  await assert.rejects(createTicketClient(githubCfg, { exec: fakeGh({ itemEditFails: true }).exec }).setStatus(ref, 'done'),
    /field is read-only/);
  const missing = structuredClone(githubCfg);
  missing.ticket.github.project.statusOptions.loading = 'Underway';
  await assert.rejects(createTicketClient(missing, { exec: fakeGh().exec }).setStatus(ref, 'loading'),
    /project VEuPathDB\/25 field "Status" has no option "Underway"; add it to the field by hand/);
});

// --- config ----------------------------------------------------------------

test('github refuses a config without a milestone: it is the only record of the build', () => {
  const { milestone, ...github } = githubCfg.ticket.github;
  assert.throws(() => createTicketClient({ ticket: { system: 'github', github } }, { exec: () => '' }), /ticket\.github\.milestone is required/);
});

test('github refuses a config without a project: status lives there', () => {
  const { project, ...github } = githubCfg.ticket.github;
  assert.throws(() => createTicketClient({ ticket: { system: 'github', github } }, { exec: () => '' }), /ticket\.github\.project is required/);
});

test('github refuses a config without a typeLabels map', () => {
  const { typeLabels, ...github } = githubCfg.ticket.github;
  assert.throws(() => createTicketClient({ ticket: { system: 'github', github } }, { exec: () => '' }), /ticket\.github\.typeLabels is required/);
  assert.throws(() => createTicketClient({ ticket: { system: 'github', github: { ...github, typeLabels: ['rnaseq'] } } }, { exec: () => '' }),
    /ticket\.github\.typeLabels is required/);
});

test('github refuses a project config missing a status option', () => {
  const bad = structuredClone(githubCfg);
  delete bad.ticket.github.project.statusOptions.done;
  assert.throws(() => createTicketClient(bad, { exec: () => '' }), /ticket\.github\.project\.statusOptions\.done is required/);
  const noReady = structuredClone(githubCfg);
  delete noReady.ticket.github.project.statusOptions.ready;
  assert.throws(() => createTicketClient(noReady, { exec: () => '' }), /ticket\.github\.project\.statusOptions\.ready is required/);
  for (const s of ['draft', 'qa', 'finalqa']) {
    const missing = structuredClone(githubCfg);
    delete missing.ticket.github.project.statusOptions[s];
    assert.throws(() => createTicketClient(missing, { exec: () => '' }), new RegExp(`ticket\\.github\\.project\\.statusOptions\\.${s} is required`));
  }
  const noVerifying = structuredClone(githubCfg);
  delete noVerifying.ticket.github.project.statusOptions.verifying;
  assert.throws(() => createTicketClient(noVerifying, { exec: () => '' }), /ticket\.github\.project\.statusOptions\.verifying is required/);
  const noRevision = structuredClone(githubCfg);
  delete noRevision.ticket.github.project.statusOptions.revision;
  assert.throws(() => createTicketClient(noRevision, { exec: () => '' }), /ticket\.github\.project\.statusOptions\.revision is required/);
});

// --- build -----------------------------------------------------------------

test('github getBuild reads the build from the milestone title', async () => {
  const exec = (cmd, args) => (args.includes('milestone') ? JSON.stringify({ milestone: { title: 'Build 73' } }) : '');
  const client = createTicketClient(githubCfg, { exec });
  assert.equal(await client.getBuild({ system: 'github', id: '76' }), '73');
});

test('github getBuild refuses an issue with no build milestone, naming what it has', async () => {
  const none = createTicketClient(githubCfg, { exec: () => JSON.stringify({ milestone: null }) });
  await assert.rejects(none.getBuild({ system: 'github', id: '76' }), /Issue #76 has no "Build \{build\}" milestone; set one to choose the build/);
  const other = createTicketClient(githubCfg, { exec: () => JSON.stringify({ milestone: { title: 'Someday' } }) });
  await assert.rejects(other.getBuild({ system: 'github', id: '76' }), /\(it has "Someday"\)/);
});

test('github getRelease is the YYYY-MM of the build milestone due date', async () => {
  const exec = () => JSON.stringify({ milestone: { title: 'Build 74', dueOn: '2026-10-31T00:00:00Z' } });
  assert.equal(await createTicketClient(githubCfg, { exec }).getRelease({ system: 'github', id: '76' }), '2026-10');
});

test('github getRelease refuses a milestone without a due date, and an issue without a build milestone', async () => {
  const undated = createTicketClient(githubCfg, { exec: () => JSON.stringify({ milestone: { title: 'Build 74', dueOn: null } }) });
  await assert.rejects(undated.getRelease({ system: 'github', id: '76' }), /Milestone "Build 74" has no due date; set one: it picks the STF release month/);
  const none = createTicketClient(githubCfg, { exec: () => JSON.stringify({ milestone: null }) });
  await assert.rejects(none.getRelease({ system: 'github', id: '76' }), /Issue #76 has no "Build \{build\}" milestone/);
});

test('github listComments returns comment bodies oldest first', async () => {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push(args);
    return JSON.stringify({ comments: [{ body: 'first' }, { body: 'second' }, { author: 'x' }] });
  };
  const client = createTicketClient(githubCfg, { exec });
  assert.deepEqual(await client.listComments({ system: 'github', id: '9' }), ['first', 'second']);
  assert.deepEqual(calls[0].slice(0, 5), ['issue', 'view', '9', '--json', 'comments']);
});

test('listComments refuses a reference from a different ticket system', async () => {
  const client = createTicketClient(githubCfg, { exec: () => '' });
  await assert.rejects(client.listComments({ system: 'jira', id: '1' }), /configured for github/);
});

test('parseTicketUrl reads a GitHub issue URL into a ticket reference', async () => {
  const { parseTicketUrl } = await import('../shared/scripts/lib/ticket/index.js');
  const repo = 'VEuPathDB/VEuPathDatasets';
  assert.deepEqual(parseTicketUrl('https://github.com/VEuPathDB/VEuPathDatasets/issues/123', repo),
    { system: 'github', id: '123', url: 'https://github.com/VEuPathDB/VEuPathDatasets/issues/123' });
  assert.deepEqual(parseTicketUrl('https://github.com/VEuPathDB/VEuPathDatasets/issues/123/', repo).url, 'https://github.com/VEuPathDB/VEuPathDatasets/issues/123');
  for (const bad of ['https://github.com/VEuPathDB/VEuPathDatasets/pull/123', 'https://example.org/a/b/issues/1', '123', undefined]) {
    assert.throws(() => parseTicketUrl(bad, repo), new RegExp(`--ticket ${bad} is not a GitHub issue URL`));
  }
  assert.throws(() => parseTicketUrl('https://github.com/Other/Repo/issues/5', repo),
    { message: '--ticket https://github.com/Other/Repo/issues/5 is in Other/Repo, but tickets live in VEuPathDB/VEuPathDatasets' });
});

test('the github client reads an issue URL against its configured repository', () => {
  const client = createTicketClient(githubCfg, { exec: () => '' });
  assert.equal(client.refFromUrl('https://github.com/VEuPathDB/VEuPathDatasets/issues/8').id, '8');
  assert.throws(() => client.refFromUrl('https://github.com/Other/Repo/issues/8'), /is in Other\/Repo, but tickets live in VEuPathDB\/VEuPathDatasets/);
});
