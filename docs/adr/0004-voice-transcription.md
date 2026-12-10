# ADR 0004: voice notes transcribe locally by default, hosted only on request

Status: accepted, 2026-08-18

## Context

PRD Q1 asked where Telegram voice notes get transcribed: a local Whisper-class model, or a
hosted speech API. Voice matters here beyond convenience — an approval card can be answered
by voice ("yes", "approve but cc anna"), so the transcriber sits directly on the path that
decides whether a consequential action runs.

## Decision

**Local by default, hosted behind explicit opt-in, and never a silent fallback between
them.**

Three things decide it:

1. **A voice note is the user's actual voice.** Everything else Agentda runs stays on the
   user's machine under their own login; shipping a default that uploads recordings of
   them to a vendor would contradict the one promise the whole design is built on.
2. **The transcript can approve an action.** A hosted transcriber would put a third party
   on the approval path. Local keeps the decision loop on one machine.
3. **Cost.** Hosted transcription is metered, and voice is the one input a user produces
   casually and at length.

So `voice = "local"` (the default) runs `whisper.cpp` on the machine, and `voice = "openai"`
sends the audio to OpenAI's transcription endpoint for people who would rather not install
anything. `voice = "off"` refuses voice notes with a message saying so.

**No silent fallback.** If local transcription is configured and the binary or model is
missing, the bot says exactly what is missing and stops. It does not quietly route the
recording to a hosted API instead — a privacy default that degrades without telling you is
not a default.

## Mechanics

Telegram delivers voice notes as OGG/Opus. `getFile` gives a path, the file comes down over
HTTPS, and `whisper.cpp` wants 16 kHz mono WAV — so the local path needs `ffmpeg` too. Both
are one `brew install` away and neither ships with Agentda: downloading a multi-gigabyte
model on someone's behalf is not a thing an install script should do.

    brew install ffmpeg whisper-cpp
    curl -L -o ~/.agentda/models/ggml-base.en.bin \
      https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin

`AGENTDA_WHISPER_BIN` and `AGENTDA_WHISPER_MODEL` override the lookup.

The transcript is shown in the thread as the message that was sent, before the bot acts on
it — the user has to be able to see what was heard, especially when what was heard was
"yes". A transcript that answers an open approval card answers it exactly like typed text
does, through the same parser (FR-21), so there is one place where "yes" becomes a decision.

## Consequences

- Voice needs two binaries the user installs themselves, and the quickstart says so.
- Whisper's accuracy on short utterances is the weak point, and short utterances are
  exactly what approval answers are. The transcript is therefore always echoed before it
  takes effect, and anything the parser is not sure about is treated as an ordinary
  message rather than a decision.
- The hosted path exists mainly so "I don't want to install anything" has an answer. It is
  metered and off-machine, and the config field is the only way to turn it on.

## Status of verification

The pipeline is exercised by unit tests over a stub transcriber (download → convert →
transcribe → route). Neither `ffmpeg` nor `whisper.cpp` is installed on the development
machine, so the local backend has **not** been run end to end against real audio, and the
hosted backend has not been run against a real key. Both are listed in
[USER_REQUEST.md](../../USER_REQUEST.md).

A spoken amendment is read as one, though a transcript usually starts it with a capital and
ends it with a full stop: "Approve but cc Anna." sends the card back with "cc Anna." as the
change (see the last entry below). That too has run only on transcripts written by hand.

## Later changes

- **2026-12-10: a recording with no speech in it is nothing heard, and only the marks that
  say nobody spoke are dropped.** `whisper.cpp` marks what isn't speech in square brackets,
  `[BLANK_AUDIO]` for silence, and a hosted transcriber can hear silence as a lone full
  stop. Both used to go on as words, so a silent voice note started a turn, and
  "[BLANK_AUDIO] yes" was not read as an answer to the card. Now, on either backend, a
  transcript with no letter or digit outside its `[…]` tags and `(…)` asides counts as
  nothing heard, as does local whisper printing nothing, which used to fail with
  "transcription came back empty". Telegram then replies "I didn't hear anything in that
  voice note." and hands nothing on, and the desktop mic gets "nothing was heard in that
  recording". Otherwise only a tag or aside holding just `blank_audio` (or `blank audio`),
  `silence`, `music` or `noise` was dropped, in any case, with spaces allowed inside and
  wherever it is. So "[BLANK_AUDIO] yes", "[Music] yes", "Yes [ Silence ]" and
  "Yes [Music]" answered a card as a yes, until the next entry kept the marks for music and
  noise. Every other mark stays as the transcriber wrote it, since one such as `[inaudible]`
  stands for words nobody made out: "Yes [inaudible]", "Yes [laughs]" and
  "(upbeat music) yes" go on as words, and the card waits for a tap or a clean yes. A first
  version dropped every `[…]` tag, and with it a spoken "Yes [inaudible]" approved a card
  on a real daemon with a stand-in transcriber. Checked with hand-written transcripts, a
  stubbed OpenAI and stand-in `whisper-cli` and `ffmpeg`
  (`packages/core/test/voice.test.ts`, `apps/daemon/test/telegram.test.ts`,
  `apps/daemon/test/thread-live.test.ts`), not on real audio.
- **2026-12-10, later: only the marks for silence are dropped, and an amendment may start
  with a capital.** Nothing heard is unchanged. Past that, only a tag or aside holding just
  `blank_audio` (or `blank audio`) or `silence` comes out, so "[BLANK_AUDIO] yes",
  "(Silence) yes" and "Yes [ Silence ]" still answer a card as a yes. A mark for music or
  noise stays, since the sound may have drowned the rest of a "Yes, but…": "[Music] yes",
  "Yes [Music]", "[NOISE] yes" and "Yes (noise)" go on as words, and the card waits for a
  tap or a clean yes. The reply parser used to read an amendment only when its first word
  was in lowercase, so a spoken one, which a transcriber writes as a sentence, went on as
  words. It now reads one in any case, typed or spoken, so
  "Yes, but call the file contacts.md." sends the card back with
  "call the file contacts.md." as the change. A change with no letter or digit outside its
  tags and asides is not one, so "Yes, but [inaudible]." goes on as words and the card
  stays open. "Yes, but [inaudible] cc Anna" still sends the card back, with
  "[inaudible] cc Anna" as the change: an amendment is a denial and a revised card to
  approve again, so nothing runs on half-heard words. Checked with hand-written
  transcripts and the same stand-ins (`packages/core/test/reply.test.ts`,
  `packages/core/test/voice.test.ts`, `apps/daemon/test/thread-live.test.ts`), not on real
  audio.
