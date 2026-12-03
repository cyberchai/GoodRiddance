// Streaming one Gemini turn, so the page can show an agent's answer as it's written.

// A turn normally starts streaming in 1.5–3.5 s. About one request in five takes 8–17 s
// instead, usually because Gemini thinks for thousands of tokens whatever thinking
// setting it's given. That's decided per request, so a turn with no answer yet is sent
// again at 3, 6 and 9 s.
const sendAt = [0, 3_000, 6_000, 9_000] // ms

// Resolves with the first of those requests to start answering, as its first chunk and
// the rest of its chunks, and cancels the others. Rejects as soon as every request sent so
// far has failed.
export function firstToAnswer(ai, request, signal) {
  return new Promise((resolve, reject) => {
    const controllers = new Set()
    let pending = 0
    let settled = false
    const timers = sendAt.map((delay) => setTimeout(send, delay))
    const settle = (finish, value) => {
      if (settled) return
      settled = true
      timers.forEach(clearTimeout)
      finish(value)
    }
    // Left on after settling, so it also cancels the request that's answering.
    signal.addEventListener('abort', () => {
      controllers.forEach((c) => c.abort())
      settle(reject, signal.reason)
    }, { once: true })

    async function send() {
      if (settled) return
      const controller = new AbortController()
      controllers.add(controller)
      pending++
      try {
        const stream = await ai.models.generateContentStream({ ...request, config: { ...request.config, abortSignal: controller.signal } })
        const chunks = stream[Symbol.asyncIterator]()
        const first = await chunks.next()
        if (settled) return controller.abort()
        for (const other of controllers) if (other !== controller) other.abort()
        settle(resolve, { first, chunks })
      } catch (err) {
        if (--pending === 0) settle(reject, err)
      }
    }
  })
}

// Builds a turn's answer from its streamed parts, so it can be sent back to Gemini
// whole, and emits each tool call as it's written: `partial` with its arguments so far
// (with streamFunctionCallArguments, a call's arguments arrive a few words at a time),
// then `call` once it's complete.
export function answerFrom(emit) {
  const parts = []
  let call = null
  const finish = () => {
    if (call) emit({ type: 'call', ...call })
    call = null
  }
  return {
    add(part) {
      const { functionCall, thoughtSignature } = part
      if (!functionCall) {
        if (part.text || thoughtSignature) parts.push(part)
        return
      }
      const { id, name, args, partialArgs, willContinue } = functionCall
      if (name) {
        finish()
        call = { id, name, args: { ...args } }
        parts.push({ functionCall: call, ...(thoughtSignature && { thoughtSignature }) })
      }
      if (!call) return
      if (partialArgs) {
        partialArgs.forEach((arg) => addArg(call.args, arg))
        emit({ type: 'partial', ...call })
      }
      if (!willContinue) finish()
    },
    // The whole answer, once the stream has ended.
    content() {
      finish()
      return { role: 'model', parts }
    },
  }
}

// Our tools only take top-level arguments, such as "$.value". Strings arrive in pieces.
function addArg(args, { jsonPath, stringValue, numberValue, boolValue, nullValue }) {
  const key = /^\$\.(\w+)$/.exec(jsonPath ?? '')?.[1]
  if (!key || key === '__proto__') return
  if (stringValue !== undefined) args[key] = (args[key] ?? '') + stringValue
  else args[key] = numberValue ?? boolValue ?? (nullValue ? null : undefined)
}
