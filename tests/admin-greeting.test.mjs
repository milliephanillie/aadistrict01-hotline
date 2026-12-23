import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// Load the Worker using the same JSON values without Wrangler's import transform.
const workerFile = new URL('../src/worker.js', import.meta.url);
let source = await readFile(workerFile, 'utf8');
for (const [name, file] of [['schedule','schedule.json'], ['speakerSchedule','speakers.json']]) {
  const data = JSON.parse(await readFile(new URL(file, workerFile), 'utf8'));
  source = source.replace('import ' + name + ' from "./' + file + '";', 'const ' + name + ' = ' + JSON.stringify(data) + ';');
}
const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const forward = '+15555550100';
const admin = '+19203624832';
const caller = '+15555550101';
const env = { HOTLINE_KV: { get: async () => forward, put: async () => { throw new Error('Unexpected write'); } }, DEFAULT_FORWARD_NUMBER: forward };
async function voice(from, path = '/', digits = '', bindings = env) {
  const req = new Request('https://hotline.example' + path, {
    method: 'POST',
    body: new URLSearchParams({ From: from, Digits: digits }),
  });
  const response = await worker.fetch(req, bindings, {});
  assert.equal(response.status, 200);
  const xml = await response.text();
  assert.match(xml, /<Response>/);
  assert.doesNotMatch(xml, /temporarily unable/);
  return xml;
}
test('new admin retains menu and skippable greeting fallback', async () => {
  const xml = await voice(admin);
  assert.match(xml, /action="\/menu"/);
  assert.match(xml, /administrator options/);
  assert.match(xml, /action="\/skip-greeting"[\s\S]*<Play>[\s\S]*<\/Gather>[\s\S]*<Dial/);
});
test('menu option 1 starts skippable greeting with forwarding fallback', async () => {
  const xml = await voice(admin, '/menu', '1');
  assert.doesNotMatch(xml, /administrator options/);
  assert.match(xml, /action="\/skip-greeting"[\s\S]*<Play>[\s\S]*<\/Gather>[\s\S]*<Dial/);
  assert.ok(xml.includes('<Number>' + forward + '</Number>'));
});
test('pressing 1 during greeting forwards admin directly', async () => {
  for (const number of [admin, '+12066058551']) {
    const xml = await voice(number, '/skip-greeting', '1');
    assert.doesNotMatch(xml, /<Play>|<Gather|administrator options/);
    assert.ok(xml.includes('<Number>' + forward + '</Number>'));
  }
});
test('other digits and empty action do not bypass recording', async () => {
  for (const digits of ['2', '#', '']) {
    const xml = await voice(admin, '/skip-greeting', digits);
    assert.match(xml, /<Play>[\s\S]*<Dial/);
    assert.doesNotMatch(xml, /<Gather/);
  }
});
test('public callers retain full recording even on direct shortcut request', async () => {
  for (const path of ['/', '/menu', '/skip-greeting']) {
    const xml = await voice(caller, path, '1');
    assert.match(xml, /<Play>[\s\S]*<Dial/);
    assert.doesNotMatch(xml, /<Gather|administrator options/);
  }
});
test('admin menu options 2 and 9 still work', async () => {
  assert.match(await voice(admin, '/menu', '2'), /current volunteer on call/);
  assert.match(await voice(admin, '/menu', '9'), /action="\/admin-set-number"/);
});

test('option 3 restores schedule mode and subsequent calls follow original 5 PM Central handoff', async (t) => {
  const roster = JSON.parse(await readFile(new URL('schedule.json', workerFile), 'utf8'));
  const tue = roster.days.find(d => d.key === 'tuesday').callers[3].phone;
  const wed = roster.days.find(d => d.key === 'wednesday').callers[3].phone;
  const kv = new Map([['forward_number', forward]]);
  const bindings = { HOTLINE_KV: { get: async (k) => kv.get(k), put: async (k, v) => kv.set(k, v) }, DEFAULT_FORWARD_NUMBER: forward };
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-23T22:59:00Z') });
  // A public caller cannot remove the temporary override.
  assert.match(await voice(caller, '/menu', '3', bindings), /<Play>/);
  assert.equal(kv.get('forward_number'), forward);
  // Admin restores existing roster and confirms correct scheduled volunteer.
  const xml = await voice(admin, '/menu', '3', bindings);
  assert.match(xml, /Forwarding has been restored/);
  assert.ok(xml.includes('<Number>' + tue + '</Number>'));
  assert.equal(kv.get('forward_number'), 'schedule');
  assert.ok((await voice(caller, '/', '', bindings)).includes('<Number>' + tue + '</Number>'));
  // At the original shift boundary routing changes without another admin action.
  t.mock.timers.setTime(new Date('2026-12-23T23:00:00Z').getTime());
  assert.ok((await voice(caller, '/', '', bindings)).includes('<Number>' + wed + '</Number>'));
  assert.equal(kv.get('forward_number'), 'schedule');
});
