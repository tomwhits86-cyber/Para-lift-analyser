const express = require('express');
const multer = require('multer');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const ffprobeInstaller = require('@ffprobe-installer/ffprobe');
const Anthropic = require('@anthropic-ai/sdk');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Pool } = require('pg');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');

ffmpeg.setFfmpegPath(ffmpegInstaller.path);
ffmpeg.setFfprobePath(ffprobeInstaller.path);

const app = express();
// Railway sits behind one proxy; needed so rate limits see the real visitor IP
app.set('trust proxy', 1);
app.disable('x-powered-by');
const PORT = process.env.PORT || 8080;
const API_KEY = process.env.ANTHROPIC_API_KEY;
const DATABASE_URL = process.env.DATABASE_URL;

if (!API_KEY) { console.error('ANTHROPIC_API_KEY not set'); process.exit(1); }
if (!DATABASE_URL) { console.error('DATABASE_URL not set'); process.exit(1); }
if (!process.env.STRIPE_SECRET_KEY) console.warn('WARNING: STRIPE_SECRET_KEY not set - payments will not work');
if (!process.env.STRIPE_WEBHOOK_SECRET) console.warn('WARNING: STRIPE_WEBHOOK_SECRET not set - all Stripe webhooks will be rejected');
if (!process.env.ADMIN_SECRET) console.warn('WARNING: ADMIN_SECRET not set - admin credit endpoint is disabled');

// Websites allowed to call this API from a browser. Override with ALLOWED_ORIGINS (comma separated).
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ||
  'https://www.ref-light.co.uk,https://ref-light.co.uk,https://para-lift-analyser-production.up.railway.app')
  .split(',').map(function(o) { return o.trim(); }).filter(Boolean);

// Compare two secrets without leaking how many characters matched
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const client = new Anthropic({ apiKey: API_KEY });
// The AI model is a setting, so it can be changed in Railway without a code change.
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6';

// Database pool
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false }
});

// Initialise database tables
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email VARCHAR(255) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      salt VARCHAR(255) NOT NULL,
      credits INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW(),
      verified BOOLEAN DEFAULT FALSE,
      verification_token VARCHAR(255)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      token VARCHAR(255) UNIQUE NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      expires_at TIMESTAMP NOT NULL
    );
    CREATE TABLE IF NOT EXISTS analyses (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      athlete VARCHAR(255),
      load VARCHAR(255),
      angle VARCHAR(100),
      verdict VARCHAR(50),
      overall_score INTEGER,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS stripe_events (
      event_id VARCHAR(255) PRIMARY KEY,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
  // Saved results: the full report, plus fingerprints of the video and the inputs
  await pool.query(`
    ALTER TABLE analyses ADD COLUMN IF NOT EXISTS result JSONB;
    ALTER TABLE analyses ADD COLUMN IF NOT EXISTS video_hash VARCHAR(64);
    ALTER TABLE analyses ADD COLUMN IF NOT EXISTS inputs_hash VARCHAR(64);
    ALTER TABLE analyses ADD COLUMN IF NOT EXISTS model VARCHAR(100);
    CREATE INDEX IF NOT EXISTS analyses_user_video_idx ON analyses (user_id, video_hash, inputs_hash);
    DELETE FROM sessions WHERE expires_at < NOW();
  `);
  console.log('Database tables initialised');
}

if (require.main === module) initDB().catch(console.error);


// STRIPE WEBHOOK — add credits on payment
// Only signed events are accepted. Each event is processed once, even if Stripe retries it.
const stripeClient = process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY) : null;
app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripeClient || !webhookSecret) {
    console.error('Webhook rejected: Stripe keys are not configured');
    return res.status(503).json({ error: 'Payments not configured' });
  }

  let event;
  try {
    event = stripeClient.webhooks.constructEvent(req.body, req.headers['stripe-signature'], webhookSecret);
  } catch(err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).json({ error: 'Invalid signature' });
  }

  if (event.type !== 'checkout.session.completed') return res.json({ received: true });

  const session = event.data.object;
  const clientRefId = /^\d+$/.test(String(session.client_reference_id || '')) ? parseInt(session.client_reference_id, 10) : null;
  const email = session.customer_email || (session.customer_details && session.customer_details.email);
  const amount = session.amount_total; // in pence

  if (session.payment_status !== 'paid') {
    console.log('Webhook: session ' + session.id + ' not paid yet, skipping');
    return res.json({ received: true });
  }

  // Determine credits based on amount paid (GBP only)
  let creditsToAdd = 0;
  if (session.currency === 'gbp') {
    if (amount === 1500) creditsToAdd = 10;       // £15 Starter
    else if (amount === 3500) creditsToAdd = 30;  // £35 Training Block
    else if (amount === 9900) creditsToAdd = 100; // £99 Squad
  }
  if (creditsToAdd === 0) {
    console.error('Webhook: PAID BUT NO CREDITS GRANTED - unrecognised amount ' + amount + ' ' + session.currency + ' on session ' + session.id);
    return res.json({ received: true });
  }

  // One database transaction: record the event, then add credits. A repeat of the same event does nothing.
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const first = await db.query('INSERT INTO stripe_events (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING', [event.id]);
    if (first.rowCount === 0) {
      await db.query('ROLLBACK');
      console.log('Webhook: event ' + event.id + ' already processed, skipping');
      return res.json({ received: true });
    }
    let result = null;
    if (clientRefId !== null) {
      result = await db.query('UPDATE users SET credits = credits + $1 WHERE id = $2 RETURNING id', [creditsToAdd, clientRefId]);
    }
    if ((!result || result.rowCount === 0) && email) {
      result = await db.query('UPDATE users SET credits = credits + $1 WHERE email = $2 RETURNING id', [creditsToAdd, email.toLowerCase()]);
    }
    await db.query('COMMIT');
    if (result && result.rowCount > 0) {
      console.log('Webhook: added ' + creditsToAdd + ' credits to user ' + result.rows[0].id);
    } else {
      console.error('Webhook: PAID BUT NO MATCHING USER for session ' + session.id);
    }
    return res.json({ received: true });
  } catch(err) {
    try { await db.query('ROLLBACK'); } catch(e) {}
    console.error('Webhook: failed to add credits:', err);
    // 500 tells Stripe to retry later
    return res.status(500).json({ error: 'Webhook processing failed' });
  } finally {
    db.release();
  }
});

