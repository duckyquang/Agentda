// What a name a person types may be, for a bot and for a room alike: one set
// of rules, so the two are refused in the same words.

// A refusal the page shows under the name it is about.
export const badName = (message: string) => Object.assign(new Error(message), { kind: 'invalid', field: 'name' })

// What a key or a token looks like, for one pasted that this daemon has never
// been given, or keeps where env() doesn't read: OpenAI's, GitHub's, xAI's,
// Google's, Slack's (an app-level one too), a Telegram bot's (telegram.json),
// and the 48 hex digits of Agentda's own control token.
export const KEY_SHAPED = /(^|[^\w-])(sk-[\w-]{20,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xai-\w{20,}|AIza[\w-]{30,}|ya29\.[\w.-]{20,}|GOCSPX-[\w-]{20,}|xox[abeoprs]-[\w-]{10,}|xapp-[\w-]{10,}|\d{6,}:[\w-]{30,}|[0-9a-f]{48})(?![\w-])/

// Read as the page shows it: without what shows nothing (a zero-width
// space, a variation selector, a Hangul filler, which counts as a letter),
// with full-width letters and an accent typed apart as the plain ones, and
// with one space for any run of white space, so "My  Bot" made in the
// panel is My Bot. Marks that show stay: scripts are written in them.
export const plain = (s: string) => s.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()

// The name as typed but for its white space. noun says what is being named,
// in the refusal of a blank one.
export function cleanName(raw: unknown, noun: string): string {
  if (raw !== undefined && typeof raw !== 'string') throw badName('send the name as text')
  const name = (raw ?? '').trim().replace(/\s+/g, ' ')
  if (!name) throw badName(`name the ${noun} first`)
  if ([...name].length > 40) throw badName('keep the name to 40 characters')
  // A lone surrogate is a \uD8xx escape that TOML cannot read, and a
  // direction mark makes the name read one way and be another. No other
  // format character can be seen at all, and only the joiners some scripts
  // and emoji need are let through.
  if (/\p{Cs}|\p{Cc}|(?![\u{200C}\u{200D}])\p{Cf}/u.test(name)) {
    throw badName('the name has a character it cannot keep, such as a direction mark: type it again')
  }
  if (!/[\p{L}\p{N}]/u.test(plain(name))) throw badName('give the name at least one letter or digit')
  return name
}

// The folder a name gets: the name in plain ASCII, cut to 29 so "-99" still
// fits the 32 a bot's id may have (persona.ts VALID_ID), or fallback when
// none of it is left.
export function idStem(name: string, fallback: string): string {
  return (
    name
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 29)
      .replace(/-+$/, '') || fallback
  )
}
