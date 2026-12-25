// RefLight automated checks. Run with: npm test
// Needs a throwaway LOCAL Postgres database in TEST_DATABASE_URL. It wipes that database's
// RefLight tables, so it refuses to run against anything that is not on this machine.
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const cp = require('child_process');

const dbUrl = process.env.TEST_DATABASE_URL;
if (!dbUrl) { console.error('Set TEST_DATABASE_URL to a local throwaway Postgres database.'); process.exit(2); }
const host = new URL(dbUrl).hostname;
if (!['localhost', '127.0.0.1', '::1', 'postgres'].includes(host)) {
  console.error('Refusing to run: TEST_DATABASE_URL must point at a local database, not ' + host); process.exit(2);
}
process.env.DATABASE_URL = dbUrl;
process.env.DATABASE_SSL = 'false';
process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_testsecret';
delete process.env.ADMIN_SECRET;

const srv = require('../server.js');
const request = require('supertest');
const stripe = require('stripe')('sk_test_dummy');
const app = srv.app;

// The AI is replaced with a stand-in, so tests cost nothing and never leave this machine
let aiCalls = 0, aiFail = false;
const cannedAnalysis = { overall_score: 78, setup_score: 85, pause_score: 72, press_score: 75, bar_speed_estimate: null, velocity_category: null, velocity_coaching_note: null,
  verdict: 'Amber', verdict_headline: 'Pause borderline', summary: 'Test summary.', rule_adherence: [{ rule: 'Pause Quality', status: 'Warning', detail: 'x' }],
  strengths: ['a'], technical_corrections: ['b'], coaching_cues: ['c'] };
srv.client.messages.create = async function(req) {
  aiCalls++;
  if (aiFail) throw new Error('AI unavailable');
  const text = req.system ? JSON.stringify(cannedAnalysis) : JSON.stringify({ lift_start_frame: 1, unrack_frame: 2, chest_touch_frame: 3, lockout_frame: 5, lift_end_frame: 6, notes: 'test' });
  return { content: [{ type: 'text', text }] };
};

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { cond ? pass++ : fail++; console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ' -> ' + JSON.stringify(extra))); };
const credits = async (id) => (await srv.pool.query('SELECT credits FROM users WHERE id=$1', [id])).rows[0].credits;
const signed = (payload) => stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_testsecret' });
const evt = (id, over) => JSON.stringify({ id, object: 'event', type: 'checkout.session.completed', data: { object: Object.assign({ id: 'cs_' + id, client_reference_id: '1', amount_total: 1500, currency: 'gbp', payment_status: 'paid', customer_details: { email: 'a@test.com' } }, over || {}) } });
const hook = (p, sig) => { const r = request(app).post('/api/stripe/webhook').set('Content-Type', 'application/json'); if (sig) r.set('stripe-signature', sig); return r.send(p); };
const makeVideo = (name, colour) => {
  const ff = require('@ffmpeg-installer/ffmpeg').path, out = path.join(os.tmpdir(), name);
  cp.execFileSync(ff, ['-y', '-f', 'lavfi', '-i', 'color=c=' + colour + ':s=640x360:d=4', '-pix_fmt', 'yuv420p', out], { stdio: 'ignore' });
  return out;
};