app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: ALLOWED_ORIGINS, methods: ['GET', 'POST', 'DELETE'], allowedHeaders: ['Content-Type', 'Authorization'] }));
app.use(express.json({ limit: '100kb' }));
// Only the public folder is served. server.js and package.json are no longer downloadable.
app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'ignore' }));

// Rate limits (per visitor IP)
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait 15 minutes and try again.' } });
const adminLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts.' } });
const analyzeLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many analyses in the last hour. Please try again later.' } });

const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 200 * 1024 * 1024, files: 1 },
  fileFilter: function(req, file, cb) {
    if (/^video\//.test(file.mimetype)) return cb(null, true);
    cb(new Error('UNSUPPORTED_FILE'));
  }
});

// Hash password with salt
function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
}

// Generate secure token
function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Auth middleware
async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  
  try {
    const result = await pool.query(
      'SELECT s.user_id AS id, u.email, u.credits FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.token = $1 AND s.expires_at > NOW()',
      [token]
    );
    if (result.rows.length === 0) return res.status(401).json({ error: 'Invalid or expired session' });
    req.user = result.rows[0];
    next();
  } catch(err) {
    res.status(500).json({ error: 'Auth check failed' });
  }
}

// REGISTER
app.post('/api/auth/register', authLimiter, async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) return res.status(400).json({ error: 'Email and password required' });
  if (email.length > 254 || password.length > 200) return res.status(400).json({ error: 'Email or password too long' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) return res.status(400).json({ error: 'Invalid email address' });
  
  try {
    const salt = generateToken();
    const passwordHash = hashPassword(password, salt);
    const verificationToken = generateToken();
    
    const result = await pool.query(
      'INSERT INTO users (email, password_hash, salt, verification_token) VALUES ($1, $2, $3, $4) RETURNING id, email',
      [email.toLowerCase(), passwordHash, salt, verificationToken]
    );
    
    res.json({ 
      success: true, 
      message: 'Account created successfully. You can now log in.',
      user: { id: result.rows[0].id, email: result.rows[0].email }
    });
  } catch(err) {
    if (err.code === '23505') return res.status(400).json({ error: 'An account with this email already exists' });
    console.error('Register error:', err);
    res.status(500).json({ error: 'Registration failed' });
  }
});

// LOGIN
app.post('/api/auth/login', authLimiter, async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password || password.length > 200) return res.status(400).json({ error: 'Email and password required' });
  
  try {
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
    if (result.rows.length === 0) return res.status(401).json({ error: 'Invalid email or password' });
    
    const user = result.rows[0];
    const hash = hashPassword(password, user.salt);
    if (!safeEqual(hash, user.password_hash)) return res.status(401).json({ error: 'Invalid email or password' });
    
    // Create session — 30 days
    const token = generateToken();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await pool.query(
      'INSERT INTO sessions (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [user.id, token, expiresAt]
    );
    
    res.json({
      success: true,
      token,
      user: { id: user.id, email: user.email, credits: user.credits }
    });
  } catch(err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// LOGOUT
app.post('/api/auth/logout', requireAuth, async (req, res) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  await pool.query('DELETE FROM sessions WHERE token = $1', [token]);
  res.json({ success: true });
});

// GET USER (check session + credits)
app.get('/api/auth/me', requireAuth, async (req, res) => {
  res.json({ 
    user: { 
      id: req.user.id,
      email: req.user.email, 
      credits: req.user.credits 
    } 
  });
});


