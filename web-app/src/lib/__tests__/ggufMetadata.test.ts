import { describe, it, expect } from 'vitest'
import { parseGgufHeader } from '../ggufMetadata'

function buildHeader(opts: { kvCount: bigint; extra?: Uint8Array }): Uint8Array {
  const extra = opts.extra ?? new Uint8Array(0)
  const buf = new Uint8Array(24 + extra.byteLength)
  const view = new DataView(buf.buffer)
  view.setUint32(0, 0x46554747, true) // "GGUF"
  view.setUint32(4, 3, true) // v3
  view.setBigUint64(8, 0n, true) // tensor count
  view.setBigUint64(16, opts.kvCount, true)
  buf.set(extra, 24)
  return buf
}

describe('parseGgufHeader hardening', () => {
  it('rejects absurd kvCount values', () => {
    const bytes = buildHeader({ kvCount: 500_000n })
    expect(() => parseGgufHeader(bytes)).toThrow(/safety limit/i)
  })

  it('rejects u64 values exceeding MAX_SAFE_INTEGER', () => {
    const bytes = buildHeader({ kvCount: 0xffffffffffffffffn })
    expect(() => parseGgufHeader(bytes)).toThrow(/safe integer/i)
  })

  it('throws on unknown array element types instead of corrupting offset to NaN', () => {
    // One KV entry: key "k" (len=1, 'k'), type=ARRAY(9), elemType=99 (invalid), count=2000 (>1024 so skipArray runs)
    const extra = new Uint8Array(8 + 1 + 4 + 4 + 8)
    const v = new DataView(extra.buffer)
    v.setBigUint64(0, 1n, true)
    extra[8] = 'k'.charCodeAt(0)
    v.setUint32(9, 9, true) // T.ARRAY
    v.setUint32(13, 99, true) // invalid elemType
    v.setBigUint64(17, 2000n, true) // count > 1024
    const bytes = buildHeader({ kvCount: 1n, extra })
    expect(() => parseGgufHeader(bytes)).toThrow(/Unknown GGUF array element type 99/)
  })
})
