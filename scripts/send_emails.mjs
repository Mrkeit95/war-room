#!/usr/bin/env node
/**
 * Autonomous email sender via Resend.
 *
 * Replaces Monday's flaky Gmail integration. Every 15 min (cron) this script:
 *   1. Reads the PH board's APPLICANTS (C) EXP + NON EXP groups.
 *   2. Filters to items where "Email Sent" != "Sent".
 *   3. Sends the group-specific template via Resend to each candidate.
 *   4. Marks the item's "Email Sent" column as "Sent" so it never sends twice.
 *
 * Env required:
 *   MONDAY_API_TOKEN, MONDAY_BOARD_ID_PH, RESEND_API_KEY, EMAIL_FROM
 *
 * Usage:
 *   node --env-file=.env.local scripts/send_emails.mjs
 *   node --env-file=.env.local scripts/send_emails.mjs --dry
 *   node --env-file=.env.local scripts/send_emails.mjs --only-group=<gid>
 *   node --env-file=.env.local scripts/send_emails.mjs --limit=25       # cap this run
 *   node --env-file=.env.local scripts/send_emails.mjs --test=you@x.com # send test to yourself
 */

const DRY = process.argv.includes('--dry') || process.argv.includes('--dry-run')
const ONLY_GROUP = (process.argv.find(a => a.startsWith('--only-group=')) || '').split('=')[1]
const LIMIT = Number((process.argv.find(a => a.startsWith('--limit=')) || '').split('=')[1]) || Infinity
// --resend-all bypasses the "Email Sent" filter so previously-emailed candidates
// get the current template again. Use when you've updated the template and want
// to re-blast the whole group. Marks Sent column again on each send (idempotent).
const RESEND_ALL = process.argv.includes('--resend-all')
const TEST_TO = (process.argv.find(a => a.startsWith('--test=')) || '').split('=')[1]
const ONLY_EMAIL = ((process.argv.find(a => a.startsWith('--only-email=')) || '').split('=')[1] || '').toLowerCase()

const MON = process.env.MONDAY_API_TOKEN
const PH  = process.env.MONDAY_BOARD_ID_PH  // CHATTER DATABASE (legacy board)
// Board-split migration: read APPLICANTS EXP/NON EXP from BOTH boards during
// the transition, so no candidate misses their outreach whether they've been
// migrated or not. Defaults to CHATTER DATABASE only if HIRING is unset.
const HIRING = process.env.MONDAY_BOARD_ID_HIRING
const SEARCH_BOARDS = [...new Set([PH, HIRING].filter(Boolean))]
const RESEND_KEY = process.env.RESEND_API_KEY
const FROM = process.env.EMAIL_FROM || 'Chatstars Training <training@chatstars.co>'
const REPLY_TO = process.env.EMAIL_REPLY_TO || 'training@chatstars.co'

if (!MON) throw new Error('MONDAY_API_TOKEN not set')
if (!PH)  throw new Error('MONDAY_BOARD_ID_PH not set')
if (!RESEND_KEY) throw new Error('RESEND_API_KEY not set')

// ─── Column IDs ─────────────────────────────────────────────────────────
// Email is same ID across both boards. Email Sent has a different column ID
// per board because they were created separately at different times — Monday
// column IDs are immutable and can't be shared. Keep a per-board lookup so
// markSent() writes to the right one.
const COL = { email: 'email_mkmyj2e4' }
const EMAIL_SENT_COL_BY_BOARD = {
  '8310424001':  'color_mm78gm1t',   // CHATTER DATABASE
  '18431281189': 'color_mm78m5cy',   // HIRING PIPELINE
}
const emailSentColFor = boardId => EMAIL_SENT_COL_BY_BOARD[String(boardId)] || EMAIL_SENT_COL_BY_BOARD[String(PH)]
const G_EXP = 'group_mm6wk20'  // APPLICANTS (C) EXP
const G_NEX = 'group_mm6tcv2t' // APPLICANTS (C) NON EXP
const G_PW1 = 'group_mkna78sd' // PENDING WEEK 1 (gets the NON EXP training email)
const G_REF_R = 'group_mm7nm7hw' // REFERRALS (EXP) (R) — Rachel-sourced EXP referrals