// MANUAL CREDIT ADD (admin use — protected by secret)
app.post('/api/admin/credits', adminLimiter, async (req, res) => {
  const { secret, email, credits } = req.body || {};
  // Disabled entirely unless ADMIN_SECRET is set (at least 16 characters)
  const adminSecret = process.env.ADMIN_SECRET;
  if (!adminSecret || adminSecret.length < 16 || !safeEqual(secret, adminSecret)) return res.status(403).json({ error: 'Forbidden' });
  if (typeof email !== 'string' || !Number.isInteger(credits) || credits < 1 || credits > 1000) {
    return res.status(400).json({ error: 'Provide an email and a whole number of credits between 1 and 1000' });
  }

  try {
    const result = await pool.query(
      'UPDATE users SET credits = credits + $1 WHERE email = $2 RETURNING email, credits',
      [credits, email.toLowerCase()]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    res.json({ success: true, email: result.rows[0].email, newBalance: result.rows[0].credits });
  } catch(err) {
    res.status(500).json({ error: 'Failed to add credits' });
  }
});

// VIDEO ANALYSIS — requires auth and credits
function getVideoDuration(videoPath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(videoPath, function(err, metadata) {
      if (err) return reject(err);
      resolve(parseFloat(metadata.format.duration || 0));
    });
  });
}

function extractSurveyFrames(videoPath, count) {
  return new Promise((resolve, reject) => {
    // A private folder per analysis, so two users analysing at once can never see each other's frames
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-survey-'));
    const cleanup = function() { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch(e) {} };
    const frames = [];
    ffmpeg(videoPath)
      .screenshots({ count, folder: tmpDir, filename: 'survey-%i.jpg', size: '320x?' })
      .on('end', () => {
        try {
          for (let i = 1; i <= count; i++) {
            const filePath = path.join(tmpDir, 'survey-' + i + '.jpg');
            if (fs.existsSync(filePath)) {
              const buf = fs.readFileSync(filePath);
              frames.push({ base64: buf.toString('base64'), mediaType: 'image/jpeg' });
            }
          }
          cleanup();
          resolve(frames);
        } catch(err) { cleanup(); reject(err); }
      })
      .on('error', function(err) { cleanup(); reject(err); });
  });
}

async function extractFramesInWindow(videoPath, windowStart, windowEnd, frameCount, videoDuration) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-frames-'));
  try {
    return await extractFramesInDir(tmpDir, videoPath, windowStart, windowEnd, frameCount, videoDuration);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch(e) {}
  }
}

async function extractFramesInDir(tmpDir, videoPath, windowStart, windowEnd, frameCount, videoDuration) {
  const safeStart = Math.max(0, windowStart - 0.1);
  // Never ask for a frame past the end of the video: those frames used to be dropped silently
  const lastFrameTime = Number.isFinite(videoDuration) ? Math.max(0, videoDuration - 0.1) : Infinity;
  const safeEnd = Math.min(windowEnd + 0.3, lastFrameTime);
  const windowDuration = safeEnd - safeStart;
  const timestamps = [];
  for (let i = 0; i < frameCount; i++) {
    const fraction = frameCount === 1 ? 0.5 : i / (frameCount - 1);
    timestamps.push(Math.max(0, safeStart + fraction * windowDuration));
  }
  const frames = [];
  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    const filename = 'rlframe-' + i + '-' + Date.now() + '.jpg';
    const filePath = path.join(tmpDir, filename);
    try {
      await new Promise(function(resolve, reject) {
        ffmpeg(videoPath).seekInput(ts).frames(1).output(filePath).size('480x?').outputOptions(['-q:v', '4']).on('end', resolve).on('error', reject).run();
      });
      if (fs.existsSync(filePath)) {
        const buf = fs.readFileSync(filePath);
        frames.push({ base64: buf.toString('base64'), mediaType: 'image/jpeg', timestamp: ts, index: i });
        fs.unlinkSync(filePath);
      }
    } catch(err) {
      const adjustedTs = Math.max(0, ts - 0.1);
      try {
        const fn2 = 'rlframe-retry-' + i + '-' + Date.now() + '.jpg';
        const fp2 = path.join(tmpDir, fn2);
        await new Promise(function(resolve, reject) {
          ffmpeg(videoPath).seekInput(adjustedTs).frames(1).output(fp2).size('480x?').outputOptions(['-q:v', '4']).on('end', resolve).on('error', reject).run();
        });
        if (fs.existsSync(fp2)) {
          const buf = fs.readFileSync(fp2);
          frames.push({ base64: buf.toString('base64'), mediaType: 'image/jpeg', timestamp: adjustedTs, index: i });
          fs.unlinkSync(fp2);
        }
      } catch(err2) { console.log('Frame ' + i + ' failed on retry'); }
    }
  }
  return frames;
}

