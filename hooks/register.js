// Meme Factory: Claude (or you, via /meme) asks for a meme, drafts cook in a side
// panel without interrupting the session, you chat to refine and approve it, and the
// mod posts it to Slack itself (or hands other destinations to Claude's connectors).
import {
  CHAT_SYSTEM,
  GALLERY_EVENTS,
  JEV_URL,
  JUDGE_SYSTEM,
  SIGNATURE,
  WRITER_SYSTEM,
  applyScores,
  chatPrompt,
  draftsFromWriter,
  firstSlackLink,
  galleryState,
  pickerTemplates,
  hash,
  imageCells,
  isMemePost,
  memePath,
  MEMEGEN,
  configureMemegen,
  downloadParams,
  memegenOrigin,
  FACTORY_SERVER,
  FACTORY_CLIENT_KEY,
  serverCandidates,
  cardsPrompt,
  parseCards,
  addTemplates,
  removeTemplates,
  TEMPLATE_BY_ID,
  MAX_FULL_CATALOG,
  shortlistFor,
  hydePrompt,
  hydeQuery,
  rerankPrompt,
  catalogSystem,
  catalogPrompt,
  mergeShortlist,
  rankTemplates,
  parseJson,
  jevJudgeBody,
  jevJudgeResult,
  jevPickBody,
  jevPickResult,
  judgePrompt,
  parseChatAction,
  parseSlackChannels,
  parseUploadTicket,
  pngSize,
  POSTER_SYSTEM,
  ownHandback,
  posterOutcome,
  posterHooks,
  posterPrompt,
  cleanDescription,
  describedIn,
  slackMessage,
  DESCRIPTION_MAX,
  postingConnectors,
  resolveDestination,
  resultText,
  shortName,
  templatesNamed,
  quotedText,
  keepShort,
  sizedUrl,
  makeDraft,
  REVIEW_SYSTEM,
  readCacheHook,
  reviewPrompt,
  parseReview,
  applyReview,
  DRAFTS,
  keepNamed,
  svgForJpeg,
  topDrafts,
  writerPrompt,
} from './lib.js'
import { TEMPLATES } from './templates.js'

const PANE = 'meme-factory'
const TOOL = 'mcp__meme-factory__make_meme'
const IMAGE_COLUMNS = 56
const SVG_LIMIT = 120000
const HISTORY_LIMIT = 50
// Chat lines the docked panel shows; inline shows only the factory's last reply.
const CHAT_LINES = 4
const MAX_FAVORITES = 20
const STAGES = [
  ['write', 'Write'],
  ['judge', 'Judge'],
  ['render', 'Render'],
]

// The current job. Module state: it resets when the module reloads during development.
let job = freshJob()
let seq = 0
// True while the panel Claude opened waits undrawn (a narrow terminal): the band above the prompt draws it.
let inBand = false
// The poster agent posting right now ({ agentId }), and its two files: `-path` (the meme it may
// post) and `-posted` (its post, once one went through), named for this session.
let poster = null
let posterFiles = ''
// Whether Claude Code runs hooks in a POSIX shell, as the poster's are written: always on macOS and
// Linux, and on Windows only with Git Bash (without it, hooks run in PowerShell and these fail).
let hookShell = true
// The helpers this mod started (picture checks, posters): their hand-backs never reach the conversation.
const ownAgents = new Set()
// Pictures per draft id: { png, size } for the terminal Image and uploads, { svg } for Desktop.
const art = new Map()
// What the session can post to: { slack: { prefix, canUpload } | null, channels, others }.
// Why Slack's channels didn't load, for the panel and the debug tool ('' when fine).
let slackProblem = ''
// Recent connector and posting steps, for the debug tool (always kept, a few dozen lines).
const recentLines = []
let connectors = { slack: null, channels: [], others: [] }
let cacheDir = ''
// Whether this terminal draws Image pixels (kitty graphics with placeholders). Elsewhere an
// Image still takes its whole box to print its alt text, so we draw a one-line note instead.
let inlineImages = false
// The sticker wordmark (assets/wordmark.png) as an SVG, for surfaces that draw images.
let wordmark = ''
// Picture checks in flight: the helper agent's id, and what to do with its answer.
const checks = new Map()
// MEME_FACTORY_DEBUG=1 keeps a log of the drafting pipeline in ~/.cache/meme-factory/debug.json.
let debugOn = false
// MEME_FACTORY_CHECK_PICTURES=1 turns the picture check on, as the Settings switch does.
let checkByEnv = false
const debugLines = []
function debug($, step, data = {}) {
  if (!debugOn) return
  debugLines.push({ at: Date.now(), step, ...data })
  $.fs.write(`${cacheDir}/debug.json`, JSON.stringify(debugLines.slice(-200), null, 1)).catch(() => {})
}
// The browser gallery: a local server the mod spawns on demand, { token, port, ready }.
let gallery = null
// The memes this session approved, by memePath: ask-before-posting still knows one after a
// new meme replaces it in the panel.
const approvedPaths = new Set()
// Every meme on screen or approved, as ask-before-posting matches them.
function memePaths() {
  return [...approvedPaths, ...(job.drafts ?? []).map((d) => memePath(d.url))]
}
let settings = { askBeforePost: true, signature: true, defaultDescription: '', quality: 'best', checkPictures: true, favorites: [] }

function freshJob() {
  return {
    status: 'idle',
    // While working: 'write' | 'judge' | 'render'
    stage: '',
    request: '',
    context: '',
    feedback: [],
    drafts: [],
    selected: 0,
    error: '',
    note: '',
    approved: null,
    // "More like this": the one template every draft uses, until a different format.
    lock: null,
    // The person's own words, used verbatim.
    exact: [],
    // A template picked in the gallery before there was a request: the next meme uses it.
    pending: null,
    // The picture check: { state: 'running' | 'done' | 'skipped', fixed }
    check: null,
    // Posting the approved meme: { stage: 'pick' | 'confirm' | 'posting' | 'done' | 'error', choice, target, description, link, error }
    post: null,
    // The person's own words to post with the meme. Empty: Settings' default description, if any.
    description: '',
    posted: [],
    chat: [],
  }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    // Windows sets USERPROFILE and often no HOME. Forward slashes work for every file call there,
    // and the posting helper's shell hooks can name the path.
    const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
    cacheDir = `${(home || '/tmp').replaceAll('\\', '/')}/.cache/meme-factory`
    posterFiles = `${cacheDir}/poster-${String(await $.session.id().catch(() => 'session')).replace(/[^\w-]/g, '')}`
    hookShell = (await $.env.get('OS')) !== 'Windows_NT' || (await findGitBash($))
    inlineImages = await detectInlineImages($)
    wordmark = await loadWordmark($)
    debugOn = (await $.env.get('MEME_FACTORY_DEBUG')) === '1'
    checkByEnv = (await $.env.get('MEME_FACTORY_CHECK_PICTURES')) === '1'
    settings = cleanSettings(await $.store.get('settings'))
    await $.tool.register({
      name: 'meme_factory_debug',
      description:
        "Meme Factory troubleshooting, for when the user reports the panel misbehaving (no Slack channels, posts failing). Actions: 'status' (connectors, Slack channels and the last problem, posting state, recent debug log), 'refresh' (look up connectors and Slack channels again), 'upload_check' (test Slack's upload steps without sharing anything), and for testing the panel 'approve' (approve the selected draft) and 'pick' (choose a channel by name). Nothing here posts: only the person's Post it does.",
      inputSchema: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['status', 'refresh', 'upload_check', 'approve', 'pick'] }, channel: { type: 'string', description: "For 'pick': the channel name, like social" } },
      },
      isDeferred: true,
    })
    // Development: a note left in the cache folder is handed to Claude once after a reload, so a
    // test can continue on its own. The note is emptied first, so this can't repeat ($.fs can't
    // delete, and Windows has no rm to run).
    // Per session: other sessions running the same mod (another terminal) never take it.
    const note = `${cacheDir}/.reload-note-${await $.session.id().catch(() => 'none')}`
    const noted = (await $.fs.exists(note)) ? String(await $.fs.read(note)).slice(0, 2000) : ''
    if (noted.trim()) {
      await $.fs.write(note, '')
      $.prompt.submit({ text: `[Meme Factory reloaded] ${noted}` }).catch(() => {})
    }
    // The Meme Factory's own memegen server by default (its 1,400 templates, a "Meme Factory"
    // watermark without a key); MEMEGEN_URL picks another, such as https://api.memegen.link.
    const chosenServer = await $.env.get('MEMEGEN_URL')
    usingFactoryServer = !chosenServer
    configureMemegen({
      url: chosenServer || FACTORY_SERVER,
      key: await $.env.get('MEMEGEN_API_KEY'),
      watermark: await $.env.get('MEMEGEN_WATERMARK'),
    })
    // After configureMemegen, so your server's templates are looked up too.
    templatesReady = moreTemplates($).catch((err) => dlog($, `more templates: ${err?.message ?? err}`))
    await $.tool.register({
      name: 'make_meme',
      description:
        'Make a meme with the Meme Factory. Use it whenever the user asks for a meme. It returns immediately: drafts appear in a side panel where the user reviews them, chats to refine them, approves one, and posts it from the panel, so do not wait for it or ask the user to describe the result. For destinations the panel cannot post to itself, you will get a separate message asking you to post it through their connectors.',
      inputSchema: {
        type: 'object',
        properties: {
          request: { type: 'string', description: "What the meme should be about, in the user's words plus any angle they asked for" },
          context: { type: 'string', description: 'Optional: relevant context from the current work (the bug, the PR, the meeting) that makes the joke land' },
        },
        required: ['request'],
      },
      isDeferred: false,
    })
    // The picture check: a helper agent that looks at the rendered memes (the mod's own model
    // calls can't see images). Hidden from Claude; only this mod spawns it.
    await $.agent
      .register({
        name: 'picture-check',
        description: 'Meme Factory only: checks rendered meme pictures for caption text that is too small or covers a face.',
        prompt: REVIEW_SYSTEM,
        tools: ['Read'],
        model: 'sonnet',
        maxTurns: 8,
        hooks: readCacheHook(cacheDir),
      })
      .catch(() => {})
    // The poster: posts an approved meme where the mod can't post itself, with your connectors, in
    // the background. Hidden from Claude; only this mod spawns it, after you confirm in the panel.
    await $.agent
      .register({
        name: 'poster',
        description: 'Meme Factory only: posts a meme the person approved and confirmed in the panel.',
        prompt: POSTER_SYSTEM,
        model: 'sonnet',
        maxTurns: 10,
        omitClaudeMd: true,
        hooks: hookShell ? posterHooks(posterFiles) : undefined,
      })
      .catch(() => {})
    // Register commands last: a taken name throws and skips the rest of the hook.
    await $.command.register({
      name: 'meme',
      description: 'Open the Meme Factory panel, start a meme (/meme <what it is about>), close it (/meme close), or open /meme gallery or /meme settings in your browser',
      argumentHint: '[what the meme is about | close | gallery | settings]',
      immediate: true,
    })
    return next(e)
  })

  // Claude asks for a meme: start cooking in the background and answer right away.
  on('tool.call', { tool: TOOL }, async ($, e) => {
    const request = String(e.request ?? '').trim()
    if (!request) return { result: 'Give make_meme a request describing the meme.' }
    startJob($, request, String(e.context ?? ''))
    // Claude's call opens the pane unasked, which the engine holds back below 144 columns.
    inBand = !(await openPane($, false))
    if (inBand) changed($)
    const terminal = (await $.session.surfaces().catch(() => [])).includes('terminal')
    return {
      result:
        'The Meme Factory is drafting this meme in a side panel. The user will review, refine, approve and post it there. Carry on with anything else; do not wait.' +
        (terminal ? ' In the terminal the panel may sit just above the prompt instead; tell the user that /meme moves the keyboard into it and Esc comes back.' : ''),
    }
  }).catch(($, e, next) => ({ result: `The Meme Factory couldn't start: ${next.error?.message ?? 'unknown error'}` }))

  // Ask before posting, for posts Claude makes: hold any connector call that carries a meme
  // link until the person says so. $.ui.ask reaches them in every permission mode. The mod's
  // own posts are confirmed in the panel: its Slack calls go straight to the server, and its
  // poster's calls never reach a mod's hooks (the poster's own hooks hold it to its job).
  on('tool.call', async ($, e, next) => {
    if (!settings.askBeforePost || next.origin?.plugin === $.plugin.name || !isMemePost(e, memePaths())) return next(e)
    const tool = String(e.tool).split('__').pop()
    let answer = ''
    try {
      answer = await $.ui.ask(`Meme Factory: let Claude post this meme with ${tool}?`, ['Post it', "Don't post"])
    } catch {
      return { deny: 'The user did not approve posting this meme (no answer).' }
    }
    if (answer !== 'Post it') return { deny: `The user declined posting this meme${answer && answer !== "Don't post" ? `: ${answer}` : ''}.` }
    return next(e)
  }).catch(() => ({ deny: "The Meme Factory couldn't ask the user about this post, so it was held." }))

  // The fallback in slackCall: the mod's own Slack calls through the listed tool. Approve the channel
  // list and the upload ticket, and the share only while a post the person confirmed is running.
  // (Calls made from a gallery event may not pass through here; the permission rule covers those.)
  on('tool.check', async ($, e, next) => {
    if (next.origin?.plugin !== $.plugin.name) return next(e)
    const tool = String(e.tool)
    const read = /__slack_(list_user_channels|get_file_upload_url)$/.test(tool)
    const share = /__slack_complete_file_upload$/.test(tool) && job.post?.stage === 'posting'
    if (read || share) return { decision: 'allow', reason: 'Meme Factory: its own Slack call (channel list, or the upload you confirmed)' }
    return next(e)
  })

  on('tool.call', { tool: 'mcp__meme-factory__meme_factory_debug' }, async ($, e) => {
    const action = String(e.action ?? 'status')
    if (action === 'refresh') await Promise.all([refreshConnectors($, true), moreTemplates($, true).catch((err) => dlog($, `more templates: ${err?.message ?? err}`))])
    let upload = undefined
    if (action === 'upload_check') upload = await uploadCheck($)
    if (action === 'approve' && job.status === 'review') await approve($, job.selected)
    if (action === 'pick' && job.status === 'approved') {
      const name = String(e.channel ?? '').replace(/^#/, '').toLowerCase()
      const c = connectors.channels.find((x) => x.name.toLowerCase() === name)
      if (c) setChoice($, { kind: 'slack', id: c.id, name: c.name })
    }
    return { result: JSON.stringify(await debugStatus($, upload), null, 1) }
  })

  // You ask for a meme, or just open the panel.
  on('command.run', { command: 'meme' }, async ($, e) => {
    const request = String(e.args ?? '').trim()
    if (request === 'gallery' || request === 'settings') {
      await openGallery($, request === 'settings' ? 'settings' : 'drafts')
      return { text: 'Opened the Meme Factory gallery in your browser.' }
    }
    if (request === 'close') {
      await closePanel($)
      return {}
    }
    if (request) startJob($, request, '')
    await openByYou($)
    return {}
  })

  on('agent.offer', { agent: 'meme-factory:picture-check' }, () => ({ isOffered: false }))
  on('agent.offer', { agent: 'meme-factory:poster' }, () => ({ isOffered: false }))

  // A click on a button presses it but leaves the keyboard where it was, so after typing in Say the
  // next hotkey still types into Say. After each press the focus moves to the button pressed, or to
  // the header when the press redrew the panel without it; Talk's own job is to move it into Say.
  // Open and Close take their site off the screen, so there is nothing left in it to focus.
  on('ui.press', async ($, e, next) => {
    const r = await next(e)
    if (e.plugin === $.plugin.name && !['open-pane', 'close'].includes(e.element)) void keepKeyboard($, e).catch(() => {})
    return r
  })

  // The mod's helpers answer the mod (their turn's end, below). Claude Code also hands their report
  // back to the conversation; that hand-back is dropped, so they never interrupt your work with Claude.
  on('prompt.submit', async ($, e, next) => {
    const id = ownHandback(e, ownAgents)
    if (!id) return next(e)
    ownAgents.delete(id)
    return { drop: 'Meme Factory: its own helper finished; the panel has the answer' }
  })

  // A picture check's answer arrives as its turn's end.
  on('turn.complete', async ($, e, next) => {
    const done = e.agentId && checks.get(e.agentId)
    if (done) {
      checks.delete(e.agentId)
      done(String(e.answer ?? ''))
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    return drawPane($, e)
  })

  // The panel's narrow strip, above the prompt, while the pane Claude opened waits undrawn.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!inBand || job.status === 'idle' || e.props?.hasSurvey) return next(e)
    if ((await $.ui.panes()).some((p) => p.id === PANE && p.isPlaced)) return next(e)
    return drawPane($, { ...e, props: { ...e.props, placement: 'inline' } })
  })
}

