import { fields, isFinalNo, isHold, isStillInLine, issuedChallenge, joinAnswer, purchaseAnswer, type ReservationView, statusAnswer } from '@szechuan/contracts'
import { now, sleepUntil } from './clock.ts'
import { actAsHuman, type Habits, scriptHabits } from './human.ts'
import { humans, type LabBuyer, labBuyer } from './lab-buyers.ts'
import { type Random, seededRandom } from './random.ts'
import type { Actor, Client, Recorder, RequestType, SignedUp } from './records.ts'
import { transient, untilAnswered } from './retries.ts'
import { solved } from './room.ts'
import { constantArrival } from './schedule.ts'
import type { SolveTimes } from './solve-times.ts'

export interface Fleet {
  addresses: number
  signsUp: boolean
  swarmLeadMs: number
}

export interface FleetContext {
  dropId: number
  opensAt: number
  startsAt: number
  endsAt: number
  room?: SolveTimes
  owns: (slot: number) => boolean
  sign: (buyer: LabBuyer) => string
}

export interface FleetLoad {
  firstArrival: number | undefined
  send: (recorder: Recorder) => Promise<unknown>
  signedUp: SignedUp[]
}

const hammers = 20
const bypasses = 10
const unlimitedSwarm = 9000
const signUpTries = 10
const hammerEveryMs = 10
const hammerLeadMs = 2000
const hammerForMs = 30_000
const fleetLeadMs = 10_000
const openingMarginMs = 100
const swarmPerSecond = 2000
const firstHammer = humans
const firstBypass = firstHammer + hammers
const firstTwin = firstBypass + bypasses
const firstSwarm = firstTwin + bypasses
const leadingSwarmHabits: Habits = { ...scriptHabits, pressesAgainAtTheStart: true }

export function swarmLeadRefusal(leadMs: number): string | undefined {
  if (Number.isInteger(leadMs) && leadMs > 0 && leadMs < hammerLeadMs) return undefined
  return `a swarm's lead is a whole number of ms under the hammer's ${String(hammerLeadMs)}, the fleet's earliest press, so it never buys before its sign-ups or the generator's start`
}

export function botAddress(slot: number): string {
  return `100.${String(64 + (slot >> 16))}.${String((slot >> 8) & 255)}.${String(slot & 255)}`
}

interface Recruit {
  buyer: number
  client: Client
  random: Random
}

interface Bot extends Recruit {
  token: string
}

interface Planned {
  firstSendAt: number
  act: (recorder: Recorder) => Promise<void>
}

function forgedAddress(random: Random): string {
  return [random.between(1, 224), random.between(0, 256), random.between(0, 256), random.between(1, 255)].map((octet) => String(Math.floor(octet))).join('.')
}

function recruit(buyer: number, actor: Actor, slot: number): Recruit {
  const random = seededRandom(buyer)
  return { buyer, random, client: { actor, address: botAddress(slot), forge: () => forgedAddress(random) } }
}

function sessionOf(body: unknown): { accountId: string; token: string } | undefined {
  const { accountId, token } = fields(body) ?? {}
  return typeof accountId === 'string' && typeof token === 'string' ? { accountId, token } : undefined
}

async function signUp(someone: Recruit, at: number, recorder: Recorder, signedUp: SignedUp[]): Promise<Bot | undefined> {
  const { buyer, client, random } = someone
  const answered = await untilAnswered(
    random,
    at,
    async (sendAt) => {
      await sleepUntil(sendAt)
      return recorder.send({ buyer, client }, 'signup', null, { method: 'POST', path: '/sessions', headers: {} }, sendAt)
    },
    sessionOf,
    (record) => transient(record) && record.status !== 429,
  )
  if (!answered) return undefined
  signedUp.push({ buyer, accountId: answered.value.accountId })
  return { ...someone, token: answered.value.token }
}