async function detectLiftBoundaries(surveyFrames, duration) {
  const frameInterval = duration / surveyFrames.length;
  const content = [{
    type: 'text',
    text: `These ${surveyFrames.length} frames are evenly spaced across a ${duration.toFixed(1)} second video, one frame every ${frameInterval.toFixed(1)} seconds. Frame 1 is at ${frameInterval.toFixed(1)}s, Frame ${surveyFrames.length} is at ${duration.toFixed(1)}s.\n\nThis is a para powerlifting bench press video. Identify:\n1. LIFT_START: The frame number where the athlete is settled on the bench and the lift is about to begin.\n2. UNRACK: The frame number where the bar leaves the rack hooks.\n3. CHEST_TOUCH: The frame number where the bar makes contact with the chest/sternum.\n4. LOCKOUT: The frame number where the elbows reach full extension at the top.\n5. LIFT_END: The frame number where the bar is returned to the rack.\n\nRespond ONLY with JSON: {"lift_start_frame": N, "unrack_frame": N, "chest_touch_frame": N, "lockout_frame": N, "lift_end_frame": N, "notes": "brief observation"}`
  }];
  surveyFrames.forEach(function(frame, i) {
    content.push({ type: 'text', text: 'Frame ' + (i + 1) + ':' });
    content.push({ type: 'image', source: { type: 'base64', media_type: frame.mediaType, data: frame.base64 } });
  });
  const response = await client.messages.create({ model: MODEL, max_tokens: 500, temperature: 0, messages: [{ role: 'user', content }] });
  const text = response.content[0].text;
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('Could not detect lift boundaries');
  const boundaries = JSON.parse(match[0]);
  const fi = duration / surveyFrames.length;
  return {
    liftStart: Math.max(0, (boundaries.lift_start_frame - 1) * fi),
    unrack: Math.max(0, (boundaries.unrack_frame - 1) * fi),
    chestTouch: Math.max(0, (boundaries.chest_touch_frame - 1) * fi),
    lockout: Math.max(0, (boundaries.lockout_frame - 1) * fi),
    liftEnd: Math.min(duration, (boundaries.lift_end_frame - 1) * fi),
    notes: boundaries.notes || ''
  };
}

function buildFrameLabels(frameCount, boundaries) {
  const { liftStart, unrack, chestTouch, lockout, liftEnd } = boundaries;
  const totalDuration = liftEnd - liftStart;
  const labels = [];
  for (let i = 0; i < frameCount; i++) {
    const fraction = frameCount === 1 ? 0.5 : i / (frameCount - 1);
    const estimatedTime = liftStart + fraction * totalDuration;
    let label;
    if (estimatedTime <= liftStart + (unrack - liftStart) * 0.7) {
      label = 'SETUP PHASE - Assess body position, bench contact, stability before lift begins.';
    } else if (estimatedTime <= unrack + (chestTouch - unrack) * 0.3) {
      label = 'UNRACK PHASE - Bar leaving rack hooks. Assess initial arm extension and stability.';
    } else if (estimatedTime <= unrack + (chestTouch - unrack) * 0.75) {
      label = 'DESCENT PHASE - Bar travelling toward chest. Assess bar control, path, and speed of descent.';
    } else if (estimatedTime <= chestTouch + (lockout - chestTouch) * 0.15) {
      label = 'CHEST TOUCH / PAUSE START - Bar at or near chest. Assess chest contact and beginning of pause.';
    } else if (estimatedTime <= chestTouch + (lockout - chestTouch) * 0.35) {
      label = 'MID PAUSE - Bar should be completely stationary on chest.';
    } else if (estimatedTime <= chestTouch + (lockout - chestTouch) * 0.5) {
      label = 'PRESS INITIATION - Lifter beginning upward drive.';
    } else if (estimatedTime <= chestTouch + (lockout - chestTouch) * 0.7) {
      label = 'EARLY CONCENTRIC - Bar moving upward. Assess drive, sticking point, bar path.';
    } else if (estimatedTime <= chestTouch + (lockout - chestTouch) * 0.88) {
      label = 'MID TO LATE CONCENTRIC - Bar approaching lockout.';
    } else if (estimatedTime <= lockout + (liftEnd - lockout) * 0.3) {
      label = 'LOCKOUT - Assess full and simultaneous elbow extension.';
    } else {
      label = 'POST LOCKOUT / RACK - Bar being returned to rack.';
    }
    labels.push(label);
  }
  return labels;
}