// Mirrors Claude Code's own check: it draws images in kitty and Ghostty (and Ghostty-based
// cmux), never inside tmux or screen, unless CLAUDE_CODE_FORCE_TERMINAL_IMAGES=1.
async function detectInlineImages($) {
  if ((await $.env.get('CLAUDE_CODE_FORCE_TERMINAL_IMAGES')) === '1') return true
  if ((await $.env.get('TMUX')) || (await $.env.get('STY'))) return false
  if (await $.env.get('KITTY_WINDOW_ID')) return true
  const term = `${(await $.env.get('TERM_PROGRAM')) ?? ''} ${(await $.env.get('TERM')) ?? ''}`.toLowerCase()
  return /ghostty|kitty|cmux/.test(term)
}

// ---------- The factory line ----------

// Every job change redraws the panel and refreshes the browser gallery, if it's open.
function changed($) {
  $.ui.invalidate('ui.render')
  syncGallery($)
}

// A new meme starts a new chat: `chat` is what it opens with (the exchange that asked for it, when
// that was the chat box).
function startJob($, request, context, chat = []) {
  const id = ++seq
  // A meme picked in the gallery beforehand: all three drafts use it.
  const lock = job.pending && TEMPLATE_IDS.has(job.pending) ? job.pending : null
  job = { ...freshJob(), status: 'working', stage: 'write', request, context, note: 'Writing captions…', chat, lock }
  changed($)
  $.clock.after(0, () => cook($, id, null))
}

// fresh: the person asked for different pictures, so the drafts leave the templates shown so far,
// except the ones they asked to keep. Whether they did is the chat model's call, never a word list.
function remix($, feedback, { fresh = false, keep = [] } = {}) {
  if (!job.request) return
  const id = ++seq
  const previous = job.drafts[job.selected] ?? null
  if (feedback) job = { ...job, feedback: [...job.feedback, feedback] }
  job = { ...job, status: 'working', stage: 'write', note: feedback ? 'Reworking with your notes…' : 'Remixing…', error: '', approved: null, post: null }
  changed($)
  // Every template shown for this request, so "different pictures" twice doesn't circle back.
  if (fresh) job = { ...job, seen: [...new Set([...(job.seen ?? []), ...job.drafts.map((d) => d.template_id)])].filter((t) => !keep.includes(t)) }
  $.clock.after(0, () => cook($, id, previous, feedback, fresh, keep))
}

// "More like this": three fresh drafts on one template (the shown draft's, or one named).
function variations($, templateId = job.drafts[job.selected]?.template_id) {
  if (!job.request || !templateId || job.post?.stage === 'posting') return
  job = { ...job, lock: templateId }
  remix($, '')
  job = { ...job, note: 'Writing variations…' }
  changed($)
}

// Sets a draft's caption to exactly these words: nothing is rewritten.
async function editDraft($, index, lines) {
  const d = job.drafts[index]
  if (!d || job.status !== 'review' || !Array.isArray(lines)) return
  const next = makeDraft(d.template_id, lines.map((l) => String(l ?? '').slice(0, 120)), d.score)
  if (!next) return
  const id = seq
  await renderArt($, [next])
  if (id !== seq || job.status !== 'review') return
  job = { ...job, drafts: job.drafts.map((x, i) => (i === index ? next : x)), selected: index }
  changed($)
}

async function cook($, id, previous, latest = '', fresh = false, keep = []) {
  try {
    await Promise.race([templatesReady, new Promise((resolve) => $.clock.after(5000, resolve))])
    const jevKey = await $.env.get('TYPESAFE_API_KEY')
    const newFormat = !previous || fresh
    const avoid = previous && newFormat ? (job.seen ?? []) : []
    // Words in quotes are the person's own: they stay, unchanged, until new quotes replace them.
    const quoted = quotedText(latest || (previous ? '' : job.request))
    if (quoted.length) job = { ...job, exact: quoted }
    const exact = job.exact ?? []
    // A template named in the request or the latest note ("use kombucha girl") always gets drafted.
    const named = [...new Set([...keep, ...templatesNamed(latest || (previous ? '' : `${job.request} ${job.context}`))])].slice(0, 3)
    // "More like this" holds one template until a different format or another meme is asked for.
    if (fresh || (latest && newFormat) || (named.length && !named.includes(job.lock))) job = { ...job, lock: null }
    const lock = job.lock
    let templateIds = lock ? [lock] : newFormat ? null : [...new Set([previous.template_id, ...job.drafts.map((d) => d.template_id)])].slice(0, 3)
    if (!lock && named.length && previous && !fresh) templateIds = [...new Set([...named, ...(templateIds ?? job.drafts.map((d) => d.template_id))])].slice(0, 3)
    else if (!lock && named.length) templateIds = null
    // A big catalog: the writer sees a shortlist for this joke instead of every template.
    const shortlist = !templateIds && TEMPLATE_BY_ID.size > MAX_FULL_CATALOG ? await searchShortlist($, job) : null
    if (!templateIds && !named.length && jevKey) templateIds = await jevPick($, jevKey, job.request, shortlist)

    const written = await complete(
      $,
      WRITER_SYSTEM,
      writerPrompt({ request: job.request, context: job.context, feedback: job.feedback, previous, templateIds, mustUse: templateIds ? [] : named, exact, variations: Boolean(lock), shortlist, avoid: avoid.filter((t) => !named.includes(t)) }),
      2000,
    )
    if (id !== seq) return
    let drafts = draftsFromWriter(written)
    // One-liners only, but a meme the person named always survives, and so does the locked one.
    drafts = keepShort(drafts, exact, [...named, ...(lock ? [lock] : [])])

    job = { ...job, stage: 'judge', note: 'Judging…' }
    changed($)
    // Shown in a shuffled order, so a candidate's position doesn't sway its score.
    const order = drafts.map((_, i) => i).sort(() => Math.random() - 0.5)
    drafts = jevKey
      ? await jevJudge($, jevKey, job.request, drafts)
      : applyScores(drafts, await complete($, JUDGE_SYSTEM, judgePrompt(job.request, drafts, { exact, named, order }), 900, 'judge').catch(() => ''))
    if (id !== seq) return

    debug($, 'drafts', { kept: drafts.map((d) => `${d.score ?? '-'} ${d.template_id}: ${d.lines.join(' / ')}`) })
    const best = lock ? topDrafts(drafts, DRAFTS, { distinct: false }) : keepNamed(topDrafts(drafts), drafts, named)
    job = { ...job, stage: 'render', note: 'Rendering…' }
    changed($)
    await renderArt($, best)
    if (id !== seq) return
    job = { ...job, status: 'review', stage: '', drafts: best, selected: 0, note: '', approved: null, post: null, check: null }
    changed($)
    // The drafts are on screen; the picture check runs behind them and swaps in fixes.
    if (settings.checkPictures || checkByEnv) checkPictures($, id, exact).catch(() => {})
  } catch (err) {
    if (id !== seq) return
    job = { ...job, status: 'error', stage: '', error: err?.message ?? String(err), note: '' }
    changed($)
  }
}