// ─── Email templates ──────────────────────────────────────────────────
// One entry per Monday group we send from. Adding another group is 4 lines.
const TEMPLATES = {
  [G_EXP]: {
    label: 'APPLICANTS (C) EXP',
    subject: 'Chatstars — Book your chat trial call',
    html: ({ name }) => `
<p>Hey ${name || 'there'}</p>
<p>Thanks for applying with ChatStars!</p>
<p>You've applied as an experienced OF chatter — so we'd like to skip the paperwork and get you straight into a chat trial.</p>
<p>Book a quick 30-min call with Kian, our hiring manager, and we'll set up your chat trial right after:</p>
<p>👉 <a href="https://cal.com/kian-training-66kndk/30min">https://cal.com/kian-training-66kndk/30min</a></p>
<p>If you have any questions before the call, reach Kian directly:</p>
<p>• Email: <a href="mailto:kian@chatstars.co">kian@chatstars.co</a><br/>• Telegram: @kiannofm</p>
<p>Talk soon,<br/>The ChatStars Team</p>
`.trim(),
  },
  [G_NEX]: {
    label: 'APPLICANTS (C) NON EXP',
    subject: 'Your free Chatstars training starts this week — earn $1.5k–$12k/mo',
    html: ({ name }) => nonExpTrainingHtml(name),
  },
  [G_PW1]: {
    label: 'PENDING WEEK 1',
    subject: 'Your free Chatstars training starts this week — earn $1.5k–$12k/mo',
    html: ({ name }) => nonExpTrainingHtml(name),
  },
  [G_REF_R]: {
    label: 'REFERRALS (EXP) (R)',
    subject: 'Chatstars — Book your chat trial call',
    html: ({ name }) => `
<p>Hey ${name || 'there'}</p>
<p>Thanks for applying with ChatStars!</p>
<p>You've been referred to us as an experienced OF chatter — so we'd like to skip the paperwork and get you straight into a chat trial.</p>
<p>Book a quick 30-min call with Kian, our hiring manager, and we'll set up your chat trial right after:</p>
<p>👉 <a href="https://cal.com/kian-training-66kndk/30min">https://cal.com/kian-training-66kndk/30min</a></p>
<p>If you have any questions before the call, reach Kian directly:</p>
<p>• Email: <a href="mailto:kian@chatstars.co">kian@chatstars.co</a><br/>• Telegram: @kiannofm</p>
<p>Talk soon,<br/>The ChatStars Team</p>
`.trim(),
  },
}

// Shared body — NON EXP training outreach. Same copy for
// APPLICANTS (C) NON EXP and PENDING WEEK 1.
function nonExpTrainingHtml(name) {
  const first = name || 'there'
  return `
<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1a1a1a;line-height:1.65;background:#ffffff">

  <p style="font-size:16px;margin:0 0 14px">Hi ${first},</p>

  <p style="font-size:15.5px;margin:0 0 14px">Welcome to <strong>Chatstars</strong> — one of the <strong>top 2 ranked chat agencies in the world</strong>. We currently generate over <strong>$10 million per month in sales</strong> for our clients, and we're actively expanding our chatter team to keep up with demand.</p>

  <h3 style="margin:30px 0 10px;color:#c41d3d;font-size:13px;text-transform:uppercase;letter-spacing:.09em;font-weight:700">What you can earn</h3>

  <div style="margin:6px 0 10px">
    <span style="font-family:Georgia,'Times New Roman',serif;font-size:30px;font-weight:700;color:#1a1a1a;line-height:1">$1,500</span>
    <span style="font-size:13px;color:#8a8378;letter-spacing:.05em;text-transform:uppercase;margin:0 6px">to</span>
    <span style="font-family:Georgia,'Times New Roman',serif;font-size:30px;font-weight:700;color:#1a1a1a;line-height:1">$12,000</span>
    <span style="font-size:13px;color:#8a8378;letter-spacing:.05em;text-transform:uppercase;margin-left:6px">USD / month</span>
  </div>

  <p style="margin:0 0 14px">Our chatters are currently taking home between $1,500 and $12,000 USD per month, working <strong>48-hour weeks</strong>, fully remote. Where you land in that range is up to your drive, consistency, and the client roster you build with us.</p>

  <h3 style="margin:30px 0 10px;color:#c41d3d;font-size:13px;text-transform:uppercase;letter-spacing:.09em;font-weight:700">Your free training</h3>
  <p style="margin:0 0 14px">Before you start earning we put every new chatter through our in-house training program — <strong>completely free</strong>. It's the same program our top earners went through on their way to breaking $10k/month. You'll learn the psychology, scripting, workflow, and platform mechanics needed to perform at an elite level from day one.</p>

  <h3 style="margin:30px 0 10px;color:#c41d3d;font-size:13px;text-transform:uppercase;letter-spacing:.09em;font-weight:700">Join the Chatstars community</h3>
  <p style="margin:0 0 12px">Hop into our Telegram group — this is where all schedules, updates, and announcements happen:</p>
  <p style="margin:0 0 14px"><a href="https://t.me/+WxTwnIPaAbk3Mzg1" style="color:#c41d3d;font-weight:600;text-decoration:none;border-bottom:1px dashed #c41d3d">→ t.me/+WxTwnIPaAbk3Mzg1</a></p>

  <h3 style="margin:30px 0 10px;color:#c41d3d;font-size:13px;text-transform:uppercase;letter-spacing:.09em;font-weight:700">Confirm your spot</h3>
  <p style="margin:0 0 14px">The next training cohort starts this week and <strong>seats are limited</strong>. Please confirm you'll attend so we can save yours:</p>

  <div style="text-align:center;margin:30px 0 8px">
    <a href="https://t.me/ChatstarsHiringBot?start=rsvp"
       style="background:#c41d3d;color:#ffffff;padding:16px 38px;text-decoration:none;border-radius:10px;font-weight:700;font-size:16px;display:inline-block;letter-spacing:.01em">
      ✓ Yes, save my seat
    </a>
    <div style="text-align:center;font-size:12.5px;color:#8a8378;margin-top:8px">Takes 10 seconds · you can cancel any time</div>
  </div>

  <h3 style="margin:30px 0 10px;color:#c41d3d;font-size:13px;text-transform:uppercase;letter-spacing:.09em;font-weight:700">Questions before training?</h3>
  <p style="margin:0 0 6px">Reach our hiring managers directly on Telegram:</p>
  <ul style="list-style:none;padding:0;margin:4px 0 14px">
    <li style="padding:2px 0;font-size:15px"><span style="color:#c41d3d;font-weight:700;margin-right:10px">·</span>@applebee1113</li>
    <li style="padding:2px 0;font-size:15px"><span style="color:#c41d3d;font-weight:700;margin-right:10px">·</span>@pau_chtstrs</li>
  </ul>

  <div style="margin-top:30px;padding-top:22px;border-top:1px solid #ece8e0">
    <p style="margin:0 0 10px">We're excited to see what you'll do here.</p>
    <p style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:17px;font-weight:600;color:#1a1a1a">— The Chatstars Team</p>
  </div>

  <p style="color:#888;font-size:11px;margin-top:28px;border-top:1px solid #eee;padding-top:14px">
    THIS IS AN AUTOMATED EMAIL, DO NOT REPLY
  </p>
</div>
`.trim()
}