function buildAngleGuidance(angle) {
  if (angle === '45 degree / Referee angle') {
    return `CAMERA ANGLE: 45 degree Referee position (diagonal from end of bench).
CAN ASSESS with high confidence: elbow lockout (simultaneous and full), pause quality and chest contact, body stability, elbow and wrist alignment, uneven pressing.
CANNOT fully assess: precise vertical bar path, exact bar displacement for velocity calculation.`;
  } else if (angle === 'Side-on') {
    return `CAMERA ANGLE: Side-on view (perpendicular to bench).

WHAT CAN BE ASSESSED FROM SIDE-ON:
- Bar path in the sagittal plane (vertical travel, forward/backward drift)
- Descent control and bar speed on the way down
- Sticking point location during the concentric phase
- General setup: bridging, head position, foot placement (front-to-back only)
- Concentric mean velocity (only when a 450mm plate is visible and calibration confirmed)

WHAT CANNOT BE ASSESSED FROM SIDE-ON — MANDATORY RULES:
You MUST apply every one of the following. These are not optional.

1. DESCENT AND CHEST TOUCH: Mark as WARNING.
   Detail: "Chest contact cannot be confirmed from a side-on view. The loaded plate sits between the camera and the bar-to-chest contact point, obscuring the moment of touch. A 45-degree referee angle is required to assess chest contact."

2. PAUSE QUALITY: Mark as WARNING.
   Detail: "Pause quality cannot be reliably assessed from a side-on view. Chest contact is not visible from this angle, meaning the start of the pause cannot be confirmed. A 45-degree referee angle is required to assess pause stillness and duration."

3. ELBOW LOCKOUT — SIMULTANEOUS AND FULL: Mark as WARNING.
   Detail: "Simultaneous elbow lockout cannot be assessed from a side-on view. One arm is directly behind the other, making it impossible to confirm both elbows locked out at the same moment. A 45-degree referee angle is required for lockout assessment."

4. ELBOW AND WRIST ALIGNMENT: Mark as WARNING.
   Detail: "Elbow and wrist alignment relative to the bar cannot be assessed from a side-on view. The lateral position of the elbows is not visible from this angle. A 45-degree or front angle is required."

5. UNEVEN PRESSING: Mark as WARNING.
   Detail: "Pressing symmetry cannot be assessed from a side-on view. Any height differential between the left and right sides of the bar is not visible from this angle. A front or 45-degree angle is required."

6. START POSITION AND BODY STABILITY — PARTIAL ONLY: You may comment on front-to-back body position (bridging, head, feet on floor) but you MUST NOT comment on lateral stability or shoulder/buttock contact symmetry.

STRICT RULE: Do NOT mark items 1-5 as Pass or Fail. They must all be Warning. The only rules you may give Pass or Fail on from side-on are Bar Path and Steering, and front-to-back elements of Start Position.`;
  } else if (angle === 'Front') {
    return `CAMERA ANGLE: Front-on view (from head end of bench).
CAN ASSESS with high confidence: elbow symmetry, uneven pressing, lateral bar drift, body width stability.
CANNOT reliably assess: chest touch, pause quality, lockout completeness.
IMPORTANT LIMITATIONS:
- Descent and Chest Touch: Mark as WARNING. "Cannot assess chest contact from front angle."
- Pause Quality: Mark as WARNING. "Cannot assess pause from front angle."`;
  } else {
    return `CAMERA ANGLE: Rear view (from rack end of bench).
CAN ASSESS: elbow symmetry from behind, body stability, head position.
CANNOT reliably assess: chest touch, pause, bar path depth, lockout completion.
Be conservative - only assess what is clearly visible. Mark uncertain areas as WARNING.`;
  }
}

function buildVelocityInstructions(angle, plateCalibrated) {
  if (angle !== 'Side-on') {
    return `VELOCITY: This camera angle does not support velocity estimation. Set "bar_speed_estimate" to null, "velocity_category" to null, and "velocity_coaching_note" to null.`;
  }
  if (plateCalibrated) {
    return `VELOCITY - PLATE-CALIBRATED ESTIMATION (SIDE-ON VIEW):
The user has confirmed a 450mm diameter competition or Olympic bumper plate is visible.
CALIBRATION METHOD:
1. Identify the plate pixel diameter. pixels_per_mm = plate_pixel_diameter / 450.
2. Track bar vertical displacement between concentric frames ONLY (chest touch to lockout — do NOT include descent, pause, or rack).
3. Convert pixel displacement to mm, then to metres.
4. Calculate mean concentric velocity: total displacement (m) / total concentric time (s).
5. Report as numeric value in m/s to 2 decimal places.
- "velocity_category": "Explosive" >0.80, "Optimal" 0.55-0.80, "Grind" 0.35-0.54, "Maximal Effort" <0.35
- "velocity_coaching_note": one sentence coaching implication, do not begin with category name.`;
  } else {
    return `VELOCITY: No 450mm calibration plate confirmed. Set "bar_speed_estimate" to null, "velocity_category" to null, "velocity_coaching_note" to null.`;
  }
}