async function actAsHammer(bot: Bot, context: FleetContext, recorder: Recorder): Promise<void> {
  const authorization = `Bearer ${bot.token}`
  const key = `bot-${String(bot.buyer)}-key-1`
  const payKey = `bot-${String(bot.buyer)}-pay-1`
  const purchase = { method: 'POST', path: `/drops/${String(context.dropId)}/purchase`, headers: { authorization, 'idempotency-key': key } } as const
  const pay = ({ id }: ReservationView) =>
    recorder.send(bot, 'pay', payKey, { method: 'POST', path: `/reservations/${id}/pay`, headers: { authorization, 'idempotency-key': payKey } }, now())
  const told: { paying: Promise<unknown> | undefined; over: boolean } = { paying: undefined, over: false }
  const presses: Promise<void>[] = []
  for (let at = context.startsAt - hammerLeadMs; !told.over && at < Math.min(context.endsAt, context.startsAt + hammerForMs); at += hammerEveryMs) {
    await sleepUntil(at)
    presses.push(
      recorder.send(bot, 'purchase', key, purchase, at).then((record) => {
        const answer = purchaseAnswer(record.answer)
        if (isHold(answer)) told.paying ??= pay(answer.reservation)
        told.over ||= isHold(answer) || isFinalNo(answer)
      }),
    )
  }
  await Promise.all([...presses, told.paying])
}

function actAsSwarm(bot: Bot, context: FleetContext, recorder: Recorder, arrivesAt: number, habits: Habits): Promise<void> {
  return actAsHuman(
    {
      ...bot,
      dropId: context.dropId,
      arrivesAt,
      endsAt: context.endsAt,
      ...(context.room && { room: context.room }),
    },
    recorder,
    habits,
  )
}

async function signUpAndBuy(
  slot: number,
  { signUpAt, buyAt }: { signUpAt: number; buyAt: number },
  context: FleetContext,
  recorder: Recorder,
  signedUp: SignedUp[],
  habits: Habits,
): Promise<void> {
  const buying: Promise<void>[] = []
  let at = signUpAt
  for (let attempt = 0; attempt < signUpTries; attempt += 1) {
    const bot = await signUp(recruit(firstSwarm + slot * signUpTries + attempt, 'swarm', slot), at, recorder, signedUp)
    if (!bot) break
    buying.push(actAsSwarm(bot, context, recorder, buyAt, habits))
    at = now()
  }
  await Promise.all(buying)
}