// ─── Monday helpers ───────────────────────────────────────────────────
async function M(q, v, tries=3) {
  for (let i=0; i<tries; i++) {
    try { return await (await fetch('https://api.monday.com/v2', { method:'POST', headers:{'Authorization':MON,'Content-Type':'application/json','API-Version':'2024-10'}, body: JSON.stringify({query:q, variables:v}) })).json() }
    catch(e) { if (i===tries-1) throw e; await new Promise(x=>setTimeout(x,1500*(i+1))) }
  }
}

async function fetchGroupItems(gid, boardId = PH) {
  const emailSentCol = emailSentColFor(boardId)
  const rows = []; let cursor = null
  while (true) {
    const q = cursor
      ? `{ next_items_page(limit:500, cursor:"${cursor}") { cursor items { id name column_values(ids:["${COL.email}","${emailSentCol}"]) { id text } } } }`
      : `{ boards(ids:[${boardId}]) { groups(ids:["${gid}"]) { items_page(limit:500) { cursor items { id name column_values(ids:["${COL.email}","${emailSentCol}"]) { id text } } } } } }`
    const r = await M(q)
    const page = cursor ? r.data?.next_items_page : r.data?.boards?.[0]?.groups?.[0]?.items_page
    rows.push(...(page?.items ?? []))
    cursor = page?.cursor
    if (!cursor) break
  }
  // Stamp each row with the board it came from so markSent uses the
  // correct per-board Email Sent column ID.
  for (const r of rows) { r._boardId = boardId; r._emailSentCol = emailSentCol }
  return rows
}

async function markSent(itemId, boardId, label='Sent') {
  const emailSentCol = emailSentColFor(boardId)
  const r = await M(`mutation ($iid:ID!, $c:JSON!) { change_multiple_column_values(board_id:${boardId}, item_id:$iid, column_values:$c) { id } }`,
    { iid: itemId, c: JSON.stringify({ [emailSentCol]: { label } }) })
  if (r.errors) console.log(`  ⚠ mark ${itemId} as ${label}: ${JSON.stringify(r.errors)}`)
  return !r.errors
}