async function analyzeFrames(labelledFrames, athlete, sessionType, weightClass, bodyweight, load, coachNotes, angle, boundaries, plateCalibrated) {
  const angleGuidance = buildAngleGuidance(angle);
  const velocityInstructions = buildVelocityInstructions(angle, plateCalibrated);
  
  const systemPrompt = `You are an elite technical analyst for RefLight, specialising in para powerlifting referee outcome prediction. You assess bench press attempts against World Para Powerlifting (WPP) Technical Rules.

${angleGuidance}

CRITICAL CONTEXT - WPP RULES:
WPP PARA POWERLIFTING COMMAND STRUCTURE:
- START command: Given by Head Referee once athlete is visibly stable with bar at arms length.
- PAUSE / PRESS: NO mandatory PRESS command in WPP. Lifter presses on own initiative or coach cue. Assess STILLNESS and DURATION of pause only.
- RACK command: Given once both elbows are fully and simultaneously locked out.

WPP RULES TO ASSESS:
1. START POSITION AND STABILITY: Supine, shoulders and buttocks maintaining bench contact. No bridging.
2. DESCENT AND CHEST TOUCH: Bar lowered to chest under control. No bouncing. Must touch chest/sternum.
3. PAUSE QUALITY: Bar completely motionless on chest before upward movement.
4. ELBOW LOCKOUT - SIMULTANEOUS AND FULL: Both elbows lock out simultaneously and completely.
5. BODY STABILITY: No shifting. No loss of bench contact.
6. BAR PATH AND STEERING: No lateral drift. Vertical travel.
7. ELBOW AND WRIST ALIGNMENT: Elbows tracking under bar, wrists stacked.
8. UNEVEN PRESSING: Both sides pressing at equal height and speed.

${velocityInstructions}

SCORING GUIDANCE FOR SIDE-ON ANGLE:
If the camera angle is Side-on, apply these scoring rules:
- overall_score: Score based ONLY on what is visible — bar path quality, descent control, concentric drive, setup position. Do NOT penalise for rules you cannot assess.
- setup_score: Score on visible setup — bridging, head position, feet on floor (front-to-back only).
- pause_score: Score on DESCENT CONTROL and bar settlement on chest only. Since chest contact cannot be confirmed, base this on controlled descent and apparent bar stillness. Do NOT score actual pause quality.
- press_score: Score on bar path quality through the concentric phase. This is the PRIMARY value of side-on analysis for press quality. Assess the following:
  PENALISE: Early vertical movement — if the bar moves predominantly upward before tracking back toward the shoulder/rack position, this indicates a poorly directed force vector, pushing the bar into mechanical disadvantage.
  PENALISE: Disproportionate early horizontal movement toward the neck/head — this is indicative of elbow flare and poor bar path control in the initial drive phase.
  REWARD: A smooth arc from chest contact back toward the rack position over the shoulder — this is the optimal bar path indicating well-directed force and efficient pressing mechanics.
  A score above 80 requires a smooth arc with no early vertical spike and no early neck-ward drift. A score below 60 indicates one or both fault patterns are present.
- summary: For side-on, focus on bar speed and bar path findings. Do not make referee outcome predictions for rules that cannot be assessed from this angle. Frame the summary as "bar path and velocity analysis" rather than a full referee risk assessment.

LANGUAGE STYLE:
- NEVER reference frames, frame numbers, or timestamps.
- Use natural coaching language: "In the video...", "During the descent...", "At chest contact...", "Through the concentric phase..."
- NEVER mention any person other than the athlete.
- Write as an expert coach giving feedback after watching a training video.
- For side-on footage: focus coaching cues EXCLUSIVELY on bar path, bar speed, descent control, and sticking point. Do NOT reference pause duration, pause quality, pause stillness, lockout symmetry, elbow position, or pressing evenness in coaching cues — these cannot be observed from this angle. If a cue is about descent, frame it as descent control or bar path to chest, not pause.

Respond ONLY with valid JSON:
{
  "overall_score": 0-100,
  "setup_score": 0-100,
  "pause_score": 0-100,
  "press_score": 0-100,
  "bar_speed_estimate": <number or null>,
  "velocity_category": "Explosive or Optimal or Grind or Maximal Effort or null",
  "velocity_coaching_note": "coaching implication or null",
  "verdict": "Green or Amber or Red",
  "verdict_headline": "max 8 words",
  "summary": "2-3 sentences. Referee outcome and why.",
  "rule_adherence": [
    {"rule": "Start Position and Body Stability", "status": "Pass or Fail or Warning", "detail": "observation"},
    {"rule": "Descent and Chest Touch", "status": "Pass or Fail or Warning", "detail": "observation"},
    {"rule": "Pause Quality", "status": "Pass or Fail or Warning", "detail": "observation"},
    {"rule": "Elbow Lockout - Simultaneous and Full", "status": "Pass or Fail or Warning", "detail": "observation"},
    {"rule": "Bar Path and Steering", "status": "Pass or Fail or Warning", "detail": "observation"},
    {"rule": "Elbow and Wrist Alignment", "status": "Pass or Fail or Warning", "detail": "observation"},
    {"rule": "Uneven Pressing", "status": "Pass or Fail or Warning", "detail": "observation"}
  ],
  "strengths": ["strength 1", "strength 2", "strength 3"],
  "technical_corrections": ["correction 1", "correction 2"],
  "coaching_cues": ["cue 1", "cue 2", "cue 3"]
}`;

  const userPrompt = 'Athlete: ' + athlete + '\nWeight class: ' + weightClass + '\nBodyweight: ' + bodyweight + '\nSession: ' + sessionType + ' at ' + load + '\nCamera angle: ' + angle + '\nPlate calibration confirmed: ' + (plateCalibrated ? 'YES' : 'NO') + '\nCoach notes: ' + (coachNotes || 'None') + '\n\nLift detection notes: ' + (boundaries.notes || 'Not available') + '\n\nAnalyse these ' + labelledFrames.length + ' frames. Return JSON only.';

  const content = [{ type: 'text', text: userPrompt }];
  labelledFrames.forEach(function(frame) {
    content.push({ type: 'text', text: 'FRAME [' + frame.label + '] at ' + frame.timestamp.toFixed(2) + 's:' });
    content.push({ type: 'image', source: { type: 'base64', media_type: frame.mediaType, data: frame.base64 } });
  });

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 2500,
    temperature: 0,
    system: systemPrompt,
    messages: [{ role: 'user', content }],
  });

  const text = response.content[0].text;
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('Could not parse response');
  return JSON.parse(match[0]);
}