// Asks the picture-check agent to look at the drafts on screen, then swaps in any fixes:
// a shorter box, or the text moved above the picture. Never blocks the panel.
async function checkPictures($, id, exact) {
  const items = job.drafts
    .map((d, i) => ({ i, path: art.get(d.id)?.png, lines: d.lines, template: d.template_name }))
    .filter((x) => x.path && art.get(job.drafts[x.i].id)?.size)
  if (!items.length) return
  job = { ...job, check: { state: 'running' } }
  changed($)
  let answer = ''
  try {
    // The helper reads the rendered pictures from the mod's cache; Claude Code's own permission
    // rules decide that read (see README: one allow rule for ~/.cache/meme-factory).
    const spawned = await $.agent.spawn({ subagentType: 'meme-factory:picture-check', prompt: reviewPrompt(items), description: 'Checking meme pictures', cwd: cacheDir })
    debug($, 'check spawned', { agentId: spawned?.agentId ?? null, deny: spawned?.deny ?? null, pictures: items.length })
    if (!spawned?.agentId) throw new Error(spawned?.deny ?? 'no agent')
    ownAgents.add(spawned.agentId)
    answer = await Promise.race([
      new Promise((resolve) => checks.set(spawned.agentId, resolve)),
      $.clock.sleep(120000).then(() => {
        checks.delete(spawned.agentId)
        return ''
      }),
    ])
  } catch {
    answer = ''
  }
  debug($, 'check answered', { chars: answer.length, answer: answer.slice(0, 600) })
  if (id !== seq || job.status !== 'review') return
  const fixes = parseReview(answer)
  const updated = []
  for (const [i, problems] of fixes) {
    const d = job.drafts[i]
    const next = d && applyReview(d, problems, exact)
    if (next) updated.push([i, next])
  }
  if (updated.length) await renderArt($, updated.map(([, d]) => d))
  if (id !== seq || job.status !== 'review') return
  const drafts = [...job.drafts]
  for (const [i, d] of updated) drafts[i] = d
  const fixed = updated.reduce((n, [, d]) => n + d.fixed, 0)
  // No verdicts at all usually means the helper couldn't read the pictures.
  const blocked = Boolean(answer) && !/"checks"\s*:/.test(answer)
  job = { ...job, drafts, check: { state: blocked ? 'blocked' : answer ? 'done' : 'skipped', fixed } }
  changed($)
}

// $.model.complete resolves to the text on older builds and to { isAnswered, text } on newer ones.
// Which model does each job. "best" (the default) has Opus write, since drafts cook in the
// background and the writing is what makes them funny; "fast" uses Sonnet throughout.
// MEME_FACTORY_WRITER_MODEL / _JUDGE_MODEL / _CHAT_MODEL, or MEME_FACTORY_MODEL for all three,
// override either preset. Every call runs on the session's own credentials.
const MODELS = {
  best: { writer: 'opus', judge: 'sonnet', chat: 'sonnet', search: 'haiku' },
  fast: { writer: 'sonnet', judge: 'sonnet', chat: 'sonnet', search: 'haiku' },
}

async function complete($, system, prompt, maxTokens, role = 'writer') {
  // Each name is spelled out, so the environment variables the mod reads can be listed.
  const byRole = {
    writer: await $.env.get('MEME_FACTORY_WRITER_MODEL'),
    judge: await $.env.get('MEME_FACTORY_JUDGE_MODEL'),
    chat: await $.env.get('MEME_FACTORY_CHAT_MODEL'),
  }
  const model = byRole[role] || (await $.env.get('MEME_FACTORY_MODEL')) || (MODELS[settings.quality] ?? MODELS.best)[role]
  const started = Date.now()
  const reply = await $.model.complete({ model, system, prompt, maxTokens })
  debug($, 'model', { role, model, ms: Date.now() - started, answered: typeof reply === 'string' || Boolean(reply?.isAnswered) })
  if (typeof reply === 'string') return reply
  if (reply?.isAnswered) return reply.text
  throw new Error(`The model didn't answer${reply?.reason ? `: ${reply.reason}` : ''}`)
}

// More templates than the built-in catalog: the memegen server's (the Meme Factory's, or your own
// through MEMEGEN_URL). Every template it has that memegen.link doesn't is read each session, with
// the card it serves (card.json) when it has one. A template without a card gets one from the
// model, once, kept in the store; a meme the model didn't know is asked about again after a month.
// Nothing is added from anywhere else: every template is one somebody looked at first.
const MORE_EVERY = 24 * 60 * 60 * 1000
const RETRY_SKIPPED = 30 * MORE_EVERY
const CARDS_VERSION = 2
let usingFactoryServer = false
// The server's templates, loading at session start: a meme asked for right away waits for them (briefly).
let templatesReady = Promise.resolve()
let moreSummary = { served: 0, cards: 0, skipped: 0, checked: null }

async function serverTemplates($) {
  if (memegenOrigin() === 'https://api.memegen.link') return []
  const get = (url) =>
    $.http.fetch(url, { headers: { 'X-Meme-Factory': FACTORY_CLIENT_KEY } }).catch((err) => ({ ok: false, status: String(err?.message ?? err).slice(0, 160) }))
  // A server that sleeps when idle (Railway) can take longer than a fetch allows to wake: ask twice.
  const list = async () => {
    const first = await get(`${memegenOrigin()}/templates/`)
    return first.ok ? first : get(`${memegenOrigin()}/templates/`)
  }
  const [res, upstream] = await Promise.all([list(), get('https://api.memegen.link/templates/')])
  if (!res?.ok || !upstream?.ok) {
    dlog($, `more templates: couldn't list templates (${memegenOrigin()}: ${res?.status}; memegen.link: ${upstream?.status})`)
    // The Meme Factory server is down: draw on memegen.link instead, with the built-in templates.
    if (usingFactoryServer && !res?.ok) {
      configureMemegen({ url: 'https://api.memegen.link', key: MEMEGEN.key, watermark: MEMEGEN.watermark })
      dlog($, 'more templates: the Meme Factory server is unreachable; using memegen.link for now')
    }
    return []
  }
  return serverCandidates(JSON.parse(res.text), undefined, JSON.parse(upstream.text)).map((t) => ({ ...t, origin: memegenOrigin() }))
}

async function moreTemplates($, force = false) {
  // A new CARDS version rewrites every card (when the prompt that writes them improves).
  const stored = (await $.store.get('moreTemplates')) ?? {}
  const kept = stored.version === CARDS_VERSION ? stored : {}
  // Cards kept by versions that also read Imgflip's daily list are dropped: nobody screened those.
  const cards = (Array.isArray(kept.cards) ? kept.cards : []).filter((t) => t.source !== 'imgflip')
  const now = Date.now()
  const skipped = Object.fromEntries(Object.entries(kept.skipped && !Array.isArray(kept.skipped) ? kept.skipped : {}).filter(([, at]) => now - at < RETRY_SKIPPED))
  const usable = (t) => t.origin === memegenOrigin()

  const server = await serverTemplates($)
  const ready = server.filter((t) => t.core)
  // A template the server no longer has (one taken out of the catalog) goes from here too.
  const gone = (Array.isArray(kept.cards) ? kept.cards : []).filter((t) => t.source === 'imgflip' || (server.length && usable(t) && !server.some((s) => s.id === t.id)))
  removeTemplates(gone.map((t) => t.id))
  const served = addTemplates(ready)
  addTemplates(cards.filter(usable).filter((t) => !gone.includes(t)))

  const due = force || !kept.checked || now - kept.checked >= MORE_EVERY || kept.origin !== memegenOrigin()
  const fresh = server.filter((t) => !t.core)
  const ask = fresh.filter((t) => !skipped[t.id] && !cards.some((c) => c.id === t.id)).slice(0, 60)
  // Fifteen at a time, so a long answer isn't cut off mid-card.
  const made = []
  for (let i = 0; i < ask.length; i += 15) {
    const batch = ask.slice(i, i + 15)
    try {
      const got = parseCards(await complete($, 'You know how every popular meme template is used. Reply with JSON only.', cardsPrompt(batch), 6000, 'judge'), batch)
      made.push(...got)
      for (const t of batch) if (!got.some((m) => m.id === t.id)) skipped[t.id] = now
    } catch (err) {
      dlog($, `more templates: cards failed (${err?.message ?? err})`)
    }
  }
  const all = [...cards, ...made]
  if (due || made.length) await $.store.set('moreTemplates', { version: CARDS_VERSION, checked: due ? now : kept.checked, origin: memegenOrigin(), cards: all, skipped })
  const added = addTemplates(made.filter(usable))
  moreSummary = { served: ready.length, cards: all.length, skipped: Object.keys(skipped).length, checked: due ? now : kept.checked ?? null }
  dlog($, `more templates: ${served} from your server, ${ask.length} asked, ${made.length} new cards, ${added} added (${TEMPLATE_BY_ID.size} in all)`)
  if (added || served) changed($)
}

// Finding the template (bench/ measured these): Haiku writes the ideal template's card (HyDE)
// and, at the same time, names 15 candidates from the whole catalog; then it reranks the search's
// best 200 for that card, with their pictures. The writer chooses from the 40 that come out.
// Any step that fails falls back to the search alone.
async function searchShortlist($, job) {
  const request = `${job.request}${job.context ? ` (${job.context})` : ''}`
  const ask = (system, prompt, tokens) => complete($, system, prompt, tokens, 'search').then(parseJson).catch(() => null)
  const [card, named] = await Promise.all([
    ask('You know every popular meme template. Reply with JSON only.', hydePrompt(job.request, job.context), 400),
    ask(catalogSystem(), catalogPrompt(request), 400),
  ])
  const query = hydeQuery(`${job.request} ${job.context ?? ''}`, card)
  const pool = rankTemplates(query, 200)
  const reranked = await ask('You match jokes to meme templates. Reply with JSON only.', rerankPrompt(request, pool), 600)
  const ids = mergeShortlist({ reranked, named, searched: shortlistFor(query) })
  debug($, 'search', { card: card?.name ?? null, named: named?.ids?.slice?.(0, 5) ?? null, shortlist: ids.slice(0, 12) })
  return ids
}

async function jevPick($, key, request, shortlist = null) {
  try {
    const res = await $.http.fetch(JEV_URL, { method: 'POST', headers: jevHeaders(key), body: jevPickBody(request, shortlist) })
    return res.ok ? jevPickResult(res.text) : null
  } catch {
    return null
  }
}

async function jevJudge($, key, request, drafts) {
  try {
    const res = await $.http.fetch(JEV_URL, { method: 'POST', headers: jevHeaders(key), body: jevJudgeBody(request, drafts) })
    if (res.ok) return jevJudgeResult(res.text, drafts)
  } catch {}
  return applyScores(drafts, await complete($, JUDGE_SYSTEM, judgePrompt(request, drafts), 600, 'judge'))
}

function jevHeaders(key) {
  return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
}

// ---------- Pictures ----------

async function renderArt($, drafts) {
  const surfaces = await $.session.surfaces()
  const wantsDesktop = surfaces.some((s) => s !== 'terminal')
  for (const d of drafts) {
    if (art.get(d.id)?.size) continue
    const entry = {}
    try {
      // The PNG serves the terminal's Image element and the Slack upload.
      Object.assign(entry, await fetchPng($, d))
    } catch {
      // No picture: the panel still shows the caption, and the next render tries again.
    }
    if (wantsDesktop) {
      try {
        entry.svg = await svgOf($, d)
      } catch {}
    }
    if (entry.size || entry.svg) art.set(d.id, entry)
  }
}

