// Runs the Gemini agents defined in server/agents.js. The server makes one model
// call per request. This loop runs the tools the model asks for here, where the
// restaurant's data and the page are, and sends back their results until done.

// POSTs to one of our streaming routes and passes `onEvent` each JSON line it sends
// back, as it arrives.
export async function postForEvents(url, body, onEvent, signal) {
  const res = await fetch(url, {
    method: 'POST',
    ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    signal,
  }).catch((err) => {
    throw signal?.aborted ? err : new Error('Couldn’t reach the GoodRiddance server. Check your connection.')
  })
  if (!res.ok) {
    const { error } = await res.json().catch(() => ({}))
    throw new Error(error ?? `HTTP ${res.status}`)
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let partial = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      const lines = (partial + value).split('\n')
      partial = lines.pop()
      lines.filter(Boolean).forEach((line) => onEvent(JSON.parse(line)))
    }
  } finally {
    // If onEvent throws, this closes the connection, which stops the server's turn too.
    reader.cancel().catch(() => {})
  }
}

// One turn: Gemini's whole answer, once it has finished streaming. `onEvent` sees the
// tool calls as they're written (see server/stream.js).
async function callAgent(name, contents, signal, onEvent) {
  let model = ''
  let content = null
  await postForEvents(`/api/agent/${name}`, { contents }, (event) => {
    if (event.type === 'error') throw new Error(event.error)
    if (event.type === 'start') model = event.model
    if (event.type === 'done') content = event.content
    onEvent?.({ ...event, model })
  }, signal)
  if (!content) throw new Error('The connection to Gemini dropped before it finished.')
  return { model, content }
}

// `tools` maps each tool's name to a function of the call's args that returns its
// result. A result of { error } lets the model correct itself; one with `done: true`
// ends the run. `onCall` sees each call with its result, in order, as soon as Gemini
// has written it, and `onPartial` sees a call's arguments while they're being written.
export async function runAgent({ name, prompt, tools, onCall, onPartial, signal, maxTurns = 16 }) {
  const contents = [{ role: 'user', parts: [{ text: prompt }] }]
  for (let turn = 0; turn < maxTurns; turn++) {
    const results = []
    let done = false
    const { content } = await callAgent(name, contents, signal, ({ type, id, name: tool, args = {}, model }) => {
      if (type === 'partial') onPartial?.({ id, name: tool, args, model })
      if (type !== 'call') return
      const result = Object.hasOwn(tools, tool) ? tools[tool](args) : { error: `There is no tool named ${tool}.` }
      done ||= result.done === true
      onCall?.({ id, name: tool, args, result, model })
      results.push({ functionResponse: { ...(id && { id }), name: tool, response: result } })
    })
    signal?.throwIfAborted()
    if (!results.length) throw new Error('The agent stopped without finishing.')
    if (done) return
    // Sent back exactly as received: Gemini 3 needs the thought signatures in it.
    contents.push(content, { role: 'user', parts: results })
  }
  throw new Error(`The agent didn’t finish in ${maxTurns} turns.`)
}

// One call to an agent that answers in JSON, such as a drafted email.
export async function askAgent(name, prompt, signal) {
  const { model, content } = await callAgent(name, [{ role: 'user', parts: [{ text: prompt }] }], signal)
  const text = content.parts.filter((part) => part.text && !part.thought).map((part) => part.text).join('')
  return { model, ...JSON.parse(text) }
}