(async () => {
  await srv.pool.query('DROP TABLE IF EXISTS analyses, sessions, stripe_events, users CASCADE');
  await srv.initDB();

  // Only the public folder is served
  for (const f of ['/server.js', '/package.json', '/.gitignore', '/node_modules/express/package.json', '/.env', '/test/api.test.js', '/tools/validate.js', '/CLAUDE.md'])
    ok('not served: ' + f, (await request(app).get(f)).status === 404);
  for (const f of ['/', '/login.html', '/register.html', '/para-lift-analyser-app.html', '/privacy.html', '/terms.html'])
    ok('served: ' + f, (await request(app).get(f)).status === 200);
  ok('health ok with database up', (await request(app).get('/health')).body.status === 'ok');

  // Accounts
  let r = await request(app).post('/api/auth/register').send({ email: 'A@test.com', password: 'password123' });
  ok('register', r.status === 200, r.body);
  r = await request(app).post('/api/auth/login').send({ email: 'a@test.com', password: 'password123' });
  ok('login', r.status === 200 && !!r.body.token, r.body);
  const token = r.body.token, auth = { Authorization: 'Bearer ' + token };
  await request(app).post('/api/auth/register').send({ email: 'b@test.com', password: 'password123' });
  const tokenB = (await request(app).post('/api/auth/login').send({ email: 'b@test.com', password: 'password123' })).body.token;
  ok('login wrong password rejected', (await request(app).post('/api/auth/login').send({ email: 'a@test.com', password: 'wrongpassword' })).status === 401);
  ok('login non-text input rejected', (await request(app).post('/api/auth/login').send({ email: { $ne: 1 }, password: ['x'] })).status === 400);

  // Stripe webhook
  let p = evt('evt_1');
  r = await hook(p); ok('webhook unsigned rejected', r.status === 400 && await credits(1) === 0, r.status);
  r = await hook(p, 't=1,v1=bad'); ok('webhook bad signature rejected', r.status === 400 && await credits(1) === 0);
  r = await hook(p, signed(p)); ok('webhook signed adds 10', r.status === 200 && await credits(1) === 10, await credits(1));
  r = await hook(p, signed(p)); ok('webhook replay adds nothing', r.status === 200 && await credits(1) === 10, await credits(1));
  p = evt('evt_2', { payment_status: 'unpaid' }); await hook(p, signed(p)); ok('webhook unpaid adds nothing', await credits(1) === 10);
  p = evt('evt_3', { currency: 'usd' }); await hook(p, signed(p)); ok('webhook wrong currency adds nothing', await credits(1) === 10);
  p = evt('evt_4', { client_reference_id: null, amount_total: 3500 }); await hook(p, signed(p)); ok('webhook email fallback adds 30', await credits(1) === 40, await credits(1));
  const savedSecret = process.env.STRIPE_WEBHOOK_SECRET; delete process.env.STRIPE_WEBHOOK_SECRET;
  r = await hook(evt('evt_5')); ok('webhook refused when no secret is configured', r.status === 503 && await credits(1) === 40, r.status);
  process.env.STRIPE_WEBHOOK_SECRET = savedSecret;

  // Admin top-up
  r = await request(app).post('/api/admin/credits').send({ email: 'a@test.com', credits: 5 });
  ok('admin disabled when no secret is set', r.status === 403 && await credits(1) === 40, r.status);
  process.env.ADMIN_SECRET = 'a-long-admin-secret-123';
  ok('admin wrong secret forbidden', (await request(app).post('/api/admin/credits').send({ secret: 'wrong', email: 'a@test.com', credits: 5 })).status === 403);
  ok('admin negative credits rejected', (await request(app).post('/api/admin/credits').send({ secret: 'a-long-admin-secret-123', email: 'a@test.com', credits: -500 })).status === 400);
  r = await request(app).post('/api/admin/credits').send({ secret: 'a-long-admin-secret-123', email: 'a@test.com', credits: 5 });
  ok('admin correct secret works', r.status === 200 && await credits(1) === 45, r.body);

  // Analysis: charging, refunds, saved results
  const fake = path.join(os.tmpdir(), 'fake.mp4'); fs.writeFileSync(fake, 'not really a video');
  const red = makeVideo('rl-test-red.mp4', 'red'), blue = makeVideo('rl-test-blue.mp4', 'blue');
  const analyse = (file, tok, fields, type) => { let q = request(app).post('/api/analyze'); if (tok) q = q.set('Authorization', 'Bearer ' + tok); for (const k in (fields || {})) q = q.field(k, fields[k]); return q.attach('video', file, type || { contentType: 'video/mp4' }); };

  await srv.pool.query('UPDATE users SET credits = 0 WHERE id = 1');
  ok('analyse without login rejected', (await analyse(fake)).status === 401);
  r = await analyse(red, token); ok('analyse with 0 credits -> 402, no charge', r.status === 402 && await credits(1) === 0, [r.status, r.body]);
  await srv.pool.query('UPDATE users SET credits = 1 WHERE id = 1');
  r = await analyse(fake, token, {}, { contentType: 'text/plain', filename: 'x.txt' });
  ok('non-video upload rejected, no charge', r.status === 400 && await credits(1) === 1, [r.status, r.body]);
  const three = await Promise.all([1, 2, 3].map(() => analyse(fake, token)));
  ok('3 simultaneous broken uploads on 1 credit: never negative, all refunded', await credits(1) === 1 && three.every(x => x.status === 500 || x.status === 402), [three.map(x => x.status), await credits(1)]);
  ok('error messages hide internals', three.every(x => !/ffprobe|Invalid data|stack|\/tmp/i.test(JSON.stringify(x.body))), three.map(x => x.body));

  aiFail = true;
  r = await analyse(red, token, { angle: '45 degree / Referee angle', load: '120kg' });
  ok('AI failure -> credit refunded', r.status === 500 && await credits(1) === 1, [r.status, await credits(1)]);
  aiFail = false;

  await srv.pool.query('UPDATE users SET credits = 3 WHERE id = 1');
  aiCalls = 0;
  r = await analyse(red, token, { angle: '45 degree / Referee angle', load: '120kg', athlete: 'Test Athlete' });
  ok('real video analysed end to end', r.status === 200 && r.body.data.verdict === 'Amber' && r.body.metadata.framesAnalyzed === 12 && r.body.metadata.cached === false, r.body);
  ok('one credit taken', await credits(1) === 2 && r.body.metadata.remainingCredits === 2, await credits(1));
  ok('two AI calls per analysis', aiCalls === 2, aiCalls);
  const firstId = r.body.metadata.analysisId;
  r = await analyse(red, token, { angle: '45 degree / Referee angle', load: '120kg', athlete: 'Test Athlete' });
  ok('same video + same details: saved report returned, no charge, no AI call', r.status === 200 && r.body.metadata.cached === true && r.body.metadata.analysisId === firstId && await credits(1) === 2 && aiCalls === 2, [r.body.metadata, await credits(1), aiCalls]);
  r = await analyse(red, token, { angle: '45 degree / Referee angle', load: '125kg', athlete: 'Test Athlete' });
  ok('same video, different details: fresh analysis, charged', r.status === 200 && r.body.metadata.cached === false && await credits(1) === 1, [r.body.metadata, await credits(1)]);
  r = await analyse(blue, token, { angle: '45 degree / Referee angle', load: '120kg', athlete: 'Test Athlete' });
  ok('different video: fresh analysis, charged', r.status === 200 && r.body.metadata.cached === false && await credits(1) === 0, await credits(1));
  await srv.pool.query('UPDATE users SET credits = 1 WHERE id = 2');
  r = await analyse(red, tokenB, { angle: '45 degree / Referee angle', load: '120kg', athlete: 'Test Athlete' });
  ok('another user never receives someone else\'s saved report', r.status === 200 && r.body.metadata.cached === false && await credits(2) === 0, r.body.metadata);
  ok('no leftover temp files', fs.readdirSync(os.tmpdir()).filter(f => /^rl-(survey|frames)-/.test(f) || /^[a-f0-9]{32}$/.test(f)).length === 0);

  // History
  r = await request(app).get('/api/analyses').set(auth);
  ok('history lists own reports', r.status === 200 && r.body.analyses.length === 3 && r.body.analyses.every(a => a.has_report), r.body);
  r = await request(app).get('/api/analyses/' + firstId).set(auth);
  ok('history returns full report', r.status === 200 && r.body.analysis.result.data.verdict === 'Amber', r.body);
  ok('history: other user cannot read it', (await request(app).get('/api/analyses/' + firstId).set('Authorization', 'Bearer ' + tokenB)).status === 404);
  ok('history: other user cannot delete it', (await request(app).delete('/api/analyses/' + firstId).set('Authorization', 'Bearer ' + tokenB)).status === 404);
  ok('history needs login', (await request(app).get('/api/analyses')).status === 401);
  ok('history: owner can delete', (await request(app).delete('/api/analyses/' + firstId).set(auth)).status === 200 && (await request(app).get('/api/analyses/' + firstId).set(auth)).status === 404);

  // Frames from two users at once never mix
  const [a, b] = await Promise.all([srv.extractSurveyFrames(red, 6), srv.extractSurveyFrames(blue, 6)]);
  const h = (fr) => new Set(fr.map(f => crypto.createHash('md5').update(f.base64).digest('hex')));
  ok('survey frames: both get 6, none shared', a.length === 6 && b.length === 6 && [...h(a)].every(x => !h(b).has(x)));

  // Validation study runner
  const { main: validate } = require('../tools/validate.js');
  const vdir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-val-'));
  fs.writeFileSync(path.join(vdir, 'lifts.csv'), 'file,decision,reason,load\nrl-test-red.mp4,good,,120kg\nrl-test-blue.mp4,no_lift,"pause, long",130kg\nmissing.mp4,good,,\n');
  let n = 0;
  const stats = await validate({ csv: path.join(vdir, 'lifts.csv'), videos: os.tmpdir(), runs: 2, out: path.join(vdir, 'out') },
    async (file) => ({ analysis: { verdict: /blue/.test(file) ? (n++ ? 'Red' : 'Green') : 'Green', overall_score: 70 + n, rule_adherence: [] } }));
  ok('validation runner: counts and consistency', stats.lifts === 2 && stats.consistent[0] === 1 && stats.agreementWhenDecisive[1] === 2 && fs.existsSync(path.join(vdir, 'out', 'summary.txt')) && fs.existsSync(path.join(vdir, 'out', 'runs.csv')), stats);
  fs.rmSync(vdir, { recursive: true, force: true });

  // Browser access and headers
  r = await request(app).get('/health').set('Origin', 'https://evil.example');
  ok('CORS: unknown site not allowed', !r.headers['access-control-allow-origin']);
  r = await request(app).get('/health').set('Origin', 'https://www.ref-light.co.uk');
  ok('CORS: ref-light.co.uk allowed', r.headers['access-control-allow-origin'] === 'https://www.ref-light.co.uk');
  ok('security headers present', !!r.headers['x-content-type-options'] && !r.headers['x-powered-by']);

  // Rate limit (last, because it locks sign-in for this run)
  let last; for (let i = 0; i < 25; i++) last = await request(app).post('/api/auth/login').send({ email: 'a@test.com', password: 'nope' + i + 'xxxx' });
  ok('sign-in rate limit kicks in', last.status === 429, last.status);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  await srv.pool.end();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST CRASH', e); process.exit(2); });