// Downloads the meme's PNG. A picture is drawn or uploaded only once it's in `art`, which
// takes it only after curl finished the whole download and the file reads as a PNG, so a
// timed-out or empty download is never used.
async function fetchPng($, d) {
  const png = `${cacheDir}/${d.id}.png`
  await download($, sizedUrl(d, 600, 'png', downloadParams()), png)
  const { base64 } = await $.fs.read(png, { as: 'bytes' })
  const size = pngSize(Uint8Array.fromBase64(base64.slice(0, 64)))
  return { png, size }
}

// With MEMEGEN_API_KEY, curl reads the key header from stdin (-H @-), so it never shows
// in a URL or in the process list. curl makes the cache folder (--create-dirs): there's no
// mkdir to run on Windows. Windows 10 and 11 ship curl.
async function download($, url, path) {
  const keyed = Boolean(MEMEGEN.key)
  const argv = ['curl', '-sfL', '--max-time', '20', '--create-dirs', ...(keyed ? ['-H', '@-'] : []), '-o', path, url]
  const r = await $.process.run(argv, { timeoutMs: 25000, ...(keyed ? { stdin: `X-API-KEY: ${MEMEGEN.key}\n` } : {}) })
  if (r.exitCode !== 0) throw new Error(`download failed (${r.exitCode})`)
}

// Desktop draws an Svg as an image, so a JPEG embedded as a data URI shows the meme.
async function svgOf($, d) {
  for (const width of [360, 300]) {
    const jpg = `${cacheDir}/${d.id}-${width}.jpg`
    await download($, sizedUrl(d, width, 'jpg', downloadParams()), jpg)
    const { base64 } = await $.fs.read(jpg, { as: 'bytes' })
    if (base64.length <= SVG_LIMIT) return svgForJpeg(base64, d.lines.filter(Boolean).join(' / '))
  }
  return null
}

// Claude Code on Windows runs hooks in Git Bash when it finds it: where CLAUDE_CODE_GIT_BASH_PATH
// says, or bin/bash.exe in the Git for Windows that git runs from. This looks in the same places.
async function findGitBash($) {
  const named = await $.env.get('CLAUDE_CODE_GIT_BASH_PATH')
  if (named) return $.fs.exists(named).catch(() => false)
  try {
    // C:/Program Files/Git/mingw64/libexec/git-core: Git's own folder is three up.
    const r = await $.process.run(['git', '--exec-path'], { timeoutMs: 5000 })
    const root = r.stdout.trim().replaceAll('\\', '/').split('/').slice(0, -3).join('/')
    return r.exitCode === 0 && Boolean(root) && (await $.fs.exists(`${root}/bin/bash.exe`))
  } catch {
    return false
  }
}

// macOS, Linux, then Windows: rundll32 hands the URL to the default browser, with no shell
// to read the & in it.
const OPENERS = [['open'], ['xdg-open'], ['rundll32', 'url.dll,FileProtocolHandler']]

async function openInBrowser($, url) {
  for (const opener of OPENERS) {
    try {
      const r = await $.process.run([...opener, url])
      if (r.exitCode === 0) return true
    } catch {}
  }
  return false
}

// ---------- Approve and post ----------

async function approve($, index = job.selected) {
  const draft = job.drafts[index]
  if (!draft || job.status !== 'review') return
  approvedPaths.add(memePath(draft.url))
  job = { ...job, status: 'approved', selected: index, approved: draft, post: { stage: 'pick' } }
  changed($)
  await refreshConnectors($)
  const stored = await $.store.get('history')
  const history = Array.isArray(stored) ? stored : []
  const entry = { url: draft.url, template: draft.template_name, lines: draft.lines, request: job.request, at: await $.clock.now() }
  await $.store.set('history', [entry, ...history].slice(0, HISTORY_LIMIT))
}

// Which connectors can post, and the Slack channels the person is in.
async function refreshConnectors($, force = false) {
  try {
    const found = postingConnectors(await $.tool.list())
    let slack = found.slack
    let channels = connectors.channels
    dlog($, `connectors: slack ${slack ? (slack.prefix ?? slack.server) : 'not listed'}; others ${found.others.join(', ') || 'none'}`)
    if (slack && (force || !connectors.slack || !channels.length)) {
      try {
        channels = parseSlackChannels(resultText(await slackCall($, slack, 'slack_list_user_channels', { exclude_archived: true, limit: 200 })))
        slackProblem = channels.length ? '' : 'Slack answered with no channels'
      } catch (err) {
        channels = []
        slackProblem = err?.message ?? String(err)
        dlog($, `slack channels failed: ${slackProblem}`)
      }
    }
    // The desktop app can leave on-demand connector tools out of the tool list, so when Slack
    // isn't listed, ask the Slack connector for channels by its server name.
    if (!slack) ({ slack, channels } = await findSlackByName($))
    connectors = { slack, channels: slack ? channels : [], others: found.others }
  } catch {
    connectors = { slack: null, channels: [], others: [] }
  }
  changed($)
}

const SLACK_SERVERS = ['claude.ai Slack', 'claude_ai_Slack', 'Slack']

async function findSlackByName($) {
  for (const server of SLACK_SERVERS) {
    try {
      const r = await $.mcp.call(server, 'slack_list_user_channels', { exclude_archived: true, limit: 200 })
      if (r?.isError) continue
      return { slack: { server, canUpload: true }, channels: parseSlackChannels(resultText(r)) }
    } catch {}
  }
  return { slack: null, channels: [] }
}

// One Slack call. Straight to the server first: the mod's own call, which Claude Code's docs say no
// permission prompt asks about (the person's Post it is the consent). Some builds (the desktop app's
// 2.1.293) still put it to auto mode's classifier, which refuses a call the conversation didn't ask
// for. Then try the listed tool, which the tool.check hook approves, and if that is refused
// too, say which permission rule lets the mod's Slack calls through.
async function slackCall($, slack, tool, args) {
  let r
  try {
    r = await $.mcp.call(slack.server ?? slack.prefix.slice('mcp__'.length, -'__'.length), tool, args)
  } catch (err) {
    const why = err?.message ?? String(err)
    if (!slack.prefix || !REFUSED.test(why)) throw err
    dlog($, `slack ${tool}: mcp.call refused, trying the tool (${why.slice(0, 120)})`)
    r = await $.tool.call({ tool: `${slack.prefix}${tool}`, ...args })
  }
  if (r?.deny) {
    const why = String(r.deny)
    throw new Error(REFUSED.test(why) ? autoModeHint(slack) : `Claude Code blocked ${tool}: ${why.slice(0, 200)}`)
  }
  if (r?.isError) throw new Error(`Slack answered ${tool} with an error: ${resultText(r).slice(0, 200)}`)
  dlog($, `slack ${tool}: ok`)
  return r
}

const REFUSED = /refused|classifier|denied|not allowed/i

// What to add so auto mode lets the mod's Slack calls through, named as this session lists them.
function autoModeHint(slack) {
  const names = SLACK_TOOLS.map((t) => `"${slack.prefix ?? `mcp__${String(slack.server).replace(/\W+/g, '_')}__`}${t}"`)
  return `Auto mode blocked the mod's Slack call. To allow it, add these to "permissions": { "allow": [...] } in ~/.claude/settings.json: ${names.join(', ')}`
}

const SLACK_TOOLS = ['slack_list_user_channels', 'slack_get_file_upload_url', 'slack_complete_file_upload']

// A connector or posting step: kept for the debug tool, in Claude Code's debug log, and with
// MEME_FACTORY_DEBUG=1 also in the transcript and ~/.cache/meme-factory/debug.json.
function dlog($, line) {
  recentLines.push(`${new Date().toISOString().slice(11, 19)} ${line}`)
  if (recentLines.length > 60) recentLines.shift()
  $.ui.log(`meme-factory: ${line}`, { to: 'debug' })
  if (debugOn) $.ui.log(`Meme Factory debug: ${line}`)
  debug($, 'connectors', { line })
}

// Where to post, from a button, a favorite, or words in the chat box. Every place is confirmed
// here in the panel (unless ask-before-posting is off): a Slack channel the mod uploads to itself,
// or anywhere else, which the mod's poster agent posts to in the background.
function choose($, dest) {
  if (!job.approved) return
  // One post at a time: a second request while uploading would post the meme twice.
  if (job.post?.stage === 'posting') {
    $.ui.toast('Still posting the last one. Try again in a moment.')
    return
  }
  if (!dest) return
  const target = dest.kind === 'claude' ? { kind: 'claude', where: dest.target, name: dest.target } : { kind: 'slack', id: dest.id, name: dest.name }
  // The description is fixed here: what the confirm shows is what's posted.
  job = { ...job, post: { stage: settings.askBeforePost ? 'confirm' : 'posting', target, description: postDescription() } }
  changed($)
  if (!settings.askBeforePost) $.clock.after(0, () => postNow($))
}

// What goes out with the meme: the person's description, or the default from Settings.
function postDescription() {
  return cleanDescription(job.description || settings.defaultDescription)
}

function setDescription($, text) {
  if (!job.approved || job.post?.stage === 'posting') return
  job = { ...job, description: cleanDescription(text) }
  changed($)
}

function confirmPost($) {
  if (job.post?.stage !== 'confirm') return
  job = { ...job, post: { ...job.post, stage: 'posting' } }
  changed($)
  $.clock.after(0, () => postNow($))
}

function postNow($) {
  return job.post?.target?.kind === 'claude' ? postByAgent($) : postToSlack($)
}

// A post's target back as a Post-to choice.
function choiceOf(t) {
  return t.kind === 'claude' ? { kind: 'claude', target: t.where } : { kind: 'slack', id: t.id, name: t.name }
}

// "#social on Slack", or the place in your words.
function targetLabel(t) {
  return t?.kind === 'claude' ? t.name : `#${t?.name ?? 'Slack'} on Slack`
}

function cancelPost($) {
  if (!job.approved || job.post?.stage === 'posting') return
  // Back to the picker with the last place still chosen.
  const t = job.post?.target
  job = { ...job, post: { stage: 'pick', choice: t ? choiceOf(t) : job.post?.choice } }
  changed($)
}

// The mod uploads the image itself, so Slack shows the picture rather than a bare link.
async function postToSlack($) {
  const draft = job.approved
  const target = job.post?.target
  const slack = connectors.slack
  // The job can move on while the upload runs (a new meme, back to drafts): then the
  // result belongs to nothing on screen.
  const id = seq
  const current = () => id === seq && job.approved?.id === draft.id
  try {
    if (!slack?.canUpload) throw new Error('the Slack connector here cannot upload files')
    let picture = art.get(draft.id)
    if (!picture?.size) {
      picture = { ...picture, ...(await fetchPng($, draft)) }
      art.set(draft.id, picture)
    }
    const png = picture.png
    const { size } = await $.fs.stat(png)
    const caption = draft.lines.filter(Boolean).join(' / ')
    const ticket = parseUploadTicket(
      resultText(await slackCall($, slack, 'slack_get_file_upload_url', { filename: `${draft.template_id}-meme.png`, content_length: size, alt_txt: caption.slice(0, 1000) })),
    )
    const sent = await $.process.run(['curl', '-sS', '-X', 'POST', '-H', 'Content-Type: image/png', '--data-binary', `@${png}`, ticket.url], { timeoutMs: 60000 })
    if (sent.exitCode !== 0 || !sent.stdout.startsWith('OK')) throw new Error(`the upload failed: ${(sent.stdout || sent.stderr).slice(0, 120)}`)
    const done = await slackCall($, slack, 'slack_complete_file_upload', {
      file_id: ticket.fileId,
      channel_id: target.id,
      title: caption.slice(0, 100),
      ...(slackMessage(job.post?.description, settings.signature) ? { initial_comment: slackMessage(job.post?.description, settings.signature) } : {}),
    })
    if (done?.isError || done?.deny) throw new Error(String(done.deny ?? resultText(done) ?? 'Slack refused the post').slice(0, 160))
    const link = firstSlackLink(resultText(done))
    if (!current()) {
      $.ui.toast(`Posted to #${target.name}`)
      return
    }
    job = { ...job, post: { stage: 'done', target, link }, posted: [...job.posted, `#${target.name}`] }
    changed($)
    dlog($, `posted to #${target.name}: ${link ?? 'no link'}`)
    $.ui.toast(`Posted to #${target.name}`)
  } catch (err) {
    dlog($, `post to #${target?.name} failed: ${err?.message ?? err}`)
    if (!current()) {
      $.ui.toast(`Couldn't post to #${target?.name}: ${err?.message ?? err}`)
      return
    }
    job = { ...job, post: { stage: 'error', target, error: err?.message ?? String(err) } }
    changed($)
  }
}

