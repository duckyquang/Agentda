import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { transcribe } from '../src/index'

// SYNTHETIC: every transcript is written here by hand. The cloud transcriber
// is a stubbed fetch that answers with it, and whisper-cli and ffmpeg are
// stand-in scripts: ffmpeg converts nothing, and whisper-cli prints it.

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-transcribe-'))
  writeFileSync(join(dir, 'ffmpeg'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeFileSync(join(dir, 'whisper-cli'), `#!/bin/sh\ncat ${JSON.stringify(join(dir, 'heard'))}\n`, { mode: 0o755 })
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const recording = Buffer.from('a recording')

function viaWhisper(transcript: string) {
  writeFileSync(join(dir, 'heard'), transcript)
  return transcribe(recording, { backend: 'local', whisperBin: join(dir, 'whisper-cli'), ffmpegBin: join(dir, 'ffmpeg'), whisperModel: join(dir, 'model.bin') })
}

async function viaCloud(transcript: string) {
  const stub = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ text: transcript })))
  try {
    return await transcribe(recording, { backend: 'openai', openaiKey: 'test-key' })
  } finally {
    stub.mockRestore()
  }
}

describe('what a recording is heard to say', () => {
  it('hears nothing in a recording with no words in it, since a tag, a full stop or an aside on its own is not something the person said', async () => {
    for (const t of ['', '\n', '.', '…', '♪ ♪', '[BLANK_AUDIO]', ' [BLANK_AUDIO]\n', '(silence)', '[inaudible]', '[MUSIC] (applause)', '[Speaking in foreign language]']) {
      expect(await viaWhisper(t), JSON.stringify(t)).toBe('')
      expect(await viaCloud(t), JSON.stringify(t)).toBe('')
    }
  })

  it('drops a mark for silence, so a yes after a pause still reads as a yes', async () => {
    const heard = {
      '[BLANK_AUDIO] yes': 'yes',
      '[BLANK_AUDIO]\n yes': 'yes',
      '(blank audio) yes': 'yes',
      '(silence) yes': 'yes',
      '(Silence) yes': 'yes',
      'Yes [ Silence ]': 'Yes',
      'Yes. [BLANK_AUDIO]': 'Yes.',
    }
    for (const [t, text] of Object.entries(heard)) {
      expect(await viaWhisper(` ${t}\n`), JSON.stringify(t)).toBe(text)
      expect(await viaCloud(t), JSON.stringify(t)).toBe(text)
    }
  })

  // [inaudible] stands for words the transcriber couldn't make out, and music
  // or noise for sound that may have drowned some: either may be the rest of
  // "yes, but…".
  it('keeps every other tag and aside as it was written, since one for words nobody made out must not make the yes next to it count', async () => {
    for (const t of ['Yes [inaudible]', '[inaudible] yes', 'Yes [laughs]', 'Okay [sighs]', 'Yes (laughs)', '(upbeat music) yes', '[Music] yes', 'Yes [Music]', '(music) yes', '[NOISE] yes', 'Yes (noise)']) {
      expect(await viaWhisper(` ${t}\n`), t).toBe(t)
      expect(await viaCloud(t), t).toBe(t)
    }
  })

  it('keeps what was said as it was said', async () => {
    expect(await viaWhisper(' Remind me to call the dentist at 4.\n')).toBe('Remind me to call the dentist at 4.')
    expect(await viaCloud('Remind me to call the dentist at 4.')).toBe('Remind me to call the dentist at 4.')
  })

  // The recording is written there for ffmpeg, and a folder left per voice
  // note stays until a reboot. Other test files make folders of their own
  // there meanwhile.
  it('leaves nothing of its own in the temp folder', async () => {
    const mine = () => readdirSync(tmpdir()).filter((f) => f.startsWith('agentda-voice-'))
    const before = new Set(mine())
    await viaWhisper(' Yes.\n')
    expect(mine().filter((f) => !before.has(f))).toEqual([])
  })
})
