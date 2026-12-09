// Lead scanner for recruiter telegram groups.
//
// Runs on a separate bot (KeitAssistantBot). The bot is dropped into
// recruiter groups as a regular member with Privacy Mode OFF so it sees
// every message. Each getUpdates tick:
//   1. pull new updates since last_update_id
//   2. keyword-match each group message
//   3. dedup against cs_recruit_lead (same chat+user within 24h)
//   4. DM Keit a formatted lead card with a deep link
//   5. store the lead, advance last_update_id
//
// Env:
//   TG_ASSISTANT_BOT_TOKEN   — @KeitAssistantBot token from BotFather
//   TG_KEIT_USER_ID          — Keit's own Telegram user id (he must /start the bot once)
//   NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

import process from 'node:process'

const TOKEN = process.env.TG_ASSISTANT_BOT_TOKEN
const KEIT_ID = Number(process.env.TG_KEIT_USER_ID)
const SB_URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!TOKEN) throw new Error('TG_ASSISTANT_BOT_TOKEN missing')
if (!KEIT_ID) throw new Error('TG_KEIT_USER_ID missing')
if (!SB_URL || !SB_KEY) throw new Error('Supabase env missing')

const DRY = process.argv.includes('--dry')
const API = `https://api.telegram.org/bot${TOKEN}`

// -------- keyword rules --------
// Positive: a recruiter actively asking for chatters/agents/staff.
// Negative: someone offering themselves as a chatter (not a lead for us).
const POSITIVE = [
  /\bneed(ing)?\s+(a\s+)?chatter/i,
  /\blook(ing)?\s+for\s+(a\s+)?chatter/i,
  /\bhir(e|ing)\s+(a\s+)?chatter/i,
  /\bchatter[s]?\s+need(ed)?/i,
  /\banyone\s+(got|have|know)\s+chatter/i,
  /\bneed\s+(an?\s+)?(of\s+)?manager/i,
  /\bneed\s+(an?\s+)?agent/i,
  /\brecruit(ing)?\s+chatter/i,
  /\bstaff(ing)?\s+chatter/i,
  /\bchatter\s+team\s+(need|require)/i,
  /\bneed\s+team\s+of\s+chatter/i,
  /\bneed\s+(a\s+)?(full|whole)\s+team/i,
]
const NEGATIVE = [
  /\bi(\s+am|'m)\s+(a|an)\s+chatter/i,
  /\bavailable\s+(as|chatter)/i,
  /\boffering\s+(my\s+)?chatter/i,
  /\bmy\s+chatter\s+services/i,
  /\bhire\s+me/i,
]

function match(text) {
  if (!text) return null
  if (NEGATIVE.some(r => r.test(text))) return null
  const hits = POSITIVE.filter(r => r.test(text)).map(r => r.source)
  return hits.length ? hits : null
}

// -------- helpers --------
async function M(method, body = {}) {
  const r = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const j = await r.json()
  if (!j.ok) console.warn(`tg ${method}:`, j.description || j)
  return j
}
async function sb(path, opts = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(opts.headers || {}),
    },
  })
  const t = await r.text()
  if (!r.ok) throw new Error(`supabase ${path}: ${r.status} ${t}`)
  return t ? JSON.parse(t) : null
}

function senderHandle(msg) {
  const u = msg.from || {}
  const name = [u.first_name, u.last_name].filter(Boolean).join(' ')
  return {
    id: u.id,
    username: u.username || null,
    name: name || u.username || `user_${u.id}`,
  }
}

function messageLink(chat, msg) {
  if (chat.username) return `https://t.me/${chat.username}/${msg.message_id}`
  // private supergroups use -100<x>; link uses the <x> portion
  const raw = String(chat.id)
  if (raw.startsWith('-100')) return `https://t.me/c/${raw.slice(4)}/${msg.message_id}`
  return null
}

async function recentlyAlerted(chat_id, from_user_id) {
  const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
  const rows = await sb(
    `cs_recruit_lead?chat_id=eq.${chat_id}&from_user_id=eq.${from_user_id}&alerted_at=gte.${cutoff}&select=id&limit=1`
  )
  return rows?.length > 0
}

// -------- main loop --------
const state = await sb('cs_recruit_bot_state?id=eq.1&select=last_update_id')
const offset = (state?.[0]?.last_update_id || 0) + 1
console.log(`scan start · offset=${offset} · dry=${DRY}`)

const upd = await M('getUpdates', { offset, timeout: 0, limit: 100, allowed_updates: ['message'] })
const updates = upd.result || []
console.log(`  got ${updates.length} updates`)

let maxId = offset - 1
let leads = 0, dmsSent = 0, dmsFailed = 0

for (const u of updates) {
  if (u.update_id > maxId) maxId = u.update_id
  const msg = u.message
  if (!msg || !msg.text) continue
  const chat = msg.chat
  // Only scan groups + supergroups, never private chats to the bot itself.
  if (chat.type !== 'group' && chat.type !== 'supergroup') continue

  const matched = match(msg.text)
  if (!matched) continue

  const sender = senderHandle(msg)
  if (!sender.id) continue

  if (await recentlyAlerted(chat.id, sender.id)) {
    console.log(`  · skip dup · chat=${chat.title} · user=${sender.name}`)
    continue
  }

  const link = messageLink(chat, msg)
  const openUser = sender.username
    ? `https://t.me/${sender.username}`
    : `tg://user?id=${sender.id}`

  const snippet = msg.text.length > 400 ? msg.text.slice(0, 400) + '…' : msg.text
  const alert =
    `🎯 <b>Recruiter lead</b>\n` +
    `<b>Group:</b> ${escapeHtml(chat.title || '(unnamed)')}\n` +
    `<b>From:</b> ${escapeHtml(sender.name)}` +
    (sender.username ? ` (@${sender.username})` : ` [id ${sender.id}]`) +
    `\n` +
    `<b>Matched:</b> ${matched.join(', ')}\n\n` +
    `<i>${escapeHtml(snippet)}</i>\n\n` +
    (link ? `<a href="${link}">Open message</a> · ` : '') +
    `<a href="${openUser}">DM sender</a>`

  if (!DRY) {
    const sent = await M('sendMessage', {
      chat_id: KEIT_ID,
      text: alert,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    })
    if (sent.ok) dmsSent++
    else dmsFailed++

    await sb('cs_recruit_lead', {
      method: 'POST',
      body: JSON.stringify({
        chat_id: chat.id,
        chat_title: chat.title || null,
        chat_username: chat.username || null,
        message_id: msg.message_id,
        from_user_id: sender.id,
        from_username: sender.username,
        from_name: sender.name,
        message_text: msg.text,
        matched: matched.join(','),
        posted_at: new Date((msg.date || 0) * 1000).toISOString(),
      }),
      headers: { Prefer: 'return=minimal,resolution=ignore-duplicates' },
    }).catch(e => console.warn('lead insert:', e.message))
  }
  leads++
  console.log(`  ✓ lead · ${chat.title} · ${sender.name} · ${matched[0]}`)
}

if (!DRY && maxId >= offset) {
  await sb('cs_recruit_bot_state?id=eq.1', {
    method: 'PATCH',
    body: JSON.stringify({ last_update_id: maxId, updated_at: new Date().toISOString() }),
  })
}

console.log(`done · leads=${leads} · dms=${dmsSent}/${dmsSent + dmsFailed} · newOffset=${maxId}`)

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}