// What the debug tool reports: enough to see why a step failed, nothing private (no keys).
async function debugStatus($, upload) {
  let version = ''
  try {
    version = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)).version
  } catch {}
  return {
    mod: version,
    claudeCode: await $.session.version().then((v) => v?.version, () => 'unknown'),
    surfaces: await $.session.surfaces().catch(() => []),
    debug: debugOn,
    slack: connectors.slack ? { via: connectors.slack.prefix ? 'tool list' : `server name ${connectors.slack.server}`, canUpload: connectors.slack.canUpload } : null,
    channels: connectors.channels.map((c) => `#${c.name}`),
    slackProblem,
    others: connectors.others,
    job: { status: job.status, post: job.post?.stage ?? null, choice: job.post?.choice ? `#${job.post.choice.name ?? job.post.choice.target ?? ''}` : null },
    // Where the panel is on screen: placed, or waiting (a narrow terminal) with the band above the prompt.
    pane: await $.ui.panes().then((ps) => ps.find((p) => p.id === PANE) ?? null, () => null),
    inBand,
    poster: poster ? { agentId: poster.agentId } : null,
    memegen: memegenOrigin(),
    templates: { total: TEMPLATE_BY_ID.size, ...moreSummary },
    ...(upload ? { upload } : {}),
    log: recentLines.slice(-30),
  }
}

// Slack's upload steps without sharing: an upload URL and the bytes, never the final step.
async function uploadCheck($) {
  const slack = connectors.slack
  if (!slack) return 'no Slack connector found; run refresh'
  try {
    const png = `${cacheDir}/upload-check.png`
    await download($, sizedUrl(makeDraft('drake', ['upload', 'check'], 0), 300, 'png', downloadParams()), png)
    const { size } = await $.fs.stat(png)
    const ticket = parseUploadTicket(resultText(await slackCall($, slack, 'slack_get_file_upload_url', { filename: 'upload-check.png', content_length: size, alt_txt: 'Meme Factory upload check' })))
    const sent = await $.process.run(['curl', '-sS', '-X', 'POST', '-H', 'Content-Type: image/png', '--data-binary', `@${png}`, ticket.url], { timeoutMs: 60000 })
    return sent.stdout.startsWith('OK') ? `ok: Slack accepted ${size} bytes (not shared anywhere)` : `upload refused: ${(sent.stdout || sent.stderr).slice(0, 120)}`
  } catch (err) {
    return `failed: ${err?.message ?? err}`
  }
}

// Anywhere the mod can't post itself: its poster agent posts there in the background, with your
// connectors, and its answer comes back to the panel. Nothing reaches your conversation with Claude.
async function postByAgent($) {
  const draft = job.approved
  const target = job.post?.target
  const id = seq
  const current = () => id === seq && job.approved?.id === draft.id
  let result
  try {
    // Without its hooks (a cache path the shell can't hold) it would post unguarded, and ask in the chat.
    if (!hookShell) throw new Error('the posting helper needs Git for Windows here: its safety hooks run in Git Bash')
    if (!posterHooks(posterFiles)) throw new Error("the posting helper can't run safely here: the cache folder's path has unusual characters")
    await $.fs.write(`${posterFiles}-path`, memePath(draft.url))
    await $.fs.write(`${posterFiles}-posted`, '')
    const spawned = await $.agent.spawn({ subagentType: 'meme-factory:poster', prompt: posterPrompt(draft, target.where, settings.signature, job.post?.description), description: 'Posting a meme' })
    if (!spawned?.agentId) throw new Error(spawned?.deny ?? "the posting helper didn't start")
    ownAgents.add(spawned.agentId)
    poster = { agentId: spawned.agentId }
    dlog($, `poster ${spawned.agentId}: posting to ${target.where}`)
    const answer = await Promise.race([
      new Promise((resolve) => checks.set(spawned.agentId, resolve)),
      $.clock.sleep(180000).then(() => {
        checks.delete(spawned.agentId)
        return ''
      }),
    ])
    const posted = await $.fs.read(`${posterFiles}-posted`).then((text) => String(text).trim() !== '', () => false)
    result = posterOutcome(answer, posted)
  } catch (err) {
    result = { posted: false, reason: err?.message ?? String(err) }
  } finally {
    poster = null
    await $.fs.write(`${posterFiles}-path`, '').catch(() => {})
    await $.fs.write(`${posterFiles}-posted`, '').catch(() => {})
  }
  const where = (result.posted && result.where) || target.where
  dlog($, result.posted ? `poster posted to ${where}: ${result.link ?? 'no link'}` : `poster didn't post: ${result.reason}`)
  if (!current()) {
    $.ui.toast(result.posted ? `Posted to ${where}` : `Couldn't post to ${target.where}: ${result.reason}`)
    return
  }
  job = result.posted
    ? { ...job, post: { stage: 'done', target: { ...target, name: where }, link: result.link }, posted: [...job.posted, where] }
    : { ...job, post: { stage: 'error', target, error: result.reason } }
  changed($)
  if (result.posted) $.ui.toast(`Posted to ${where}`)
}

function addConnector($) {
  $.ui.toast("Asked Claude to help you add a connector. It picks this up when it's free.")
  $.prompt
    .submit({
      text: 'The user wants to add a connector so the Meme Factory can post memes to more places. Ask which app or site they want, search the connector directory for it, and show them its Connect card.',
    })
    .catch(() => {})
}

async function saveFavorite($) {
  const t = job.post?.target
  if (!t) return
  if (settings.favorites.some((f) => f.channelId === t.id)) return
  if (settings.favorites.length >= MAX_FAVORITES) {
    $.ui.toast(`You have ${MAX_FAVORITES} favorites. Remove one in Settings (v) to add #${t.name}.`)
    return
  }
  await saveSettings($, { favorites: [...settings.favorites, { label: `#${t.name}`, target: `#${t.name} on Slack`, channelId: t.id, channelName: t.name }] })
  $.ui.toast(`Saved #${t.name} as a favorite`)
}

// ---------- The chat box ----------

async function chat($, message) {
  const text = String(message ?? '').trim().slice(0, 300)
  if (!text) return
  job = { ...job, chat: [...job.chat, { role: 'you', text }] }
  changed($)
  let reply = ''
  let action = { type: 'none' }
  try {
    ;({ reply, action } = parseChatAction(await complete($, CHAT_SYSTEM, chatPrompt(job, connectors.channels, settings.favorites, text, connectors.others), 400, 'chat')))
  } catch {
    reply = "Sorry, I didn't catch that. Try “meaner”, “use 2”, “approve” or “post to #social”."
  }
  if (reply) job = { ...job, chat: [...job.chat, { role: 'factory', text: reply }] }
  changed($)
  await act($, action, text)
}

// The chat model's description wasn't in the person's message, so it isn't used. Say so, rather than
// acting without the words they asked for.
function notYourWords($, outcome) {
  const text = `I can only use words you typed for the description, so I ${outcome}. Put them in quotes ("say 'happy Friday'"), or use the Description box.`
  job = { ...job, chat: [...job.chat, { role: 'factory', text }] }
  changed($)
}

// message: the person's words this action came from. A description must be in them.
async function act($, action, message = '') {
  const draftIndex = Number(action?.draft) - 1
  const hasDraft = Number.isInteger(draftIndex) && draftIndex >= 0 && draftIndex < job.drafts.length
  switch (action?.type) {
    case 'remix':
      // The chat model decides whether the pictures change, and which drafts' memes stay.
      return remix($, String(action.feedback ?? '').slice(0, 300), {
        fresh: action.pictures === 'new',
        keep: (Array.isArray(action.keep) ? action.keep : []).map((n) => job.drafts[Number(n) - 1]?.template_id).filter(Boolean),
      })
    case 'select':
      if (hasDraft && job.status === 'review') select($, draftIndex)
      return
    case 'approve':
      if (action.draft != null && !hasDraft) return
      return approve($, hasDraft ? draftIndex : job.selected)
    case 'describe': {
      const said = describedIn(action.description, message)
      if (!job.approved) return
      if (!said && String(action.description ?? '').trim()) return notYourWords($, "didn't set it")
      return setDescription($, said)
    }
    case 'post': {
      if (job.post?.stage === 'posting') return choose($, null)
      if (action.draft != null && !hasDraft) return
      const said = describedIn(action.description, message)
      // Words the person asked for that the model didn't copy exactly: don't post the meme without them.
      if (!said && String(action.description ?? '').trim()) return notYourWords($, "didn't post it")
      const words = String(action.destination ?? '').slice(0, 100)
      // No place named: only a channel the person already picked counts.
      if (!words.trim() && !job.post?.choice) {
        job = { ...job, chat: [...job.chat, { role: 'factory', text: 'Where should it go? Pick a channel, or say "post to #channel".' }] }
        changed($)
        return
      }
      // "post 2" when another draft is approved: switch to that one first.
      if (job.approved && hasDraft && job.drafts[draftIndex]?.id !== job.approved.id) backToDrafts($)
      if (!job.approved) await approve($, hasDraft ? draftIndex : job.selected)
      if (!job.approved) return
      if (said) setDescription($, said)
      if (!connectors.slack && !connectors.others.length) await refreshConnectors($)
      return choose($, words.trim() ? resolveDestination(words, connectors.channels, settings.favorites) : job.post.choice)
    }
    case 'new':
      if (action.request) startJob($, String(action.request).slice(0, 300), '', job.chat.slice(-2))
      return
    case 'variations': {
      if (job.status !== 'review') return
      const named = action.template ? templatesNamed(`use ${action.template}`)[0] ?? (TEMPLATE_IDS.has(action.template) ? action.template : null) : null
      if (action.template && !named) return
      return variations($, named ?? (hasDraft ? job.drafts[draftIndex].template_id : undefined))
    }
    case 'edit':
      if (Array.isArray(action.lines)) return editDraft($, hasDraft ? draftIndex : job.selected, action.lines)
      return
  }
}

const TEMPLATE_IDS = { has: (id) => TEMPLATE_BY_ID.has(id) }

// ---------- Browser gallery ----------

// Python 3 goes by python3 on macOS and Linux, and by python or py on Windows. One that can't
// start, or ends before READY (Windows' python3 can be a shortcut to the Store), tries the next.
const PYTHONS = [['python3'], ['python'], ['py', '-3']]

// Starts the local gallery server once per session. It prints READY <port>, then one
// EVENT <json> line per action on the page; the child dies with the session or the mod.
function startGallery($) {
  if (gallery) return gallery.ready
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  const token = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  let resolveReady
  let rejectReady
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  gallery = { token, port: 0, ready }
  const mine = gallery
  void (async () => {
    for (const python of PYTHONS) {
      await runGallery($, mine, python, resolveReady)
      if (mine.port) break
    }
    if (gallery === mine) gallery = null
    rejectReady(new Error('the gallery server stopped'))
  })()
  return ready
}