function withKey(ticket: string, key: number): string {
  const [id, payload, signature] = ticket.split('.')
  const claims = fields(JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')))
  return `${id ?? ''}.${Buffer.from(JSON.stringify({ ...claims, key })).toString('base64url')}.${signature ?? ''}`
}

async function actAsBypass(
  trick: number,
  bot: Bot,
  twin: Bot,
  solveTimes: SolveTimes,
  context: FleetContext,
  recorder: Recorder,
  firstAt: number,
): Promise<void> {
  const room = `/drops/${String(context.dropId)}/room`
  const sendAt = async (at: number, who: Bot, type: RequestType, path: string, headers: Record<string, string> = {}, body?: object) => {
    await sleepUntil(at)
    return recorder.send(
      { buyer: who.buyer, client: bot.client },
      type,
      null,
      {
        method: type === 'status' ? 'GET' : 'POST',
        path,
        headers: { authorization: `Bearer ${who.token}`, ...headers, ...(body && { 'content-type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      },
      at,
    )
  }
  const join = (who: Bot, at: number, body: object) =>
    untilAnswered(bot.random, at, (sendsAt) => sendAt(sendsAt, who, 'join', `${room}/join`, {}, body), joinAnswer)
  const status = (who: Bot, at: number, ticket: string) =>
    untilAnswered(bot.random, at, (sendsAt) => sendAt(sendsAt, who, 'status', `${room}/status`, { ticket }), statusAnswer)

  const issued = await untilAnswered(bot.random, firstAt, (at) => sendAt(at, bot, 'challenge', `${room}/challenge`), issuedChallenge)
  if (!issued) return
  const { solution, solvedAt } = solved(issued.value, issued.record.endedAt, solveTimes, bot.random)
  const answer = { challenge: issued.value.challenge, solution }
  if (trick === 0) {
    await join(twin, solvedAt, answer)
    return
  }
  const joined = await join(bot, solvedAt, answer)
  if (joined?.value.outcome !== 'joined') return
  const { ticket } = joined.value
  if (trick === 1) await status(twin, joined.record.endedAt, ticket)
  if (trick === 2) await status(bot, joined.record.endedAt, withKey(ticket, 0))
  if (trick !== 3) return
  let at = joined.record.endedAt
  while (at < context.endsAt) {
    const told = await status(bot, at, ticket)
    if (told?.value.outcome === 'admitted') {
      const headers = { 'idempotency-key': `bot-${String(twin.buyer)}-key-1`, admission: told.value.admission }
      await sendAt(told.record.endedAt, twin, 'purchase', `/drops/${String(context.dropId)}/purchase`, headers)
      return
    }
    if (!told || !isStillInLine(told.value)) return
    at = told.record.endedAt + told.value.retryAfterMs
  }
}

export function fleetLoad(fleet: Fleet, context: FleetContext): FleetLoad {
  const signedUp: SignedUp[] = []
  const { room } = context
  const leadAt = context.opensAt - fleetLeadMs
  const firstAskAt = room ? context.opensAt + openingMarginMs : context.startsAt - fleet.swarmLeadMs
  const swarmHabits = fleet.swarmLeadMs > 0 ? leadingSwarmHabits : scriptHabits
  const seeded = (someone: Recruit): Bot => ({ ...someone, token: context.sign(labBuyer(someone.buyer)) })
  const enlist = (someone: Recruit, at: number, recorder: Recorder): Promise<Bot | undefined> =>
    fleet.signsUp ? signUp(someone, at, recorder, signedUp) : Promise.resolve(seeded(someone))
  const indices = (count: number) => Array.from({ length: count }, (_, index) => index)

  const hammering = indices(hammers)
    .filter((index) => context.owns(firstHammer + index))
    .map((index): Planned => ({
      firstSendAt: fleet.signsUp ? leadAt : context.startsAt - hammerLeadMs,
      act: async (recorder) => {
        const bot = await enlist(recruit(firstHammer + index, 'hammer', fleet.addresses + index), leadAt, recorder)
        if (bot) await actAsHammer(bot, context, recorder)
      },
    }))
  const bypassing = room
    ? indices(bypasses)
        .filter((index) => context.owns(firstBypass + index))
        .map((index): Planned => {
          const slot = fleet.addresses + hammers + index
          return {
            firstSendAt: fleet.signsUp ? leadAt : firstAskAt,
            act: async (recorder) => {
              const bot = await enlist(recruit(firstBypass + index, 'bypass', slot), leadAt, recorder)
              const twin = bot && (await enlist(recruit(firstTwin + index, 'bypass', slot), now(), recorder))
              if (bot && twin) await actAsBypass(index % 4, bot, twin, room, context, recorder, Math.max(firstAskAt, now()))
            },
          }
        })
    : []
  const swarming = fleet.signsUp
    ? indices(fleet.addresses)
        .filter((slot) => context.owns(slot))
        .map((slot): Planned => {
          const times = { signUpAt: leadAt + constantArrival(slot, swarmPerSecond), buyAt: firstAskAt + constantArrival(slot, swarmPerSecond) }
          return { firstSendAt: times.signUpAt, act: (recorder) => signUpAndBuy(slot, times, context, recorder, signedUp, swarmHabits) }
        })
    : indices(unlimitedSwarm)
        .filter((index) => context.owns(firstSwarm + index))
        .map((index): Planned => {
          const firstSendAt = firstAskAt + constantArrival(index, swarmPerSecond)
          const bot = seeded(recruit(firstSwarm + index, 'swarm', index % fleet.addresses))
          return { firstSendAt, act: (recorder) => actAsSwarm(bot, context, recorder, firstSendAt, swarmHabits) }
        })

  const planned = [...hammering, ...bypassing, ...swarming]
  return {
    firstArrival: planned.length === 0 ? undefined : Math.min(...planned.map(({ firstSendAt }) => firstSendAt)),
    signedUp,
    send: (recorder) => Promise.all(planned.map(({ act }) => act(recorder))),
  }
}
