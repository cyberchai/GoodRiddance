import { join } from 'node:path'
import express from 'express'
import { Firestore } from '@google-cloud/firestore'
import { GoogleGenAI } from '@google/genai'
import { agents } from './agents.js'
import { findContact } from './contactAgent.js'
import { answerFrom, firstToAnswer } from './stream.js'

// On Cloud Run these authenticate as the service's runtime service account.
const db = new Firestore()
// Priority PayGo: standard requests often wait 10–60 s for capacity before Gemini
// starts answering, which stalls a live demo. Priority ones skip that queue.
const ai = new GoogleGenAI({
  enterprise: true,
  project: process.env.GOOGLE_CLOUD_PROJECT ?? 'ruthai26nyc-2612',
  location: 'global',
  httpOptions: { headers: { 'X-Vertex-AI-LLM-Shared-Request-Type': 'priority' } },
})
const model = process.env.GEMINI_MODEL ?? 'gemini-3.8-flash'
const app = express()

// Express 5 forwards a rejected promise to the default error handler.
app.get('/api/restaurants', async (req, res) => {
  const [meta, restaurants] = await Promise.all([
    db.doc('meta/oysterDataset').get(),
    db.collection('restaurants').get(),
  ])
  res.set('Cache-Control', 'public, max-age=60')
  res.json({
    title: meta.get('title'),
    source: meta.get('source'),
    mock: meta.get('mock') ?? false,
    checkedWithoutOysters: meta.get('checkedWithoutOysters') ?? [],
    restaurants: restaurants.docs.map((doc) => doc.data()),
  })
})

// Only text, tool calls and tool results are passed on to Gemini. Anything else, such as
// fileData naming a gs:// file, would be read with the service account's access.
const partFields = {
  text: null,
  thought: null,
  thoughtSignature: null,
  functionCall: ['id', 'name', 'args'],
  functionResponse: ['id', 'name', 'response'],
}

function isAllowedPart(part) {
  return typeof part === 'object' && part !== null && Object.entries(part).every(([key, value]) => {
    if (!Object.hasOwn(partFields, key)) return false
    const fields = partFields[key]
    return !fields || (typeof value === 'object' && value !== null && Object.keys(value).every((field) => fields.includes(field)))
  })
}

function isConversation(contents) {
  return Array.isArray(contents) && contents.length > 0 && contents.length <= 30 && contents.every((message) =>
    (message?.role === 'user' || message?.role === 'model') && Array.isArray(message.parts) && message.parts.length > 0 && message.parts.every(isAllowedPart))
}

// One Gemini turn for a named agent in agents.js, streamed as JSON lines: `start`, each
// tool call as it's written (stream.js), then `done` with the whole answer. The browser
// runs the tools and posts the conversation again with their results (src/agent.js).
app.post('/api/agent/:name', express.json({ limit: '64kb' }), async (req, res) => {
  const { name } = req.params
  const agent = Object.hasOwn(agents, name) ? agents[name] : null
  if (!agent) return res.status(404).json({ error: `No agent named “${name}”.` })
  const contents = req.body?.contents
  if (!isConversation(contents)) {
    return res.status(400).json({ error: 'Send 1 to 30 messages made of text, tool calls and tool results.' })
  }
  const controller = new AbortController()
  res.on('close', () => controller.abort())
  const request = { model, contents, config: { ...agent, httpOptions: { timeout: 30_000, retryOptions: { attempts: 2 } } } }
  // Errors before Gemini answers go to the error handler below, with their status.
  const stream = await firstToAnswer(ai, request, controller.signal).catch((err) => {
    if (!controller.signal.aborted) throw err
  })
  if (!stream) return

  res.type('application/x-ndjson').set('Cache-Control', 'no-store')
  const emit = (event) => res.write(`${JSON.stringify(event)}\n`)
  const answer = answerFrom(emit)
  let finishReason
  emit({ type: 'start', model })
  try {
    for (let chunk = stream.first; !chunk.done; chunk = await stream.chunks.next()) {
      const [candidate] = chunk.value.candidates ?? []
      finishReason = candidate?.finishReason ?? finishReason
      candidate?.content?.parts?.forEach(answer.add)
    }
    const content = answer.content()
    if (content.parts.length) emit({ type: 'done', content })
    else emit({ type: 'error', error: `Gemini returned no answer (${finishReason ?? 'no candidates'}).` })
  } catch (err) {
    if (controller.signal.aborted) return
    console.error(err)
    emit({ type: 'error', error: errorMessage(err) })
  }
  res.end()
})

// Runs the contact agent (contactAgent.js) on one of our restaurants, streaming its
// steps as JSON lines so the page can show it searching. Closing the page stops it.
app.post('/api/find-contact/:id', async (req, res) => {
  const restaurant = await db.collection('restaurants').doc(req.params.id).get()
  if (!restaurant.exists) return res.status(404).json({ error: 'No restaurant with that id.' })
  const controller = new AbortController()
  res.on('close', () => controller.abort())
  res.type('application/x-ndjson').set('Cache-Control', 'no-store')
  const emit = (event) => res.write(`${JSON.stringify(event)}\n`)
  try {
    await findContact({ ai, model, restaurant: restaurant.data(), signal: controller.signal, emit })
  } catch (err) {
    if (controller.signal.aborted) return
    console.error(err)
    emit({ type: 'error', error: errorMessage(err) })
  }
  res.end()
})

// API errors as JSON, keeping the status of bad requests and of Gemini's own errors.
app.use('/api', (err, req, res, _next) => {
  console.error(err)
  res.status(err.status >= 400 && err.status < 600 ? err.status : 500).json({ error: errorMessage(err) })
})

// Gemini's errors carry the API's whole JSON error body as their message, and a
// streamed call's error wraps that body again.
function errorMessage(err) {
  try {
    const inner = JSON.parse(err.message).error?.message
    return inner ? errorMessage({ message: inner }) : err.message
  } catch {
    return err.message
  }
}

app.use(express.static(join(import.meta.dirname, '../dist')))
// The customer prototype is a client-side route served by the same index.html.
app.get('/customer', (req, res) => res.sendFile(join(import.meta.dirname, '../dist/index.html')))

const port = process.env.PORT ?? 8080
app.listen(port, () => console.log(`Listening on :${port}`))