// Runs the server under one Python until it ends; `mine.port` is set once it's listening.
async function runGallery($, mine, python, resolveReady) {
  let buffered = ''
  try {
    const child = $.process.spawn({ argv: [...python, `${$.plugin.root}/gallery/server.py`], input: `${mine.token}\n${GALLERY_EVENTS.join(',')}\n${memegenOrigin()}\n` })
    for await (const { stream, text } of child) {
      if (stream !== 'stdout') continue
      buffered += text
      let nl
      while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl).trim()
        buffered = buffered.slice(nl + 1)
        if (line.startsWith('READY ')) {
          mine.port = Number(line.slice(6))
          resolveReady()
          syncGallery($)
        } else if (line.startsWith('EVENT ')) {
          try {
            await onGalleryEvent($, JSON.parse(line.slice(6)))
          } catch {}
        }
      }
    }
  } catch {
    // It couldn't start: the caller tries the next Python.
  }
}

async function openGallery($, tab = 'drafts') {
  try {
    await startGallery($)
  } catch {
    $.ui.toast('The browser gallery needs Python 3.')
    return
  }
  syncGallery($)
  const ok = await openInBrowser($, `http://127.0.0.1:${gallery.port}/#t=${gallery.token}&tab=${tab}`)
  if (!ok) $.ui.toast(`Open http://127.0.0.1:${gallery.port} in your browser`)
}

// Pushes the state to the page, and the meme picker when it has changed since the last push. A push
// the server refuses goes in the debug log, so a page stuck on its first screen says why.
function syncGallery($) {
  if (!gallery?.port) return
  const mine = gallery
  const push = (path, value) =>
    $.http
      .fetch(`http://127.0.0.1:${mine.port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Meme-Token': mine.token },
        body: JSON.stringify(value),
      })
      .then((res) => {
        if (!res.ok) dlog($, `gallery: ${path} refused (${res.status})`)
        return res.ok
      })
      .catch((err) => {
        dlog($, `gallery: ${path} failed (${err?.message ?? err})`)
        return false
      })
  const picker = pickerTemplates()
  if (mine.pickerVersion !== picker.version) {
    mine.pickerVersion = picker.version
    push('/api/templates', picker).then((ok) => {
      if (!ok && mine.pickerVersion === picker.version) mine.pickerVersion = null
    })
  }
  push('/api/state', galleryState(job, connectors, settings))
}

// What the page asks for. Its values are untrusted input: check each one.
async function onGalleryEvent($, ev) {
  const text = (v) => String(v ?? '').trim().slice(0, 300)
  const index = Number(ev.index)
  const validIndex = Number.isInteger(index) && index >= 0 && index < job.drafts.length
  if (ev.type === 'select' && validIndex && job.status === 'review') select($, index)
  if (ev.type === 'approve' && validIndex) await approve($, index)
  // Not awaited: a model call shouldn't hold up the clicks queued behind it.
  if (ev.type === 'chat') chat($, text(ev.text)).catch(() => {})
  if (ev.type === 'remix') remix($, text(ev.text))
  if (ev.type === 'variations' && job.status === 'review') variations($, validIndex ? job.drafts[index].template_id : undefined)
  // A meme chosen from the gallery's picker: three takes on it now, or on the next meme.
  if (ev.type === 'useTemplate' && TEMPLATE_IDS.has(String(ev.id))) {
    if (job.status === 'review') variations($, String(ev.id))
    else if (job.status === 'idle' || job.status === 'error') {
      job = { ...job, pending: String(ev.id) }
      changed($)
    }
  }
  if (ev.type === 'new' && text(ev.request)) startJob($, text(ev.request), '')
  if (ev.type === 'back' && job.status === 'approved' && job.post?.stage !== 'posting') backToDrafts($)
  // The page's description box: on its own, and with the Post button so a last edit isn't lost.
  if (ev.type === 'describe' && typeof ev.description === 'string') setDescription($, ev.description.slice(0, DESCRIPTION_MAX))
  if (ev.type === 'post' && job.approved) {
    if (typeof ev.description === 'string') setDescription($, ev.description.slice(0, DESCRIPTION_MAX))
    const channel = connectors.channels.find((c) => c.id === ev.channelId)
    if (channel) choose($, { kind: 'slack', id: channel.id, name: channel.name })
    else if (text(ev.target)) choose($, resolveDestination(text(ev.target), connectors.channels, settings.favorites))
  }
  if (ev.type === 'confirm') confirmPost($)
  if (ev.type === 'cancel') cancelPost($)
  if (ev.type === 'favorite') await saveFavorite($)
  if (ev.type === 'addConnector') addConnector($)
  if (ev.type === 'refresh') await refreshConnectors($, true)
  if (ev.type === 'reset') reset($)
  if (ev.type === 'settings' && ev.settings && typeof ev.settings === 'object') await saveSettings($, ev.settings)
}

// Settings as stored can be anything (an older version, a hand edit): keep what's valid.
function cleanSettings(stored) {
  const s = stored && typeof stored === 'object' ? stored : {}
  return {
    askBeforePost: typeof s.askBeforePost === 'boolean' ? s.askBeforePost : true,
    signature: typeof s.signature === 'boolean' ? s.signature : true,
    defaultDescription: cleanDescription(typeof s.defaultDescription === 'string' ? s.defaultDescription : ''),
    quality: s.quality === 'fast' ? 'fast' : 'best',
    checkPictures: s.checkPictures !== false,
    favorites: (Array.isArray(s.favorites) ? s.favorites : [])
      .filter((f) => f && typeof f === 'object' && typeof f.label === 'string' && f.label.trim())
      .map((f) => ({
        label: f.label.trim().slice(0, 60),
        target: String(f.target ?? '').slice(0, 300),
        ...(typeof f.channelId === 'string' && /^[CG][A-Z0-9]+$/.test(f.channelId) ? { channelId: f.channelId, channelName: String(f.channelName || f.channelId).slice(0, 80) } : {}),
      }))
      .filter((f) => f.target || f.channelId)
      .slice(0, MAX_FAVORITES),
  }
}

async function saveSettings($, patch) {
  const next = { ...settings }
  if (typeof patch.askBeforePost === 'boolean') next.askBeforePost = patch.askBeforePost
  if (typeof patch.signature === 'boolean') next.signature = patch.signature
  if (typeof patch.defaultDescription === 'string') next.defaultDescription = cleanDescription(patch.defaultDescription)
  if (patch.quality === 'best' || patch.quality === 'fast') next.quality = patch.quality
  if (typeof patch.checkPictures === 'boolean') next.checkPictures = patch.checkPictures
  if (Array.isArray(patch.favorites)) {
    next.favorites = patch.favorites
      .map((f) => {
        const fav = { label: String(f?.label ?? '').trim().slice(0, 60), target: String(f?.target ?? '').trim().slice(0, 300) }
        const channel = connectors.channels.find((c) => c.id === f?.channelId) ?? (f?.channelId ? { id: String(f.channelId), name: String(f.channelName || f.channelId).slice(0, 80) } : null)
        return channel && /^[CG][A-Z0-9]+$/.test(channel.id) ? { ...fav, channelId: channel.id, channelName: channel.name } : fav
      })
      .filter((f) => f.label && (f.target || f.channelId))
      .filter((f, i, all) => !f.channelId || all.findIndex((g) => g.channelId === f.channelId) === i)
      .slice(0, MAX_FAVORITES)
  }
  settings = next
  await $.store.set('settings', settings)
  changed($)
}

// ---------- Small transitions ----------

async function copyLink($, draft) {
  try {
    await $.ui.copy({ text: draft.url })
    $.ui.toast('Meme link copied')
  } catch {
    $.ui.toast(`Couldn't copy. The link: ${draft.url}`)
  }
}

// For presses that start async work: report a failure instead of dropping it.
function guard($, work) {
  Promise.resolve()
    .then(work)
    .catch((err) => $.ui.toast(`Meme Factory: ${err?.message ?? err}`))
}

async function openPane($, byUser) {
  // rows: the most the pane takes above the prompt in a narrow terminal. Every inline state
  // fits in 6 rows, plus the frame.
  const pane = { id: PANE, title: 'Meme Factory', rows: 8 }
  const placed = await $.ui.open(byUser ? { ...pane, focus: true } : pane)
  return placed?.isPlaced ?? true
}

// Opened by you (/meme, or the band's button), the pane is placed at any width (docked beside the
// transcript from 110 columns, and from then on when Claude opens it too), so the band steps aside.
async function openByYou($) {
  if ((await openPane($, true)) && inBand) {
    inBand = false
    changed($)
    takeKeyboard($, 5)
  }
}

// Pressed in the band, Open is refused the keyboard: the band still holds it, and as the band goes the
// keys fall to Claude's prompt. So the pane asks again once the band is gone. Claude Code grants it
// only over an empty prompt, so it never takes keys from something you're typing.
function takeKeyboard($, tries) {
  $.clock.after(100, async () => {
    try {
      const pane = (await $.ui.panes()).find((p) => p.id === PANE)
      if (!pane?.isPlaced || pane.isFocused) return
      await openPane($, true)
      if (tries > 1) takeKeyboard($, tries - 1)
    } catch {}
  })
}

// After a press in the panel, the keyboard belongs in it. A click from Claude's prompt (the fullscreen
// layout) presses the button and leaves the keyboard in the prompt, where $.ui.focus is refused, so
// the pane asks for it first. As everywhere, it's granted only over an empty prompt.
async function keepKeyboard($, e) {
  const talk = e.element === 'talk'
  if (e.requestId === PANE && e.surface === 'terminal') {
    const pane = (await $.ui.panes()).find((p) => p.id === PANE)
    if (pane?.isPlaced && !pane.isFocused) await openPane($, true)
    else if (talk) return
  } else if (talk) return
  const f = await $.ui.focus({ requestId: e.requestId, key: talk ? 'chat' : e.element })
  if (f?.deny && !talk) await $.ui.focus({ requestId: e.requestId, key: 'header' })
}

// Puts the panel (or the strip) away. The meme stays: /meme brings it back as it was.
async function closePanel($) {
  inBand = false
  await $.ui.close({ id: PANE }).catch(() => {})
  changed($)
}

// New: a fresh start, chat included.
function reset($) {
  seq++
  job = freshJob()
  changed($)
}

function select($, i) {
  job = { ...job, selected: i }
  changed($)
}

function backToDrafts($) {
  if (job.post?.stage === 'posting') return
  seq++
  job = { ...job, status: 'review', approved: null, post: null }
  changed($)
}

// ---------- Drawing ----------

// State reads from glyphs (● ○ ✓ ✗) and words; theme colors only reinforce them, so the
// panel reads in every terminal theme. No hex colors, and never 'claude' (Claude's orange).