// Health check for uptime monitoring: reports a problem if the database is unreachable
app.get('/health', async function(req, res) {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  } catch(err) {
    console.error('Health check: database unreachable:', err.message);
    res.status(503).json({ status: 'degraded', timestamp: new Date().toISOString() });
  }
});

// Fingerprint of a file's contents: the same video always gives the same value
function hashFile(filePath) {
  return new Promise(function(resolve, reject) {
    const h = crypto.createHash('sha256');
    fs.createReadStream(filePath).on('data', function(d) { h.update(d); }).on('end', function() { resolve(h.digest('hex')); }).on('error', reject);
  });
}

// The whole analysis for one video file. Used by the website and by tools/validate.js.
async function runPipeline(videoPath, meta) {
  const duration = await getVideoDuration(videoPath);
  const surveyCount = Math.min(12, Math.max(6, Math.floor(duration * 1.5)));
  const surveyFrames = await extractSurveyFrames(videoPath, surveyCount);
  const boundaries = await detectLiftBoundaries(surveyFrames, duration);

  const windowStart = Math.max(0, boundaries.liftStart);
  const windowEnd = Math.min(duration, boundaries.liftEnd + 0.5);
  const targetedFrames = await extractFramesInWindow(videoPath, windowStart, windowEnd, 12, duration);
  if (targetedFrames.length === 0) return { analysis: null, duration, boundaries, framesAnalyzed: 0 };

  const labels = buildFrameLabels(targetedFrames.length, boundaries);
  const labelledFrames = targetedFrames.map(function(frame, i) {
    return { ...frame, label: labels[i] || ('Frame ' + (i+1)) };
  });
  const analysis = await analyzeFrames(labelledFrames, meta.athlete, meta.sessionType, meta.weightClass, meta.bodyweight, meta.load, meta.coachNotes, meta.angle, boundaries, meta.plateCalibrated);
  return { analysis, duration, boundaries, framesAnalyzed: labelledFrames.length };
}

// Accept the upload, turning upload problems into clear messages
function handleUpload(req, res, next) {
  upload.single('video')(req, res, function(err) {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Video is too large. The limit is 200MB.' });
    if (err.message === 'UNSUPPORTED_FILE') return res.status(400).json({ error: 'Please upload a video file (MP4 or MOV).' });
    console.error('Upload error:', err);
    return res.status(400).json({ error: 'Upload failed. Please try again.' });
  });
}

