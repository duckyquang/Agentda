import { describe, expect, it } from 'vitest'
import { sse } from '../src/clients'

// The event-stream reader the vendor clients share. Each body below is
// hand-written to the event-stream format; nothing is fetched.

const body = (...pieces: string[]) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const p of pieces) c.enqueue(new TextEncoder().encode(p))
        c.close()
      },
    }),
  )

const read = async (res: Response) => {
  const out: { event?: string; data: string }[] = []
  for await (const e of sse(res, 'vendor')) out.push(e)
  return out
}

describe('sse', () => {
  it('names each event when the server does, as Anthropic and the Responses API stream', async () => {
    const events = await read(body('event: message_start\ndata: {"a":1}\n\nevent: ping\ndata: {}\n\ndata: plain\n\n'))
    expect(events).toEqual([
      { event: 'message_start', data: '{"a":1}' },
      { event: 'ping', data: '{}' },
      { event: undefined, data: 'plain' },
    ])
  })

  it('joins the data lines of one event with a line break, as the format says', async () => {
    expect(await read(body('data: first\ndata: second\n\n'))).toEqual([{ event: undefined, data: 'first\nsecond' }])
  })

  it('reads one line break that a network chunk split between its CR and its LF as one, not two', async () => {
    // Read as two breaks, the LF would close the event early and split its data.
    expect(await read(body('data: a\r', '\ndata: b\r\n\r\n'))).toEqual([{ event: undefined, data: 'a\nb' }])
  })

  it('reads CR alone, CRLF and LF as line ends, and skips comment lines', async () => {
    const events = await read(body(': keep-alive\r\rdata: one\r\rdata: two\r\n\r\n: ping\ndata: three\n\n'))
    expect(events.map((e) => e.data)).toEqual(['one', 'two', 'three'])
  })

  it('drops an event the stream ended in the middle of a line of, rather than hand on half of it', async () => {
    expect(await read(body('data: one\n\ndata: {"half'))).toEqual([{ event: undefined, data: 'one' }])
  })

  it('reads a last event the server closed without its blank line, since every line of it ended', async () => {
    // OpenAI's SDK added this in 7.17.0: "Servers sometimes omit the trailing
    // blank line that normally terminates the last event."
    expect(await read(body('data: one\n\nevent: done\ndata: {"whole":true}\n'))).toEqual([
      { event: undefined, data: 'one' },
      { event: 'done', data: '{"whole":true}' },
    ])
  })

  it('takes only the one space after the colon off a value, and a line with no colon as a field with no value', async () => {
    const events = await read(body('data:  two spaces\ndata\n\n'))
    expect(events).toEqual([{ event: undefined, data: ' two spaces\n' }])
  })

  it('ends quietly when the connection drops, and leaves saying so to the caller', async () => {
    expect((await read(dropped('data: partial\n\ndata: cut'))).map((e) => e.data)).toEqual(['partial'])
  })

  it('never finishes an event for a connection that dropped, even one whose lines all ended', async () => {
    // A drop says nothing about whether more data lines were coming.
    expect((await read(dropped('data: partial\n\ndata: {"a":1}\n'))).map((e) => e.data)).toEqual(['partial'])
  })

  it('says the server went quiet when fetch gave up on it mid-reply, which is no dropped connection', async () => {
    // What fetch threw on Node 22.22.0 when a local server sent one line,
    // then nothing for 300 s.
    const quiet = Object.assign(new TypeError('terminated'), {
      cause: Object.assign(new Error('Body Timeout Error'), { name: 'BodyTimeoutError', code: 'UND_ERR_BODY_TIMEOUT' }),
    })
    const seen: string[] = []
    const reading = (async () => {
      for await (const e of sse(dropped('data: partial\n\n', quiet), 'vendor')) seen.push(e.data)
    })()
    await expect(reading).rejects.toThrow('vendor sent nothing for 5 minutes, so the request was given up')
    expect(seen).toEqual(['partial'])
  })
})

// The first read gets the piece and the next one the failure. Failing in
// start() would throw the queued piece away before anyone read it.
function dropped(piece: string, failure: Error = new TypeError('terminated')): Response {
  let reads = 0
  return new Response(
    new ReadableStream({
      pull(c) {
        if (reads++ === 0) c.enqueue(new TextEncoder().encode(piece))
        else c.error(failure)
      },
    }),
  )
}