function drawPane($, e) {
  const el = $.ui.resolve(e)
  const { Box, Text, Button } = el
  const inline = e.props?.placement === 'inline'
  const children = [header($, el, e)]

  if (job.status === 'idle') {
    const picked = job.pending && TEMPLATES.find((t) => t.id === job.pending)
    if (picked) children.push(Text({ color: 'suggestion', wrap: 'truncate-end', children: [`Next meme uses ${picked.name}`] }))
    else if (!inline) children.push(Text({ dimColor: true, children: ['Ask Claude for a meme, or describe one here.'] }))
  }

  if (job.status === 'working') {
    children.push(stageLine(el))
    // Docked, the old drafts stay put (dimmed) so the panel doesn't jump while it remixes.
    if (!inline && job.drafts.length) {
      const old = job.drafts[job.selected] ?? job.drafts[0]
      children.push(
        Text({ dimColor: true, wrap: 'truncate-end', children: [job.drafts.map((d, i) => `${i + 1}: ○ ${tabLabel(d)}`).join('   ')] }),
        ...caption(el, e, old, { dim: true }),
        Text({ dimColor: true, children: ['These stay until the new drafts land.'] }),
      )
    }
    children.push(...keys($, el, e, []))
  }

  if (job.status === 'error') {
    children.push(
      Text({ color: 'error', wrap: 'wrap', children: [`✗ The factory jammed: ${job.error}`] }),
      ...keys($, el, e, [Button({ key: 'retry', label: 'Try again', hotkey: 'r', plain: true, onPress: () => remix($, '') })]),
    )
  }

  if (job.status === 'review') {
    const draft = job.drafts[job.selected]
    children.push(
      row(
        el,
        job.drafts.map((d, i) =>
          Button({
            key: `draft-${i}`,
            // A Button can't be bold or colored, so the label carries the pick.
            label: `${i === job.selected ? '●' : '○'} ${tabLabel(d)}`,
            hotkey: String(i + 1),
            plain: true,
            dimColor: i !== job.selected,
            onPress: () => select($, i),
          }),
        ),
        3,
      ),
      ...picture(el, e, draft),
      ...caption(el, e, draft),
      ...noPreview(el, e),
      ...checkNote(el),
      ...keys(
        $,
        el,
        e,
        [
          Button({ key: 'approve', label: 'Approve', hotkey: 'a', plain: true, onPress: () => guard($, () => approve($)) }),
          Button({ key: 'remix', label: 'Remix', hotkey: 'r', plain: true, onPress: () => remix($, '') }),
          Button({ key: 'more', label: 'More like this', hotkey: 'm', plain: true, onPress: () => variations($) }),
        ],
        { draft },
      ),
    )
  }

  if (job.status === 'approved') children.push(...postingView($, el, e))

  if (job.status === 'idle') {
    children.push(chatInput($, el), Button({ key: 'gallery', label: 'Gallery and settings in your browser', hotkey: 'v', plain: true, onPress: () => openGallery($) }))
  } else {
    children.push(...chatView($, el, inline))
  }

  children.push(...keyboardRow($, el, e))

  // Above the prompt (a narrow terminal) every row counts, so drop the blank lines between sections.
  return Box({ flexDirection: 'column', rowGap: inline ? 0 : 1, children })
}

// Open (in the band) and Close, then how to move the keyboard in and out of the panel. Outside the
// fullscreen layout Claude Code gets no mouse clicks, so without this a panel that lost the keyboard
// looks stuck. It's always drawn, so the panel doesn't jump as the focus moves, and it's apart from
// the header, where a long request squeezed the buttons. Other surfaces have their own close mark.
function keyboardRow($, el, e) {
  // In the band, the panel is one press away: the engine places a pane you open yourself.
  const open = e.component === 'AbovePrompt' ? [el.Button({ key: 'open-pane', label: 'Open the panel', hotkey: 'e', plain: true, onPress: () => openByYou($) })] : []
  if (e.surface !== 'terminal') return open
  const hint = e.props?.isFocused ? 'esc: back to Claude' : 'ctrl+x tab or /meme: use this panel · /meme close'
  const close = el.Button({ key: 'close', label: 'Close', hotkey: 'x', plain: true, onPress: () => closePanel($) })
  return [row(el, [...open, close, el.Text({ dimColor: true, wrap: 'truncate-end', children: [hint] })])]
}

function row(el, children, columnGap = 2) {
  return el.Box({ flexDirection: 'row', flexWrap: 'wrap', columnGap, children })
}

// A screen's own actions, then the keys every screen has, in the same place and order: Copy (the
// meme on screen), New, Browser, Talk. Docked they're two rows; in a narrow terminal, where every
// row counts, one. A yes/no question keeps n for No, so New steps out while it's asked.
function keys($, el, e, own, { draft = null, withNew = true } = {}) {
  const { Button } = el
  const always = [
    ...(draft ? [Button({ key: 'copy', label: 'Copy', hotkey: 'c', plain: true, onPress: () => copyLink($, draft) })] : []),
    ...(withNew ? [Button({ key: 'new', label: 'New', hotkey: 'n', plain: true, onPress: () => reset($) })] : []),
    Button({ key: 'view', label: 'Browser', hotkey: 'v', plain: true, onPress: () => openGallery($) }),
    talkButton($, el, e),
  ]
  if (e.props?.placement === 'inline' || !own.length) return [row(el, [...own, ...always])]
  return [row(el, own), row(el, always)]
}

// " MEME FACTORY " as a sticker (inverse follows every theme), then where things stand.
// The wordmark the repo, the gallery and the videos use, at 2x for sharp edges.
async function loadWordmark($) {
  try {
    const { base64 } = await $.fs.read(`${$.plugin.root}/assets/wordmark.png`, { as: 'bytes' })
    const { width, height } = pngSize(Uint8Array.fromBase64(base64.slice(0, 64)))
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width / 2}" height="${height / 2}"><title>Meme Factory</title><image href="data:image/png;base64,${base64}" width="${width}" height="${height}"/></svg>`
  } catch {
    return ''
  }
}

// The brand mark: the sticker where images draw (Desktop), and the sticker's colors as a
// text block in the terminal, the same in every theme.
function brand(el, e) {
  if (e.surface !== 'terminal' && wordmark && el.Svg) return el.Svg({ source: wordmark, alt: 'Meme Factory', width: 150, height: 34 })
  return el.Text({ bold: true, color: '#19141F', backgroundColor: '#D9F24A', children: [' MEME FACTORY '] })
}

function header($, el, e) {
  const { Box, Text } = el
  const post = job.post
  let status = Text({ dimColor: true, wrap: 'truncate-end', children: [job.request || ''] })
  if (job.status === 'approved' && job.approved) {
    const name = shortName(job.approved.template_name, 20)
    if (post?.stage === 'posting') status = Text({ color: 'warning', wrap: 'truncate-end', children: [`● Posting · ${name}`] })
    else if (post?.stage === 'done') status = Text({ color: 'success', wrap: 'truncate-end', children: [`✓ Posted · ${name}`] })
    else if (post?.stage === 'error') status = Text({ color: 'error', wrap: 'truncate-end', children: [`✗ Not posted · ${name}`] })
    else status = Text({ color: 'success', wrap: 'truncate-end', children: [`✓ Approved · ${name}`] })
  }
  // In the terminal the header is a Button that does nothing when pressed: a click on the panel's
  // top then counts as a press, which takes the keyboard out of the chat box (see the ui.press hook),
  // and a sent message has somewhere to land (see chatInput).
  const head =
    e.surface === 'terminal'
      ? [el.Button({ key: 'header', label: 'Meme Factory', plain: true, onPress: () => {}, children: [brand(el, e), '  ', status] })]
      : [brand(el, e), status]
  return Box({ flexDirection: 'row', columnGap: 2, alignItems: 'center', children: head })
}

// What the picture check is doing, in one dim line (nothing once it found nothing to fix).
function checkNote(el) {
  const c = job.check
  if (!c) return []
  if (c.state === 'running') return [el.Text({ dimColor: true, wrap: 'truncate-end', children: ['Checking how the pictures read…'] })]
  if (c.state === 'blocked') return [el.Text({ dimColor: true, wrap: 'truncate-end', children: ["Picture check couldn't read the images, so the drafts are unchecked"] })]
  if (c.state === 'done' && c.fixed) return [el.Text({ color: 'success', wrap: 'truncate-end', children: [`✓ Adjusted ${c.fixed} ${c.fixed === 1 ? 'box' : 'boxes'} so ${c.fixed === 1 ? 'it reads' : 'they read'}`] })]
  return []
}

function stageLine(el) {
  const { Text } = el
  const at = STAGES.findIndex(([key]) => key === job.stage)
  return row(el, [
    ...STAGES.map(([, label], i) =>
      i < at
        ? Text({ color: 'success', children: [`✓ ${label}`] })
        : i === at
          ? Text({ color: 'warning', children: [`● ${label}`] })
          : Text({ dimColor: true, children: [`○ ${label}`] }),
    ),
    Text({ dimColor: true, wrap: 'truncate-end', children: [job.note || 'Working…'] }),
  ], 3)
}

function tabLabel(d) {
  return `${shortName(d.template_name)}${d.score == null ? '' : ` ${d.score}`}`
}

// t moves the keyboard to the chat box; Tab or Esc moves it back, so hotkeys keep working.
// The pane's or the band's chat box, whichever this draw is in.
function talkButton($, el, e) {
  return el.Button({ key: 'talk', label: 'Talk', hotkey: 't', plain: true, onPress: () => $.ui.focus({ requestId: e.requestId, key: 'chat' }).catch(() => {}) })
}

// ---------- Posting ----------