app.post('/api/analyze', analyzeLimiter, requireAuth, handleUpload, async function(req, res) {
  let charged = false;
  const removeUpload = function() { if (req.file) { try { fs.unlinkSync(req.file.path); } catch(e) {} } };
  const refund = async function() {
    if (!charged) return;
    charged = false;
    try {
      await pool.query('UPDATE users SET credits = credits + 1 WHERE id = $1', [req.user.id]);
    } catch(refundErr) { console.error('CREDIT REFUND FAILED for user ' + req.user.id + ':', refundErr); }
  };

  try {
    if (!req.file) return res.status(400).json({ error: 'No video file provided' });

    const field = function(v, fallback, max) { return (typeof v === 'string' && v.trim()) ? v.trim().slice(0, max) : fallback; };
    const athlete = field(req.body.athlete, 'Athlete', 100);
    const sessionType = field(req.body.sessionType, 'Training', 100);
    const weightClass = field(req.body.weightClass, 'Not specified', 50);
    const bodyweight = field(req.body.bodyweight, 'Not specified', 50);
    const load = field(req.body.load, 'Not specified', 50);
    const coachNotes = field(req.body.coachNotes, '', 2000);
    const angle = field(req.body.angle, 'Side-on', 100);
    const plateCalibrated = req.body.plateCalibrated === 'true';

    const meta = { athlete, sessionType, weightClass, bodyweight, load, coachNotes, angle, plateCalibrated };

    // Same video + same details = same answer. If this user has already analysed this exact
    // file with these exact details, return the saved report and do not charge again.
    const videoHash = await hashFile(req.file.path);
    const inputsHash = crypto.createHash('sha256').update(JSON.stringify([MODEL, meta])).digest('hex');
    try {
      const prior = await pool.query(
        'SELECT id, result FROM analyses WHERE user_id = $1 AND video_hash = $2 AND inputs_hash = $3 AND result IS NOT NULL ORDER BY id DESC LIMIT 1',
        [req.user.id, videoHash, inputsHash]
      );
      if (prior.rows.length > 0) {
        removeUpload();
        const saved = prior.rows[0].result;
        const bal = await pool.query('SELECT credits FROM users WHERE id = $1', [req.user.id]);
        return res.json({
          success: true,
          data: saved.data,
          metadata: Object.assign({}, saved.metadata, { analysisId: prior.rows[0].id, cached: true, remainingCredits: bal.rows[0]?.credits || 0 })
        });
      }
    } catch(cacheErr) { console.error('Saved-result lookup failed:', cacheErr); }

    // Take one credit in a single step that only succeeds if a credit exists.
    // Two uploads at the same moment can no longer both spend the last credit.
    const charge = await pool.query('UPDATE users SET credits = credits - 1 WHERE id = $1 AND credits >= 1 RETURNING credits', [req.user.id]);
    if (charge.rowCount === 0) {
      removeUpload();
      return res.status(402).json({ error: 'No credits remaining. Please purchase a credit pack at ref-light.co.uk' });
    }
    charged = true;

    console.log('Analysing for user ' + req.user.id + ' - credits left: ' + charge.rows[0].credits);

    const run = await runPipeline(req.file.path, meta);
    removeUpload();

    if (!run.analysis) {
      await refund();
      return res.status(400).json({ error: 'Could not extract frames from video. Your credit has been refunded.' });
    }
    const analysis = run.analysis;

    // The analysis succeeded: the credit is spent from here on, whatever happens below
    charged = false;

    const metadata = {
      framesAnalyzed: run.framesAnalyzed,
      videoDuration: run.duration,
      boundaries: run.boundaries,
      plateCalibrated,
      timestamp: new Date().toISOString()
    };

    // Save the full report (a saving failure must not cost the user their result)
    let analysisId = null;
    try {
      const savedRow = await pool.query(
        'INSERT INTO analyses (user_id, athlete, load, angle, verdict, overall_score, result, video_hash, inputs_hash, model) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id',
        [req.user.id, athlete, load, angle, String(analysis.verdict || '').slice(0, 50), Number.isFinite(analysis.overall_score) ? Math.round(analysis.overall_score) : null,
         JSON.stringify({ data: analysis, metadata: metadata, inputs: meta }), videoHash, inputsHash, MODEL]
      );
      analysisId = savedRow.rows[0].id;
    } catch(logErr) { console.error('Analysis save failed:', logErr); }

    // Get updated credit balance
    const creditResult = await pool.query('SELECT credits FROM users WHERE id = $1', [req.user.id]);
    const remainingCredits = creditResult.rows[0]?.credits || 0;

    res.json({
      success: true,
      data: analysis,
      metadata: Object.assign({}, metadata, { analysisId, cached: false, remainingCredits })
    });

  } catch(err) {
    console.error('Analysis error:', err);
    await refund();
    removeUpload();
    // Internal details stay in the server log, not in the browser
    res.status(500).json({ error: 'Analysis failed. Your credit has been refunded. Please try again.' });
  }
});

// HISTORY — a user's own saved reports
app.get('/api/analyses', requireAuth, async function(req, res) {
  try {
    const rows = await pool.query(
      'SELECT id, athlete, load, angle, verdict, overall_score, created_at, (result IS NOT NULL) AS has_report FROM analyses WHERE user_id = $1 ORDER BY id DESC LIMIT 100',
      [req.user.id]
    );
    res.json({ analyses: rows.rows });
  } catch(err) { console.error('History list failed:', err); res.status(500).json({ error: 'Could not load history' }); }
});

app.get('/api/analyses/:id', requireAuth, async function(req, res) {
  if (!/^\d{1,9}$/.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
  try {
    const rows = await pool.query(
      'SELECT id, athlete, load, angle, verdict, overall_score, created_at, result FROM analyses WHERE id = $1 AND user_id = $2',
      [parseInt(req.params.id, 10), req.user.id]
    );
    if (rows.rows.length === 0) return res.status(404).json({ error: 'Not found' });
    res.json({ analysis: rows.rows[0] });
  } catch(err) { console.error('History read failed:', err); res.status(500).json({ error: 'Could not load report' }); }
});

app.delete('/api/analyses/:id', requireAuth, async function(req, res) {
  if (!/^\d{1,9}$/.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
  try {
    const out = await pool.query('DELETE FROM analyses WHERE id = $1 AND user_id = $2', [parseInt(req.params.id, 10), req.user.id]);
    if (out.rowCount === 0) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch(err) { console.error('History delete failed:', err); res.status(500).json({ error: 'Could not delete report' }); }
});

// Anything unexpected: log it, show nothing internal
app.use(function(err, req, res, next) {
  console.error('Unhandled error:', err && err.message);
  if (res.headersSent) return next(err);
  res.status(err && err.status === 413 ? 413 : (err && err.type === 'entity.parse.failed' ? 400 : 500)).json({ error: 'Request could not be processed' });
});

if (require.main === module) {
  app.listen(PORT, function() {
    console.log('RefLight Lift Analyser running on port ' + PORT);
  });
}

module.exports = { app, pool, initDB, client, MODEL, runPipeline, extractSurveyFrames, extractFramesInWindow };