// ─── Resend helper ────────────────────────────────────────────────────
async function sendEmail({ to, subject, html }) {
  const body = { from: FROM, to: [to], subject, html, reply_to: REPLY_TO }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok) return { ok: false, error: j?.message || r.statusText || `status ${r.status}` }
  return { ok: true, id: j?.id }
}

// ─── Utilities ────────────────────────────────────────────────────────
const isEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((e||'').trim())
const cleanName = n => (n||'').trim().split(/\s+/)[0].replace(/[^\p{L}\s'-]/gu, '') || ''

// ─── Main ─────────────────────────────────────────────────────────────
async function main() {
  console.log(`── ${DRY ? 'DRY RUN' : 'LIVE'} · sender=${FROM} ──\n`)

  // Test path — skip all Monday reads, just send to one address.
  if (TEST_TO) {
    if (!isEmail(TEST_TO)) throw new Error(`--test=${TEST_TO} is not a valid email`)
    console.log(`Sending TEST email to ${TEST_TO}…`)
    const tpl = TEMPLATES[G_EXP]
    const r = await sendEmail({ to: TEST_TO, subject: `[TEST] ${tpl.subject}`, html: tpl.html({ name: 'Test Candidate' }) })
    console.log(r.ok ? `✓ Resend id ${r.id}` : `✗ ${r.error}`)
    return
  }

  const groupsToProcess = ONLY_GROUP ? [ONLY_GROUP] : Object.keys(TEMPLATES)

  const stats = { skippedSent: 0, skippedBadEmail: 0, sent: 0, failed: 0, attempted: 0 }
  for (const gid of groupsToProcess) {
    const tpl = TEMPLATES[gid]
    if (!tpl) { console.log(`  ⚠ no template for group ${gid} — skipping`); continue }

    console.log(`\n═══ ${tpl.label} (${gid}) — scanning ${SEARCH_BOARDS.length} board(s) ═══`)
    // Pull the group from every known board and merge — during migration the
    // same group id exists on both CHATTER DATABASE and HIRING PIPELINE.
    const boardPages = await Promise.all(SEARCH_BOARDS.map(b => fetchGroupItems(gid, b)))
    const items = boardPages.flat()
    for (let i = 0; i < SEARCH_BOARDS.length; i++) console.log(`  board ${SEARCH_BOARDS[i]}: ${boardPages[i].length} items`)

    const pending = items.filter(it => {
      const sent = it.column_values.find(c => c.id === it._emailSentCol)?.text || ''
      if (!RESEND_ALL && /^sent$/i.test(sent.trim())) return false
      if (ONLY_EMAIL) {
        const e = (it.column_values.find(c => c.id === COL.email)?.text || '').toLowerCase().trim()
        return e === ONLY_EMAIL
      }
      return true
    })
    console.log(`  ${pending.length} pending (not yet marked Sent)`)
    stats.skippedSent += (items.length - pending.length)

    for (const it of pending) {
      if (stats.attempted >= LIMIT) { console.log(`  (limit ${LIMIT} reached — stopping)`); break }
      const email = (it.column_values.find(c => c.id === COL.email)?.text || '').trim().toLowerCase()
      const firstName = cleanName(it.name)
      if (!isEmail(email)) {
        stats.skippedBadEmail++
        console.log(`  ⚠ ${it.name} — bad email "${email}", skipping`)
        continue
      }
      stats.attempted++
      if (DRY) {
        console.log(`  [DRY] ${it.name} <${email}>  (board=${it._boardId})`)
        continue
      }
      const r = await sendEmail({ to: email, subject: tpl.subject, html: tpl.html({ name: firstName }) })
      if (!r.ok) {
        stats.failed++
        console.log(`  ✗ ${it.name} <${email}>: ${r.error}`)
        await markSent(it.id, it._boardId, 'Failed')
      } else {
        stats.sent++
        await markSent(it.id, it._boardId, 'Sent')
        console.log(`  ✓ ${it.name} <${email}> · resend=${r.id}`)
      }
      // Rate limit: Resend allows 10/sec; we do ~5/sec to stay safe under bursts.
      await new Promise(x => setTimeout(x, 200))
    }
  }

  console.log(`\n═══ SUMMARY ═══`)
  console.log(`  ✓ ${stats.sent} sent`)
  console.log(`  ✗ ${stats.failed} failed`)
  console.log(`  ⏭ ${stats.skippedSent} already sent (skipped)`)
  console.log(`  ⚠ ${stats.skippedBadEmail} skipped (missing/invalid email)`)
}

main().catch(e => { console.error('Fatal:', e); process.exit(1) })