// What the Post-to picker holds: { kind: 'slack', id, name } or { kind: 'claude', target }.
function defaultChoice() {
  const fav = settings.favorites.find((f) => f.channelId)
  if (fav) return { kind: 'slack', id: fav.channelId, name: fav.channelName ?? fav.label.replace(/^#/, '') }
  const ch = connectors.channels[0]
  return ch ? { kind: 'slack', id: ch.id, name: ch.name } : null
}

function choiceValue(c) {
  return !c ? '' : c.kind === 'slack' ? `slack:${c.id}` : `claude:${c.target}`
}

function choiceLabel(c) {
  return !c ? '' : c.kind === 'slack' ? `#${c.name}` : c.target
}

function setChoice($, choice) {
  if (!job.approved || !choice) return
  job = { ...job, post: { stage: 'pick', choice } }
  changed($)
}

// Favorites first (★), then the person's Slack channels, then places only Claude can reach.
function destinationOptions() {
  const favIds = new Set(settings.favorites.map((f) => f.channelId).filter(Boolean))
  const options = []
  settings.favorites.forEach((f) => {
    if (f.channelId) options.push({ value: `slack:${f.channelId}`, label: `★ #${f.channelName ?? f.label.replace(/^#/, '')}` })
    else options.push({ value: `claude:${f.target}`, label: `★ ${f.label}` })
  })
  for (const c of connectors.channels) if (!favIds.has(c.id)) options.push({ value: `slack:${c.id}`, label: `#${c.name}` })
  for (const label of connectors.others) options.push({ value: `claude:${label}`, label: `${label} (through Claude)` })
  options.push({ value: 'add', label: '+ Add a connector…' })
  // Values must be unique.
  return options.filter((o, i) => options.findIndex((p) => p.value === o.value) === i)
}

function choiceFromValue(value) {
  if (value.startsWith('slack:')) {
    const id = value.slice(6)
    const ch = connectors.channels.find((c) => c.id === id)
    const fav = settings.favorites.find((f) => f.channelId === id)
    return { kind: 'slack', id, name: ch?.name ?? fav?.channelName ?? id }
  }
  if (value.startsWith('claude:')) return { kind: 'claude', target: value.slice(7) }
  return null
}

// Up to three one-key picks: favorite channels first, then the person's other channels.
function quickPicks() {
  const picks = []
  for (const f of settings.favorites) {
    if (f.channelId && !picks.some((p) => p.id === f.channelId)) picks.push({ kind: 'slack', id: f.channelId, name: f.channelName || f.label.replace(/^#/, ''), fav: true })
  }
  for (const c of connectors.channels) if (!picks.some((p) => p.id === c.id)) picks.push({ kind: 'slack', id: c.id, name: c.name })
  return picks.slice(0, 3)
}

function postingView($, el, e) {
  const { Box, Text, Button, Link, Select } = el
  const inline = e.props?.placement === 'inline'
  const draft = job.approved
  const post = job.post ?? { stage: 'pick' }
  const rows = []
  // After approval the picture shrinks to a thumbnail, so the destination fits.
  if (post.stage === 'pick' || post.stage === 'confirm') rows.push(...picture(el, e, draft, { thumb: true }))
  if (post.stage === 'pick') rows.push(...caption(el, e, draft), ...noPreview(el, e))

  if (post.stage === 'pick') {
    const choice = post.choice ?? defaultChoice()
    const options = destinationOptions()
    const picker = Select({
      key: 'post-to',
      label: 'Post to',
      options,
      ...(choice && options.some((o) => o.value === choiceValue(choice)) ? { value: choiceValue(choice) } : {}),
      onSelect: (value) => (value === 'add' ? addConnector($) : setChoice($, choiceFromValue(value))),
    })
    const picks = quickPicks().map((p, i) =>
      Button({
        key: `ch-${p.id}`,
        label: `${p.fav ? '★ ' : ''}#${p.name}`,
        hotkey: String(i + 1),
        plain: true,
        dimColor: choice?.id !== p.id,
        onPress: () => setChoice($, { kind: 'slack', id: p.id, name: p.name }),
      }),
    )
    if (inline) rows.push(row(el, [picker, ...picks]))
    else rows.push(picker, ...(picks.length ? [row(el, picks)] : []))
    if (connectors.slack && !connectors.channels.length) {
      rows.push(
        Text({ color: 'warning', wrap: 'wrap', children: [`Slack is connected, but its channels didn't load: ${slackProblem || 'still looking'}. Or say "post it to #channel" in the chat.`] }),
        row(el, [Button({ key: 'slack-retry', label: 'Try again', hotkey: 'r', plain: true, onPress: () => refreshConnectors($, true) })]),
      )
    }
    rows.push(...descriptionRows($, el, e))
    rows.push(
      ...keys(
        $,
        el,
        e,
        [
          ...(choice ? [Button({ key: 'post', label: `Post to ${choiceLabel(choice)}`, hotkey: 'p', plain: true, onPress: () => choose($, choice) })] : []),
          // d moves the keyboard to the description box, as t does for the chat box.
          ...(inline ? [] : [Button({ key: 'describe', label: 'Description', hotkey: 'd', plain: true, onPress: () => $.ui.focus({ requestId: e.requestId, key: 'description' }).catch(() => {}) })]),
          Button({ key: 'back', label: 'Back', hotkey: 'b', plain: true, onPress: () => backToDrafts($) }),
        ],
        { draft },
      ),
    )
    if (!inline) {
      rows.push(
        Text({
          dimColor: true,
          children: [
            !connectors.slack && !connectors.others.length
              ? 'No posting connectors yet. Pick "+ Add a connector", or say where in the chat.'
              : settings.askBeforePost
                ? 'You confirm each post · change it in v → Settings'
                : 'Ask-before-posting is off: p posts right away',
          ],
        }),
      )
    }
  }

  if (post.stage === 'confirm') {
    const said = post.description ?? ''
    const ask = [
      Text({ bold: true, color: 'permission', wrap: 'wrap', children: [`Post to ${targetLabel(post.target)}?`] }),
      ...(said ? [Text({ wrap: inline ? 'truncate-end' : 'wrap', children: [`“${said}”`] })] : []),
      row(el, [
        Button({ key: 'confirm', label: 'Post it', hotkey: 'y', plain: true, autoFocus: true, onPress: () => confirmPost($) }),
        Button({ key: 'cancel', label: 'Cancel', hotkey: 'n', plain: true, onPress: () => cancelPost($) }),
      ]),
    ]
    if (inline) rows.push(row(el, ask, 3))
    else {
      rows.push(Box({ flexDirection: 'column', borderStyle: 'round', paddingX: 1, children: ask }))
      const how = post.target.kind === 'claude' ? 'A helper posts the link with your connectors · ' : ''
      const message = said ? (settings.signature ? 'Your description, then signed "Fresh from the Meme Factory"' : 'Your description, no sign-off') : settings.signature ? 'Signed "Fresh from the Meme Factory"' : 'Just the meme, no message'
      rows.push(Text({ dimColor: true, wrap: 'wrap', children: [`${how}${message} · Settings in v`] }))
    }
    rows.push(...keys($, el, e, [], { draft, withNew: false }))
  }

  if (post.stage === 'posting') {
    rows.push(Text({ color: 'warning', wrap: 'truncate-end', children: [`● Posting to ${targetLabel(post.target)}…`] }))
    if (!inline) rows.push(Text({ dimColor: true, children: [post.target.kind === 'claude' ? 'A helper is posting it in the background. Keep working.' : 'Uploading the image. Keep working.'] }))
    rows.push(...keys($, el, e, [], { draft }))
  }

  if (post.stage === 'done') {
    rows.push(Text({ color: 'success', wrap: 'truncate-end', children: [`✓ Posted to ${targetLabel(post.target)}`] }))
    // The terminal prints a Link's whole URL, so it gets a button that opens the browser.
    const openLabel = post.target.kind === 'claude' ? 'Open the post' : 'Open in Slack'
    const open = post.link
      ? e.surface === 'terminal'
        ? [Button({ key: 'open-slack', label: openLabel, hotkey: 'o', plain: true, onPress: () => openInBrowser($, post.link) })]
        : [Link({ href: post.link, label: openLabel })]
      : []
    const favorite =
      post.target.kind === 'claude'
        ? []
        : settings.favorites.some((f) => f.channelId === post.target.id)
          ? [Text({ dimColor: true, children: ['★ favorite'] })]
          : [Button({ key: 'favorite', label: `★ Save #${post.target.name}`, hotkey: 's', plain: true, onPress: () => guard($, () => saveFavorite($)) })]
    rows.push(...keys($, el, e, [...open, ...favorite, Button({ key: 'again', label: 'Post elsewhere', hotkey: 'p', plain: true, onPress: () => cancelPost($) })], { draft }))
  }

  if (post.stage === 'error') {
    rows.push(
      Text({ color: 'error', wrap: 'wrap', children: [`✗ Couldn't post to ${targetLabel(post.target)}: ${post.error}`] }),
      ...keys(
        $,
        el,
        e,
        [
          Button({ key: 'retry-post', label: 'Retry', hotkey: 'r', plain: true, onPress: () => choose($, choiceOf(post.target)) }),
          Button({ key: 'cancel', label: 'Pick another', hotkey: 'p', plain: true, onPress: () => cancelPost($) }),
        ],
        { draft },
      ),
    )
  }

  if (!inline && job.posted.length && post.stage !== 'done') rows.push(Text({ dimColor: true, wrap: 'truncate-end', children: [`Sent so far: ${job.posted.join(', ')}`] }))
  return rows
}

// The optional description on the Post-to screen. Docked: a box (d), and what's set so far.
// Inline there's no room: the chat box sets it ("say 'happy Friday' with it").
function descriptionRows($, el, e) {
  const { Text, Input } = el
  const said = job.description
  const fallback = !said && settings.defaultDescription
  const line = said ? Text({ wrap: 'wrap', children: [`Description: “${said}”`] }) : fallback ? Text({ dimColor: true, wrap: 'wrap', children: [`Description: “${fallback}” (default from Settings)`] }) : null
  if (e.props?.placement === 'inline') return said ? [Text({ dimColor: true, wrap: 'truncate-end', children: [`“${said}”`] })] : []
  return [
    ...(line ? [line] : []),
    Input({
      key: 'description',
      label: 'Description',
      placeholder: said ? 'a new description, or a space to clear it' : 'optional: say something with the meme',
      value: '',
      submitLabel: 'set',
      // Like the chat box: returns at once, then the keyboard goes back to the header for the hotkeys.
      onSubmit: (value, input) => {
        $.clock.after(0, () => $.ui.focus({ requestId: input.requestId, key: 'header' }).catch(() => {}))
        setDescription($, value)
      },
    }),
  ]
}

// ---------- Chat ----------

function chatInput($, el) {
  const idle = job.status === 'idle'
  const placeholder = idle
    ? 'when the standup was supposed to be 15 minutes'
    : job.status === 'approved'
      ? 'post it to #social · meaner · new meme about…'
      : 'meaner · use 2 · approve · post to #social'
  return el.Input({
    key: 'chat',
    label: idle ? 'Meme' : 'Say',
    placeholder,
    value: '',
    submitLabel: idle ? 'make' : 'send',
    // autoFocus takes only true. Only the empty panel takes it: elsewhere a focused field
    // would swallow the hotkeys.
    ...(idle ? { autoFocus: true } : {}),
    // Returns at once: Claude Code clears the field only when the handler returns, so waiting
    // on the chat (a model call, then a remix) would leave your message sitting there. Once the send
    // is done, the focus leaves the field for the header, so the next hotkey works (t comes back):
    // the field kept the keys after a send. Moved while the send was still running, the keys fell
    // to Claude's prompt instead.
    onSubmit: (value, input) => {
      $.clock.after(0, () => $.ui.focus({ requestId: input.requestId, key: 'header' }).catch(() => {}))
      void (idle ? value.trim() && startJob($, value.trim(), '') : guard($, () => chat($, value)))
    },
  })
}

function chatView($, el, inline) {
  const { Box, Text } = el
  const shown = inline ? job.chat.filter((m) => m.role !== 'you').slice(-1) : job.chat.slice(-CHAT_LINES)
  const lines = shown.map((m) =>
    Box({
      flexDirection: 'row',
      columnGap: 1,
      children: [
        m.role === 'you' ? Text({ dimColor: true, children: ['    you'] }) : Text({ color: 'suggestion', children: ['factory'] }),
        Text({ wrap: inline ? 'truncate-end' : 'wrap', children: [m.text] }),
      ],
    }),
  )
  const rule = !inline && lines.length ? [Text({ dimColor: true, wrap: 'truncate-end', children: ['─'.repeat(120)] })] : []
  return [...rule, ...lines, chatInput($, el)]
}

// ---------- Picture and caption ----------

function picture(el, e, draft, { thumb = false } = {}) {
  if (e.props?.placement === 'inline') return []
  const a = art.get(draft.id) ?? {}
  const alt = `${draft.template_name}: ${draft.lines.filter(Boolean).join(' / ')}`
  if (e.surface === 'terminal' && inlineImages && a.png && a.size && el.Image) {
    const bodyColumns = e.props?.bodyColumns ?? IMAGE_COLUMNS + 2
    const bodyRows = e.props?.scroll?.bodyRows ?? 40
    const maxColumns = thumb ? Math.min(28, bodyColumns - 2) : Math.min(IMAGE_COLUMNS, bodyColumns - 2)
    // Narrower than this, a picture is unreadable: the caption carries it.
    if (maxColumns < 12) return []
    // Leave room under the picture for the caption, actions and chat.
    const maxRows = thumb ? 8 : Math.max(8, bodyRows - 16)
    return [el.Image({ key: `meme-${hash(draft.id)}`, source: { file: a.png, format: 'png' }, alt, ...imageCells(a.size, maxColumns, maxRows) })]
  }
  if (e.surface !== 'terminal' && a.svg && el.Svg) {
    const size = thumb ? 160 : Math.min(480, Math.max(200, (e.props?.bodyColumns ?? 40) * 8))
    return [el.Svg({ source: a.svg, alt: draft.lines.filter(Boolean).join(' / '), width: size, height: size })]
  }
  return []
}

// One line, after the caption, so the joke reads first.
function noPreview(el, e) {
  if (e.surface !== 'terminal' || inlineImages || e.props?.placement === 'inline') return []
  return [el.Text({ dimColor: true, wrap: 'truncate-end', children: ['No preview in this terminal · v opens it in a browser'] })]
}

function caption(el, e, draft, { dim = false } = {}) {
  const { Box, Text, Link } = el
  const lines = draft.lines.filter(Boolean)
  const bar = (children) => Box({ flexDirection: 'row', children: [Text({ dimColor: true, children: ['▎'] }), ...children] })
  if (e.props?.placement === 'inline') {
    return [bar([Text({ dimColor: dim, wrap: 'truncate-end', children: [lines.join(' / ')] })])]
  }
  const out = lines.map((line) => bar([Text({ dimColor: dim, wrap: 'wrap', children: [line] })]))
  // The terminal prints a Link's whole URL after its label; there, v (Browser) covers it.
  if (e.surface !== 'terminal' && !dim) out.push(Link({ href: draft.url, label: 'Open full image' }))
  return out
}
