import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
const workerFile = new URL('../src/worker.js', import.meta.url);
let source = await readFile(workerFile, 'utf8');
const roster = JSON.parse(await readFile(new URL('schedule.json', workerFile), 'utf8'));
for (const [name, file] of [['schedule','schedule.json'], ['speakerSchedule','speakers.json']]) {
  const data = JSON.parse(await readFile(new URL(file, workerFile), 'utf8'));
  source = source.replace('import ' + name + ' from "./' + file + '";', 'const ' + name + ' = ' + JSON.stringify(data) + ';');
}
source += '\nexport { getLocalDateKey, getLocalNow, getCurrentShiftDate, getCurrentAndNextVolunteer };';
const { default: worker, getLocalDateKey, getLocalNow, getCurrentShiftDate, getCurrentAndNextVolunteer } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const entry = (day, week) => roster.days.find(d => d.key === day).callers[week - 1];
const instant = s => new Date(s);
function assertPair(when, current, next) {
  const result = getCurrentAndNextVolunteer(instant(when));
  assert.deepEqual(result.current, current);
  assert.deepEqual(result.next, next);
}
test('Central civil date is correct across spring forward and repeated fall back hour', () => {
  const pairs = [
    ['2027-03-14T07:59:00Z','2027-03-14T01:59:00.000Z'],
    ['2027-03-14T08:00:00Z','2027-03-14T03:00:00.000Z'],
    ['2027-11-07T06:30:00Z','2027-11-07T01:30:00.000Z'],
    ['2027-11-07T07:30:00Z','2027-11-07T01:30:00.000Z'],
    ['2027-03-14T05:00:00Z','2027-03-13T23:00:00.000Z'],
    ['2027-11-07T05:00:00Z','2027-11-07T00:00:00.000Z']
  ];
  for (const [time, expected] of pairs) {
    assert.equal(getLocalNow(instant(time)).toISOString(), expected);
    assert.equal(getLocalDateKey(instant(time)), expected.slice(0,10));
  }
});
test('Sunday spring-forward 5 PM handoff occurs at 22:00 UTC', () => {
  assertPair('2027-03-14T07:59:00Z',entry('saturday',2),entry('sunday',2));
  assertPair('2027-03-14T08:00:00Z',entry('saturday',2),entry('sunday',2));
  assertPair('2027-03-14T21:59:00Z',entry('saturday',2),entry('sunday',2));
  assertPair('2027-03-14T22:00:00Z',entry('sunday',2),entry('monday',3));
});
test('spring-forward on first Saturday split: next volunteer changes at 5 AM and 5 PM Central', () => {
  const [night, day] = entry('saturday',1).shifts;
  assertPair('2026-03-07T22:59:00Z',entry('friday',1),night);
  assertPair('2026-03-07T23:00:00Z',night,day);
  assertPair('2026-03-08T07:59:00Z',night,day);
  assertPair('2026-03-08T08:00:00Z',night,day);
  assertPair('2026-03-08T09:59:00Z',night,day);
  assertPair('2026-03-08T10:00:00Z',day,entry('sunday',2));
  assertPair('2026-03-08T21:59:00Z',day,entry('sunday',2));
  assertPair('2026-03-08T22:00:00Z',entry('sunday',2),entry('monday',2));
});
test('fall-back on first Saturday split: both 1:30 instances stay on night shift', () => {
  const [night, day] = entry('saturday',1).shifts;
  assertPair('2027-11-06T22:00:00Z',night,day);
  assertPair('2027-11-07T06:30:00Z',night,day);
  assertPair('2027-11-07T07:30:00Z',night,day);
  assertPair('2027-11-07T10:59:00Z',night,day);
  assertPair('2027-11-07T11:00:00Z',day,entry('sunday',1));
  assertPair('2027-11-07T22:59:00Z',day,entry('sunday',1));
  assertPair('2027-11-07T23:00:00Z',entry('sunday',1),entry('monday',2));
});
test('month crossover preserves previous roster day until 5 PM Central', () => {
  assert.equal(getCurrentShiftDate(getLocalNow(instant('2027-02-01T12:00:00Z'))).toISOString().slice(0,10),'2027-01-31');
  assertPair('2027-02-01T22:59:00Z',entry('sunday',5),entry('monday',1));
  assertPair('2027-02-01T23:00:00Z',entry('monday',1),entry('tuesday',1));
});
test('live routing in schedule mode follows fall-back split without writes', async t => {
  const [night, day] = entry('saturday',1).shifts;
  const kv = new Map([['forward_number','schedule']]);
  const env = {HOTLINE_KV:{get:async k=>kv.get(k),put:async()=>{throw new Error('Unexpected write');}},DEFAULT_FORWARD_NUMBER:'+15555550100'};
  t.mock.timers.enable({apis:['Date'], now:instant('2027-11-07T10:59:00Z')});
  const call = async () => {
    const response = await worker.fetch(new Request('https://hotline.example/',{method:'POST',body:new URLSearchParams({From:'+15555550101'})}),env,{});
    assert.equal(response.status,200);
    return response.text();
  };
  assert.ok((await call()).includes('<Number>'+night.phone+'</Number>'));
  t.mock.timers.setTime(instant('2027-11-07T11:00:00Z').getTime());
  assert.ok((await call()).includes('<Number>'+day.phone+'</Number>'));
  assert.equal(kv.get('forward_number'),'schedule');
});
