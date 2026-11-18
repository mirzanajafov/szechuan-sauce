import type { ReservationView } from '@szechuan/contracts'
import { solve } from '@szechuan/pow'
import { isHold, issuedChallenge, joinAnswer, purchaseAnswer, statusAnswer } from './answers.ts'
import { positive } from './arguments.ts'
import { now, sleepUntil } from './clock.ts'
import { actAsHuman, scriptPersona } from './human.ts'
import { fields } from './json.ts'
import { humans, type LabBuyer, labBuyer } from './lab-buyers.ts'
import type { Exchange } from './proxy.ts'
import { type Random, seededRandom } from './random.ts'
import type { Actor, Recorder, RequestType, SignedUp } from './records.ts'
import { scriptSolveTimes } from './solve-times.ts'

export interface Fleet {
  addresses: number
  signsUp: boolean
}

export interface FleetContext {
  dropId: number
  startsAt: number
  endsAt: number
  room: boolean
  owns: (slot: number) => boolean
  sign: (buyer: LabBuyer) => string
}

export interface FleetLoad {
  firstArrival: number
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
const firstHammer = humans
const firstBypass = firstHammer + hammers
const firstTwin = firstBypass + bypasses
const firstSwarm = firstTwin + bypasses

export function fleetOf(value: string | undefined, usage: string): Fleet | undefined {
  if (value === undefined) return undefined
  const [addresses, mode, ...rest] = value.split(':')
  if (rest.length > 0 || (mode !== undefined && mode !== 'signup')) throw new Error(usage)
  return { addresses: positive(addresses, usage), signsUp: mode === 'signup' }
}

export function botAddress(slot: number): string {
  return `100.${String(64 + (slot >> 16))}.${String((slot >> 8) & 255)}.${String(slot & 255)}`
}

interface Bot {
  buyer: number
  address: string
  token: string
}

function senderOf(actor: Actor, { buyer, address }: Pick<Bot, 'buyer' | 'address'>) {
  return { buyer, client: { actor, address } }
}

function forgedAddress(random: Random): string {
  return [random.between(1, 224), random.between(0, 256), random.between(0, 256), random.between(1, 255)].map((octet) => String(Math.floor(octet))).join('.')
}

async function actAsHammer(bot: Bot, context: FleetContext, recorder: Recorder): Promise<void> {
  const sender = senderOf('hammer', bot)
  const authorization = `Bearer ${bot.token}`
  const key = `bot-${String(bot.buyer)}-key-1`
  const purchase: Exchange = { method: 'POST', path: `/drops/${String(context.dropId)}/purchase`, headers: { authorization, 'idempotency-key': key } }
  const told: { held: ReservationView | undefined; over: boolean } = { held: undefined, over: false }
  const presses: Promise<void>[] = []
  for (let at = context.startsAt - hammerLeadMs; !told.over && at < Math.min(context.endsAt, context.startsAt + hammerForMs); at += hammerEveryMs) {
    await sleepUntil(at)
    presses.push(
      recorder.send(sender, 'purchase', key, purchase, at).then((record) => {
        const answer = purchaseAnswer(record.answer)
        if (isHold(answer)) told.held ??= answer.reservation
        told.over ||= isHold(answer) || (answer?.outcome === 'sold_out' && answer.final) || answer?.outcome === 'ended'
      }),
    )
  }
  await Promise.all(presses)
  const { held } = told
  if (!held) return
  const payKey = `bot-${String(bot.buyer)}-pay-1`
  await recorder.send(
    sender,
    'pay',
    payKey,
    { method: 'POST', path: `/reservations/${held.id}/pay`, headers: { authorization, 'idempotency-key': payKey } },
    now(),
  )
}

function actAsSwarm(bot: Bot, context: FleetContext, recorder: Recorder, arrivesAt: number): Promise<void> {
  return actAsHuman(
    {
      buyer: bot.buyer,
      client: { actor: 'swarm', address: bot.address },
      token: bot.token,
      dropId: context.dropId,
      arrivesAt,
      endsAt: context.endsAt,
      random: seededRandom(bot.buyer),
      ...(context.room && { room: scriptSolveTimes }),
    },
    recorder,
    scriptPersona,
  )
}

async function signUpAndBuy(slot: number, context: FleetContext, recorder: Recorder, signedUp: SignedUp[]): Promise<void> {
  const address = botAddress(slot)
  const buying: Promise<void>[] = []
  await sleepUntil(context.startsAt - fleetLeadMs)
  for (let attempt = 0; attempt < signUpTries; attempt += 1) {
    const buyer = firstSwarm + slot * signUpTries + attempt
    const record = await recorder.send(senderOf('swarm', { buyer, address }), 'signup', null, { method: 'POST', path: '/sessions', headers: {} }, now())
    const { accountId, token } = fields(record.answer) ?? {}
    if (record.status !== 201 || typeof accountId !== 'string' || typeof token !== 'string') break
    signedUp.push({ buyer, accountId })
    buying.push(actAsSwarm({ buyer, address, token }, context, recorder, context.room ? now() : context.startsAt))
  }
  await Promise.all(buying)
}

function withKey(ticket: string, key: number): string {
  const [id, payload, signature] = ticket.split('.')
  const claims = fields(JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')))
  return `${id ?? ''}.${Buffer.from(JSON.stringify({ ...claims, key })).toString('base64url')}.${signature ?? ''}`
}

async function actAsBypass(trick: number, bot: Bot, twin: Bot, context: FleetContext, recorder: Recorder): Promise<void> {
  const random = seededRandom(bot.buyer)
  const room = `/drops/${String(context.dropId)}/room`
  const send = (who: Bot, type: RequestType, path: string, headers: Record<string, string> = {}, body?: object) =>
    recorder.send(
      senderOf('bypass', { buyer: who.buyer, address: bot.address }),
      type,
      null,
      {
        method: type === 'status' ? 'GET' : 'POST',
        path,
        headers: {
          authorization: `Bearer ${who.token}`,
          'x-forwarded-for': forgedAddress(random),
          ...headers,
          ...(body && { 'content-type': 'application/json' }),
        },
        ...(body && { body: JSON.stringify(body) }),
      },
      now(),
    )
  const join = async (who: Bot, challenge: string, solution: readonly number[]) =>
    joinAnswer((await send(who, 'join', `${room}/join`, {}, { challenge, solution })).answer)
  const status = async (who: Bot, ticket: string) => statusAnswer((await send(who, 'status', `${room}/status`, { ticket })).answer)

  await sleepUntil(context.startsAt - fleetLeadMs)
  const issued = issuedChallenge((await send(bot, 'challenge', `${room}/challenge`)).answer)
  if (!issued) return
  const { solution } = solve(issued.challenge, issued.difficulty)
  if (trick === 0) {
    await join(twin, issued.challenge, solution)
    return
  }
  const joined = await join(bot, issued.challenge, solution)
  if (joined?.outcome !== 'joined') return
  if (trick === 1) await status(twin, joined.ticket)
  if (trick === 2) await status(bot, withKey(joined.ticket, 0))
  if (trick !== 3) return
  while (now() < context.endsAt) {
    const answer = await status(bot, joined.ticket)
    if (answer?.outcome === 'admitted') {
      await send(twin, 'purchase', `/drops/${String(context.dropId)}/purchase`, {
        'idempotency-key': `bot-${String(twin.buyer)}-key-1`,
        admission: answer.admission,
      })
      return
    }
    if (answer?.outcome !== 'waiting' && answer?.outcome !== 'too_early') return
    await sleepUntil(now() + answer.retryAfterMs)
  }
}

export function fleetLoad(fleet: Fleet, context: FleetContext): FleetLoad {
  const seeded = (buyer: number, slot: number): Bot => ({ buyer, address: botAddress(slot % fleet.addresses), token: context.sign(labBuyer(buyer)) })
  const mine = (buyer: number) => context.owns(buyer)
  const hammering = Array.from({ length: hammers }, (_, index) => firstHammer + index).filter(mine)
  const bypassing = context.room ? Array.from({ length: bypasses }, (_, index) => index).filter((index) => mine(firstBypass + index)) : []
  const swarmSlots = fleet.signsUp
    ? Array.from({ length: fleet.addresses }, (_, slot) => slot).filter(mine)
    : Array.from({ length: unlimitedSwarm }, (_, index) => firstSwarm + index).filter(mine)
  const signedUp: SignedUp[] = []
  return {
    firstArrival: context.startsAt - fleetLeadMs,
    signedUp,
    send: (recorder) =>
      Promise.all([
        ...hammering.map((buyer) => actAsHammer(seeded(buyer, buyer - firstHammer), context, recorder)),
        ...bypassing.map((index) => actAsBypass(index % 4, seeded(firstBypass + index, index), seeded(firstTwin + index, index), context, recorder)),
        ...(fleet.signsUp
          ? swarmSlots.map((slot) => signUpAndBuy(slot, context, recorder, signedUp))
          : swarmSlots.map((buyer) =>
              actAsSwarm(seeded(buyer, buyer - firstSwarm), context, recorder, context.room ? context.startsAt - fleetLeadMs : context.startsAt),
            )),
      ]),
  }
}
