import { describe, it, expect } from "vitest"
import { parseSSEChunk } from "./chat_controller"

describe("parseSSEChunk", () => {
  it("parses a single complete event", () => {
    const input = 'event: chunk\ndata: {"content":"hello"}\n\n'
    const result = parseSSEChunk(input)

    expect(result.events).toEqual([
      { event: "chunk", data: { content: "hello" } }
    ])
    expect(result.buffer).toBe("")
    expect(result.eventType).toBeNull()
  })

  it("parses multiple events in one chunk", () => {
    const input =
      'event: chunk\ndata: {"content":"hi"}\n\n' +
      'event: tool_start\ndata: {"name":"search_knowledge","display_name":"Searching knowledge base"}\n\n' +
      'event: done\ndata: {"id":1,"html":"<div>rendered</div>"}\n\n'

    const result = parseSSEChunk(input)

    expect(result.events).toHaveLength(3)
    expect(result.events[0].event).toBe("chunk")
    expect(result.events[1].event).toBe("tool_start")
    expect(result.events[1].data.name).toBe("search_knowledge")
    expect(result.events[2].event).toBe("done")
    expect(result.events[2].data.html).toBe("<div>rendered</div>")
  })

  it("handles event split across chunks (the bug that was fixed)", () => {
    // Chunk 1: event line only
    const r1 = parseSSEChunk("event: done\n")
    expect(r1.events).toEqual([])
    expect(r1.eventType).toBe("done")

    // Chunk 2: data line arrives with persisted eventType
    const r2 = parseSSEChunk('data: {"id":1,"html":"<div>ok</div>"}\n\n', r1.buffer, r1.eventType)
    expect(r2.events).toEqual([
      { event: "done", data: { id: 1, html: "<div>ok</div>" } }
    ])
    expect(r2.eventType).toBeNull()
  })

  it("handles large done payload split mid-JSON across chunks", () => {
    const bigHtml = "<div>" + "x".repeat(5000) + "</div>"
    const fullData = `data: ${JSON.stringify({ id: 99, html: bigHtml })}\n\n`

    // Event type arrives first
    const r1 = parseSSEChunk("event: done\n")

    // Data line split into two chunks
    const splitAt = Math.floor(fullData.length / 2)
    const r2 = parseSSEChunk(fullData.slice(0, splitAt), r1.buffer, r1.eventType)
    expect(r2.events).toEqual([]) // Incomplete line stays in buffer

    const r3 = parseSSEChunk(fullData.slice(splitAt), r2.buffer, r2.eventType)
    expect(r3.events).toHaveLength(1)
    expect(r3.events[0].event).toBe("done")
    expect(r3.events[0].data.html).toBe(bigHtml)
  })

  it("flushes remaining buffer when given a trailing newline", () => {
    // Simulate end-of-stream: event+data in buffer, no trailing newline yet
    const r1 = parseSSEChunk('event: done\ndata: {"id":1}')
    expect(r1.events).toEqual([])
    expect(r1.eventType).toBe("done")
    expect(r1.buffer).toBe('data: {"id":1}')

    // Flush with newline (as submitStream does)
    const r2 = parseSSEChunk("\n", r1.buffer, r1.eventType)
    expect(r2.events).toEqual([
      { event: "done", data: { id: 1 } }
    ])
  })

  it("skips malformed JSON without crashing", () => {
    const input = 'event: chunk\ndata: {broken json\n\n'
    const result = parseSSEChunk(input)

    expect(result.events).toEqual([])
    expect(result.eventType).toBeNull()
  })

  it("ignores empty lines and noise", () => {
    const input = '\n\n\nrandom noise\n\nevent: chunk\ndata: {"ok":true}\n\n'
    const result = parseSSEChunk(input)

    expect(result.events).toEqual([
      { event: "chunk", data: { ok: true } }
    ])
  })

  it("ignores data line without preceding event type", () => {
    const input = 'data: {"orphan":true}\n\n'
    const result = parseSSEChunk(input)

    expect(result.events).toEqual([])
  })

  it("handles interleaved text chunks and tool events", () => {
    // Simulate a real chat session: text → tool → more text → done
    let { buffer, eventType } = { buffer: "", eventType: null }
    const allEvents = []

    // Chunk 1: text
    const r1 = parseSSEChunk('event: chunk\ndata: {"content":"Let me "}\n\n', buffer, eventType)
    allEvents.push(...r1.events)
    buffer = r1.buffer; eventType = r1.eventType

    // Chunk 2: more text + tool start
    const r2 = parseSSEChunk(
      'event: chunk\ndata: {"content":"search..."}\n\nevent: tool_start\ndata: {"name":"search_knowledge","display_name":"Searching"}\n\n',
      buffer, eventType
    )
    allEvents.push(...r2.events)
    buffer = r2.buffer; eventType = r2.eventType

    // Chunk 3: tool result + done (split across boundary)
    const r3 = parseSSEChunk(
      'event: tool_result\ndata: {"name":"search_knowledge","summary":"Found 3 sources","duration_ms":200}\n\nevent: done\n',
      buffer, eventType
    )
    allEvents.push(...r3.events)
    buffer = r3.buffer; eventType = r3.eventType

    // Chunk 4: done data arrives
    const r4 = parseSSEChunk('data: {"id":42,"html":"<div>final</div>"}\n\n', buffer, eventType)
    allEvents.push(...r4.events)

    expect(allEvents).toHaveLength(5)
    expect(allEvents.map(e => e.event)).toEqual(["chunk", "chunk", "tool_start", "tool_result", "done"])
    expect(allEvents[4].data.html).toBe("<div>final</div>")
  })
})
