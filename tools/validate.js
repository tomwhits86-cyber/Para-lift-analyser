#!/usr/bin/env node
// RefLight validation study runner.
// Runs each video through the real analysis several times and compares the verdicts
// with what the referees actually decided. See docs/VALIDATION.md.
//
//   ANTHROPIC_API_KEY=... node tools/validate.js --csv lifts.csv --videos ./videos --runs 5 --out ./validation-results
//
// Every run of every video makes two AI calls and costs money. Nothing is written to the database.
const fs = require('fs'), path = require('path');

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some(x => x.trim() !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some(x => x.trim() !== '')) rows.push(row);
  const head = rows.shift().map(h => h.trim().toLowerCase());
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] || '').trim()])));
}
const csvCell = v => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const pct = (n, d) => d === 0 ? 'n/a' : (100 * n / d).toFixed(1) + '% (' + n + '/' + d + ')';
function majority(list) {
  const counts = {}; list.forEach(v => { counts[v] = (counts[v] || 0) + 1; });
  return Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b))[0];
}
function normaliseDecision(d) {
  const v = String(d).toLowerCase().replace(/[^a-z]/g, '');
  if (['good', 'goodlift', 'white', 'pass', 'yes'].includes(v)) return 'good';
  if (['nolift', 'no', 'red', 'fail', 'bad'].includes(v)) return 'no_lift';
  return null;
}

async function main(opts, pipeline) {
  const lifts = parseCsv(fs.readFileSync(opts.csv, 'utf8'));
  const runs = Math.max(1, parseInt(opts.runs || 5, 10));
  fs.mkdirSync(opts.out, { recursive: true });
  const runRows = [['file', 'referee_decision', 'reason', 'run', 'verdict', 'overall_score', 'error', 'rule_statuses']];
  const perLift = [];

  for (const [i, lift] of lifts.entries()) {
    const decision = normaliseDecision(lift.decision);
    const file = path.join(opts.videos, lift.file);
    if (!decision) { console.error('Skipping ' + lift.file + ': decision must be "good" or "no_lift"'); continue; }
    if (!fs.existsSync(file)) { console.error('Skipping ' + lift.file + ': video not found'); continue; }
    const meta = { athlete: 'Athlete', sessionType: 'Competition', weightClass: 'Not specified', bodyweight: 'Not specified',
      load: lift.load || 'Not specified', coachNotes: '', angle: lift.angle || '45 degree / Referee angle', plateCalibrated: false };
    const verdicts = [], scores = [];
    for (let r = 1; r <= runs; r++) {
      try {
        const out = await pipeline(file, meta);
        if (!out.analysis) throw new Error('no frames extracted');
        const a = out.analysis;
        verdicts.push(String(a.verdict)); scores.push(Number(a.overall_score));
        runRows.push([lift.file, decision, lift.reason || '', r, a.verdict, a.overall_score, '', (a.rule_adherence || []).map(x => x.rule + '=' + x.status).join('; ')]);
      } catch (err) {
        verdicts.push('Error');
        runRows.push([lift.file, decision, lift.reason || '', r, 'Error', '', err.message, '']);
      }
      process.stdout.write('\r' + (i + 1) + '/' + lifts.length + ' ' + lift.file + ' run ' + r + '/' + runs + '        ');
    }
    const valid = verdicts.filter(v => v !== 'Error');
    perLift.push({ file: lift.file, decision, reason: lift.reason || '(none given)', verdict: valid.length ? majority(valid) : 'Error',
      consistent: new Set(verdicts).size === 1, spread: scores.length ? Math.max(...scores) - Math.min(...scores) : null });
  }
  process.stdout.write('\n');

  const scored = perLift.filter(l => l.verdict !== 'Error');
  const good = scored.filter(l => l.decision === 'good'), noLift = scored.filter(l => l.decision === 'no_lift');
  const decisive = scored.filter(l => l.verdict === 'Green' || l.verdict === 'Red');
  const agree = decisive.filter(l => (l.verdict === 'Green') === (l.decision === 'good'));
  const stats = {
    lifts: perLift.length, runsPerLift: runs, errors: perLift.length - scored.length,
    agreementWhenDecisive: [agree.length, decisive.length],
    falseGreen: [noLift.filter(l => l.verdict === 'Green').length, noLift.length],
    noLiftsFlagged: [noLift.filter(l => l.verdict !== 'Green').length, noLift.length],
    goodLiftsCalledRed: [good.filter(l => l.verdict === 'Red').length, good.length],
    goodLiftsCalledAmber: [good.filter(l => l.verdict === 'Amber').length, good.length],
    consistent: [perLift.filter(l => l.consistent).length, perLift.length],
  };
  const spreads = scored.map(l => l.spread).filter(x => x != null);
  const lines = [
    'RefLight validation summary',
    'Lifts: ' + stats.lifts + '   Runs per lift: ' + runs + '   Lifts that errored: ' + stats.errors,
    '',
    'Agreement with referees when RefLight commits (Green or Red): ' + pct(...stats.agreementWhenDecisive),
    'FALSE GREENS - referees said no lift, RefLight said Green:     ' + pct(...stats.falseGreen),
    'No-lifts flagged (Amber or Red):                               ' + pct(...stats.noLiftsFlagged),
    'Good lifts wrongly called Red:                                 ' + pct(...stats.goodLiftsCalledRed),
    'Good lifts called Amber:                                       ' + pct(...stats.goodLiftsCalledAmber),
    'Consistency - same verdict on every run of the same video:     ' + pct(...stats.consistent),
    'Largest score swing between runs of one video:                 ' + (spreads.length ? Math.max(...spreads) + ' points' : 'n/a'),
    '',
    'No-lifts flagged, by referee reason:',
  ];
  const reasons = [...new Set(noLift.map(l => l.reason))].sort();
  reasons.forEach(rs => { const g = noLift.filter(l => l.reason === rs); lines.push('  ' + rs + ': ' + pct(g.filter(l => l.verdict !== 'Green').length, g.length)); });
  const misses = noLift.filter(l => l.verdict === 'Green').map(l => l.file);
  if (misses.length) lines.push('', 'False greens to review by eye: ' + misses.join(', '));
  const unstable = perLift.filter(l => !l.consistent).map(l => l.file);
  if (unstable.length) lines.push('', 'Inconsistent between runs: ' + unstable.join(', '));

  fs.writeFileSync(path.join(opts.out, 'runs.csv'), runRows.map(r => r.map(csvCell).join(',')).join('\n') + '\n');
  fs.writeFileSync(path.join(opts.out, 'summary.txt'), lines.join('\n') + '\n');
  console.log(lines.join('\n'));
  console.log('\nSaved: ' + path.join(opts.out, 'summary.txt') + ' and runs.csv');
  return stats;
}

if (require.main === module) {
  const args = {}; process.argv.slice(2).forEach((a, i, all) => { if (a.startsWith('--')) args[a.slice(2)] = all[i + 1]; });
  if (!args.csv || !args.videos) { console.error('Usage: node tools/validate.js --csv lifts.csv --videos ./videos [--runs 5] [--out ./validation-results]'); process.exit(2); }
  if (!process.env.ANTHROPIC_API_KEY) { console.error('Set ANTHROPIC_API_KEY first.'); process.exit(2); }
  if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'postgres://not-used-by-validation@localhost/none';
  const srv = require('../server.js');
  console.log('Model: ' + srv.MODEL);
  main({ csv: args.csv, videos: args.videos, runs: args.runs, out: args.out || './validation-results' }, srv.runPipeline)
    .then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
}
module.exports = { main, parseCsv };
